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
  models: Array.from({ length: 27 }, (_, i) => ({ id: `model-${i + 1}`, name: `Model ${i + 1}` })),
  ...extra,
});

function harness({ data = fixture(), online = true, view = 'pi' } = {}) {
  const elements = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(id, {
      id, value: '', textContent: '', title: '', dataset: {}, style: {}, disabled: false, hidden: false,
      htmlWrites: 0,
      get innerHTML() { return this.html || ''; },
      set innerHTML(value) { this.html = value; this.htmlWrites++; },
    });
  }
  const get = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  const document = { activeElement: null, querySelectorAll: () => [] };
  const calls = [];
  let responder = async (_route, options) => options.method === 'POST'
    ? fixture({ selected: JSON.parse(options.body).model, connected: true, revision: 'rev-2' })
    : structuredClone(data);
  const context = vm.createContext({
    online, view, document, console, $: get,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    api: async (route, options = {}) => { calls.push({ route, ...options }); return responder(route, options); },
  });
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

test('initial read uses only the imported catalog; saving writes model and original revision', async () => {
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
  assert.match(h.get('pi-model').innerHTML, /不在已导入列表中/);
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
