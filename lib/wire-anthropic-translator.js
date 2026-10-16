'use strict';
// Chat / Responses → Anthropic 共用收尾。协议转换由各自模块提供,
// HTTP 状态、日志顺序、非流攒包与 SSE 回送只维护这一份。
const wireResponses = require('./wire-responses');
const { upstreamErrorText } = require('./upstream-error-text');

function createAnthropicTranslator({ convertError, convertMessage }) {
  function replyUpstreamError({ entry, res, headers, text, finishEntry, status }) {
    const message = String(upstreamErrorText(text)).slice(0, 400);
    // 必须先写原因再落日志;转换线保留原有空白,不套直通线的 trim / 空体占位。
    entry.err = `HTTP ${status}: ${message}`;
    finishEntry();
    if (res.headersSent) { try { res.end(); } catch {} return; }
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
  }

  function endBufferedStream({ entry, res, headers, clientClosed, sink, result, finishEntry }) {
    if (result && result.aborted && !clientClosed) {
      entry.err = entry.err || result.detail || '上游流中断';
      entry.err_class = entry.err_class || 'stream_aborted';
    }
    const usage = (result && result.usage) || {};
    let message = null, parseError = null;
    if (sink && result && !result.aborted) {
      try { message = wireResponses.collectAnthropicMessage(sink.text()); }
      catch (e) { parseError = e; }
    }
    // 非流客户端只能收到完整 message;缺终态、错误事件、坏工具参数一律 502。
    // 客户端可见状态先落 entry,不能 finishEntry 后才把日志里的 200 改成 502。
    const willFail = !!(sink && !res.headersSent && !clientClosed && !message);
    if (willFail || (sink && (parseError || (result && result.aborted)))) {
      entry.status = 502;
      entry.err = entry.err || (parseError && parseError.message) || (result && result.detail) || '上游流中断';
      entry.err_class = entry.err_class || 'stream_aborted';
    }
    finishEntry({ in: usage.input_tokens || 0, out: usage.output_tokens || 0,
      cache_read: usage.cache_read_input_tokens || 0 });
    if (sink && !res.headersSent && !clientClosed) {
      if (!willFail) {
        res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
        try { return res.end(JSON.stringify(message)); } catch { return; }
      }
      try {
        res.writeHead(502, { ...headers, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: entry.err || '上游流中断' } }));
      } catch {}
    }
  }

  function endWholeJson({ entry, res, headers, model, bodyStream, text, tools, finishEntry, startKeepAlive }) {
    let message = null, error = null;
    try {
      const payload = JSON.parse(text);
      error = convertError(payload);
      if (!error) message = convertMessage(payload, model, { tools });
    } catch { /* 非 JSON 保持原文,由客户端判断 */ }
    if (error) {
      entry.status = 502;
      entry.err = error.message; entry.err_class = entry.err_class || 'upstream_server';
      finishEntry();
      if (res.headersSent) { try { res.end(); } catch {} return; }
      res.writeHead(502, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error }));
    }
    const usage = (message && message.usage) || {};
    finishEntry({ in: usage.input_tokens || 0, out: usage.output_tokens || 0,
      cache_read: usage.cache_read_input_tokens || 0 });
    if (res.headersSent) return;
    try {
      // 上游忽略 stream 给整包时,仍按客户端要求摊成 Anthropic SSE。
      if (message && bodyStream) wireResponses.emitAnthropicSse(res, message, headers, startKeepAlive);
      else { res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }); res.end(message ? JSON.stringify(message) : text); }
    } catch {}
  }

  return { replyUpstreamError, endBufferedStream, endWholeJson };
}

module.exports = { createAnthropicTranslator };
