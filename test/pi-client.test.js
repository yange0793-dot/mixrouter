'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createPiClient } = require('../lib/clients/pi');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-pi-client-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, 'pi-agent');
  fs.mkdirSync(directory);
  const files = { models: path.join(directory, 'models.json'), settings: path.join(directory, 'settings.json') };
  const catalog = { custom: 1, providers: {
    other: { apiKey: 'other-private-key' },
    mixrouter: { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8787', apiKey: 'old-token',
      models: [{ id: 'mixr-main', name: 'Main', contextWindow: 1000000 },
        { id: 'provider/model', name: 'Second', reasoning: true }] },
  } };
  const settings = { defaultProvider: 'mixrouter', defaultModel: 'mixr-main', defaultThinkingLevel: 'xhigh', custom: true };
  const providers = [{ id: 'p1', slug: 'provider', name: 'Provider', enabled: true, models: ['model'] }];
  const slots = [{ alias: 'mixr-main', name: 'main', provider: 'p1', model: 'model', enabled: true }];
  const write = (key, value) => fs.writeFileSync(files[key], JSON.stringify(value));
  write('models', catalog); write('settings', settings);
  const client = createPiClient({ home, env: { PI_CODING_AGENT_DIR: directory },
    routerURL: 'http://127.0.0.1:8787', routerToken: 'new-local-token',
    getProviders: () => providers, getSlots: () => slots });
  return { home, files, catalog, settings, write, client, providers, slots };
}

test('Pi saves its own model and endpoint while preserving the catalog and thinking level', t => {
  const { client, files, catalog } = fixture(t);
  const before = client.inspect();
  assert.equal(before.connected, false);
  assert.equal(before.models.length, 2);
  assert.equal(JSON.stringify(before).includes('private-key'), false);
  const after = client.save({ revision: before.revision, model: 'provider/model' });
  assert.equal(after.connected, true);
  assert.equal(after.selected, 'provider/model');
  const models = JSON.parse(fs.readFileSync(files.models, 'utf8'));
  const settings = JSON.parse(fs.readFileSync(files.settings, 'utf8'));
  assert.equal(models.providers.mixrouter.baseUrl, 'http://127.0.0.1:8787/pi');
  assert.equal(models.providers.mixrouter.apiKey, 'new-local-token');
  assert.deepEqual(models.providers.mixrouter.models.map(({ name, ...metadata }) => metadata),
    catalog.providers.mixrouter.models.map(({ name, ...metadata }) => metadata));
  assert.deepEqual(models.providers.other, catalog.providers.other);
  assert.equal(models.custom, 1);
  assert.equal(settings.defaultThinkingLevel, 'xhigh');
  assert.equal(settings.custom, true);
  assert.equal(fs.statSync(files.models).mode & 0o777, 0o600);
  assert.equal(fs.statSync(files.settings).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.dirname(files.models)).filter(name => name.includes('.bak-mixui-')).length, 2);
});

test('Pi rejects stale or invalid choices without changing client files', t => {
  const { client, files, settings, write } = fixture(t);
  const before = client.inspect();
  write('settings', { ...settings, theme: 'dark' });
  assert.throws(() => client.save({ revision: before.revision, model: 'mixr-main' }), { statusCode: 409 });
  const texts = Object.values(files).map(file => fs.readFileSync(file, 'utf8'));
  assert.throws(() => client.save({ revision: client.inspect().revision, model: 'unknown' }), { statusCode: 400 });
  assert.deepEqual(Object.values(files).map(file => fs.readFileSync(file, 'utf8')), texts);
  fs.writeFileSync(files.models, '{"providers":');
  assert.equal(client.inspect().status, 'unavailable');
  assert.throws(() => client.save({ revision: before.revision, model: 'mixr-main' }), { statusCode: 400 });
  assert.equal(fs.readFileSync(files.models, 'utf8'), '{"providers":');
});

test('Pi restores the original catalog if writing settings fails', t => {
  const { client, files } = fixture(t);
  const before = client.inspect();
  const original = fs.readFileSync(files.models, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === files.settings) throw new Error('settings write failed');
    return rename(source, destination);
  });
  assert.throws(() => client.save({ revision: before.revision, model: 'provider/model' }), /settings write failed/);
  assert.equal(fs.readFileSync(files.models, 'utf8'), original);
  assert.equal(client.inspect().selected, 'mixr-main');
});

test('Pi config is wired through the real console API with JSON and revision checks', async t => {
  const { home, files } = fixture(t);
  const { createApplication } = require('../lib/application');
  const app = createApplication({ root: path.join(__dirname, '..'), version: 'test', home,
    env: { MIXR_DATA_DIR: home, MIXROUTER_PORT: '0', MIXUI_PORT: '0', MIXR_RESPONSE_ARCHIVE: 'off',
      MIXR_CLAUDE_SETTINGS: path.join(home, 'claude.json'), MIXR_CODEX_CONFIG: path.join(home, 'codex.toml'),
      PI_CODING_AGENT_DIR: path.dirname(files.models) } });
  app._state.store.claude = [{ id: 'p1', name: 'Provider', slug: 'provider', enabled: true, models: ['model'] }];
  app._state.slotMap.claude = { main: { provider: 'p1', model: 'model' } };
  const server = http.createServer(app.apiHandler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/api/pi/config`;
  const before = await (await fetch(url)).json();
  assert.equal(before.status, 'ready');
  const post = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 415);
  const result = await post({ revision: before.revision, model: 'provider/model' });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).selected, 'provider/model');
  assert.equal((await post({ revision: before.revision, model: 'mixr-main' })).status, 409);
  assert.equal(fs.existsSync(path.join(home, 'claude.json')), false);
  assert.equal(fs.existsSync(path.join(home, 'codex.toml')), false);
});

test('Pi can initialize its own files from the live library without changing other clients', t => {
  const { client, files, providers } = fixture(t);
  fs.rmSync(path.dirname(files.models), { recursive: true });
  providers.push({ id: 'p2', name: 'Other Provider', models: ['model', 'nested/model'], enabled: true });
  const before = client.inspect();
  assert.equal(before.status, 'ready');
  assert.equal(before.connected, false);
  assert.equal(fs.existsSync(files.models), false, 'inspection must not write files');
  assert.deepEqual(before.models.filter(model => !model.slot).map(model => [model.id, model.provider_id]), [
    ['provider/model', 'p1'], ['otherprovider/model', 'p2'], ['otherprovider/nested/model', 'p2'],
  ]);
  const after = client.save({ revision: before.revision, model: 'otherprovider/nested/model', thinking_level: 'off' });
  assert.equal(after.connected, true);
  assert.equal(after.thinking_level, 'off');
  assert.equal(after.catalog_changed, false);
  assert.equal(JSON.parse(fs.readFileSync(files.settings)).defaultProvider, 'mixrouter');
});

test('Pi catalog updates follow provider changes, preserve metadata and never replace the default silently', t => {
  const { client, files, providers, settings } = fixture(t);
  const before = client.inspect();
  const selected = client.save({ revision: before.revision, model: 'provider/model' });
  providers[0].models.push('second');
  assert.throws(() => client.save({ revision: selected.revision, model: 'provider/model' }), { statusCode: 409 });
  const synced = client.save({ revision: client.inspect().revision, sync: true });
  assert.equal(synced.models.length, 3);
  assert.equal(synced.selected, 'provider/model');
  assert.equal(synced.thinking_level, settings.defaultThinkingLevel);
  assert.equal(synced.catalog_changed, false);
  assert.equal(JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models[0].contextWindow, 1000000);
  providers[0].enabled = false;
  const disabled = client.save({ revision: client.inspect().revision, sync: true });
  assert.equal(disabled.selected, 'provider/model');
  assert.equal(disabled.connected, false);
  assert.equal(disabled.models.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models, []);
  assert.equal(JSON.parse(fs.readFileSync(files.settings)).defaultModel, 'provider/model');
});

test('Pi catalog keeps valid imported prefixes and disambiguates new channel names', t => {
  const { client, providers, files } = fixture(t);
  const connected = client.save({ revision: client.inspect().revision, model: 'provider/model' });
  providers[0].name = 'Renamed';
  providers[0].slug = 'new-slug';
  const renamed = client.inspect();
  assert.notEqual(renamed.revision, connected.revision);
  assert.equal(renamed.models.find(model => !model.slot).id, 'new-slug/model');
  client.save({ revision: renamed.revision, sync: true });
  assert.equal(JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models[1].reasoning, true);
  providers[0].slug = 'provider';
  providers.push({ id: 'p2', name: 'Provider', models: ['model'], enabled: true });
  const next = client.save({ revision: client.inspect().revision, sync: true });
  assert.equal(next.models.find(model => model.provider_id === 'p1' && !model.slot).id, 'provider/model');
  assert.equal(next.models.find(model => model.provider_id === 'p2' && !model.slot).id, 'p2/model');
  assert.equal(JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models[1].reasoning, true);
});

test('Pi validates thinking levels and rejects mixed sync and selection writes', t => {
  const { client, files } = fixture(t);
  const before = client.inspect();
  const unchanged = fs.readFileSync(files.settings, 'utf8');
  assert.throws(() => client.save({ revision: before.revision, model: 'provider/model', thinking_level: 'ultra' }), { statusCode: 400 });
  assert.throws(() => client.save({ revision: before.revision, model: 'mixr-main', thinking_level: 'high' }), { statusCode: 400 });
  assert.throws(() => client.save({ revision: before.revision, sync: true, model: 'provider/model' }), { statusCode: 400 });
  assert.equal(fs.readFileSync(files.settings, 'utf8'), unchanged);
  assert.equal(client.save({ revision: before.revision, model: 'provider/model', thinking_level: 'high' }).thinking_level, 'high');
});

test('Pi removes an initialized catalog when the first settings write fails', t => {
  const { client, files } = fixture(t);
  fs.unlinkSync(files.models);
  fs.unlinkSync(files.settings);
  const before = client.inspect();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === files.settings) throw new Error('settings write failed');
    return rename(source, destination);
  });
  assert.throws(() => client.save({ revision: before.revision, model: 'provider/model' }), /settings write failed/);
  assert.equal(fs.existsSync(files.models), false);
  assert.equal(fs.existsSync(files.settings), false);
});

test('Pi does not overwrite malformed provider configuration during initialization', t => {
  const { client, files, write } = fixture(t);
  for (const document of [{ providers: [] }, { providers: { mixrouter: 'invalid' } },
    { providers: { mixrouter: { api: 'anthropic-messages', models: {} } } }]) {
    write('models', document);
    const before = fs.readFileSync(files.models, 'utf8');
    assert.equal(client.inspect().status, 'unavailable');
    assert.throws(() => client.save({ revision: null, sync: true }), { statusCode: 400 });
    assert.equal(fs.readFileSync(files.models, 'utf8'), before);
  }
});

test('Pi preserves declared capabilities through disable, sync and re-enable', t => {
  const { client, providers, files } = fixture(t);
  client.save({ revision: client.inspect().revision, sync: true });
  const definitions = JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models;
  providers[0].enabled = false;
  client.save({ revision: client.inspect().revision, sync: true });
  providers[0].enabled = true;
  client.save({ revision: client.inspect().revision, sync: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(files.models)).providers.mixrouter.models, definitions);
});

test('Pi route IDs avoid literal model collisions and duplicate context variants', t => {
  const { client, providers } = fixture(t);
  providers.push({ id: 'p2', name: 'Literal', models: ['provider/model'] });
  providers[0].models.push('model[1M]');
  const catalog = client.inspect();
  assert.equal(catalog.models.find(model => model.provider_id === 'p1' && !model.slot).id, 'p1/model');
  assert.equal(new Set(catalog.models.map(model => model.id)).size, catalog.models.length);
});

test('Pi reports and updates the effective per-model thinking override', t => {
  const { client, settings, write, files } = fixture(t);
  write('settings', { ...settings, defaultModel: 'provider/model',
    modelThinkingLevels: { 'mixrouter/provider/model': 'low', 'other/model': 'max' } });
  const before = client.inspect();
  assert.equal(before.thinking_level, 'low');
  assert.equal(client.save({ revision: before.revision, model: 'provider/model', thinking_level: 'high' }).thinking_level, 'high');
  assert.deepEqual(JSON.parse(fs.readFileSync(files.settings)).modelThinkingLevels,
    { 'mixrouter/provider/model': 'high', 'other/model': 'max' });
});
