'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApplication } = require('../lib/application');
const { createMockUpstream } = require('./mock-upstream');
const { collectAnthropicMessage } = require('../lib/wire-responses');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-pi-library-'));
  const files = {
    claude: path.join(home, 'claude-settings.json'),
    codex: path.join(home, 'codex-config.toml'),
    models: path.join(home, 'pi-agent', 'models.json'),
    settings: path.join(home, 'pi-agent', 'settings.json'),
  };
  const originals = {
    claude: '{\n  "env": { "ANTHROPIC_MODEL": "keep-claude" },\n  "custom": true\n}\n',
    codex: '# Preserve this comment and formatting.\nmodel = "keep-codex"\nmodel_reasoning_effort = "low"\n',
  };
  for (const name of ['claude', 'codex']) fs.writeFileSync(files[name], originals[name]);
  const assertOtherClientsUnchanged = () => {
    for (const name of ['claude', 'codex'])
      assert.deepEqual(fs.readFileSync(files[name]), Buffer.from(originals[name]), `${name} config changed`);
  };
  const servers = [];
  t.after(async () => {
    try {
      await Promise.all(servers.map(server => new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      })));
      assertOtherClientsUnchanged();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  const listen = async server => {
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  };
  const mock = createMockUpstream();
  const discoveryRequests = [];
  mock.server.on('request', req => {
    if (req.method === 'GET') discoveryRequests.push({ url: req.url, headers: req.headers });
  });
  await listen(mock.server);
  // Reserve the proxy port before constructing the app so saved Pi URLs are usable.
  const proxy = await listen(http.createServer());
  const app = createApplication({
    root: path.join(__dirname, '..'), version: 'test', home,
    env: {
      MIXR_DATA_DIR: path.join(home, 'data'),
      MIXR_CLAUDE_SETTINGS: files.claude, MIXR_CODEX_CONFIG: files.codex,
      PI_CODING_AGENT_DIR: path.dirname(files.models),
      MIXROUTER_PORT: String(proxy.address().port), MIXUI_PORT: '0',
      MIXR_RESPONSE_ARCHIVE: 'off', MIXR_MAX_ATTEMPTS: '1', MIXR_CONV_RETRIES: '0',
      MIXR_RETRY_DELAY_MS: '0', MIXR_SSE_KEEPALIVE_MS: '0', MIXR_UPSTREAM_PROXY: '',
    },
  });
  proxy.on('request', app.proxyHandler);
  const ui = await listen(http.createServer(app.apiHandler));
  const api = async (endpoint, method = 'GET', body, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${ui.address().port}${endpoint}`, {
      method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    assertOtherClientsUnchanged();
    return JSON.parse(text);
  };
  const read = name => JSON.parse(fs.readFileSync(files[name], 'utf8'));
  return {
    files, mock, discoveryRequests, api, read, assertOtherClientsUnchanged,
    upstreamBase: `http://127.0.0.1:${mock.server.address().port}`,
  };
}

for (const wire of ['anthropic', 'responses']) {
  test(`Pi library lifecycle: ${wire}, key rotation, sync removal and client isolation`, async t => {
    const f = await fixture(t);
    const firstKey = 'fixture-pi-first-key', secondKey = 'fixture-pi-second-key';
    const created = await f.api('/api/providers', 'POST', {
      app: 'claude', name: 'Pi shared channel', slug: 'pi-primary',
      base_url: f.upstreamBase + '/relay/v1', wire_api: wire, models: [], direct: true,
      keys: [{ id: 'first', label: 'First', key: firstKey }],
    });
    const providerPath = '/api/providers/' + created.id;
    const discovered = await f.api('/api/providers/models', 'POST', { provider_id: created.id });
    assert.deepEqual(discovered.models, ['mock-model']);
    assert.equal(f.discoveryRequests.length, 1);
    assert.equal(f.discoveryRequests[0].url, '/relay/v1/models');
    assert.equal(f.discoveryRequests[0].headers.authorization, 'Bearer ' + firstKey);
    await f.api(providerPath, 'PUT', { models: discovered.models });
    const alternate = await f.api('/api/providers', 'POST', {
      app: 'claude', name: 'Other channel', slug: 'pi-other',
      base_url: f.upstreamBase + '/other/v1', wire_api: wire, models: discovered.models,
      api_key: 'fixture-other-key', direct: true,
    });

    const before = await f.api('/api/pi/config');
    assert.equal(before.status, 'ready');
    assert.equal(before.connected, false);
    assert.equal(fs.existsSync(f.files.models), false, 'GET must not initialize Pi files');
    assert.equal(fs.existsSync(f.files.settings), false);
    const selected = before.models.find(model => model.provider_id === created.id && !model.slot);
    assert.ok(selected);
    assert.equal(selected.model, 'mock-model');
    assert.deepEqual(selected.thinking_levels, ['off']);
    assert.ok(before.models.some(model => model.provider_id === alternate.id));
    const saved = await f.api('/api/pi/config', 'POST', {
      revision: before.revision, model: selected.id, thinking_level: 'off',
    });
    assert.equal(saved.connected, true);
    assert.equal(saved.selected, selected.id);
    assert.equal(saved.thinking_level, 'off');
    assert.equal(saved.catalog_changed, false);
    const settings = f.read('settings');
    assert.equal(settings.defaultProvider, 'mixrouter');
    assert.equal(settings.defaultModel, selected.id);
    assert.equal(settings.modelThinkingLevels?.[`mixrouter/${selected.id}`] ?? settings.defaultThinkingLevel, 'off');
    const piProvider = f.read('models').providers.mixrouter;
    assert.equal(piProvider.api, 'anthropic-messages');
    const definition = piProvider.models.find(model => model.id === selected.id);
    assert.ok(definition);
    assert.equal(definition.reasoning ?? false, false);
    assert.deepEqual(definition.input ?? ['text'], ['text']);
    const settingsBytes = fs.readFileSync(f.files.settings);

    const callPi = async (expectedStatus = 200) => {
      const response = await fetch(piProvider.baseUrl + '/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': piProvider.apiKey,
          'anthropic-version': '2023-06-01', 'user-agent': 'pi-library-test/1.0' },
        body: JSON.stringify({
          model: settings.defaultModel, stream: true, max_tokens: 128,
          messages: [{ role: 'user', content: 'Reply OK.' }],
        }),
      });
      const text = await response.text();
      assert.equal(response.status, expectedStatus, text);
      f.assertOtherClientsUnchanged();
      if (expectedStatus === 200) {
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        const message = collectAnthropicMessage(text);
        assert.equal(message.stop_reason, 'end_turn');
        assert.equal(message.content[0].text, 'mock-echo:mock-model');
      } else {
        assert.equal(JSON.parse(text).error.type, 'no_route_error');
      }
    };
    const assertUpstream = (key, count) => {
      assert.equal(f.mock.requests.length, count);
      const hit = f.mock.requests.at(-1);
      assert.equal(hit.url, wire === 'responses' ? '/relay/v1/responses' : '/relay/v1/messages');
      assert.equal(hit.body.model, 'mock-model');
      assert.equal(hit.headers.authorization, 'Bearer ' + key);
      if (wire === 'anthropic') assert.equal(hit.headers['x-api-key'], key);
      assert.equal(hit.body.thinking, undefined);
      assert.equal(hit.body.reasoning?.effort, undefined);
      assert.equal(hit.body.output_config?.effort, undefined);
      assert.equal(hit.body.reasoning_effort, undefined);
    };
    await callPi();
    assertUpstream(firstKey, 1);
    const logs = await f.api('/api/logs?app=pi&limit=10');
    assert.equal(logs.logs[0].app, 'pi');
    assert.equal(logs.logs[0].provider_app, 'claude');
    assert.equal(logs.logs[0].provider_id, created.id);

    await f.api(providerPath, 'PUT', {
      keys: [{ id: 'first', label: 'First', key: '' },
        { id: 'second', label: 'Second', key: secondKey }],
    });
    await f.api(providerPath, 'PUT', { active_key: 'second' });
    await callPi();
    assertUpstream(secondKey, 2);

    const syncCatalog = async () => {
      const current = await f.api('/api/pi/config');
      const result = await f.api('/api/pi/config', 'POST', { revision: current.revision, sync: true });
      assert.equal(result.selected, selected.id, 'sync must not replace the default');
      assert.equal(result.thinking_level, 'off');
      assert.equal(result.catalog_changed, false);
      assert.deepEqual(fs.readFileSync(f.files.settings), settingsBytes, 'sync must not write settings');
      return result;
    };
    const assertRemoved = async () => {
      const result = await syncCatalog();
      assert.equal(result.connected, false);
      assert.ok(result.models.every(model => model.provider_id !== created.id));
      assert.ok(result.models.some(model => model.provider_id === alternate.id));
      assert.ok(f.read('models').providers.mixrouter.models.every(model => model.id !== selected.id));
      const count = f.mock.requests.length;
      await callPi(503);
      assert.equal(f.mock.requests.length, count, 'removed routes must not call another channel');
    };
    await f.api(providerPath, 'PUT', { enabled: false });
    await assertRemoved();
    await f.api(providerPath, 'PUT', { enabled: true });
    assert.equal((await syncCatalog()).connected, true);
    await callPi();
    assertUpstream(secondKey, 3);
    await f.api(providerPath, 'DELETE');
    await assertRemoved();
  });
}
