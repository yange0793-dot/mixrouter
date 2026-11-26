'use strict';
// Session account selection: temporary state, real loopback HTTP and fixture credentials only.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { FIXED_PREFIX } = require('../lib/routing/compact-signature');
const { waitFor } = require('./wait-for');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-session-routing-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'claude.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'codex.toml');
process.env.MIXR_RESPONSE_ARCHIVE = 'off';
process.env.MIXR_CONV_RETRIES = '1';
process.env.MIXR_MAX_ATTEMPTS = '3';
// 重试间隔默认 1s:这里要的是重试次数与账号粘性,不是真的等一秒
process.env.MIXR_RETRY_DELAY_MS = '0';
const mod = require('../mixrouter');

const SUMMARY = FIXED_PREFIX + 'Your task is to create a detailed summary of the conversation so far.';
const keyIds = ['active', 'account-a', 'account-b', 'slot-account', 'compact-account'];
const secret = (id, keyId) => `fixture-${id}-${keyId}-credential-value`;
const hits = [];
let ui, proxy, upstream, base, onHit, nextMarker = 0;
const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function success(wire) {
  if (wire === 'chat') return 'data: ' + JSON.stringify({ id: 'mock', choices: [{ index: 0,
    delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n';
  return event('message_start', { type: 'message_start', message: {
    id: 'mock', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 11 } } })
    + event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
    + event('content_block_stop', { type: 'content_block_stop', index: 0 })
    + event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })
    + event('message_stop', { type: 'message_stop' });
}

function replySuccess(req, res) {
  const wire = req.url.includes('chat/completions') ? 'chat'
    : req.url.includes('responses') ? 'responses' : 'anthropic';
  if (wire === 'responses') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'mock', status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 11, output_tokens: 3 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(success(wire));
}

function request(port, route, method = 'GET', body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c)); res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let data; try { data = JSON.parse(text); } catch { data = null; }
        resolve({ status: res.statusCode, headers: res.headers, data, text });
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.on('error', reject); req.end(data);
  });
}

const api = (route, method = 'GET', body, port = ui.address().port) => request(port, route, method, body);
const sessionKey = (id, app = 'claude') => (app === 'codex' ? 'cx:' : 'cc:') + id;
const bindingPath = (id, app = 'claude') => `/api/sessions/${encodeURIComponent(sessionKey(id, app))}/binding`;
const routing = (keys = {}, slots = {}) => ({ keys, slots });
const diskSessions = () => fs.readFileSync(path.join(TMP, 'sessions.json'), 'utf8');
const ownHits = marker => hits.filter(hit => JSON.stringify(hit.body).includes(marker));

function send(id, options = {}) {
  const { app = 'claude', endpoint = app === 'claude' ? '/v1/messages' : '/v1/responses',
    model = 'mixr-main', stream = false, content, marker = `fixture-turn-${++nextMarker}-end`,
    port = proxy.address().port, body = {}, headers = {}, sessionless = false } = options;
  const text = content === undefined ? marker : content + '\n' + marker;
  const payload = endpoint === '/v1/responses'
    ? { model, stream, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }], ...body }
    : { model, stream, max_tokens: 32, messages: [{ role: 'user', content: text }], ...body };
  const identity = app === 'claude'
    ? { 'user-agent': 'claude-cli/2.1.219 (external, cli)', 'x-app': 'cli', ...(!sessionless ? { 'x-claude-code-session-id': id } : {}) }
    : { 'user-agent': 'codex_cli_rs/0.162.1', originator: 'codex_cli_rs', ...(!sessionless ? { 'session-id': id } : {}) };
  return request(port, endpoint, 'POST', payload, { ...identity, ...headers })
    .then(result => ({ ...result, marker, hits: ownHits(marker) }));
}

function assertAccount(result, id, keyId, model = 'shared-model', wire = 'anthropic') {
  assert.equal(result.status, 200, result.text);
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0];
  assert.equal(hit.headers.authorization, 'Bearer ' + secret(id, keyId));
  assert.equal(hit.body.model, model);
  assert.ok(hit.url.startsWith('/' + id + '/'), hit.url);
  if (wire === 'anthropic') assert.equal(hit.headers['x-api-key'], secret(id, keyId));
  else assert.equal(hit.headers['x-api-key'], undefined);
  if (wire === 'anthropic') {
    assert.equal(result.data.type, 'message');
    assert.equal(result.data.stop_reason, 'end_turn');
    assert.equal(result.data.content[0].text, 'ok');
  } else {
    assert.equal(result.data.status, 'completed');
    assert.equal(result.data.output[0].content[0].text, 'ok');
  }
}

test('fixed account model uses only the requested key without changing the channel default', async () => {
  for (const [app, provider, wire] of [['claude', 'primary', 'anthropic'], ['codex', 'cx-primary', 'responses']]) {
    const call = model => send('explicit-' + app, { app, model });
    assertAccount(await call(`key:${provider}/account-b/shared-model`), provider, 'account-b', 'shared-model', wire);
    const missing = await call(`key:${provider}/absent/shared-model`);
    assert.equal(missing.status, 503);
    assert.equal(missing.hits.length, 0);
    assertAccount(await call(`${provider}/shared-model`), provider, 'active', 'shared-model', wire);
  }
});

test('disabled account keys cannot be sent through a configured slot', async () => {
  const provider = mod._state.store.claude[0];
  const disabled = await api('/api/providers/primary', 'PUT', {
    keys: provider.keys.map(key => ({ id: key.id, enabled: false })),
  });
  assert.equal(disabled.status, 200, disabled.text);
  const result = await send('disabled-accounts');
  assert.equal(result.status, 503, result.text);
  assert.equal(result.hits.length, 0);
  assert.equal(mod._state.store.claude[0].api_key, '');
  assert.equal((await api('/api/switch/primary', 'POST', {})).status, 400);
});

test('a disabled-key primary yields to its configured backup without sending the revoked credential', async () => {
  const primary = mod._state.store.claude[0];
  primary.keys.forEach(key => { key.enabled = false; });
  mod._state.slotMap.claude.main.pool = [{ provider: 'secondary', model: 'shared-model' }];
  const result = await send('disabled-primary-with-backup');
  assertAccount(result, 'secondary', 'active');
  assert.equal(result.hits.some(hit => hit.url.startsWith('/primary/')), false);
});

test('stale disabled credentials cannot be exported or used for discovery and probes', async () => {
  for (const app of ['claude', 'codex']) {
    const provider = mod._state.store[app][0];
    provider.keys.forEach(key => { key.enabled = false; });
    assert.equal((await api(`/api/switch/${provider.id}`, 'POST', {})).status, 400);
    assert.equal((await api('/api/providers/models', 'POST', { provider_id: provider.id })).status, 404);
    const probe = await api(`/api/providers/${provider.id}/test`, 'POST', {});
    assert.equal(probe.data.ok, false);
  }
  assert.equal(hits.length, 0);
});

for (const revoke of ['delete', 'disable']) {
  test(`session-bound retries stop after provider ${revoke}`, async () => {
    const id = 'bound-provider-' + revoke;
    await send(id);
    await bind(id, { provider: 'primary', key_id: 'account-b' });
    onHit = (req, res) => {
      if (revoke === 'delete') mod._state.store.claude = mod._state.store.claude.filter(p => p.id !== 'primary');
      else mod._state.store.claude[0].enabled = false;
      res.writeHead(503); res.end('temporary upstream failure');
      return true;
    };
    const result = await send(id);
    assert.equal(result.status, 503, result.text);
    assert.equal(result.hits.length, 1);
    assert.equal(result.data.error.type, 'provider_key_unavailable_error');
  });
}

test('explicit account models still honor the dedicated compression route', async () => {
  const saved = await api('/api/compact', 'POST', {
    provider: 'secondary', model: 'compact-model', key_id: 'compact-account',
  });
  assert.equal(saved.status, 200, saved.text);
  assertAccount(await send('explicit-compact', {
    model: 'key:primary/account-b/shared-model', content: SUMMARY,
  }), 'secondary', 'compact-account', 'compact-model');
});

function setupBindingFixture() {
  const [primary, secondary] = mod._state.store.claude;
  Object.assign(primary, { model: 'primary-default', models: ['primary-default', 'shared-model', 'ordinary-model'] });
  Object.assign(secondary, { model: 'secondary-default', models: ['secondary-default', 'slot-model'] });
  mod._state.store.codex.push({ ...makeProvider('cx-bound', 'responses'), model: 'codex-default', models: ['codex-default'] });
  mod._state.slotMap.claude.main = { provider: 'secondary', model: 'slot-model' };
  saveFixtureFiles();
}

async function bind(id, binding, app = 'claude', port = ui.address().port) {
  const result = await api(bindingPath(id, app), 'PUT', { binding }, port);
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.data, { ok: true, binding: binding && { key_id: '', ...binding } });
}

async function listSessions(port = ui.address().port) {
  const result = await api('/api/sessions', 'GET', undefined, port);
  assert.equal(result.status, 200, result.text);
  return result.data.sessions;
}

const sessionRow = (rows, id, app) => rows.find(row => row.key === sessionKey(id, app));
const preview = (id, app = 'claude', model = 'mixr-main', context = {}) =>
  api('/api/routing/preview', 'POST', { app, model, context: { session: sessionKey(id, app), ...context } });
const usage = row => [row.reqs, row.inTok, row.outTok];

function makeProvider(id, wire = 'anthropic') {
  return { id, name: id, enabled: true, base_url: `${base}/${id}`, wire_api: wire,
    api_key: secret(id, 'active'), active_key: 'active', models: ['shared-model'], model: 'shared-model',
    keys: keyIds.map(keyId => ({ id: keyId, label: keyId, key: secret(id, keyId) })) };
}

function saveFixtureFiles() {
  for (const [name, value] of [
    ['providers.json', { version: 2, current: { claude: null, codex: null }, ...mod._state.store }],
    ['routes.json', mod._state.routes], ['slots.json', mod._state.slotMap],
    ['sessions.json', { version: 1, bindings: Object.fromEntries(mod._state.sessions) }],
  ]) fs.writeFileSync(path.join(TMP, name), JSON.stringify(value));
}

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks));
      hits.push({ url: req.url, headers: req.headers, body });
      if (onHit && onHit(req, res, body)) return;
      replySuccess(req, res);
    });
  });
  await new Promise(ok => upstream.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${upstream.address().port}`;
  ui = await mod.listen(0, mod.apiHandler); proxy = await mod.listen(0, mod.proxyHandler);
});

beforeEach(() => {
  mod._state.store = { claude: [makeProvider('primary'), makeProvider('secondary')],
    codex: [makeProvider('cx-primary', 'responses'), makeProvider('cx-chat', 'chat')] };
  mod._state.store.claude[0].models.push('ordinary-model');
  mod._state.routes = { rules: [], default: {} };
  mod._state.slotMap = { claude: { main: { provider: 'primary', model: 'shared-model' },
    haiku: { provider: 'primary', model: 'shared-model' } },
  codex: { main: { provider: 'cx-primary' }, chat: { provider: 'cx-chat' } } };
  mod._state.sessions.clear(); mod._state.cooldowns = {};
  mod._state.resetPools();
  onHit = null; hits.length = 0;
  saveFixtureFiles();
});

async function restartFixture() {
  const program = `const mod = require(${JSON.stringify(path.resolve(__dirname, '../mixrouter'))});
    Promise.all([mod.listen(0, mod.apiHandler), mod.listen(0, mod.proxyHandler)]).then(servers => {
      process.send({ ui: servers[0].address().port, proxy: servers[1].address().port });
      process.on('message', message => {
        if (message !== 'close') return;
        for (const server of servers) { server.close(); if (server.closeAllConnections) server.closeAllConnections(); }
        process.exit(0);
      });
    }).catch(error => { console.error(error.message); process.exit(1); });`;
  const child = spawn(process.execPath, ['-e', program], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, MIXROUTER_PORT: '0', MIXUI_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  try {
    const ports = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fixture restart timed out')), 5000);
      child.once('message', ports => { clearTimeout(timer); resolve(ports); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}: ${stderr}`)); });
    });
    return { ...ports, close: () => new Promise(resolve => {
      child.once('exit', resolve);
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000); timer.unref();
      child.once('exit', () => clearTimeout(timer));
      child.send('close');
    }) };
  } catch (error) { child.kill('SIGKILL'); throw error; }
}


// Start a fresh router from an actual v1 file. Check real request credentials and wire models.
test('migrate legacy pins, keys and slot overrides before serving the first request', async () => {
  const now = Date.now();
  const actual = { providerId: 'secondary', model: 'previous', ruleId: 'model:secondary', status: 200, ts: now };
  const common = { app: 'claude', lastUsed: now, created: now - 1000, reqs: 6, inTok: 23, outTok: 4, label: 'retained', actual };
  const legacy = {
    'cc:A': { ...common, pinned: true, providerId: 'secondary', ruleId: 'manual', model: 'old-pin',
      routing: routing({ primary: 'account-b' }, { main: { provider: 'secondary', model: 'old-slot', key_id: 'slot-account' } }) },
    'cc:B': { ...common, pinned: false, providerId: 'primary', model: 'ordinary-model', ruleId: 'model:primary',
      routing: routing({ primary: 'missing-key' }) },
    'cx:C': { ...common, app: 'codex', routing: routing({}, { removed: { provider: 'cx-chat' } }) },
  };
  fs.writeFileSync(path.join(TMP, 'sessions.json'), JSON.stringify({ version: 1, bindings: legacy }));
  const child = await restartFixture();
  try {
    const migrated = JSON.parse(diskSessions()).bindings;
    for (const [key, row] of Object.entries(legacy)) {
      const { pinned, routing, ...rest } = row;
      assert.deepEqual(migrated[key], pinned ? { ...rest, providerId: '', model: '', ruleId: '' } : rest);
    }
    const call = (id, options) => send(id, { port: child.proxy, ...options });
    const control = (path, method, body) => api(path, method, body, child.ui);
    const preview = (model, session = 'cc:A') => control('/api/routing/preview', 'POST', { app: 'claude', model, context: { session } });
    const list = await control('/api/sessions');
    const row = list.data.sessions.find(s => s.key === 'cc:A');
    assert.equal(row.actual.model, 'previous'); assert.equal(row.reqs, 6); assert.equal(row.bound.source, 'none');
    assert.equal(row.session_binding, null); assert.equal(row.session_binding_editable, true);
    for (const k of ['pinned', 'configured', 'required', 'routing', 'routing_revision']) assert.equal(k in row, false, k);
    for (const [suffix, method, body] of [['pin', 'POST', { provider: 'secondary' }], ['routing', 'GET'],
      ['routing', 'PUT', { routing: legacy['cc:A'].routing, expected_revision: 'old' }]]) {
      assert.equal((await control(`/api/sessions/cc%3AA/${suffix}`, method, body)).status, 404);
    }
    assert.deepEqual(JSON.parse(diskSessions()).bindings, migrated);
    assert.equal((await preview('shared-model')).status, 409);
    assert.equal((await call('A', { model: 'shared-model' })).status, 409);
    assert.equal(hits.length, 0);
    const slot = (await preview('mixr-main')).data.selection;
    assert.equal(slot.predicted.providerId, 'primary'); assert.equal(slot.key_id, 'active');
    assertAccount(await call('A'), 'primary', 'active');
    assertAccount(await call('B'), 'primary', 'active');
    assertAccount(await call('A', { model: 'ordinary-model' }), 'primary', 'active', 'ordinary-model');
    assertAccount(await call('A', { model: 'secondary/shared-model' }), 'secondary', 'active');
    assert.equal((await call('C', { app: 'codex', model: 'mixr-removed' })).status, 503);
    assertAccount(await call('C', { app: 'codex' }), 'cx-primary', 'active', 'shared-model', 'responses');
    assert.equal((await control('/api/compact', 'POST', { provider: 'primary', model: 'compact-model', key_id: 'compact-account' })).status, 200);
    assertAccount(await call('A', { content: SUMMARY }), 'primary', 'compact-account', 'compact-model');
    assertAccount(await call('A'), 'primary', 'active');
    assert.equal((await control('/api/slots', 'PUT', { claude: { main: {
      provider: 'primary', model: 'shared-model', pool: [{ provider: 'secondary', model: 'backup-model' }], strategy: 'priority',
    } } })).status, 200);
    onHit = (req, res) => {
      if (!req.url.startsWith('/primary/')) return false;
      res.writeHead(503); res.end('temporary failure'); return true;
    };
    const retried = await call('A');
    assert.equal(retried.status, 200, retried.text);
    assert.deepEqual(retried.hits.map(hit => [hit.body.model, hit.headers['x-api-key']]), [
      ['shared-model', secret('primary', 'active')], ['backup-model', secret('secondary', 'active')],
    ]);
  } finally { await child.close(); }
});

test('concurrent Claude and Codex sessions use only their own bound credentials', async () => {
  setupBindingFixture();
  const cases = [
    { id: 'fixture-shared/first', app: 'claude', model: 'mixr-main', wire: 'anthropic',
      binding: { provider: 'primary', key_id: 'account-a' }, modelOut: 'primary-default' },
    { id: 'fixture-shared/second', app: 'claude', model: 'ordinary-model', wire: 'anthropic',
      binding: { provider: 'primary', key_id: 'account-b' }, modelOut: 'ordinary-model' },
    { id: 'fixture-shared/first', app: 'codex', model: 'mixr-main', wire: 'responses',
      binding: { provider: 'cx-bound', key_id: 'account-b' }, modelOut: 'codex-default' },
  ];
  const store = structuredClone(mod._state.store);
  const providersOnDisk = fs.readFileSync(path.join(TMP, 'providers.json'), 'utf8');
  for (const { id, app, binding } of cases) {
    const seeded = await send(id, { app });
    assert.equal(seeded.status, 200, seeded.text);
    await bind(id, binding, app);
  }

  const beforePreview = await listSessions();
  const diskBeforePreview = diskSessions();
  const hitCount = hits.length;
  for (const { id, app, model, binding, modelOut } of cases) {
    const result = await preview(id, app, model);
    assert.equal(result.status, 200, result.text);
    const { predicted, key_id, key_source, source } = result.data.selection;
    assert.equal(source, 'session_binding');
    assert.deepEqual([predicted.providerId, predicted.model, key_id, key_source],
      [binding.provider, modelOut, binding.key_id, 'session_binding']);
    assert.ok(!result.text.includes(secret(binding.provider, binding.key_id)));
  }
  assert.deepEqual(await listSessions(), beforePreview);
  assert.equal(diskSessions(), diskBeforePreview);
  assert.ok(!diskBeforePreview.includes('credential-value'), 'session storage must contain IDs, never Key material');
  assert.equal(hits.length, hitCount, 'preview must never call upstream');

  // Wait until all three are on the wire, then complete them out of arrival order.
  const releases = [];
  onHit = (req, res) => { releases.push(() => replySuccess(req, res)); return true; };
  const turns = Promise.allSettled(cases.map(({ id, app, model }) => send(id, { app, model })));
  let results;
  try {
    await waitFor(() => releases.length === cases.length, { label: 'all bound requests reached upstream' });
  } finally {
    onHit = null;
    for (const release of releases.reverse()) release();
    results = await turns;
  }
  const rows = await listSessions();
  for (const [i, { id, app, wire, binding, modelOut }] of cases.entries()) {
    const result = results[i];
    assert.equal(result.status, 'fulfilled', result.reason);
    assertAccount(result.value, binding.provider, binding.key_id, modelOut, wire);
    const row = sessionRow(rows, id, app);
    assert.equal(row.session_binding_editable, true);
    assert.deepEqual(row.session_binding, binding);
    assert.deepEqual([row.actual.provider, row.actual.model, row.actual.key_id, row.actual.key_source],
      [binding.provider, modelOut, binding.key_id, 'session_binding']);
  }
  assertAccount(await send('another-unbound-session'), 'secondary', 'active', 'slot-model');
  assert.deepEqual(mod._state.store, store, 'session bindings must not mutate global channel accounts');
  assert.equal(fs.readFileSync(path.join(TMP, 'providers.json'), 'utf8'), providersOnDisk);
});

test('binding preserves a selected slot model on the slot channel and otherwise uses the bound channel default', async () => {
  setupBindingFixture();
  const id = 'bound-slot-model';
  const slotModel = 'custom-slot-model';
  mod._state.slotMap.claude.main.model = slotModel;
  mod._state.store.claude[0].models.push(slotModel);
  assertAccount(await send(id), 'secondary', 'active', slotModel);

  // Changing only the Key on the current global slot provider must not change its non-default model.
  await bind(id, { provider: 'secondary', key_id: 'account-a' });
  let explained = await preview(id);
  assert.equal(explained.status, 200, explained.text);
  let { predicted, key_id } = explained.data.selection;
  assert.deepEqual([predicted.providerId, predicted.model, key_id], ['secondary', slotModel, 'account-a']);
  assertAccount(await send(id), 'secondary', 'account-a', slotModel);

  // Another bound channel stays pinned to that channel and uses its own default for the alias.
  await bind(id, { provider: 'primary', key_id: 'account-a' });
  explained = await preview(id);
  assert.equal(explained.status, 200, explained.text);
  ({ predicted, key_id } = explained.data.selection);
  assert.deepEqual([predicted.providerId, predicted.model, key_id], ['primary', 'primary-default', 'account-a']);
  assertAccount(await send(id), 'primary', 'account-a', 'primary-default');
});

test('an in-flight request retains its target across a concurrent binding change', async () => {
  setupBindingFixture();
  const id = 'edited-in-flight';
  assertAccount(await send(id, { model: 'secondary-default' }), 'secondary', 'active', 'secondary-default');
  await bind(id, { provider: 'primary', key_id: 'account-a' });
  const marker = 'request-before-binding-edit';
  let release;
  onHit = (req, res, body) => {
    if (release || !JSON.stringify(body).includes(marker)) return false;
    release = () => replySuccess(req, res);
    return true;
  };
  const done = Promise.allSettled([send(id, { model: 'shared-model', marker })]);
  let result, newer;
  const updated = { provider: 'secondary', key_id: 'account-b' };
  try {
    await waitFor(() => release, { label: 'old binding request reached upstream' });
    await bind(id, updated);
    assertAccount(await send(id, { model: 'secondary-default' }), 'secondary', 'account-b', 'secondary-default');
    newer = sessionRow(await listSessions(), id);
  } finally {
    if (release) release();
    [result] = await done;
    onHit = null;
  }
  assert.equal(result.status, 'fulfilled', result.reason);
  assertAccount(result.value, 'primary', 'account-a', 'shared-model');
  const row = sessionRow(await listSessions(), id);
  assert.deepEqual(row.session_binding, updated, 'a late response cannot overwrite the new tuple');
  assert.deepEqual(usage(row), [3, 33, 9], 'all completed turns count, including the stale successful turn');
  assert.deepEqual(row.bound, newer.bound, 'the stale response cannot overwrite automatic routing metadata');
  assert.deepEqual(row.actual, newer.actual, 'the stale response cannot overwrite actual metadata');
  assert.deepEqual([row.actual.provider, row.actual.key_id], ['secondary', 'account-b']);
});

test('recognized compression keeps its own channel and Key without changing the session binding', async () => {
  setupBindingFixture();
  const id = 'compress-bound';
  assertAccount(await send(id), 'secondary', 'active', 'slot-model');
  const binding = { provider: 'primary', key_id: 'account-b' };
  await bind(id, binding);

  // With no dedicated compression rule, the original slot still handles a recognized summary.
  assertAccount(await send(id, { content: SUMMARY }), 'secondary', 'active', 'slot-model');
  const compact = await api('/api/compact', 'POST', { provider: 'secondary', model: 'compact-model', key_id: 'compact-account' });
  assert.equal(compact.status, 200, compact.text);
  const explained = await preview(id, 'claude', 'mixr-main', { compactTexts: [SUMMARY] });
  assert.equal(explained.status, 200, explained.text);
  const { predicted, key_id, key_source } = explained.data.selection;
  assert.deepEqual([predicted.providerId, predicted.model, key_id, key_source],
    ['secondary', 'compact-model', 'compact-account', 'compact']);
  assertAccount(await send(id, { content: SUMMARY }), 'secondary', 'compact-account', 'compact-model');
  const row = sessionRow(await listSessions(), id);
  assert.deepEqual(row.session_binding, binding);
  assert.deepEqual([row.actual.provider, row.actual.key_id, row.actual.key_source], ['secondary', 'compact-account', 'compact']);
  assertAccount(await send(id), 'primary', 'account-b', 'primary-default');
});

test('fixed Key never switches accounts or channels; provider-only binding keeps the channel Key policy', async () => {
  setupBindingFixture();
  mod._state.store.claude[0].key_fallback = true;
  mod._state.slotMap.claude.main = { provider: 'primary', model: 'primary-default', strategy: 'priority',
    pool: [{ provider: 'secondary', model: 'slot-model' }] };
  onHit = (req, res) => {
    if (!req.url.startsWith('/primary/')) return false;
    res.writeHead(503); res.end('fixture primary unavailable'); return true;
  };
  const failoverControl = await send('unpinned-failover-control');
  assert.equal(failoverControl.status, 200, failoverControl.text);
  assert.deepEqual(failoverControl.hits.map(hit => [hit.url.split('/')[1], hit.body.model]),
    [['primary', 'primary-default'], ['secondary', 'slot-model']], 'the unpinned slot has an available secondary channel');
  onHit = null;
  const inherited = 'inherited-key-stickiness';
  assertAccount(await send(inherited), 'primary', 'active', 'primary-default');
  await bind(inherited, { provider: 'primary', key_id: 'account-b' });
  assertAccount(await send(inherited), 'primary', 'account-b', 'primary-default');
  await bind(inherited, null);
  assertAccount(await send(inherited), 'primary', 'active', 'primary-default');

  const fixed = 'fixed-account', policy = 'following-policy';
  const activeKeys = mod._state.store.claude.map(provider => [provider.id, provider.active_key]);
  assertAccount(await send(fixed), 'primary', 'active', 'primary-default');
  assertAccount(await send(policy), 'primary', 'active', 'primary-default');
  await bind(fixed, { provider: 'primary', key_id: 'account-b' });
  await bind(policy, { provider: 'primary', key_id: '' });
  const policyPreview = await preview(policy);
  assert.equal(policyPreview.status, 200, policyPreview.text);
  assert.deepEqual([policyPreview.data.selection.predicted.providerId, policyPreview.data.selection.key_id,
    policyPreview.data.selection.key_source], ['primary', 'active', 'provider_active']);
  onHit = (req, res) => {
    if (!req.url.startsWith('/primary/') || !['active', 'account-b'].some(id => req.headers['x-api-key'] === secret('primary', id))) return false;
    res.writeHead(401); res.end('fixture key rejected'); return true;
  };
  const refused = await send(fixed);
  assert.equal(refused.status, 401, refused.text);
  assert.deepEqual(refused.hits.map(hit => hit.headers['x-api-key']), [secret('primary', 'account-b')]);
  const followed = await send(policy);
  assert.equal(followed.status, 200, followed.text);
  assert.equal(followed.data.stop_reason, 'end_turn');
  assert.deepEqual(followed.hits.map(hit => hit.headers['x-api-key']), [secret('primary', 'active'), secret('primary', 'account-a')]);
  const following = sessionRow(await listSessions(), policy);
  assert.deepEqual(following.session_binding, { provider: 'primary', key_id: '' });
  assert.deepEqual([following.actual.key_id, following.actual.key_source], ['account-a', 'key_fallback']);

  onHit = (req, res) => {
    if (!req.url.startsWith('/primary/')) return false;
    res.writeHead(503); res.end('fixture channel unavailable'); return true;
  };
  const unavailable = await send(fixed);
  assert.equal(unavailable.status, 503, unavailable.text);
  assert.ok(unavailable.hits.length > 0);
  for (const hit of unavailable.hits) {
    assert.match(hit.url, /^\/primary\//);
    assert.equal(hit.headers['x-api-key'], secret('primary', 'account-b'));
  }

  const disabled = keyIds.map(id => ({ id, enabled: id !== 'account-b' }));
  const firstInvalidation = await api('/api/providers/primary', 'PUT', { keys: disabled });
  assert.equal(firstInvalidation.status, 200, firstInvalidation.text);
  const staleDisabled = await send(fixed);
  assert.equal(staleDisabled.status, 503, staleDisabled.text);
  assert.equal(staleDisabled.data.error.type, 'provider_key_unavailable_error');
  assert.equal(staleDisabled.hits.length, 0);
  const explainDisabled = await preview(fixed);
  assert.equal(explainDisabled.status, 503, explainDisabled.text);
  assert.equal(explainDisabled.data.error.code, 'provider_key_unavailable_error');

  const deleted = disabled.filter(key => key.id !== 'account-b');
  const secondInvalidation = await api('/api/providers/primary', 'PUT', { keys: deleted });
  assert.equal(secondInvalidation.status, 200, secondInvalidation.text);
  const staleDeleted = await send(fixed);
  assert.equal(staleDeleted.status, 503, staleDeleted.text);
  assert.equal(staleDeleted.data.error.type, 'provider_key_unavailable_error');
  assert.equal(staleDeleted.hits.length, 0);
  const row = sessionRow(await listSessions(), fixed);
  assert.deepEqual(row.session_binding, { provider: 'primary', key_id: 'account-b' });
  assert.deepEqual(mod._state.store.claude.map(provider => [provider.id, provider.active_key]), activeKeys);
});

test('binding writes validate the full session identity, provider, model and Key', async () => {
  const id = 'binding-validation';
  assert.equal((await send(id)).status, 200);
  assert.equal((await send('', { sessionless: true })).status, 200);
  assert.equal((await send('', { sessionless: true, body: { messages: [] } })).status, 200);
  const rows = await listSessions();
  const fingerprint = rows.find(row => row.key.startsWith('fp:'));
  const anon = rows.find(row => row.key === 'anon');
  assert.equal(fingerprint.session_binding_editable, false);
  assert.equal(anon.session_binding_editable, false);
  const binding = { provider: 'primary', key_id: 'account-a' };
  await bind(id, binding);
  const before = diskSessions();
  mod._state.store.claude.push({ ...makeProvider('disabled'), enabled: false },
    { ...makeProvider('no-model'), model: '', models: [] });
  mod._state.store.claude[0].keys.find(key => key.id === 'account-b').enabled = false;

  for (const [route, body, status] of [
    [bindingPath('absent'), { binding }, 404],
    [`/api/sessions/${encodeURIComponent(fingerprint.key)}/binding`, { binding }, 400],
    ['/api/sessions/anon/binding', { binding }, 400],
    ...[{}, { binding: 'primary' }, { binding: { provider: 'cx-primary' } }, { binding: { provider: 'disabled' } },
      { binding: { provider: 'no-model' } }, { binding: { provider: 'primary', key_id: 42 } },
      { binding: { provider: 'primary', key_id: 'unknown' } }, { binding: { provider: 'primary', key_id: 'account-b' } },
      { binding: { provider: 'primary', model: 'ordinary-model' } },
    ].map(bad => [bindingPath(id), bad, 400]),
  ]) {
    const result = await api(route, 'PUT', body);
    assert.equal(result.status, status, `${route} ${JSON.stringify(body)}: ${result.text}`);
  }
  assert.equal(diskSessions(), before, 'rejected edits must not change stored bindings');
  assert.deepEqual(sessionRow(await listSessions(), id).session_binding, binding);
  assertAccount(await send(id), 'primary', 'account-a');

  const disabled = await api('/api/providers/primary', 'PUT', { enabled: false });
  assert.equal(disabled.status, 200, disabled.text);
  const hitCount = hits.length;
  const disabledPreview = await preview(id);
  assert.equal(disabledPreview.status, 503, disabledPreview.text);
  assert.equal(disabledPreview.data.error.code, 'provider_disabled_error');
  const disabledActual = await send(id);
  assert.equal(disabledActual.status, 503, disabledActual.text);
  assert.equal(disabledActual.data.error.type, 'provider_disabled_error');
  assert.equal(hits.length, hitCount, 'disabled bound providers must not contact upstream');
});

test('restart reloads the saved tuple; clearing it preserves activity and restores normal routing', async () => {
  const id = 'restart-bound';
  const binding = { provider: 'secondary', key_id: 'account-b' };
  const first = await restartFixture();
  let saved;
  try {
    assertAccount(await send(id, { port: first.proxy }), 'primary', 'active');
    await bind(id, binding, 'claude', first.ui);
    saved = sessionRow(await listSessions(first.ui), id);
    assert.ok(saved.inTok > 0 && saved.outTok > 0);
  } finally { await first.close(); }

  const restarted = await restartFixture();
  try {
    const loaded = sessionRow(await listSessions(restarted.ui), id);
    assert.deepEqual(loaded.session_binding, binding);
    assert.deepEqual(usage(loaded), usage(saved));
    assertAccount(await send(id, { port: restarted.proxy }), 'secondary', 'account-b');
    const beforeClear = sessionRow(await listSessions(restarted.ui), id);
    await bind(id, null, 'claude', restarted.ui);
    const cleared = sessionRow(await listSessions(restarted.ui), id);
    assert.equal(cleared.session_binding, null);
    assert.equal(cleared.session_binding_editable, true);
    assert.deepEqual(usage(cleared), usage(beforeClear));
    assert.deepEqual(cleared.actual, beforeClear.actual);
    const diskRow = JSON.parse(diskSessions()).bindings[sessionKey(id)];
    assert.ok(!diskRow.session_binding);
    assert.deepEqual(usage(diskRow), usage(beforeClear));
    assertAccount(await send(id, { port: restarted.proxy }), 'primary', 'active');
  } finally { await restarted.close(); }
});

after(async () => {
  onHit = null;
  if (ui) await api('/api/sessions', 'DELETE');
  await Promise.all([ui, proxy, upstream].filter(Boolean).map(server => new Promise(resolve => {
    server.close(resolve); if (server.closeAllConnections) server.closeAllConnections();
  })));
  fs.rmSync(TMP, { recursive: true, force: true });
});
