import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { BbsCrypto } from '../src/crypto.ts';
import { b64, context, randomId, type Challenge } from '../src/protocol.ts';

async function freePort() {
  const s = createServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(resolve => s.close(() => resolve()));
  return port;
}
async function start(file: string, env: Record<string, string>, ready: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', file], { env: diagnosticEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  captureDiagnostics(child, line => { output = (output + line).slice(-12000); });
  (child as any).capturedOutput = () => output;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(output);
    try { if ((await fetch(ready)).ok) return child; } catch { /* Wait for startup. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`Server failed to start: ${output}`);
}
async function post(url: string, body: unknown, authorization?: string) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization ? { authorization } : {}) }, body: JSON.stringify(body) });
}

test('HTTP issuance, anonymous admission, OIDC code flow and signed ID token', { timeout: 30000 }, async t => {
  const issuerOrigin = `http://127.0.0.1:${await freePort()}`;
  const origin = `http://127.0.0.1:${await freePort()}`;
  const admin = randomId(); const secret = randomId();
  const data = mkdtempSync(join(tmpdir(), 'gchat-http-'));
  const issuer = await start('src/issuer-server.ts', { ISSUER_ADMIN_TOKEN: admin, ISSUER_PORT: new URL(issuerOrigin).port,
    ISSUER_KEY_FILE: join(data, 'issuer.json') }, `${issuerOrigin}/public-key`);
  t.after(() => new Promise<void>(resolve => { issuer.once('exit', () => resolve()); issuer.kill(); }));
  const { publicKey: issuerKey } = await (await fetch(`${issuerOrigin}/public-key`)).json() as any;
  let idp = await start('src/idp-server.ts', { IDP_ORIGIN: origin, ISSUER_PUBLIC_KEY: issuerKey,
    AUTH_DB: join(data, 'auth.db'), IDP_KEYS_FILE: join(data, 'idp.json'),
    GTS_CLIENT_SECRET: secret, GTS_REDIRECT_URI: 'http://127.0.0.1:9999/auth/callback' }, `${origin}/.well-known/openid-configuration`);
  t.after(() => new Promise<void>(resolve => { idp.once('exit', () => resolve()); idp.kill(); }));
  assert.equal((await post(`${issuerOrigin}/approve`, {})).status, 401);
  const { token } = await (await post(`${issuerOrigin}/approve`, {}, `Bearer ${admin}`)).json() as any;
  const { credential } = await (await post(`${issuerOrigin}/issue`, { token })).json() as any;
  assert.equal((await post(`${issuerOrigin}/issue`, { token })).status, 400);
  const crypto = await BbsCrypto.create();
  const keys = generateKeyPairSync('ed25519');
  const pk = b64(keys.publicKey.export({ format: 'der', type: 'spki' }));
  for (const body of [{ publicKey: pk }, { publicKey: pk, personaExpiresAt: null },
    { publicKey: pk, personaExpiresAt: 0 }, { publicKey: pk, lifetimeSeconds: 3600 }]) {
    assert.equal((await post(`${origin}/admission/challenge`, body)).status, 400);
  }
  const c = await (await post(`${origin}/admission/challenge`, { publicKey: pk, personaExpiresAt: Date.now() + 3600000 })).json() as Challenge;
  const admission = { nonce: c.nonce, signature: b64(sign(null, context(c), keys.privateKey)),
    presentation: crypto.present(issuerKey, credential, c) };
  const result = await post(`${origin}/admission/register`, admission);
  assert.equal(result.status, 201);
  const persona = await result.json() as any;
  assert.equal((await post(`${origin}/admission/register`, admission)).status, 400);

  const cookies = new Map<string, string>();
  async function browser(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const r = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const cookie of r.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]; const i = pair.indexOf('=');
      cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return r;
  }
  const state = randomId(); const nonce = randomId();
  const params = new URLSearchParams({ client_id: 'gotosocial', redirect_uri: 'http://127.0.0.1:9999/auth/callback',
    response_type: 'code', scope: 'openid email profile', state, nonce });
  let r = await browser(`${origin}/auth?${params}`);
  let interaction = '';
  for (let i = 0; i < 10 && r.status >= 300 && r.status < 400; i++) {
    const location = new URL(r.headers.get('location')!, origin);
    interaction = location.pathname.startsWith('/interaction/') ? location.href : interaction;
    r = await browser(location.href);
  }
  let page = await r.text();
  assert.ok(interaction, 'Expected OIDC interaction');
  assert.match(page, /Sign in with your wallet/);
  assert.match(page, /<code>openid<\/code>/);
  assert.match(page, /<code>email<\/code>/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy')!, /style-src 'self'/);
  assert.ok(r.headers.get('content-security-policy')!.includes("form-action 'self' http://127.0.0.1:9999 http://127.0.0.1:3002;"));
  assert.equal(r.headers.get('referrer-policy'), 'strict-origin');
  assert.doesNotMatch(page, new RegExp(persona.id));
  const unavailable = await browser(`${interaction}?persona=${randomId()}`);
  const malformed = await browser(`${interaction}?persona=invalid`);
  assert.equal(unavailable.status, 400);
  assert.equal(await unavailable.text(), await malformed.text(), 'Persona errors must not expose existence');
  const staleToken = page.match(/data-token="([A-Za-z0-9_-]+)"/)![1];
  r = await browser(interaction);
  page = await r.text();
  const walletSubmit = (token: string, signature = b64(Buffer.alloc(64))) => browser(`${interaction}/wallet`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, signature }),
  });
  const stale = await walletSubmit(staleToken);
  assert.equal(stale.status, 400);
  assert.match(await stale.text(), /Approval unavailable/);
  const invalidToken = page.match(/data-token="([A-Za-z0-9_-]+)"/)![1];
  const invalid = await walletSubmit(invalidToken);
  assert.equal(invalid.status, 400);
  const invalidPage = await invalid.text();
  assert.match(invalidPage, /Sign-in could not be verified/);
  assert.doesNotMatch(invalidPage, new RegExp(persona.id));
  page = await (await browser(interaction)).text();
  const missingInteraction = await browser(`${origin}/interaction/not-a-valid-interaction`);
  assert.equal(missingInteraction.status, 400);
  assert.match(await missingInteraction.text(), /Sign-in unavailable/);
  const restartToken = page.match(/data-token="([A-Za-z0-9_-]+)"/)![1];
  const diagnostics: string[] = [];
  const collect = () => diagnostics.push((idp as any).capturedOutput(), (issuer as any).capturedOutput());
  collect();
  await new Promise<void>(resolve => { idp.once('exit', () => resolve()); idp.kill(); });
  collect();
  idp = await start('src/idp-server.ts', { IDP_ORIGIN: origin, ISSUER_PUBLIC_KEY: issuerKey,
    AUTH_DB: join(data, 'auth.db'), IDP_KEYS_FILE: join(data, 'idp.json'),
    GTS_CLIENT_SECRET: secret, GTS_REDIRECT_URI: 'http://127.0.0.1:9999/auth/callback' }, `${origin}/.well-known/openid-configuration`);
  const restarted = await walletSubmit(restartToken);
  assert.equal(restarted.status, 400);
  assert.match(await restarted.text(), /cleared when the identity provider restarted/);
  page = await (await browser(interaction)).text();
  const tokenMatch = page.match(/data-token="([A-Za-z0-9_-]+)"/)!;
  assert.ok(tokenMatch, 'Expected wallet capability');
  const approvalToken = tokenMatch[1];
  const approval = (body: unknown, walletOrigin = 'http://127.0.0.1:3002') => fetch(`${origin}/wallet-approval`, {
    method: 'POST', headers: { Origin: walletOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await approval({ action: 'context', token: approvalToken }, 'https://evil.example')).status, 403);
  const ctx = await (await approval({ action: 'context', token: approvalToken })).json() as any;
  assert.equal(ctx.client, 'gotosocial');
  assert.equal(ctx.audience, origin);
  const challenge = await (await approval({ action: 'challenge', token: approvalToken, persona: persona.id })).json() as Challenge;
  assert.equal(challenge.binding, JSON.stringify(['wallet-v1', ctx.interaction, ctx.client, approvalToken]));
  const signed = new URLSearchParams({ token: approvalToken, signature: b64(sign(null, context(challenge), keys.privateKey)) });
  const bridge = (walletOrigin: string, body = signed) => fetch(`${origin}/wallet-return`, {
    method: 'POST', headers: { Origin: walletOrigin, 'Content-Type': 'application/x-www-form-urlencoded' }, body, redirect: 'manual',
  });
  assert.equal((await bridge('https://evil.example')).status, 403);
  assert.equal((await bridge(origin)).status, 403);
  assert.equal((await bridge('http://127.0.0.1:3002', new URLSearchParams({ token: approvalToken, signature: 'invalid' }))).status, 400);
  const returned = await bridge('http://127.0.0.1:3002');
  assert.equal(returned.status, 200);
  assert.equal(returned.headers.get('cache-control'), 'no-store');
  assert.equal(returned.headers.get('location'), null);
  assert.ok((await returned.text()).includes(`action="${new URL(interaction).pathname}/wallet"`));
  const missingCookie = await fetch(`${interaction}/wallet`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: signed });
  assert.equal(missingCookie.status, 400);
  assert.equal((await browser(`${interaction}/wallet`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: signed })).status, 403);
  r = await browser(`${interaction}/wallet`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: signed });
  assert.equal((await bridge('http://127.0.0.1:3002')).status, 400);
  assert.equal((await approval({ action: 'context', token: approvalToken })).status, 400);
  let callback: URL | undefined;
  for (let i = 0; i < 15 && r.status >= 300 && r.status < 400; i++) {
    const location = new URL(r.headers.get('location')!, origin);
    if (location.port === '9999') { callback = location; break; }
    r = await browser(location.href);
  }
  assert.ok(callback, 'Expected OIDC callback');
  assert.equal(callback.searchParams.get('state'), state);
  assert.equal(callback.searchParams.get('error'), null);
  const code = callback.searchParams.get('code')!;
  const exchange = () => fetch(`${origin}/token`, { method: 'POST', headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    authorization: `Basic ${Buffer.from(`gotosocial:${secret}`).toString('base64')}`,
  }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:9999/auth/callback' }) });
  const response = await exchange(); const tokens = await response.json() as any;
  assert.equal(response.status, 200, 'Token exchange failed');
  const [header, payload, signature] = tokens.id_token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const jwks = await (await fetch(`${origin}/jwks`)).json() as any;
  assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey({ key: jwks.keys[0], format: 'jwk' }), Buffer.from(signature, 'base64url')));
  assert.equal(claims.sub, persona.id); assert.equal(claims.iss, origin);
  assert.equal(claims.email, `${persona.id}@personas.invalid`);
  assert.equal(claims.email_verified, false);
  assert.equal(claims.aud, 'gotosocial'); assert.equal(claims.nonce, nonce);
  assert.ok(claims.exp > Date.now() / 1000);
  const userinfo = await (await fetch(`${origin}/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json() as any;
  assert.equal(userinfo.sub, persona.id);
  assert.equal(userinfo.email, `${persona.id}@personas.invalid`);
  assert.equal(userinfo.email_verified, false);
  assert.equal((await exchange()).status, 400);

  // Keep the authenticated session cookies, as when an application logs out
  // without ending its upstream IdP session.
  for (const silent of [true, false]) {
    const next = new URLSearchParams(params);
    next.set('state', randomId());
    next.set('nonce', randomId());
    if (silent) next.set('prompt', 'none');
    r = await browser(`${origin}/auth?${next}`);
    let target: URL | undefined;
    for (let i = 0; i < 15 && r.status >= 300 && r.status < 400; i++) {
      const location = new URL(r.headers.get('location')!, origin);
      if (location.port === '9999') { target = location; break; }
      r = await browser(location.href);
    }
    if (silent) {
      assert.ok(target);
      assert.equal(target.searchParams.get('error'), 'login_required');
      assert.equal(target.searchParams.get('code'), null);
    } else {
      assert.equal(target, undefined, 'Existing session must not authorize a new login');
      assert.equal(r.status, 200);
      const freshPage = await r.text();
      assert.match(freshPage, /Sign in with your wallet/);
      assert.match(freshPage, /No persona selected/);
      assert.doesNotMatch(freshPage, new RegExp(persona.id));
      const freshToken = freshPage.match(/data-token="([A-Za-z0-9_-]+)"/)![1];
      assert.notEqual(freshToken, approvalToken);
    }
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  collect();
  const output = diagnostics.join('');
  for (const value of [admin, secret, token, credential.secret, credential.signature, persona.id,
    state, nonce, code, approvalToken, tokens.access_token, tokens.id_token, admission.presentation.proof]) {
    assert.ok(typeof value === 'string' && value.length > 0, 'Expected logging canary');
    assert.ok(!output.includes(value), 'Sensitive protocol material entered captured diagnostics');
  }
});
