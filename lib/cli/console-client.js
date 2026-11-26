'use strict';
const http = require('node:http');

function createConsoleClient(port) {
  function read(method, path, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ hostname: '127.0.0.1', port, method, path,
        headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('aborted', () => reject(new Error('控制台在收完响应前中断了连接')));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      if (timeoutMs > 0) {
        const timer = setTimeout(() => req.destroy(new Error(`等待控制台响应超过 ${timeoutMs}ms`)), timeoutMs);
        req.once('close', () => clearTimeout(timer));
      }
      req.end(data);
    });
  }

  // Preserve the status even when an error response is not JSON.
  async function request(method, path, body, timeoutMs) {
    const { status, text } = await read(method, path, body, timeoutMs);
    let data;
    try { data = JSON.parse(text); } catch { data = {}; }
    return { status, data };
  }
  return { request,
    api: async path => JSON.parse((await read('GET', path)).text),
    async apiPost(path, body = {}) {
      const { status, data } = await request('POST', path, body);
      if (status >= 400) throw new Error(data?.error || `HTTP ${status}`);
      return data;
    },
  };
}

module.exports = { createConsoleClient };
