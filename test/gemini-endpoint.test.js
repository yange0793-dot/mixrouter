'use strict';
// Gemini 原生端点(/v1beta/models/<model>:<method>)的回归。钉的是:
//
//   1) 端点识别:模型名在路径里(不是 body.model),方法决定流式与否;客户端带来的 ?key=
//      不转发,alt=sse 保留 —— 少了 alt=sse,agy 那类 google-genai 客户端拿不到流式。
//   2) 出站:路径按**落点模型**重拼、凭据用渠道 Key(x-goog-api-key)、body 原样转发
//      (入口补进 body 的 model 只用于路由与日志,不能发给上游)。
//   3) wire 由端点决定,不看渠道 wire_api:同一家渠道的 wire_api 描述的是 Claude/Codex 流量
//      (anyrouter 的 responses),拿它去发 /v1beta 只会 404。
//   4) 响应:SSE 与整包 JSON 都原样透传;上游错误体与状态码照传,原因落进 requests.jsonl;
//      usage 从 usageMetadata 记到日志。
//
// 全部本机地址 + listen(0),不联网。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectAnthropicMessage } = require('../lib/wire-responses');
const { anthropicToGemini } = require('../lib/wire-gemini');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-gemini-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'claude-settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'codex-config.toml');
process.env.MIXR_RESPONSE_ARCHIVE = 'off';
process.env.MIXR_RETRY_DELAY_MS = '0';

const SSE = [
  'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"index":0}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":1,"totalTokenCount":12}}\r\n\r\n',
  'data: {"candidates":[{"content":{"role":"model","parts":[{"text":" from stub"}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":3,"cache":{"x":1},"cachedContentTokenCount":4,"totalTokenCount":14}}\r\n\r\n',
].join('');
const JSON_OK = JSON.stringify({
  candidates: [{ content: { role: 'model', parts: [{ text: 'ok from stub' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5, totalTokenCount: 12 },
  modelVersion: 'gemini-4-carbon',
});

const stub = { server: null, hits: [], fail: null, response: null };
stub.server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    stub.hits.push({ path: req.url, headers: req.headers, body });
    // 客户端同一渠道会重试(retryableStatus),失败夹具必须持续到用例主动清掉。
    if (stub.fail && req.url.includes(stub.fail.model)) {
      res.writeHead(stub.fail.status, { 'Content-Type': 'application/json' });
      return res.end(stub.fail.text);
    }
    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(stub.response ?? SSE);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON_OK);
  });
});

let mod, proxySrv, proxyPort, logFile;

function rawRequest(method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const creq = http.request({
      hostname: '127.0.0.1', port: proxyPort, method, path: reqPath,
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, cres => {
      const cs = [];
      cres.on('data', c => cs.push(c));
      cres.on('end', () => resolve({ status: cres.statusCode, headers: cres.headers, text: Buffer.concat(cs).toString('utf8') }));
    });
    creq.on('error', reject);
    if (data) creq.write(data);
    creq.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function logEntryFor(model) {
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      for (let k = lines.length - 1; k >= 0; k--) {
        try {
          const e = JSON.parse(lines[k]);
          if (e.model_in === model) return e;
        } catch {}
      }
    }
    await sleep(25);
  }
  return null;
}

test('setup:起 stub 上游与代理', async () => {
  await new Promise(ok => stub.server.listen(0, '127.0.0.1', ok));
  stub.server.unref();
  const stubPort = stub.server.address().port;
  fs.writeFileSync(path.join(TMP, 'providers.json'), JSON.stringify({
    version: 2,
    current: { claude: 'pg', codex: null },
    claude: [{
      id: 'pg', name: 'gemini-relay', base_url: `http://127.0.0.1:${stubPort}`,
      api_key: 'sk-provider-key', enabled: true, models: ['gemini-4-carbon', 'gemini-4-neon'],
      // 故意标 responses:证明 /v1beta 不按渠道 wire_api 出站。
      wire_api: 'responses',
    }, {
      id: 'bridge', name: 'Gemini bridge', base_url: `http://127.0.0.1:${stubPort}/prefix/v1beta`,
      api_key: 'sk-gemini-bridge', enabled: true, models: ['gemini-bridge'], wire_api: 'gemini',
    }],
    codex: [],
  }));
  logFile = path.join(TMP, 'logs', 'requests.jsonl');
  mod = require('../mixrouter.js');
  proxySrv = await mod.listen(0, mod.proxyHandler);
  proxySrv.unref();
  proxyPort = proxySrv.address().port;
});

test('流式:路径保留 alt=sse、丢弃客户端 key,上游路径与凭据按渠道重拼,SSE 原样透传', async () => {
  stub.hits.length = 0;
  const payload = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 64 } };
  const r = await rawRequest('POST', '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse&key=client-key-not-forwarded', {
    headers: { 'X-Goog-Api-Key': 'client-key-not-forwarded' }, body: payload,
  });
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /text\/event-stream/);
  assert.equal(r.text, SSE);
  assert.equal(stub.hits.length, 1);
  const hit = stub.hits[0];
  assert.equal(hit.path, '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse');
  assert.equal(hit.headers['x-goog-api-key'], 'sk-provider-key');
  assert.deepEqual(hit.body, payload, '入口补进 body 的 model 不能发给上游');

  const entry = await logEntryFor('gemini-4-carbon');
  assert.ok(entry, '请求日志里应有这一条');
  assert.equal(entry.app, 'gemini');
  assert.equal(entry.kind, 'gemini/streamGenerateContent');
  assert.equal(entry.wire, 'gemini');
  assert.equal(entry.stream, true);
  assert.equal(entry.status, 200);
  assert.equal(entry.provider_id, 'pg');
  assert.equal(entry.in, 11);
  assert.equal(entry.out, 3);
  assert.equal(entry.cache_read, 4);
});

test('非流式:整包 JSON 透传,模型名走路径', async () => {
  stub.hits.length = 0;
  const r = await rawRequest('POST', '/v1beta/models/gemini-4-neon:generateContent', {
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.text, JSON_OK);
  assert.equal(stub.hits[0].path, '/v1beta/models/gemini-4-neon:generateContent');
  const entry = await logEntryFor('gemini-4-neon');
  assert.ok(entry);
  assert.equal(entry.stream, false);
  assert.equal(entry.in, 7);
  assert.equal(entry.out, 5);
});

test('native Gemini logs include thinking tokens in total output', async () => {
  const frame = {
    candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3, thoughtsTokenCount: 7 },
  };
  stub.response = `data: ${JSON.stringify(frame)}\n\n`;
  try {
    const r = await rawRequest('POST', '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse', {
      body: { contents: [{ role: 'user', parts: [{ text: 'usage fixture' }] }] },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal((await logEntryFor('gemini-4-carbon')).out, 10);
  } finally { stub.response = null; }
});

test('malformed native Gemini SSE ends and records a protocol failure', async () => {
  stub.response = 'data: {"candidates":{}}\n\n';
  try {
    const r = await rawRequest('POST', '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse', {
      body: { contents: [{ role: 'user', parts: [{ text: 'malformed fixture' }] }] },
    });
    assert.equal(r.text, stub.response);
    assert.equal((await logEntryFor('gemini-4-carbon')).err_class, 'stream_aborted');
  } finally { stub.response = null; }
});

test('模型段带 models/ 前缀(agy 用 label 选模型):照常路由,上游收到规范路径', async () => {
  stub.hits.length = 0;
  const r = await rawRequest('POST', '/v1beta/models/models/gemini-4-neon:streamGenerateContent?alt=sse', {
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });
  assert.equal(r.status, 200);
  assert.equal(stub.hits[0].path, '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse');
  const entry = await logEntryFor('gemini-4-neon');
  assert.ok(entry);
  assert.equal(entry.model_out, 'gemini-4-neon');
});

test('上游错误:状态码与错误体照传,原因进日志', async () => {
  stub.hits.length = 0;
  // 4xx 不触发同渠道重试,直接走错误分派:状态码与错误体照传,原因进日志。
  // (5xx/429 会按现有重试策略打满候选,最终由调度层收尾成 502 — 与 Claude/Codex 线同义。)
  const errorText = JSON.stringify({ error: { message: '当前 API 不支持所选模型 gemini-4-neon', type: 'error' } });
  stub.fail = { model: 'gemini-4-neon', status: 404, text: errorText };
  const r = await rawRequest('POST', '/v1beta/models/gemini-4-neon:generateContent', {
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });
  stub.fail = null;
  assert.equal(r.status, 404);
  assert.equal(r.text, errorText);
  const entry = await logEntryFor('gemini-4-neon');
  assert.ok(entry);
  assert.equal(entry.status, 404);
  assert.match(entry.err, /不支持所选模型/);
});

test('未登记的模型:Gemini 形状的 503,不发上游', async () => {
  stub.hits.length = 0;
  const r = await rawRequest('POST', '/v1beta/models/gemini-9-nope:generateContent', {
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });
  assert.equal(r.status, 503);
  const j = JSON.parse(r.text);
  assert.equal(j.error.code, 503);
  assert.match(j.error.message, /gemini-9-nope/);
  assert.equal(stub.hits.length, 0);
});

test('Claude Messages crosses Gemini streaming bridge with resumable tool calls and logs', async () => {
  const part = { functionCall: { id: 'native-call', name: 'Read', args: { file_path: '/tmp/input' } }, thoughtSignature: 'original-signature' };
  stub.response = `data: ${JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
    modelVersion: 'gemini-upstream-reported',
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 3 },
  })}\n\n`;
  stub.hits.length = 0;
  try {
    const response = await rawRequest('POST', '/v1/messages', { body: {
      model: 'gemini-bridge', stream: true, max_tokens: 2048,
      messages: [{ role: 'user', content: 'Read the file' }],
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
    } });
    assert.equal(response.status, 200);
    const message = collectAnthropicMessage(response.text);
    assert.equal(message.stop_reason, 'tool_use');
    assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, [part]);
    assert.equal(stub.hits[0].path, '/prefix/v1beta/models/gemini-bridge:streamGenerateContent?alt=sse');
    assert.equal(stub.hits[0].headers['x-goog-api-key'], 'sk-gemini-bridge');
    assert.equal(stub.hits[0].body.model, undefined);
    assert.equal(stub.hits[0].body.stream, undefined);
    const entry = await logEntryFor('gemini-bridge');
    assert.equal(entry.wire, 'gemini');
    assert.equal(entry.out, 7);
    assert.equal(entry.upstream_model, 'gemini-upstream-reported');
    const whole = await rawRequest('POST', '/v1/messages', { body: {
      model: 'gemini-bridge', stream: false, messages: [{ role: 'user', content: 'Read the file' }],
    } });
    assert.equal(JSON.parse(whole.text).stop_reason, 'tool_use');
  } finally { stub.response = null; }
});

test('teardown', async () => {
  stub.server.close();
  if (proxySrv) await new Promise(ok => proxySrv.close(ok));
});
