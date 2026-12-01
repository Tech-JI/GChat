import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExpirationQueue, GoToSocialExpiration, expireDue } from '../src/expiration.ts';
import { randomId } from '../src/protocol.ts';

const origin = 'http://127.0.0.1:8080';
const accountId = '01J00000000000000000000000';
function fixture(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-expiration-'));
  const path = join(directory, 'queue.db');
  const queue = new ExpirationQueue(path);
  t.after(() => { queue.close(); rmSync(directory, { recursive: true, force: true }); });
  const personaId = randomId();
  queue.schedule({ personaId, origin, expiresAt: 1000 });
  return { directory, path, queue, personaId };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test('durable queue scopes jobs by origin, skips future dates, and persists completion', t => {
  const { queue, path, personaId } = fixture(t);
  assert.equal(queue.due(origin, 999).length, 0);
  assert.equal(queue.due('https://other.example', 1000).length, 0);
  const reopened = new ExpirationQueue(path);
  const [job] = reopened.due(origin, 1000);
  assert.equal(job.personaId, personaId);
  reopened.bind(job, accountId);
  assert.equal(queue.due(origin, 1000)[0].accountId, accountId);
  reopened.complete(job, 1001);
  reopened.close();
  assert.equal(queue.due(origin, 1002).length, 0);
});

test('persona and expiration job commit atomically and reload with immutable dates', t => {
  const { queue, path } = fixture(t);
  const publicKey = randomId();
  const persona = { id: randomId(), publicKey, expiresAt: 9000 };
  queue.createPersona(persona, origin);
  const expected = { id: persona.id, publicKey, expiresAt: 9000 };
  assert.deepEqual(JSON.parse(JSON.stringify(queue.loadPersonas())), [expected]);
  assert.ok(queue.due(origin, 9000).some(job => job.personaId === persona.id && job.expiresAt === 9000));
  assert.throws(() => queue.createPersona({ ...persona, id: randomId() }, origin));
  const reopened = new ExpirationQueue(path);
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.loadPersonas())), [persona]);
  assert.equal(reopened.due(origin, 9000).filter(job => job.personaId === persona.id).length, 1);
  reopened.close();
});

test('persona revocation removes all account artifacts but preserves other principals and absolute expiries', async t => {
  const { queue, path } = fixture(t);
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const models = ['Session', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken'];
  for (const model of models) {
    const adapter = queue.oidcAdapter(model);
    await adapter.upsert('persona-a', { accountId: 'persona-a', exp: expires }, 3600);
    await adapter.upsert('persona-b', { accountId: 'persona-b', exp: expires }, 3600);
  }
  queue.revokePersona('persona-a');
  for (const model of models) {
    const adapter = queue.oidcAdapter(model);
    assert.equal(await adapter.find('persona-a'), undefined);
    assert.equal((await adapter.find('persona-b'))?.accountId, 'persona-b');
  }
  const reopened = new ExpirationQueue(path);
  const adapter = reopened.oidcAdapter('AuthorizationCode');
  const storedExpiry = Math.floor(Date.now() / 1000) + 7200;
  await adapter.upsert('expiry', { accountId: 'persona-b', exp: storedExpiry }, 3600);
  reopened.close();
  const again = new ExpirationQueue(path);
  const persisted = await again.oidcAdapter('AuthorizationCode').find('expiry');
  assert.ok(persisted);
  assert.equal(persisted.exp, storedExpiry);
  again.close();
});

test('account-bound provider artifacts fail closed on lookup and write after expiry', async t => {
  const { queue, path } = fixture(t);
  const expiry = Date.now() + 10_000;
  let now = expiry - 1;
  const eligible = (id: string) => id === 'persona-b' || (id === 'persona-a' && now < expiry);
  const models = ['Session', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken'];
  for (const model of models) {
    const adapter = queue.oidcAdapter(model, eligible);
    await adapter.upsert(`a-${model}`, { accountId: 'persona-a', uid: `uid-${model}`,
      userCode: `user-${model}`, exp: Math.floor(expiry / 1000) + 3600 });
    await adapter.upsert(`b-${model}`, { accountId: 'persona-b', exp: Math.floor(expiry / 1000) + 3600 });
    assert.equal((await adapter.find(`a-${model}`))?.accountId, 'persona-a');
    assert.equal((await adapter.findByUid(`uid-${model}`))?.accountId, 'persona-a');
    assert.equal((await adapter.findByUserCode(`user-${model}`))?.accountId, 'persona-a');
  }
  const reopened = new ExpirationQueue(path);
  t.after(() => reopened.close());
  now = expiry;
  const code = reopened.oidcAdapter('AuthorizationCode', eligible);
  assert.equal(await code.findByUid('uid-AuthorizationCode'), undefined);
  assert.equal(await code.findByUserCode('user-AuthorizationCode'), undefined);
  assert.equal(await code.find('a-AuthorizationCode'), undefined);
  for (const model of models) {
    const adapter = reopened.oidcAdapter(model, eligible);
    assert.equal(await adapter.find(`a-${model}`), undefined);
    assert.equal((await adapter.find(`b-${model}`))?.accountId, 'persona-b');
    await assert.rejects(adapter.upsert(`new-${model}`, { accountId: 'persona-a' }), /not eligible/);
    assert.equal(await adapter.find(`new-${model}`), undefined);
  }
});

test('adapter finds payload records by indexes and rejects consume replay', async t => {
  const { queue, path } = fixture(t);
  const adapter = queue.oidcAdapter('AuthorizationCode');
  await adapter.upsert('code', { uid: 'interaction-uid', userCode: 'user-code', grantId: 'grant-a' }, 60);
  assert.equal((await adapter.findByUid('interaction-uid'))?.uid, 'interaction-uid');
  assert.equal((await adapter.findByUserCode('user-code'))?.uid, 'interaction-uid');
  await adapter.consume('code');
  assert.ok((await adapter.find('code'))?.consumed);
  await assert.rejects(adapter.consume('code'));
  await adapter.revokeByGrantId('grant-a');
  assert.equal(await adapter.find('code'), undefined);
  await adapter.upsert('destroy-me', { uid: 'another-uid' }, 60);
  await adapter.destroy('destroy-me');
  assert.equal(await adapter.find('destroy-me'), undefined);
});

test('missing accounts stay pending for late provisioning; async actions need confirmation', async t => {
  const { queue, personaId } = fixture(t);
  let exists = false; let suspended = false; let submissions = 0;
  const calls: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input); calls.push(url);
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer worker-secret');
    assert.equal(init?.redirect, 'error');
    if (url.endsWith('/action')) {
      submissions++;
      assert.equal((init!.body as FormData).get('type'), 'suspend');
      return json({ action_id: 'pending' });
    }
    const account = { id: accountId, domain: null, email: suspended ? '' : `${personaId}@personas.invalid`, suspended };
    return json(url.includes('?') ? (exists ? [account] : []) : account);
  };
  const adapter = new GoToSocialExpiration(origin, 'worker-secret', request);
  assert.deepEqual(await expireDue(queue, adapter, 1000), { completed: 0, pending: 1, failed: 0 });
  assert.equal(submissions, 0);
  assert.equal(queue.due(origin, 1999).length, 0);
  exists = true;
  await expireDue(queue, adapter, 2000);
  assert.equal(submissions, 1);
  assert.equal(queue.due(origin, 4000)[0].accountId, accountId);
  suspended = true;
  assert.equal((await expireDue(queue, adapter, 4000)).completed, 1);
  const count = calls.length;
  await expireDue(queue, adapter, 99999);
  assert.equal(calls.length, count);
  assert.equal(submissions, 1);
});

test('API failures retry with backoff without stopping other jobs', async t => {
  const { queue } = fixture(t);
  queue.schedule({ personaId: randomId(), origin, expiresAt: 1000 });
  const adapter = new GoToSocialExpiration(origin, 'token', async () => json({ error: 'unavailable' }, 503));
  const result = await expireDue(queue, adapter, 1000);
  assert.equal(result.failed, 2);
  assert.equal(queue.due(origin, 1500).length, 0);
  assert.equal(queue.due(origin, 2000).length, 2);
  assert.ok(queue.due(origin, 2000).every(job => job.attempts === 1));
});

test('ambiguous or changed identity mappings never trigger suspension', async t => {
  const { queue, personaId } = fixture(t);
  let submissions = 0;
  const account = { id: accountId, domain: null, email: `${personaId}@personas.invalid`, suspended: false };
  const adapter = new GoToSocialExpiration(origin, 'token', async (_input, init) => {
    if (init?.method === 'POST') submissions++;
    return json([account, account]);
  });
  assert.equal((await expireDue(queue, adapter, 1000)).failed, 1);
  const [job] = queue.due(origin, 2000);
  queue.bind(job, accountId);
  const changed = new GoToSocialExpiration(origin, 'token', async (_input, init) => {
    if (init?.method === 'POST') submissions++;
    return json({ ...account, email: 'another@personas.invalid' });
  });
  assert.equal((await expireDue(queue, changed, 2000)).failed, 1);
  assert.equal(submissions, 0);
});

test('adapter rejects credential-bearing URLs and non-loopback plaintext', () => {
  for (const value of ['http://example.com', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com?query']) {
    assert.throws(() => new GoToSocialExpiration(value, 'token'));
  }
});
