'use strict';

const crypto = require('node:crypto');
const { AnthropicStream, SSE_BUFFER_LIMIT } = require('./wire-responses');
const { relayAnthropicStream } = require('./upstream-relay');

// Tool IDs are always echoed by Anthropic clients. Carry the original Gemini ID
// and signature there so tool continuations also work after a proxy restart.
const CALL_PREFIX = 'toolu_gm_';
const SIGNATURE_PREFIX = 'mixr_gemini_';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function decode(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  try { return JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString()); }
  catch { return null; }
}
function callId(part) {
  return CALL_PREFIX + encode({
    nonce: crypto.randomBytes(8).toString('hex'),
    ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
    ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
  });
}
const signature = (kind, value) => SIGNATURE_PREFIX + encode({ kind, signature: value });
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function mediaPart(block) {
  const source = block.source;
  if (!source) return null;
  if (source.type === 'base64' && source.data)
    return { inlineData: { mimeType: source.media_type || 'image/png', data: source.data } };
  if (source.type === 'url' && source.url)
    return { fileData: { mimeType: source.media_type || 'image/jpeg', fileUri: source.url } };
  if (source.type === 'text' && typeof source.data === 'string') return { text: source.data };
  return null;
}

function anthropicToGemini(body, { stats } = {}) {
  const out = { contents: [] };
  const system = typeof body.system === 'string' ? [{ text: body.system }]
    : (Array.isArray(body.system) ? body.system : []).filter(p => p?.type === 'text').map(p => ({ text: p.text }));
  if (system.length) out.systemInstruction = { parts: system };
  const calls = new Map();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === 'tool_use') calls.set(block.id, block);
    }
  }
  let textSignature = '';
  for (const message of messages) {
    if (!message) continue;
    const role = message.role === 'assistant' ? 'model' : 'user';
    if (role !== 'model') textSignature = '';
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    const parts = [];
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'thinking') {
        if (stats) stats.think = (stats.think || 0) + 1;
        const saved = decode(block.signature, SIGNATURE_PREFIX);
        if (saved?.kind === 'text') textSignature = saved.signature;
        else if (saved?.kind === 'empty') parts.push({ text: '', thoughtSignature: saved.signature });
        else if (saved?.kind === 'thought') {
          parts.push({ text: block.thinking || '', thought: true, thoughtSignature: saved.signature });
          if (stats) stats.reasoning = (stats.reasoning || 0) + 1;
        }
      } else if (block.type === 'text') {
        parts.push({ text: block.text || '', ...(textSignature ? { thoughtSignature: textSignature } : {}) });
        textSignature = '';
      } else if (block.type === 'image' || block.type === 'document') {
        const media = mediaPart(block);
        if (media) parts.push(media);
      } else if (block.type === 'tool_use') {
        const saved = decode(block.id, CALL_PREFIX);
        parts.push({
          functionCall: { name: block.name, args: block.input || {}, ...(saved?.id ? { id: saved.id } : {}) },
          ...(saved?.signature ? { thoughtSignature: saved.signature } : {}),
        });
      } else if (block.type === 'tool_result') {
        const call = calls.get(block.tool_use_id);
        const saved = decode(block.tool_use_id, CALL_PREFIX);
        const result = typeof block.content === 'string' ? [{ type: 'text', text: block.content }]
          : Array.isArray(block.content) ? block.content : [];
        const text = result.map(p => p?.type === 'text' ? p.text : p?.type === 'tool_reference' ? p.tool_name : '')
          .filter(Boolean).join('\n');
        const response = {
          name: call?.name || block.tool_use_id,
          ...(saved?.id ? { id: saved.id } : {}),
          response: { [block.is_error ? 'error' : 'output']: text },
        };
        const media = result.filter(p => p?.type === 'image' || p?.type === 'document').map(mediaPart).filter(Boolean);
        if (media.length) response.parts = media;
        parts.push({ functionResponse: response });
      }
    }
    if (!parts.length) continue;
    const previous = out.contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else out.contents.push({ role, parts });
  }
  const functions = (Array.isArray(body.tools) ? body.tools : []).filter(t => t?.name && t.input_schema).map(t => ({
    name: t.name, description: t.description || '',
    parametersJsonSchema: t.input_schema,
  }));
  if (functions.length) {
    out.tools = [{ functionDeclarations: functions }];
    const choice = body.tool_choice;
    if (choice) {
      out.toolConfig = { functionCallingConfig: {
        mode: choice.type === 'none' ? 'NONE' : ['any', 'tool'].includes(choice.type) ? 'ANY' : 'AUTO',
        ...(choice.type === 'tool' && choice.name ? { allowedFunctionNames: [choice.name] } : {}),
      } };
    }
  }
  const config = {};
  if (Number.isFinite(body.max_tokens)) config.maxOutputTokens = body.max_tokens;
  if (Number.isFinite(body.temperature)) config.temperature = body.temperature;
  if (Number.isFinite(body.top_p)) config.topP = body.top_p;
  if (Number.isFinite(body.top_k)) config.topK = body.top_k;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) config.stopSequences = body.stop_sequences;
  if (body.output_config?.format?.type === 'json_schema') {
    config.responseMimeType = 'application/json';
    config.responseJsonSchema = body.output_config.format.schema;
  }
  if (Object.keys(config).length) out.generationConfig = config;
  return out;
}

function usageOf(usage = {}) {
  if (!isObject(usage)) usage = {};
  const cached = Number(usage.cachedContentTokenCount) || 0;
  return {
    input_tokens: Math.max(0, (Number(usage.promptTokenCount) || 0) - cached),
    output_tokens: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0),
    ...(cached ? { cache_read_input_tokens: cached } : {}),
  };
}

function geminiErrorOf(json, { partial = false } = {}) {
  if (!isObject(json) || (json.candidates !== undefined && !Array.isArray(json.candidates)))
    return { type: 'api_error', message: 'Gemini returned malformed response candidates' };
  if (json?.error) return { type: 'api_error', message: json.error.message || String(json.error) };
  if (json?.promptFeedback?.blockReason)
    return { type: 'api_error', message: `Gemini blocked prompt: ${json.promptFeedback.blockReason}` };
  const candidate = json?.candidates?.[0];
  if (json.candidates?.length && (!isObject(candidate)
    || (candidate.content !== undefined && !isObject(candidate.content))
    || (candidate.content?.parts !== undefined && !Array.isArray(candidate.content.parts))))
    return { type: 'api_error', message: 'Gemini returned malformed response content' };
  const reason = candidate?.finishReason;
  if (reason && !['STOP', 'MAX_TOKENS'].includes(reason))
    return { type: 'api_error', message: `Gemini ${reason}${candidate.finishMessage ? ': ' + candidate.finishMessage : ''}` };
  for (const part of candidate?.content?.parts || []) {
    if (!isObject(part))
      return { type: 'api_error', message: 'Gemini returned malformed response part' };
    if (part.functionCall && (!part.functionCall.name || !isObject(part.functionCall.args ?? {})))
      return { type: 'api_error', message: 'Gemini returned invalid function call arguments' };
  }
  if (!partial && !reason) return { type: 'api_error', message: 'Gemini response has no finishReason' };
  return null;
}

function blocksOf(part) {
  if (part.functionCall) return [{ type: 'tool_use', id: callId(part), name: part.functionCall.name, input: part.functionCall.args || {} }];
  if (part.thought) return [{
    type: 'thinking', thinking: part.text || '',
    signature: part.thoughtSignature ? signature('thought', part.thoughtSignature) : '',
  }];
  const blocks = [];
  if (part.thoughtSignature) blocks.push({
    type: 'thinking', thinking: '',
    signature: signature(part.text ? 'text' : 'empty', part.thoughtSignature),
  });
  if (typeof part.text === 'string' && part.text) blocks.push({ type: 'text', text: part.text });
  return blocks;
}

function geminiToAnthropic(json, model) {
  const candidate = json.candidates?.[0] || {};
  const content = (candidate.content?.parts || []).flatMap(blocksOf);
  return {
    id: `msg_${crypto.randomBytes(12).toString('hex')}`, type: 'message', role: 'assistant',
    model: json.modelVersion || model, content,
    stop_reason: candidate.finishReason === 'MAX_TOKENS' ? 'max_tokens'
      : content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
    stop_sequence: null, usage: usageOf(json.usageMetadata),
  };
}

// Gemini emits complete function-call objects. Keep their signatures with each
// call; parallel calls may have a signature on only the first part.
function relayGeminiStream(upRes, res, model, options = {}) {
  let conv, buffer = '', serial = 0;
  const emit = block => {
    const key = `g${serial++}`;
    if (block.type === 'tool_use') {
      const tool = conv.toolState(key);
      tool.id = block.id; tool.name = block.name; tool.args = JSON.stringify(block.input);
      conv.emitTool(key);
    } else if (block.type === 'thinking') {
      conv.openBlock(key, 'thinking');
      if (block.thinking) conv.send('content_block_delta', {
        type: 'content_block_delta', index: conv.index, delta: { type: 'thinking_delta', thinking: block.thinking },
      });
      conv.send('content_block_delta', {
        type: 'content_block_delta', index: conv.index, delta: { type: 'signature_delta', signature: block.signature },
      });
      conv.closeBlock();
    } else {
      conv.textBlock(key);
      conv.send('content_block_delta', {
        type: 'content_block_delta', index: conv.index, delta: { type: 'text_delta', text: block.text },
      });
      conv.closeBlock();
    }
    conv.maybeCommit();
  };
  const handle = frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let json;
    try { json = JSON.parse(data); }
    catch { conv.abort('Gemini returned malformed SSE JSON'); return; }
    const error = geminiErrorOf(json, { partial: true });
    if (error) { conv.finishTerminal('failed', { message: error.message }); return; }
    if (json.modelVersion) conv.reportModel(json.modelVersion);
    if (json.usageMetadata) conv.usage = json.usageMetadata;
    const candidate = json.candidates?.[0];
    for (const part of candidate?.content?.parts || []) for (const block of blocksOf(part)) emit(block);
    if (candidate?.finishReason) conv.finishTerminal(candidate.finishReason === 'MAX_TOKENS' ? 'incomplete' : 'completed', {
      reason: candidate.finishReason === 'MAX_TOKENS' ? 'max_output_tokens' : '',
    });
  };
  return relayAnthropicStream(upRes, res, model, {
    ...options, toUsage: usageOf,
    terminalError: raw => {
      try { return geminiErrorOf(JSON.parse(raw), { partial: true })?.message || null; }
      catch { return null; }
    },
    makeStream: (target, name, hooks) => {
      // Signed Gemini calls must be replayed with their original arguments.
      conv = new AnthropicStream(target, name, { ...hooks, usageOf, onUpstreamModel: options.onUpstreamModel });
      return conv;
    },
    onText: (_, text) => {
      buffer += text;
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handle(frame);
        if (conv.finished) return;
      }
      if (buffer.length > SSE_BUFFER_LIMIT) conv.abort('Gemini SSE frame exceeds buffer limit');
    },
    onEnd: () => {
      if (buffer.trim()) handle(buffer);
      if (!conv.finished) conv.abort('Gemini stream ended without finishReason');
    },
  });
}

module.exports = { anthropicToGemini, geminiToAnthropic, geminiErrorOf, relayGeminiStream, usageOf };
