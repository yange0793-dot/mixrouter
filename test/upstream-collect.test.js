'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { headTailUsage } = require('../lib/upstream/collect');
const { extractUsageOpenAI } = require('../lib/wire-openai-bridge');

function sample(chunks, opts) {
  const upstream = new EventEmitter();
  const written = [];
  let text, calls = 0;
  headTailUsage(upstream, { write: c => written.push(c) }, value => { text = value; calls++; }, opts);
  for (const chunk of chunks) upstream.emit('data', chunk);
  upstream.emit('end');
  assert.equal(calls, 1);
  assert.equal(written.length, chunks.length);
  for (let i = 0; i < chunks.length; i++) assert.strictEqual(written[i], chunks[i], '透传必须保留原始 Buffer');
  return text;
}

// 合法 SSE:头部注释补齐 head,JSON 的 padding 占据被丢弃的中段,尾部注释补齐 tail。
// 两段之间只有日志采样会删掉内容,客户端拿到的 JSON 仍完整。
function separated(headEnd, middleEnd, tailStart, size = 64) {
  const head = ':' + 'h'.repeat(size - headEnd.length - 2) + '\n' + headEnd;
  const middle = middleEnd.replace('PADDING', 'x'.repeat(size * 2));
  const tail = tailStart + '\n\n:' + 't'.repeat(size - tailStart.length - 3);
  const source = head + middle + tail;
  JSON.parse(source.split('\n').find(line => line.startsWith('data: ')).slice(6));
  return Buffer.from(source);
}

for (const [name, head, middle, tail, expected] of [
  ['数字不能跨缺口粘成更大的用量', 'data: {"usage":{"input_tokens":12', '},"padding":"PADDING","count":', '34}', 12],
  ['字段名不能跨缺口拼出来', 'data: {"usage":{"input_', 'tokens":0},"padding":"PADDING","total_', 'tokens":99}', 0],
  ['冒号和数字之间的缺口不能当成空白', 'data: {"usage":{"input_tokens":', '0},"padding":"PADDING","count":', ' 99}', 0],
]) {
  test(`headTailUsage:${name}`, () => {
    const source = separated(head, middle, tail);
    const expectedUsage = { in: expected, out: 0, cache_read: 0 };
    assert.deepEqual(extractUsageOpenAI('responses', source.toString()), expectedUsage, '完整响应的用量作为对照');
    const text = sample([source.subarray(0, 71), source.subarray(71)], { headBytes: 64, tailBytes: 64 });
    assert.deepEqual(extractUsageOpenAI('responses', text), expectedUsage, '采样不能凭空生成 usage');
    assert.ok(text.length <= 64 + 64 + 1, '缺口标记只能增加一个字符');
  });
}

test('headTailUsage:默认 128KiB 窗口同样不能粘接用量数字', () => {
  const source = separated('data: {"usage":{"input_tokens":12', '},"padding":"PADDING","count":', '34}', 128 * 1024);
  const text = sample([source]);
  assert.deepEqual(extractUsageOpenAI('responses', text), { in: 12, out: 0, cache_read: 0 });
});

test('headTailUsage:没有丢弃内容时必须无缝拼回,包括恰好填满两个窗口', () => {
  const source = Buffer.from('data: {"usage":{"input_tokens":123,"output_tokens":45}}\n\n');
  for (const tailBytes of [source.length - 30, source.length]) {
    const text = sample([source.subarray(0, 20), source.subarray(20)], { headBytes: 30, tailBytes });
    assert.equal(text, source.toString(), '真实连续的 token 不能被缺口标记拆开');
    assert.deepEqual(extractUsageOpenAI('responses', text), { in: 123, out: 45, cache_read: 0 });
  }
});

test('headTailUsage:有缺口仍按末次 usage 取值,尾部完整字段优先', () => {
  const chunks = [
    Buffer.from('data: {"usage":{"input_tokens":1,"output_tokens":2}}\n\n'),
    Buffer.from(':' + 'x'.repeat(1024) + '\n\n'),
    Buffer.from('data: {"usage":{"input_tokens":13,"output_tokens":17}}\n\n'),
  ];
  const text = sample(chunks, { headBytes: 64, tailBytes: 64 });
  assert.deepEqual(extractUsageOpenAI('responses', text), { in: 13, out: 17, cache_read: 0 });
});
