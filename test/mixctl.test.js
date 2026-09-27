'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { codeRevision } = require('../lib/runtime-code');

function run(args, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'mixctl'), ...args], {
      env: { ...process.env, MIXUI_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}

test('mixctl status 比较运行源码指纹,旧进程和未知版本不得报告已生效', async t => {
  let revision = codeRevision(path.join(__dirname, '..'));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      version: 'test', uptime_s: 61, proxy_port: 8787, ui_port: 8788,
      code_revision: revision, stats: { reqs: 0, inTok: 0, outTok: 0 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const current = await run(['status'], port);
  assert.equal(current.code, 0);
  assert.match(current.output, /已加载当前源码/);
  revision = 'outdated';
  const stale = await run(['status'], port);
  assert.equal(stale.code, 1);
  assert.match(stale.output, /源码已更新,运行进程仍是旧版/);
  assert.match(stale.output, /mixctl restart/);
  revision = undefined;
  const unknown = await run(['status'], port);
  assert.equal(unknown.code, 1);
  assert.match(unknown.output, /无法核对已加载版本/);
  assert.doesNotMatch(unknown.output, /已加载当前源码/);
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ method: 'GET', url: '/api/state' })),
    '状态检查只读,不自动重启或写配置');
});

test('mixctl route zcode sends protocol and describes registration rather than active-session switching', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url, body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, live: { base_url: 'http://127.0.0.1:8787/v1' } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  for (const wire of ['anthropic', 'responses', 'chat']) {
    const result = await run(['route', 'zcode', wire], port);
    assert.equal(result.code, 0);
    assert.match(result.output, /已注册路由接入:ZCode/);
    assert.match(result.output, /未修改当前会话或默认模型/);
    assert.deepEqual(requests.pop(), { path: '/api/router/zcode', body: { wire_api: wire } });
  }
  await run(['route', 'zcode'], port);
  assert.equal(requests.pop().body.wire_api, 'anthropic');
  await run(['route', 'claude'], port);
  assert.deepEqual(requests.pop(), { path: '/api/router/claude', body: {} });
  const invalid = await run(['route', 'zcode', 'invalid'], port);
  assert.match(invalid.output, /协议必须/);
  assert.equal(requests.length, 0);
});

test('mixctl split --apply:服务端带回的备份轮换预警要打在终端上', async t => {
  // /api/claude/split 的 warnings 里并着两份:渠道库那份(drainStoreWarnings)与客户端配置那份
  // (switchClaudeRouter → backupWithWatch)。池满时最老那份在本次写入过程中已经被清掉,
  // 只留在服务端日志里的话,命令行用户看不见 —— 而这条命令恰好就是"改客户端配置"的那条。
  const WARN = '本次备份将顶掉 1 份 —— providers.json.bak-mixui-20260101-000000-000-abcd。';
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url, body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true, applied: true, warnings: [WARN],
        slots: [{ name: 'main', provider_name: 'Alpha', model: 'm' }, { name: 'subagent', provider_name: 'Beta', model: 'm2' }],
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const applied = await run(['split', 'p1', 'm', 'p2', 'm2', '--apply'], port);
  assert.equal(applied.code, 0);
  assert.ok(applied.output.includes(WARN), `预警必须露面;实得 ${JSON.stringify(applied.output)}`);
  assert.match(applied.output, /已写入 Claude Code 路由别名/, '成功那句不能被顶掉');
  assert.deepEqual(requests.pop(), {
    path: '/api/claude/split',
    body: { main: { provider: 'p1', model: 'm' }, subagent: { provider: 'p2', model: 'm2' }, apply: true },
  });
});

test('mixctl route:服务端带回的备份轮换预警要打在终端上(切换也会写渠道库)', async t => {
  // /api/router 写渠道库(saveStore),池满时会轮换掉最老那份备份 —— 它带的 warnings
  // 里既有客户端配置那份、也有渠道库那份。命令行不打印出来,用户就只看到"已切到路由模式"。
  const WARN = '本次备份将顶掉 1 份 —— providers.json.bak-mixui-20260101-000000-000-abcd。';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, live: { base_url: 'http://127.0.0.1:8787' }, warnings: [WARN] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const r = await run(['route', 'claude'], port);
  assert.equal(r.code, 0);
  assert.ok(r.output.includes(WARN), `预警必须露面;实得 ${JSON.stringify(r.output)}`);
  assert.match(r.output, /已切到路由模式/, '成功那句不能被顶掉');
});
