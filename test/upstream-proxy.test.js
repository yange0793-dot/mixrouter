'use strict';
// 出站 CONNECT 代理:http 隧道、TLS 隧道(开启证书校验)、代理拒连/不可用时明确报错、环回直连。
// 生产流量经 MIXR_UPSTREAM_PROXY 出站(fake-IP 环境里上游域名直连会被 TLS 重置),
// 本机渠道(本地模型、mock 上游)则必须直连——隧道用例因此打本机非环回地址。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createProxyAgents, upstreamAgent, bypassed } = require('../lib/upstream-proxy');

const lanIP = () => {
  for (const list of Object.values(os.networkInterfaces()))
    for (const entry of list || []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  return '';
};
// closeAllConnections() 不清理升级后的 CONNECT socket,测试夹具单独登记两端并收尾。
const tunnelSockets = new WeakMap();
const trackTunnel = (server, socket) => {
  let set = tunnelSockets.get(server);
  if (!set) tunnelSockets.set(server, set = new Set());
  set.add(socket);
  // 隧道两端都要记:只掐代理侧,socket.pipe 会吊着上游那端不放
  socket.on('close', () => set.delete(socket));
};
function mockProxy({ refuse = false } = {}) {
  const tunnels = [];
  const server = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, clientSocket, head) => {
    tunnels.push({ authority: req.url, auth: req.headers['proxy-authorization'] || '' });
    trackTunnel(server, clientSocket);
    if (refuse) { clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const [host, port] = req.url.split(':');
    const target = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) target.write(head);
      target.pipe(clientSocket); clientSocket.pipe(target);
    });
    trackTunnel(server, target);
    const kill = () => { target.destroy(); clientSocket.destroy(); };
    target.on('error', kill); clientSocket.on('error', kill);
    target.on('close', () => clientSocket.destroy());
    clientSocket.on('close', () => target.destroy());
  });
  return { server, tunnels };
}
// 默认绑全接口:Linux 上 localhost 先解析 ::1,只绑 127.0.0.1 会让用例在 CI 上 ECONNREFUSED
const listen = (server, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, host, () => { server.removeListener('error', reject); resolve(); });
});
// 先停止接新连接,再清理 keep-alive 与 CONNECT;重复清理已关闭的夹具是安全的。
const close = server => new Promise((resolve, reject) => {
  server.close(error => {
    if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
    else resolve();
  });
  const tunnels = tunnelSockets.get(server);
  if (tunnels) for (const socket of tunnels) socket.destroy();
  server.closeAllConnections();
});
function agentsFor(t, url, options) {
  const agents = createProxyAgents(url, options);
  t.after(() => { agents.http.destroy(); agents.https.destroy(); });
  return agents;
}
const fetchThrough = (url, agent) => new Promise((resolve, reject) => {
  const transport = url.startsWith('https:') ? https : http;
  const req = transport.get(url, { agent }, res => {
    let text = ''; res.on('data', c => text += c);
    res.on('aborted', () => reject(new Error('上游响应中断')));
    res.on('error', reject);
    res.on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.setTimeout(10000, () => req.destroy(new Error('测试请求超时')));
  req.on('error', reject);
});

test('CONNECT 隧道:上游经代理转发,CONNECT 目标与凭据正确;连接复用;代理拒连时报错不静默直连', { timeout: 60000 }, async t => {
  const host = lanIP();
  if (!host) return t.skip('本机没有非环回 IPv4,隧道用例无法构造');
  const hits = [];
  const upstream = http.createServer((req, res) => {
    hits.push({ url: req.url, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('tunnel-ok');
  });
  await listen(upstream, '0.0.0.0');
  const { server: proxy, tunnels } = mockProxy();
  await listen(proxy);
  t.after(async () => { await Promise.all([close(upstream), close(proxy)]); });

  const port = upstream.address().port;
  const url = `http://${host}:${port}/v1/messages`;
  const agents = agentsFor(t, `http://user:p%40ss@127.0.0.1:${proxy.address().port}`);
  process.env.MIXR_UPSTREAM_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  t.after(() => { delete process.env.MIXR_UPSTREAM_PROXY; });

  let r = await fetchThrough(url, agents.http);
  assert.equal(r.text, 'tunnel-ok');
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0].authority, `${host}:${port}`);
  assert.equal(tunnels[0].auth, 'Basic ' + Buffer.from('user:p@ss').toString('base64'));
  assert.equal(hits[0].host, `${host}:${port}`, '隧道内请求保留真实 Host');
  // 同一 agent 复用隧道 socket:第二次请求不再新建 CONNECT
  await fetchThrough(url, agents.http);
  assert.equal(tunnels.length, 1, '连接复用,不重复 CONNECT');

  const refusal = mockProxy({ refuse: true });
  await listen(refusal.server);
  t.after(() => close(refusal.server));
  const refused = agentsFor(t, `http://127.0.0.1:${refusal.server.address().port}`);
  await assert.rejects(fetchThrough(url, refused.http), /CONNECT 403/);

  await close(proxy);
  const cached = upstreamAgent('http:');
  t.after(() => cached.destroy());
  assert.equal(typeof cached, 'object');
  await assert.rejects(fetchThrough(url, cached), /ECONNREFUSED|CONNECT/,
    '代理挂掉后明确失败,不回落直连');
});

// 上游刻意绑非环回 IPv4:环回本来就被 bypassed() 放行直连,拿它测「不进隧道」等于什么都没测。
test('渠道标 direct 就永不进隧道:隧道活着时也直连(CONNECT 计数器不涨)', { timeout: 60000 }, async t => {
  const host = lanIP();
  if (!host) return t.skip('本机没有非环回 IPv4,隧道用例无法构造');
  const upstream = http.createServer((req, res) => { res.writeHead(200); res.end('provider-direct'); });
  await listen(upstream, '0.0.0.0');
  t.after(() => close(upstream));
  const { server: proxy, tunnels } = mockProxy();
  await listen(proxy);
  t.after(() => close(proxy));
  // 一把**活着**的隧道:这样「拿不到 agent」只能归因于 direct,而不是隧道本身坏了
  process.env.MIXR_UPSTREAM_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  t.after(() => { delete process.env.MIXR_UPSTREAM_PROXY; });
  const url = `http://${host}:${upstream.address().port}/v1/messages`;

  assert.equal(typeof upstreamAgent('http:', { name: '没标的渠道' }), 'object', '没标 direct 的照旧进隧道');
  assert.equal(upstreamAgent('http:', { name: 'x' }), upstreamAgent('http:'),
    '同一个隧道 agent 实例(按代理 URL 缓存),不是每次新建一把');
  assert.equal((await fetchThrough(url, upstreamAgent('http:', {}))).text, 'provider-direct');
  assert.equal(tunnels.length, 1, '没标 direct 的这一次确实走了隧道');

  assert.equal(upstreamAgent('http:', { direct: true }), undefined, 'direct 渠道必须拿到「无 agent」=直连');
  assert.equal(upstreamAgent('http:', undefined), upstreamAgent('http:'), '不传 provider 的老调用点行为不变');
  // agent 为 undefined 时 node 退回默认 agent:请求要真能打出去,不能只在断言里「直连」
  assert.equal((await fetchThrough(url, upstreamAgent('http:', { direct: true }))).text, 'provider-direct');
  assert.equal(tunnels.length, 1, 'direct 渠道的连接没经过隧道');
});

test('环回上游不走隧道:挂上出站代理后本机渠道照常直连', { timeout: 60000 }, async t => {
  const upstream = http.createServer((req, res) => { res.writeHead(200); res.end('local-direct'); });
  await listen(upstream);
  t.after(() => close(upstream));
  const port = upstream.address().port;
  // 代理指向一个没人听的端口:环回请求若走隧道就会失败
  const agents = agentsFor(t, 'http://127.0.0.1:9');
  assert.equal((await fetchThrough(`http://127.0.0.1:${port}/v1/messages`, agents.http)).text, 'local-direct');
  assert.equal((await fetchThrough(`http://localhost:${port}/v1/messages`, agents.http)).text, 'local-direct');
  // 绕过表:环回恒绕过;MIXR_UPSTREAM_PROXY_BYPASS 里的域名(支持 . 后缀)也直连
  // (只验判定函数:本机 fake-IP 环境里不存在域名会被劫持,DNS 断言会挂)
  assert.equal(bypassed('localhost'), true);
  assert.equal(bypassed('127.0.0.1'), true);
  assert.equal(bypassed('[::1]'), true);
  assert.equal(bypassed('api.deepseek.com'), false);
  process.env.MIXR_UPSTREAM_PROXY_BYPASS = 'bypass.test, .internal.corp';
  t.after(() => { delete process.env.MIXR_UPSTREAM_PROXY_BYPASS; });
  assert.equal(bypassed('bypass.test'), true);
  assert.equal(bypassed('a.internal.corp'), true);
  assert.equal(bypassed('notinternal.corp'), false);
});

test('CONNECT 隧道:TLS 上游(自签 CA 校验开启)与 IP 主机无 SNI', { timeout: 60000 }, async t => {
  const host = lanIP();
  if (!host) return t.skip('本机没有非环回 IPv4,隧道用例无法构造');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('本机没有 openssl,跳过 TLS 隧道用例');
  // 本机 openssl 是 LibreSSL(不认 -extfile),SAN 走配置文件
  const cfg = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(cfg, ['[req]', 'distinguished_name = dn', 'x509_extensions = v3', 'prompt = no',
    '[dn]', 'CN = mixr-proxy-test', '[v3]', `subjectAltName = IP:${host},IP:127.0.0.1,DNS:localhost`,
    'basicConstraints = CA:TRUE', ''].join('\n'));
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    '-days', '2', '-config', cfg], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const ca = fs.readFileSync(path.join(dir, 'cert.pem'));

  const upstream = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: ca },
    (req, res) => { res.writeHead(200); res.end('tls-tunnel-ok'); });
  await listen(upstream, '0.0.0.0');
  const { server: proxy, tunnels } = mockProxy();
  await listen(proxy);
  t.after(async () => { await Promise.all([close(upstream), close(proxy)]); });

  const port = upstream.address().port;
  const url = `https://${host}:${port}/v1/responses`;
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const r = await fetchThrough(url, agentsFor(t, proxyUrl, { https: { ca } }).https);
  assert.equal(r.text, 'tls-tunnel-ok');
  assert.equal(tunnels[0].authority, `${host}:${port}`);
  // 证书未被信任时明确失败(不静默降级)
  await assert.rejects(fetchThrough(url, agentsFor(t, proxyUrl).https), /self.signed|unable to verify|CERT/i);
  // 环回 + TLS:直连路径也要能建起会话(绕过隧道,证书由 ca 信任)
  const local = await fetchThrough(`https://127.0.0.1:${port}/v1/responses`,
    agentsFor(t, 'http://127.0.0.1:9', { https: { ca } }).https);
  assert.equal(local.text, 'tls-tunnel-ok');
});
