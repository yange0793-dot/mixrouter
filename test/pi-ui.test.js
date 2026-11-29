'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = read('public/js/pi.js');
const app = read('public/js/app.js');
const workspace = read('public/js/workspace.js');
const html = read('public/index.html');
const fixture = (extra = {}) => ({
  status: 'ready', config_path: '/fixture/.pi/agent/models.json',
  settings_path: '/fixture/.pi/agent/settings.json', base_url: 'http://127.0.0.1:8787/pi',
  connected: false, selected: 'model-1', revision: 'rev-1',
  thinking_level: '', catalog_changed: false,
  models: Array.from({ length: 27 }, (_, i) => ({ id: `model-${i + 1}`, name: `Model ${i + 1}` })),
  ...extra,
});

function harness({ data = fixture(), online = true, view = 'pi', appBindings = false } = {}) {
  const elements = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(id, {
      id, value: '', textContent: '', title: '', dataset: {}, style: {}, disabled: false, hidden: false,
      attributes: {}, parentElement: null, children: [], isConnected: true, checked: false,
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name]; },
      removeAttribute(name) { delete this.attributes[name]; },
      querySelectorAll() { return []; }, addEventListener() {},
      contains(node) { return this === node || !!node?.parentElement && this.contains(node.parentElement); },
      appendChild(node) {
        if (node.parentElement) node.parentElement.children = node.parentElement.children.filter(child => child !== node);
        this.children.push(node); node.parentElement = this;
      },
      insertBefore(node, next) {
        this.appendChild(node);
        this.children.splice(this.children.indexOf(node), 1);
        this.children.splice(this.children.indexOf(next), 0, node);
      },
      focus() { document.activeElement = this; },
      reportValidity() { return true; },
      htmlWrites: 0,
      get innerHTML() { return this.html || ''; },
      set innerHTML(value) { this.html = value; this.htmlWrites++; },
    });
  }
  const get = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  const document = { activeElement: null, querySelectorAll: () => [], querySelector: () => null,
    getElementById: get, body: { dataset: {}, style: {} } };
  const calls = [];
  let responder = async (_route, options) => options.method === 'POST'
    ? fixture({ selected: JSON.parse(options.body).model, connected: true, revision: 'rev-2' })
    : structuredClone(data);
  const context = vm.createContext({
    online, view, document, console, URL, AbortController, setTimeout, clearTimeout, $: get,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    api: async (route, options = {}) => { calls.push({ route, ...options }); return responder(route, options); },
  });
  if (appBindings) {
    vm.runInContext(app.slice(0, app.indexOf('async function api(')), context);
    vm.runInContext("online = true; view = 'pi';", context);
  }
  vm.runInContext(source, context);
  return {
    get, calls, context, document, run: code => vm.runInContext(code, context),
    respond: fn => { responder = fn; },
    select(model) { get('pi-model').value = model; vm.runInContext(`setPiModel(${JSON.stringify(model)})`, context); },
  };
}
async function loaded(options) {
  const h = harness(options);
  await h.run('loadPiConfig(false)');
  return h;
}

test('Pi is an independent view with client navigation, quick navigation and usage/log filters', () => {
  const nav = html.match(/<nav class="nav-group nav-clients"[\s\S]*?<\/nav>/)[0];
  assert.match(nav, /href="#pi" data-view="pi"/);
  assert.doesNotMatch(nav, /data-app="pi"/);
  assert.match(html, /<script src="\/js\/pi.js"><\/script>/);
  assert.match(html, /href="\/styles\/pi.css"/);
  assert.match(html, /data-usage-app="pi"/);
  for (const id of ['usage-app', 'f-app']) {
    assert.match(html.match(new RegExp(`<select id="${id}"[\\s\\S]*?<\\/select>`))[0], /value="pi">Pi 客户端/);
  }
  for (const script of [app, workspace]) {
    assert.doesNotMatch(script.match(/const APPS = [^\n]+/)[0], /['"]pi['"]|pi:/);
    assert.match(script.match(/const VIEWS = [^\n]+/)[0], /'pi'/);
  }
  assert.doesNotMatch(app.match(/const GROUPS = [^\n]+/)[0], /\bpi:/);
  assert.match(workspace, /view: 'pi', label: 'Pi'/);
  assert.match(workspace, /pi: 'Pi'/);
});

test('initial read uses the generated catalog; saving writes model and original revision', async () => {
  const h = await loaded();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].route, '/api/pi/config');
  assert.equal(h.get('pi-model').value, 'model-1');
  assert.equal(h.get('pi-model-count').textContent, '（27 个）');
  assert.match(h.get('pi-connection-status').textContent, /尚未接入/);
  assert.equal(h.get('pi-base-url').textContent, fixture().base_url);
  assert.equal(h.get('pi-settings-path').textContent, fixture().settings_path);
  assert.equal(h.get('pi-save').disabled, false, 'shared address can be migrated without changing the model');
  h.select('model-27');
  await h.run('savePiConfig()');
  assert.equal(h.calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(h.calls[1].body), { model: 'model-27', revision: 'rev-1' });
  assert.match(h.get('pi-status').textContent, /已写入 Pi 配置.*重新打开 Pi 后生效/);
  assert.match(h.get('pi-connection-status').textContent, /已接入/);
  assert.equal(h.get('pi-model').value, 'model-27');
  assert.equal(h.get('pi-save').disabled, true);
  h.respond(async () => fixture({ selected: 'model-27', connected: true, revision: 'rev-2' }));
  await h.run('loadPiConfig(false)');
  assert.match(h.get('pi-status').textContent, /已写入 Pi 配置/);
});

test('provider and model columns filter duplicate model names while saving the full route ID', async () => {
  const data = fixture({ selected: 'mixr-main', models: [
    { id: 'mixr-main', name: 'Claude Code · main' },
    { id: 'alpha/shared', name: 'Alpha · shared' },
    { id: 'beta/shared', name: 'Beta · shared' },
    { id: 'beta/nested/model', name: 'Beta · nested/model' },
  ] });
  const h = await loaded({ data });
  assert.equal(h.get('pi-provider').value, '@slots');
  assert.match(h.get('pi-provider').innerHTML, /模型槽位/);
  assert.doesNotMatch(h.get('pi-model').innerHTML, /shared/);
  h.run("setPiProvider('beta')");
  assert.equal(h.get('pi-provider').value, 'beta');
  assert.equal(h.get('pi-model').value, 'beta/shared');
  assert.equal(h.get('pi-model-count').textContent, '（2 个）');
  assert.doesNotMatch(h.get('pi-model').innerHTML, /alpha\/shared|mixr-main|Beta ·/);
  assert.match(h.get('pi-model').innerHTML, /nested\/model/);
  h.select('beta/nested/model');
  await h.run('loadPiConfig(false)');
  assert.equal(h.get('pi-provider').value, 'beta');
  assert.equal(h.get('pi-model').value, 'beta/nested/model');
  h.respond(async () => ({ ...data, selected: 'beta/nested/model', connected: true, revision: 'rev-2' }));
  await h.run('savePiConfig()');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'beta/nested/model', revision: 'rev-1' });
});

test('polling preserves edits and draft revision; explicit reload rebases without losing selection', async () => {
  const h = await loaded();
  h.select('model-2');
  const writes = h.get('pi-model').htmlWrites;
  h.respond(async () => fixture({ selected: 'model-3', revision: 'external' }));
  await h.run('loadPiConfig(false)');
  assert.equal(h.get('pi-model').value, 'model-2');
  assert.equal(h.run('piDraft.revision'), 'rev-1');
  assert.equal(h.get('pi-model').htmlWrites, writes, 'unchanged options are not rebuilt');
  assert.equal(h.get('pi-current-model').textContent, 'Model 3');
  assert.equal(h.get('pi-save').disabled, true);
  assert.match(h.get('pi-status').textContent, /配置已变化.*重新读取/);
  await h.run('savePiConfig()');
  assert.equal(h.calls.length, 2, 'conflicting draft cannot write');
  await h.run('loadPiConfig(true)');
  assert.equal(h.run('piDraft.revision'), 'external');
  assert.equal(h.get('pi-model').value, 'model-2');
  await h.run('savePiConfig()');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'model-2', revision: 'external' });
});

test('slow GET preserves edits made in flight; a focused select is not rebuilt by polls', async () => {
  const h = await loaded();
  let release;
  h.respond(() => new Promise(resolve => { release = resolve; }));
  const loading = h.run('loadPiConfig(true)');
  h.select('model-7');
  release(fixture({ revision: 'external', selected: 'model-9' }));
  await loading;
  assert.equal(h.get('pi-model').value, 'model-7');
  assert.equal(h.run('piDraft.revision'), 'rev-1');
  const focused = await loaded();
  focused.document.activeElement = focused.get('pi-model');
  const writes = focused.get('pi-model').htmlWrites;
  focused.respond(async () => fixture({ revision: 'external', selected: 'model-9', models: [{ id: 'model-9', name: 'New' }] }));
  await focused.run('loadPiConfig(false)');
  assert.equal(focused.get('pi-model').htmlWrites, writes);
  assert.equal(focused.get('pi-model').value, 'model-1');
});

test('POST locks edits and polling until its result; rejected writes retain the draft', async () => {
  const h = await loaded();
  h.select('model-4');
  let rejectSave;
  h.respond(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
  const saving = h.run('savePiConfig()');
  assert.equal(h.get('pi-model').disabled, true);
  assert.equal(h.get('pi-reload').disabled, true);
  assert.match(h.get('pi-status').textContent, /正在写入/);
  await h.run('loadPiConfig(false)');
  h.run("setPiModel('model-5')");
  assert.equal(h.run('piDraft.model'), 'model-4');
  assert.equal(h.calls.length, 2);
  rejectSave(new Error('write failed'));
  await saving;
  assert.equal(h.run('piDraft.dirty'), true);
  assert.match(h.get('pi-status').textContent, /保存失败.*write failed.*已保留/);
  assert.equal(h.get('pi-save').disabled, false);
});

test('409 requires an explicit reload; polling cannot silently authorize retry', async () => {
  const h = await loaded();
  h.select('model-2');
  h.respond(async () => { throw Object.assign(new Error('changed'), { status: 409 }); });
  await h.run('savePiConfig()');
  assert.equal(h.get('pi-save').disabled, true);
  assert.match(h.get('pi-status').textContent, /重新读取/);
  h.respond(async () => fixture({ revision: 'external' }));
  await h.run('loadPiConfig(false)');
  assert.equal(h.run('piDraft.revision'), 'rev-1');
  assert.equal(h.get('pi-save').disabled, true);
  await h.run('loadPiConfig(true)');
  assert.equal(h.get('pi-model').value, 'model-2');
  assert.equal(h.get('pi-save').disabled, false);
});

test('offline and GET failures preserve the draft and disable writes until recovery', async () => {
  const h = await loaded({ online: false });
  assert.equal(h.calls.length, 0);
  h.run('online = true');
  await h.run('loadPiConfig(false)');
  h.select('model-8');
  h.run('online = false; renderPiConfig()');
  assert.equal(h.get('pi-model').disabled, true);
  assert.equal(h.get('pi-save').disabled, true);
  assert.equal(h.get('nav-pi').dataset.conn, 'off');
  await h.run('savePiConfig()');
  assert.equal(h.calls.length, 1);
  h.run('online = true');
  h.respond(async () => { throw new Error('Failed to fetch'); });
  await h.run('loadPiConfig(false)');
  assert.match(h.get('pi-status').textContent, /读取失败.*已保留/);
  assert.equal(h.get('pi-save').disabled, true);
  h.respond(async () => fixture());
  await h.run('loadPiConfig(false)');
  assert.equal(h.get('pi-model').value, 'model-8');
  assert.equal(h.get('pi-save').disabled, false);
});

test('missing, unavailable and empty catalogs never write; bad payloads are visible failures', async () => {
  for (const data of [
    fixture({ status: 'missing', models: [], selected: '', revision: null }),
    fixture({ status: 'unavailable', models: [], selected: '', revision: null, error: '无法读取 models.json' }),
    fixture({ models: [], selected: '' }),
  ]) {
    const h = await loaded({ data });
    assert.equal(h.get('pi-model').disabled, true);
    assert.equal(h.get('pi-save').disabled, true);
    await h.run('savePiConfig()');
    assert.equal(h.calls.length, 1);
    assert.doesNotMatch(h.get('pi-connection-status').textContent, /^已接入/);
  }
  const h = await loaded({ data: { status: 'ready' } });
  assert.match(h.get('pi-status').textContent, /读取失败.*数据不完整/);
  assert.equal(h.get('pi-save').disabled, true);
});

test('model names are escaped and unknown defaults do not silently select the first model', async () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const h = await loaded({ data: fixture({ selected: 'removed', models: [{ id: evil, name: evil }] }) });
  assert.equal(h.get('pi-model').value, 'removed');
  assert.match(h.get('pi-model').innerHTML, /不在当前目录中/);
  assert.doesNotMatch(h.get('pi-model').innerHTML, /<img/);
  assert.match(h.get('pi-model').innerHTML, /&quot;&gt;&lt;img/);
  assert.equal(h.get('pi-save').disabled, true);
});

test('a successful HTTP response cannot claim a save with the wrong model or address', async () => {
  for (const result of [fixture({ connected: false }), fixture({ connected: true, selected: 'model-9' })]) {
    const h = await loaded();
    h.select('model-2');
    h.respond(async () => result);
    await h.run('savePiConfig()');
    assert.match(h.get('pi-status').textContent, /保存失败/);
    assert.equal(h.get('pi-model').value, 'model-2');
    assert.equal(h.run('piDraft.dirty'), true);
  }
});

const catalog = (extra = {}) => fixture({
  connected: true, selected: 'mixr-main', thinking_level: 'high',
  models: [
    { id: 'mixr-main', name: '模型槽位 · main', provider_id: 'p-beta', model: 'shared', slot: 'main', thinking_levels: ['off', 'high'] },
    { id: 'alpha/shared', name: 'Alpha · shared', provider_id: 'p-alpha', model: 'shared', thinking_levels: ['off', 'high'] },
    { id: 'beta/shared', name: 'Beta · shared', provider_id: 'p-beta', model: 'shared', thinking_levels: ['off', 'high'] },
    { id: 'beta/other', name: 'Beta · other', provider_id: 'p-beta', model: 'other', thinking_levels: ['off'] },
  ], ...extra,
});

async function sharedHarness(data = catalog()) {
  const h = await loaded({ data, appBindings: true });
  const notices = [];
  Object.assign(h.context, {
    window: { localStorage: null }, toast: text => notices.push(text),
    toastWithBackupWarnings: text => notices.push(text), askConfirm: async () => true,
    fetch: async (route, options) => ({ ok: true, json: async () => h.context.api(route, options) }),
  });
  // Actual app declarations own the provider-group boundary; only the DOM/network
  // edge is stubbed. Execute the entire existing provider manager with Pi.
  h.run(`online = true; view = 'pi'; curApp = 'codex';
    state = {
      providers: { claude: [
        { id: 'p-alpha', name: 'Alpha', enabled: true, models: ['shared'], base_url: 'http://fixture.invalid', wire_api: 'responses',
          active_key: 'k1', keys: [{id:'k1',label:'One',key_masked:'***'}, {id:'k2',label:'Two',key_masked:'***'}] },
        { id: 'p-beta', name: 'Beta', enabled: true, models: ['shared', 'other'], base_url: 'http://fixture.invalid', wire_api: 'anthropic' },
        { id: 'p-off', name: 'Disabled', enabled: false, models: ['removed'], base_url: 'http://fixture.invalid' }
      ], codex: [{ id:'codex-only', name:'Codex only', enabled:true, model:'codex-model' }] },
      current: {claude: 'p-alpha', codex: 'codex-only'},
      live: {claude: {router:false,match:true}, codex: {connection_mode:'unconfigured'}},
      slots: {claude: [{name:'main', alias:'mixr-main', provider:'p-alpha'}], codex: []}
    };
    function refresh() { return Promise.resolve(); }
    function showDialog(id) { activeDialog = $(id); }
    function hideDialog() { activeDialog = null; }
  `);
  h.run(read('public/js/providers.js'));
  h.get('provider-filter').value = 'all';
  h.get('provider-show-library').setAttribute('aria-pressed', 'true');
  h.get('agent-panel').appendChild(h.get('provider-library-pane'));
  h.get('agent-panel').appendChild(h.get('provider-models-pane'));
  h.run('mountProviderLibrary();renderPiConfig()');
  return { ...h, notices };
}

test('shared library mounts once, returns to Codex and retains pane/filter/layout drafts', async () => {
  const h = await sharedHarness();
  const library = h.get('provider-library-pane');
  assert.equal(library.parentElement, h.get('pi-library-host'));
  assert.equal(h.run('providerGroup()'), 'claude', 'Pi ignores the remembered Codex client');
  h.get('provider-search').value = 'Alpha';
  h.run("setProviderLayout('grid');showPiPane('models')");
  assert.equal(h.get('pi-library-host').hidden, true);
  h.run("view = 'providers';mountProviderLibrary();renderProviders()");
  assert.equal(library.parentElement, h.get('agent-panel'));
  assert.equal(h.run('providerGroup()'), 'codex');
  assert.equal(h.get('provider-search').value, 'Alpha');
  assert.equal(h.get('prov-grid').dataset.layout, 'grid');
  h.run("view='pi';mountProviderLibrary();showPiPane('library');renderProviders()");
  assert.equal(library.parentElement, h.get('pi-library-host'));
  assert.equal(h.get('pi-library-host').children.length, 1);
  assert.match(h.get('prov-grid').innerHTML, /Alpha/);
  assert.doesNotMatch(h.get('prov-grid').innerHTML, />Beta</);
});

test('Pi active card uses selected provider_id including slots, never Claude current or routed slots', async () => {
  const h = await sharedHarness();
  const rows = h.get('prov-grid').innerHTML;
  const cards = [...rows.matchAll(/<article class="([^"]*)" data-provider="([^"]+)"/g)];
  assert.equal(cards[0][2], 'p-beta');
  assert.match(cards[0][1], /\bcur\b/);
  assert.doesNotMatch(cards.find(row => row[2] === 'p-alpha')[1], /\bcur\b/);
  assert.match(rows, /data-action="apply-pi"/);
  assert.doesNotMatch(rows, /onclick="switchProvider|应用直连|仅路由可用|同步到 Codex|Claude 请求/);
  for (const action of ['key', 'edit', 'test', 'probe', 'toggle', 'delete', 'speed-fast', 'speed-ultrafast']) {
    assert.match(rows, new RegExp(`data-action="${action}"`));
  }
  assert.equal(h.get('pi-current-provider').textContent, 'Beta');
  h.get('provider-filter').value = 'disabled'; h.run('renderProviders()');
  assert.match(h.get('prov-grid').innerHTML, />Disabled</);
  assert.doesNotMatch(h.get('prov-grid').innerHTML, /data-provider="p-beta"/);
});

test('apply uses explicit full route ID and the Pi endpoint even through the shared switch guard', async () => {
  const h = await sharedHarness();
  h.respond(async (_route, options) => catalog({
    selected: JSON.parse(options.body).model, revision: 'applied',
  }));
  await h.run("switchProvider('p-beta')");
  assert.equal(h.calls.at(-1).route, '/api/pi/config');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'beta/shared', revision: 'rev-1' });
  await h.run('switchRouterMode()');
  assert.ok(h.calls.every(call => call.route === '/api/pi/config'));
  assert.equal(h.run('state.current.claude'), 'p-alpha');
  assert.equal(h.run('state.current.codex'), 'codex-only');
});

test('applying another channel retains the unsaved model/effort draft and rebases its revision', async () => {
  const h = await loaded({ data: catalog() });
  h.run("setPiModel('alpha/shared');setPiThinking('off')");
  h.respond(async () => catalog({ selected: 'beta/shared', revision: 'applied' }));
  await h.run("applyPiProvider('p-beta')");
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'beta/shared', revision: 'rev-1' });
  assert.equal(h.run('piDraft.model'), 'alpha/shared');
  assert.equal(h.run('piDraft.thinking_level'), 'off');
  assert.equal(h.run('piDraft.dirty'), true);
  assert.equal(h.run('piDraft.revision'), 'applied');
});

test('thinking options follow model metadata; empty means omit and unsupported drafts cannot save', async () => {
  const h = await loaded({ data: catalog() });
  assert.match(h.get('pi-thinking').innerHTML, /value="off"/);
  assert.doesNotMatch(h.get('pi-thinking').innerHTML, /value="xhigh"/);
  h.run("setPiThinking('off')");
  h.respond(async () => catalog({ thinking_level: 'off', revision: 'effort' }));
  await h.run('savePiConfig()');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'mixr-main', revision: 'rev-1', thinking_level: 'off' });
  h.run("setPiThinking('high');setPiModel('beta/other')");
  assert.equal(h.get('pi-save').disabled, true);
  h.run("setPiThinking('')");
  h.respond(async () => catalog({ selected: 'beta/other', thinking_level: 'off', revision: 'next' }));
  await h.run('savePiConfig()');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { model: 'beta/other', revision: 'effort' });
  const minimal = await loaded({ data: catalog({ models: [{ ...catalog().models[0], thinking_levels: ['off'] }], thinking_level: '' }) });
  assert.doesNotMatch(minimal.get('pi-thinking').innerHTML, /xhigh|high/);
});

test('sync re-reads the catalog revision, keeps unsaved model and effort, and polling never writes', async () => {
  const h = await loaded({ data: catalog() });
  h.run("setPiModel('alpha/shared');setPiThinking('off')");
  h.respond(async (_route, options) => catalog({
    revision: options.method === 'POST' ? 'synced' : 'changed',
    catalog_changed: options.method !== 'POST',
  }));
  await h.run('loadPiConfig(false)');
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 0);
  assert.equal(h.get('pi-save').disabled, true);
  await h.run('syncPiCatalog(true)');
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { revision: 'changed', sync: true });
  assert.equal(h.run('piDraft.revision'), 'synced');
  assert.equal(h.run('piDraft.model'), 'alpha/shared');
  assert.equal(h.run('piDraft.thinking_level'), 'off');
  assert.equal(h.run('piDraft.dirty'), true);
  assert.equal(h.run('piSnapshot.selected'), 'mixr-main');
  assert.equal(h.get('pi-save').disabled, false);
});

for (const status of ['unavailable', 'missing']) {
  test(`sync clears the last model with ${status} status and preserves the old default/effort`, async () => {
    const data = catalog({ status, models: [], catalog_changed: true });
    const h = await loaded({ data });
    assert.equal(h.get('pi-sync').disabled, false);
    h.respond(async (_route, options) => options.method === 'POST'
      ? { ...data, status: 'unavailable', revision: 'empty', catalog_changed: false } : data);
    await h.run('syncPiCatalog()');
    assert.deepEqual(JSON.parse(h.calls.at(-1).body), { revision: 'rev-1', sync: true });
    assert.equal(h.run('piSnapshot.models.length'), 0);
    assert.equal(h.run('piSnapshot.selected'), 'mixr-main');
    assert.equal(h.run('piSnapshot.thinking_level'), 'high');
    assert.equal(h.get('pi-save').disabled, true);
    assert.match(h.get('pi-status').textContent, /目录已同步/);
  });
}

test('invalid config revision and sync errors are visible and never discard drafts', async () => {
  const invalid = await loaded({ data: fixture({ status: 'unavailable', models: [], revision: null }) });
  assert.equal(invalid.get('pi-sync').disabled, true);
  await invalid.run('syncPiCatalog()');
  assert.equal(invalid.calls.filter(call => call.method === 'POST').length, 0);
  assert.match(invalid.get('pi-status').textContent, /同步失败/);
  const h = await loaded({ data: catalog() });
  h.run("setPiModel('alpha/shared')");
  h.respond(async (_route, options) => {
    if (options.method === 'POST') throw Object.assign(new Error('catalog changed'), { status: 409 });
    return catalog({ revision: 'latest', catalog_changed: true });
  });
  await h.run('syncPiCatalog()');
  assert.equal(h.run('piDraft.model'), 'alpha/shared');
  assert.equal(h.run('piDraft.revision'), 'rev-1');
  assert.match(h.get('pi-status').textContent, /同步失败.*catalog changed/);
  assert.equal(h.get('pi-save').disabled, true);
  h.respond(async (_route, options) => catalog({ revision: options.method === 'POST' ? 'sync-later' : 'latest' }));
  await h.run('syncPiCatalog()');
  assert.equal(h.get('pi-save').disabled, true, 'directory sync does not clear a 409 selection conflict');
  await h.run('loadPiConfig(true)');
  assert.equal(h.get('pi-save').disabled, false);
});

test('sync does not rebase an unsaved draft over an externally changed default or effort', async () => {
  const h = await loaded({ data: catalog() });
  h.run("setPiModel('alpha/shared');setPiThinking('off')");
  h.respond(async (_route, options) => catalog({
    selected: 'beta/other', thinking_level: 'off', revision: options.method === 'POST' ? 'synced' : 'external',
  }));
  await h.run('syncPiCatalog()');
  assert.equal(h.run('piDraft.revision'), 'rev-1');
  assert.equal(h.get('pi-save').disabled, true);
  assert.equal(h.run('piDraft.model'), 'alpha/shared');
});

test('focused thinking/provider controls and in-flight edits survive reads without option rebuilds', async () => {
  for (const id of ['pi-provider', 'pi-thinking']) {
    const h = await loaded({ data: catalog() });
    h.document.activeElement = h.get(id);
    const writes = h.get(id).htmlWrites;
    h.respond(async () => catalog({ revision: 'outside', selected: 'alpha/shared', thinking_level: 'off' }));
    await h.run('loadPiConfig(false)');
    assert.equal(h.get(id).htmlWrites, writes);
    assert.equal(h.run('piDraft.revision'), 'rev-1');
    assert.equal(h.run('piDraft.thinking_level'), 'high');
  }
});

test('new Pi multi-Key discovery sends the selected draft key and proxy; save syncs catalog only', async () => {
  const h = await sharedHarness();
  h.run('openProvider()');
  assert.equal(h.run('editingGroup'), 'claude');
  assert.equal(h.get('m-keys-wrap').style.display, '');
  h.get('m-name').value = 'New Pi provider';
  h.get('m-base').value = 'http://fixture.invalid';
  h.get('m-key').value = 'key-one';
  h.run('addKeyDraft()');
  h.run("keyDraft[1].label='Two';keyDraft[1].key='key-two';selectFetchKey('draft:1')");
  h.get('m-proxy-url').value = 'http://127.0.0.1:7890';
  h.respond(async () => ({ models: ['discovered'] }));
  await h.run('fetchProviderModels()');
  const discovery = JSON.parse(h.calls.at(-1).body);
  assert.equal(discovery.api_key, 'key-two');
  assert.equal(discovery.proxy_url, 'http://127.0.0.1:7890');
  assert.equal(discovery.provider_id, undefined);
  h.run('toggleDiscoveryModel(0,true);applyDiscoverySelection()');
  h.respond(async (route, options) => route === '/api/pi/config'
    ? catalog({ revision: options.method === 'POST' ? 'synced' : 'new-channel' })
    : { id: 'p-new' });
  await h.run('saveProvider()');
  const saved = JSON.parse(h.calls.find(call => call.route === '/api/providers').body);
  assert.equal(saved.app, 'claude');
  assert.equal(saved.keys.length, 2);
  assert.deepEqual(saved.keys.map(key => key.key), ['key-one', 'key-two']);
  assert.deepEqual(saved.models, ['discovered']);
  assert.equal(saved.proxy_url, discovery.proxy_url);
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { revision: 'new-channel', sync: true });
  assert.equal(h.run('piSnapshot.selected'), 'mixr-main');
});

test('discovery uses cleared proxy drafts and blocks proxy plus bypass before sending', async () => {
  const h = await sharedHarness();
  h.run("providers()[0].proxy_url = 'system';openProvider('p-alpha')");
  h.get('m-proxy-url').value = '';
  h.respond(async () => ({ models: [] }));
  await h.run('fetchProviderModels()');
  assert.equal(JSON.parse(h.calls.at(-1).body).proxy_url, '');
  const count = h.calls.length;
  h.get('m-proxy-url').value = 'system';
  h.get('m-direct').checked = true;
  await h.run('fetchProviderModels()');
  assert.equal(h.calls.length, count);
  assert.match(h.get('m-model-fetch-status').textContent, /取消.*绕过出站代理/);
  assert.match(app, /'m-direct', 'm-proxy-url'/);
});

test('edit, toggle and delete in Pi each refresh the catalog without client switch requests', async () => {
  for (const action of ['edit', 'toggle', 'delete']) {
    const h = await sharedHarness();
    h.select('alpha/shared');
    h.respond(async (route, options) => route === '/api/pi/config'
      ? catalog({ revision: options.method === 'POST' ? 'synced' : 'mutated' }) : { ok: true });
    if (action === 'edit') {
      h.run("openProvider('p-alpha')"); h.get('m-name').value = 'Renamed';
      await h.run('saveProvider()');
    } else await h.run(`${action === 'toggle' ? 'toggleProvider' : 'delProvider'}('p-alpha')`);
    assert.ok(h.calls.some(call => call.route === '/api/providers/p-alpha'));
    assert.deepEqual(JSON.parse(h.calls.at(-1).body), { revision: 'mutated', sync: true });
    assert.equal(h.run('piDraft.model'), 'alpha/shared');
    assert.equal(h.run('piDraft.revision'), 'synced');
    assert.ok(h.calls.every(call => !/^\/api\/(switch|router|codex)/.test(call.route)));
  }
});

test('Pi Key switch, provider tests, model probes and shared speed use existing provider endpoints', async () => {
  const h = await sharedHarness();
  h.respond(async () => ({ ok: true, status: 200, ms: 1, speed_mode: 'fast', results: [{ model: 'shared', ok: true }] }));
  await h.run("setActiveKey('p-alpha','k2')");
  assert.equal(h.run("providers()[0].active_key"), 'k2');
  assert.match(h.notices.at(-1), /Pi 下一次请求/);
  await h.run("testProvider('p-alpha');probeModels('p-beta')");
  await h.run("declareClaudeProviderSpeed('p-alpha','fast')");
  assert.ok(h.calls.some(call => call.route === '/api/providers/p-alpha/test'));
  assert.ok(h.calls.some(call => call.route === '/api/providers/p-beta/models/test'));
  assert.ok(h.calls.some(call => call.route === '/api/providers/p-alpha/claude-speed'));
  assert.match(h.notices.at(-1), /共享渠道的请求/);
  assert.doesNotMatch(h.notices.at(-1), /Claude/);
});
