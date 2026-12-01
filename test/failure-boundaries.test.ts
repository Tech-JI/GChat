import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign } from 'node:crypto';
import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import { ExpirationQueue } from '../src/expiration.ts';
import { BbsCrypto } from '../src/crypto.ts';
import { b64, context, randomId, type Challenge } from '../src/protocol.ts';

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Boundary fixture timed out');
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL'); });
}
async function port() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const value = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return value;
}
function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-failure-'));
  const children: ChildProcess[] = [];
  t.after(async () => { await Promise.all(children.map(stop)); rmSync(directory, { recursive: true, force: true }); });
  const launch = (file: string, env: Record<string, string>, ipc = false) => {
    const child = spawn(process.execPath, ['--import', 'tsx', file], {
      env: diagnosticEnvironment(env), stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    captureDiagnostics(child, () => {});
    children.push(child);
    return child;
  };
  const start = async (file: string, env: Record<string, string>, ready: string) => {
    const child = launch(file, env);
    await until(async () => {
      assert.equal(child.exitCode, null, 'Service exited before readiness');
      try { return (await fetch(ready, { signal: AbortSignal.timeout(300) })).ok; } catch { return false; }
    });
    return child;
  };
  return { directory, launch, start };
}
const post = (url: string, body: unknown, token?: string) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

test('issuer and registration crashes invalidate ephemeral requests; lost committed responses cannot duplicate personas', { timeout: 30000 }, async t => {
  const { directory, start } = fixture(t);
  const issuerOrigin = `http://127.0.0.1:${await port()}`;
  const origin = `http://127.0.0.1:${await port()}`;
  const admin = randomId();
  const issuerEnv = { ISSUER_PORT: new URL(issuerOrigin).port, ISSUER_ADMIN_TOKEN: admin, ISSUER_KEY_FILE: join(directory, 'issuer.json') };
  let issuer = await start('src/issuer-server.ts', issuerEnv, `${issuerOrigin}/public-key`);
  const key = await (await fetch(`${issuerOrigin}/public-key`)).json() as any;
  const approval = await (await post(`${issuerOrigin}/approve`, {}, admin)).json() as any;
  await stop(issuer);
  issuer = await start('src/issuer-server.ts', issuerEnv, `${issuerOrigin}/public-key`);
  assert.deepEqual(await (await fetch(`${issuerOrigin}/public-key`)).json(), key);
  assert.equal((await post(`${issuerOrigin}/issue`, { token: approval.token })).status, 400);
  const fresh = await (await post(`${issuerOrigin}/approve`, {}, admin)).json() as any;
  const { credential } = await (await post(`${issuerOrigin}/issue`, { token: fresh.token })).json() as any;
  await stop(issuer);
  await start('src/issuer-server.ts', issuerEnv, `${issuerOrigin}/public-key`);
  assert.equal((await post(`${issuerOrigin}/issue`, { token: fresh.token })).status, 400);
  const dbPath = join(directory, 'auth.db');
  const env = { IDP_ORIGIN: origin, ISSUER_PUBLIC_KEY: key.publicKey, AUTH_DB: dbPath,
    IDP_KEYS_FILE: join(directory, 'idp.json'), GTS_CLIENT_SECRET: randomId(), GTS_REDIRECT_URI: 'http://127.0.0.1:9999/auth/callback' };
  let idp = await start('src/idp-server.ts', env, `${origin}/.well-known/openid-configuration`);
  const crypto = await BbsCrypto.create();
  const keys = generateKeyPairSync('ed25519');
  const publicKey = b64(keys.publicKey.export({ format: 'der', type: 'spki' }));
  const expiresAt = Date.now() + 3600000;
  const challenge = async () => await (await post(`${origin}/admission/challenge`, { publicKey, personaExpiresAt: expiresAt })).json() as Challenge;
  const admission = (c: Challenge) => ({ nonce: c.nonce, signature: b64(sign(null, context(c), keys.privateKey)),
    presentation: crypto.present(key.publicKey, credential, c) });
  const stale = admission(await challenge());
  await stop(idp);
  idp = await start('src/idp-server.ts', env, `${origin}/.well-known/openid-configuration`);
  assert.equal((await post(`${origin}/admission/register`, stale)).status, 400);
  const request = admission(await challenge());
  // The relay observes upstream success but destroys the downstream response before any receipt arrives.
  let committed = false;
  const relay = createServer(async (_req, res) => {
    const upstream = await post(`${origin}/admission/register`, request);
    committed = upstream.status === 201;
    await upstream.arrayBuffer();
    res.destroy();
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  t.after(async () => { relay.closeAllConnections(); await new Promise<void>(resolve => relay.close(() => resolve())); });
  await assert.rejects(fetch(`http://127.0.0.1:${(relay.address() as { port: number }).port}`, { method: 'POST' }));
  assert.ok(committed);
  await stop(idp);
  await start('src/idp-server.ts', env, `${origin}/.well-known/openid-configuration`);
  assert.equal((await post(`${origin}/admission/register`, request)).status, 400);
  assert.equal((await post(`${origin}/admission/register`, admission(await challenge()))).status, 400);
  const queue = new ExpirationQueue(dbPath);
  try {
    const records = queue.loadPersonas();
    assert.equal(records.length, 1);
    assert.equal(records[0].publicKey, publicKey);
    assert.equal(records[0].expiresAt, expiresAt);
    assert.equal(queue.due('http://127.0.0.1:9999', expiresAt).length, 1);
  } finally { queue.close(); }
});

test('worker crash after suspension and SQLite contention retain retryable jobs and account binding', { timeout: 30000 }, async t => {
  const { directory, launch } = fixture(t);
  const path = join(directory, 'auth.db');
  const personaId = randomId();
  const accountId = '01J00000000000000000000000';
  let suspended = false;
  let submissions = 0;
  let fail = true;
  const server = createServer((req, res) => {
    if (fail) { res.writeHead(503).end(); return; }
    if (req.method === 'POST') { submissions++; suspended = true; return; } // Lost API response, then worker crash.
    const account = { id: accountId, domain: null, email: suspended ? '' : `${personaId}@personas.invalid`, suspended };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url!.includes('?') ? [account] : account));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const queue = new ExpirationQueue(path);
  t.after(async () => queue.close());
  queue.schedule({ personaId, origin, expiresAt: 1 });
  const env = { AUTH_DB: path, GTS_ORIGIN: origin, GTS_ADMIN_TOKEN: randomId(),
    GTS_EXPIRATION_ACTION: 'suspend-and-delete', EXPIRATION_POLL_MS: '100' };
  let worker = launch('src/expiration-worker.ts', env);
  await until(() => queue.due(origin, Date.now() + 60000)[0]?.attempts === 1);
  await stop(worker);
  fail = false;
  worker = launch('src/expiration-worker.ts', env);
  await until(() => submissions === 1);
  assert.equal(queue.due(origin, Date.now() + 60000)[0].accountId, accountId);
  await stop(worker);
  // Hold a separate connection's write lock past busy_timeout: startup must fail without losing the job.
  const lock = new DatabaseSync(path);
  try {
    lock.exec('BEGIN IMMEDIATE');
    worker = launch('src/expiration-worker.ts', env);
    await until(() => worker.exitCode !== null);
    assert.notEqual(worker.exitCode, 0);
    assert.equal(queue.due(origin, Date.now() + 60000).length, 1);
    lock.exec('ROLLBACK');
  } finally { lock.close(); }
  worker = launch('src/expiration-worker.ts', env);
  await until(() => queue.due(origin, Date.now() + 60000).length === 0);
  await stop(worker);
  assert.equal(submissions, 1, 'Restart must confirm the bound suspended account without resubmitting');
  const reopened = new ExpirationQueue(path);
  try { assert.equal(reopened.due(origin, Date.now() + 60000).length, 0); } finally { reopened.close(); }
});

function message(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('IPC boundary timed out')); }, 10000);
    const received = (value: { result: string }) => { cleanup(); resolve(value.result); };
    const exited = () => { cleanup(); reject(new Error('IPC child exited')); };
    const cleanup = () => { clearTimeout(timer); child.off('message', received); child.off('exit', exited); };
    child.once('message', received);
    child.once('exit', exited);
  });
}
function command(child: ChildProcess, value: object) {
  const response = message(child);
  child.send(value);
  return response;
}

test('independent SQLite writers reject stale code consumption and recover registration after lock timeout', { timeout: 30000 }, async t => {
  const { directory, launch } = fixture(t);
  const path = join(directory, 'auth.db');
  const queue = new ExpirationQueue(path);
  t.after(async () => queue.close());
  const adapter = queue.oidcAdapter('AuthorizationCode');
  await adapter.upsert('race', { accountId: 'a', clientId: 'one' }, 60);
  const a = launch('test/fixtures/queue-process.ts', { AUTH_DB: path }, true);
  const readyA = message(a);
  const b = launch('test/fixtures/queue-process.ts', { AUTH_DB: path }, true);
  assert.deepEqual(await Promise.all([readyA, message(b)]), ['ready', 'ready']);
  assert.deepEqual(await Promise.all([a, b].map(child => command(child, { action: 'read', id: 'race' }))), ['unconsumed', 'unconsumed']);
  const results = await Promise.all([a, b].map(child => command(child, { action: 'consume', id: 'race' })));
  assert.deepEqual(results.sort(), ['consumed', 'rejected']);
  assert.ok((await adapter.find('race'))?.consumed);
  const lock = new DatabaseSync(path);
  const id = randomId();
  const publicKey = randomId();
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.equal(await command(a, { action: 'register', id, publicKey }), 'rejected');
    assert.equal(queue.loadPersonas().length, 0);
    assert.equal(queue.due('http://127.0.0.1:8080', 12345).length, 0);
    lock.exec('ROLLBACK');
    assert.equal(await command(a, { action: 'register', id, publicKey }), 'registered');
    assert.equal(await command(b, { action: 'register', id: randomId(), publicKey }), 'rejected');
    assert.equal(queue.loadPersonas().length, 1);
    assert.equal(queue.due('http://127.0.0.1:8080', 12345).length, 1);
  } finally { lock.close(); }
});

test('grant cleanup isolates clients; persona revocation spans its clients without touching another persona', async t => {
  const { directory } = fixture(t);
  const path = join(directory, 'auth.db');
  const queue = new ExpirationQueue(path);
  const models = ['Session', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken'];
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  try {
    for (const model of models) {
      const adapter = queue.oidcAdapter(model);
      for (const accountId of ['a', 'b']) for (const clientId of ['one', 'two']) {
        const id = `${accountId}-${clientId}`;
        await adapter.upsert(id, { accountId, clientId, grantId: id, exp: expiry });
      }
      await adapter.revokeByGrantId('a-one');
      assert.equal(await adapter.find('a-one'), undefined);
      assert.equal((await adapter.find('a-two'))?.clientId, 'two');
    }
    queue.revokePersona('a');
    queue.revokePersona('a');
  } finally { queue.close(); }
  const reopened = new ExpirationQueue(path);
  try {
    for (const model of models) {
      const adapter = reopened.oidcAdapter(model);
      for (const client of ['one', 'two']) {
        assert.equal(await adapter.find(`a-${client}`), undefined);
        assert.deepEqual(await adapter.find(`b-${client}`), { accountId: 'b', clientId: client, grantId: `b-${client}`, exp: expiry });
      }
    }
  } finally { reopened.close(); }
});
