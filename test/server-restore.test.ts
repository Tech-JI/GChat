import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ExpirationQueue, GoToSocialExpiration, expireDue } from '../src/expiration.ts';
import { prepareServerRestore } from '../src/server-restore.ts';
import { randomId } from '../src/protocol.ts';

const origin = 'http://127.0.0.1:8080';
function fixture(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-restore-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'auth.db');
  return { directory, path };
}

test('snapshot rollback clears every provider model, preserves identities and reconciles completed jobs', async t => {
  const { directory, path } = fixture(t);
  const persona = { id: randomId(), publicKey: randomId(), expiresAt: Date.now() - 1000 };
  const active = { id: randomId(), publicKey: randomId(), expiresAt: Date.now() + 60_000 };
  let queue = new ExpirationQueue(path);
  queue.createPersona(persona, origin);
  queue.createPersona(active, origin);
  const [job] = queue.due(origin, Date.now());
  const accountId = '01J00000000000000000000000';
  queue.bind(job, accountId);
  queue.complete(job, Date.now());
  const models = ['AuthorizationCode', 'Session', 'Grant', 'AccessToken', 'RefreshToken', 'Interaction', 'FutureModel'];
  for (const model of models) {
    await queue.oidcAdapter(model).upsert('old', { accountId: active.id, uid: 'old-uid' }, 3600);
    await queue.oidcAdapter(model).upsert('unbound', { uid: 'unbound-uid' }, 3600);
  }
  queue.close();
  const snapshot = join(directory, 'snapshot.db');
  copyFileSync(path, snapshot);
  queue = new ExpirationQueue(path);
  await queue.oidcAdapter('AuthorizationCode').consume('old');
  await queue.oidcAdapter('Session').destroy('old');
  queue.close();
  // An ordinary reopen of this older snapshot really does resurrect the code.
  queue = new ExpirationQueue(snapshot);
  assert.equal((await queue.oidcAdapter('AuthorizationCode').find('old'))?.consumed, undefined);
  assert.ok(await queue.oidcAdapter('Session').find('old'));
  queue.close();
  prepareServerRestore(snapshot);
  prepareServerRestore(snapshot);
  queue = new ExpirationQueue(snapshot);
  try {
    assert.deepEqual(queue.loadPersonas().map(p => ({ ...p })), [persona, active]);
    for (const model of models) {
      assert.equal(await queue.oidcAdapter(model).find('old'), undefined);
      assert.equal(await queue.oidcAdapter(model).find('unbound'), undefined);
    }
    await assert.rejects(queue.oidcAdapter('AuthorizationCode').consume('old'));
    assert.throws(() => queue.createPersona({ ...active, id: randomId() }, origin));
    assert.equal(queue.due(origin, Date.now()).length, 1);
    assert.equal(queue.due(origin, Date.now())[0].accountId, accountId);
    let suspended = false;
    let actions = 0;
    const adapter = new GoToSocialExpiration(origin, 'disposable', async (input, init) => {
      if (init?.method === 'POST') { actions++; suspended = true; return Response.json({}); }
      assert.ok(String(input).endsWith(accountId));
      return Response.json({ id: accountId, domain: null, email: `${persona.id}@personas.invalid`, suspended });
    });
    const now = Date.now();
    assert.equal((await expireDue(queue, adapter, now)).pending, 1);
    assert.equal((await expireDue(queue, adapter, now + 2000)).completed, 1);
    assert.equal(actions, 1);
    await queue.oidcAdapter('Session').upsert('fresh', { accountId: active.id }, 60);
    assert.ok(await queue.oidcAdapter('Session').find('fresh'));
  } finally { queue.close(); }
});

test('process death rolls back partial invalidation; rerun commits both changes', async t => {
  const { path } = fixture(t);
  const queue = new ExpirationQueue(path);
  queue.schedule({ personaId: randomId(), origin, expiresAt: 1000 });
  queue.complete(queue.due(origin, 1000)[0], 1001);
  await queue.oidcAdapter('AuthorizationCode').upsert('code', {}, 3600);
  queue.close();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE; DELETE FROM oidc; UPDATE expirations SET completedAt = NULL');
    process.kill(process.pid, 'SIGKILL');
  `, path], { stdio: 'pipe' });
  assert.equal(child.signal, 'SIGKILL');
  let reopened = new ExpirationQueue(path);
  assert.ok(await reopened.oidcAdapter('AuthorizationCode').find('code'));
  assert.equal(reopened.due(origin, 2000).length, 0);
  reopened.close();
  prepareServerRestore(path);
  reopened = new ExpirationQueue(path);
  assert.equal(await reopened.oidcAdapter('AuthorizationCode').find('code'), undefined);
  assert.equal(reopened.due(origin, 2000).length, 1);
  reopened.close();
});

test('unsupported schemas and inconsistent lifecycle state fail without clearing provider rows', async t => {
  const { path } = fixture(t);
  const queue = new ExpirationQueue(path);
  const p = { id: randomId(), publicKey: randomId(), expiresAt: 1000 };
  queue.createPersona(p, origin);
  await queue.oidcAdapter('Session').upsert('retained', {}, 3600);
  queue.close();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA user_version=2');
    assert.throws(() => prepareServerRestore(path));
    db.exec('PRAGMA user_version=1; UPDATE expirations SET expiresAt=2000');
    assert.throws(() => prepareServerRestore(path));
    db.exec('DELETE FROM expirations');
    assert.throws(() => prepareServerRestore(path));
    assert.equal(db.prepare('SELECT count(*) AS n FROM oidc').get()?.n, 1);
  } finally { db.close(); }
});

test('CLI requires explicit offline staging and reports failures without paths or raw errors', t => {
  const { path } = fixture(t);
  const cli = (args: string[]) => spawnSync(process.execPath,
    ['--import', 'tsx', 'src/server-restore-cli.ts', ...args], { encoding: 'utf8' });
  assert.equal(cli([path]).status, 1);
  const missing = cli(['--offline-staging', path]);
  assert.equal(missing.status, 1);
  assert.ok(!missing.stderr.includes(path));
  assert.equal(existsSync(path), false);
  new ExpirationQueue(path).close();
  chmodSync(path, 0o644);
  assert.equal(cli(['--offline-staging', path]).status, 1);
  chmodSync(path, 0o600);
  assert.equal(cli(['--offline-staging', path]).status, 0);
});
