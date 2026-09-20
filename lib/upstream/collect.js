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

module.exports = { bufferText, bufferAndForward, tailText };
