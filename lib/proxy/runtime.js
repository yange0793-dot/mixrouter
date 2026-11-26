'use strict';
// One proxy per application. The live handler and compatibility probe share protocol
// implementations, not request/session accounting.
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { createProxyHandler } = require('../http/proxy');
const { createPreparer } = require('./prepare');
const { createRequestContext } = require('./context');
const { createAttemptRunner } = require('./attempts');
const { createAttempt } = require('./attempt');
const { createResponder } = require('./response');
const { createAnthropicTranslator } = require('../wire-anthropic-translator');
const wireResponses = require('../wire-responses');
const wireChat = require('../wire-chat');
const wireGemini = require('../wire-gemini');
const wireOpenai = require('../wire-openai-bridge');
const collect = require('../upstream-collect');
const { transportAgent } = require('../upstream-proxy');
const toolFilter = require('../tool-filter');
const { applyModel } = require('../model-suffix');
const { wireOf, upstreamPathOf, geminiUpstreamPath, joinUpstreamPath, classifyProxyRequest, ENDPOINTS } = require('../routing/endpoints');
const { safeHeader, authHeaderValue, hasCtlChar } = require('../routing/headers');
const compactLib = require('../routing/compact');
const { sessionIdentity, sessionLabel, sessionKeyOf, bodyRouteText, compactTexts, codexHeaderSessionId } = require('../session/identity');
const { upstreamErrorText } = require('../upstream-error-text');
const { clip, errBodyText, errLine, errLineOrPlaceholder } = require('../observability/err-text');
const { createResponseArchive } = require('../observability/response-archive');
const { createAttemptTraceStore } = require('../observability/attempt-trace');
const { scrubDeep } = require('../observability/request-log');
const { createCompatibilityTester } = require('../compatibility-probe');
const { createKeyFallback } = require('../routing/key-fallback');
const { nativeClient } = require('../codex-config');
const httpBody = require('../http/body');
const { protoError } = require('../http/proto-error');

const retryableStatus = status => status === 429 || status === 402 || status >= 500;
function errorClass(status, code = '') {
  if (code) return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'].includes(code) ? code.toLowerCase() : 'network_error';
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limit';
  if (status === 402) return 'budget_exhausted';
  if (status >= 500) return 'upstream_server';
  return status >= 400 ? 'upstream_request' : '';
}

function extractUsage(text) {
  const usage = {
    in: lastNum(text, /"input_tokens"\s*:\s*(\d+)/),
    out: lastNum(text, /"output_tokens"\s*:\s*(\d+)/),
    cache_read: lastNum(text, /"cache_read_input_tokens"\s*:\s*(\d+)/),
  };
  const written = lastNum(text, /"cache_creation_input_tokens"\s*:\s*(\d+)/);
  if (written) usage.cache_write = written;
  return usage;
}

const { extractUsageOpenAI, lastNum } = wireOpenai;

// Gemini 原生响应:整包与 SSE 的末帧都带 usageMetadata(每帧是累计值,取最后一次出现)。
function extractUsageGemini(text) {
  return {
    in: lastNum(text, /"promptTokenCount"\s*:\s*(\d+)/),
    out: lastNum(text, /"candidatesTokenCount"\s*:\s*(\d+)/)
      + lastNum(text, /"thoughtsTokenCount"\s*:\s*(\d+)/),
    cache_read: lastNum(text, /"cachedContentTokenCount"\s*:\s*(\d+)/),
  };
}

const extractUsageFor = (wire, text) => wire === 'gemini' ? extractUsageGemini(text)
  : wire === 'anthropic' ? extractUsage(text) : extractUsageOpenAI(wire, text);

function sseResult(wire, text) {
  let terminal = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (wire === 'chat' && data === '[DONE]') { terminal = true; continue; }
    let event;
    try { event = JSON.parse(data); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (event.error || event.type === 'error' || event.type === 'response.failed')
      return { ok: false, error: upstreamErrorText(JSON.stringify(event)) || '上游返回流式错误' };
    if (wire === 'anthropic' && event.type === 'message_stop') terminal = true;
    if (wire === 'responses' && ['response.completed', 'response.incomplete'].includes(event.type)) terminal = true;
    if (wire === 'chat' && Array.isArray(event.choices) && event.choices.some(choice => choice?.finish_reason)) terminal = true;
    // Gemini:候选给出 finishReason 即终态;被安全策略拦下时只有 promptFeedback.blockReason。
    if (wire === 'gemini') {
      const error = wireGemini.geminiErrorOf(event, { partial: true });
      if (error) return { ok: false, error: error.message };
      if (event.candidates?.some(candidate => candidate?.finishReason)) terminal = true;
    }
  }
  return { ok: terminal, error: terminal ? '' : '上游流没有给出合法终态就结束了' };
}


function clientToken(req) {
  const a = String(req.headers['authorization'] || '');
  if (a) return a.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-api-key'] || '').trim();
}


function createProxyRuntime({ config, version: VERSION, storeOf, getSlotMap, channelSecrets,
  requestLog, sess, resolveRoute, modelList, imageSlim }) {
  const { SESSION_MAX, DEFAULT_UA, DEFAULT_UA_CODEX, UI_PORT, ROUTER_TOKEN,
    BODY_LIMIT, BODY_DRAIN_EXTRA, BODY_DRAIN_MS, TOTAL_DEADLINE_MS, MAX_ATTEMPTS, CONV_RETRIES,
    MAX_UPSTREAM_CALLS, SSE_KEEPALIVE_MS, RETRY_DELAY_MS, STREAM_IDLE_TIMEOUT_MS,
    NONSTREAM_TOTAL_TIMEOUT_MS, RESPONSE_ARCHIVE_ON, RESPONSE_ARCHIVE_DIR, firstHeaderTimeoutFor } = config;
  let bodyDrainAborts = 0, bodyDrainTimeouts = 0;
  const convCacheGens = new Map();
  const convCacheBase = (sessionKey, providerId) => (`${providerId}-${sessionKey || 'anon'}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'mixrouter');
  const convCacheKey = (sessionKey, providerId, gen) => (gen ? `${convCacheBase(sessionKey, providerId)}-g${gen}` : convCacheBase(sessionKey, providerId));
  function rotateConvCacheGen(sessionKey, providerId) {
    const k = providerId + '\u0000' + (sessionKey || 'anon');
    if (convCacheGens.size > SESSION_MAX) convCacheGens.clear();
    const gen = ((convCacheGens.get(k) || 0) + 1) % 50;
    convCacheGens.set(k, gen);
    return gen;
  }
  const convCacheGen = (sessionKey, providerId) => convCacheGens.get(providerId + '\u0000' + (sessionKey || 'anon')) || 0;

  function buildUpstreamHeaders(provider, req) {
    const key = authHeaderValue(provider.api_key);
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'Authorization': 'Bearer ' + key,
      'User-Agent': safeHeader(provider.ua) || safeHeader(req.headers['user-agent']) || DEFAULT_UA,
      'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
    };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
    return headers;
  }

  // Gemini 原生端点(agy 等 google-genai SDK):凭据走 x-goog-api-key,客户端带来的 key 不转发。
  function buildGeminiHeaders(provider, req) {
    return {
      'Content-Type': 'application/json',
      'x-goog-api-key': authHeaderValue(provider.api_key),
      'User-Agent': safeHeader(provider.ua) || safeHeader(req.headers['user-agent']) || DEFAULT_UA,
    };
  }

  function buildOpenAiHeaders(provider, req, stream) {
    const headers = {
      'Content-Type': 'application/json',
      'Accept': stream ? 'text/event-stream' : 'application/json',
      'Authorization': 'Bearer ' + authHeaderValue(provider.api_key),
      'User-Agent': safeHeader(provider.ua) || safeHeader(req.headers['user-agent']) || DEFAULT_UA_CODEX,
    };
    if (req.headers.originator) headers['originator'] = safeHeader(req.headers.originator);
    const sid = codexHeaderSessionId(req);
    if (sid) headers['session-id'] = safeHeader(sid);
    return headers;
  }

  const { dispatchResponse } = createResponder({
    collect, createAnthropicTranslator, extractUsageFor, extractUsageOpenAI, sseResult,
    upstreamErrorText, errBodyText, errLine, errLineOrPlaceholder, clip,
    wireChat, wireResponses, wireOpenai, wireGemini,
  });

  const attemptTraces = createAttemptTraceStore();
  const keyFallback = createKeyFallback();
  let activeRequestCount = 0;
  const activeRequests = {
    start() { activeRequestCount++; },
    finish() { activeRequestCount = Math.max(0, activeRequestCount - 1); },
  };
  const attemptDeps = {
    http, https,
    storeOf,
    slotMapOf: getSlotMap, compactLib,
    refreshProvider: (provider, app) => storeOf(app).find(candidate => candidate.id === provider.id),
    wireOf, upstreamPathOf, joinUpstreamPath, geminiUpstreamPath,
    buildUpstreamHeaders, buildOpenAiHeaders, buildGeminiHeaders, applyModel, toolFilter,
    safeHeader, hasCtlChar, transportAgent, createResponseArchive, channelSecrets, clientToken,
    errorClass, retryableStatus,
    settleRequest: (flight, patch) => sess.settleRequest(flight, patch),
    sha256: text => crypto.createHash('sha256').update(text).digest('hex'),
    wireResponses, wireChat, wireOpenai, wireGemini,
    convCacheKey, convCacheGen, rotateConvCacheGen,
    firstHeaderTimeoutFor, streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    nonstreamTotalTimeoutMs: NONSTREAM_TOTAL_TIMEOUT_MS,
    responseArchiveOn: RESPONSE_ARCHIVE_ON, responseArchiveDir: RESPONSE_ARCHIVE_DIR,
    uiPort: UI_PORT, DEFAULT_UA_CODEX, dispatchResponse, keyFallback,
  };
  const { runAttempt } = createAttempt(attemptDeps);
  const compatibility = createCompatibilityTester({ attemptDeps });

  const { runAttempts } = createAttemptRunner({ runAttempt, convRetries: CONV_RETRIES, retryDelayMs: RETRY_DELAY_MS });

  const prepareRequest = createPreparer({
    UI_PORT, MAX_ATTEMPTS,
    storeOf, sessionKeyOf, sessionIdentity, sessionLabel,
    bodyRouteText, compactTexts, resolveRoute, compactLib, wireOf,
    resolveSessionTarget: sess.resolveTarget,
    sessionEntry: sess.entry, sessionBindingFor: sess.bindingFor, clientToken,
    captureRequest: sess.captureRequest,
  }).prepareRequest;

  const proxyHandler = createProxyHandler({
    VERSION, BODY_LIMIT, BODY_DRAIN_EXTRA, BODY_DRAIN_MS,
    TOTAL_DEADLINE_MS, MAX_ATTEMPTS, CONV_RETRIES, MAX_UPSTREAM_CALLS, SSE_KEEPALIVE_MS,
    RESPONSE_ARCHIVE_ON, attemptTraces, activeRequests,
    onBodyDrainAbort: () => { bodyDrainAborts++; },
    onBodyDrainTimeout: () => { bodyDrainTimeouts++; },
    randomUUID: () => crypto.randomUUID(),
    httpBody, protoError, classifyProxyRequest, ENDPOINTS, modelList, sessionKeyOf,
    prepareRequest, createRequestContext, runAttempts, sessionIdentity, slimImages: imageSlim.slim,
    routeErrorIdentity: (req, ident) => `[Codex identity: native=${nativeClient(req.headers['user-agent'])}, local_auth=${clientToken(req) === ROUTER_TOKEN}, reliable_session=${String(ident.key).startsWith('cx:')}]`,
    appendRejectedLog: (entry, req) => requestLog.append(scrubDeep(entry, [clientToken(req)].filter(Boolean))),
    settleSession: (flight, finished) => {
      const r = sess.settleRequest(flight, { usage: { in: finished.in || 0, out: finished.out || 0 } });
      if (r.ok && r.applied.usage) sess.saveSoon();
    },
    appendLog: finished => requestLog.append(finished),
  });


  return { proxyHandler, compatibility, attemptTraces, keyFallback, buildUpstreamHeaders, buildOpenAiHeaders, buildGeminiHeaders,
    activeRequests: () => activeRequestCount,
    get bodyDrainAborts() { return bodyDrainAborts; },
    get bodyDrainTimeouts() { return bodyDrainTimeouts; } };
}

module.exports = { createProxyRuntime, extractUsage, extractUsageFor, errorClass, clientToken };
