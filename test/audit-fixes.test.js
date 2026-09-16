'use strict';
// AUDIT-2026-09-17.md 七条发现的行为回归。每条都钉住"以前真的会出事"的那个方向:
//   P1-1 整包 Responses JSON 丢思考 → 上游忽略 stream 直回 JSON 时,下一轮回传缺 reasoning_text
//   P1-2 渠道 PUT 校验失败仍污染内存配置 → 400 之后下一次保存把被拒的改动一起落盘
//   P1-3 Codex 切换把合法 TOML 写成重复键 → 带缩进的顶层键匹配不上,追加出重复键
//   P2-1 正常正文里的错误文案被当成上游错误 → 排查这类报错的对话被误杀/重复请求
//   P2-2 总超时不覆盖"未收齐响应头"阶段 → 持续补头字节的 upstream 能越过总预算
//   P2-3 同渠道重试不计入 attempts → 日志低报真实上游调用数
//   P2-4 字符串 input 绕过内容路由 → 同一句话写成数组能命中,写成字符串命不中
// 全部走本地桩,不连真实上游、不碰真实配置。
const { test, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-audit-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'config.toml');
process.env.MIXR_TOTAL_DEADLINE_MS = '1000';
process.env.MIXR_FIRST_HEADER_TIMEOUT_MS = '8000';       // 会被总 deadline 夹到 1000
process.env.MIXR_STREAM_FIRST_HEADER_TIMEOUT_MS = '8000'; // 同上:本文件要验的是总预算,不是首字节那一档
process.env.MIXR_NONSTREAM_TOTAL_TIMEOUT_MS = '8000';
process.env.MIXR_STREAM_IDLE_TIMEOUT_MS = '8000';
process.env.MIXR_SSE_KEEPALIVE_MS = '0';
process.env.MIXR_COOLDOWN_SEC = '60';
process.env.MIXR_MAX_ATTEMPTS = '2';
process.env.MIXR_CONV_RETRIES = '3';

const wire = require('../lib/wire-responses.js');

// ---------------------------------------------------------------- 桩上游
// mode 决定 /v1/responses 怎么回:ok(json) / dripHeaders(只补头字节,永不结束头)
let mode = 'json';
let jsonBody = null;
let jsonAlways = false;
const requests = [];
const sockets = new Set();
const server = http.createServer((req, res) => {
  const cs = [];
  req.on('data', c => cs.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(cs).toString('utf8') || '{}'); } catch {}
    requests.push({ url: req.url, body });
    if (mode === 'dripHeaders') {
      // 响应头永远收不齐:直接在 socket 上写半截头,每 20ms 补一个字节,永不发 \r\n\r\n。
      // 这样 socket 的空闲超时每次都被字节重置,只有端到端总预算收得住它(审计 P2-2 的复现形状)。
      // 不能用 res.writeHead:那会立刻把完整的头发出去,量的就成了"响应头已到、body 不收尾"那段
      try {
        req.socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n');
        const t = setInterval(() => { try { req.socket.write('x'); } catch {} }, 20);
        req.socket.on('close', () => clearInterval(t));
      } catch {}
      return;
    }
    if (mode === 'phraseSse') {
      // 转换线的 SSE:正文里引用那句上游报错文案,随后正常收尾。
      // 以前这里按文案做子串匹配,正常回答会被判成上游失败、整条掐成 aborted
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = o => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      sse({ type: 'response.created', response: { id: 'r1', model: body.model } });
      sse({ type: 'response.output_text.delta', output_index: 0, delta: '日志中出现 Could not find an existing deployment,请检查部署名称。' });
      sse({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 9 } } });
      return res.end();
    }
    if (mode === 'upstream500') {
      // 上游 5xx(New API 系网关常把错误挂在 SSE 皮里):报错原因必须进日志,
      // 否则事后翻 requests.jsonl 只看到 "status:500, err:''"——不知道上游说了什么
      res.writeHead(500, { 'content-type': 'text/event-stream' });
      return res.end(JSON.stringify({ error: { type: 'server_error', message: '配额池已耗尽 (trace_id=zzz)' } }));
    }
    if (req.url.includes('/responses')) {
      if (jsonAlways || !body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(jsonBody || {
          id: 'resp_1', object: 'response', status: 'completed', model: body.model,
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = o => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      sse({ type: 'response.created', response: { id: 'r1', model: body.model } });
      sse({ type: 'response.output_text.delta', output_index: 0, delta: '转换流内容' });
      sse({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: 'direct' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } }));
  });
});
server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

let mod, proxySrv, uiSrv, proxyPort, uiPort, upPort;

function rawRequest(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const creq = http.request({
      hostname: '127.0.0.1', port, method, path: reqPath,
      headers: { ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, cres => {
      const cs = [];
      cres.on('data', c => cs.push(c));
      cres.on('end', () => resolve({ status: cres.statusCode, headers: cres.headers, text: Buffer.concat(cs).toString('utf8') }));
      cres.on('error', reject);
    });
    creq.on('error', reject);
    if (data) creq.write(data);
    creq.end();
  });
}

function lastRequestLog() {
  const lines = fs.readFileSync(path.join(TMP, 'logs', 'requests.jsonl'), 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('setup:一个 responses 型 claude 渠道 + 一个直通渠道', async () => {
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  upPort = server.address().port;
  server.unref();
  fs.mkdirSync(path.join(TMP, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'providers.json'), JSON.stringify({
    version: 2, current: { claude: 'pconv', codex: null },
    claude: [
      { id: 'pconv', name: '转换', base_url: `http://127.0.0.1:${upPort}`, api_key: 'sk-c', enabled: true, models: ['claude-conv'], wire_api: 'responses' },
      { id: 'pdir', name: '直通', base_url: `http://127.0.0.1:${upPort}`, api_key: 'sk-d', enabled: true, models: ['claude-direct'] },
      { id: 'pkeep', name: '别动我', base_url: 'https://keep.example.com', api_key: 'sk-keep', enabled: true, models: ['keep-model'] },
    ],
    codex: [],
  }));
  fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify({
    rules: [
      { id: 'rconv', match: 'claude-conv', provider: 'pconv', model: 'claude-conv', enabled: true },
      { id: 'rdir', match: 'claude-direct', provider: 'pdir', model: 'claude-direct', enabled: true },
    ],
    default: { provider: 'pdir', model: 'claude-direct' },
  }));
  mod = require('../mixrouter.js');
  proxySrv = await mod.listen(0, mod.proxyHandler);
  uiSrv = await mod.listen(0, mod.apiHandler);
  proxyPort = proxySrv.address().port;
  uiPort = uiSrv.address().port;
  proxySrv.unref(); uiSrv.unref();
});

// ---------------------------------------------------------------- P1-1 整包 JSON 丢思考
test('P1-1 整包 Responses JSON:reasoning 要翻成 thinking 块,不丢明文思考', () => {
  const msg = wire.responsesToAnthropic({
    id: 'resp_x', status: 'completed', model: 'gpt-6-astra',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '先看文件' }] },
      { type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{"p":"a.txt"}' },
    ],
    usage: { input_tokens: 10, output_tokens: 3 },
  }, 'gpt-6-astra');
  assert.strictEqual(msg.content[0].type, 'thinking', 'reasoning item 必须留下 thinking 块');
  assert.strictEqual(msg.content[0].thinking, '先看文件');
  assert.strictEqual(msg.content[1].type, 'tool_use');
  assert.strictEqual(msg.stop_reason, 'tool_use');
});

test('P1-1 reasoning 只有 summary 形状 / 空文本时不产出空 thinking 块', () => {
  const fromSummary = wire.responsesToAnthropic({ status: 'completed', model: 'm', output: [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: '摘要思考' }] },
    { type: 'message', content: [{ type: 'output_text', text: '答' }] },
  ] }, 'm');
  assert.strictEqual(fromSummary.content[0].type, 'thinking');
  assert.strictEqual(fromSummary.content[0].thinking, '摘要思考');

  // 只剩加密内容 / 空 content:没有明文可回传,不该产出空思考块(实测空 content 回传一样 400)
  const onlyEncrypted = wire.responsesToAnthropic({ status: 'completed', model: 'm', output: [
    { type: 'reasoning', encrypted_content: 'zzz', content: [] },
    { type: 'message', content: [{ type: 'output_text', text: '答' }] },
  ] }, 'm');
  assert.deepStrictEqual(onlyEncrypted.content.map(c => c.type), ['text']);
});

test('P1-1 上游忽略 stream 直回 JSON:客户端仍能拿到思考,且能原样回传', async () => {
  jsonAlways = true;
  jsonBody = {
    id: 'resp_j', object: 'response', status: 'completed', model: 'conv-model',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'JSON 线的思考' }] },
      { type: 'function_call', call_id: 'cj', name: 'Bash', arguments: '{"cmd":"ls"}' },
    ],
    usage: { input_tokens: 9, output_tokens: 4 },
  };
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'claude-conv', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
  });
  jsonAlways = false; jsonBody = null;
  assert.strictEqual(r.status, 200);
  const j = JSON.parse(r.text);
  assert.strictEqual(j.content[0].type, 'thinking');
  assert.strictEqual(j.content[0].thinking, 'JSON 线的思考');
  assert.strictEqual(j.content[1].type, 'tool_use');
  assert.strictEqual(j.stop_reason, 'tool_use');
});

// ---------------------------------------------------------------- P2-1 错误文案误判
test('P2-1 正常正文里引用上游报错文案:不得被当成上游失败', async () => {
  const answer = '日志中出现 Could not find an existing deployment,请检查部署名称。';
  jsonAlways = true;
  jsonBody = {
    id: 'resp_q', object: 'response', status: 'completed', model: 'conv-model',
    output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }],
    usage: { input_tokens: 9, output_tokens: 20 },
  };
  const before = requests.length;
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'claude-conv', max_tokens: 32, messages: [{ role: 'user', content: '这个报错怎么解' }] },
  });
  jsonAlways = false; jsonBody = null;
  assert.strictEqual(r.status, 200, `正常回答不该被判成失败:${r.text}`);
  const j = JSON.parse(r.text);
  assert.strictEqual(j.type, 'message');
  assert.ok(j.content[0].text.includes('Could not find an existing deployment'), '正文要原样送达');
  assert.strictEqual(requests.length, before + 1, '正常回答不得触发重试(重复请求)');
});

test('P2-1 转换线 SSE:正文里出现错误文案,不得被掐成 aborted', async () => {
  // 文案出现在**正文增量**里(不是独立 error 事件),随后是正常 completed。
  // 以前按文案做子串匹配,这条正常回答会被判成上游失败、不发 message_stop
  mode = 'phraseSse';
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'claude-conv', max_tokens: 32, stream: true, messages: [{ role: 'user', content: '这个报错怎么解' }] },
  });
  mode = 'json';
  assert.strictEqual(r.status, 200);
  assert.ok(r.text.includes('event: message_stop'), `正常回答必须正常收尾,实际:${r.text}`);
  assert.ok(!r.text.includes('event: error'), '不得补协议级 error');
  assert.strictEqual(lastRequestLog().err_class, '', '正常回答不该记错误分类');
});

// ---------------------------------------------------------------- P2-2 头阶段越过总预算
test('P2-2 上游只补响应头字节、永不收齐:总预算必须收得住', async () => {
  mode = 'dripHeaders';
  const t0 = Date.now();
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'claude-direct', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'drip' }] },
  });
  mode = 'json';
  const ms = Date.now() - t0;
  const log = lastRequestLog();
  assert.ok(ms < 2500, `必须被总预算(1000ms)收住,实际 ${ms}ms`);
  assert.strictEqual(log.err_class, 'timeout', `必须如实记 timeout,实际 ${log.err_class}: ${log.err}`);
  assert.ok(log.err.includes('总预算'), `实际:${log.err}`);
  assert.ok(r.status >= 500, `客户端要拿到明确的失败状态,实际 ${r.status}`);
  assert.notStrictEqual(r.status, 499, '不能记成 client closed');
});

// ---------------------------------------------------------------- P2-3 attempts 低报
test('P2-3 同渠道重试要计入 attempts:日志反映真实上游调用数', async () => {
  // 上游持续 5xx,MIXR_CONV_RETRIES=3、候选只有 1 个 → 真实调用 = 1+3 = 4 次
  const failSrv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"message":"boom"}}'); });
  });
  await new Promise(ok => failSrv.listen(0, '127.0.0.1', ok));
  const failPort = failSrv.address().port;
  failSrv.unref();
  const state = mod._state;
  const savedStore = state.store;
  const savedRoutes = state.routes;
  state.store = { claude: [{ id: 'pdie', name: '持续5xx', base_url: `http://127.0.0.1:${failPort}`, api_key: 'sk-x', enabled: true, wire_api: 'responses', models: ['die-model'] }], codex: [] };
  state.routes = { rules: [{ id: 'rdie', match: 'die-model', provider: 'pdie', model: 'die-model', enabled: true }], default: { provider: 'pdie', model: 'die-model' } };
  let hits = 0;
  failSrv.on('request', () => { hits++; });
  try {
    const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
      body: { model: 'die-model', max_tokens: 16, messages: [{ role: 'user', content: 'x' }] },
    });
    const log = lastRequestLog();
    assert.ok(r.status >= 400, '持续 5xx 最终要失败');
    assert.strictEqual(log.attempts, hits, `日志 attempts(${log.attempts})必须等于真实上游调用数(${hits})`);
    assert.ok(hits > 1, `这个形状本来就该重试,实际上游调用 ${hits} 次`);
  } finally {
    state.store = savedStore;
    state.routes = savedRoutes;
    failSrv.close();
  }
});

test('P2-3 一次请求的上游调用上限按实测上界给出,且不误杀带图改写重打', async () => {
  const h = JSON.parse((await rawRequest(uiPort, 'GET', '/api/health')).text);
  assert.strictEqual(h.settings.max_attempts, 2);
  assert.strictEqual(h.settings.conversion_retries, 3);
  // 上界 = 候选渠道数 + 换 key 重试数(整条请求共用)+ 带图改写重打 1 次。
  // 不能用乘法:MA=3/CR=0 时乘法给 3,会把带图那次合法重打拦掉(实测误杀过)
  assert.strictEqual(h.settings.max_upstream_calls, 2 + 3 + 1, '上界要显式暴露,且按实测口径算');
});

test('P2-3 上界不得拦掉带图被拒后的改写重打(relayInstead 是一次性合法重试)', async () => {
  // 全 500 的桩:带图请求第一次被拒 → 改写重打 → 仍失败。
  // MA=2/CR=3 的上界是 6,远够用;这条钉的是"闸门不会在正常路径上先开火"
  const bad = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"message":"boom"}}'); });
  });
  await new Promise(ok => bad.listen(0, '127.0.0.1', ok));
  let hits = 0;
  bad.on('request', () => { hits++; });
  bad.unref();
  const state = mod._state;
  const savedStore = state.store, savedRoutes = state.routes;
  const port = bad.address().port;
  state.store = { claude: [
    { id: 'pimg', name: '拒图', base_url: `http://127.0.0.1:${port}`, api_key: 'k', enabled: true, models: ['img-model'] },
  ], codex: [] };
  state.routes = { rules: [{ id: 'rimg', match: 'img-model', provider: 'pimg', model: 'img-model', enabled: true }], default: { provider: 'pimg', model: 'img-model' } };
  try {
    await rawRequest(proxyPort, 'POST', '/v1/messages', {
      body: { model: 'img-model', max_tokens: 16, messages: [{ role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      ] }] },
    });
    const log = lastRequestLog();
    assert.strictEqual(log.err_class === 'too_many_attempts', false,
      `带图改写重打不该被调用上限拦掉:${log.err}`);
    assert.ok(hits >= 2, `改写后应当重打过一次,实际上游调用 ${hits} 次`);
  } finally {
    state.store = savedStore; state.routes = savedRoutes;
    bad.close();
  }
});

// ---------------------------------------------------------------- P1-2 PUT 校验失败不得污染配置
test('P1-2 渠道 PUT 被拒后内存配置一字不动,也不影响后续保存', async () => {
  const before = JSON.parse((await rawRequest(uiPort, 'GET', '/api/state')).text)
    .providers.claude.find(p => p.id === 'pkeep');
  // 先改一个合法字段、再带一个非法 base_url:整个请求必须原子失败
  const bad = await rawRequest(uiPort, 'PUT', '/api/providers/pkeep', {
    body: { enabled: false, name: '被拒的名字', base_url: 'javascript:alert(1)' },
  });
  assert.strictEqual(bad.status, 400);
  const after = JSON.parse((await rawRequest(uiPort, 'GET', '/api/state')).text)
    .providers.claude.find(p => p.id === 'pkeep');
  assert.strictEqual(after.enabled, before.enabled, '被拒的请求不得停用渠道');
  assert.strictEqual(after.name, before.name, '被拒的请求不得改名');
  assert.strictEqual(after.base_url, before.base_url, 'base_url 不得被改');

  // 再保存另一个渠道:被拒的改动绝不能借这次保存落盘
  const other = JSON.parse((await rawRequest(uiPort, 'POST', '/api/providers', {
    body: { app: 'claude', name: '另一个', base_url: 'https://other.example.com', api_key: 'sk-o' },
  })).text);
  await rawRequest(uiPort, 'PUT', `/api/providers/${other.id}`, { body: { note: '触发一次保存' } });
  const onDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'providers.json'), 'utf8'))
    .claude.find(p => p.id === 'pkeep');
  assert.strictEqual(onDisk.enabled, before.enabled, '被拒的改动不得借下一次保存写进磁盘');
  assert.strictEqual(onDisk.name, before.name);
  assert.strictEqual(onDisk.base_url, before.base_url);
  await rawRequest(uiPort, 'DELETE', `/api/providers/${other.id}`);
});

test('P1-2 合法的 PUT 仍然照常生效(原子化不能把正常保存也挡掉)', async () => {
  const ok = await rawRequest(uiPort, 'PUT', '/api/providers/pkeep', { body: { note: '正常备注', enabled: true } });
  assert.strictEqual(ok.status, 200);
  const now = JSON.parse((await rawRequest(uiPort, 'GET', '/api/state')).text)
    .providers.claude.find(p => p.id === 'pkeep');
  assert.strictEqual(now.note, '正常备注');
  assert.strictEqual(now.enabled, true);
});

// ---------------------------------------------------------------- P1-3 Codex 切换重复键
test('P1-3 顶层键带合法缩进时,切换不得写出重复键', () => {
  const file = process.env.MIXR_CODEX_CONFIG;
  fs.writeFileSync(file, [
    '  model = "gpt-5"',
    '  model_provider = "old"',
    '',
    '[model_providers.custom]',
    'name = "user"',
    '',
  ].join('\n'));
  mod.writeCodexConfig({ section: 'mixr-t', name: 'T', base_url: 'http://127.0.0.1:1', api_key: 'sk', wire_api: 'responses', model: 'gpt-5.1' });
  const text = fs.readFileSync(file, 'utf8');
  assert.strictEqual(text.match(/^\s*model\s*=/gm).length, 1, `顶层 model 只能有一条:\n${text}`);
  assert.strictEqual(text.match(/^\s*model_provider\s*=/gm).length, 1, `顶层 model_provider 只能有一条:\n${text}`);

  // 真解析一遍:XML/TOML 解析器说得算,不能只看行数
  const { execFileSync } = require('node:child_process');
  const py = `
import tomllib, sys
with open(sys.argv[1], 'rb') as f:
    d = tomllib.load(f)
assert d['model_provider'] == 'mixr-t', d.get('model_provider')
print('ok')
`;
  const out = execFileSync('python3', ['-c', py, file], { encoding: 'utf8' }).trim();
  assert.strictEqual(out, 'ok', 'Python tomllib 必须能解析切换后的文件');
});

// ---------------------------------------------------------------- P2-4 字符串 input 绕过内容路由
test('P2-4 字符串 input 与等价数组一样能命中 when.body 内容分流', () => {
  const { bodyRouteText } = mod;
  const asString = bodyRouteText({ instructions: 'sys', input: 'please summarize this' });
  const asArray = bodyRouteText({ instructions: 'sys', input: [{ role: 'user', content: 'please summarize this' }] });
  assert.ok(asString.includes('please summarize this'), '字符串 input 必须参与匹配');
  assert.strictEqual(asString, asArray, '两种等价形状的匹配文本必须一致');

  const rule = { when: { body: 'summarize' } };
  const ctxOf = b => ({ bodyText: () => bodyRouteText(b) });
  assert.strictEqual(mod.matchWhen(rule, ctxOf({ input: 'please summarize this' })), true);
  assert.strictEqual(mod.matchWhen(rule, ctxOf({ input: [{ role: 'user', content: 'please summarize this' }] })), true);
  // 空串 input 不该凭空产出匹配文本
  assert.strictEqual(bodyRouteText({ input: '' }), '');
});

// ---------------------------------------------------------------- 二轮自查新发现
// 这三条是修完审计报告后自己继续排查时发现的,不在原报告里
test('删除渠道必须解开引用它的路由,不留僵尸引用', async () => {
  const created = JSON.parse((await rawRequest(uiPort, 'POST', '/api/providers', {
    body: { app: 'claude', name: '待删', base_url: 'https://del.example.com', api_key: 'sk-del', models: ['del-model'] },
  })).text);
  const id = created.id;
  const savedRules = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  // 一批规则:单选引用、池引用、default 引用、以及一个无关规则
  await rawRequest(uiPort, 'PUT', '/api/routes', { body: { rules: [
    { id: 'rd1', match: 'del-a', provider: id, model: '', enabled: true },
    { id: 'rd2', match: 'del-b', pool: [{ provider: id }, { provider: 'pdir' }], strategy: 'round_robin', enabled: true },
    { id: 'rd3', match: 'keep', provider: 'pdir', model: '', enabled: true },
  ], default: { provider: id, model: '' } } });
  await rawRequest(uiPort, 'DELETE', `/api/providers/${id}`);

  const st = JSON.parse((await rawRequest(uiPort, 'GET', '/api/state')).text);
  assert.strictEqual(st.routes.rules.find(r => r.id === 'rd1').provider, '', '单选引用要清空');
  assert.deepStrictEqual(st.routes.rules.find(r => r.id === 'rd2').pool.map(m => m.provider), ['pdir'], '池里的引用要摘掉,别的成员留着');
  assert.strictEqual(st.routes.default.provider, '', 'default 的引用也要清');
  assert.strictEqual(st.routes.rules.find(r => r.id === 'rd3').provider, 'pdir', '无关规则不许动');
  // 落盘也要一致:控制台刷新后不能又看到僵尸引用
  const onDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  assert.ok(!JSON.stringify(onDisk).includes(id), '磁盘上不该再留已删渠道的 id');

  await rawRequest(uiPort, 'PUT', '/api/routes', { body: savedRules });
});

test('控制台写接口拒绝跨站来源(CSRF/DNS-rebinding)', async () => {
  const post = (headers) => rawRequest(uiPort, 'POST', '/api/providers', {
    headers, body: { app: 'claude', name: '跨站', base_url: 'https://csrf.example.com', api_key: 'sk-csrf' },
  });
  // 浏览器发的跨站请求带 Sec-Fetch-Site: cross-site
  const cross = await post({ 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example.com' });
  assert.strictEqual(cross.status, 403, '跨站写必须被拒');
  // 只有 Origin、且与 Host 不一致:同样拒
  const originOnly = await post({ Origin: 'https://evil.example.com' });
  assert.strictEqual(originOnly.status, 403, 'Origin 与 Host 不一致必须拒');
  // 同源控制台必须放行
  const same = await post({ Origin: `http://127.0.0.1:${uiPort}`, 'Sec-Fetch-Site': 'same-origin' });
  assert.strictEqual(same.status, 200, '同源控制台不能被误拦');
  if (same.status === 200) await rawRequest(uiPort, 'DELETE', `/api/providers/${JSON.parse(same.text).id}`);
  // 本机 CLI / mixctl 不发 Origin,照常放行(这不是鉴权,只是拦浏览器跨站)
  const cli = await post({});
  assert.strictEqual(cli.status, 200, '无 Origin 的本机客户端必须放行');
  if (cli.status === 200) await rawRequest(uiPort, 'DELETE', `/api/providers/${JSON.parse(cli.text).id}`);
  // 读接口不受影响
  assert.strictEqual((await rawRequest(uiPort, 'GET', '/api/state')).status, 200);
});

// ---------------------------------------------------------------- 三轮自查
// 起因:线上 routes.json 里真有一条 match="kimi-k3" 的规则指向早已删除的渠道,
// 请求打上去 503 却说"没有匹配的路由,或路由未绑定渠道"——控制台里那条规则显示着"已绑定"。
// 而且这条悬空规则会把**后面所有规则和兜底一起挡住**,不光是它自己失效。
test('PUT /api/routes 拒绝指向不存在渠道的规则(写上就拦,而不是等请求时 503)', async () => {
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  const put = b => rawRequest(uiPort, 'PUT', '/api/routes', { body: b });
  // 单选目标
  const single = await put({ rules: [{ id: 'rg1', match: 'm', provider: '早就删了的渠道', model: '' }], default: {} });
  assert.strictEqual(single.status, 400, '单选目标指向幽灵渠道必须被拒');
  assert.match(JSON.parse(single.text).error, /rg1/);
  assert.match(JSON.parse(single.text).error, /早就删了的渠道/);
  // 池成员
  const pooled = await put({ rules: [{ id: 'rg2', match: 'm', pool: [{ provider: 'pdir' }, { provider: '幽灵' }] }], default: {} });
  assert.strictEqual(pooled.status, 400, '池里的幽灵成员同样要拦');
  assert.match(JSON.parse(pooled.text).error, /池成员 2/);
  // 兜底路由
  const def = await put({ rules: [], default: { provider: '幽灵' } });
  assert.strictEqual(def.status, 400, '兜底路由指向幽灵渠道也要拦');
  assert.match(JSON.parse(def.text).error, /兜底路由/);
  // 被拒的写入不得落盘、不得生效
  const onDisk = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  assert.ok(!JSON.stringify(onDisk).includes('幽灵'), '被拒的路由不得落盘');
  // 合法写入照常放行(空 provider = 未绑定,必须仍然允许)
  const ok = await put({ rules: [{ id: 'rok', match: 'm', provider: 'pdir' }, { id: 'rnone', match: 'x', provider: '' }], default: { provider: '' } });
  assert.strictEqual(ok.status, 200, '合法路由与"未绑定"必须放行');
  await put(saved);
});

test('路由命中但目标渠道已删除时报错要点名规则与渠道,不糊成"没有匹配的路由"', async () => {
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  // 直接塞进内存:模拟"routes.json 是手改的 / 从旧备份恢复的"这种绕过接口校验的情形
  mod._state.routes = {
    rules: [{ id: 'rkimighost', match: 'kimi-k3', provider: '已删除的渠道', model: 'kimi-k3', priority: 10, enabled: true }],
    default: { provider: 'pdir', model: '' },
  };
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'kimi-k3', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.strictEqual(r.status, 503);
  const j = JSON.parse(r.text);
  assert.strictEqual(j.error.type, 'no_route_error');
  assert.match(j.error.message, /rkimighost/, '要点名是哪条规则');
  assert.match(j.error.message, /已删除的渠道/, '要点名是哪个渠道没了');
  assert.ok(!/没有匹配的路由/.test(j.error.message), '不能再报成"没有匹配的路由"');

  // 兜底路由本身 rule=null,这条分支不能去读 rule.id(曾经直接 TypeError 崩在请求里)
  mod._state.routes = { rules: [], default: { provider: '已删除的渠道', model: '' } };
  const d = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'whatever', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.strictEqual(d.status, 503, '兜底指向幽灵渠道要 503,不能崩');
  assert.match(JSON.parse(d.text).error.message, /兜底路由/);
  assert.match(JSON.parse(d.text).error.message, /已删除的渠道/);

  // 池里混了幽灵成员、但有可用成员时:照常放行(池的意义就是绕开不可用的)
  mod._state.routes = {
    rules: [{ id: 'rmix', match: 'kimi-k3', pool: [{ provider: '已删除的渠道' }, { provider: 'pdir' }], model: 'claude-direct', enabled: true }],
    default: { provider: 'pdir', model: '' },
  };
  const ok = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'kimi-k3', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.strictEqual(ok.status, 200, '池里有可用成员时必须照常转发');

  mod._state.routes = { rules: saved.rules, default: saved.default };
});

test('启动时把僵尸引用喊出来(reportGhostRoutes)', async () => {
  const savedRules = mod._state.routes.rules, savedDef = mod._state.routes.default;
  mod._state.routes = { rules: [{ id: 'rzombie', match: 'kimi-k3', provider: '已删除的渠道', model: '' }], default: { provider: '' } };
  const warns = [];
  const orig = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  let bad;
  try { bad = mod.reportGhostRoutes(); } finally { console.warn = orig; }
  mod._state.routes = { rules: savedRules, default: savedDef };
  assert.strictEqual(bad.length, 1, '要报出这一处');
  assert.match(bad[0], /rzombie/);
  assert.match(bad[0], /已删除的渠道/);
  assert.strictEqual(warns.length, 1, '要打一条警告');
  assert.match(warns[0], /僵尸引用/);
  // 没有僵尸引用时不能瞎喊
  assert.deepStrictEqual(mod.reportGhostRoutes(), []);
});

test('声明了协议组却绑另一组渠道的规则被拒(否则规则会静默失效)', async () => {
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  // pconv 是 claude 组渠道;声明 codex 组却绑它 → poolMembers 在 codex 组里找不到,规则静默变"未绑定"
  const bad = await rawRequest(uiPort, 'PUT', '/api/routes', {
    body: { rules: [{ id: 'rbad', match: 'm', app: 'codex', provider: 'pconv', model: '' }], default: {} },
  });
  assert.strictEqual(bad.status, 400, '跨组绑定必须被拒');
  assert.match(JSON.parse(bad.text).error, /rbad/);
  // 没声明 app 的规则允许只服务另一组(另一组会跳过它),必须放行
  const ok = await rawRequest(uiPort, 'PUT', '/api/routes', {
    body: { rules: [{ id: 'rother', match: 'm', provider: 'pconv', model: '' }], default: {} },
  });
  assert.strictEqual(ok.status, 200, '未声明组的规则不能误拦');
  await rawRequest(uiPort, 'PUT', '/api/routes', { body: saved });
});

test('上游 5xx 的原因必须落进请求日志,不能只留一个光秃秃的状态码', async () => {
  // 线上 9935 条记录里 649 条 5xx,其中 613 条 err 是空串:客户端拿到了原因、
  // 日志里却没有,事后排查"某渠道为什么 500"只能从零开始。这条钉住它。
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'routes.json'), 'utf8'));
  mode = 'upstream500';
  try {
    await rawRequest(uiPort, 'PUT', '/api/routes', { body: { rules: [{ id: 'r500', match: 'claude-conv', provider: 'pconv', model: 'claude-conv' }], default: {} } });
    const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
      body: { model: 'claude-conv', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.strictEqual(r.status, 500, '上游状态码要如实转发');
    const log = lastRequestLog();
    assert.strictEqual(log.status, 500);
    assert.ok(log.err, 'err 不能是空的——否则事后完全不知道上游为什么失败');
    assert.match(log.err, /配额池已耗尽/, '要把上游给的原因记下来');
    assert.match(log.err, /trace_id=zzz/, '上游的追踪号也要留着');
  } finally {
    mode = 'json';
    await rawRequest(uiPort, 'PUT', '/api/routes', { body: saved });
  }
});

test('畸形消息数组不能掀翻进程(messages 元素是 null/数字)', async () => {
  // 客户端拼错一个 null 就能让 firstUserText 抛 TypeError。生产里有 uncaughtException
  // 兜底,进程不会死,但这条请求会**没有任何响应**地挂在那儿,客户端一直等到自己的超时。
  const bad = [
    { model: 'claude-conv', max_tokens: 8, messages: [null] },
    { model: 'claude-conv', max_tokens: 8, messages: [7] },
    { model: 'claude-conv', max_tokens: 8, messages: ['str'] },
    { model: 'claude-conv', max_tokens: 8, messages: [null, { role: 'user', content: 'hi' }] },
    { model: 'claude-conv', max_tokens: 8, messages: [{ role: 'user', content: [null, 7] }] },
  ];
  for (const body of bad) {
    const r = await rawRequest(proxyPort, 'POST', '/v1/messages', { body });
    assert.ok(r.status >= 200 && r.status < 600, `${JSON.stringify(body.messages)} 必须拿到一个真响应,实际 ${r.status}`);
    assert.notStrictEqual(r.status, undefined);
  }
  // 服务端还活着
  assert.strictEqual((await rawRequest(uiPort, 'GET', '/api/state')).status, 200);
});

test('超长模型名不得把响应头撑爆(客户端会拿到 HPE_HEADER_OVERFLOW 而不是状态码)', async () => {
  // x-mixrouter-model 直接把请求里的模型名回写进响应头,而模型名是客户端说了算的。
  // 几十 KB 的模型名会让响应头越过 Node 的 16KB 上限,客户端拿到的是协议级报错,
  // 连一个 HTTP 状态码都看不到——比"模型名太长"难查得多。
  for (const n of [8000, 30000, 100000]) {
    const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
      body: { model: `${'m'.repeat(n)}`, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.ok(r.status >= 200 && r.status < 600, `模型名长 ${n} 时必须正常回一个 HTTP 响应,实际 ${r.status}`);
    const modelHeader = r.headers['x-mixrouter-model'];
    if (modelHeader !== undefined) assert.ok(modelHeader.length <= 256, `响应头里的模型名必须被截断,实际 ${modelHeader.length}`);
  }
  // 超长会话 id 走的是同一个 safeHeader
  const r = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    headers: { 'x-claude-code-session-id': 's'.repeat(50000) },
    body: { model: 'claude-conv', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.ok(r.status >= 200 && r.status < 600, '超长会话 id 不能撑爆响应头');
});

test('超深嵌套的请求体不能把请求挂死(JSON.parse 的 RangeError 不是 catch 得住的语法错)', async () => {
  // 171KB 体积配 5000 层嵌套就能稳定复现:JSON.parse 递归爆栈 → RangeError 抛出 →
  // 客户端零响应(干等到自己的超时),日志里一行都没有。深度扫描放在 parse 之前拦掉。
  for (const depth of [300, 5000, 20000]) {
    let inner = '{"type":"image","source":{"type":"base64","media_type":"image/png","data":"aGk="}}';
    for (let i = 0; i < depth; i++) inner = `{"type":"tool_result","content":[${inner}]}`;
    const raw = `{"model":"claude-conv","max_tokens":8,"messages":[{"role":"user","content":[${inner}]}]}`;
    const r = await rawRequest(proxyPort, 'POST', '/v1/messages', { body: raw });
    assert.strictEqual(r.status, 400, `嵌套 ${depth} 层必须干净拒绝,实际 ${r.status}`);
    assert.match(JSON.parse(r.text).error.message, /嵌套/);
  }
  // 正常深度的请求照常放行(嵌套十几层是真实请求的常态)
  const ok = await rawRequest(proxyPort, 'POST', '/v1/messages', {
    body: { model: 'claude-conv', max_tokens: 8, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'hi' }] }] }] },
  });
  assert.notStrictEqual(ok.status, 400, '正常嵌套不能被误拦');
});

test('深嵌套的图片块不能让识图中继爆栈(改迭代后也不能死循环)', async () => {
  const relay = require('../lib/image-relay.js');
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } };
  // 上万层嵌套:递归实现会抛 RangeError(请求挂起)
  let node = { type: 'tool_result', content: [img] };
  for (let i = 0; i < 20000; i++) node = { type: 'tool_result', content: [node] };
  const body = { model: 'm', messages: [{ role: 'user', content: [node] }] };
  assert.strictEqual(relay.count(body), 1, '深嵌套里的那张图要数得到');
  assert.strictEqual(relay.rewrite(body), 1, '要真的改写掉,不能爆栈');
  // 自引用数组:迭代版曾经在这里空转 CPU(比抛异常更糟),visited 集合要挡住它
  const cyc = { type: 'tool_result', content: [] };
  cyc.content.push(cyc);
  const start = Date.now();
  const cycBody = { model: 'm', messages: [cyc] };
  assert.strictEqual(relay.count(cycBody), 0, '环形结构不能数出图来');
  relay.rewrite(cycBody);
  assert.ok(Date.now() - start < 2000, '环形结构不能死循环空转');
});

test('count 与 rewrite 的判据必须一致(否则白打一次上游)', async () => {
  const relay = require('../lib/image-relay.js');
  // 形状不规范的 image 块:rewrite 改不了,count 就不该数它——
  // 否则 count>0 会触发"改写后重打",实际改了 0 张,白烧一次渠道额度
  const weird = { type: 'image', source: {} };
  const body = { model: 'm', messages: [{ role: 'user', content: [weird] }] };
  assert.strictEqual(relay.count(body), relay.rewrite(body), 'count 必须等于 rewrite 实际能改写的张数');
  // 正常的两种形状仍是 1
  for (const src of [{ type: 'base64', media_type: 'image/png', data: 'aGk=' }, { type: 'url', url: 'https://x/y.png' }]) {
    const b = { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: src }] }] };
    assert.strictEqual(relay.count(b), 1);
  }
});

test('渠道列表与状态接口都不出明文 Key', async () => {
  for (const p of ['/api/state', '/api/health', '/api/routes', '/api/slots']) {
    const r = await rawRequest(uiPort, 'GET', p);
    assert.ok(!r.text.includes('sk-c'), `${p} 不得含明文 Key`);
    assert.ok(!/"api_key"\s*:\s*"[^"]+"/.test(r.text), `${p} 不得带 api_key 字段明文`);
  }
});

after(() => {
  for (const s of sockets) { try { s.destroy(); } catch {} }
  try { server.close(); } catch {}
});
