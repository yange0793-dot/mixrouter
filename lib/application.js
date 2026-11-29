'use strict';
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runtimeConfig, altPorts } = require('./runtime/config');
const { readConfig, loadConfiguration, createRepository } = require('./config/repository');
const { createClientManager } = require('./clients/manager');
const { createPiClient } = require('./clients/pi');
const { createObservability } = require('./observability/runtime');
const { createProxyRuntime, clientToken, extractUsage, extractUsageFor, errorClass } = require('./proxy/runtime');
const { listCodexModels } = require('./routing/model-list');
const { writeJsonAtomic: saveJson } = require('./atomic-write');
const { codeRevision } = require('./runtime-code');
const { backupTargets } = require('./backup/targets');
const { destroyAgents } = require('./upstream-proxy');
const { createResolver } = require('./routing/resolve');
const { createExplainer } = require('./routing/explain');
const { createSessionStore } = require('./routing/sessions');
const { ENDPOINTS, classifyProxyRequest, wireOf, upstreamPathOf, joinUpstreamPath } = require('./routing/endpoints');
const { safeHeader, validBaseUrl } = require('./routing/headers');
const { applyModel } = require('./model-suffix');
const { extractUsageOpenAI, responsesToChat, chatJsonToResponses, streamChatAsResponses, chatToolChoice } = require('./wire-openai-bridge');
const wireChat = require('./wire-chat');
const rulesLib = require('./routing/rules');
const strategyLib = require('./routing/strategy');
const poolLib = require('./routing/pool');
const compactLib = require('./routing/compact');
const slotsLib = require('./routing/slots');
const identity = require('./session/identity');
const { createCompactWindow } = require('./compact-window');
const { testProvider } = require('./provider-test');
const { createClientOnboarding } = require('./client-onboarding');
const { previewProviderImport, mergeProviderImport } = require('./provider-import');
const { createReadinessApi } = require('./http/readiness-api');
const { createImageSlimApi } = require('./http/image-slim-api');
const { explainError } = require('./observability/error-guidance');
const { maskKey, publicProvider } = require('./providers/public');

function createApplication({ root: ROOT, version: VERSION, env = process.env, home = os.homedir() }) {
  const config = runtimeConfig({ root: ROOT, env, home });
  const { DATA_DIR, PROXY_PORT, UI_PORT, HOST, PUBLIC_DIR, BODY_LIMIT, BODY_DRAIN_EXTRA, BODY_DRAIN_MS,
    TOTAL_DEADLINE_MS, FIRST_HEADER_TIMEOUT_MS, STREAM_FIRST_HEADER_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS,
    NONSTREAM_TOTAL_TIMEOUT_MS, SSE_KEEPALIVE_MS, LOG_RETAIN_DAYS, RETENTION_SWEEP_EVERY_MS, BACKUP_KEEP,
    ROUTER_ID, ROUTER_URL, ROUTER_TOKEN, ROUTER_SECTION, SESSIONS_FILE, SESSION_TTL_MS, SESSION_MAX,
    COOLDOWN_MS, MAX_ATTEMPTS, CONV_RETRIES, MAX_UPSTREAM_CALLS, RETRY_DELAY_MS, CLAUDE_SETTINGS } = config;
  const CODE_REVISION = codeRevision(ROOT);
  const compactWindow = createCompactWindow({ globalFile: CLAUDE_SETTINGS });

  const state = loadConfiguration(config);
  const configRefs = {
    getStore: () => state.store, getCurrent: () => state.current, setCurrent: value => { state.current = value; },
    getRoutes: () => state.routes, setRoutes: value => { state.routes = value; },
    getSlotMap: () => state.slotMap, setSlotMap: value => { state.slotMap = value; },
  };
  const repository = createRepository({ files: config, state, syncCodex: (save, provider) => withCodexSync(save, provider) });
  const { saveStore, saveRoutes, saveSlots, drainStoreWarnings, withStoreRollback, applyClientSwitch, setStoreWarnings } = repository;

  function clientSwitchMessage(app, e) {
    if (/^写入(渠道库|客户端配置)失败/.test(e.message)) return e.message;
    return '写入配置失败: ' + e.message;
  }

  const storeOf = app => state.store[app === 'codex' ? 'codex' : 'claude'];
  const findProvider = id => state.store.claude.find(p => p.id === id) || state.store.codex.find(p => p.id === id) || null;
  const providerApp = id => state.store.claude.some(p => p.id === id) ? 'claude' : (state.store.codex.some(p => p.id === id) ? 'codex' : null);

  function channelSecrets() {
    const out = [];
    for (const list of [state.store.claude, state.store.codex]) {
      for (const p of list || []) {
        if (!p) continue;
        if (typeof p.api_key === 'string' && p.api_key) out.push(p.api_key);
        if (Array.isArray(p.keys)) {
          for (const k of p.keys) if (k && typeof k.key === 'string' && k.key) out.push(k.key);
        }
      }
    }
    if (ROUTER_TOKEN) out.push(ROUTER_TOKEN);
    return out;
  }

  function reportGhostRoutes() {
    const bad = [];
    const scan = (r, label) => {
      for (const g of ghostRefs(r)) bad.push(`${label} 的${g.where}指向已不存在的渠道 ${g.id}`);
    };
    for (const r of state.routes.rules || []) {
      if (!compactLib.compactKind(r)) continue;
      scan(r, `压缩规则 ${r && r.id ? r.id : '?'}`);
    }
    if (bad.length) {
      console.warn(`[mixrouter] 压缩规则里有 ${bad.length} 处僵尸引用(渠道已删除,规则还指着它)——压缩请求会直接 503:\n  - ${bad.join('\n  - ')}\n  请在控制台 http://127.0.0.1:${UI_PORT} 的「压缩设置」页重新选择目标渠道。`);
    }
    return bad;
  }

  const {
    CLAUDE_SLOTS, CLAUDE_SLOT_ENV, CLAUDE_SLOT_KEYS, slotAlias, slotAliases, stripContextSuffix,
    normalizeChannelSlots,
  } = slotsLib;

  const slotTable = slotsLib.createSlotTable({ storeOf, findProvider, providerApp });
  const { validateSlotPut } = slotTable;
  const resolveSlot = (app, modelIn) => slotTable.resolveSlot(state.slotMap, app, modelIn);
  const slotsPublic = () => slotTable.slotsPublic(state.slotMap);
  const claudeSplitPatch = body => slotTable.claudeSplitPatch(state.slotMap, body);
  const {
    switchClaude, switchCodex, switchClaudeRouter, switchCodexRouter, switchRouter, liveState,
    writeCodexConfig, updateCodexConfig, withCodexSync, commitSlotUpdate, codexLegacyAlias, tomlStr, codexTopLevel,
  } = createClientManager({
    config, ...configRefs, slotsPublic, slotTable, setStoreWarnings, findProvider,
  });

  function configureClaudeSplit(body) {
    const patch = claudeSplitPatch(body);
    const previous = state.slotMap;
    state.slotMap = { ...state.slotMap, claude: { ...state.slotMap.claude, ...patch } };
    try { saveSlots(); } catch (e) { state.slotMap = previous; throw e; }
    let clientWarnings;
    if (body.apply) {
      try {
        clientWarnings = applyClientSwitch('claude', () => switchClaudeRouter({ slots: true }), ROUTER_ID);
      } catch (e) {
        state.slotMap = previous;
        try { saveSlots(); } catch { /* 尽力而为;内存与盘上至多多了一次等价写入 */ }
        throw e;
      }
    }
    const warnings = [...((clientWarnings && clientWarnings.warnings) || [])];
    return { ok: true, applied: !!body.apply, slots: slotsPublic().claude, warnings: warnings.length ? warnings : undefined };
  }

  function normalizeRule(r) { return rulesLib.normalizeRule(r); }

  const {
    parseSessionId,
    codexHeaderSessionId, codexBodySessionId, codexUserTexts, codexFirstUserText,
    sessionIdentity, sessionLabel, applyLabel, sessionKeyOf, bodyRouteText,
  } = identity;

  const providerEligible = () => true;
  const sess = createSessionStore({
    sessionsFile: SESSIONS_FILE, ttlMs: SESSION_TTL_MS, max: SESSION_MAX,
    loadJson: readConfig, saveJson,
    providerEligible,
    onSaveError: e => console.error(`[sessions] 会话记录落盘失败(本次改动会在下次落盘时重试): ${(e && e.message) || e}`),
  });

  const { inCooldown, markCooldown, flush: flushSessions } = sess;

  function healthStatus() {
    return { settings: { total_deadline_ms: TOTAL_DEADLINE_MS, first_header_timeout_ms: FIRST_HEADER_TIMEOUT_MS,
      stream_first_header_timeout_ms: STREAM_FIRST_HEADER_TIMEOUT_MS,
      stream_idle_timeout_ms: STREAM_IDLE_TIMEOUT_MS, sse_keepalive_ms: SSE_KEEPALIVE_MS,
      nonstream_total_timeout_ms: NONSTREAM_TOTAL_TIMEOUT_MS, max_attempts: MAX_ATTEMPTS, conversion_retries: CONV_RETRIES,
      max_upstream_calls: MAX_UPSTREAM_CALLS,
      cooldown_ms: COOLDOWN_MS, retry_delay_ms: RETRY_DELAY_MS },
    logs: requestLog.storageStatus(),
    codex_telemetry: codexTelemetry.status(),
    providers: ['claude', 'codex'].flatMap(app => storeOf(app).map(p => ({ provider: p.id, app,
      enabled: p.enabled !== false, cooldown_until: 0,
      eligible: p.enabled !== false && providerEligible(p.id) }))) };
  }

  const poolMembers = (rule, app = 'claude') => poolLib.poolMembers(storeOf(app), rule, app);
  const ghostRefs = rule => poolLib.ghostRefs(findProvider, rule);
  const strategyOf = strategyLib.strategyOf;
  const pickMember = (rule, members) => strategyLib.pickMember(rule, members,
    { eligible: providerEligible, activeCount: id => sess.activeCount(id), pools: sess.pools });

  sess.load();

  const sessionList = () => sess.list({ findProvider, short: sessionKeyOf });

  const observations = createObservability({ config, getStore: configRefs.getStore, channelSecrets });
  const { requestLog, codexTelemetry, usageSummary, sweepLogsNow, startLogRetention } = observations;

  const routingDeps = { getRoutes: configRefs.getRoutes, storeOf, resolveSlot, findProvider, providerApp, codexLegacyAlias };
  const resolveRoute = createResolver(routingDeps);
  const explainRoute = createExplainer({
    ...routingDeps,
    slotExists: (app, modelIn) => {
      const raw = stripContextSuffix(modelIn);
      return Object.keys(state.slotMap[app] || {})
        .some(name => slotAliases(app, name).includes(raw));
    },
    listPools: () => sess.pools, healthEligible: () => true,
    sessionSnapshot: () => ({ bindings: sess.sessions, now: Date.now(), ttlMs: SESSION_TTL_MS, max: SESSION_MAX }),
    uiPort: UI_PORT,
  });

  const modelList = () => listCodexModels(state.store.codex, state.slotMap.codex, resolveSlot);
  const imageSlim = createImageSlimApi({ file: path.join(DATA_DIR, 'image-slim.json') });
  const proxy = createProxyRuntime({ config, version: VERSION, storeOf, getSlotMap: configRefs.getSlotMap,
    channelSecrets, requestLog, sess, resolveRoute, modelList, imageSlim });
  const { proxyHandler, compatibility, attemptTraces, keyFallback, buildUpstreamHeaders, buildOpenAiHeaders } = proxy;

  const createConsoleHandler = require('./http/console').createConsoleHandler;
  const pi = createPiClient({ env, home, routerURL: ROUTER_URL, routerToken: ROUTER_TOKEN,
    getProviders: () => state.store.claude, getSlots: () => slotsPublic().claude });
  const onboarding = createClientOnboarding({
    env, home, root: ROOT, routerURL: ROUTER_URL, routerToken: ROUTER_TOKEN,
    getStore: configRefs.getStore, getSlots: slotsPublic,
    applyRouter: (app, options) => applyClientSwitch(app, () => switchRouter(app, options), ROUTER_ID),
  });
  const readinessApi = createReadinessApi({
    onboarding, compatibility, attemptTraces, keyFallback, explainError,
    previewProviderImport, mergeProviderImport, getStore: configRefs.getStore,
    applyImport: merged => withStoreRollback(() => { state.store.claude = merged.claude; state.store.codex = merged.codex; }),
    publicProvider,
    version: VERSION, healthStatus, liveState, requestLog,
  });
  const insightsApi = require('./http/insights-api').createInsightsApi({
    file: path.join(DATA_DIR, 'model-specs.json'), getStore: configRefs.getStore, requestLog,
  });
  const profilesApi = require('./http/profiles-api').createProfilesApi({
    file: path.join(DATA_DIR, 'profiles.json'), getSlots: configRefs.getSlotMap, storeOf, validateSlotPut,
    applySlots: next => commitSlotUpdate(next, false),
  });
  const apiHandler = createConsoleHandler({
    VERSION, PROXY_PORT, UI_PORT, CODE_REVISION, ROUTER_ID, ROUTER_URL, ROUTER_TOKEN,
    BACKUP_KEEP, SESSION_TTL_MS, BODY_LIMIT, HOST, PUBLIC_DIR, ENDPOINTS, ROOT, DATA_DIR,
    backupFiles: backupTargets({ root: ROOT, home, env }),
    maskKey,                       // 主入口的公开导出,工厂只用不改
    ...configRefs,
    getSess: () => sess,
    liveState, explainRoute, updateCodexConfig, configureClaudeSplit, healthStatus,
    applyClientSwitch, clientSwitchMessage, withStoreRollback, drainStoreWarnings, testProvider,
    sessionList, storeOf, findProvider, providerApp, ghostRefs,
    mutateSessions: sess.mutateAndFlush, saveRoutes, saveSlots, saveStore, syncCodexStore: () => withCodexSync(saveStore), requestLog, compactWindow,
    slotsPublic, validateSlotPut, commitSlotUpdate,
    usageSummary, readinessApi, insightsApi, profilesApi, imageSlimApi: imageSlim.handler,
    telemetryApi: codexTelemetry.api, piApi: pi.handler, activeRequests: proxy.activeRequests,
    switchClaude, switchCodex, switchRouter,
  });

  async function listen(port, handler, label) {
    await requestLog.restoreRecent();
    return new Promise((ok, bad) => {
      const srv = http.createServer(handler);
      srv.on('error', bad);
      srv.listen(port, HOST, () => ok(srv));
    });
  }
  let lifecycle = null;
  async function startApplication() {
    await requestLog.restoreRecent();
    if (lifecycle) return lifecycle.start();
    const { createLifecycle } = require('./server/lifecycle');
    lifecycle = createLifecycle({
      host: HOST, proxyPort: PROXY_PORT, uiPort: UI_PORT,
      altPorts: altPorts(PROXY_PORT, UI_PORT, env),
      proxyHandler, apiHandler,
      drainTimeoutMs: 2000,
      onFlush: () => {
        const goals = [['store', saveStore], ['routes', saveRoutes], ['slots', saveSlots], ['sessions', flushSessions]];
        const result = {};
        for (const [goal, fn] of goals) {
          try { fn(); result[goal] = { ok: true }; }         // 单个目标抛错不带走在它后面的目标
          catch (e) { result[goal] = { ok: false, error: (e && e.message) || String(e) }; }
        }
        return result;
      },
      onWarning: (code, message) => console.error(`[lifecycle] ${code} ${message}`),
    });
    return lifecycle.start().then(rep => {
      console.log(`[mixrouter v${VERSION}] 代理 :${rep.proxy.port}(Claude /v1/messages · Codex /v1/responses)  控制台 http://${HOST}:${rep.ui.port}  渠道 claude ${state.store.claude.length} / codex ${state.store.codex.length}`);
      reportGhostRoutes();
      for (const entry of rep.alt) console.log(`  兼容监听 :${entry.port}(旧客户端指向的端口,同一份状态)`);
      startLogRetention();
    }).catch(e => {
      console.error(`启动失败: ${e.message}(端口 ${PROXY_PORT}/${UI_PORT} 是否被占用?)`);
      throw e;
    });
  }

  async function stopApplication() {
    observations.stopLogRetention();
    if (!lifecycle) return;
    const result = await lifecycle.stop();
    await observations.flush();
    destroyAgents();
    return result;
  }

  return { startApplication, stopApplication,
    VERSION, proxyHandler, apiHandler, listen,
    explainRoute,
    sweepLogsNow, startLogRetention, LOG_RETAIN_DAYS, RETENTION_SWEEP_EVERY_MS,
    resolveRoute, applyModel, safeHeader, extractUsage, maskKey, tomlStr, validBaseUrl,
    switchClaude, switchCodex, switchClaudeRouter, switchCodexRouter, switchRouter,
    joinUpstreamPath,
    liveState, testProvider, codexTopLevel, writeCodexConfig, updateCodexConfig,
    sessionIdentity, sessionLabel, parseSessionId, normalizeRule, poolMembers, bodyRouteText,
    ghostRefs, reportGhostRoutes,
    sessionList, buildUpstreamHeaders, clientToken, strategyOf, applyLabel,
    ENDPOINTS, classifyProxyRequest, wireOf, upstreamPathOf, modelList, buildOpenAiHeaders,
    codexHeaderSessionId, codexBodySessionId, codexFirstUserText, codexUserTexts, extractUsageOpenAI, extractUsageFor,
    responsesToChat, chatJsonToResponses, streamChatAsResponses, chatToolChoice,
    wireChat,
    slotAlias, resolveSlot, slotsPublic, validateSlotPut, CLAUDE_SLOTS, CLAUDE_SLOT_ENV,
    normalizeChannelSlots, CLAUDE_SLOT_KEYS, claudeSplitPatch, configureClaudeSplit, altPorts,
    pickMember, markCooldown, inCooldown,
    healthStatus, errorClass, providerEligible,
    ROUTER_ID, ROUTER_URL, ROUTER_TOKEN, ROUTER_SECTION,
    _state: {
      get store() { return state.store; }, set store(v) { state.store = v; },
      get routes() { return state.routes; }, set routes(v) { state.routes = v; },
      get current() { return state.current; }, set current(v) { state.current = v; },
      get sessions() { return sess.sessions; }, set sessions(v) { sess.sessions = v; },
      get cooldowns() { return sess.cooldowns; }, set cooldowns(v) { sess.cooldowns = v; },
      get slotMap() { return state.slotMap; }, set slotMap(v) { state.slotMap = v; },
      get pools() { return sess.pools; },
      get bodyLimit() { return BODY_LIMIT; },
      get bodyDrainExtra() { return BODY_DRAIN_EXTRA; },
      get bodyDrainMs() { return BODY_DRAIN_MS; },
      get bodyDrainAborts() { return proxy.bodyDrainAborts; },
      get bodyDrainTimeouts() { return proxy.bodyDrainTimeouts; },
      resetPools() { sess.resetPools(); },
      bindSession(key, providerId, extra = {}) {
        sess.sessions.set(key, { providerId, model: '', ruleId: '', label: '', kind: 'header',
          created: Date.now(), lastUsed: Date.now(), reqs: 0, inTok: 0, outTok: 0, ...extra });
        return sess.sessions.get(key);
      },
    },
  };

}

module.exports = { createApplication };
