'use strict';
// 会话绑定状态(sessions.json)+ 渠道冷却表 + 池轮转游标,以及"这次请求该走哪个渠道"的决定。
//
// **本模块是有状态的**:绑定表/冷却表/游标跨请求存活,并持有一个 1s 去抖的落盘 timer。
// require 本模块不会读盘或启动服务;createSessionStore() 建立状态,load() 才读盘。
// 用工厂创建,数据文件、TTL、上限、渠道可用性判断都由调用方注入,方便隔离测试。
//
// 粘性语义(与原实现一致):
//   · 手动钉定(pinned)压过策略,连池都不看——钉定的意义就是"这个对话我要它走这里"
//   · 槽位请求(rule.id = slot:*)除外:它只代表这一条请求照槽位表走,不代表对话换了渠道
//   · 否则会话已绑定的渠道仍可用 → 复用;不可用 → 重新挑一个并绑定

const { pickMember } = require('../routing/strategy');
const { applyLabel } = require('../session/identity');

// deps: { sessionsFile, ttlMs, max, loadJson, saveJson, storeOf, providerEligible, now? }
//   storeOf(app)           → 该组的渠道数组
//   providerEligible(id)   → 该渠道当前是否可用(健康 + 不在冷却)
function createSessionStore(deps) {
  const { sessionsFile, ttlMs, max, loadJson, saveJson, storeOf, providerEligible } = deps;
  const now = deps.now || (() => Date.now());

  let sessions = new Map();
  let pools = {};       // ruleId -> 轮转游标(round_robin / weighted 用)
  let cooldowns = {};   // providerId -> 冷却截止时间戳

  function load() {
    const raw = loadJson(sessionsFile, null);
    const list = (raw && raw.bindings) || {};
    sessions = new Map(Object.entries(list));
    return sessions;
  }

  let dirty = false, timer = null;
  // 立即落盘。退出路径要走这个:写盘有 1s 去抖,进程一退,窗口内的绑定就丢了
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty) return;
    dirty = false;
    const bindings = {};
    for (const [k, v] of sessions) bindings[k] = v;
    saveJson(sessionsFile, { version: 1, bindings });
  }
  function saveSoon() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, 1000);
    if (timer.unref) timer.unref();
  }

  function prune() {
    const t = now();
    for (const [k, v] of sessions) if (t - (v.lastUsed || 0) > ttlMs) sessions.delete(k);
    while (sessions.size > max) {
      let oldestK = null, oldest = Infinity;
      for (const [k, v] of sessions) if ((v.lastUsed || 0) < oldest) { oldest = v.lastUsed || 0; oldestK = k; }
      if (oldestK === null) break;
      sessions.delete(oldestK);
    }
    for (const [id, until] of Object.entries(cooldowns)) if (until <= t) delete cooldowns[id];
  }

  function markCooldown(providerId) {
    if (!providerId) return;
    cooldowns[providerId] = now() + deps.cooldownMs;
  }
  const inCooldown = id => (cooldowns[id] || 0) > now();

  // 某渠道当前挂了几个活跃会话(least_used 用)
  function activeCount(providerId) {
    let n = 0;
    for (const v of sessions.values()) if (v.providerId === providerId) n++;
    return n;
  }

  // 拿到本会话该走的渠道:已有绑定且渠道仍可用 → 复用(粘性);否则挑一个并绑定
  // fallbackStrategy 仅供日志兜底无规则对象时使用(default 路由也能带上配置的策略)
  function resolveTarget(rule, members, key, label, kind, app = 'claude', fallbackStrategy) {
    const effectiveRule = rule || { id: 'default', strategy: fallbackStrategy };
    prune();
    const t = now();
    const bound = sessions.get(key);
    const touch = () => { bound.lastUsed = t; applyLabel(bound, label); };
    // 槽位请求(别名 mixr-*)只代表"这一条请求"照槽位表走,不代表对话换了渠道:
    // 手动钉定不该劫持它,否则会把槽位渠道的落点模型发给被钉定的那个渠道(400 或记到错账号)
    const slotRequest = String((rule && rule.id) || '').startsWith('slot:');
    if (bound) {
      // 手动钉定压过策略:哪怕这个渠道不在池里也照走——钉定的意义就是"这个对话我要它走这里"
      if (bound.pinned && !slotRequest) {
        const p = storeOf(app).find(x => x.id === bound.providerId);
        if (p && p.enabled !== false && !inCooldown(bound.providerId)) {
          touch();
          return { member: { provider: p, model: bound.model || (rule && rule.model) || '', weight: 1 }, sticky: true, rebind: false };
        }
      }
      const m = members.find(x => x.provider.id === bound.providerId);
      if (m && providerEligible(bound.providerId)) {
        touch();
        return { member: m, sticky: true, rebind: false };
      }
    }
    const picked = pickMember(effectiveRule, members, key, { eligible: providerEligible, activeCount, pools });
    return { member: picked, sticky: !!bound, rebind: true };
  }

  function entry(key, kind, label, app = 'claude') {
    let s = sessions.get(key);
    if (!s) {
      s = { app, providerId: '', model: '', ruleId: '', label: label || '', kind, created: now(), lastUsed: now(), reqs: 0, inTok: 0, outTok: 0, pinned: false };
      sessions.set(key, s);
    }
    if (kind && s.kind !== kind) s.kind = kind;
    if (!s.app) s.app = app;
    applyLabel(s, label);
    return s;
  }

  // 控制台用:当前活跃会话一览(不含任何密钥;key 只给短 id 便于对照日志)
  function list({ findProvider, short }) {
    prune();
    const out = [];
    for (const [k, v] of sessions) {
      const p = v.providerId ? findProvider(v.providerId) : null;
      out.push({ key: k, short: short(k), app: v.app || 'claude', kind: v.kind || '', label: v.label || '',
        provider: v.providerId || '', provider_name: p ? p.name : '', model: v.model || '',
        rule: v.ruleId || '', reqs: v.reqs || 0, inTok: v.inTok || 0, outTok: v.outTok || 0,
        created: v.created || 0, lastUsed: v.lastUsed || 0, pinned: !!v.pinned,
        cooldown: !!v.providerId && inCooldown(v.providerId) });
    }
    return out.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  }

  // 测试接口用:整份替换绑定表。冷却表/游标是分开的状态,这里的替换不动它们
  function replaceBindings(v) {
    if (!(v instanceof Map)) {
      throw new TypeError('sessions 必须是 Map(整份替换绑定表请用 Map);若要改冷却表请用 cooldowns setter');
    }
    sessions = v;
  }

  return {
    load, flush, saveSoon, prune, markCooldown, inCooldown, activeCount,
    resolveTarget, entry, list, replaceBindings,
    get sessions() { return sessions; },
    // 整份替换绑定表(测试用)。只接受 Map——传对象会静默把绑定表清空,
    // 而控制台的会话列表会跟着空掉,看不出是"替换失败"还是"真没有会话"。
    set sessions(v) { replaceBindings(v); },
    get cooldowns() { return cooldowns; },
    set cooldowns(v) { cooldowns = (v && typeof v === 'object') ? v : {}; },
    get pools() { return pools; },
    resetPools() { pools = {}; },
  };
}

module.exports = { createSessionStore };
