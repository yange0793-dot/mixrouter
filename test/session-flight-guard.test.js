'use strict';
// 第二期:会话/池状态边界 + 在途请求 guard 的真实入口回归。
//
// 两件事在这里同时钉:
//   1. 池运行状态(轮转游标,以及冷却移除后保留的空壳 cooldowns)从会话模块分出去之后,
//      旧引用语义没变(sess.sessions / sess.pools / sess.cooldowns / resetPools / inCooldown / activeCount)。
//   2. 上游回得慢、控制台先动手(手动重绑 / 解绑 / 清空 / 保存覆盖)时,**先前那条在途
//      请求的响应不能复活旧记录、不能覆盖新绑定或新配置**;仍在同一代上的并发请求
//      必须各自照常结算,不能互相作废。
//
// 上游是本进程内的桩(手动放行,不 sleep 猜时间),HTTP 全部走 127.0.0.1 临时端口,
// 临时 HOME/数据目录,不使用真实渠道与真实 Key。
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-flt-'));
process.env.MIXR_DATA_DIR = TMP;
process.env.MIXR_CLAUDE_SETTINGS = path.join(TMP, 'settings.json');
process.env.MIXR_CODEX_CONFIG = path.join(TMP, 'config.toml');
process.env.MIXR_COOLDOWN_SEC = '60';
process.env.MIXR_MAX_ATTEMPTS = '2';

const mod = require('../mixrouter.js');
const { _state } = mod;
const POOL = ['pa', 'pb', 'pc'];
// 瘦身后普通请求只按**精确已登记模型**落点:同一模型登记在两个渠道就是明确歧义(409),
// 而槽位别名请求不写会话绑定。本文件验的恰恰是"自动绑定 + 在途保护",所以夹具让
// 请求模型 `model-pa` 只登记在 pa 一家 —— 落点确定,不影响任何一条在途断言。
// 三个渠道都在池里的旧夹具(fixture 用 match 子串 + pool 轮转)已随通用路由一起删除。
const routeFixture = () => {
  _state.routes = { rules: [] };
  _state.slotMap = { claude: {}, codex: {} };
  _state.resetPools();
};

// ---- 可控上游:请求到了先挂住,等测试放行才回 200 ----
const pending = [];
const upstream = http.createServer((req, res) => {
  const cs = [];
  req.on('data', c => cs.push(c));
  req.on('end', () => {
    pending.push({ url: req.url, headers: req.headers, res, replied: false });
  });
});
const reply = (i, { in: input = 17, out = 9 } = {}) => {
  const p = pending[i];
  if (!p || p.replied) return;            // 每条只回一次:重复 writeHead 会 ERR_HTTP_HEADERS_SENT
  p.replied = true;
  p.res.writeHead(200, { 'Content-Type': 'application/json' });
  p.res.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model: 'mock',
    content: [{ type: 'text', text: 'mock-echo' }], stop_reason: 'end_turn',
    usage: { input_tokens: input, output_tokens: out } }));
};
const settleAll = () => { for (let i = 0; i < pending.length; i++) reply(i); };
const waitFor = async (fn, what = 'fixture') => {
  for (let i = 0; i < 400; i++) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.fail(`${what} 未在超时前出现`);
};

const KEY_OF = { pa: 'sk-a', pb: 'sk-b', pc: 'sk-c' };
// 出站带的是哪个渠道的 Key → 反推这次落在哪个渠道(渠道名头在给客户端的响应上,不在出站请求里)
const providerOfKey = k => Object.keys(KEY_OF).find(id => KEY_OF[id] === k) || '';
let proxySrv, uiSrv, proxyPort, uiPort;
let sessionNo = 0;
const sessionId = () => `flt-${++sessionNo}-0000-0000-0000-000000000000`;
const keyOf = id => 'cc:' + id;
const shortOf = id => id.slice(0, 8);

function request(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath,
      headers: { ...(data ? { 'Content-Length': Buffer.byteLength(data), 'Content-Type': 'application/json' } : {}), ...headers } },
    res => {
      const cs = [];
      res.on('data', c => cs.push(c));
      res.on('end', () => {
        const text = Buffer.concat(cs).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 发起一条代理请求,不 await 完成:等上游真的收到为止(拿到在途句柄)
async function startProxy(sid, { model = 'model-pa', body = {} } = {}) {
  const before = pending.length;
  const done = request(proxyPort, 'POST', '/v1/messages', {
    headers: { 'x-claude-code-session-id': sid },
    body: { model, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], ...body },
  });
  await waitFor(() => pending.length > before, '上游收到在途请求');
  const hit = pending[pending.length - 1];
  const key = hit.headers['x-api-key'] || String(hit.headers.authorization || '').replace(/^Bearer /, '');
  return { done, hit, key, provider: providerOfKey(key) };
}
const rowOf = async sid => {
  const r = await request(uiPort, 'GET', '/api/sessions');
  return (r.json && r.json.sessions || []).find(s => s.key === keyOf(sid)) || null;
};
// 直接问会话记录(不走接口,免得接口自身的剪枝/口径混进断言)
const recordOf = sid => _state.sessions.get(keyOf(sid));

test('setup:本地可控上游 + 代理/控制台端口', async () => {
  await new Promise(ok => upstream.listen(0, '127.0.0.1', ok));
  upstream.unref();
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const prov = id => ({ id, name: '渠道' + id, base_url: base,
    // 登记模型名各渠道互不相同:同名登记在两家 = 明确歧义(409),而本文件要验的是
    // "唯一落点 + 在途保护",不是歧义分型。请求侧统一用 pa 登记的那个名字。
    api_key: KEY_OF[id], enabled: true, models: [`model-${id}`], slots: {} });
  const provs = ['pa', 'pb', 'pc'].map(prov);
  _state.store = { claude: provs, codex: [] };
  fs.writeFileSync(path.join(TMP, 'providers.json'), JSON.stringify({ version: 2, current: { claude: null, codex: null }, claude: provs, codex: [] }));
  fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify({ rules: [], default: { provider: '', model: '' } }));
  routeFixture();
  _state.sessions.clear();
  _state.cooldowns = {};
  _state.resetPools();
  proxySrv = await mod.listen(0, mod.proxyHandler);
  uiSrv = await mod.listen(0, mod.apiHandler);
  proxyPort = proxySrv.address().port;
  uiPort = uiSrv.address().port;
});

// ---------------------------------------------------------------- 池运行状态边界
test('池运行状态与会话记录分开:sess.sessions / pools / cooldowns 三个引用各归各的视图', () => {
  const sess = _state;
  assert.ok(sess.sessions instanceof Map, '绑定表仍是 Map');
  assert.equal(typeof sess.pools, 'object', '游标表仍可从 sess.pools 读');
  assert.equal(typeof sess.cooldowns, 'object', '兼容冷却字段仍可从 sess.cooldowns 读');
  // 兼容冷却字段与游标都不算会话记录:写它不会长出一条会话
  const before = sess.sessions.size;
  sess.cooldowns = { pz: Date.now() + 60000 };
  assert.equal(sess.sessions.size, before, '写兼容冷却字段不得动绑定表');
  const inCooldown = require('../mixrouter.js').inCooldown;
  assert.equal(inCooldown('pz'), false);
  assert.deepEqual(sess.cooldowns, {});
  // 整份作废游标:getter 必须现取,不能是快照引用
  const poolsRef = sess.pools;
  sess.resetPools();
  assert.notEqual(sess.pools, poolsRef, 'resetPools 后 getter 必须指向新对象');
  assert.deepEqual(sess.pools, {});
  sess.cooldowns = { pz: 0 };
  assert.equal(inCooldown('pz'), false, '旧冷却判定恒为 false');
});

// ---------------------------------------------------------------- 在途请求 guard(模块级)
test('captureRequest/settleRequest:同一代并发请求互不作废,各自累加', () => {
  const store = new (require('../lib/routing/sessions').createSessionStore)({
    sessionsFile: '/nonexistent-flt/sessions.json', ttlMs: 60000, max: 10, cooldownMs: 1000,
    loadJson: () => null, saveJson: () => {}, storeOf: () => [], providerEligible: () => true,
  });
  store.entry('cc:x', 'header', '', 'claude');
  const t1 = store.captureRequest('cc:x');
  const t2 = store.captureRequest('cc:x');
  assert.equal(t1.record, t2.record);
  assert.equal(store.settleRequest(t1, { usage: { in: 5, out: 1 }, binding: { providerId: 'pa' } }).ok, true);
  assert.equal(store.settleRequest(t2, { usage: { in: 7, out: 2 }, binding: { providerId: 'pb' } }).applied.binding, true);
  const record = store.sessions.get('cc:x');
  assert.deepEqual([record.reqs, record.inTok, record.outTok, record.providerId], [2, 12, 3, 'pb']);

  // 记录被删 → 不复活;删掉后重建(新代)→ 旧令牌不认新记录
  const t3 = store.captureRequest('cc:x');
  store.sessions.delete('cc:x');
  assert.equal(store.settleRequest(t3, { usage: { in: 1, out: 1 }, binding: { providerId: 'pc' } }).reason, 'removed');
  assert.equal(store.sessions.has('cc:x'), false, '结算不得把被删的会话复活');
  store.entry('cc:x', 'header', '', 'claude');
  const fresh = store.sessions.get('cc:x');
  assert.equal(store.settleRequest(t3, { usage: { in: 1, out: 1 }, actual: { providerId: 'pc' } }).reason, 'replaced');
  assert.deepEqual([fresh.reqs, fresh.providerId, fresh.actual], [0, '', undefined], '旧响应不得改到新记录上');

  // 清空整张表:所有在途令牌作废
  const t4 = store.captureRequest('cc:x');
  store.sessions.clear();
  assert.equal(store.settleRequest(t4, { usage: { in: 1, out: 1 } }).reason, 'removed');
  assert.equal(store.sessions.size, 0, '清空之后结算不得凭空建回记录');
});

test('在途请求跨过清空会话表:旧响应不作废同代的其他在途请求', async () => {
  _state.sessions.clear(); _state.resetPools();
  const sidA = sessionId(), sidB = sessionId();
  const a = await startProxy(sidA);
  const b = await startProxy(sidB);
  assert.ok(recordOf(sidA) && recordOf(sidB));
  // 清空 A(不动 B),A 的在途响应作废,B 的不受影响
  const del = await request(uiPort, 'DELETE', '/api/sessions/' + encodeURIComponent(keyOf(sidA)));
  assert.equal(del.status, 200, del.text);
  settleAll();
  await Promise.all([a.done, b.done]);
  assert.equal(recordOf(sidA), undefined, 'A 不被复活');
  const rb = recordOf(sidB);
  assert.equal(rb.reqs, 1, 'B 是在途请求,不能因为别人的会话被删就丢掉统计');
  assert.equal(rb.providerId, b.provider, 'B 的自动落点照记');
});

test('teardown:关掉本测试起的端口', async () => {
  for (let i = 0; i < pending.length; i++) { try { reply(i); } catch {} }
  await new Promise(r => proxySrv.close(r));
  await new Promise(r => uiSrv.close(r));
  await new Promise(r => upstream.close(r));
});
