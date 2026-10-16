'use strict';
// 路由 dry-run 预览:回答"这条请求会走哪条规则、落到哪个渠道、为什么"。
//
// 设计要点(见 /tmp/mixrouter-route-preview-implementation.txt):
//   · **复用真实 resolver**,不复制匹配算法。通过 createResolver 的 trace 回调拿到逐阶段判定,
//     所以预览与真实转发走的是同一份代码;不会出现"预览说一套、实跑另一套"。
//   · **零副作用**:不写日志、不建/改会话、不动冷却或熔断计数、不发上游请求、不改槽位或游标。
//     唯一需要的防护是把轮转游标表**浅拷贝**后再交给 pickMember(详见 pickForPreview 的注释)。
//   · **不回显敏感内容**:渠道字段走白名单;输入的 token/bodyText 原文绝不进结果。
//
// 本模块只依赖同层模块,**不 require mixrouter.js**,也不读任何文件/环境。

const { createResolver, whenPeek } = require('./resolve');
const { pickMember, strategyOf } = require('./strategy');
const { wireOf } = require('./endpoints');
const { hasKeyPin, pinnedProvider } = require('./compact');

// 预览体积上限:预览是给人看的,不能因为规则多就把响应撑爆。超限会显式标注,不静默截断。
// maxTraceEvents 的单位是**判定事件**不是规则(见 explainRoute 里 trace 处的注释)。
const PREVIEW_LIMITS = { maxTraceEvents: 200, maxCandidates: 50 };

// 唯一允许出现在结果里的渠道字段。**刻意不含** base_url / api_key / keys / active_key,
// 也不含任何请求头原文——预览结果会回给控制台甚至被贴进 issue。
const SAFE_PROVIDER_FIELDS = ['id', 'name', 'model', 'models', 'wire_api', 'ua', 'enabled', 'slots'];

const KINDS_BY_APP = { claude: ['messages', 'count_tokens'], codex: ['responses', 'chat/completions'] };

// 白名单后的渠道快照。永不抛;p 为空时返回 null
function sanitizeProvider(p) {
  if (!p || typeof p !== 'object') return null;
  const out = {};
  for (const k of SAFE_PROVIDER_FIELDS) if (p[k] !== undefined) out[k] = p[k];
  return out;
}

// 策略的可预测性。random 一律不预测;weighted/round_robin 是"在当前游标下"确定,
// 所以 note 必须写明预览不消耗游标,否则用户会以为下次一定落到它。
function describeStrategy(strategy) {
  switch (strategy) {
    case 'priority':
      return { name: 'priority', deterministic: true, note: '主备:取池序第一个可用渠道,主渠道不可用才降级' };
    case 'least_used':
      return { name: 'least_used', deterministic: true, note: '取当前活跃会话数最少的渠道' };
    case 'weighted':
      return { name: 'weighted', deterministic: true, note: '平滑加权:按当前余量模拟的下一位(预览不消耗余量,实跑会改写)' };
    case 'random':
      return { name: 'random', deterministic: false, note: '随机:只给出候选,无法预测具体落到哪个' };
    case 'round_robin':
    default:
      return { name: 'round_robin', deterministic: true, note: '轮询:按当前游标的下一位(预览不消耗游标,实跑会前移)' };
  }
}

const bad = (code, message, httpStatus) => ({ ok: false, error: { code, message, httpStatus } });

// 错误码的取值规则:能对齐实跑的走下面的 ERR_TYPE 映射;**对齐不了的就不加 _error 后缀**——
// 硬造一个后缀等于假装对齐,API 层照抄预览的 code 去构造错误体会得到平台不认的类型。
//
// 实跑侧 protoError 的 type 实参(核对方式:**按符号 grep `protoError` 的调用点读实参,别钉行号**;
// mixrouter.js 仍在逐批拆分,任何钉在它上面的行号下次改动又会漂):
//   not_found_error / invalid_request_error / provider_disabled_error / wire_api_mismatch_error / no_route_error
//   provider_key_unavailable_error 在压缩 pin 检查失败时返回,先于停用/空渠道判断。
//   另有 sendErr 把运行时的 type 透传给 protoError,包括 'api_error' 与重试中途失效的 pin。
//
// 以下三个都是**没有实跑对应路径**的预览专有码,故不加 _error 后缀。它们都不在 ERR_TYPE 里,
// 于是 protoTypeOf 对它们返回 null,调用方据此就知道"这个码无从与实跑对齐":
//   · bad_app / kind_app_mismatch —— 实跑里 app 与 kind 是**同一个来源**:classifyProxyRequest(req)
//     按 URL 正则返回 ENDPOINTS 表里的一条,而每条记录把 app+kind 成对写死(见 lib/routing/endpoints.js),
//     实跑路径只读 ep.kind、从不拿 kind 去跟 app 比对,所以"kind 不属于本组"在实跑里构造不出来,
//     客户端也无从传错。它与 wire_api_mismatch_error 是两回事——那条讲的是 chat 客户端撞上
//     没有 chat 上游的渠道,跟 app/kind 分组无关。
//   · bad_model —— 实跑取 `body.model || ''` 后由 resolve 侧 String() 强制成字符串,
//     数字/对象一律被吞掉,从不做类型校验,故也没有"拒绝非字符串 model"这条路径。
// 另注:同一个 type 在两组错误体里**落点不同**(见 anthropicError / openaiError):
//   Claude 侧 {type:'error', error:{type, message}}          → error.type **带**后缀
//   Codex  侧 {error:{message, type: 去后缀, code: 带后缀}}   → error.type **不带**,error.code 带
const ERR_TYPE = {
  provider_key_unavailable: 'provider_key_unavailable_error',
  provider_disabled: 'provider_disabled_error',
  wire_api_mismatch: 'wire_api_mismatch_error',
  no_route: 'no_route_error',
};
// 把 code 转成实跑会给出的 protoError type;预览专有码返回 null(调用方据此知道无从对齐)
const protoTypeOf = code => ERR_TYPE[code] || null;

// deps(全部注入;本模块不读文件、不碰状态):
//   getRoutes() / storeOf(app) / resolveSlot(app,model) / findProvider(id) / providerApp(id)
//   listPools()        -> 现役游标表的只读引用(浅拷贝由本模块做)
//   inCooldown(id)     -> bool     ⚠ 必须是纯读(sessions.js 的 inCooldown 是纯读)
//   healthEligible(id) -> bool     ⚠ health.eligible,**不含**冷却
//   sessionCounts()    -> {providerId: n}  ⚠ 由调用方从会话表累加成普通对象(别传 Map,也别传会剪枝的入口)
//   uiPort?            -> number   仅用于把报错文案拼得与真实转发一致
//
// ⛔ 不要把 sessions 的 resolveTarget / list / prune 传进来:它们会**改**会话表(prune 会删过期
//    会话与冷却条目)。"只是看一眼预览"不该顺手剪枝用户的会话表。
function createExplainer(deps) {
  const { getRoutes, storeOf, resolveSlot, findProvider, providerApp, listPools, inCooldown,
    healthEligible, sessionCounts, uiPort } = deps;
  const limits = { ...PREVIEW_LIMITS, ...(deps.limits || {}) };

  const eligibleById = id => !inCooldown(id) && healthEligible(id);

  // 只为预览服务的挑选:传**浅拷贝**的游标表,因此绝不动真实游标。
  // 实测依据(strategy.js):round_robin 写的是传入的 pools 对象本身;weighted 用
  // `pool.map(m => ({...m, current}))` 现造新对象,连内层旧元素都不就地改。
  // 顺手兜住 pickMember 的异常:预览不该因为一个坏规则把控制台接口打 500。
  // ⚠ 不传会话标识:pickMember 的轮转游标按**规则**存,与是哪个会话无关(见 strategy.js)。
  //   预览把 session 收成输入只影响 when.session 匹配与粘性绑定,不影响这里的落点预测。
  const pickForPreview = (rule, members, counts) => {
    try {
      return pickMember(rule, members, {
        eligible: eligibleById,
        activeCount: id => counts[id] || 0,
        pools: { ...(listPools() || {}) },
      });
    } catch { return null; }
  };

  const resolver = createResolver({ getRoutes, storeOf, resolveSlot, findProvider, providerApp, slotExists: deps.slotExists });

  return function explainRoute(input) {
    const inRaw = (input && typeof input === 'object') ? input : {};

    // ---- 入参校验
    const app = inRaw.app;
    if (app !== 'claude' && app !== 'codex') return bad('bad_app', 'app 必须是 claude 或 codex', 400);
    if (inRaw.model !== undefined && typeof inRaw.model !== 'string')
      return bad('bad_model', 'model 必须是字符串', 400);
    const model = inRaw.model === undefined ? '' : inRaw.model;

    const defaultKind = app === 'claude' ? 'messages' : 'responses';
    const kind = inRaw.kind === undefined ? defaultKind : inRaw.kind;
    if (!KINDS_BY_APP[app].includes(kind))
      return bad('kind_app_mismatch', `kind "${kind}" 不属于 ${app} 组(可选:${KINDS_BY_APP[app].join(' / ')})`, 400);

    const ctxIn = (inRaw.context && typeof inRaw.context === 'object') ? inRaw.context : {};
    const str = v => (typeof v === 'string' ? v : undefined);
    const bodyText = str(ctxIn.bodyText) || '';
    const compactTexts = Array.isArray(ctxIn.compactTexts) ? ctxIn.compactTexts.filter(x => typeof x === 'string') : [];
    // bodyText 收字符串而不是回调:预览的调用方本来就拿不到惰性回调。
    // 内部包一层交给 matchWhen —— 复用同一个匹配实现,不另写一份。
    const ctx = {
      session: str(ctxIn.session),
      ua: str(ctxIn.ua),
      token: str(ctxIn.token),
      bodyText: bodyText ? () => bodyText : undefined,
      compactTexts: () => compactTexts,
    };
    // ---- 用真实 resolver 解析,顺带收集 trace
    // 上限单位是**事件**不是规则:content 与 rule 两个阶段各自遍历全部规则,
    // 一条规则可能同时产生两种阶段的事件,所以规则数 ≠ 事件数(200 条规则必然触顶)。
    // 触顶后**仍然计数**,这样 rulesOmitted 是确切数字而不是"有丢弃"这个事实。
    const events = [];
    let emitted = 0, omitted = 0;
    const trace = ev => {
      if (emitted >= limits.maxTraceEvents) { omitted++; return; }
      emitted++;
      events.push(ev);
    };
    const resolved = resolver(model, ctx, app, trace);
    const truncated = omitted > 0;
    // ghosts 在错误分型里也要带上:规则指向已删渠道时,这正是最该告诉用户的诊断
    const ghosts = resolved.ghosts || [];

    // ---- 组 stages
    const byStage = s => events.filter(e => e.stage === s);
    const stages = [];
    const contentEvents = byStage('content');
    if (contentEvents.length) stages.push({ stage: 'content', evaluated: contentEvents, hit: resolved.content ? (resolved.rule && resolved.rule.id) || null : null });
    const slotEvents = byStage('slot');
    if (slotEvents.length) stages.push({ stage: 'slot', outcome: slotEvents[0].outcome, detail: slotEvents[0].detail, hit: resolved.slot || null });
    const ruleEvents = byStage('rule');
    if (ruleEvents.length) stages.push({ stage: 'rule', evaluated: ruleEvents, hit: (!resolved.content && !resolved.slot && resolved.rule) ? resolved.rule.id : null });
    stages.push({ stage: 'default', outcome: resolved.rule ? 'skipped' : 'used' });

    const via = resolved.content ? 'content' : (resolved.slot ? 'slot' : (resolved.rule ? 'rule' : 'default'));
    const matchedRule = resolved.rule ? {
      id: resolved.rule.id, match: String(resolved.rule.match || ''), provider: String(resolved.rule.provider || ''),
      model: String(resolved.rule.model || ''), pool: resolved.rule.pool || [], strategy: strategyOf(resolved.rule),
      // when.token 与 trace 里同样脱敏(见 resolve.js 的 whenPeek):它是匹配凭据的子串,不能进预览输出
      priority: Number(resolved.rule.priority) || 0, app: resolved.rule.app || '', when: whenPeek(resolved.rule.when),
      enabled: resolved.rule.enabled !== false,
    } : null;

    // ---- 候选渠道(白名单化,附可用性)
    // provider 侧的取值一律**经由 sanitizeProvider**,让白名单成为真正的关口:
    // wireOf 读的 wire_api、以及 id/name/enabled 都只有进了白名单才到得了这里。
    // 若哪天有人往 toCandidate 里加一个 base_url,他加的字段不在 sanitizeProvider 的输出里,
    // 拿不到值 —— 而不是"白名单拦不住他"(那正是本模块开头反对的那种两份字段表漂移)。
    const warn = [];
    const toCandidate = m => {
      const p = sanitizeProvider(m.provider) || {};
      const cd = !!inCooldown(p.id);
      return {
        providerId: p.id || '', providerName: p.name || '', model: m.model || '',
        wire: wireOf(p, app), weight: Number(m.weight) || 1,
        enabled: p.enabled !== false, cooldown: cd, eligible: !cd && !!healthEligible(p.id), ghost: false,
      };
    };
    let candidates = (resolved.members || []).slice(0, limits.maxCandidates).map(toCandidate);
    if ((resolved.members || []).length > limits.maxCandidates)
      warn.push({ code: 'candidates_truncated', message: `候选渠道超过 ${limits.maxCandidates} 个,只列出前 ${limits.maxCandidates} 个` });

    // ---- 错误分型:与 mixrouter.js 的转发路径逐条对齐,免得预览说能走、实跑报错
    // 只使用查找结果判可用性,带凭据的局部副本绝不进入预览结果。
    if (hasKeyPin(resolved.rule) && !pinnedProvider(resolved.rule, storeOf(app))) {
      return { ok: false, error: { code: protoTypeOf('provider_key_unavailable'), httpStatus: 503,
        message: '压缩专用 Key 不可用，请在控制台重新选择' }, stages, candidates, ghosts };
    }
    if (resolved.members && resolved.members.length === 1 && resolved.members[0].provider.enabled === false) {
      return { ok: false, error: { code: protoTypeOf('provider_disabled'), httpStatus: 503,
        message: `路由命中的渠道 "${resolved.members[0].provider.name}" 已停用` }, stages, candidates, ghosts };
    }

    // ---- kind 过滤(chat/completions 客户端只能落到 chat 上游)
    let effectiveMembers = resolved.members || [];
    let kindFilter = null;
    if (kind === 'chat/completions' && effectiveMembers.length) {
      const chatOnly = effectiveMembers.filter(m => wireOf(m.provider, app) === 'chat');
      kindFilter = {
        kind, applied: true,
        kept: chatOnly.map(m => m.provider.id),
        dropped: effectiveMembers.filter(m => wireOf(m.provider, app) !== 'chat')
          .map(m => ({ providerId: m.provider.id, wire: wireOf(m.provider, app), reason: 'wire_not_chat' })),
      };
      if (!chatOnly.length) {
        return { ok: false, error: { code: protoTypeOf('wire_api_mismatch'), httpStatus: 400,
          message: '路由命中的 Codex 渠道都是 responses 协议,收不了 /v1/chat/completions;把渠道 wire_api 改成 chat,或让客户端改用 /v1/responses' },
          stages, candidates, kindFilter, ghosts };
      }
      effectiveMembers = chatOnly;
    }

    if (!effectiveMembers.length) {
      const port = uiPort ? `请在控制台 http://127.0.0.1:${uiPort} 的「路由」页重新选择目标渠道` : '请在控制台的「路由」页重新选择目标渠道';
      const msg = resolved.ghosts && resolved.ghosts.length
        ? `模型 "${model}" 命中的${resolved.rule ? `路由规则 ${resolved.rule.id}` : '兜底路由'}绑定的渠道已不存在(${resolved.ghosts.map(g => `${g.where}=${g.id}`).join('、')})。${port}`
        : `模型 "${model}" 没有匹配的可用渠道(${app} 组)。${port}`;
      return { ok: false, error: { code: protoTypeOf('no_route'), httpStatus: 503, message: msg }, stages, candidates, kindFilter, ghosts };
    }

    // ---- 策略与"预览能说到什么程度"
    const strategy = resolved.strategy || 'round_robin';
    const desc = describeStrategy(strategy);
    const counts = (typeof sessionCounts === 'function' ? sessionCounts() : sessionCounts) || {};
    const effective = effectiveMembers.slice(0, limits.maxCandidates).map(toCandidate);

    let predicted = null;
    if (desc.deterministic) {
      const picked = pickForPreview(resolved.rule || null, effectiveMembers, counts);
      if (picked && picked.provider) predicted = toCandidate(picked);
    }

    // ---- 幽灵引用与提醒
    if (ghosts.length) warn.push({ code: 'ghost_ref', message: '规则指向的渠道已删除' });
    if (!effectiveMembers.some(m => eligibleById(m.provider.id)))
      warn.push({ code: 'all_members_ineligible', message: '候选渠道全部处于冷却或熔断中,真实转发会退回全量兜底' });
    const slotEv = slotEvents[0];
    if (slotEv && slotEv.outcome === 'no_such_slot')
      warn.push({ code: 'slot_fell_through', message: `模型名 "${slotEv.detail.alias}" 像槽位别名,但槽位表里没有它,已按普通规则/兜底继续` });
    if (slotEv && slotEv.outcome === 'slot_unbound_falls_through')
      warn.push({ code: 'slot_unbound', message: `槽位别名 "${slotEv.detail.alias}" 在槽位表里存在但**没有绑定渠道**,已按普通规则/兜底继续;要让它生效请在控制台为该槽位选目标渠道` });
    if (truncated) warn.push({ code: 'rules_truncated', message: `判定事件超过预览上限,只跟踪了前 ${limits.maxTraceEvents} 条判定事件(共丢弃 ${omitted} 条)` });

    return {
      ok: true,
      input: {
        app, model, kind,
        // 只回显"有没有",不回显 token / bodyText 原文
        context: {
          hasSession: !!ctx.session, hasUa: !!ctx.ua, hasToken: !!ctx.token,
          hasBodyText: !!bodyText, bodyTextLen: bodyText.length,
        },
      },
      stages,
      matched: {
        via,
        ruleId: (resolved.rule && resolved.rule.id) || null,
        slot: resolved.slot || null,
        rule: matchedRule,
        strategy,
      },
      candidates,
      kindFilter,
      effective,
      selection: {
        strategy,
        deterministic: desc.deterministic,
        predicted,
        candidates: effectiveMembers.slice(0, limits.maxCandidates).map(m => m.provider.id),
        note: desc.note,
      },
      ghosts,
      warnings: warn,
      error: null,
      limits: { rulesTraced: emitted, rulesOmitted: omitted, truncated },
    };
  };
}

module.exports = { createExplainer, sanitizeProvider, describeStrategy, PREVIEW_LIMITS, SAFE_PROVIDER_FIELDS };
