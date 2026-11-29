'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyProxyRequest, upstreamPathOf } = require('../lib/routing/endpoints');
const { sessionIdentity, sessionKeyOf } = require('../lib/session/identity');
const { canBindSession } = require('../lib/routing/session-binding');

test('Pi endpoints retain Claude protocol and strip the client prefix from upstream paths', () => {
  for (const [suffix, kind] of [['messages', 'messages'], ['messages/count_tokens', 'count_tokens']]) {
    for (const tail of ['', '/', '?beta=true', '/?beta=true']) {
      const ep = classifyProxyRequest({ url: `/pi/v1/${suffix}${tail}` });
      assert.equal(ep.client, 'pi');
      assert.equal(ep.app, 'claude');
      assert.equal(ep.kind, kind);
      assert.equal(upstreamPathOf('anthropic', ep), `/v1/${suffix}`);
      assert.equal(upstreamPathOf('chat', ep), '/v1/chat/completions');
      assert.equal(upstreamPathOf('responses', ep), '/v1/responses');
    }
    assert.equal(classifyProxyRequest({ url: `/v1/${suffix}` }).client, undefined);
  }
  for (const url of ['/pi/messages', '/pi/v1/responses', '/pi/v1/messages/extra', '/piano/v1/messages']) {
    assert.equal(classifyProxyRequest({ url }), null);
  }
});

test('Pi metadata stays stable across request IDs and remains bindable in the Claude group', () => {
  const id = '12345678-1234-4321-8765-123456789abc';
  for (const user_id of [id, JSON.stringify({ session_id: id })]) {
    const body = { metadata: { user_id } };
    const first = sessionIdentity({ headers: { 'x-client-request-id': 'request-one' } }, body, 'pi');
    const next = sessionIdentity({ headers: { 'x-client-request-id': 'request-two' } }, body, 'pi');
    assert.deepEqual(first, { key: `cc:pi:${id}`, kind: 'metadata' });
    assert.deepEqual(next, first);
    assert.notEqual(first.key, sessionIdentity({}, body, 'claude').key);
    assert.equal(sessionKeyOf(first.key), 'pi:12345678');
    assert.equal(canBindSession(first.key, 'claude'), true);
  }
});

test('Pi accepts stable session headers, ignores request IDs and isolates fingerprints and anonymous calls', () => {
  for (const header of ['x-claude-code-session-id', 'x-session-id', 'x-session-affinity', 'session-id']) {
    assert.deepEqual(sessionIdentity({ headers: { [header]: 'stable-id', 'x-client-request-id': 'request-id' } },
      { metadata: { user_id: 'metadata-id' } }, 'pi'), { key: 'cc:pi:stable-id', kind: 'header' });
  }
  for (const body of [{}, { system: 'same system', messages: [{ role: 'user', content: 'same prompt' }] }]) {
    const first = sessionIdentity({ headers: { 'x-client-request-id': 'request-one' } }, body, 'pi');
    const next = sessionIdentity({ headers: { 'x-client-request-id': 'request-two' } }, body, 'pi');
    assert.deepEqual(first, next);
    assert.notEqual(first.key, sessionIdentity({}, body, 'claude').key);
    assert.notEqual(sessionKeyOf(first.key), sessionKeyOf(sessionIdentity({}, body, 'claude').key));
    assert.equal(canBindSession(first.key, 'claude'), false);
  }
});
