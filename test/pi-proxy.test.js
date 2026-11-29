'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createMockUpstream } = require('./mock-upstream');
const { collectAnthropicMessage } = require('../lib/wire-responses');
const { sessionIdentity, sessionKeyOf } = require('../lib/session/identity');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-pi-proxy-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'config.toml');
process.env.MIXR_RESPONSE_ARCHIVE = 'off';
process.env.MIXR_RETRY_DELAY_MS = '0';
process.env.MIXR_MAX_ATTEMPTS = '1';
process.env.MIXR_SSE_KEEPALIVE_MS = '0';
const mod = require('../mixrouter');
const mock = createMockUpstream();
let proxy, ui, base;
const SID = '12345678-1234-4321-8765-123456789abc';
const message = (extra = {}) => ({
  model: 'native-model', max_tokens: 16, stream: true,
  metadata: { user_id: JSON.stringify({ session_id: SID }) },
  messages: [{ role: 'user', content: 'same prompt' }], ...extra,
});
const request = (server, endpoint, body, headers = {}, method = body === undefined ? 'GET' : 'POST') =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: endpoint, method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
        'user-agent': endpoint.startsWith('/pi/') ? 'pi/1.7.0' : 'claude-cli/2.1.270', ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(data);
  });
const api = async (endpoint, body, method) => {
  const response = await request(ui, endpoint, body, {}, method);
  assert.equal(response.status, 200, response.text);
  return JSON.parse(response.text);
};
const logs = async app => (await api(`/api/logs?app=${app}&limit=500`)).logs;
const usage = app => api(`/api/usage?range=all&dashboard=1&app=${app}`);

before(async () => {
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${mock.server.address().port}/relay/v1`;
  proxy = await mod.listen(0, mod.proxyHandler);
  ui = await mod.listen(0, mod.apiHandler);
});
beforeEach(() => {
  mod._state.store = { claude: [
    { id: 'native', name: 'Native', base_url: base, api_key: 'provider-native-key', enabled: true, models: ['native-model'] },
    { id: 'chat', name: 'Chat', base_url: base, api_key: 'provider-chat-key', enabled: true, models: ['chat-model'], wire_api: 'chat' },
    { id: 'responses', name: 'Responses', base_url: base, api_key: 'provider-responses-key', enabled: true, models: ['responses-model'], wire_api: 'responses' },
  ], codex: [] };
  mod._state.routes = { rules: [], default: { provider: '', model: '' } };
  mod._state.slotMap = { claude: {}, codex: {} };
  mod._state.sessions.clear();
  mod._state.resetPools();
  mock.requests.length = 0;
});
after(async () => {
  await Promise.all([proxy, ui, mock.server].filter(Boolean).map(server => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  })));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('native Pi and Claude share upstream path/key and SSE but keep logs, metrics and usage separate', async () => {
  const before = { pi: await usage('pi'), claude: await usage('claude') };
  for (const [app, prefix] of [['pi', '/pi'], ['claude', '']]) {
    const response = await request(proxy, `${prefix}/v1/messages`, message(), {
      'x-api-key': 'client-key', 'x-client-request-id': `request-${app}`, 'anthropic-version': '2023-06-01',
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.headers['content-type'], /text\/event-stream/);
    const completed = collectAnthropicMessage(response.text);
    assert.equal(completed.stop_reason, 'end_turn');
    assert.equal(completed.content[0].text, 'mock-echo:native-model');
    const hit = mock.requests.at(-1);
    assert.equal(hit.url, '/relay/v1/messages');
    assert.equal(hit.headers['x-api-key'], 'provider-native-key');
    assert.equal(hit.headers.authorization, 'Bearer provider-native-key');
    assert.deepEqual(hit.body.metadata, message().metadata);
    const row = (await logs(app))[0];
    assert.equal(row.app, app);
    assert.equal(row.provider_app, 'claude');
    assert.equal(row.source, 'gateway');
    assert.equal(row.session, app === 'pi' ? 'pi:12345678' : '12345678');
    assert.equal(row.session_kind, 'metadata');
    assert.equal(row.in, 17); assert.equal(row.out, 9); assert.equal(row.cache_read, 5);
    const summary = await usage(app);
    assert.equal(summary.totals.reqs - before[app].totals.reqs, 1);
    assert.equal(summary.totals.tokens_in - before[app].totals.tokens_in, 17);
    assert.equal(summary.totals.tokens_out - before[app].totals.tokens_out, 9);
    const traces = (await api('/api/attempts')).requests;
    assert.equal(traces.find(trace => trace.id === row.request_id).metadata.app, app);
  }
  assert.equal(mod._state.sessions.size, 2);
  for (const row of mod._state.sessions.values()) assert.equal(row.app, 'claude');
  const metrics = (await request(ui, '/api/metrics')).text;
  for (const app of ['pi', 'claude']) {
    assert.match(metrics, new RegExp(`mixrouter_requests_total\\{app="${app}",status_class="2xx",wire="anthropic"\\} 1\\n`));
    assert.match(metrics, new RegExp(`mixrouter_tokens_total\\{app="${app}",direction="in"\\} 17\\n`));
  }
});

test('Pi count_tokens strips /pi and HEAD probes work on both Pi endpoints', async () => {
  for (const endpoint of ['/pi/v1/messages', '/pi/v1/messages/count_tokens']) {
    assert.equal((await request(proxy, endpoint, undefined, {}, 'HEAD')).status, 200);
  }
  for (const prefix of ['/pi', '']) {
    const response = await request(proxy, `${prefix}/v1/messages/count_tokens/?beta=true`,
      { model: 'native-model', messages: message().messages });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(JSON.parse(response.text), { input_tokens: 42 });
    assert.equal(mock.requests.at(-1).url, '/relay/v1/messages/count_tokens');
    assert.equal(Object.hasOwn(mock.requests.at(-1).body, 'stream'), false);
    const row = (await logs(prefix ? 'pi' : 'claude'))[0];
    assert.equal(row.kind, 'count_tokens'); assert.equal(row.in, 42);
  }
});

test('Pi stable metadata ignores changing request IDs and supports Claude-group binding without affecting Claude', async () => {
  const first = await request(proxy, '/pi/v1/messages', message(), { 'x-client-request-id': 'first-call' });
  assert.equal(first.status, 200, first.text);
  const key = sessionIdentity({}, message(), 'pi').key;
  const sessions = (await api('/api/sessions')).sessions;
  const pi = sessions.find(row => row.key === key);
  assert.equal(pi.app, 'claude');
  assert.equal(pi.short, 'pi:12345678');
  assert.equal(pi.session_binding_editable, true);
  await api(`/api/sessions/${encodeURIComponent(key)}/binding`, { binding: { provider: 'chat' } }, 'PUT');
  const second = await request(proxy, '/pi/v1/messages', message({
    messages: [...message().messages, { role: 'assistant', content: 'previous reply' }, { role: 'user', content: 'next turn' }],
  }), { 'x-client-request-id': 'second-call' });
  assert.equal(second.status, 200, second.text);
  assert.equal(collectAnthropicMessage(second.text).content[0].text, 'mock-echo:chat-model');
  assert.equal(mock.requests.at(-1).url, '/relay/v1/chat/completions');
  assert.equal(mod._state.sessions.size, 1);
  assert.equal(mod._state.sessions.get(key).reqs, 2);
  const claude = await request(proxy, '/v1/messages', message());
  assert.equal(claude.status, 200, claude.text);
  assert.equal(mock.requests.at(-1).url, '/relay/v1/messages');
  assert.equal(mod._state.sessions.size, 2);
});

test('Pi fingerprints isolate identical prompts from Claude and stay stable across growing history', async () => {
  const body = message({ metadata: undefined });
  const beforePi = (await logs('pi')).length, beforeClaude = (await logs('claude')).length;
  const initialPi = await request(proxy, '/pi/v1/messages', body);
  const initialClaude = await request(proxy, '/v1/messages', body);
  assert.equal(initialPi.status, 200); assert.equal(initialClaude.status, 200);
  assert.notEqual(initialPi.headers['x-mixrouter-session'], initialClaude.headers['x-mixrouter-session']);
  const pi = sessionIdentity({}, body, 'pi');
  const claude = sessionIdentity({}, body, 'claude');
  assert.notEqual(pi.key, claude.key);
  assert.notEqual(sessionKeyOf(pi.key), sessionKeyOf(claude.key));
  const next = await request(proxy, '/pi/v1/messages', { ...body,
    messages: [...body.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: 'continue' }],
  }, { 'x-client-request-id': 'new-request-id' });
  assert.equal(next.status, 200, next.text);
  assert.equal(next.headers['x-mixrouter-session'], initialPi.headers['x-mixrouter-session']);
  assert.equal((await logs('pi')).length - beforePi, 2);
  assert.equal((await logs('claude')).length - beforeClaude, 1);
  assert.equal((await logs('pi'))[0].session, sessionKeyOf(pi.key));
  assert.equal((await logs('claude'))[0].session, sessionKeyOf(claude.key));
});

test('Pi shares Claude Responses conversion and returns complete Anthropic SSE', async () => {
  const response = await request(proxy, '/pi/v1/messages', message({ model: 'responses-model' }));
  assert.equal(response.status, 200, response.text);
  const completed = collectAnthropicMessage(response.text);
  assert.equal(completed.stop_reason, 'end_turn');
  assert.equal(completed.content[0].text, 'mock-echo:responses-model');
  assert.equal(mock.requests.at(-1).url, '/relay/v1/responses');
  assert.equal(mock.requests.at(-1).headers.authorization, 'Bearer provider-responses-key');
  const row = (await logs('pi'))[0];
  assert.equal(row.wire, 'responses');
  assert.equal(row.provider_app, 'claude');
});

test('no-route Pi requests use Anthropic errors and persist Pi logs without creating sessions or upstream calls', async () => {
  const beforePi = await usage('pi');
  const beforeClaude = await usage('claude');
  const traceCount = (await api('/api/attempts')).requests.length;
  for (const endpoint of ['/pi/v1/messages', '/pi/v1/messages/count_tokens']) {
    const body = message({ model: 'unregistered-model' });
    const response = await request(proxy, endpoint, body, { 'x-client-request-id': `request-${endpoint}` });
    assert.equal(response.status, 503, response.text);
    assert.equal(JSON.parse(response.text).type, 'error');
    assert.equal(JSON.parse(response.text).error.type, 'no_route_error');
    const row = (await logs('pi'))[0];
    assert.equal(row.app, 'pi'); assert.equal(row.source, 'gateway');
    assert.equal(row.session, 'pi:12345678'); assert.equal(row.session_kind, 'metadata');
    assert.equal(row.attempts, 0); assert.equal(row.in, 0); assert.equal(row.out, 0);
    const disk = fs.readFileSync(path.join(TMP, 'logs', 'requests.jsonl'), 'utf8').trim().split('\n');
    assert.deepEqual(JSON.parse(disk.at(-1)), row);
  }
  assert.equal(mock.requests.length, 0);
  assert.equal(mod._state.sessions.size, 0);
  assert.equal((await api('/api/attempts')).requests.length, traceCount);
  const afterPi = await usage('pi');
  assert.equal(afterPi.totals.reqs - beforePi.totals.reqs, 2);
  assert.equal(afterPi.totals.tokens_in, beforePi.totals.tokens_in);
  assert.deepEqual((await usage('claude')).totals, beforeClaude.totals);
});
