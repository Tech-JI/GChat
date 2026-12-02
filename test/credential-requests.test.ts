import test from 'node:test';
import assert from 'node:assert/strict';
import { CredentialRequests } from '../src/credential-requests.ts';

test('browser credential requests require operator approval, expire, and are one-use', () => {
  let now = 1000;
  const requests = new CredentialRequests(() => now);
  const a = requests.request(), b = requests.request();
  assert.equal(requests.status(a.id, a.token).state, 'pending');
  assert.throws(() => requests.consume(a.id, a.token));
  assert.equal(requests.status(a.id, b.token).state, 'expired');
  assert.ok(requests.list().every(entry => !('token' in entry)));
  requests.decide(a.id, 'approved');
  assert.throws(() => requests.decide(a.id, 'denied'));
  requests.consume(a.id, a.token);
  assert.throws(() => requests.consume(a.id, a.token));
  requests.decide(b.id, 'denied');
  assert.equal(requests.status(b.id, b.token).state, 'denied');
  assert.throws(() => requests.consume(b.id, b.token));
  const c = requests.request(); now = c.expiresAt;
  assert.equal(requests.status(c.id, c.token).state, 'expired');
  assert.throws(() => requests.decide(c.id, 'approved'));
  assert.equal(new CredentialRequests().status(c.id, c.token).state, 'expired');
});
