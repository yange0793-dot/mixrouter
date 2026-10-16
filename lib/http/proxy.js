'use strict';
// 代理 HTTP 入口编排:端点识别 → 读体 → 解析 → 交给 prepare / context / attempts。
//
// 等价搬自 mixrouter.js 的 proxyHandler 外壳(规划 2.2 的第一行,见
// docs/changes/refactor-plan-2026-10-16.md 与 phase2-proxy-boundaries-2026-10-16.md)。
// 这里**只**负责 HTTP 入口该管的事:
//   · /healthz、HEAD 探活、GET /v1/models 三个只读出口(不进转发);
//   · 端点识别与未识别端点的 404 协议错误;
//   · 读体(上传缓冲、深度守卫、JSON 解析、超限后有界排空)与 413/400 的协议错误体;
//   · 把入口错误(prepare 的返回值)按端点协议回出去;
//   · 建一条日志条目、建请求上下文、启动 attempts。
// 路由语义、候选与 Key 约束在 lib/proxy/prepare.js;尝试调度在 lib/proxy/attempts.js;
// 单次尝试在 lib/proxy/attempt.js;响应分派在 lib/proxy/response.js。
//
// 依赖全部由工厂注入(活配置用 getter,不是快照)。本模块不 require 主入口。

function createProxyHandler(deps) {
  const {
    VERSION, BODY_LIMIT, BODY_DRAIN_EXTRA, BODY_DRAIN_MS,
    TOTAL_DEADLINE_MS, MAX_ATTEMPTS, CONV_RETRIES, SSE_KEEPALIVE_MS,
    RESPONSE_ARCHIVE_ON, onBodyDrainAbort, onBodyDrainTimeout,
    httpBody, protoError, classifyProxyRequest, ENDPOINTS, modelList, sessionKeyOf,
    prepareRequest, createRequestContext, runAttempts,
  } = deps;

  return function proxyHandler(req, res) {
    const pathOnly = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && (pathOnly === '/healthz' || pathOnly === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'mixrouter', version: VERSION }));
    }
    // 客户端探活:HEAD 四个端点都回 200;GET /v1/models 给个只读模型清单
    if (req.method === 'HEAD' && ENDPOINTS.some(e => e.re.test(pathOnly))) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end();
    }
    if (req.method === 'GET' && pathOnly === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(modelList()));
    }
    const ep = classifyProxyRequest(req);
    if (!ep) return protoError(res, 'claude', 404, 'not_found_error',
      `mixrouter 支持 POST /v1/messages、/v1/messages/count_tokens(Claude)与 /v1/responses、/v1/chat/completions(Codex),收到 ${req.method} ${req.url}`);

    // 读体(上传缓冲、深度守卫、JSON 解析、超限后的有界排空)整体在 lib/http/body.js。
    // 这里只提供本入口特有的四样东西:字节上限、排空预算/时限、两种计数回调、以及协议错误体的形状。
    // 413 的**发法**也在模块里统一(收完/超预算/超时才发,发一次),调用方只给"怎么报"。
    httpBody.readProxyBody(req, res, {
      limit: BODY_LIMIT, drainExtra: BODY_DRAIN_EXTRA, drainMs: BODY_DRAIN_MS,
      onTooLarge: () => protoError(res, ep.app, 413, 'invalid_request_error', `请求体超过 ${Math.floor(BODY_LIMIT / 1024 / 1024)}MB 上限`),
      onDrainAbort: onBodyDrainAbort,
      onDrainTimeout: onBodyDrainTimeout,
    }, (raw, size) => {
      // 深度先查、再 parse、再判是不是对象(判据与实现都在 lib/http/body.js 的 parseJsonBody;
      // 错误体形状由 protoError 决定)。
      let body;
      try {
        body = httpBody.parseJsonBody(raw, { proxy: true, invalid: msg => Object.assign(new Error(msg), { statusCode: 400 }) });
      } catch (e) {
        return protoError(res, ep.app, 400, 'invalid_request_error', e.message);
      }

      // 身份、覆盖、内容规则、槽位、候选与 Key 约束:prepare 只回计划或结构化入口错误
      const prepared = prepareRequest(ep, body, req);
      if (prepared.error) {
        const { status, type, message } = prepared.error;
        return protoError(res, ep.app, status, type, message);
      }
      const plan = prepared.plan;
      const { resolved, ident } = plan;
      const modelIn = plan.modelIn;

      const started = Date.now();
      const entry = { ts: new Date().toISOString(), app: ep.app, provider: '', model_in: modelIn, model_out: '',
        session: sessionKeyOf(ident.key), session_kind: ident.kind, rule: (resolved.rule && resolved.rule.id) || 'default',
        slot: resolved.slot || '', key_id: '', key_source: '',
        pool: plan.members.length, strategy: resolved.strategy, sticky: plan.wasSticky, attempts: 0, failover: false,
        in: 0, out: 0, cache_read: 0, ms: 0, status: 0, stream: !!body.stream,
        kind: ep.kind, wire: '', err: '', err_class: '' };

      const ctx = createRequestContext({
        res, entry, started, rawLen: size,
        archiveRequestId: RESPONSE_ARCHIVE_ON ? deps.randomUUID() : '',
        totalDeadlineMs: TOTAL_DEADLINE_MS, maxAttempts: MAX_ATTEMPTS, convRetries: CONV_RETRIES,
        sseKeepAliveMs: SSE_KEEPALIVE_MS, protoError, app: ep.app,
        // 终态的唯一副作用:会话计数/用量累加 + 请求日志落盘。
        // 会话写入走**在途 guard**(lib/routing/sessions.js 的 settleRequest):这条响应回来时
        // 那个会话可能已经被手动重绑、解绑、清空或重存了覆盖,所以结算带的是入口捕获的令牌
        // (plan.flight),由会话存储按"记录世代"判定该不该落账,而不是在这里原地累加。
        onFinish: finished => {
          deps.settleSession(plan.flight, finished);
          deps.appendLog(finished);
        },
      });
      runAttempts(plan, ctx);
    });
  };
}

module.exports = { createProxyHandler };
