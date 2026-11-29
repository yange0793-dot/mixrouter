'use strict';
// 请求准备:从「已解析好的请求体」到一份**不可变的执行计划**(RequestPlan)。
//
// 等价搬自 mixrouter.js 的 proxyHandler(四期重构的第二期:代理边界拆分;内部规划记录不随
// 仓库发布)。本模块拥有:
//   身份推断与会话标识 → 内容规则(压缩先于主槽)→ 槽位 → 候选池 →
//   Key 约束(含压缩专用 Key)。
//
// 它**不做**的事(边界即契约):
//   · 不消耗池游标以外的任何状态、不写日志、不发上游;
//   · 不决定下一次尝试 —— 那是 attempts 的事,prepare 只给出候选顺序;
//   · 不写最终日志、不累加用量 —— 那是请求上下文的事。
//
// 入口错误一律作为**返回值**给出({ error: { status, type, message } }),本模块不写 HTTP 响应:
// 回什么形状是入口编排的事,这里只说"这条请求不该转发,原因是这个"。

function createPreparer(deps) {
  const {
    UI_PORT, MAX_ATTEMPTS,
    storeOf, sessionKeyOf, sessionIdentity, sessionLabel,
    bodyRouteText, compactTexts, resolveRoute, compactLib, wireOf,
    resolveSessionTarget, sessionEntry, sessionBindingFor = () => null, clientToken, captureRequest,
  } = deps;

  const err = (status, type, message) => ({ error: { status, type, message } });
  // 通用入口错误:调用方拿到 status/type/message 直接交给 protoError
  const badRoute = (clientApp, resolved, modelIn) => {
    // 命中了槽位/压缩规则、但绑定的渠道查不到:直说哪一条指向了哪个已删渠道。
    // 报成"没有匹配的模型"会让用户以为登记没生效,跑去翻一遍找不到问题。
    if (resolved.slot) return `槽位 "${resolved.slot}" 的别名 "${modelIn}" 已无可用渠道:绑定的渠道可能已被删除,请在控制台 http://127.0.0.1:${UI_PORT} 的「槽位」重新选择目标`;
    if (resolved.ghosts && resolved.ghosts.length)
      return `模型 "${modelIn}" 命中的${resolved.rule ? `压缩设置 ${resolved.rule.id}` : '规则'}绑定的渠道已不存在（${resolved.ghosts.map(g => `${g.where}=${g.id}`).join('、')}）。请在控制台 http://127.0.0.1:${UI_PORT} 的「压缩设置」重新选择目标渠道`;
    if (clientApp === 'gemini') return `模型 "${modelIn}" 没有可用的 Claude 组渠道。Gemini 端点(/v1beta)按 Claude 组的模型登记路由,请在控制台 http://127.0.0.1:${UI_PORT} 给该组渠道补上这个模型名`;
    if (clientApp === 'codex') return `模型 "${modelIn}" 没有可用的 Codex 渠道。请在控制台 http://127.0.0.1:${UI_PORT} 给 Codex 组渠道补上模型名,或选择对应槽位`;
    return `模型 "${modelIn}" 没有可用的 Claude 渠道。请在控制台 http://127.0.0.1:${UI_PORT} 给渠道补上模型名,或选择对应槽位`;
  };

  // ep: classifyProxyRequest 的结果(app/kind/path),body: 已解析的请求体
  function prepareRequest(ep, body, req) {
    // Gemini 原生端点(/v1beta/models/...)复用 Claude 组的渠道、Key 与会话:模型就登记在
    // 那一组,出站 wire 由端点决定(attempt 里按 ep.app 固定为 gemini),不看渠道 wire_api。
    const clientApp = ep.app;
    const app = clientApp === 'gemini' ? 'claude' : clientApp;
    const modelIn = body.model || '';
    const ident = sessionIdentity(req, body, ep.client || app);
    const label = sessionLabel(body, app);
    const sessionBinding = sessionBindingFor(ident.key, app);
    // 内容分流(when.body)只看「system/instructions + 最后一条消息」,不看整段历史:
    // 整包 body 里带着全部对话,历史里偶然出现一次触发短语(比如把规则原文引用了一遍)
    // 就会让此后每条请求都改道,而且是永久性的——历史每轮都重发。实测踩过。
    // 压缩类请求的指令就在最后一条消息里,照旧命中。只在真有 when.body 规则时才拼。
    let routeLower;
    const bodyText = () => routeLower ?? (routeLower = bodyRouteText(body).toLowerCase());
    let resolved;
    try {
      resolved = resolveRoute(modelIn, {
        kind: ep.kind, session: ident.key, sessionBinding, ua: req.headers['user-agent'], token: clientToken(req), bodyText,
        compactTexts: () => compactTexts(body, app === 'codex'),
      }, app);
    } catch (error) {
      return err(error.statusCode || 400, error.type || error.code || 'invalid_request_error', error.message);
    }
    if (resolved.error) return { error: resolved.error };
    const providerApp = resolved.providerApp || app;
    const compactPin = compactLib.hasKeyPin(resolved.rule);
    // 专用 Key 失效就明确拒绝，不能默默退回渠道的生效账号。
    if (compactPin && !compactLib.pinnedProvider(resolved.rule, storeOf(providerApp)))
      return err(503, 'provider_key_unavailable_error', '压缩专用 Key 不可用，请在控制台重新选择');
    // 单一目标停用 → 明确分型(池会自动跳过停用成员,不会落到这)
    if (resolved.members.length === 1 && resolved.members[0].provider.enabled === false)
      return err(503, 'provider_disabled_error', `路由命中的渠道 "${resolved.members[0].provider.name}" 已停用`);
    // chat 协议客户端只能落到 chat 上游;responses 客户端两种上游都能落(chat 上游由代理翻译)
    let members = resolved.members;
    if (app === 'codex' && providerApp === 'claude' && members.length) {
      members = members.filter(m => ['responses', 'chat'].includes(wireOf(m.provider, providerApp)));
      if (!members.length) return err(400, 'wire_api_mismatch_error',
        'Codex 压缩模型需要 Responses 或 Chat 协议渠道，请在压缩设置中选择兼容渠道');
    }
    if (ep.kind === 'chat/completions' && members.length) {
      const chatOnly = members.filter(m => wireOf(m.provider, providerApp) === 'chat');
      if (!chatOnly.length) return err(400, 'wire_api_mismatch_error',
        '路由命中的 Codex 渠道都是 responses 协议,收不了 /v1/chat/completions;把渠道 wire_api 改成 chat,或让客户端改用 /v1/responses');
      members = chatOnly;
    }
    if (!members.length) return err(503, 'no_route_error', badRoute(clientApp, resolved, modelIn));

    // 显式绑定只钉一家渠道（包括普通槽位请求）；压缩与未绑定会话仍走原规则。
    const target = resolved.sessionBinding
      ? { member: members[0], sticky: false, rebind: false }
      : resolved.content
        ? { member: members[0], sticky: false, rebind: false }
        : resolveSessionTarget(resolved.rule, members, ident.key, label, ident.kind, app, resolved.strategy);
    const sess = sessionEntry(ident.key, ident.kind, label, app);
    // 在途请求 guard 的令牌(见 lib/routing/sessions.js 的 captureRequest/settleRequest)。
    // **必须在 entry 之后**捕获:记录不存在时令牌 seal 为 no-record,之后任何结算都不会写 ——
    // 这条请求不该替一条并不存在的记录建档。令牌只是快照,后续尝试拿它去结算。
    const flight = captureRequest(ident.key);
    const wasSticky = target.sticky && !target.rebind;
    // 候选顺序:本会话锁定的渠道优先,其余池成员依次作后备(只在还没给客户端写字节时才换)。
    // 名单再**循环复用**填满到 MAX_ATTEMPTS:单渠道时同一个成员会出现十次,于是失败后隔一秒
    // 重打同一个渠道,而不是一次就把 502 甩给客户端。member 是同一对象引用没问题 ——
    // attempt 每一发都从 store 现取最新渠道。
    const candidates = [target.member]
      .concat(members.filter(m => m.provider.id !== target.member.provider.id));
    const width = Math.max(1, MAX_ATTEMPTS);
    // 会话绑定的 members 只有这一家；保留同渠道重试，但绝不转移到其他渠道。
    const ordered = compactPin && resolved.members.length === 1
      ? [target.member]
      : Array.from({ length: width }, (_, k) => candidates[k % candidates.length]);

    return {
      plan: {
        app, kind: ep.kind, ep, body, req,
        modelIn, ident, label, sessionKey: sessionKeyOf(ident.key),
        resolved, compactPin, members, target, sess, flight, wasSticky, ordered,
      },
    };
  }

  return { prepareRequest };
}

module.exports = { createPreparer };
