'use strict';
// 入口回归:带图请求被上游 4xx 拒绝后,代理把图改写为指路文本并**在原地重打一次**。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-vision-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'config.toml');
process.env.MIXR_IMAGE_INBOX = path.join(TMP, 'inbox');
process.env.MIXR_SSE_KEEPALIVE_MS = '0';
process.env.MIXR_CONV_RETRIES = '0';

let mod, upstream, proxy;
const bodies = [];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function request(port, endpoint, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path: endpoint, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
        'x-claude-code-session-id': 'vision-entry' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end(data);
  });
}
const messageBody = () => ({ model: 'vision-model', stream: true, max_tokens: 8,
  messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
    { type: 'text', text: '这是什么' }] }] });

before(async () => {
  upstream = http.createServer((req, res) => {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(parts).toString('utf8');
      bodies.push(raw);
      if (bodies.length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'images are not supported here' } }));
      }
      if (bodies.length === 3) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: message_start\ndata: {"type":"message_start","message":{"usage":{}}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const base_url = `http://127.0.0.1:${upstream.address().port}`;
  fs.writeFileSync(path.join(TMP, 'providers.json'), JSON.stringify({ claude: [
    { id: 'native', name: 'native', base_url, wire_api: 'anthropic', api_key: 'sk-fixture', enabled: true }], codex: [] }));
  fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify({ rules: [
    { id: 'r', app: 'claude', match: 'vision-model', provider: 'native', enabled: true }], default: {} }));
  mod = require('../mixrouter');
  proxy = await mod.listen(0, mod.proxyHandler);
});
after(async () => {
  await Promise.all([proxy, upstream].filter(Boolean).map(s => new Promise(res => { s.closeAllConnections(); s.close(res); })));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('带图被 4xx 拒绝 → 换指路文本原地重打一次,日志记真实调用数', async () => {
  const r = await request(proxy.address().port, '/v1/messages', messageBody());
  assert.equal(r.status, 200, r.text);
  assert.equal(bodies.length, 2, '只在原地重打一次');
  assert.match(bodies[0], /"type":"image"/, '第一次原样带图');
  assert.doesNotMatch(bodies[1], /"type":"image"/, '重打那次图必须已换成文本');
  assert.match(bodies[1], /识图中继/, '要有指路文本(未配置识图工具时降级成"本机未配置")');
  const files = fs.readdirSync(process.env.MIXR_IMAGE_INBOX);
  assert.equal(files.length, 1, '图片落盘一份');
  // 410 限流与载荷无关,换文本没用:不得因此改写重打
  const before = bodies.length;
  const limited = await request(proxy.address().port, '/v1/messages', messageBody());
  assert.equal(limited.status, 429);
  assert.equal(bodies.length, before + 1, '429 不参与带图改写重打');
  assert.match(bodies[bodies.length - 1], /"type":"image"/, '429 那一发仍是原样带图');
  assert.equal(fs.readdirSync(process.env.MIXR_IMAGE_INBOX).length, 1, '429 不落盘新图');
});
