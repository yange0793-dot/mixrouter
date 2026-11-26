'use strict';
// 单次 attempt:Key 重查 → 出站构造 → HTTP 调用 → 交响应分派。
//
// 等价搬自 mixrouter.js 的 proxyHandler 单次尝试段(第二期重构的 runAttempt 一行;
// 内部规划记录不随仓库发布)。
//
// 所有权(与规划的状态约束一一对应):
//   · 本次尝试的 HTTP 句柄与看门狗计时器**只在本函数里**创建与释放;
//   · 下一次尝试由调度层(lib/proxy/attempts.js)决定 —— 这里只经 loop 的窄接口回到它;
//   · 终态记录、客户端/上游取消器、端到端预算归请求上下文(lib/proxy/context.js),这里只读;
//   · 协议转换与转发在 lib/proxy/response.js,本函数只把这一发的控制面交给它。
//
// 活配置(store / slotMap)一律经注入的**访问器现取**,不在这里快照:
// 控制台刚保存的渠道与槽位必须对在途重试立刻生效(与拆分前同义)。

const { upstreamStreamFor, applyUpstreamStream } = require('../upstream-stream');
const { projectResponsesHistory, replayableUnprojectedHistory } = require('../responses-history');
const { isOfficialAgentRouterHttps } = require('../responses-recovery');
const { projectEncryptedReasoning } = require('../responses-encrypted');
const { activeKeyId, activeKeyBlocked, resolveKey } = require('../routing/keys');
const { sessionKeyChoice, unavailableSessionKey } = require('../routing/session-binding');
const { clearUpstreamModel } = require('../observability/upstream-model');
const { providerSpeedMode } = require('../codex-config');

function createAttempt(deps) {
  const {
    http, https, storeOf, refreshProvider, slotMapOf, compactLib,
    wireOf, upstreamPathOf, joinUpstreamPath, geminiUpstreamPath,
    buildUpstreamHeaders, buildOpenAiHeaders, buildGeminiHeaders, applyModel, toolFilter,
    safeHeader, hasCtlChar, transportAgent, createResponseArchive, channelSecrets, clientToken,
    errorClass, retryableStatus, sha256,
    wireResponses, wireChat, wireOpenai, wireGemini,
    convCacheKey, convCacheGen, rotateConvCacheGen,
    firstHeaderTimeoutFor, streamIdleTimeoutMs, nonstreamTotalTimeoutMs,
    responseArchiveOn, responseArchiveDir, uiPort, DEFAULT_UA_CODEX,
    dispatchResponse,
    // 显式会话绑定的凭据固定在计划快照里，不随渠道 active_key 的改变而漂移。
    // 删除/停用被绑定的 Key 时明确报错，绝不回退到渠道当前 Key 或自动备用。
    // 可选多 Key 自动备用(lib/routing/key-fallback.js)。**默认关闭**:渠道没开
    // key_fallback 时它的每个入口都原样返回,这里的行为与接之前逐字相同。
    // 失败排除集合与粘性都归它自己,本模块只在三个点上问它:选号、失败归因、成功恢复。
    keyFallback,
    // 会话在途 guard 的结算入口由装配处注入(本模块不 require 主入口,也不认识会话存储)。
    settleRequest,
  } = deps;
  const { responsesToChat } = wireOpenai;

  // loop:调度层窄接口(lib/proxy/attempts.js)
  //   loop.ordered / loop.retry(i) / loop.useConvRetry() / loop.convRetriesLeft
  //   loop.noteAttempt(i) —— 这一发真的打到上游了:调度层按它数同渠道连续尝试
  // ctx:请求上下文(lib/proxy/context.js)
  // i:候选游标
  function runAttempt(loop, plan, ctx, i) {
    // 阶段流水是旁路:ctx 由 lib/proxy/context.js 提供时一定有 recordAttemptEvent,
    // 但 attempt 也可能被单测/嵌入方直接调用 —— 缺了它也只能少记,不能抛。
    const note = event => { try { if (typeof ctx.recordAttemptEvent === 'function') ctx.recordAttemptEvent(event); } catch {} };
    const { entry, started, deadlineMs, deadlineAt } = ctx;
    const { ep, body, req, modelIn, ident, resolved, compactPin, sessionKey } = plan;
    const sessionBinding = resolved.requestKey || resolved.sessionBinding || null;
    const keyPinned = compactPin || !!sessionBinding?.key_id;
    const ordered = plan.ordered;
    const app = plan.app;
    const providerApp = resolved.providerApp || app;
    const member = ordered[i];
    // entry 是整条请求共用的,错误归因却必须属于当前这一发。旧失败仍在 attempt trace 中;
    // 开始新尝试才清掉,不在 200 头/最终收尾时盲清,否则会吞掉这次体阶段的真实错误。
    entry.status = 0; entry.err = ''; entry.err_class = '';
    delete entry.service_tier;
    // 上游模型证据同样只属于当前这一发:上一发哪怕自报过模型,也只是**那一次失败**的
    // 观察,不能留给后面的成功条目(否则日志里会出现"请求名对、上游模型是上一条渠道的")。
    clearUpstreamModel(entry);

    // 每次尝试重查渠道的生效 Key。
    // keyModel 只用于"这次是哪个模型"的 Key 失败归因(模型级记录按它做键)。
    // 它必须与 select/failure/success 三处一致,否则同一把 Key 会同时挂在两个模型名下。
    const keyModel = member.model || modelIn;
    let keyChoice;
    const nativeSnapshot = plan.nativeRecovery;
    const frozenNative = nativeSnapshot && nativeSnapshot.providerId === member.provider.id
      && nativeSnapshot.memberModel === member.model;
    try {
      const latest = typeof refreshProvider === 'function'
        ? refreshProvider(member.provider, providerApp, plan)
        : storeOf(providerApp).find(p => p.id === member.provider.id);
      if ((sessionBinding || frozenNative) && (!latest || latest.enabled === false))
        throw new Error('请求固定的渠道已删除或停用');
      if (frozenNative) {
        const selected = nativeSnapshot.keyChoice;
        const currentKey = resolveKey(latest, selected.key_id);
        if (!currentKey || currentKey.key !== selected.provider.api_key)
          throw new Error('请求固定的 Key 已删除、停用或替换');
        keyChoice = selected;
      } else {
        // 渠道在重试前被删除时继续使用请求原有的候选快照。
        const provider = latest || member.provider;
        keyChoice = sessionBinding
          ? sessionKeyChoice(provider, sessionBinding)
          : { provider, key_id: activeKeyId(provider), key_source: 'provider_active' };
        if (sessionBinding && !keyChoice) throw new Error(unavailableSessionKey);
        if (!sessionBinding && !compactPin && activeKeyBlocked(provider)) {
          if (ordered[i + 1] && ordered[i + 1].provider.id !== provider.id) {
            entry.failover = true;
            return loop.retry(i + 1);
          }
          throw new Error('渠道生效 Key 不可用，请在控制台重新启用或选择账号');
        }
        // 可选多 Key 自动备用:默认关闭时返回的就是传进去的同一个对象。
        // 会话粘性 Key 被删/停用时它抛明确错误(不静默换号),与上一句同一个 catch。
        if (!keyPinned && keyFallback && typeof keyFallback.select === 'function') {
          keyChoice = keyFallback.select({
            // sessionKey 用**完整身份键**(ident.key),不是 plan.sessionKey:
            // 后者是给日志看的 8 位短键(sessionKeyOf),拿它当粘性表的键会让不同会话撞在一起,
            // 于是 A 会话挑中的备用账号会漏给 B 会话。
            provider, keyChoice, sessionKey: ident.key, model: keyModel,
            pinned: compactPin === true, failedKeys: ctx.failedKeys || (ctx.failedKeys = new Set()),
          }) || keyChoice;
        }
      }
    } catch (e) {
      entry.ms = Date.now() - started;
      entry.status = 503; entry.err = e.message; entry.err_class = 'provider_key_unavailable';
      // 阶段流水只记分类与渠道,不记 e.message(它可能带 Key 或上游原文)。
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: member.provider.id,
        model: member.model || modelIn, status: 503, code: 'provider_key_unavailable' });
      ctx.finish();
      return ctx.sendErr(503, 'provider_key_unavailable_error', entry.err, entry.err_class);
    }
    entry.key_id = compactPin ? resolved.rule.key_id : keyChoice.key_id;
    entry.key_source = compactPin ? 'compact' : resolved.requestKey ? 'request' : keyChoice.key_source;
    const provider = compactPin ? compactLib.pinnedProvider(resolved.rule, storeOf(providerApp)) : keyChoice.provider;
    if (compactPin && (!provider || provider.id !== member.provider.id)) {
      entry.ms = Date.now() - started;
      entry.status = 503; entry.err = '压缩专用 Key 不可用，请在控制台重新选择';
      entry.err_class = 'provider_key_unavailable';
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: member.provider.id,
        model: member.model || modelIn, status: 503, code: 'provider_key_unavailable' });
      ctx.finish();
      return ctx.sendErr(503, 'provider_key_unavailable_error', entry.err, entry.err_class);
    }
    // Gemini 原生端点的上游协议由**端点**决定:同一家渠道的 wire_api 描述的是 Claude/Codex
    // 流量(如 anyrouter 的 responses),拿它去发 /v1beta 只会 404。这里固定 gemini。
    const wire = ep.app === 'gemini' ? 'gemini' : wireOf(provider, providerApp);
    const recoveryKeyChoice = { ...keyChoice, provider: { ...provider, wire_api: wire } };
    // 候选表按 MAX_ATTEMPTS 循环填满,单渠道时后一项还是它自己。本地预检拒绝(能力不匹配、
    // 坏凭据)对同一渠道每次结论都一样,再重打十遍只是把错误推迟九秒;
    // 只有下一个候选真是**别的渠道**时才值得换过去。
    const nextIsOtherProvider = () => i + 1 < ordered.length
      && ordered[i + 1].provider.id !== provider.id;
    // 原生 Responses 压缩只能落到 responses 协议渠道:chat 网关没有 /v1/responses/compact 这个
    // 端点,硬发过去只会被上游当成未知路径。同一池里还有别的候选就先换一个;全都不是
    // responses 就明确 501 —— 报 502「上游失败」会把"这条路由配错了"说成"上游坏了"。
    // 注意这一跳在 netAttempts++ **之前**:没打出去的候选不算一次上游调用。
    if (ep.kind === 'responses/compact' && wire !== 'responses') {
      if (nextIsOtherProvider()) return loop.retry(i + 1);
      entry.ms = Date.now() - started;
      entry.status = 501; entry.err = 'Chat 渠道不支持原生 Responses 压缩，请选择 Responses 渠道';
      entry.err_class = 'unsupported_compaction';
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id,
        model: member.model || modelIn, status: 501, code: 'unsupported_compaction' });
      ctx.finish();
      return ctx.sendErr(501, 'invalid_request_error', entry.err, entry.err_class);
    }
    // claude 客户端落到 responses/chat 型渠道:本进程内翻译
    // (lib/wire-responses.js 翻 Responses,lib/wire-chat.js 翻 Chat Completions)
    const conv = ['responses', 'chat', 'gemini'].includes(wire) && ep.kind === 'messages';
    const nativeResponses = wire === 'responses' && ep.kind === 'responses';
    const sessKey = sessionKey;
    // count_tokens 在 responses 线上没有对应端点,本地按体积估一个(与旧转换代理同口径)。
    // **这一支排在 netAttempts 之前**:它是纯本地计算,一个字节都不发上游 ——
    // 既不该消耗"真实上游调用"的预算,也不该被算成一次渠道尝试。attempts 恒为 0。
    if (ep.kind === 'count_tokens' && wire !== 'anthropic') {
      entry.attempts = ctx.netAttempts; entry.provider = provider.name;
      entry.provider_id = provider.id; entry.provider_app = providerApp;
      entry.model_out = member.model || modelIn; entry.wire = wire; entry.status = 200;
      // 图片精简会改写同一份 body:估算要按**出站**体积算,否则已被替换掉的图片字节
      // 仍会被算进 input,客户端据此过早触发压缩。没有精简时沿用已记下的上传字节数。
      entry.in = Math.max(1, Math.ceil((entry.images_removed ? Buffer.byteLength(JSON.stringify(body)) : ctx.rawLen) / 4));
      // 耗时不能漏:同函数其它每个终态都赋了 entry.ms,只有这条本地估算的成功路径没赋,
      // 于是这一类请求在日志与控制台统计里的耗时是空的,分位数也少了一批样本
      entry.ms = Date.now() - started;
      // 本地估算没有发上游:记 response/200 但 attempts 保持 0,页面不会把它当真实网络调用。
      note({ phase: 'response', attempt: 0, provider_id: provider.id,
        model: member.model || modelIn, status: 200 });
      ctx.finish();
      if (ctx.res.headersSent) return;
      ctx.res.writeHead(200, {
        'Content-Type': 'application/json', 'x-mixrouter-app': app,
        'x-mixrouter-provider': safeHeader(provider.name), 'x-mixrouter-model': safeHeader(member.model || modelIn),
        'x-mixrouter-session': safeHeader(sessKey),
      });
      return ctx.res.end(JSON.stringify({ input_tokens: entry.in }));
    }
    // 默认保留各转换线的出站形状;只有 resolved rule 的显式布尔值才覆盖 OpenAI 上游。
    // 客户端 body.stream 不改,响应侧仍据它选择 SSE 或整包 JSON。
    // Gemini 客户端用路径上的方法选流式(streamGenerateContent),body 里没有 stream 字段。
    const upstreamStream = ep.app === 'gemini' ? ep.method === 'streamGenerateContent'
      : upstreamStreamFor({ wire, kind: ep.kind, body, rule: resolved.rule });
    const streamOverride = ep.kind !== 'responses/compact' && (wire === 'chat' || wire === 'responses')
      && typeof resolved.rule?.upstream_stream === 'boolean';
    // 存量脏凭据:控制台的写入闸门是后加的,已经躺在 providers.json 里的换行 Key 还可能被
    // 转发到。**不要**悄悄把它洗干净再发出去——那样上游只会回一个没头没脑的 401,用户看到
    // 的是"Key 失效了",而真正的原因是数据里有控制字符。明确报出来,并说清去哪修。
    // (不能就这么发出去:transport.request 会同步抛,吞掉整条请求。见下面那个 try)
    if (hasCtlChar(provider.api_key)) {
      // 只记分类:凭据本身(哪怕坏掉)一个字都不进 trace。
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id,
        model: member.model || modelIn, status: 502, code: 'bad_credential' });
      if (nextIsOtherProvider()) { entry.failover = true; return loop.retry(i + 1); }
      entry.ms = Date.now() - started;
      entry.status = 502;
      entry.err = `渠道 ${provider.name} 的 API Key 含换行或控制字符,无法发送`;
      entry.err_class = 'bad_credential';
      ctx.finish();
      return ctx.sendErr(502, 'api_error',
        `上游 ${provider.name} 的 API Key 含换行或控制字符,请求无法发出。请到控制台 http://127.0.0.1:${uiPort} 重新粘贴该渠道的 API Key`, 'bad_credential');
    }
    // 存量坏地址:new URL 会在受保护的 transport.request 之外同步抛,整条请求没有任何响应,
    // 也不会换到池内其它渠道。明确按本渠道失败处理,能换就换。
    let upstream;
    try { upstream = new URL(provider.base_url); }
    catch {
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id,
        model: member.model || modelIn, status: 502, code: 'invalid_base_url' });
      if (nextIsOtherProvider()) { entry.failover = true; return loop.retry(i + 1); }
      entry.ms = Date.now() - started;
      entry.status = 502;
      entry.err = `渠道 ${provider.name} 的 base_url 不是合法地址`;
      entry.err_class = 'invalid_base_url';
      ctx.finish();
      return ctx.sendErr(502, 'api_error',
        `渠道 ${provider.name} 的 Base URL 不是合法地址,请求无法发出。请到控制台 http://127.0.0.1:${uiPort} 重新填写该渠道地址`, 'invalid_base_url');
    }
    const headers = frozenNative ? { ...nativeSnapshot.headers }
      : wire === 'gemini' ? buildGeminiHeaders(provider, req)
        : wire === 'anthropic' ? buildUpstreamHeaders(provider, req) : buildOpenAiHeaders(provider, req, upstreamStream);
    // [1M] 后缀与 beta 头只对 Anthropic 上游有意义;Responses 上游收的是裸名;
    // Gemini 上游按落点模型原名拼进路径,不做后缀处理。
    const model = frozenNative ? nativeSnapshot.model
      : wire === 'gemini' ? (member.model || modelIn)
        : wire === 'anthropic' ? applyModel(member.model || modelIn, headers) : wireResponses.stripModelSuffix(member.model || modelIn);
    // 槽位级工具剥离(见 lib/tool-filter.js):命中槽位配了 dropTools 就从**出站 body**里
    // 删掉这些工具。位置必须在 outBody 之前——五种 wire 分支共用同一个 body,这里删一次
    // 就全覆盖;放到各分支里写就要写五遍,漏一处就是"某条线上主链还有 Bash"。
    // body 是整条请求共用的对象,failover 复用同一对象:apply 是幂等的,第二轮返回 0,
    // entry.tools_dropped 不会被重复计数(只记第一次真删掉的数量)。
    // 按**该槽位所属协议组**取配置:两组槽名可以重名(main/subagent 都有),恒取 .claude
    // 会让 codex 槽读到 claude 槽的 dropTools(反之亦然),把另一组配的工具静默删掉。
    // rule.app 缺失时回落到请求所属组;再取不到才沿用旧行为(claude 组)。
    const slotMaps = slotMapOf() || {};
    const slotCfg = resolved.slot
      ? ((slotMaps[resolved.rule?.app || app] || {})[resolved.slot]
        || (slotMaps.claude || {})[resolved.slot] || null)
      : null;
    if (slotCfg && Array.isArray(slotCfg.dropTools) && slotCfg.dropTools.length) {
      const dropped = toolFilter.apply(body, slotCfg.dropTools);
      if (dropped) entry.tools_dropped = (entry.tools_dropped || 0) + dropped;
    }
    // prompt_cache_key 的渠道亲和(new-api 系)只对 responses 线有意义,chat 线没有这个概念
    const convKey = conv && wire === 'responses' ? convCacheKey(sessKey, provider.id, convCacheGen(sessKey, provider.id)) : '';
    // 转换线的诊断计数:客户端到底把 thinking 回传了没有。deepseek 系 responses 上游要求
    // 历史里每个 function_call 都带着 reasoning_text,缺了就是整包 400——两个数进
    // requests.jsonl,下次再出这种 400 时一眼能看出是不是客户端没回传(think=0),还是
    // 回传了但转换/位置不对(think>0 还 400)。
    const convStats = {};
    // 上游是 Codex 型通道时按 Codex 客户端的样子说话(claude-cli 的 UA 会被这类网关另眼看待);
    // chat 型网关走 buildOpenAiHeaders 的默认 UA,不需要这层伪装
    if (conv && wire === 'responses') headers['User-Agent'] = safeHeader(provider.ua) || DEFAULT_UA_CODEX;
    const convertedBody = wire === 'gemini'
      // Gemini 原生 body 原样转发;入口补进来的 model 只是给路由/日志用的,不发给上游。
      ? (conv ? wireGemini.anthropicToGemini({ ...body, model }, { stats: convStats })
        : (({ model: _modelForRouting, ...rest }) => rest)(body))
      : (wire === 'chat' && ep.kind === 'responses')
      ? responsesToChat({ ...body, model }, provider)
      : (wire === 'chat' && ep.kind === 'messages')
      ? wireChat.anthropicToChat({ ...body, model }, { stats: convStats })
      : conv
      ? wireResponses.anthropicToResponses({ ...body, model }, { promptCacheKey: convKey, stats: convStats })
      : wire === 'anthropic' && ep.kind === 'messages'
      ? { ...body, model, stream: true }
      : { ...body, model };
    // 转换器先返回对象,再统一覆写。无覆盖的原生透传不新增 stream 键,compact 完全不碰。
    const setStream = wire !== 'gemini' && ep.kind !== 'responses/compact' && (streamOverride || conv
      || (wire === 'anthropic' && ep.kind === 'messages') || (wire === 'chat' && ep.kind === 'responses'));
    const streamBody = frozenNative ? nativeSnapshot.streamBody
      : setStream ? applyUpstreamStream(convertedBody, upstreamStream) : convertedBody;
    // 每次选定出站卡后再定档；同一模型、入站旧档位或上一跳都不能替这张卡选速度。
    if (!frozenNative && app === 'codex' && providerApp === 'codex' && ep.kind !== 'responses/compact') {
      const mode = providerSpeedMode(provider);
      if (mode) streamBody.service_tier = mode === 'fast' ? 'priority' : mode;
      else delete streamBody.service_tier;
    } else if (app === 'claude' && conv && wire !== 'gemini' && providerApp === 'claude' &&
               (provider.claude_speed_mode === 'fast' || provider.claude_speed_mode === 'ultrafast')) {
      streamBody.service_tier = provider.claude_speed_mode;
    }
    if (['priority', 'ultrafast', 'fast'].includes(streamBody.service_tier)) entry.service_tier = streamBody.service_tier;
    const outBody = frozenNative ? nativeSnapshot.outBody : JSON.stringify(streamBody);
    // A snapshot becomes active only when the new native recovery path starts.
    // Ordinary configured HTTP/key failover remains live; successful requests do
    // not copy their potentially large history into a second parsed object.
    const nativeState = frozenNative ? nativeSnapshot : ep.kind === 'responses' && (nativeResponses || wire === 'chat') ? {
      providerId: provider.id, memberModel: member.model, model,
      keyChoice: recoveryKeyChoice, headers: { ...headers }, outBody, projected: false, encryptedDowngraded: false,
    } : null;
    if (conv) { entry.think = convStats.think || 0; entry.reasoning = convStats.reasoning || 0; }
    // 记录实际发往上游的档位，转换线以转换结果为准。
    entry.effort = nativeResponses ? (streamBody.reasoning?.effort || '')
      : wire === 'chat' && ep.kind === 'responses' ? (streamBody.reasoning_effort || '')
      : convStats.effort || (wire === 'anthropic' && body.output_config && body.output_config.effort) || '';
    entry.attempts = ctx.netAttempts;
    entry.provider = provider.name;
    // 显示名不唯一;用量页按 id 分组,按渠道库标协议组(共用压缩时 providerApp ≠ app)。
    entry.provider_id = provider.id;
    entry.provider_app = providerApp;
    entry.model_out = model;
    entry.wire = wire;

    let archive = null, archiveEnded = false, archiveStream = upstreamStream;
    let archiveStatus = 0, receivedResponse = false;
    // 每次 HTTP 尝试分开记录；仅保存上游返回内容，不保存请求头与 prompt。
    if (responseArchiveOn) {
      try {
        archive = createResponseArchive({
          enabled: true, directory: responseArchiveDir, provider: provider.id, format: wire, stream: upstreamStream,
          metadata: { requestId: ctx.archiveRequestId, attempt: ctx.netAttempts + 1, model, modelIn,
            sessionHash: sha256(String(ident.key)),
            rule: entry.rule, app, kind: ep.kind, providerName: provider.name },
          secrets: () => [clientToken(req), ...channelSecrets()].filter(x => typeof x === 'string' && x.length),
          onError: () => console.error('[response-archive] 归档失败；本次返回不受影响'),
        });
      } catch { console.error('[response-archive] 无法建立归档；本次返回不受影响'); }
    }
    const finishArchive = (complete, errorClass = '') => {
      if (!archive || archiveEnded) return;
      archiveEnded = true;
      Promise.resolve(archive.finish({ status: archiveStatus, complete, errorClass, stream: archiveStream }))
        .catch(() => console.error('[response-archive] 归档收尾失败'));
    };

    const transport = upstream.protocol === 'https:' ? https : http;
    let done = false;
    // 本次尝试等响应头的预算:按发往上游的形状算(见 upstreamStream)——恒流式后上游一
    // 接受就发头,给短预算即可;「等整篇生成完才发头」的形状只剩 responses/chat 直通才有可能
    const firstHeaderMs = firstHeaderTimeoutFor(upstreamStream);
    // 本次尝试失败:记账后按重试预算打下一个候选(失败不禁用渠道,没有冷却)
    const nextOrFail = (reason, errMsg, errClass) => {
      // 本次尝试作废:先把它的看门狗(含头阶段那个)拆掉,再去打下一个渠道。
      // 漏拆的头阶段定时器会在 deadlineAt 到点后对一个早已收尾的请求开火
      ctx.clearAttemptTimers();
      // 客户端已断开:重试没有意义,也别把取消算成渠道失败
      if (ctx.clientClosed) {
        if (!ctx.finalized) {
          entry.status = 499; entry.err = errMsg || 'client closed'; entry.err_class = 'cancelled';
          entry.ms = Date.now() - started; ctx.finish();
        }
        return;
      }
      entry.err_class = errClass || errorClass(reason || 0, '') || 'network_error';
      // 阶段流水:这一次作废的真实原因(分类,不是正文)。reason 是上游状态码时有值;
      // 连接失败/超时时为 0,页面按 code 区分,不会被当成 200。
      const reasonStatus = Number(reason) >= 100 && Number(reason) <= 599 ? Number(reason) : (entry.status || 0);
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
        status: reasonStatus, code: entry.err_class || '' });
      if (frozenNative && loop.retrySame(i, () => { done = true; })) return;
      if (!frozenNative && i + 1 < ordered.length) {
        // 只有下一个候选真是**别的渠道**才算故障转移:候选表按 MAX_ATTEMPTS 循环填满,
        // 单渠道时后一项还是它自己,把重试记成转移会把会话绑定和 ↷ 标记都说错。
        if (ordered[i + 1].provider.id !== provider.id) entry.failover = true;
        return loop.retry(i + 1);
      }
      entry.ms = Date.now() - started; entry.err = errMsg;
      entry.status = entry.status || 502;
      ctx.finish();
      ctx.sendErr(entry.status, 'api_error', `上游 ${provider.name} 请求失败: ${errMsg}`, entry.err_class || 'upstream_server');
    };
    // 等响应头这一段也要被端到端总预算夹住。以前总 deadline 的定时器只在**拿到响应头之后**
    // 才创建,于是这一段只剩 socket timeout:而它是空闲超时,上游每来一个字节就重置一次
    // (实测每 20ms 补一个未结束的响应头字节,就能把预算拖过一倍以上),客户端最后只能自己
    // 取消,日志记成 499 client closed 而不是真实的 timeout——设备和服务两端都白等。
    // 现在头阶段用同一个绝对时刻 deadlineAt 兜底,响应头一到就交给体阶段的定时器接力。
    const headerDeadline = setTimeout(() => {
      if (done) return; // 响应头已经回来了,体阶段的 deadlineTimer 接手
      done = true;
      ctx.markDeadlineHit();
      entry.status = 504;
      entry.err = entry.err || `超出端到端总预算(${Math.round(deadlineMs / 1000)}s)`;
      entry.err_class = entry.err_class || 'timeout';
      note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id,
        model, status: 504, code: entry.err_class || 'timeout' });
      try { creq.destroy(new Error('timeout: 端到端总预算用尽')); } catch {}
      entry.ms = Date.now() - started;
      ctx.finish();
      if (!ctx.res.headersSent) ctx.sendErr(504, 'api_error', `上游 ${provider.name} 超出端到端总预算`, 'timeout');
      else if (!ctx.res.writableEnded) { try { ctx.res.end(); } catch {} }
    }, Math.max(1, deadlineAt - Date.now()));
    if (headerDeadline.unref) headerDeadline.unref();
    ctx.setActiveTimers({ bodyTimer: null, deadlineTimer: headerDeadline });
    // transport.request 会**同步**抛:请求头里混进控制字符(渠道 Key 是从控制台抄进来的,
    // 粘贴时带个换行太容易了)、hostname 非法等等。它抛在这里就等于这一次请求凭空消失——
    // 不走 nextOrFail、不写日志,客户端干等到自己的超时,而日志里一个字都没有。
    // 落进 catch 后走正常的失败链路:换下一个候选,或按网络错误如实收尾。
    let creq;
    try {
      creq = transport.request({
      protocol: upstream.protocol, hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      path: joinUpstreamPath(upstream.pathname, wire === 'gemini' ? geminiUpstreamPath(model, ep) : upstreamPathOf(wire, ep)),
      method: 'POST', headers,
      agent: transportAgent(upstream.protocol, provider),
      // 首字节(响应头)超时;流式与非流式预算不同(见 firstHeaderTimeoutFor),
      // 之后再由空闲看门狗、非流式 body 计时和端到端总 deadline 兜住
      timeout: firstHeaderMs,
    }, cres => {
      receivedResponse = true;
      archiveStatus = cres.statusCode;
      archiveStream = String(cres.headers['content-type'] || '').includes('text/event-stream');
      if (archive) cres.on('data', chunk => archive.write(chunk));
      cres.once('end', () => finishArchive(cres.complete, cres.statusCode >= 400 ? errorClass(cres.statusCode) : ''));
      cres.once('error', () => finishArchive(false, ctx.clientClosed ? 'cancelled' : 'stream_error'));
      cres.once('close', () => finishArchive(false, ctx.clientClosed ? 'cancelled' : 'stream_aborted'));
      if (done) { cres.resume(); return; }
      // 首字延迟:请求开始 → 上游响应头到达(Node 的 response 回调就是响应头到齐那一刻,
      // 字节更早不可能先到)。多次尝试时每次命中都覆盖,最终留下的是真正给出响应的那一发的
      // 时刻;失败转移期间耗掉的时间照算 —— 这就是用户实际等到的首字。
      // 下限 1:本机 mock 上游常在同一个毫秒里回包,0 会被统计当成"没测到"。
      entry.ttfb_ms = Math.max(1, Date.now() - started);
      // 阶段流水:这一发真的拿到了响应头。status 是上游给的原样状态码;>=400 时同时记分类,
      // 但**不代表终态** —— 下面可能还要换渠道重试。
      note({ phase: 'response', attempt: ctx.netAttempts, provider_id: provider.id, model,
        status: cres.statusCode, code: cres.statusCode >= 400 ? errorClass(cres.statusCode, '') : '' });
      clearTimeout(headerDeadline); // 头阶段结束,接下来由体阶段的 deadlineTimer 接力
      ctx.setActiveTimers(null);
      ctx.setActiveResponse(cres);
      // 上游整体性故障(5xx / 限流 / 额度耗尽)时,趁还没给客户端写任何字节重来:
      // 转换场景先在同一个渠道里换一代 prompt_cache_key(坏上游渠道会被亲和钉住),
      // 次数用完再换池里的下一个渠道
      // 额池耗尽的 402 不算瞬时故障:候选表是按 MAX_ATTEMPTS 循环填的,单渠道时"下一个"
      // 还是它自己,再打十次只会把同一句"余额不足"重复十遍。这种状态只在池里真有别的
      // 渠道时才值得继续(换一家去花),否则如实把 402 交给客户端。
      // 转换线例外:那一侧的 402 往往来自网关的按次限流,重试会换 cache 代际/换 Key,
      // 而且有自己那条整条请求共用的 CONV_RETRIES 配额管着,不会变成十连撞。
      const nextMember = ordered[i + 1];
      const nextIsOther = !!nextMember && nextMember.provider.id !== provider.id;
      // ---- 可选多 Key 自动备用(默认关闭时下面整块都不做事)----
      // 只有在**还没给客户端写任何字节**时才允许换号:这一刻是响应头刚到、体还没转发的
      // 唯一安全点。归因交给 key-fallback:401/402 记账号级,403/404/429 只记模型级,
      // 网络/5xx/其它 4xx 返回 scope:'none'(不轮换 Key —— 账号没坏,也不禁用渠道)。
      // 换号重试打的是**同一个候选 i**(同一个渠道、另一把号),不推进游标、不改模型、
      // 不写 active_key,也**不扩大预算**:每次重试都是一次真实上游调用,由调度层的
      // netAttempts 上限管着。
      if (!frozenNative && !keyPinned && keyFallback && typeof keyFallback.failure === 'function' && cres.statusCode >= 400) {
        let verdict = null;
        try {
          verdict = keyFallback.failure({
            provider, key_id: entry.key_id, model: keyModel, status: cres.statusCode,
            pinned: compactPin, failedKeys: ctx.failedKeys || (ctx.failedKeys = new Set()),
          });
        } catch { verdict = null; }
        const budgetLeft = ctx.netAttempts < ctx.maxUpstreamCalls && !ctx.clientClosed && !ctx.deadlineHit;
        if (verdict && verdict.switchable && budgetLeft) {
          done = true;
          cres.resume();
          ctx.clearAttemptTimers();
          // 换号是一次真实的失败尝试:页面要看见"这个账号不行,换下一条"。
          note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
            status: cres.statusCode, code: errorClass(cres.statusCode, '') || 'key_fallback' });
          return loop.retry(i);
        }
      }
      // 限流(429)只说明"现在别打这么快",不是渠道故障:继续走原有重试预算,
      // 但不计入同渠道连续硬失败上限,并清零已有计数。用户既定策略是"限流只能重试",
      // 这里不能让它被硬故障上限提前终态。
      if (cres.statusCode === 429 && typeof loop.resetSameProvider === 'function') loop.resetSameProvider();
      const worthRetrying = cres.statusCode !== 402 || nextIsOther || conv;
      if (!frozenNative && worthRetrying && retryableStatus(cres.statusCode) && ((conv && loop.convRetriesLeft > 0) || i + 1 < ordered.length)) {
        // 同渠道重试优先(换 key / 换 cache 代际);次数用完再交给候选表的下一个 i
        if (conv && loop.convRetriesLeft > 0) {
          done = true;
          cres.resume();
          ctx.clearAttemptTimers();
          // 同渠道重打也是一次失败尝试:页面要看见"这一发被上游拒了,所以换了 cache 代际"。
          note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
            status: cres.statusCode, code: errorClass(cres.statusCode, '') });
          loop.useConvRetry();
          if (wire === 'responses') rotateConvCacheGen(sessKey, provider.id);
          return loop.retry(i);
        }
        if (i + 1 < ordered.length) {
          done = true;
          cres.resume();
          return nextOrFail(cres.statusCode, `HTTP ${cres.statusCode}`);
        }
      }
      done = true;
      entry.status = cres.statusCode;
      if (cres.statusCode >= 400) {
        entry.err_class = errorClass(cres.statusCode, '');
      } else if (keyFallback && typeof keyFallback.success === 'function') {
        // 成功即清诊断记录:删掉这把 Key 的账号级与本次模型级失败记录,并把会话粘性前移到成功这把。
        // 只在响应头 <400 时记(与 key-fallback 的约定一致);体阶段夭折仍会走
        // upstreamDead 并把终态改成 502,但那不是"账号有问题"的证据,不该记为 Key 失败。
        try { keyFallback.success({ provider, key_id: entry.key_id, model: keyModel, sessionKey: ident.key, pinned: keyPinned }); } catch {}
      }
      // 成功响应头不是终态:usage 与完整性由响应解析那一侧判定。
      entry.sticky = plan.wasSticky && !entry.failover;
      // 落到这个渠道就把它记进会话(含失败转移后重新绑定),后续请求继续粘它。
      // 槽位请求例外:一条 haiku 起标题请求就把整个对话挪到槽位渠道的话,下一条主模型请求
      // 会跟着跑偏,同一对话内的 prompt 缓存被打断(与 README 的承诺相反)。
      //
      // 会话在请求完成前可能已被删除。只向原记录更新自动粘性与实际落点。
      const sess = plan.sess;
      const rebind = cres.statusCode < 400 && !resolved.content && !resolved.slot
        && (sess.providerId !== provider.id || entry.failover);
      const landed = {
        providerId: provider.id, model, ruleId: (resolved.rule && resolved.rule.id) || 'default',
      };
      const settle = {
        actual: { ...landed, provider_app: providerApp, key_id: entry.key_id || '', key_source: entry.key_source || '', slot: resolved.slot || '', sticky: !!entry.sticky, status: cres.statusCode },
      };
      // 显式渠道绑定独立于自动粘性，不从响应结算处改写；槽位/压缩也不改它。
      if (rebind && !plan.sess.session_binding && !sessionBinding) settle.binding = landed;
      settleRequest(plan.flight, settle);
      const ct = String(cres.headers['content-type'] || 'application/json');
      const isSse = ct.includes('text/event-stream');
      // 非流式总超时:从拿到响应头起算,整个 body 拖过上限就掐断
      const bodyTimer = !isSse && nonstreamTotalTimeoutMs ? setTimeout(() => {
        if (responsePrefixPending && !ctx.res.headersSent) {
          upstreamDead('body timeout', 'timeout', { status: 504, message: '响应体超时' });
        }
        try { cres.destroy(new Error('body timeout')); } catch {}
      }, nonstreamTotalTimeoutMs) : null;
      // 端到端总 deadline 的**体阶段**:同一段预算在等响应头时已由 headerDeadline 兜过,
      // 这里接着管"响应头已到、body 还没结束"的那一段。deadlineMs/deadlineAt 在请求入口就算好
      const deadlineTimer = deadlineMs ? setTimeout(() => {
        if (responseDone || convRetrying) return;
        ctx.markDeadlineHit();
        // 先把自己钉进日志:后面 relay / upstreamDead 的收尾都用 || 兜底,不会覆盖真实原因
        entry.err = entry.err || `超出端到端总预算(${Math.round(deadlineMs / 1000)}s)`;
        entry.err_class = entry.err_class || 'timeout';
        try { cres.destroy(new Error('timeout: 端到端总预算用尽')); } catch {}
        // 还没提交给客户端就直接给一条明确的 504,别让它耗到自己的本地超时
        if (!ctx.res.headersSent) {
          upstreamDead(entry.err, 'timeout', { status: 504, message: '超出端到端总预算' });
        }
      }, Math.max(1, deadlineAt - Date.now())) : null;
      // 看门狗只是兜底,不该成为"进程还不能退出去"的理由(测试里漏清就会挂满整个总预算)
      if (bodyTimer && bodyTimer.unref) bodyTimer.unref();
      if (deadlineTimer && deadlineTimer.unref) deadlineTimer.unref();
      ctx.setActiveTimers({ bodyTimer, deadlineTimer });
      const finishEntry = u => {
        if (ctx.finalized || convRetrying) return;
        responseDone = true;
        disarmIdle();
        ctx.clearAttemptTimers();
        entry.ms = Date.now() - started;
        if (u) {
          entry.cache_write = u.cache_write || 0;
          entry.in = u.in || 0;
          entry.out = u.out || 0; entry.cache_read = u.cache_read || 0;
          entry.usage_normalized = false;
        }
        if (!entry.err_class && entry.status >= 400) entry.err_class = errorClass(entry.status, '');
        ctx.finish();
      };
      const outHeaders = {
        'Content-Type': ct,
        'x-mixrouter-app': app,
        'x-mixrouter-provider': safeHeader(provider.name),
        'x-mixrouter-model': safeHeader(model),
        'x-mixrouter-session': safeHeader(sessKey),
        'x-mixrouter-upstream-stream': String(upstreamStream),
      };
      if (nativeResponses && cres.statusCode >= 400) {
        for (const [name, value] of Object.entries(cres.headers)) {
          if (!['connection', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade'].includes(name)) outHeaders[name] = value;
        }
      }
      if (nativeState?.encryptedDowngraded) outHeaders['x-mixrouter-recovery'] = 'encrypted-reasoning-dropped';
      // 流式空闲看门狗:上游发完响应头后长时间不出数据就掐断,不让客户端干等
      let idleTimer = null;
      let nativeDisconnectHandler = null;
      // 响应体是否已完整结束;上面的 done 只表示"本次尝试已归属",响应转发可以还没走完
      let responseDone = false;
      // 转换重试会主动销毁当前上游流,那不是夭折(见下方 conv 分支)
      let convRetrying = false, responsePrefixPending = false;
      const armIdle = () => {
        if (!isSse || !streamIdleTimeoutMs || responseDone || convRetrying || ctx.finalized) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (responseDone) return;
          try { cres.destroy(new Error('stream idle timeout')); } catch {}
        }, streamIdleTimeoutMs);
      };
      const disarmIdle = () => { clearTimeout(idleTimer); idleTimer = null; };
      // 上游响应中途夭折(空闲/总超时、连接重置):补记日志并掐断客户端响应,别让它干等
      const upstreamDead = (why, errClass, opts) => {
        if (responseDone || convRetrying || ctx.finalized) return;
        if (nativeDisconnectHandler && nativeDisconnectHandler(why, errClass)) return;
        responseDone = true;
        entry.err = entry.err || String(why);
        // A buffered HTTP400 header is not a complete error response. If its body
        // disconnects/times out, classify that failure rather than the unseen400.
        entry.err_class = responsePrefixPending ? errClass : entry.err_class || errClass;
        const status = (opts && opts.status) || 502;
        const what = (opts && opts.message) || '响应中断';
        // 客户端真正拿到的状态码必须在写日志**之前**落进 entry。
        // 以前这里 finishEntry() 先跑,sendErr() 后跑:entry.status 还停在上面那句
        // entry.status = cres.statusCode(常常是 200),于是 requests.jsonl 里记着
        // "status":200 而客户端手里是 502。requests.jsonl 是渠道健康/用量审计的唯一
        // 依据,这等于让上游看起来比实际健康,把一整类客户端可见的故障埋掉。
        entry.status = status;
        // 只记 why 的**分类**;why 本身可能是上游正文或连接错误细节,留在 err/日志里就够了。
        note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
          status, code: entry.err_class || errClass || '' });
        finishEntry();
        if (!ctx.res.headersSent) ctx.sendErr(status, 'api_error', `上游 ${provider.name} ${what}: ${why}`, errClass);
        else if (!ctx.res.writableEnded) { try { ctx.res.end(); } catch {} }
      };
      cres.on('data', armIdle);
      cres.on('end', () => { responseDone = true; disarmIdle(); });
      cres.on('close', () => {
        disarmIdle();
        // 转换重试的销毁:close 先于 promise 微任务里的重试标记到达,推到下一拍再判
        setImmediate(() => upstreamDead('连接中断', 'network_error'));
      });
      cres.on('error', e => {
        disarmIdle();
        const why = e.code || e.message;
        setImmediate(() => upstreamDead(why, e.code ? errorClass(0, e.code) : (/timeout/i.test(String(why)) ? 'timeout' : 'network_error')));
      });
      armIdle();

      const retryChatEmpty = detail => {
        if (wire !== 'chat' || ep.kind !== 'responses' || !nativeState || ctx.res.headersSent
            || ctx.res.destroyed || ctx.res.writableEnded || ctx.finalized || ctx.clientClosed
            || ctx.deadlineHit || Date.now() >= deadlineAt) return false;
        return loop.retrySame(i, () => {
          convRetrying = true;
          plan.nativeRecovery = nativeState;
          if (!nativeState.streamBody) nativeState.streamBody = JSON.parse(nativeState.outBody);
          entry.err = detail; entry.err_class = 'upstream_server';
          entry.retry_reason = 'chat_preoutput_retry';
          note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
            status: cres.statusCode, code: 'chat_preoutput_retry' });
          disarmIdle(); ctx.clearAttemptTimers();
          try { cres.destroy(); } catch {}
        });
      };
      return dispatchResponse({
        cres, res: ctx.res, isSse, conv, wire, ep, app, body, entry, model, provider, sess, resolved, outHeaders,
        retryChatEmpty,
        upstreamStream, streamOverride,
        finishEntry, upstreamDead, disarmIdle,
        markResourcePrefixPending: value => { responsePrefixPending = value; },
        startKeepAlive: ctx.startKeepAlive, sendErr: ctx.sendErr,
        rotateConvCacheGen: () => rotateConvCacheGen(sessKey, provider.id),
        get clientClosed() { return ctx.clientClosed; },
        get deadlineHit() { return ctx.deadlineHit; },
        convRetriesLeft: loop.convRetriesLeft,
        setNativeDisconnectHandler: handler => { nativeDisconnectHandler = handler; },
        retryNativeEmpty: (detail, kind = 'transient') => {
          const historyRecovery = kind === 'resource' || kind === 'history';
          const encryptedRecovery = kind === 'encrypted';
          // 放弃恢复是一次**判定**,不能变成沉默:下面每一条不重打的返回路径都在请求日志里
          // 留一个固定分类(封闭词表,不含上游原文),于是客户端看到的那个 400 总能回答
          // "到底试没试过恢复、卡在哪一步"。以前这些返回都在第一个 if 里静默短路,
          // 日志只剩 attempts=1 和一句上游错误,分不清"没认出来"和"认出来但放弃"。
          const skip = code => {
            if (!historyRecovery) return;
            // 同一条请求会重打多次,同一个原因只记一遍:字段是固定词表按首次出现排列,
            // 不是每次尝试的流水账。
            const previous = entry.resource_recovery_skipped;
            if (!previous) entry.resource_recovery_skipped = code;
            else if (!previous.split('+').includes(code)) entry.resource_recovery_skipped = `${previous}+${code}`;
            note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
              status: cres.statusCode >= 400 ? cres.statusCode : 400, code: `resource_recovery_skipped:${code}` });
          };
          if (!nativeState) { skip('no_native_state'); return false; }
          if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.writableEnded) { skip('response_committed'); return false; }
          if (ctx.finalized) { skip('request_finished'); return false; }
          if (ctx.clientClosed) { skip('client_closed'); return false; }
          if (ctx.deadlineHit || Date.now() >= deadlineAt) { skip('deadline_exceeded'); return false; }
          let projection;
          if (encryptedRecovery) {
            if (nativeState.encryptedDowngraded || !isOfficialAgentRouterHttps(provider)) return false;
            const historyBody = nativeState.streamBody || JSON.parse(nativeState.outBody);
            projection = projectEncryptedReasoning(historyBody);
            if (!projection.ok) {
              note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
                status: cres.statusCode, code: `encrypted_recovery_skipped:${projection.code}` });
              return false;
            }
          }
          // 投影拒绝时不改写历史,但**原样**重投在一种情形下仍然成立:错误已明确判为可恢复
          // (Azure 资源绑定 / 官方 AgentRouter 的窄 400),目标是官方 AgentRouter HTTPS,
          // 且历史完整可复核 —— 只是含一个投影动不了的内置项(典型:已完成、带 id 的
          // web_search_call)。这时一个字节都不改:不删 id、不伪造投影。
          // 其余拒绝(未知类型、缺配对、服务端引用、未完成项)照旧是终态错误。
          let unprojected = false, reprojected = false;
          if (historyRecovery && nativeState.projected) {
            // 已经投影过一次仍被判成资源绑定错误:body 早就是投影后的字节,再投影没有意义。
            // 重打同一份投影字节仍可能落到另一个资源上,所以沿用同一份预算继续 —— 这不是
            // "放弃恢复",因此只记 retry_reason(以前这里一个字段都不记,日志里只有
            // attempts=5 + 一句上游原文,分不出"没认出来"和"投影后仍然失败")。
            reprojected = true;
          } else if (historyRecovery) {
            const historyBody = nativeState.streamBody || JSON.parse(nativeState.outBody);
            projection = projectResponsesHistory(historyBody);
            if (!projection.ok) {
              skip(projection.code);
              unprojected = projection.code === 'unsupported_item_id'
                && isOfficialAgentRouterHttps(provider)
                && replayableUnprojectedHistory(historyBody).ok;
              if (!unprojected) return false;
            }
          }
          const recovering = loop.retrySame(i, () => {
            convRetrying = true;
            plan.nativeRecovery = nativeState;
            if (!nativeState.streamBody) nativeState.streamBody = JSON.parse(nativeState.outBody);
            // 只有**成功**的投影才换 body;投影被拒绝时 projection 仍是真值({ok:false}),
            // 原样重投必须保持 nativeState 一字不动。
            if (projection && projection.ok) {
              if (encryptedRecovery) plan.nativeRecovery.encryptedDowngraded = true;
              else plan.nativeRecovery.projected = true;
              plan.nativeRecovery.streamBody = projection.body;
              plan.nativeRecovery.outBody = JSON.stringify(projection.body);
            }
            const code = encryptedRecovery ? 'encrypted_reasoning_downgrade'
              : kind === 'history' ? 'native_history_recovery'
              : kind === 'resource' ? 'resource_binding_recovery' : 'upstream_server';
            entry.err = detail; entry.err_class = code;
            // 原样重投的原因单独留痕:attempts 会多一次,但日志要能说清"这一发为什么重打、
            // 为什么没有投影",而不是只看到一个和成功同字节的重复请求。
            if (encryptedRecovery) entry.retry_reason = 'encrypted_reasoning_downgrade';
            else if (unprojected) entry.retry_reason = 'unprojected_resource_retry';
            else if (reprojected) entry.retry_reason = 'projected_resource_retry';
            // 成功投影后的那次重打同样要留原因:以前只有"投影被拒、原样重投"记 retry_reason,
            // 于是投影重打的日志是 attempts=2 + 空 retry_reason,和一次普通换渠道分不开。
            else if (historyRecovery) entry.retry_reason = kind === 'history' ? 'native_history_recovery' : 'resource_binding_recovery';
            else if (!entry.retry_reason) entry.retry_reason = 'native_preoutput_retry';
            note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
              status: encryptedRecovery ? cres.statusCode : historyRecovery ? (cres.statusCode >= 400 ? cres.statusCode : 400) : 502, code });
            disarmIdle(); ctx.clearAttemptTimers();
            // 先标记放弃再销毁,close/error 不能把本次主动重试结算成断流。
            try { cres.destroy(); } catch {}
          });
          // 预算/候选已经用尽、而且这一次请求**一次恢复都没打成**:原因照样要进请求日志。
          // 已经重打过一下的请求不属于这种情况 —— 它的 retry_reason 已经说明了发生过什么,
          // 末尾那个 400 是上游自己的话,再叠一个词只会把分类搅浑。
          if (!recovering && !entry.retry_reason) skip('retry_budget_exhausted');
          return recovering;
        },
        // 同渠道重试(转换线在流收尾时才判定):换 cache 代际、回到调度层。
        retrySame: (detail, afterRetry) => {
          convRetrying = true;
          loop.useConvRetry();
          if (afterRetry) afterRetry();
          entry.attempts = ctx.netAttempts;
          entry.retry_reason = 'translated_preoutput_retry';
          // detail 是转换线给的失败原因(可能含上游原句),不进 trace;只记分类。
          note({ phase: 'error', attempt: ctx.netAttempts, provider_id: provider.id, model,
            status: entry.status || 0, code: entry.err_class || 'stream_aborted' });
          ctx.clearAttemptTimers(); // 这一发上游已经交给别人的 res,别让它 240s 后再来改这条日志
          return loop.retry(i);
        },
        markResponseDone: () => { responseDone = true; },
      });
    });
    // 见上面 try:transport.request 同步抛时不能把这一次请求吞掉。定时器已经建好,要先拆。
    } catch (e) {
      finishArchive(false, 'request_error');
      ctx.clearAttemptTimers();
      if (ctx.clientClosed) return;
      return nextOrFail(0, (e && (e.code || e.message)) || '上游请求构造失败', 'network_error');
    }
    ctx.bumpNetAttempts();
    // 调度层的同渠道连续尝试计数只认真实打出去的调用:告诉它"这一发是哪个候选"。
    // 必须紧挨 netAttempts++,两边数的是同一件事;本地预检拒绝不会走到这里。
    if (typeof loop.noteAttempt === 'function') loop.noteAttempt(i);
    entry.attempts = ctx.netAttempts;
    ctx.setActiveRequest(creq);
    // "已发上游、正在等响应头"是这条请求最常见的等待阶段;attempt 用真实网络调用计数,
    // 与 entry.attempts / 响应归档用的是同一个数。
    note({ phase: 'attempt', attempt: ctx.netAttempts, provider_id: provider.id, model,
      key_id: entry.key_id });
    creq.once('close', () => {
      if (!receivedResponse) finishArchive(false, ctx.clientClosed ? 'cancelled' : 'network_error');
    });
    creq.on('timeout', () => {
      if (done) return;
      done = true;
      creq.destroy(new Error('timeout'));
      nextOrFail(0, `首字节超时(${firstHeaderMs >= 1000 ? Math.round(firstHeaderMs / 1000) + 's' : firstHeaderMs + 'ms'})`, 'timeout');
    });
    creq.on('error', e => {
      if (done) return;
      done = true;
      nextOrFail(0, e.code || e.message, e.code ? errorClass(0, e.code) : 'network_error');
    });
    creq.end(outBody);
  }

  return { runAttempt };
}

module.exports = { createAttempt };
