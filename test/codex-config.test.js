'use strict';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../lib/codex-config');

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-codex-config-'));
const codexFile = path.join(temporary, 'config.toml');
const claudeFile = path.join(temporary, 'claude.json');
process.env.MIXR_DATA_DIR = temporary;
process.env.MIXR_CODEX_CONFIG = codexFile;
process.env.MIXR_CLAUDE_SETTINGS = claudeFile;
const router = require('../mixrouter');
const provider = { id: 'native', name: 'Native', base_url: 'https://native.example/prefix', api_key: 'private-test-key', model: 'known-model', enabled: true, wire_api: 'responses' };
const chat = { ...provider, id: 'chat', name: 'Chat', model: 'unknown-model', wire_api: 'chat' };
const originalClaude = '{"env":{"ANTHROPIC_MODEL":"untouched"},"custom":true}\n';
const model = { slug: 'known-model', display_name: 'Known', context_window: 1000000, base_instructions: 'Keep exact model instructions',
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }, { effort: 'ultra' }], input_modalities: ['text', 'image'] };
const initial = () => `model = 'mixr-main'
model_provider = "mixr-router"
review_model = "mixr-reviewer"
model_reasoning_effort = "max"
model_catalog_json = "catalog.json"
approval_policy = "never"
sandbox_mode = "danger-full-access"
developer_instructions = """Keep this
[not.a.real.table]
exactly"""

[model_providers."mixr-router"]
name = "Router"
base_url = "${router.ROUTER_URL}/v1"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "${router.ROUTER_TOKEN}"
request_max_retries = 7
stream_idle_timeout_ms = 420000

[model_providers."mixr-router".http_headers]
"X-Client" = "keep"

[mcp_servers.test]
command = "node"
args = ["keep", "exact"]
`;

beforeEach(() => {
  fs.writeFileSync(codexFile, initial());
  fs.writeFileSync(claudeFile, originalClaude);
  fs.writeFileSync(path.join(temporary, 'catalog.json'), JSON.stringify({ models: [model] }));
  router._state.store = { claude: [], codex: [provider, chat] };
  router._state.current = { claude: '@router', codex: '@router', zcode: null };
  router._state.slotMap = { claude: {}, codex: { main: { provider: 'native' }, reviewer: { provider: 'chat' } } };
});
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

test('Codex reads literal strings, quoted providers and multiline unrelated text', () => {
  const document = config.parse(initial());
  assert.equal(document.get('model'), 'mixr-main');
  assert.equal(document.get('model_providers', 'mixr-router', 'request_max_retries'), 7);
  assert.equal(document.get('not', 'a', 'real', 'table'), undefined);
  assert.equal(config.topLevel('"model" = "a\\\"b" # keep\n', 'model'), 'a"b');
});

test('Codex routing rewrite preserves actual effort, permissions, MCP and provider tuning', () => {
  router.switchCodexRouter();
  const text = fs.readFileSync(codexFile, 'utf8');
  const document = config.parse(text);
  assert.equal(document.get('model_reasoning_effort'), 'max');
  assert.equal(document.get('review_model'), 'mixr-reviewer');
  assert.equal(document.get('approval_policy'), 'never');
  assert.equal(document.get('sandbox_mode'), 'danger-full-access');
  assert.equal(document.get('model_providers', 'mixr-router', 'request_max_retries'), 7);
  assert.equal(document.get('model_providers', 'mixr-router', 'http_headers', 'X-Client'), 'keep');
  assert.ok(text.includes('[not.a.real.table]\nexactly"""'));
  assert.ok(text.includes('args = ["keep", "exact"]'));
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), originalClaude);
});

test('Codex status reports main, reviewer, effort and known capability gaps without credentials', () => {
  const live = router.liveState().codex;
  assert.equal(live.match, true);
  assert.equal(live.main.target, 'known-model');
  assert.equal(live.reviewer.target, 'unknown-model');
  assert.equal(live.model_reasoning_effort, 'max');
  assert.equal(live.main.context_window, 1000000);
  assert.deepEqual(live.main.reasoning_levels, ['low', 'max', 'ultra']);
  assert.ok(live.warnings.some(warning => warning.includes('Chat')));
  assert.ok(!JSON.stringify(live).includes(provider.api_key));
});

test('Codex drift detection checks endpoint, token and protocol, not just provider name', () => {
  for (const text of [initial().replace(`${router.ROUTER_URL}/v1`, 'https://wrong.example/v1'),
    initial().replace(`experimental_bearer_token = "${router.ROUTER_TOKEN}"`, 'experimental_bearer_token = "wrong"'),
    initial().replace('wire_api = "responses"', 'wire_api = "chat"')]) {
    fs.writeFileSync(codexFile, text);
    assert.equal(router.liveState().codex.match, false);
  }
});

test('Codex sync copies only known model metadata and preserves the original catalog', () => {
  const original = fs.readFileSync(path.join(temporary, 'catalog.json'), 'utf8');
  const result = router.updateCodexConfig({ action: 'sync_catalog', revision: router.liveState().codex.revision });
  const generated = JSON.parse(fs.readFileSync(path.join(temporary, 'mixrouter-model-catalog.json'), 'utf8'));
  const alias = generated.models.find(item => item.slug === 'mixr-main');
  assert.deepEqual(alias, { ...model, slug: 'mixr-main', display_name: 'mixr-main · known-model' });
  assert.equal(generated.models.some(item => item.slug === 'mixr-reviewer'), false);
  assert.deepEqual(result.unknown_aliases, ['mixr-reviewer']);
  assert.equal(fs.readFileSync(path.join(temporary, 'catalog.json'), 'utf8'), original);
  assert.equal(result.codex.model_reasoning_effort, 'max');
  assert.equal(result.codex.main.catalog_match, true);
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), originalClaude);
  router._state.slotMap.codex.main.provider = 'chat';
  assert.equal(router.liveState().codex.main.catalog_match, false);
  router.updateCodexConfig({ action: 'sync_catalog', revision: router.liveState().codex.revision });
  assert.equal(JSON.parse(fs.readFileSync(path.join(temporary, 'mixrouter-model-catalog.json'), 'utf8')).models.some(item => item.slug === 'mixr-main'), false);
});

test('Codex stale revision and invalid reasoning are rejected without writes', () => {
  const version = router.liveState().codex.revision;
  fs.appendFileSync(codexFile, '\n# external change\n');
  const before = fs.readFileSync(codexFile, 'utf8');
  assert.throws(() => router.updateCodexConfig({ action: 'reasoning', model_reasoning_effort: 'low', revision: version }), error => error.statusCode === 409);
  assert.equal(fs.readFileSync(codexFile, 'utf8'), before);
  assert.throws(() => router.updateCodexConfig({ action: 'reasoning', model_reasoning_effort: 'invented', revision: router.liveState().codex.revision }), error => error.statusCode === 400);
  assert.equal(fs.readFileSync(codexFile, 'utf8'), before);
});

test('Codex reasoning updates only its selected key and supports model default', () => {
  router.updateCodexConfig({ action: 'reasoning', model_reasoning_effort: 'ultra', revision: router.liveState().codex.revision });
  assert.equal(router.liveState().codex.model_reasoning_effort, 'ultra');
  router.updateCodexConfig({ action: 'reasoning', model_reasoning_effort: null, revision: router.liveState().codex.revision });
  assert.equal(config.read(codexFile).document.get('model_reasoning_effort'), undefined);
  assert.equal(config.read(codexFile).document.get('approval_policy'), 'never');
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), originalClaude);
});

test('Codex refuses invalid TOML instead of replacing it with an empty config', () => {
  for (const text of ['model = "unterminated', 'model = "a"\nmodel = "b"', 'model = invalid', 'x = [1,\n']) {
    fs.writeFileSync(codexFile, text);
    assert.throws(() => router.switchCodexRouter());
    assert.equal(fs.readFileSync(codexFile, 'utf8'), text);
    assert.equal(router.liveState().codex.match, false);
  }
});

test('Codex refuses direct Chat and removes router-only reviewer aliases on direct Responses', () => {
  assert.throws(() => router.switchCodex(chat), error => error.statusCode === 400);
  assert.equal(fs.readFileSync(codexFile, 'utf8'), initial());
  router.switchCodex(provider);
  const document = config.read(codexFile).document;
  assert.equal(document.get('model_providers', 'mixr-native', 'base_url'), 'https://native.example/prefix/v1');
  assert.equal(document.get('review_model'), 'known-model');
  assert.equal(document.get('model_reasoning_effort'), 'max');
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), originalClaude);
});

test('Codex preserves providers referenced by profiles and blocks ambiguous profile writes', () => {
  const text = '[model_providers.mixr-old]\nname = "Old"\n[profiles.ci]\nmodel_provider = "mixr-old"\n';
  const patched = config.patch(text, { top: { model_provider: 'mixr-new' }, section: 'mixr-new', provider: { name: 'New' } });
  assert.equal(config.parse(patched).get('model_providers', 'mixr-old', 'name'), 'Old');
  fs.writeFileSync(codexFile, 'profile = "ci"\n' + initial());
  assert.throws(() => router.switchCodexRouter(), error => error.statusCode === 400);
});

test('Codex TOML encoding safely round-trips newline and control characters', () => {
  const value = 'line\nnext\t"\\end';
  assert.equal(config.topLevel(`model = ${config.quote(value)}\n`, 'model'), value);
  assert.equal(config.topLevel('model = "\\U0001F680"\n', 'model'), '🚀');
});
