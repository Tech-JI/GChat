import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { BbsCrypto } from '../src/crypto.ts';
import { diagnosticEnvironment, captureDiagnostics } from '../src/diagnostics.ts';
import { request } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { originUrl, secret, localApp } from '../src/http.ts';
import { privateFile } from '../src/private-file.ts';

test('deployment origins allow HTTPS and local HTTP only', () => {
  for (const value of ['https://wallet.example', 'http://127.0.0.1:3002', 'http://localhost:3002'])
    assert.equal(originUrl(value), value);
  for (const value of ['http://wallet.example', 'https://user:pass@wallet.example',
    'https://wallet.example/path', 'https://wallet.example?q=x', 'https://wallet.example#x', 'file:///tmp/a'])
    assert.throws(() => originUrl(value));
});

test('private secrets reject ambiguous, public and symlink files', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-deployment-'));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); delete process.env.TEST_SECRET; delete process.env.TEST_SECRET_FILE; });
  const path = join(directory, 'secret');
  writeFileSync(path, 'disposable-secret\n', { mode: 0o600 });
  process.env.TEST_SECRET_FILE = path;
  assert.equal(secret('TEST_SECRET'), 'disposable-secret');
  process.env.TEST_SECRET = 'other';
  assert.throws(() => secret('TEST_SECRET'));
  delete process.env.TEST_SECRET;
  chmodSync(path, 0o644);
  assert.throws(() => secret('TEST_SECRET'));
  assert.throws(() => privateFile(path));
  chmodSync(path, 0o600);
  const link = join(directory, 'link'); symlinkSync(path, link);
  process.env.TEST_SECRET_FILE = link;
  assert.throws(() => secret('TEST_SECRET'));
  assert.throws(() => privateFile(link));
});

test('HTTPS upstream rejects noncanonical proxy headers', async t => {
  const app = localApp('https://idp.example');
  app.get('/', (_req, res) => res.send('ready'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { host: 'idp.example', 'x-forwarded-proto': 'https' };
  const send = (headers: Record<string, string>) => new Promise<{ status: number; hsts?: string }>((resolve, reject) => {
    const req = request(url, { headers }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode!, hsts: res.headers['strict-transport-security'] as string | undefined }));
    });
    req.on('error', reject); req.end();
  });
  const good = await send(headers);
  assert.equal(good.status, 200);
  assert.equal(good.hsts, 'max-age=31536000');
  for (const invalid of [{}, { ...headers, host: 'evil.example' },
    { ...headers, 'x-forwarded-proto': 'http' }, { ...headers, 'x-forwarded-proto': 'https,http' },
    { ...headers, 'x-forwarded-host': 'evil.example' }, { ...headers, forwarded: 'proto=https' }])
    assert.equal((await send(invalid as Record<string, string>)).status, 400);
});

test('HTTPS IdP proxy issues secure host-only cookies and canonical discovery', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-https-'));
  const socket = localApp().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const issuer = (await BbsCrypto.create()).issuer();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/run-service.ts', 'idp'], {
    env: diagnosticEnvironment({ IDP_ORIGIN: 'https://idp.example', IDP_PORT: String(port),
      WALLET_ORIGIN: 'https://wallet.example', ISSUER_PUBLIC_KEY: issuer.publicKey,
      GTS_CLIENT_SECRET: 'x'.repeat(43), GTS_REDIRECT_URI: 'https://social.example/auth/callback',
      AUTH_DB: join(directory, 'auth.db'), IDP_KEYS_FILE: join(directory, 'keys.json') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  captureDiagnostics(child, () => {});
  t.after(async () => {
    if (child.exitCode === null) { const closed = once(child, 'close'); child.kill(); await closed; }
    rmSync(directory, { recursive: true, force: true });
  });
  const get = (path: string) => new Promise<{ status: number; body: string; cookies: string[] }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path,
      headers: { host: 'idp.example', 'x-forwarded-proto': 'https' } }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body, cookies: res.headers['set-cookie'] ?? [] }));
    });
    req.on('error', reject); req.end();
  });
  let discovery;
  for (let i = 0; i < 100; i++) {
    try { discovery = await get('/.well-known/openid-configuration'); if (discovery.status === 200) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(discovery?.status, 200);
  assert.equal(JSON.parse(discovery!.body).issuer, 'https://idp.example');
  const result = await get('/auth?' + new URLSearchParams({ client_id: 'gotosocial',
    redirect_uri: 'https://social.example/auth/callback', response_type: 'code', scope: 'openid', state: 'test' }));
  assert.equal(result.status, 303);
  assert.ok(result.cookies.length > 0);
  for (const cookie of result.cookies) {
    assert.match(cookie, /; secure/i); assert.match(cookie, /; httponly/i);
    assert.match(cookie, /; samesite=lax/i); assert.doesNotMatch(cookie, /; domain=/i);
  }
});
