'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const MIXCTL = path.resolve(__dirname, '../mixctl');
const KEY = 'cc:11111111-fixture';
function run(args, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MIXCTL, ...args], {
      env: { ...process.env, MIXUI_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}

test('mixctl sessions 无参数仍是原来的活跃对话列表', async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      sessions: [{ key: KEY, short: '11111111', app: 'claude', provider_name: '大渠道', reqs: 3, lastUsed: Date.now(), label: '对话',
        actual: { provider_name: '实际渠道' } }],
      cooldowns: [], session_ttl_min: 720, cooldown_s: 60,
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await run(['sessions'], server.address().port);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /活跃对话 1 个/);
  assert.match(result.output, /11111111/);
  assert.match(result.output, /实际渠道/);
  assert.ok(result.output.includes(KEY));
});


test('sessions help and rejected legacy commands do not contact the console', async t => {
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; res.writeHead(404); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  assert.equal((await run(['sessions', '--help'], port)).code, 0);
  for (const cmd of ['config', 'set-key', 'set-slot', 'clear-slot', 'reset']) {
    assert.equal((await run(['sessions', cmd, KEY], port)).code, 1);
  }
  assert.equal(requests, 0);
});
