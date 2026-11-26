'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { anthropicToGemini, geminiToAnthropic, geminiErrorOf, relayGeminiStream } = require('../lib/wire-gemini');
const { memorySink, collectAnthropicMessage } = require('../lib/wire-responses');

const result = (parts, finishReason = 'STOP') => ({
  candidates: [{ content: { role: 'model', parts }, finishReason }],
  modelVersion: 'gemini-4-neon',
  usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 12 },
});
const toolParts = [
  { functionCall: { id: 'google-call-1', name: 'Read', args: { file_path: '/tmp/one' } }, thoughtSignature: 'secret-signature+/=' },
  { functionCall: { id: 'google-call-2', name: 'Read', args: { file_path: '/tmp/two' } } },
];

test('malformed collection fields do not throw during Gemini request conversion', () => {
  for (const field of ['system', 'messages', 'tools']) {
    for (const value of [42, true, {}]) {
      assert.doesNotThrow(() => anthropicToGemini({ [field]: value }));
    }
  }
});

test('parallel and sequential tool histories preserve original signatures and IDs without process state', () => {
  const first = geminiToAnthropic(result(toolParts), 'gemini-4-neon');
  const nextPart = { functionCall: { name: 'Write', args: { file_path: '/tmp/out', content: 'ok' } }, thoughtSignature: 'second-signature' };
  const second = geminiToAnthropic(result([nextPart]), 'gemini-4-neon');
  const messages = [
    { role: 'user', content: 'Read both files and write a summary.' }, first,
    { role: 'user', content: first.content.map((b, i) => ({ type: 'tool_result', tool_use_id: b.id, content: String(i) })) },
    second,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: second.content[0].id, content: 'saved' }] },
  ];
  const converted = anthropicToGemini({ messages });
  assert.deepEqual(converted.contents[1].parts, toolParts);
  assert.deepEqual(converted.contents[3].parts, [nextPart]);
  assert.deepEqual(converted.contents[2].parts.map(p => p.functionResponse), [
    { id: 'google-call-1', name: 'Read', response: { output: '0' } },
    { id: 'google-call-2', name: 'Read', response: { output: '1' } },
  ]);
  assert.equal(first.stop_reason, 'tool_use');
  assert.deepEqual(first.usage, { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 20 });
});

test('thinking and text part signatures survive message round trip', () => {
  const parts = [
    { text: 'thinking', thought: true, thoughtSignature: 'thought-signature' },
    { text: 'answer', thoughtSignature: 'text-signature' },
    { text: '', thoughtSignature: 'empty-signature' },
  ];
  const message = geminiToAnthropic(result(parts), 'gemini-4-neon');
  assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, parts);
  assert.deepEqual(anthropicToGemini({
    messages: message.content.map(block => ({ role: 'assistant', content: [block] })),
  }).contents[0].parts, parts);
});

test('request conversion retains system, schemas, media, tool errors and explicit tool choice', () => {
  const schema = { type: 'object', properties: { value: { anyOf: [{ type: 'string' }, { type: 'null' }] } } };
  const request = anthropicToGemini({
    system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'Read', input_schema: schema }],
    tool_choice: { type: 'tool', name: 'Read' },
    max_tokens: 4096, temperature: 0.5, stream: true,
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'external', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'external', is_error: true, content: 'missing file' }] },
    ],
  });
  assert.deepEqual(request.systemInstruction, { parts: [{ text: 'system' }] });
  assert.deepEqual(request.tools[0].functionDeclarations[0].parametersJsonSchema, schema);
  assert.deepEqual(request.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] } });
  assert.deepEqual(request.contents[0].parts[0], { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } });
  assert.deepEqual(request.contents[2].parts[0], { functionResponse: { name: 'Read', response: { error: 'missing file' } } });
  assert.deepEqual(request.generationConfig, { maxOutputTokens: 4096, temperature: 0.5 });
  assert.equal(request.stream, undefined);
  assert.equal(request.model, undefined);
});

test('fragmented UTF-8 SSE preserves tools, signatures, usage and the explicit terminal', async () => {
  const json = result([{ text: '中文思考', thought: true, thoughtSignature: 'thought' }, ...toolParts]);
  const bytes = Buffer.from(`data: ${JSON.stringify(json)}\r\n\r\n`);
  const up = Readable.from(Array.from(bytes, b => Buffer.from([b])));
  up.statusCode = 200;
  const sink = memorySink();
  const reported = [];
  const relayed = await relayGeminiStream(up, sink.res, 'gemini-4-neon', { onUpstreamModel: value => reported.push(value) });
  const message = collectAnthropicMessage(sink.text());
  assert.equal(relayed.aborted, false);
  assert.deepEqual(relayed.usage, { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 20 });
  assert.deepEqual(reported, ['gemini-4-neon']);
  assert.equal(message.content[0].thinking, '中文思考');
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(anthropicToGemini({ messages: [message] }).contents[0].parts, json.candidates[0].content.parts);
});

test('HTTP 200 empty streams and incomplete streams do not manufacture a successful message', async () => {
  for (const text of ['', `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}\n\n`]) {
    const up = Readable.from([Buffer.from(text)]);
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini-4-neon');
    assert.equal(relayed.aborted, true);
    assert.doesNotMatch(sink.text(), /event: message_stop/);
    assert.match(sink.text(), /event: error/);
  }
});

test('malformed Gemini stream collections settle with an error instead of throwing from data listeners', async () => {
  for (const json of [null, [], { candidates: {} }, { candidates: [null] },
    { candidates: [{ content: { parts: {} } }] }, { candidates: [{ content: { parts: [null] } }] }]) {
    assert.ok(geminiErrorOf(json, { partial: true }));
    const up = Readable.from([Buffer.from(`data: ${JSON.stringify(json)}\n\n`)]);
    up.statusCode = 200;
    const sink = memorySink();
    const relayed = await relayGeminiStream(up, sink.res, 'gemini');
    assert.equal(relayed.aborted, true);
    assert.match(sink.text(), /event: error/);
    assert.doesNotMatch(sink.text(), /event: message_stop/);
  }
});

test('blocked, malformed-tool and missing-terminal responses fail; token exhaustion stays max_tokens', () => {
  assert.match(geminiErrorOf({ promptFeedback: { blockReason: 'SAFETY' } }).message, /SAFETY/);
  assert.match(geminiErrorOf(result([], 'MALFORMED_FUNCTION_CALL')).message, /MALFORMED_FUNCTION_CALL/);
  assert.ok(geminiErrorOf(result([{ functionCall: { name: 'Bash', args: 'broken' } }])));
  assert.ok(geminiErrorOf({ candidates: [] }));
  assert.equal(geminiToAnthropic(result([{ text: 'partial' }], 'MAX_TOKENS'), 'gemini').stop_reason, 'max_tokens');
});
