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
  const write = (key, value) => fs.writeFileSync(files[key], JSON.stringify(value));
  write('models', catalog); write('settings', settings);
  const client = createPiClient({ home, env: { PI_CODING_AGENT_DIR: directory },
    routerURL: 'http://127.0.0.1:8787', routerToken: 'new-local-token' });
  return { home, files, catalog, settings, write, client };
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
  assert.deepEqual(models.providers.mixrouter.models, catalog.providers.mixrouter.models);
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
