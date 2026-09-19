'use strict';
// OpenAI 双协议转换层:Responses ⇄ Chat Completions。
//
// 与另外两个 wire-* 模块的分工(别混):
//   lib/wire-responses.js  Anthropic Messages ⇄ OpenAI Responses
//   lib/wire-chat.js       Anthropic Messages ⇄ OpenAI Chat Completions
//   lib/wire-openai-bridge.js(本文件)Responses ⇄ Chat —— 两端都是 OpenAI 协议,没有 Anthropic 参与
//
// 存在意义:Codex 客户端只会说 /v1/responses,而上游有些站只开 /v1/chat/completions。
// 由 mixrouter 在进程内把客户端发来的 Responses 请求翻成 chat 发上去,再把上游的
// chat 响应(JSON 或 SSE)翻回 Responses 形状,不必再挂一个本地转换代理。
//
// 踩过的坑,照旧(改坏了必须红):
//   - 首个文本 delta 之前必须先发 output_item.added / content_part.added,否则 codex 报
//     "OutputTextDelta without active item"。工具调用整包下发即可,分片增量非必需。
//   - extraHeaders 里带着上游的 Content-Type(通常是 application/json),必须让它先铺、
//     再由本模块盖掉,否则客户端拿到的是 JSON 头配 SSE 体。
//   - 未知 input item(local_shell_call / web_search_call / computer_call 等)一律忽略,
//     原样透传会让上游 400。
//
// 本模块是纯函数集合:**require 不读配置、不起监听、无副作用**(与 lib/routing/strategy.js 同口径)。
// 唯一的运行时依赖是 crypto(生成 id),不依赖 mixrouter.js 的任何模块级状态。

const crypto = require('crypto');

const randId = prefix => prefix + crypto.randomBytes(8).toString('hex');

// 取文本里该字段"最后一次"出现的值(OpenAI 系的 usage 在流的末尾才齐;中途事件可能带旧值)。
// 与 Anthropic 侧的 extractUsage 共用同一套"末次匹配"口径,所以本函数对外导出,
// mixrouter.js 的 extractUsage 直接复用,不另存一份实现。
function lastNum(text, re) {
  const g = new RegExp(re.source, 'g');
  let m, v = 0;
  while ((m = g.exec(text)) !== null) v = Number(m[1]);
  return v;
}

// OpenAI 两种协议的 usage 抽取(流式累积文本与整包 JSON 都适用)
//   responses: input_tokens / output_tokens / input_tokens_details.cached_tokens
//   chat:      prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
function extractUsageOpenAI(kind, text) {
  const u = kind === 'responses'
    ? { in: lastNum(text, /"input_tokens"\s*:\s*(\d+)/), out: lastNum(text, /"output_tokens"\s*:\s*(\d+)/) }
    : { in: lastNum(text, /"prompt_tokens"\s*:\s*(\d+)/), out: lastNum(text, /"completion_tokens"\s*:\s*(\d+)/) };
  u.cache_read = lastNum(text, /"cached_tokens"\s*:\s*(\d+)/);
  return u;
}

// ---------------------------------------------------------------- 请求方向:Responses → Chat
function chatImagePart(b) {
  const url = b.image_url_data_url || b.image_url || b.url;
  if (typeof url !== 'string' || !url) return null;
  if (typeof b.image_url === 'object' && b.image_url && b.image_url.url) return { type: 'image_url', image_url: { url: b.image_url.url } };
  return { type: 'image_url', image_url: { url } };
}
// 一条 responses input item → 若干条 chat messages(就地 push)
function itemToChatMessages(item, messages, opts) {
  if (typeof item === 'string') { messages.push({ role: 'user', content: item }); return; }
  if (!item || typeof item !== 'object') return;
  switch (item.type) {
    case 'message': {
      const role = item.role === 'developer' ? 'system' : (item.role || 'user');
      const c = item.content;
      if (typeof c === 'string') { messages.push({ role, content: c }); return; }
      if (!Array.isArray(c)) { messages.push({ role, content: '' }); return; }
      const texts = [], images = [];
      for (const b of c) {
        if (typeof b === 'string') { texts.push(b); continue; }
        if (!b) continue;
        if (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') texts.push(b.text || '');
        else if (b.type === 'input_image' || b.type === 'image_url') {
          const part = chatImagePart(b);
          if (part && !opts.dropImages) images.push(part);
          else texts.push('[图片:该渠道按配置丢弃图片,模型看不到它]');
        }
      }
      const content = images.length
        ? [...(texts.length ? [{ type: 'text', text: texts.join('\n') }] : []), ...images]
        : texts.join('\n');
      messages.push({ role, content });
      return;
    }
    case 'function_call':
      // 助手上一轮的工具调用 → assistant.tool_calls
      messages.push({ role: 'assistant', content: '',
        tool_calls: [{ id: item.call_id || item.id || randId('call_'), type: 'function',
          function: { name: item.name || '', arguments: item.arguments || '{}' } }] });
      return;
    case 'function_call_output': {
      let out = item.output;
      // 个别客户端把 output 包成 {content:[{text}]} 对象
      if (out && typeof out === 'object' && Array.isArray(out.content)) out = out.content.map(b => (b && b.text) || '').join('\n');
      if (typeof out !== 'string') out = JSON.stringify(out === undefined ? '' : out);
      messages.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: out });
      return;
    }
    case 'reasoning':
    case 'reasoning_summary':
      return;  // chat 协议不认 reasoning item,丢弃(模型每轮自行思考)
    default:
      return;  // 未知 item(local_shell_call / web_search_call / computer_call 等)忽略,避免上游 400
  }
}
// responses 工具选择 → chat 形状(Codex 默认发字符串 "auto")
function chatToolChoice(tc) {
  if (!tc || typeof tc !== 'object') return tc === undefined ? 'auto' : tc;
  if (tc.type === 'function' && tc.name) return { type: 'function', function: { name: tc.name } };
  if (tc.type === 'function' && tc.function) return tc;
  return 'auto';
}
// 请求方向:responses → chat/completions
function responsesToChat(body, provider) {
  const messages = [];
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) });
  const input = body.input;
  if (Array.isArray(input)) for (const it of input) itemToChatMessages(it, messages, { dropImages: !!(provider && provider.drop_images) });
  else if (typeof input === 'string') messages.push({ role: 'user', content: input });
  if (!messages.some(m => m.role === 'user')) messages.push({ role: 'user', content: '(empty request)' });

  const out = { model: body.model, messages, stream: body.stream !== false };
  if (body.max_output_tokens) out.max_tokens = body.max_output_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (out.stream) out.stream_options = { include_usage: true };  // 统计需要 usage,得主动要
  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools
      .filter(t => t && t.type === 'function' && t.name)
      .map(t => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } }));
    if (tools.length) {
      out.tools = tools;
      if (body.tool_choice != null) out.tool_choice = chatToolChoice(body.tool_choice);
      if (body.parallel_tool_calls != null) out.parallel_tool_calls = body.parallel_tool_calls;
    }
  }
  return out;
}
const responsesUsage = u => {
  const cached = (u && u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return {
    input_tokens: (u && u.prompt_tokens) || 0,
    output_tokens: (u && u.completion_tokens) || 0,
    total_tokens: (u && u.total_tokens) || 0,
    ...(cached ? { input_tokens_details: { cached_tokens: cached } } : {}),
  };
};

// ---------------------------------------------------------------- 响应方向:Chat → Responses
// 响应方向(非流式):chat JSON → responses JSON
function chatJsonToResponses(j, model) {
  const msg = ((j && j.choices && j.choices[0]) || {}).message || {};
  const output = [];
  if (msg.content) output.push({ type: 'message', id: randId('msg_'), role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: String(msg.content), annotations: [] }] });
  for (const [i, tc] of (msg.tool_calls || []).entries()) {
    output.push({ type: 'function_call', id: 'fc_' + i, call_id: tc.id || ('call_' + i),
      name: (tc.function && tc.function.name) || '', arguments: (tc.function && tc.function.arguments) || '{}', status: 'completed' });
  }
  return { id: (j && j.id) || randId('resp_'), object: 'response', status: 'completed', model, output, usage: responsesUsage(j && j.usage) };
}
// 把一个完整的 responses 对象摊成 SSE 事件序列(客户端要流式、上游却整包回了 JSON 时用)
function emitResponsesSse(res, resp, extraHeaders) {
  const sse = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  // 注意顺序:extraHeaders 里带着上游的 Content-Type(可能是 application/json),必须让它先铺、再由我们盖掉
  res.writeHead(200, { ...(extraHeaders || {}), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  sse({ type: 'response.created', response: { id: resp.id, object: 'response', status: 'in_progress', model: resp.model, output: [] } });
  (resp.output || []).forEach((item, i) => {
    sse({ type: 'response.output_item.added', output_index: i, item: { ...item, status: 'in_progress', content: item.type === 'message' ? [] : undefined } });
    if (item.type === 'message') {
      const text = ((item.content || [])[0] || {}).text || '';
      sse({ type: 'response.content_part.added', item_id: item.id, output_index: i, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      if (text) sse({ type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: text });
      sse({ type: 'response.output_text.done', item_id: item.id, output_index: i, content_index: 0, text });
      sse({ type: 'response.content_part.done', item_id: item.id, output_index: i, content_index: 0, part: { type: 'output_text', text, annotations: [] } });
    }
    sse({ type: 'response.output_item.done', output_index: i, item });
  });
  sse({ type: 'response.completed', response: resp });
  try { res.end(); } catch {}
}
// 响应方向(流式):chat SSE → responses SSE。onUsage 收尾时回报 usage(给日志/统计)
function streamChatAsResponses(cres, res, model, onUsage, extraHeaders) {
  const sse = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  // 注意顺序:extraHeaders 里带着上游的 Content-Type,必须让它先铺、再由我们盖掉
  res.writeHead(200, { ...(extraHeaders || {}), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const respId = randId('resp_'), itemId = randId('msg_');
  sse({ type: 'response.created', response: { id: respId, object: 'response', status: 'in_progress', model, output: [] } });

  let text = '', buffer = '', usage = null, finished = false, itemSent = false;
  const toolCalls = new Map();  // index -> {id, name, args}

  const ensureItem = () => {
    if (itemSent) return;
    itemSent = true;
    sse({ type: 'response.output_item.added', output_index: 0,
      item: { type: 'message', id: itemId, role: 'assistant', status: 'in_progress', content: [] } });
    sse({ type: 'response.content_part.added', item_id: itemId, output_index: 0, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] } });
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    const output = [];
    if (text) {
      ensureItem();
      sse({ type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text });
      sse({ type: 'response.content_part.done', item_id: itemId, output_index: 0, content_index: 0,
        part: { type: 'output_text', text, annotations: [] } });
      const item = { type: 'message', id: itemId, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] };
      sse({ type: 'response.output_item.done', output_index: 0, item });
      output.push(item);
    }
    for (const [i, tc] of toolCalls) {
      const idx = output.length;
      const item = { type: 'function_call', id: 'fc_' + respId + '_' + i, call_id: tc.id || ('call_' + respId + '_' + i),
        name: tc.name, arguments: tc.args || '{}', status: 'completed' };
      sse({ type: 'response.output_item.added', output_index: idx, item: { ...item, status: 'in_progress' } });
      sse({ type: 'response.output_item.done', output_index: idx, item });
      output.push(item);
    }
    sse({ type: 'response.completed', response: { id: respId, object: 'response', status: 'completed', model, output, usage: responsesUsage(usage) } });
    if (onUsage) onUsage(responsesUsage(usage));
    try { res.end(); } catch {}
  };

  cres.on('data', chunk => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { finish(); return; }
      let data;
      try { data = JSON.parse(payload); } catch { continue; }
      if (data.usage) usage = data.usage;
      const delta = ((data.choices || [])[0] || {}).delta;
      if (!delta) continue;
      if (delta.content) {
        ensureItem();
        text += delta.content;
        sse({ type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: delta.content });
      }
      for (const tc of (Array.isArray(delta.tool_calls) ? delta.tool_calls : [])) {
        const idx = tc.index ?? 0;
        const acc = toolCalls.get(idx) || { id: '', name: '', args: '' };
        if (tc.id) acc.id = tc.id;
        if (tc.function && tc.function.name) acc.name = tc.function.name;
        if (tc.function && tc.function.arguments) acc.args += tc.function.arguments;
        toolCalls.set(idx, acc);
      }
    }
  });
  cres.on('end', finish);
  cres.on('error', finish);
}

// 导出面按"真有外部消费者"定,不是照搬 bloc 里的全部函数:
//   responsesToChat / chatJsonToResponses / streamChatAsResponses / emitResponsesSse
//        由 mixrouter.js 的 proxyHandler 调用
//   chatToolChoice / extractUsageOpenAI / lastNum
//        除 mixrouter.js 外还被 test/codex.test.js 直接调用
//   chatImagePart / responsesUsage / itemToChatMessages / randId
//        只被本模块内部使用,不导出(导出面越小越好)
module.exports = {
  responsesToChat, chatJsonToResponses, streamChatAsResponses, emitResponsesSse,
  chatToolChoice, extractUsageOpenAI, lastNum,
};
