import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CookieJar } from 'tough-cookie';
import { BbsCrypto } from '../src/crypto.ts';
import { b64, context, randomId, type Challenge } from '../src/protocol.ts';

const crypto = await BbsCrypto.create();
const issuer = crypto.issuer();
const now = Date.now();
const credential = issuer.issue(now);
const redirect = 'http://127.0.0.1:9999/auth/callback';

async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill();
  });
}

for (const restart of [false, true]) {
  for (const offset of [0, 1]) {
    for (const firstPath of ['authorization', 'code', 'userinfo']) {
      test(`OIDC expiry +${offset}ms, restart=${restart}, ${firstPath} first`, { timeout: 30000 }, async t => {
        const directory = mkdtempSync(join(tmpdir(), 'gchat-oidc-boundary-'));
        let child: ChildProcess | undefined;
        let peer: ChildProcess | undefined;
        t.after(async () => { await stop(peer); await stop(child); rmSync(directory, { recursive: true, force: true }); });
        const clock = join(directory, 'clock');
        const dbPath = join(directory, 'auth.db');
        const keysPath = join(directory, 'keys.json');
        const setTime = (value: number) => writeFileSync(clock, String(value));
        setTime(now);
        const server = createServer();
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        await new Promise<void>(resolve => server.close(() => resolve()));
        const origin = `http://127.0.0.1:${port}`;
        const secret = randomId();
        let logs = '';
        async function start() {
          child = spawn(process.execPath, ['--import', 'tsx', 'test/fixtures/clocked-idp.ts'], {
            env: diagnosticEnvironment({ OIDC_TEST_CLOCK: clock, AUTH_DB: dbPath, IDP_KEYS_FILE: keysPath,
              IDP_ORIGIN: origin, ISSUER_PUBLIC_KEY: issuer.publicKey,
              GTS_CLIENT_SECRET: secret, GTS_REDIRECT_URI: redirect }),
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          captureDiagnostics(child, line => { logs = (logs + line).slice(-12000); });
          for (let i = 0; i < 100; i++) {
            assert.equal(child.exitCode, null, logs);
            try {
              if ((await fetch(`${origin}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(500) })).ok) return;
            } catch { /* Wait for the listening socket. */ }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          assert.fail(`IdP startup timed out: ${logs}`);
        }
        await start();
        async function post(path: string, body: unknown) {
          const response = await fetch(`${origin}${path}`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const result = await response.json();
          assert.ok(response.ok, 'Fixture HTTP request failed');
          return result as any;
        }
        async function persona(expiresAt: number) {
          const keys = generateKeyPairSync('ed25519');
          const publicKey = b64(keys.publicKey.export({ format: 'der', type: 'spki' }));
          const challenge = await post('/admission/challenge', { publicKey, personaExpiresAt: expiresAt }) as Challenge;
          const record = await post('/admission/register', { nonce: challenge.nonce,
            signature: b64(sign(null, context(challenge), keys.privateKey)),
            presentation: crypto.present(issuer.publicKey, credential, challenge) });
          const jar = new CookieJar();
          async function browser(url: string, init: RequestInit = {}) {
            assert.equal(new URL(url).origin, origin);
            const headers = new Headers(init.headers);
            headers.set('Cookie', await jar.getCookieString(url));
            const response = await fetch(url, { ...init, headers, redirect: 'manual' });
            for (const cookie of response.headers.getSetCookie()) await jar.setCookie(cookie, url);
            return response;
          }
          async function authorize(login = true, expectDenied = false) {
            const state = randomId();
            const params = new URLSearchParams({ client_id: 'gotosocial', redirect_uri: redirect,
              response_type: 'code', scope: 'openid email profile', state, nonce: randomId(),
              ...(login ? {} : { prompt: 'none' }) });
            let url = `${origin}/auth?${params}`;
            let response = await browser(url);
            for (let step = 0; step < 20; step++) {
              if (response.status >= 300 && response.status < 400) {
                url = new URL(response.headers.get('location')!, url).href;
                if (url.startsWith(redirect)) {
                  const callback = new URL(url);
                  assert.equal(callback.searchParams.get('state'), state);
                  return callback.searchParams;
                }
                response = await browser(url);
                continue;
              }
              const page = await response.text();
              if (expectDenied && response.status === 500) {
                assert.match(page, /<strong>error<\/strong>: server_error/);
                assert.doesNotMatch(page, /access_token|id_token|refresh_token|@personas\.invalid/);
                return new URLSearchParams({ error: 'server_error', error_description: page });
              }
              assert.ok(login, 'Silent authorization unexpectedly required interaction');
              assert.equal(response.status, 200, 'Unexpected authorization response');
              if (!page.includes('<pre>')) {
                response = await browser(`${url}?persona=${record.id}`);
              } else {
                const challenge = JSON.parse(Buffer.from(page.match(/<pre>([^<]+)<\/pre>/)![1], 'base64url').toString()) as Challenge;
                assert.equal(challenge.personaId, record.id);
                response = await browser(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                  body: new URLSearchParams({ nonce: challenge.nonce,
                    signature: b64(sign(null, context(challenge), keys.privateKey)) }) });
              }
            }
            assert.fail(`Authorization did not finish: ${logs}`);
          }
          return { ...record, authorize } as { id: string; expiresAt: number; authorize: typeof authorize };
        }
        async function token(fields: Record<string, string>, endpoint = origin) {
          const response = await fetch(`${endpoint}/token`, { method: 'POST', headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            authorization: `Basic ${Buffer.from(`gotosocial:${secret}`).toString('base64')}`,
          }, body: new URLSearchParams(fields) });
          return { status: response.status, body: await response.json() as any };
        }
        const exchange = (code: string) => token({ grant_type: 'authorization_code', code, redirect_uri: redirect });
        function code(params: URLSearchParams) {
          assert.ok(params.get('error') === null, 'Authorization returned an error');
          assert.ok(params.get('code'));
          return params.get('code')!;
        }
        async function userinfo(accessToken: string) {
          const response = await fetch(`${origin}/me`, { headers: { authorization: `Bearer ${accessToken}` } });
          return { status: response.status, body: await response.json() as any };
        }
        function claims(body: any, id: string, other: string) {
          assert.equal(body.sub, id);
          assert.equal(body.email, `${id}@personas.invalid`);
          assert.equal(body.email_verified, false);
          assert.ok(!JSON.stringify(body).includes(other));
        }
        function denied(result: { status: number; body: any }, other: string) {
          assert.ok([400, 401].includes(result.status), 'Expected denied token request');
          assert.equal(typeof result.body.error, 'string');
          for (const key of ['access_token', 'id_token', 'refresh_token', 'sub', 'email']) assert.equal(result.body[key], undefined);
          assert.ok(!JSON.stringify(result.body).includes(other));
        }
        const a = await persona(now + 10000);
        const b = await persona(now + 3600000);
        const aTokens = await exchange(code(await a.authorize(true)));
        const bTokens = await exchange(code(await b.authorize(true)));
        assert.equal(aTokens.status, 200);
        assert.equal(bTokens.status, 200);
        for (const persona of [a, b]) {
          const silent = await persona.authorize(false);
          assert.equal(silent.get('error'), 'login_required');
          assert.equal(silent.get('code'), null);
        }
        // Guard the enabled grant inventory: enabling refresh requires positive lifecycle coverage here.
        assert.equal(aTokens.body.refresh_token, undefined);
        const discovery = await (await fetch(`${origin}/.well-known/openid-configuration`)).json() as any;
        assert.deepEqual(discovery.grant_types_supported, ['implicit', 'authorization_code']);
        assert.equal(discovery.introspection_endpoint, undefined);
        assert.equal(discovery.revocation_endpoint, undefined);
        denied(await token({ grant_type: 'refresh_token', refresh_token: 'not-enabled' }), b.id);
        const pending = code(await a.authorize());
        const before = code(await a.authorize());
        const race = code(await b.authorize());
        const snapshot = () => {
          const db = new DatabaseSync(dbPath);
          try { return db.prepare('SELECT model, id, payload, expiresAt FROM oidc ORDER BY model, id').all(); }
          finally { db.close(); }
        };
        const modelsWithAccount = new Set(['Session', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken']);
        const stored = snapshot();
        for (const model of ['Session', 'Grant', 'AuthorizationCode', 'AccessToken']) {
          assert.ok(stored.some(row => row.model === model), `Missing persisted ${model}`);
          assert.ok(stored.filter(row => row.model === model).every(row => Number(row.expiresAt) > a.expiresAt + 1),
            `${model} must outlive the persona boundary so provider TTL cannot explain denial`);
        }
        const keyFile = readFileSync(keysPath, 'utf8');
        if (restart) {
          await stop(child);
          await start();
          assert.equal(readFileSync(keysPath, 'utf8'), keyFile);
          assert.deepEqual(snapshot(), stored, 'Restart must not renew or discard provider artifacts');
        }
        setTime(a.expiresAt - 1);
        code(await a.authorize());
        const beforeResult = await exchange(before);
        assert.equal(beforeResult.status, 200, JSON.stringify(beforeResult));
        const active = await userinfo(aTokens.body.access_token);
        assert.equal(active.status, 200);
        claims(active.body, a.id, b.id);
        setTime(a.expiresAt + offset);
        const checks = {
          authorization: async () => {
            const result = await a.authorize(false, true);
            assert.equal(result.get('code'), null);
            assert.ok(result.get('error'));
            assert.ok(!result.toString().includes(b.id));
          },
          code: async () => { denied(await exchange(pending), b.id); },
          userinfo: async () => { denied(await userinfo(aTokens.body.access_token), b.id); },
        };
        await checks[firstPath as keyof typeof checks]();
        assert.ok(!snapshot().some(row => modelsWithAccount.has(String(row.model)) &&
          JSON.parse(String(row.payload)).accountId === a.id), 'Expired account artifacts must be revoked');
        for (const check of Object.values(checks)) await check();
        denied(await exchange(pending), b.id);
        const survivingToken = await userinfo(bTokens.body.access_token);
        assert.equal(survivingToken.status, 200);
        claims(survivingToken.body, b.id, a.id);
        const unaffected = await exchange(code(await b.authorize()));
        assert.equal(unaffected.status, 200, JSON.stringify(unaffected));
        const own = await userinfo(unaffected.body.access_token);
        assert.equal(own.status, 200);
        claims(own.body, b.id, a.id);
        // Expiry denial must also survive a subsequent process restart.
        await stop(child);
        await start();
        for (const check of Object.values(checks)) await check();
        assert.equal((await exchange(code(await b.authorize()))).status, 200);
        // A second OS process shares the issuer, database and keys, but listens on another port.
        const listener = createServer();
        await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
        const peerPort = (listener.address() as { port: number }).port;
        await new Promise<void>(resolve => listener.close(() => resolve()));
        const peerOrigin = `http://127.0.0.1:${peerPort}`;
        peer = spawn(process.execPath, ['--import', 'tsx', 'test/fixtures/clocked-idp.ts'], {
          env: diagnosticEnvironment({ OIDC_TEST_CLOCK: clock, AUTH_DB: dbPath, IDP_KEYS_FILE: keysPath,
            IDP_ORIGIN: origin, IDP_PORT: String(peerPort), ISSUER_PUBLIC_KEY: issuer.publicKey,
            GTS_CLIENT_SECRET: secret, GTS_REDIRECT_URI: redirect }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        captureDiagnostics(peer, line => { logs = (logs + line).slice(-12000); });
        let ready = false;
        for (let i = 0; i < 100; i++) {
          assert.equal(peer.exitCode, null, logs);
          try { ready = (await fetch(`${peerOrigin}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(500) })).ok; }
          catch { /* Wait for the second listener. */ }
          if (ready) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.ok(ready, 'Second IdP startup timed out');
        const raced = await Promise.all([exchange(race), token({ grant_type: 'authorization_code', code: race, redirect_uri: redirect }, peerOrigin)]);
        assert.equal(raced.filter(result => result.status === 200).length, 1, JSON.stringify(raced));
        denied(raced.find(result => result.status !== 200)!, a.id);
        denied(await exchange(race), a.id);
        await stop(child);
        await start();
        denied(await exchange(race), a.id);
      });
    }
  }
}
