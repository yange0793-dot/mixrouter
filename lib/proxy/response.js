'use strict';
// 响应分派:选**已有**的转换器,把上游响应变成客户端响应,并把这一发的终态交给调用方。
//
// 等价搬自 mixrouter.js 的 proxyHandler 响应段(第二期重构的 dispatchResponse 一行;
// 内部规划记录不随仓库发布)。
//
// 这里**只**做三件事:
//   1. 按 (客户端协议, 上游协议) 选转换器 —— 不新建协议层,复用 wire-chat / wire-responses /
//      wire-openai-bridge 与 lib/wire-anthropic-translator.js 的收尾;
//   2. 判完整性:合法协议终态(SSE 终态帧、完整 JSON)才算成功,200 头不算;
//   3. 把 usage / 完整性 / 错误 / 是否已提交 通过窄接口交回去。
// 它**不**决定换渠道、不读写全局配置、不申请或持有健康许可 —— 同渠道重试只以
// `a.retrySame(detail, afterRetry)` 的形式向上提,是否真的重试由调度层决定。
//
// 已提交给客户端的字节会关闭透明重试窗口:每条分支都在**写头之前**把可重试窗口用掉,
// 之后只做收尾(见 test/timeout-budget.test.js 的 commitThenSlow 用例)。

const { PassThrough } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { PREFIX_BYTES, frameEnd, parseFrame, lifecycleOnly, classifyFailure, inspectFailureBytes, lifecycleBytes } = require('../responses-recovery');
const { classifyChatFailure, emptyChatChunk } = require('../chat-prefix-recovery');
const {
  rememberUpstreamModel, rememberUpstreamModelFromJson, rememberUpstreamModelFromSse,
  rememberUpstreamModelFromText,
} = require('../observability/upstream-model');

// `data: [DONE]` is the Chat wire's mandatory terminator; gateways that answer a
// Responses request with chat-shaped SSE emit it too, including after an error
// frame. parseFrame rejects it (it is not JSON) and the prefix gate reads any
// unparseable frame as "may carry output", so `error + [DONE]` closed the
// transparent retry window at attempts=1.
//
// Only a *bare* marker is exempted: comment lines may surround it, but a frame that
// carries any other field (`event:`, `id:`, an unknown name), a second data line, or
// bytes that are not valid UTF-8 stays a barrier. Those shapes were rejected before
// and nobody has proven what a gateway means by them, so they keep counting as
// "may carry output" and are forwarded once, never replayed.
function bareDoneFrame(buffer) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return false; }
  let data = null;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(':')) continue;
    const at = line.indexOf(':');
    const field = at === -1 ? line : line.slice(0, at);
    // Strip exactly one leading space per the SSE spec; keep the rest verbatim.
    const value = at === -1 ? '' : line.slice(at + 1).replace(/^ /, '');
    if (field !== 'data' || data !== null) return false;
    data = value;
  }
  return data !== null && data.trim() === '[DONE]';
}
function parseGateFrame(buffer) {
  const parsed = parseFrame(buffer);
  if (parsed.ok) return parsed;
  return bareDoneFrame(buffer) ? { ok: true, event: null } : parsed;
}

// Native Chat JSON→SSE: keep every choice, tool call and upstream-provided
// reasoning field. Usage is its own trailing chunk, before the real [DONE] marker.
function emitChatSse(res, json, headers) {
  res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const { choices, usage, ...metadata } = json;
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
  for (const [position, choice] of choices.entries()) {
    const { message, finish_reason, ...rest } = choice;
    const delta = { ...message };
    if (Array.isArray(delta.tool_calls)) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
    send({ ...metadata, object: 'chat.completion.chunk', choices: [{ ...rest, index: choice.index ?? position, delta, finish_reason: null }] });
    send({ ...metadata, object: 'chat.completion.chunk', choices: [{ ...rest, index: choice.index ?? position, delta: {}, finish_reason }] });
  }
  if (usage) send({ ...metadata, object: 'chat.completion.chunk', choices: [], usage });
  res.end('data: [DONE]\n\n');
}

// Preserve all native Responses parts, not only the first message text supported
// by the Chat bridge's emitter. Every delta is backed by a real upstream JSON field.
function emitNativeResponsesSse(res, response, headers) {
  res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let sequence = 0;
  const send = event => res.write(`data: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`);
  const initial = { ...response, status: 'in_progress', output: [], usage: null };
  send({ type: 'response.created', response: initial });
  send({ type: 'response.in_progress', response: initial });
  for (const [output_index, item] of response.output.entries()) {
    const position = { item_id: item.id, output_index };
    send({ type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress',
      ...(item.type === 'message' ? { content: [] } : {}),
      ...(item.type === 'reasoning' ? { summary: [], ...(item.content ? { content: [] } : {}) } : {}),
      ...(item.type === 'function_call' ? { arguments: '' } : {}),
      ...(item.type === 'custom_tool_call' ? { input: '' } : {}) } });
    if (item.type === 'message') for (const [content_index, part] of (item.content || []).entries()) {
      const at = { ...position, content_index };
      const refusal = part.type === 'refusal';
      const field = refusal ? 'refusal' : 'text';
      const value = part[field];
      send({ type: 'response.content_part.added', ...at, part: { ...part, ...(typeof value === 'string' ? { [field]: '' } : {}) } });
      if ((part.type === 'output_text' || refusal) && typeof value === 'string') {
        const name = refusal ? 'refusal' : 'output_text';
        if (value) send({ type: `response.${name}.delta`, ...at, delta: value });
        send({ type: `response.${name}.done`, ...at, [field]: value });
      }
      send({ type: 'response.content_part.done', ...at, part });
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const custom = item.type === 'custom_tool_call';
      const name = custom ? 'custom_tool_call_input' : 'function_call_arguments';
      const field = custom ? 'input' : 'arguments';
      const value = item[field];
      if (typeof value === 'string' && value) send({ type: `response.${name}.delta`, ...position, delta: value });
      send({ type: `response.${name}.done`, ...position, [field]: value });
    }
    if (item.type === 'reasoning') {
      for (const [summary_index, part] of (item.summary || []).entries()) {
        const at = { ...position, summary_index };
        send({ type: 'response.reasoning_summary_part.added', ...at, part: { ...part, text: '' } });
        if (part.text) send({ type: 'response.reasoning_summary_text.delta', ...at, delta: part.text });
        send({ type: 'response.reasoning_summary_text.done', ...at, text: part.text || '' });
        send({ type: 'response.reasoning_summary_part.done', ...at, part });
      }
      for (const [content_index, part] of (item.content || []).entries()) {
        if (typeof part.text !== 'string') continue;
        const at = { ...position, content_index };
        if (part.text) send({ type: 'response.reasoning_text.delta', ...at, delta: part.text });
        send({ type: 'response.reasoning_text.done', ...at, text: part.text });
      }
    }
    send({ type: 'response.output_item.done', output_index, item });
  }
  send({ type: `response.${response.status}`, response });
  res.end();
}

// Native Chat SSE→JSON for an explicit upstream-stream override. Unlike the
// Anthropic bridge this collector keeps Chat's choices and usage in their own shape.
function collectChatJson(text) {
  const result = { object: 'chat.completion', choices: [] };
  const choices = new Map();
  let terminal = false;
  for (const frame of text.split(/\r\n\r\n|\n\n|\r\r/)) {
    const raw = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trim();
    if (!raw) continue;
    if (raw === '[DONE]') { terminal = true; break; }
    const chunk = JSON.parse(raw);
    if (chunk.error) throw new Error(chunk.error.message || 'Chat 上游返回流式错误');
    const { choices: deltas, object, ...metadata } = chunk;
    Object.assign(result, metadata);
    for (const incoming of deltas || []) {
      const index = incoming.index ?? 0;
      let choice = choices.get(index);
      if (!choice) {
        choice = { index, message: { role: 'assistant', content: '' }, finish_reason: null };
        choices.set(index, choice);
      }
      const { delta = {}, index: ignored, ...rest } = incoming;
      Object.assign(choice, rest);
      for (const [field, value] of Object.entries(delta)) {
        if (field === 'tool_calls') {
          choice.message.tool_calls ||= [];
          for (const call of value || []) {
            const at = call.index ?? 0;
            const target = choice.message.tool_calls[at] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (call.id) target.id = call.id;
            if (call.type) target.type = call.type;
            for (const [key, part] of Object.entries(call.function || {})) target.function[key] = (target.function[key] || '') + part;
          }
        } else if (field === 'function_call') {
          choice.message.function_call ||= { name: '', arguments: '' };
          for (const [key, part] of Object.entries(value || {})) choice.message.function_call[key] += part;
        } else if (typeof value === 'string' && field !== 'role') choice.message[field] = (choice.message[field] || '') + value;
        else if (value !== null) choice.message[field] = value;
      }
    }
  }
  result.choices = [...choices.values()].sort((a, b) => a.index - b.index);
  if (!result.choices.length || (!terminal && result.choices.some(choice => !choice.finish_reason)))
    throw new Error('Chat 上游流缺少完整终态');
  for (const choice of result.choices) if (choice.message.tool_calls) choice.message.tool_calls = choice.message.tool_calls.filter(Boolean);
  return result;
}

function createResponder(deps) {
  const {
    collect, createAnthropicTranslator, extractUsageFor, extractUsageOpenAI, sseResult,
    upstreamErrorText, errBodyText, errLine, errLineOrPlaceholder, clip,
    wireChat, wireResponses, wireOpenai, wireGemini,
  } = deps;
  const { chatJsonToResponses, emitResponsesSse, streamChatAsResponses } = wireOpenai;

  // 上游模型证据:只认原始上游 JSON/SSE 里自报的 model(见 observability/upstream-model.js)。
  // 压缩体没有现成的解压流程,样本是二进制:不解压、不猜,记成未知。
  const observableEncoding = a => ['', 'identity'].includes(
    String((a && a.cres && a.cres.headers && a.cres.headers['content-encoding']) || '').toLowerCase());
  const noteModel = (a, value) => {
    if (observableEncoding(a)) rememberUpstreamModel(a && a.entry, value);
  };
  const noteModelJson = (a, value) => {
    if (observableEncoding(a)) rememberUpstreamModelFromJson(a && a.entry, value);
  };
  const noteModelSse = (a, text) => {
    if (observableEncoding(a)) rememberUpstreamModelFromSse(a && a.entry, text);
  };
  const noteModelText = (a, text) => {
    if (observableEncoding(a)) rememberUpstreamModelFromText(a && a.entry, text);
  };

  const retryFailure = (a, failure, complete = false) => failure
    && (!failure.requiresComplete || complete && ['identity', ''].includes(String(a.cres.headers['content-encoding'] || '').toLowerCase()))
    && typeof a.retryNativeEmpty === 'function' && a.retryNativeEmpty(failure.detail, failure.kind);
  const retryEmpty = (a, response) => retryFailure(a, classifyFailure(response, a.cres.statusCode, a.provider), a.cres.complete === true);

  // Hold only proven lifecycle/comment frames. A partial frame at EOF/disconnect
  // is unknown even when it looks like lifecycle JSON; never replay those bytes.
  // The 64KiB hold window stays the bound it always was (memory, and "do not grow
  // the replay window without limit"); what changed is that a frame which is
  // provably non-output no longer has to end the window.
  //
  // 事件扫描用的 eventBuffer 与上面的重试闸门是两回事:它只用来判终态/错误/usage,
  // 正文永远按原始字节转发。所以它可以有独立上限 —— 单条事件超过 4MB 时只保留
  // "它是什么类型"这个判据,不把几 MB 的 JSON 常驻在请求对象里。
  const EVENT_BUFFER_LIMIT = 4 * 1024 * 1024;
  function relayNativeResponses(a) {
    let pending = Buffer.alloc(0), chunks = [], bytes = 0, committed = false, retried = false;
    let completeOnlyFailure = false, held = null;
    const decoder = new StringDecoder('utf8');
    let eventBuffer = '', terminal = false, streamError = '';
    let streamUsage = { in: 0, out: 0, cache_read: 0 };
    const commit = () => {
      if (committed) return;
      committed = true;
      if (a.clientClosed || a.res.destroyed || a.res.writableEnded) return;
      a.res.writeHead(a.cres.statusCode, a.outHeaders);
      // A comment inside a partial data line would corrupt the upstream JSON.
      a.startKeepAlive(() => eventBuffer === '');
      for (const chunk of chunks) a.res.write(chunk);
      chunks = []; pending = Buffer.alloc(0);
    };
    const retry = (failure, complete = false) => {
      if (!retryFailure(a, failure, complete)) return false;
      retried = true; chunks = []; pending = Buffer.alloc(0); held = null;
      return true;
    };
    // Walk every complete frame in the prefix. Lifecycle frames are held; a
    // recoverable failure frame is recorded and the tail keeps being inspected,
    // because gateways append non-output frames after the error (`data: [DONE]`,
    // blank keep-alive frames, a repeated error frame). Returns true as soon as a
    // frame that may carry output ends the hold.
    // Once a frame demands the *complete* response (ciphertext removal is lossy),
    // nothing may be replayed from the prefix: an earlier transient failure is not
    // enough evidence any more. That decision belongs to the EOF collector alone,
    // and the disconnect handler already refuses the same way.
    const heldFailure = () => !completeOnlyFailure && held && !pending.length && retry(held, a.cres.complete === true);
    const scan = () => {
      for (;;) {
        const boundary = frameEnd(pending);
        if (!boundary) return false;
        const parsed = parseGateFrame(pending.subarray(0, boundary.end));
        pending = pending.subarray(boundary.end);
        if (!parsed.ok) return true;
        if (!parsed.event) continue;
        if (completeOnlyFailure) return true;
        if (lifecycleOnly(parsed.event)) continue;
        const failure = classifyFailure(parsed.event, a.cres.statusCode, a.provider);
        // Ciphertext removal is lossy: inspect the complete response before changing
        // history, even when this frame looks terminal. Later bytes remain a barrier.
        if (failure?.requiresComplete) { completeOnlyFailure = true; continue; }
        if (failure) { held = held || failure; continue; }
        return true;
      }
    };
    if (typeof a.setNativeDisconnectHandler === 'function') a.setNativeDisconnectHandler(() => {
      if (retried) return true;
      if (!committed && !completeOnlyFailure && !pending.length && !a.deadlineHit
          && retry(held || { kind: 'transient', detail: '上游输出前连接中断' })) return true;
      // Any observed prefix is forwarded exactly, even if it is truncated. No
      // synthetic terminal event is appended to make this look like completion.
      if (!committed && bytes && !a.deadlineHit) commit();
      return false;
    });
    // 已解析事件的统一落点:data 逐块与 EOF 残帧都走这里,终态判定只有一份实现。
    const ingest = events => {
      for (const event of events) {
        if (!event || typeof event !== 'object') continue;
        if (event.error || event.type === 'error' || event.type === 'response.failed') {
          streamError = streamError || upstreamErrorText(JSON.stringify(event.response?.error
            ? { error: event.response.error } : event)) || '上游返回流式错误';
        }
        if (event.type === 'response.completed' || event.type === 'response.incomplete') terminal = true;
        const usage = event.response?.usage;
        if (usage) streamUsage = { in: usage.input_tokens || 0, out: usage.output_tokens || 0,
          cache_read: usage.input_tokens_details?.cached_tokens || 0 };
        noteModelJson(a, event);
      }
    };
    // 单条事件超过上限时放弃正文,只从开头认一下它的类型(终态/错误标记都在 JSON 最前面),
    // 判据保留、内存有界。丢掉的行在下一个帧分隔符处重新对齐,之后的事件照常解析。
    // 只认**第一个** type 字段:事件本身必须以它开头,正文里出现的同名字样不算证据。
    const dropOversizedEvent = text => {
      const type = /"type"\s*:\s*"([^"]+)"/.exec(text.slice(0, 4096));
      const name = type ? type[1] : '';
      if (name === 'response.completed' || name === 'response.incomplete') terminal = true;
      if (name === 'error' || name === 'response.failed') streamError = streamError || '上游返回流式错误';
      eventBuffer = '';
    };
    a.cres.on('data', chunk => {
      if (retried || a.clientClosed || a.res.destroyed) return;
      const text = decoder.write(chunk);
      if (text) {
        eventBuffer += text;
        // 增量扫描:帧分隔符只由换行组成,这块里一个换行都没有就凑不出新事件,
        // 不必把已有的未闭合残段整段重扫一遍(大事件逐块到达时这是 O(n²))。
        if (/[\r\n]/.test(text)) {
          const parsed = wireResponses.parseSseEvents(eventBuffer);
          eventBuffer = parsed.rest;
          ingest(parsed.events);
        }
        if (eventBuffer.length > EVENT_BUFFER_LIMIT) dropOversizedEvent(eventBuffer);
      }
      if (committed) return a.res.write(chunk);
      chunks.push(chunk); bytes += chunk.length;
      if (bytes > PREFIX_BYTES) return commit();
      pending = Buffer.concat([pending, chunk]);
      if (scan()) return commit();
      if (!committed && heldFailure()) return;
    });
    a.cres.once('end', () => {
      if (retried || a.clientClosed || a.res.destroyed) return;
      // 末帧常常没有空行收尾(上游 res.end() 直接跟在上一个事件后面):残段本身就是一个
      // 完整事件,补一个帧分隔符再解析一次。不这么做,真实的 response.completed/error
      // 会被当成"没有合法终态",成功的流被记成 stream_aborted。
      if (eventBuffer) {
        const parsed = wireResponses.parseSseEvents(eventBuffer + '\n\n');
        eventBuffer = '';
        ingest(parsed.events);
      }
      // A frame that only *looks* terminal (ciphertext removal) is judged on the
      // complete response, so its decision is made here rather than mid-stream.
      if (!committed && completeOnlyFailure
          && retry(inspectFailureBytes(Buffer.concat(chunks), true, a.cres.statusCode, a.provider), a.cres.complete === true)) return;
      if (!committed && !completeOnlyFailure && !pending.length
          && retry(held || { kind: 'transient', detail: '上游输出前缺少完整终态' }, a.cres.complete === true)) return;
      commit();
      if (streamError || !terminal) {
        a.entry.err = a.entry.err || streamError || '上游流没有给出合法终态就结束了';
        a.entry.err_class = a.entry.err_class || 'stream_aborted';
      }
      a.finishEntry(streamUsage);
      try { a.res.end(); } catch {}
    });
  }

  // Error HTTP bodies are not response streams just because their MIME says SSE.
  // Preserve their bytes/headers and log the real reason, including on exhaustion.
  function relayNativeError(a) {
    let chunks = [], bytes = 0, committed = false, retried = false;
    if (typeof a.markResourcePrefixPending === 'function') a.markResourcePrefixPending(true);
    const commit = () => {
      if (committed) return;
      committed = true;
      if (typeof a.markResourcePrefixPending === 'function') a.markResourcePrefixPending(false);
      if (a.clientClosed || a.res.destroyed || a.res.writableEnded) return;
      a.res.writeHead(a.cres.statusCode, a.outHeaders);
      for (const chunk of chunks) a.res.write(chunk);
      chunks = [];
    };
    const retry = (failure, complete = false) => {
      if (!retryFailure(a, failure, complete)) return false;
      retried = true; chunks = [];
      return true;
    };
    collect.headTailUsage(a.cres, { write(chunk) {
      if (retried || a.clientClosed || a.res.destroyed) return;
      if (committed) return a.res.write(chunk);
      chunks.push(chunk); bytes += chunk.length;
      if (bytes > PREFIX_BYTES) return commit();
      // A complete structured SSE error is terminal even if the socket remains
      // open. Validate the entire observed prefix, including any unknown tail.
      if (a.isSse) retry(inspectFailureBytes(Buffer.concat(chunks), true, a.cres.statusCode, a.provider));
    } }, text => {
      if (retried || a.clientClosed || a.res.destroyed) return;
      if (!committed && retry(inspectFailureBytes(Buffer.concat(chunks), a.isSse, a.cres.statusCode, a.provider), a.cres.complete === true)) return;
      let detail = typeof upstreamErrorText === 'function' ? upstreamErrorText(text) : text;
      // Lifecycle metadata can precede a structured SSE error and exceed the log
      // excerpt. Pick the real error object before existing log clipping/redaction.
      for (const raw of text.split(/\r\n\r\n|\n\n|\r\r/)) {
        const parsed = parseFrame(Buffer.from(raw));
        const event = parsed.ok && parsed.event;
        if (event && ['error', 'response.failed'].includes(event.type)) {
          const error = event.error || event.response?.error;
          detail = error?.message || event.message || (error ? JSON.stringify(error) : detail);
        }
      }
      a.entry.err = errLineOrPlaceholder(a.cres.statusCode, detail);
      // 错误体也来自上游原始正文;有 model 就如实留下(没有仍是未知)。
      noteModelText(a, text);
      a.finishEntry(extractUsageFor('responses', text));
      commit();
      try { a.res.end(); } catch {}
    });
  }

  // The Chat converter emits synthetic lifecycle bytes on entry. Feed it only
  // after this bounded prefix gate commits; otherwise its own response.created
  // would make an upstream rate-limit frame impossible to retry invisibly.
  //
  // "喂给转换器"与"已经写给客户端"是两件事,必须分开:
  //   · 客户端要流(stream=true):转换器建好就写响应头,提交成立;
  //   · 客户端要非流(stream=false):转换器把全部 chunk 攒在内存里,直到收尾才
  //     writeHead/end。此时上游断流,客户端手里仍是零字节 —— 整条透明重试依然成立。
  // 以前第一块就置 committed=true,非流请求一旦在上游输出中途断流就只能回 502,
  // 明明还能换一代 cache key/换 Key 重打一次。
  function relayCodexChat(a, onUsage) {
    let pending = Buffer.alloc(0), chunks = [], bytes = 0, fed = false, committed = false, retried = false;
    let held = null, sink;
    // 客户端是否真的已经收到了这条响应(响应头或字节)。非流转换器喂了数据也可能还没写。
    const clientCommitted = () => committed || a.res.headersSent || a.res.destroyed || a.res.writableEnded;
    const feed = () => {
      if (fed || retried || a.clientClosed || a.res.destroyed || a.res.writableEnded) return;
      fed = true;
      sink = new PassThrough();
      streamChatAsResponses(sink, a.res, a.model, onUsage, a.outHeaders, a.body,
        { onUpstreamModel: value => noteModel(a, value) });
      for (const chunk of chunks) sink.write(chunk);
      chunks = []; pending = Buffer.alloc(0);
      // 流式转换器在构造时就写了响应头:这一刻起不能再整条重试
      if (a.res.headersSent) committed = true;
    };
    const retry = detail => {
      if (clientCommitted() || retried || !['', 'identity'].includes(String(a.cres.headers['content-encoding'] || '').toLowerCase())
          || typeof a.retryChatEmpty !== 'function') return false;
      // Destroying the abandoned IncomingResponse can synchronously emit aborted.
      // Claim the prefix first so that event cannot schedule a second retry.
      retried = true;
      if (!a.retryChatEmpty(detail)) { retried = false; return false; }
      // 已喂给旧转换器的字节随它一起作废;不能带 error 销毁 —— 那会让转换器
      // 立刻给客户端写一个失败响应,重试窗口就白关了。
      if (sink && !sink.destroyed) { try { sink.destroy(); } catch {} }
      sink = null; fed = false;
      chunks = []; pending = Buffer.alloc(0); held = null;
      return true;
    };
    // Same tail rule as the native relay: a recoverable error chunk followed by
    // non-output frames (`[DONE]`, blank frames, another error chunk) must not
    // close the window. Returns true once a chunk that may carry output arrives.
    const scan = () => {
      for (;;) {
        const boundary = frameEnd(pending);
        if (!boundary) return false;
        const parsed = parseGateFrame(pending.subarray(0, boundary.end));
        pending = pending.subarray(boundary.end);
        if (!parsed.ok) return true;
        if (!parsed.event) continue;
        if (emptyChatChunk(parsed.event)) continue;
        const failure = classifyChatFailure(parsed.event, a.cres.statusCode);
        if (failure) { held = held || failure.detail; continue; }
        return true;
      }
    };
    const disconnected = error => {
      if (retried) return;
      if (!clientCommitted() && !pending.length && !a.deadlineHit && retry(held || 'Chat 上游输出前连接中断')) return;
      feed();
      if (sink && !sink.destroyed) sink.destroy(error instanceof Error ? error : new Error('Chat 上游连接中断'));
    };
    if (typeof a.setNativeDisconnectHandler === 'function') a.setNativeDisconnectHandler(() => {
      if (retried) return true;
      return !clientCommitted() && !pending.length && !a.deadlineHit && retry(held || 'Chat 上游输出前连接中断');
    });
    a.cres.on('data', chunk => {
      if (retried || a.clientClosed || a.res.destroyed) return;
      // fed 之后不再缓冲:之后的字节都归转换器。是否已提交由 clientCommitted() 现判,
      // 非流转换器可能已经吃进数据却一个字节都还没写给客户端。
      if (fed) { if (!sink.destroyed) sink.write(chunk); if (a.res.headersSent) committed = true; return; }
      chunks.push(chunk); bytes += chunk.length;
      if (bytes > PREFIX_BYTES || !['', 'identity'].includes(String(a.cres.headers['content-encoding'] || '').toLowerCase())) return feed();
      pending = Buffer.concat([pending, chunk]);
      if (scan()) return feed();
      if (!fed && held && !pending.length) retry(held);
    });
    a.cres.on('end', () => {
      if (retried || a.clientClosed || a.res.destroyed) return;
      if (!clientCommitted() && !pending.length && retry(held || 'Chat 上游未给出完整终态')) return;
      feed();
      if (sink && !sink.destroyed) sink.end();
    });
    a.cres.on('error', disconnected);
    a.cres.on('aborted', () => disconnected(new Error('Chat 上游响应被截断')));
  }

  // a:单次 attempt 的响应句柄(由 lib/proxy/attempt.js 建好并传入)。它给出:
  //   cres/isSse/conv/wire/ep/app/body/entry/model/provider/sess/resolved/outHeaders
  //   finishEntry(usage)   —— 写这一发的唯一终态(幂等)
  //   sendErr / startKeepAlive / disarmIdle / markResponseDone
  //   clientClosed / deadlineHit(只读)  convRetriesLeft / retrySame(detail, afterRetry)
  // 顺序**不能**动:entry.err 与 entry.status 必须在 finishEntry() 之前赋值 ——
  // 它负责把这一条写进 requests.jsonl,反了就会重现「日志记 200、客户端拿 502」那类故障。
  function dispatchResponse(a) {
    const { cres, res, entry, body, wire, conv, ep, provider, model } = a;
    const epKind = ep.kind;
    if (wire === 'responses' && epKind === 'responses' && cres.statusCode >= 400) {
      relayNativeError(a);
      return { mode: 'responses/native-error' };
    }

    // responses 客户端 + chat 上游 = 现场翻译(错误体已是 OpenAI 形状,原样透传)
    if (wire === 'chat' && epKind === 'responses') {
      if (cres.statusCode >= 400) {
        collect.bufferText(cres, text => {
          // 同 anthropic 线:上游给的原因要落进日志,否则只剩一个光秃秃的状态码
          entry.err = errLineOrPlaceholder(cres.statusCode, text);
          noteModelText(a, text);
          a.finishEntry(extractUsageOpenAI('chat', text));
          if (!res.headersSent) { try { res.writeHead(cres.statusCode, a.outHeaders); res.end(text); } catch {} }
          else { try { res.end(); } catch {} }
        });
        return { mode: 'chat-to-responses/error-body' };
      }
      if (a.isSse) {
        relayCodexChat(a, (u, response) => {
          const failed = response.status === 'failed';
          if (failed) {
            entry.err = response.error?.message || 'Chat 上游响应未完整结束';
            entry.err_class = 'stream_aborted';
            if (!res.headersSent) entry.status = 502;
          }
          a.finishEntry({ in: u.input_tokens || 0, out: u.output_tokens || 0,
            cache_read: u.input_tokens_details?.cached_tokens || 0 });
        });
      } else {
        collect.bufferText(cres, text => {
          let resp;
          try {
            const json = JSON.parse(text);
            // 原始 chat 响应里的 model 才是上游自报值;下面 chatJsonToResponses 的 model
            // 参数是请求名,不能拿来当证据。
            noteModelJson(a, json);
            const failure = cres.complete === true && Buffer.byteLength(text) <= PREFIX_BYTES
              && ['', 'identity'].includes(String(cres.headers['content-encoding'] || '').toLowerCase())
              && classifyChatFailure(json, cres.statusCode);
            if (failure && typeof a.retryChatEmpty === 'function' && a.retryChatEmpty(failure.detail)) return;
            if (json?.error) throw new Error(json.error.message || 'Chat 上游返回错误');
            if (!Array.isArray(json?.choices) || !json.choices[0]?.message)
              throw new Error('Chat 上游响应缺少完整结果');
            resp = chatJsonToResponses(json, model, body);
          }
          catch (error) {
            entry.status = 502; entry.err = error.message; entry.err_class = 'protocol_error';
            a.finishEntry(extractUsageOpenAI('chat', text));
            return a.sendErr(502, 'api_error', entry.err, entry.err_class);
          }
          a.finishEntry(extractUsageOpenAI('chat', text));
          if (!res.headersSent) {
            try {
              // 客户端要的是流、上游却整包回 JSON:摊成 SSE 序列发出去,别让 Codex 干等
              if (body.stream !== false) emitResponsesSse(res, resp, a.outHeaders);
              else { res.writeHead(200, a.outHeaders); res.end(JSON.stringify(resp)); }
            } catch {}
          }
        });
      }
      return { mode: 'chat-to-responses' };
    }

    // claude 客户端 + 需翻译的上游 = 现场翻译(响应/SSE 翻回 Anthropic,错误也翻成 Anthropic 形状)。
    // chat 与 responses 两条线**除下表三处外逐字节相同**,原来各写一遍靠注释提醒同步;
    // 现在只有这张表不同:
    //   relay       —— 把上游 SSE 喂给 AnthropicStream 的那个函数
    //   convertXxx  —— 两条线各自的转换函数
    //   afterRetry  —— 同渠道重试前的额外动作:chat 线没有,responses 线要换一代 cache key
    // 判定顺序与拆分前一致:先 chat+messages,再 conv(此时只剩 responses+messages)。
    const translateLine =
      wire === 'gemini' && epKind === 'messages'
        ? { relay: wireGemini.relayGeminiStream, convertError: wireGemini.geminiErrorOf, convertMessage: wireGemini.geminiToAnthropic, afterRetry: null }
        : wire === 'chat' && epKind === 'messages'
        ? { relay: wireChat.relayChatStream, convertError: wireChat.chatErrorOf, convertMessage: wireChat.chatToAnthropic, afterRetry: null }
        : conv
          ? { relay: wireResponses.relayAnthropicStream, convertError: wireResponses.responsesErrorOf, convertMessage: wireResponses.responsesToAnthropic,
              afterRetry: a.rotateConvCacheGen }
          : null;
    if (translateLine) {
      const translator = createAnthropicTranslator({
        convertError: translateLine.convertError,
        convertMessage: translateLine.convertMessage,
      });
      if (cres.statusCode >= 400) {
        collect.bufferText(cres, text => {
          noteModelText(a, text);
          translator.replyUpstreamError({
            entry, res, headers: a.outHeaders, text, status: cres.statusCode, finishEntry: a.finishEntry, errLine, clip,
          });
        });
        return { mode: 'translate/upstream-error' };
      }
      if (a.isSse) {
        // 客户端要非流:上游照发流式,收进内存攒成整包 JSON 再回(见 attempt 里 upstreamStream 的注释)。
        // 心跳注释绝不能开:攒包期间真 res 还没写头,塞进一个字节就把非流响应毁了
        const sink = body.stream ? null : wireResponses.memorySink();
        translateLine.relay(cres, sink ? sink.res : res, model, {
          mayRetry: !res.headersSent && a.convRetriesLeft > 0, headers: a.outHeaders, tools: body.tools, provider,
          onCommit: body.stream ? a.startKeepAlive : null, // 真提交给客户端了,从这一刻起补心跳
          // 转换线只从上游事件里取自报 model(两线各自在已解析的事件处回调)。
          onUpstreamModel: value => noteModel(a, value),
        }).then(r => {
          // 客户端已经走了就别再重打一遍:那是在为没人接收的请求烧渠道额度
          if (r && r.retryable && !a.clientClosed && !res.destroyed && !a.deadlineHit) {
            // 可重试 = 上游没给出终态就断了,或给了工具参数残缺之类的坏终态:这是渠道的账,
            // 由调度层按本次失败记进日志与尝试过程,但不禁用渠道(没有冷却)
            return a.retrySame(r.detail || '上游流未给出终态', translateLine.afterRetry);
          }
          // 收尾模块先确认缓冲结果与客户端状态,再写唯一终态。
          return translator.endBufferedStream({
            entry, res, headers: a.outHeaders, model, clientClosed: a.clientClosed, sink, r,
            finishEntry: usage => a.finishEntry(usage),
            disarmIdle: a.disarmIdle, setResponseDone: a.markResponseDone, collect,
          });
        });
        return { mode: 'translate/sse' };
      }
      collect.bufferText(cres, text => {
        let parsed = false;
        try {
          const json = JSON.parse(text);
          parsed = !!json && typeof json === 'object' && !Array.isArray(json);
        } catch {}
        translator.endWholeJson({
          entry, res, headers: a.outHeaders, model, text, tools: body.tools,
          bodyStream: body.stream, startKeepAlive: a.startKeepAlive,
          onUpstreamModel: value => noteModel(a, value),
          finishEntry: usage => {
            const valid = parsed && entry.status < 400;
            if (!valid && !entry.err) { entry.err = '上游响应不是有效协议结果'; entry.err_class = 'protocol_error'; }
            a.finishEntry(usage);
          },
        });
      });
      return { mode: 'translate/json' };
    }

    // Native OpenAI transports can differ from the client format under an explicit
    // override. Compact is deliberately excluded: its response is not a Response stream.
    const nativeOpenai = (wire === 'responses' && epKind === 'responses')
      || (wire === 'chat' && epKind === 'chat/completions');
    if (nativeOpenai && cres.statusCode < 400 && ((!a.isSse && body.stream === true)
        || (a.isSse && a.streamOverride && body.stream !== true))) {
      if (wire === 'responses' && a.isSse && typeof a.setNativeDisconnectHandler === 'function') {
        let prefix = Buffer.alloc(0), overflow = false;
        cres.on('data', chunk => {
          if (overflow) return;
          if (prefix.length + chunk.length > PREFIX_BYTES) { overflow = true; prefix = Buffer.alloc(0); }
          else prefix = Buffer.concat([prefix, chunk]);
        });
        a.setNativeDisconnectHandler(() => !overflow && lifecycleBytes(prefix) && !a.deadlineHit
          && retryFailure(a, { kind: 'transient', detail: '上游输出前连接中断' }));
      }
      collect.bufferText(cres, text => {
        let json;
        try {
          if (wire === 'responses' && a.isSse && lifecycleBytes(Buffer.from(text))
              && retryFailure(a, { kind: 'transient', detail: '上游输出前缺少完整终态' })) return;
          // 每一支都在拿到原始上游 json 的同一处记模型证据:之后校验失败也算这一发的
          // 上游自报值,不会因为再转一道就换成请求名。
          if (!a.isSse) { json = JSON.parse(text); noteModelJson(a, json); }
          else if (wire === 'chat') { json = collectChatJson(text); noteModelJson(a, json); }
          else {
            const failure = inspectFailureBytes(Buffer.from(text), true, cres.statusCode, provider);
            if (failure) {
              if (retryFailure(a, failure, cres.complete === true)) return;
              entry.err = failure.detail; entry.err_class = 'stream_aborted';
              a.finishEntry(extractUsageFor(wire, text));
              if (!res.headersSent && !res.destroyed) { res.writeHead(cres.statusCode, a.outHeaders); res.end(text); }
              return;
            }
            // 末帧常常没有空行收尾:补一次帧分隔符再解析,否则真实的 completed
            // 会被当成"缺少完整终态"(与原生直通线 relayNativeResponses 同一处理)。
            const events = wireResponses.parseSseEventsAtEof(text);
            const terminal = [...events].reverse().find(event =>
              ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(event.type));
            if (terminal?.type === 'error' || terminal?.type === 'response.failed')
              throw new Error(terminal.error?.message || terminal.response?.error?.message || 'Responses 上游返回流式错误');
            json = terminal?.response;
            noteModelJson(a, json);
          }
          if (wire === 'responses' && !a.isSse && Buffer.byteLength(text) <= PREFIX_BYTES) {
            const failure = classifyFailure(json, cres.statusCode, provider);
            if (failure) {
              if (retryFailure(a, failure, cres.complete === true)) return;
              entry.err = failure.detail; entry.err_class = 'protocol_error';
              a.finishEntry(extractUsageFor(wire, text));
              if (!res.headersSent && !res.destroyed) { res.writeHead(cres.statusCode, a.outHeaders); res.end(text); }
              return;
            }
          }
          if (!json || typeof json !== 'object' || Array.isArray(json) || json.error)
            throw new Error(json?.error?.message || '上游响应不是完整协议结果');
          if (wire === 'responses') {
            if (!Array.isArray(json.output) || !['completed', 'incomplete'].includes(json.status))
              throw new Error('Responses 上游响应缺少完整终态');
            const error = wireResponses.responsesErrorOf(json);
            if (error) throw new Error(error.message);
          } else {
            if (!Array.isArray(json.choices) || !json.choices.length || json.choices.some(choice => !choice?.message))
              throw new Error('Chat 上游响应缺少完整结果');
            for (const choice of json.choices) {
              const error = wireChat.chatErrorOf({ choices: [choice] });
              if (error) throw new Error(error.message);
            }
          }
        } catch (error) {
          entry.status = 502; entry.err = error.message; entry.err_class = 'protocol_error';
          a.finishEntry(extractUsageFor(wire, text));
          return a.sendErr(502, 'api_error', entry.err, entry.err_class);
        }
        // 摊成 SSE 用的仍是上面同一份上游对象,不会在这里被合成名覆盖。
        a.finishEntry(extractUsageFor(wire, a.isSse ? JSON.stringify(json) : text));
        if (res.headersSent || res.destroyed) return;
        if (body.stream === true) {
          if (wire === 'responses') emitNativeResponsesSse(res, json, a.outHeaders);
          else emitChatSse(res, json, a.outHeaders);
        } else {
          res.writeHead(200, { ...a.outHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(json));
        }
      });
      return { mode: 'openai/adapted-format' };
    }

    // 同协议直通:Anthropic→Anthropic / responses→responses / chat→chat
    // anthropic 线上游恒流式(见 attempt 里 upstreamStream 的注释):客户端要非流时收进内存攒成
    // 整包 JSON 再回,而不是把非流形状透传给上游吃那 120s 首字节死循环
    // Anthropic 线上游拿 SSE 皮回 4xx/5xx:New API 系网关对 stream=true 的请求就是这么回的
    // (实测 agentrouter.org 额池耗尽:HTTP 402 + content-type text/event-stream,body 却是一坨 JSON)。
    // 照消息流去解析只会得出「缺完整终态」,把真实状态码和上游原因一起吞掉,用户看到的是"接口断了"
    // 而不是"额池没了"。这里照 responses 转换分支的做法,直翻成 Anthropic 错误原样说明。
    if (wire === 'anthropic' && cres.statusCode >= 400) {
      collect.bufferText(cres, text => {
        // 取值这段与两条翻译线共用(见 lib/upstream-error-text.js);但**落日志用哪种写法、
        // 回客户端走 sendErr 还是手写错误体,本线有意与那两条不同**(见 err-text.js 的说明)
        const detail = upstreamErrorText(text);
        const why = errBodyText(detail);
        // 日志里也得留下上游给的原因。以前这里只发客户端、不写 entry.err,
        // 于是线上 649 条 5xx 里 613 条 err 是空串——事后翻日志只知道"某渠道 500"，
        // 不知道上游说了什么(限流?模型下线?区域故障?),排查等于从零开始。
        // 必须在 finishEntry() **之前**赋值:它负责把这一条写进 requests.jsonl
        entry.err = errLineOrPlaceholder(cres.statusCode, detail);
        noteModelText(a, text);
        a.finishEntry();
        if (res.headersSent) { try { res.end(); } catch {} return; }
        a.sendErr(cres.statusCode, 'api_error',
          `上游 ${provider.name} 返回 ${cres.statusCode}: ${why}`,
          entry.err_class);
      });
      return { mode: 'anthropic/error-body' };
    }
    if (wire === 'anthropic' && !body.stream && a.isSse) {
      const sink = wireResponses.memorySink();
      cres.on('data', c => sink.res.write(c));
      cres.on('end', () => {
        let msg = null, parseError = null;
        try { msg = wireResponses.collectAnthropicMessage(sink.text()); }
        catch (e) { parseError = e; }
        const u = (msg && msg.usage) || {};
        // 客户端拿不到 200 时状态码要先落进 entry:sendErr 会改 entry.status,但它跑在
        // finishEntry() 之后,那一条日志已经写完了 —— requests.jsonl 里留着 200,客户端
        // 手里是 502。同 conv 分支,顺序反过来。
        // 攒出完整 Anthropic 终态(message_start/message_stop 齐、工具参数完整)才算成功;
        // 解析失败或缺终态是坏流
        const willFail = !res.headersSent && !msg;
        if (parseError || willFail) {
          entry.status = 502;
          entry.err = entry.err || (parseError && parseError.message) || '响应中断';
          entry.err_class = entry.err_class || 'stream_aborted';
        }
        // 这条是客户端要非流、上游照流式回:msg 由原始 SSE 的 message_start 重建,
        // 其 model 与上游报的一致;上游没给就是空串,不拿请求名补。
        if (msg) noteModelJson(a, msg);
        a.finishEntry({ in: u.input_tokens || 0, out: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0,
          cache_write: u.cache_creation_input_tokens || 0 });
        if (res.headersSent) return;
        if (msg) {
          res.writeHead(200, { ...a.outHeaders, 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(msg));
        }
        a.sendErr(502, 'api_error', `上游 ${provider.name} 响应中断: ${entry.err || '缺少完整终态'}`, 'stream_aborted');
      });
      return { mode: 'anthropic/buffered-sse' };
    }
    if (wire === 'responses' && epKind === 'responses' && cres.statusCode < 400) {
      if (a.isSse) relayNativeResponses(a);
      else collect.bufferText(cres, text => {
        let json;
        try { json = JSON.parse(text); } catch {}
        // 上游整包里自报的 model;解析失败时 json 为空,证据保持未知。
        noteModelJson(a, json);
        if (Buffer.byteLength(text) <= PREFIX_BYTES && retryEmpty(a, json)) return;
        if (!json || typeof json !== 'object' || json.error || json.status === 'failed') {
          entry.err = json?.error?.message || '上游 200 响应不是有效结果';
          entry.err_class = 'protocol_error';
        }
        a.finishEntry(extractUsageFor(wire, text));
        if (a.clientClosed || res.headersSent || res.destroyed) return;
        res.writeHead(cres.statusCode, a.outHeaders); res.end(text);
      });
      return { mode: 'responses/native' };
    }
    // Gemini 原生端点:错误体按上游原文透传(google-genai SDK 认 error.message),原因同时落日志。
    if (wire === 'gemini' && cres.statusCode >= 400) {
      collect.bufferText(cres, text => {
        entry.err = errLineOrPlaceholder(cres.statusCode, upstreamErrorText(text));
        noteModelText(a, text);
        a.finishEntry(extractUsageFor(wire, text));
        if (res.headersSent) { try { res.end(); } catch {} return; }
        try { res.writeHead(cres.statusCode, a.outHeaders); res.end(text); } catch {}
      });
      return { mode: 'gemini/error-body' };
    }
    res.writeHead(cres.statusCode, a.outHeaders);
    // 到这一步客户端那条响应已经提交,可以开始补心跳了
    if (a.isSse) a.startKeepAlive();
    if (a.isSse) {
      // 攒样给 usage 用:必须**头尾都留**。原始实现只留前 1MB,而 usage 在流末尾
      // (Anthropic 的真值在 message_delta),长回答一越过 1MB 就整条记成 in=0/out=0
      // —— requests.jsonl 是用量审计的唯一依据,而长回答恰是最贵的那批。
      // 见 lib/upstream-collect.js 的 headTailUsage。
      collect.headTailUsage(cres, res, text => {
        const result = sseResult(wire, text);
        if (!result.ok) { entry.err = entry.err || result.error; entry.err_class = entry.err_class || 'stream_aborted'; }
        // 原生 Anthropic / Chat 直通没有逐事件解析,只在已有的首尾样本里扫自报 model。
        noteModelSse(a, text);
        a.finishEntry(extractUsageFor(wire, text));
        try { res.end(); } catch {}
      });
    } else {
      collect.bufferAndForward(cres, res, text => {
        const u = extractUsageFor(wire, text);
        // count_tokens 只有输入,别被响应体里别处的数字带偏
        if (epKind === 'count_tokens') u.in = Number((text.match(/"input_tokens"\s*:\s*(\d+)/) || [0, 0])[1]);
        let json = null;
        if (!cres.statusCode || cres.statusCode < 400) {
          let valid = false;
          try {
            json = JSON.parse(text);
            valid = !!json && typeof json === 'object' && !json.error && json.status !== 'failed';
          } catch {}
          if (!valid) { entry.err = entry.err || '上游 200 响应不是有效结果'; entry.err_class = entry.err_class || 'protocol_error'; }
        }
        // 原生 Anthropic / Chat 整包直通:模型证据只取原始响应 JSON 的 model 字段。
        noteModelJson(a, json);
        a.finishEntry(u); try { res.end(); } catch {}
      });
    }
    return { mode: 'passthrough' };
  }

  return { dispatchResponse };
}

module.exports = { createResponder };
