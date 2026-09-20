'use strict';
// 请求体:深度守卫 + 两个入口(代理入口、控制台写接口)共用的读体。
//
// 为什么要有这个模块:这两套读体原来是**各写一份**的——proxyHandler 里那段在入口处先扫
// 深度、再 JSON.parse,apiHandler 的 readBody/readObject 另写一遍同样的三件事。两份的形状
// 还不一样:一份超限时排空再回 413,另一份直接 req.destroy() 回一个新 Error('too large')。
// 差异要在,但"深度先于 parse""非对象一律拒"这些判据不该各存一份。

// JSON 嵌套深度上限。V8 的 JSON.parse 是按嵌套深度递归的,叠得太深会抛
// RangeError: Maximum call stack size exceeded —— 而这一抛发生在请求处理中途,
// 客户端拿不到任何响应(干等到自己的超时),日志里一行都留不下。
// 这不是纸上谈兵:171KB 的请求体配 5000 层嵌套就能稳定复现,任何脚本化客户端都造得出来。
// 真实的 Claude 请求嵌套不过十几层,256 给得极宽裕。
const MAX_JSON_DEPTH = 256;

// 只扫结构、不建对象;遇到深度越界就返回 false(调用方按"请求体不合法"处理)。
// 字符串状态机是必须的:JSON 里带引号的括号(代码、正则)不能被当成结构。
// 越界即返回,所以扫描量天然被深度上界夹住,不需要额外的字节预算。
function jsonDepthOk(text) {
  let depth = 0, inStr = false, esc = false;
  const s = String(text === undefined || text === null ? '' : text);
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true;          // 反斜杠
      else if (c === 34) inStr = false;       // 双引号
      continue;
    }
    if (c === 34) inStr = true;
    else if (c === 123 || c === 91) { if (++depth > MAX_JSON_DEPTH) return false; }  // { [
    else if (c === 125 || c === 93) depth--;                                          // } ]
  }
  return true;
}

// 代理入口的读体:先把整包收进内存,再**深度先于 parse**。返回 { text, tooLarge, depthExceeded }
// 之外还可能带 error(客户端连接层面的错误)。
// 超限时不在这里回话:响应要用哪种协议的错误体由调用方(它才知道端点是 Anthropic 还是
// OpenAI 形状)决定,连排空多久也是调用方的事。这里只把事实报清楚。
function collectBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    let settled = false;
    const done = value => { if (settled) return; settled = true; resolve(value); };
    req.on('data', c => { chunks.push(c); });
    req.on('end', () => done({ text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', e => done({ error: e }));
  });
}

// 控制台写接口的读体:带上限。超限时**销毁请求**并把原因交给调用方(它回 400/413),
// 与代理入口的"排空再回 413"不同——控制台是本机页面调用的,不值得为它排空。
function readBodyLimited(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > limit) { req.destroy(); reject(new Error('too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 把一段请求体文本变成对象。两种"不合法"给两句话:深度越界与 JSON 语法错是**不同**的事,
// 混成一句"请求体不是合法 JSON"会让 5000 层嵌套的请求看起来像客户端拼错了 JSON。
// 错误对象由 invalid 造(它决定 statusCode),这里不自己拼 Error。
function parseJsonBody(raw, opts = {}) {
  const invalid = opts.invalid;
  if (typeof invalid !== 'function') throw new TypeError('parseJsonBody 需要 invalid 构造器');
  if (!jsonDepthOk(raw))
    throw invalid(`请求体嵌套层数超过 ${MAX_JSON_DEPTH} 层${opts.proxy ? ',拒绝解析' : ''}`);
  let body;
  try { body = JSON.parse(raw); }
  catch { throw invalid('请求体不是合法 JSON'); }
  const isObject = opts.isObject;
  if (typeof isObject === 'function' && !isObject(body)) throw invalid('请求体必须是 JSON 对象');
  return body;
}

// 控制台写接口的完整读体:空体按 {} 处理(与 readClientConfig 的"空 ≠ 坏"同一条语义)
async function readObject(req, opts = {}) {
  const raw = (await readBodyLimited(req, opts.limit)) || '{}';
  return parseJsonBody(raw, { invalid: opts.invalid, isObject: opts.isObject });
}

module.exports = { MAX_JSON_DEPTH, jsonDepthOk, collectBody, readBodyLimited, parseJsonBody, readObject };
