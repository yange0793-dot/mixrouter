'use strict';
// 攒上游响应体。同一个模式在 mixrouter.js 里抄了 8 遍(5 处错误体分支 + 3 处正常体分支):
//     const parts = [];
//     cres.on('data', c => parts.push(c));
//     cres.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); ... });
// 每抄一遍就多一次"哪一问忘了 trim、哪一问忘了设上限"的机会。这里的两种攒法把差异说清楚:
//
//   bufferText  —— 全收,不收上限。用于**错误体**:它必须完整翻出来,好把上游给的原因落进
//                 requests.jsonl(线上 649 条 5xx 里 613 条 err 是空串就是这么丢的)。
//                 错误体本身很小,不需要上限。
//   tailText    —— 只留每个 chunk 的**前 n 字节**。用于**探活**:探活只要"状态码 + 一小段
//                 可读的正文",没有任何理由把一个可能很大的响应体整份收进内存。
//                 注意它按 **chunk** 计,不是按总字节计 —— 原实现就是这么写的
//                 (`if (cs.length < 64) cs.push(c)` 判的是序号),这里逐字保留,
//                 免得探活返回的 body 前 300 字与修复前不一样。

const { StringDecoder } = require('string_decoder');

// 把 cres 的响应体收全,在 end 时把 utf8 文本交给 fn。返回一个取消函数(还没 end 就放弃时用)。
function bufferText(cres, fn) {
  const parts = [];
  cres.on('data', c => parts.push(c));
  cres.on('end', () => fn(Buffer.concat(parts).toString('utf8')));
}

// 边攒边转发的直通:响应体同时要交给客户端(原样、逐块)与日志(攒全文算 usage)。
// 两个动作共用一个 data 监听,别拆成两个 —— 拆了要么攒两份内存,要么客户端拿到的分块
// 与上游发的不一致。
function bufferAndForward(cres, res, fn) {
  const parts = [];
  cres.on('data', c => { parts.push(c); res.write(c); });
  cres.on('end', () => fn(Buffer.concat(parts).toString('utf8')));
}

// 只收前 max 个 chunk。end 时给 fn(截断后的 utf8 文本)。与 bufferText 一样,error 事件
// 不由这里管——上游连接层面的失败在别处收尾。
function tailText(cres, max, fn) {
  const cs = [];
  cres.on('data', c => { if (cs.length < max) cs.push(c); });
  cres.on('end', () => fn(Buffer.concat(cs).toString('utf8')));
}

// 有界地攒"头 + 尾",给**抠 usage** 用:流式响应只透传给客户端,但日志要记用量。
//
// 为什么必须是头+尾,不能只留头部:各协议的 usage 出现的**位置**不同——
//   · Anthropic:`message_start`(**头**,常是 0)与 `message_delta`(**尾**,真值);
//   · responses:`response.completed`(**尾**);
//   · chat:末块带 usage(**尾**)。
// 原先这里只攒前 1MB(`if (acc.length < 1024*1024) acc += ...`),长回答一旦越过 1MB,
// **末尾的 usage 永远进不了 acc** —— 日志就记成 in=0/out=0。实测复现:1.54MB 的 SSE,
// 上游在末尾明确报了 in=12345/out=6789,落盘却是两个 0。
// 这不是"少记一点":requests.jsonl 是渠道用量审计的唯一依据,长回答恰恰是最贵的那批。
//
// 内存仍然有界(两段固定上限),只是把"留哪一段"从"只有头"改成"头尾各留一段"。
// 用 StringDecoder 而不是 `c.toString('utf8')`:一个多字节字符可能横跨两个 chunk,
// 逐块 toString 会在边界上切出替换字符;decoder 会把半个字符留到下一块再拼。
function headTailUsage(cres, res, fn, opts = {}) {
  const headBytes = Number.isFinite(opts.headBytes) ? opts.headBytes : 128 * 1024;
  const tailBytes = Number.isFinite(opts.tailBytes) ? opts.tailBytes : 128 * 1024;
  const decoder = new StringDecoder('utf8');
  let head = '', tail = '';
  let truncated = false;
  cres.on('data', c => {
    res.write(c);                       // 透传永远原样、逐块,与攒样无关
    const text = decoder.write(c);
    // 头段没满:先补头段,剩下的进尾段;头段满了之后整块都进尾段。
    // 两段各自有界,合起来的上限是 headBytes + tailBytes。
    const room = headBytes - head.length;
    if (room > 0) {
      head += text.slice(0, room);
      tail += text.slice(room);
    } else {
      tail += text;
    }
    if (tail.length > tailBytes) { tail = tail.slice(tail.length - tailBytes); truncated = true; }
  });
  cres.on('end', () => {
    const last = decoder.end();
    if (last) {
      tail += last;
      if (tail.length > tailBytes) { tail = tail.slice(tail.length - tailBytes); truncated = true; }
    }
    // 只有实际丢过中段才插非空白分隔符,避免把头尾拼成原文里不存在的字段或数字。
    // 换行不够:usage 匹配允许冒号后的空白。短流仍无缝拼回,尾部完整字段仍最后匹配。
    fn(head + (truncated ? '\0' : '') + tail);
  });
}

module.exports = { bufferText, bufferAndForward, tailText, headTailUsage };
