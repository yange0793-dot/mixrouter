'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createConsoleClient } = require('../lib/cli/console-client');

test('CLI transport preserves split UTF-8, status, structured errors and per-request timeout', async t => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/wait') return;
    if (req.url === '/conflict') { res.writeHead(409); res.end('{"error":"version conflict"}'); return; }
    if (req.url === '/bad') { res.end('not json'); return; }
    const data = Buffer.from('{"name":"渠道"}'), cut = data.indexOf(Buffer.from('渠')) + 1;
    res.write(data.subarray(0, cut)); setImmediate(() => res.end(data.subarray(cut)));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.closeAllConnections(); return new Promise(resolve => srv.close(resolve)); });
  const client = createConsoleClient(srv.address().port);
  assert.deepEqual(await client.api('/utf8'), { name: '渠道' });
  assert.deepEqual(await client.request('PUT', '/conflict', {}), {status: 409, data: {error:'version conflict'}});
  await assert.rejects(client.apiPost('/conflict'), /version conflict/);
  await assert.rejects(client.api('/bad'), SyntaxError);
  assert.deepEqual(await client.request('GET', '/bad'), {status: 200, data: {}});
  await assert.rejects(client.request('GET', '/wait', undefined, 30), /30ms/);
});
