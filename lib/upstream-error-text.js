'use strict';
// 只提取上游错误原因;直通与转换线各自决定截断、空白及客户端错误形状。
function upstreamErrorText(text) {
  try {
    const payload = JSON.parse(text);
    const error = payload.error;
    return (error && (error.message || (typeof error === 'string' ? error : JSON.stringify(error)))) || payload.message || text;
  } catch { return text; }
}

module.exports = { upstreamErrorText };
