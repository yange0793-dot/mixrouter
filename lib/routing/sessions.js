'use strict';
// 会话用量、最近实际请求、显式绑定与普通请求的自动渠道粘性。
const { pickMember } = require('../routing/strategy');
const { applyLabel } = require('../session/identity');
const { createPoolState } = require('./pool-state');
const { canBindSession, sessionBindingOf } = require('./session-binding');
const { invalid } = require('../validation');

// 只记录请求真的发出后的落点标识，不存请求正文或 Key 明文。
const ACTUAL_FIELDS = ['providerId', 'provider_app', 'model', 'ruleId', 'slot', 'key_id', 'key_source', 'sticky', 'status', 'in', 'out', 'ms'];
// 没有真实请求记录时给控制台的字面量:宁可说"暂无",也不能拿路由预览冒充实际落点。
const ACTUAL_NONE = '暂无';

// 预览与实跑使用同一淘汰规则。显式配置不会因闲置或活动表满而静默丢失。
function pruneSessions(records, now, ttlMs, max) {
  for (const [key, row] of records) {
    if (!row.session_binding && now - (row.lastUsed || 0) > ttlMs) records.delete(key);
  }
  if (records.size > max) {
    const oldest = [...records].filter(([, row]) => !row.session_binding)
      .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0));
    for (const [key] of oldest.slice(0, records.size - max)) records.delete(key);
  }
}

function createSessionStore(deps) {
  const { sessionsFile, ttlMs, max, loadJson, saveJson, providerEligible } = deps;
  const now = deps.now || (() => Date.now());
  const pool = deps.poolState || createPoolState();

  let sessions = new Map();
  const bindingRevisions = new WeakMap();
  const sessionBindingCapability = 'session-binding-v1';

  function load() {
    const raw = loadJson(sessionsFile, null);
    const list = (raw && raw.bindings) || {};
    sessions = new Map(Object.entries(list));
    // 旧版手选渠道和自动粘性共用 providerId。只删 pinned 标记会继续沿用旧落点。
    let migrated = false;
    for (const [key, row] of sessions) {
      if (!Object.hasOwn(row, 'pinned') && !Object.hasOwn(row, 'routing')) continue;
      const { pinned, routing, ...activity } = row;
      if (pinned) Object.assign(activity, { providerId: '', model: '', ruleId: '' });
      sessions.set(key, activity);
      migrated = true;
    }
    if (migrated) {
      dirty = true;
      try { flush(); } catch (error) { reportSaveError(error); }
    }
    return sessions;
  }

  let dirty = false, timer = null;
  const reportSaveError = deps.onSaveError || (e => console.error(`[sessions] 会话记录落盘失败: ${e.message}`));
  // dirty 在写成功后才清除。控制台删除记录时强制立即写盘。
  function flush(force = false) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty && !force) return;
    const bindings = Object.fromEntries(sessions);
    saveJson(sessionsFile, { version: 1, bindings }); // 抛就让它抛:关停路径(onFlush)要能看见这次没落成
    dirty = false;
  }
  // 控制台删除会话时保留原映射，落盘失败即可回滚。
  function mutateAndFlush(mutate) {
    const before = new Map(sessions);
    try { mutate(); flush(true); }
    catch (e) {
      sessions.clear();
      for (const [key, value] of before) sessions.set(key, value);
      throw Object.assign(new Error('写入会话记录失败: ' + e.message), { statusCode: 500 });
    }
  }
  function saveSoon() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { flush(); }
      catch (e) {
        // 去抖落盘是**后台**动作,没人接得住它抛的错:让它冒出去就是一个 uncaughtException
        // (实测:进程还在跑,这次改动却再也不会落盘,而且没有任何提示)。
        // 如实报出去,并让 dirty 留在 true —— 下一次自然落盘(下一次 saveSoon,或关停时的
        // flushSessions)会把它带上。
        //
        // 这里**不自动重排定时器**:落盘失败多半是磁盘满/权限这类持续性故障,
        // 一秒一次的重试只是把日志刷满,并不会让它成功。真要看住它会一直失败,
        // 该由调用方在 reportSaveError 里做,不该由库偷偷空转。
        reportSaveError(e);
      }
    }, 1000);
    if (timer.unref) timer.unref();
  }

  function prune() { pruneSessions(sessions, now(), ttlMs, max); }

  function bindingFor(key, app) { return sessionBindingOf(key, sessions.get(key), app); }

  function setBinding(key, binding) {
    const row = sessions.get(key);
    if (!row) throw Object.assign(new Error('会话不存在(可能已过期)'), { statusCode: 404 });
    const app = row.app || 'claude';
    if (!canBindSession(key, app)) throw invalid('此会话没有可靠的客户端会话 ID，不能固定渠道或 Key');
    if (binding && !row.session_binding && [...sessions.values()].filter(s => s.session_binding).length >= max)
      throw invalid(`已配置会话绑定达到上限 ${max}，请先清除不再使用的绑定`);
    const previous = row.session_binding;
    const previousRevision = bindingRevisions.get(row) || 0;
    if (binding) row.session_binding = { provider: binding.provider, key_id: binding.key_id || '' };
    else delete row.session_binding;
    bindingRevisions.set(row, previousRevision + 1);
    dirty = true;
    try { flush(true); }
    catch (error) {
      if (previous) row.session_binding = previous; else delete row.session_binding;
      bindingRevisions.set(row, previousRevision);
      throw Object.assign(new Error('写入会话绑定失败: ' + error.message), { statusCode: 500 });
    }
    return sessionBindingOf(key, row, app);
  }

  function markCooldown(providerId) { pool.markCooldown(providerId); }
  const inCooldown = id => pool.inCooldown(id);

  // 某渠道当前挂了几个活跃会话(least_used 用)。
  // ⚠ 口径是"绑定到该渠道的会话条数",不是在途请求数、token 或成本。
  function activeCount(providerId) {
    let n = 0;
    for (const v of sessions.values()) if (v.providerId === providerId) n++;
    return n;
  }

  // 拿到本会话该走的渠道:已有绑定且渠道仍可用 → 复用(粘性);否则挑一个并绑定
  // resolve 侧命中时一定带规则对象;这里的兜底只给直接调用本模块的测试/日志用,
  // 不再代表任何"默认路由"(可配置兜底已删除)。
  function resolveTarget(rule, members, key, label, kind, app = 'claude', fallbackStrategy) {
    const effectiveRule = rule || { id: 'session', strategy: fallbackStrategy };
    prune();
    const t = now();
    const bound = sessions.get(key);
    const touch = () => { bound.lastUsed = t; applyLabel(bound, label); };
    // 槽位请求(别名 mixr-*)只代表"这一条请求"照槽位表走,不代表对话换了渠道:
    const slotRequest = String((rule && rule.id) || '').startsWith('slot:');
    if (bound && !slotRequest) {
      const m = members.find(x => x.provider.id === bound.providerId);
      if (m && providerEligible(bound.providerId)) {
        touch();
        return { member: m, sticky: true, rebind: false };
      }
    }
    const picked = pickMember(effectiveRule, members, { eligible: providerEligible, activeCount, pools: pool.pools });
    return { member: picked, sticky: !slotRequest && !!bound, rebind: !slotRequest };
  }

  function entry(key, kind, label, app = 'claude') {
    let s = sessions.get(key);
    if (!s) {
      s = { app, providerId: '', model: '', ruleId: '', label: label || '', kind, created: now(), lastUsed: now(), reqs: 0, inTok: 0, outTok: 0 };
      sessions.set(key, s);
    }
    if (kind && s.kind !== kind) s.kind = kind;
    if (!s.app) s.app = app;
    applyLabel(s, label);
    return s;
  }

  // 记录对象就是这次请求的凭据。删除并重建后，对象身份会改变，迟到的响应不能写回去。
  function captureRequest(key) {
    const record = sessions.get(key);
    return { key, record, bindingRevision: record ? (bindingRevisions.get(record) || 0) : 0 };
  }

  function settleRequest(token, patch = {}) {
    const out = { ok: false, applied: { usage: false, binding: false, actual: false }, reason: '' };
    if (!token?.record) { out.reason = 'no-record'; return out; }
    const s = sessions.get(token.key);
    if (!s) { out.reason = 'removed'; return out; }
    if (s !== token.record) { out.reason = 'replaced'; return out; }
    out.ok = true;
    const usage = patch.usage && typeof patch.usage === 'object' ? patch.usage : null;
    if (usage) {
      s.reqs = (s.reqs || 0) + 1;
      s.inTok = (s.inTok || 0) + (Number(usage.in) || 0);
      s.outTok = (s.outTok || 0) + (Number(usage.out) || 0);
      s.lastUsed = now();
      out.applied.usage = true;
    }

    // 修改绑定不抹掉已发生的请求用量，但旧响应不能覆盖新的路由或最近落点。
    if ((token.bindingRevision || 0) !== (bindingRevisions.get(s) || 0)) {
      out.reason = 'binding-changed';
      return out;
    }

    const actual = patch.actual && typeof patch.actual === 'object' ? patch.actual : null;
    if (actual) {
      const prev = s.actual && typeof s.actual === 'object' ? s.actual : {};
      const next = { ...prev };
      for (const f of ACTUAL_FIELDS) if (actual[f] !== undefined) next[f] = actual[f];
      next.ts = now();
      s.actual = next;
      out.applied.actual = true;
    }
    const binding = patch.binding && typeof patch.binding === 'object' ? patch.binding : null;
    if (binding) {
      if (binding.providerId !== undefined) s.providerId = String(binding.providerId || '');
      if (binding.model !== undefined) s.model = String(binding.model || '');
      if (binding.ruleId !== undefined) s.ruleId = String(binding.ruleId || '');
      out.applied.binding = true;
    }
    return out;
  }

  // 实际落点来自最近一次真实请求，和自动粘性分别展示。
  function list({ findProvider, short }) {
    prune();
    const out = [];
    for (const [k, v] of sessions) {
      const p = v.providerId ? findProvider(v.providerId) : null;
      const a = v.actual && typeof v.actual === 'object' ? v.actual : null;
      const ap = a && a.providerId ? findProvider(a.providerId) : null;
      const app = v.app || 'claude';
      const actual = a && {
        provider: a.providerId || '', provider_name: ap ? ap.name : '', provider_app: a.provider_app || app,
        key_id: a.key_id || '', key_source: a.key_source || '', model: a.model || '',
        rule: a.ruleId || '', slot: a.slot || '', sticky: !!a.sticky, status: a.status || 0,
        in: a.in || 0, out: a.out || 0, ms: a.ms || 0, ts: a.ts || 0,
      };
      out.push({ key: k, short: short(k), app, kind: v.kind || '', label: v.label || '',
        session_binding_editable: canBindSession(k, app), session_binding: sessionBindingOf(k, v, app),
        provider: v.providerId || '', provider_name: p ? p.name : '', model: v.model || '',
        rule: v.ruleId || '', reqs: v.reqs || 0, inTok: v.inTok || 0, outTok: v.outTok || 0,
        created: v.created || 0, lastUsed: v.lastUsed || 0,
        cooldown: false, // 旧字段:渠道冷却已移除,恒为 false(保留供旧控制台过渡)
        bound: { provider: v.providerId || '', provider_name: p ? p.name : '', model: v.model || '',
          rule: v.ruleId || '',
          source: !v.providerId ? 'none' : 'auto' },
        actual,
        actual_source: a ? 'request' : 'none',
        actual_text: a ? (ap ? ap.name : (a.providerId || ACTUAL_NONE)) : ACTUAL_NONE });
    }
    return out.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  }

  // 测试接口用:整份替换绑定表。池的轮转游标是分开的状态,这里的替换不动它
  function replaceBindings(v) {
    if (!(v instanceof Map)) {
      throw new TypeError('sessions 必须是 Map(整份替换绑定表请用 Map)');
    }
    sessions = v;
  }

  return {
    load, flush, mutateAndFlush, saveSoon, prune, markCooldown, inCooldown, activeCount,
    get bindingCapability() { return sessionBindingCapability; },
    resolveTarget, entry, list, bindingFor, setBinding, replaceBindings, captureRequest, settleRequest,
    get sessions() { return sessions; },
    // 整份替换绑定表(测试用)。只接受 Map——传对象会静默把绑定表清空,
    // 而控制台的会话列表会跟着空掉,看不出是"替换失败"还是"真没有会话"。
    set sessions(v) { replaceBindings(v); },
    // 池运行状态(轮转游标)已搬到 lib/routing/pool-state.js;cooldowns 是冷却移除后
    // 保留的无状态兼容入口(恒为空表)。下面这几个**必须是 getter/setter**:resetPools()
    // 会整份换掉那个对象,快照下来的引用会在重置后指向旧表。
    get cooldowns() { return pool.cooldowns; },
    set cooldowns(v) { pool.cooldowns = v; },
    get pools() { return pool.pools; },
    resetPools() { pool.resetPools(); },
  };
}

module.exports = { createSessionStore, ACTUAL_NONE, pruneSessions };
