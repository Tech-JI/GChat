import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { load } from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { BbsCrypto } from '../src/crypto.ts';
import { b64, context, randomId, type Challenge } from '../src/protocol.ts';
import { installGoToSocial, distribution, version, archiveSha256 } from './gotosocial-release.ts';
import { browserCoverage } from './gotosocial-browser.ts';
import { tlsFixture } from './elk-tls.ts';
import { elkCoverage } from './elk-browser.ts';

async function freePort() {
  const s = createServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(resolve => s.close(() => resolve()));
  return port;
}
async function post(url: string, body: unknown, token?: string) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const result = await r.json();
  assert.ok(r.ok, 'Integration HTTP request failed');
  return result as any;
}

test('GoToSocial: two anonymous personas provision, reauthenticate, and post', { timeout: 420000 }, async t => {
  const binary = await installGoToSocial();
  const runDir = await mkdtemp(resolve('.local/gts-integration-'));
  const issuerOrigin = `http://127.0.0.1:${await freePort()}`;
  const idpOrigin = `http://127.0.0.1:${await freePort()}`;
  const gtsOrigin = `http://127.0.0.1:${await freePort()}`;
  const graphical = process.env.GTS_BROWSER === '1';
  const elkEnabled = process.env.GTS_ELK === '1';
  const gtsTlsPort = elkEnabled ? await freePort() : undefined;
  const gtsPublicOrigin = gtsTlsPort ? `https://127.0.0.1:${gtsTlsPort}` : gtsOrigin;
  const walletOrigin = `http://127.0.0.1:${await freePort()}`;
  const callback = 'http://127.0.0.1:1/client/callback';
  const processes: { child: ChildProcess; name: string; logs: string }[] = [];
  async function stopAll() {
    for (const p of [...processes].reverse()) {
      if (p.child.exitCode === null && p.child.signalCode === null) {
        await new Promise<void>(resolve => {
          const timeout = setTimeout(() => p.child.kill('SIGKILL'), 10000);
          p.child.once('exit', () => { clearTimeout(timeout); resolve(); });
          p.child.kill('SIGTERM');
        });
      }
    }
    for (const name of new Set(processes.map(p => p.name))) {
      await writeFile(resolve(runDir, `${name}.log`), processes.filter(p => p.name === name).map(p => p.logs).join(''), { mode: 0o600 });
    }
  }
  t.after(stopAll);
  async function start(name: string, command: string, args: string[], env: Record<string, string>, ready: string) {
    const child = spawn(command, args, { env: name === 'gotosocial' ? { ...process.env, ...env } : diagnosticEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const record = { child, name, logs: '' }; processes.push(record);
    if (name === 'gotosocial') {
      child.stdout!.on('data', chunk => { record.logs += chunk; });
      child.stderr!.on('data', chunk => { record.logs += chunk; });
    } else captureDiagnostics(child, line => { record.logs = (record.logs + line).slice(-12000); });
    for (let i = 0; i < 300; i++) {
      if (child.exitCode !== null) throw new Error(`${name} exited; inspect restricted local artifacts`);
      try { if ((await fetch(ready, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`${name} startup failed; inspect restricted local artifacts`);
  }
  console.log(`Integration artifacts: ${runDir}`);
  const admin = randomId(); const secret = randomId();
  const expirationPath = resolve(runDir, 'auth.db');
  const issuerKeyPath = resolve(runDir, 'issuer-key.json');
  const idpKeysPath = resolve(runDir, 'idp-keys.json');
  const issuerEnv = { ISSUER_ADMIN_TOKEN: admin, ISSUER_PORT: new URL(issuerOrigin).port, ISSUER_KEY_FILE: issuerKeyPath };
  const idpEnv = { AUTH_DB: expirationPath, IDP_KEYS_FILE: idpKeysPath,
    IDP_ORIGIN: idpOrigin, WALLET_ORIGIN: walletOrigin, GTS_CLIENT_SECRET: secret, GTS_REDIRECT_URI: `${gtsPublicOrigin}/auth/callback` };
  await start('issuer', process.execPath, ['--import', 'tsx', 'src/issuer-server.ts'],
    issuerEnv, `${issuerOrigin}/public-key`);
  const { publicKey: issuerKey } = await (await fetch(`${issuerOrigin}/public-key`)).json() as any;
  await start('idp', process.execPath, ['--import', 'tsx', 'src/idp-server.ts'], {
    ...idpEnv, ISSUER_PUBLIC_KEY: issuerKey,
  }, `${idpOrigin}/.well-known/openid-configuration`);
  const config = {
    host: new URL(gtsPublicOrigin).host, protocol: elkEnabled ? 'https' : 'http', 'bind-address': '127.0.0.1', port: Number(new URL(gtsOrigin).port),
    'db-type': 'sqlite', 'db-address': resolve(runDir, 'sqlite.db'),
    'storage-local-base-path': resolve(runDir, 'storage'),
    'web-template-base-dir': resolve(distribution, 'web/template'),
    'web-asset-base-dir': resolve(distribution, 'web/assets'),
    'log-level': 'info', 'log-client-ip': false, 'log-db-queries': false,
    'oidc-enabled': true, 'oidc-idp-name': 'Personas', 'oidc-issuer': idpOrigin,
    'oidc-client-id': 'gotosocial', 'oidc-client-secret': secret,
    'oidc-scopes': ['openid', 'email', 'profile'], 'oidc-link-existing': false, 'oidc-skip-verification': false,
    'accounts-registration-open': false,
    'http-client': { 'allow-ips': ['127.0.0.1/32'] },
  };
  const configPath = resolve(runDir, 'config.json');
  await writeFile(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  await mkdir(resolve(runDir, 'storage'));
  await start('gotosocial', binary, ['--config-path', configPath, 'server', 'start'], {}, `${gtsOrigin}/api/v1/instance`);
  if (elkEnabled) {
    const closePublicGts = await tlsFixture(gtsTlsPort!, Number(new URL(gtsOrigin).port), new URL(gtsPublicOrigin).host);
    t.after(closePublicGts);
  }
  const { token } = await post(`${issuerOrigin}/approve`, {}, admin);
  const { credential } = await post(`${issuerOrigin}/issue`, { token });
  const crypto = await BbsCrypto.create();
  const admissionProofs: string[] = [];
  async function persona(lifetime = 3600000) {
    const keys = generateKeyPairSync('ed25519');
    const publicKey = b64(keys.publicKey.export({ format: 'der', type: 'spki' }));
    const c = await post(`${idpOrigin}/admission/challenge`, { publicKey, personaExpiresAt: Date.now() + lifetime }) as Challenge;
    const presentation = crypto.present(issuerKey, credential, c);
    admissionProofs.push(presentation.proof);
    const record = await post(`${idpOrigin}/admission/register`, { nonce: c.nonce,
      signature: b64(sign(null, context(c), keys.privateKey)), presentation });
    return { ...record, keys };
  }
  const personas = [await persona(elkEnabled ? 240000 : graphical ? 120000 : 35000), await persona()];
  let app = await post(`${gtsOrigin}/api/v1/apps`, { client_name: 'Persona integration client',
    redirect_uris: callback, scopes: 'read write' });

  async function login(p: any, username: string, expectProvision: boolean, scope = 'read write') {
    const jar = new CookieJar();
    async function request(url: string, init: RequestInit = {}) {
      assert.ok([issuerOrigin, idpOrigin, gtsOrigin, gtsPublicOrigin].includes(new URL(url).origin), 'Unexpected browser destination');
      const headers = new Headers(init.headers);
      headers.set('Cookie', await jar.getCookieString(url));
      const r = await fetch(url, { ...init, headers, redirect: 'manual' });
      for (const cookie of r.headers.getSetCookie()) await jar.setCookie(cookie, url);
      return r;
    }
    const state = randomId();
    const params = new URLSearchParams({ client_id: app.client_id, redirect_uri: callback,
      response_type: 'code', scope, state });
    let url = `${gtsOrigin}/oauth/authorize?${params}`;
    let response = await request(url);
    let provisioned = false; let authenticated = false;
    for (let step = 0; step < 35; step++) {
      if (response.status >= 300 && response.status < 400) {
        url = new URL(response.headers.get('location')!, url).href;
        if (url.startsWith(callback)) {
          const target = new URL(url);
          assert.equal(target.searchParams.get('state'), state);
          assert.equal(target.searchParams.get('error'), null);
          assert.equal(provisioned, expectProvision);
          assert.ok(authenticated, 'Must authenticate the persona key on every fresh login');
          return post(`${gtsOrigin}/oauth/token`, { client_id: app.client_id, client_secret: app.client_secret,
            redirect_uri: callback, grant_type: 'authorization_code', code: target.searchParams.get('code') });
        }
        response = await request(url); continue;
      }
      const text = await response.text();
      assert.equal(response.status, 200, 'Unexpected authentication response');
      const $ = load(text);
      if (new URL(url).origin === idpOrigin && $('input[name="persona"]').length) {
        url = `${url.split('?')[0]}?persona=${p.id}`;
        response = await request(url); continue;
      }
      const form = $('form').first();
      assert.equal(form.length, 1, 'Expected authentication form');
      const fields = new URLSearchParams();
      form.find('input[name]').each((_i, el) => { fields.set($(el).attr('name')!, $(el).attr('value') ?? ''); });
      const action = new URL(form.attr('action') ?? url, url);
      if (action.origin === idpOrigin) {
        const c = JSON.parse(Buffer.from($('pre').text(), 'base64url').toString()) as Challenge;
        assert.equal(c.publicKey, p.publicKey); assert.equal(c.personaId, p.id);
        assert.equal(c.audience, idpOrigin); assert.equal(c.action, 'login');
        fields.set('signature', b64(sign(null, context(c), p.keys.privateKey)));
        authenticated = true;
      } else if (action.pathname === '/oauth/finalize') {
        fields.set('username', username); provisioned = true;
      } else assert.ok(action.pathname === '/oauth/authorize', 'Unexpected form destination');
      url = action.href;
      response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: fields });
    }
    throw new Error('Too many authentication steps');
  }
  async function api(path: string, token: string) {
    const r = await fetch(`${gtsOrigin}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await r.json(); assert.ok(r.ok, 'Integration API request failed'); return data as any;
  }
  const accounts: any[] = [];
  const accessTokens: string[] = [];
  const statusIds: string[] = [];
  for (const [i, p] of personas.entries()) {
    const username = `persona_${i}`;
    const tokens = await login(p, username, true);
    accessTokens.push(tokens.access_token);
    const account = await api('/api/v1/accounts/verify_credentials', tokens.access_token);
    assert.equal(account.username, username); accounts.push(account);
    const status = await post(`${gtsOrigin}/api/v1/statuses`, { status: `Independent post from ${username}`, visibility: 'public' }, tokens.access_token);
    assert.equal(status.account.id, account.id);
    statusIds.push(status.id);
    const timeline = await api(`/api/v1/accounts/${account.id}/statuses`, tokens.access_token);
    assert.ok(timeline.some((item: any) => item.id === status.id), 'Posted status appears in account timeline');
    const fetched = await api(`/api/v1/statuses/${status.id}`, tokens.access_token);
    assert.equal(fetched.id, status.id); assert.match(fetched.content, new RegExp(username));
    const again = await login(p, username, false);
    assert.equal((await api('/api/v1/accounts/verify_credentials', again.access_token)).id, account.id);
  }
  assert.notEqual(accounts[0].id, accounts[1].id);
  assert.notEqual(accounts[0].url, accounts[1].url);

  async function stop(name: string) {
    const p = [...processes].reverse().find(item => item.name === name && item.child.exitCode === null);
    if (p) await new Promise<void>(resolve => { p.child.once('exit', () => resolve()); p.child.kill('SIGTERM'); });
  }
  async function restart(name: string, command: string, args: string[], env: Record<string, string>, ready: string) {
    await stop(name);
    await start(name, command, args, env, ready);
  }
  await restart('issuer', process.execPath, ['--import', 'tsx', 'src/issuer-server.ts'],
    issuerEnv, `${issuerOrigin}/public-key`);
  assert.equal(((await (await fetch(`${issuerOrigin}/public-key`)).json()) as any).publicKey, issuerKey);
  await restart('idp', process.execPath, ['--import', 'tsx', 'src/idp-server.ts'],
    { ...idpEnv, ISSUER_PUBLIC_KEY: issuerKey }, `${idpOrigin}/.well-known/openid-configuration`);
  for (const [i, p] of personas.entries()) {
    const tokens = await login(p, `persona_${i}`, false);
    assert.equal((await api('/api/v1/accounts/verify_credentials', tokens.access_token)).id, accounts[i].id);
  }

  if (graphical || elkEnabled) {
    await start('wallet', process.execPath, ['--import', 'tsx', 'src/wallet-server.ts'],
      { IDP_ORIGIN: idpOrigin, WALLET_ORIGIN: walletOrigin }, walletOrigin);
  }
  if (graphical) {
    await browserCoverage({ idpOrigin, gtsOrigin: gtsPublicOrigin, walletOrigin, app, callback, personas, accounts,
      restartIdp: () => restart('idp', process.execPath, ['--import', 'tsx', 'src/idp-server.ts'],
        { ...idpEnv, ISSUER_PUBLIC_KEY: issuerKey }, `${idpOrigin}/.well-known/openid-configuration`) });
  }

  let elkSession: Awaited<ReturnType<typeof elkCoverage>> | undefined;
  if (elkEnabled) {
    const elkHttpPort = await freePort();
    const elkTlsPort = await freePort();
    const elkOrigin = `https://127.0.0.1:${elkTlsPort}`;
    await start('elk', process.execPath, [resolve('.local/elk-0.15.0/.output/server/index.mjs')],
      { PORT: String(elkHttpPort), HOST: '127.0.0.1', NUXT_TELEMETRY_DISABLED: '1' }, `http://127.0.0.1:${elkHttpPort}`);
    const closeElkTls = await tlsFixture(elkTlsPort, elkHttpPort);
    t.after(closeElkTls);
    elkSession = await elkCoverage({ elkOrigin, gtsOrigin: gtsPublicOrigin, walletOrigin, idpOrigin, personas, accounts,
      restartIdp: () => restart('idp', process.execPath, ['--import', 'tsx', 'src/idp-server.ts'],
        { ...idpEnv, ISSUER_PUBLIC_KEY: issuerKey }, `${idpOrigin}/.well-known/openid-configuration`) });
  }

  // Read-only inspection: GoToSocial remains the sole owner of its database.
  const db = new DatabaseSync(resolve(runDir, 'sqlite.db'), { readOnly: true });
  try {
    const users = db.prepare('SELECT * FROM users ORDER BY id').all();
    assert.equal(users.length, 2);
    for (const p of personas) {
      const u = users.find(u => u.external_id === p.id);
      assert.ok(u); assert.equal(u.email, `${p.id}@personas.invalid`);
      assert.ok(u.confirmed_at, 'GoToSocial treats OIDC email as confirmed');
      assert.equal(u.admin, 0); assert.equal(u.approved, 1);
      assert.equal(u.sign_up_ip, null, 'Approved OIDC users have no retained signup IP in this release');
    }
    const dump: Record<string, unknown> = {};
    for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const name = String(table.name);
      dump[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    }
    const serialized = JSON.stringify(dump, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
    for (const forbidden of [credential.secret, credential.signature, issuerKey, ...admissionProofs, ...personas.map(p => p.publicKey)]) {
      assert.ok(!serialized.includes(forbidden), 'Credential material leaked into GoToSocial DB');
      assert.ok(!processes.find(p => p.name === 'gotosocial')!.logs.includes(forbidden), 'Credential material leaked into GoToSocial logs');
    }
    const summary = {
      version, archiveSha256, result: 'account checks passed; lifecycle checks pending', personas: 2,
      checks: ['same credential, separate accounts', 'fresh-cookie repeat login', 'OAuth client posting and retrieval',
        'synthetic unverified email accepted', 'OIDC emails internally marked confirmed', 'credential material absent from GoToSocial DB and logs'],
      limits: ['No remote federation test', 'Info logs retain callback codes/state and request timestamps; signup IP is null in inspected rows', 'Shared client and issuer are common metadata',
        'Expiration enforcement is validated below using the external worker'],
    };
    await writeFile(resolve(runDir, 'report.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  } finally { db.close(); }

  // Bootstrap a fixture-only operator through the supported CLI, never SQL writes.
  // Stop/restart GoToSocial so its user cache observes the changed admin flag.
  await stop('gotosocial');
  try {
    await promisify(execFile)(binary, ['--config-path', configPath, 'admin', 'account', 'promote', '--username', 'persona_1']);
  } catch { throw new Error('GoToSocial fixture operator promotion failed'); }
  await restart('gotosocial', binary, ['--config-path', configPath, 'server', 'start'], {}, `${gtsOrigin}/api/v1/instance`);
  const scope = 'read admin:read:accounts admin:write:accounts';
  app = await post(`${gtsOrigin}/api/v1/apps`, { client_name: 'Expiration worker fixture', redirect_uris: callback, scopes: scope });
  const operator = await login(personas[1], 'persona_1', false, scope);
  const runWorker = () => promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/expiration-worker.ts', '--once'], {
    env: diagnosticEnvironment({ AUTH_DB: expirationPath, GTS_ORIGIN: gtsPublicOrigin, GTS_ADMIN_TOKEN: operator.access_token, GTS_EXPIRATION_ACTION: 'suspend-and-delete' }),
  }).catch(() => { throw new Error('Expiration worker fixture failed'); });
  const streamUrl = new URL('/api/v1/streaming', gtsOrigin);
  streamUrl.protocol = 'ws:';
  streamUrl.searchParams.set('access_token', accessTokens[0]);
  streamUrl.searchParams.set('stream', 'user');
  const stream = new WebSocket(streamUrl);
  t.after(() => stream.close());
  let streamClosed = false;
  const streamEvents: string[] = [];
  stream.addEventListener('close', () => { streamClosed = true; });
  stream.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (typeof message.event === 'string') streamEvents.push(message.event);
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Stream connection timed out')), 5000);
    stream.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    stream.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Stream connection failed')); }, { once: true });
  });
  assert.ok(Date.now() < personas[0].expiresAt, 'Fixture setup must finish before expiration');
  await runWorker();
  assert.equal((await api('/api/v1/accounts/verify_credentials', accessTokens[0])).id, accounts[0].id);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, personas[0].expiresAt - Date.now()) + 20));
  // Existing application tokens still work until the worker enforces the deadline.
  assert.equal((await api('/api/v1/accounts/verify_credentials', accessTokens[0])).id, accounts[0].id);
  assert.equal(streamClosed, false, 'Expiry alone does not close an existing GoToSocial stream');
  const latePost = await post(`${gtsOrigin}/api/v1/statuses`, {
    status: 'Accepted during the eventual enforcement gap', visibility: 'public',
  }, accessTokens[0]);
  statusIds.push(latePost.id);
  let completed = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    await runWorker(); // New process each time proves the queue survives worker restarts.
    const q = new DatabaseSync(expirationPath, { readOnly: true });
    const job = q.prepare('SELECT completedAt FROM expirations WHERE personaId = ?').get(personas[0].id);
    q.close();
    if (job?.completedAt) { completed = true; break; }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(completed, 'Worker must confirm suspension');
  for (const [path, init] of [
    ['/api/v1/accounts/verify_credentials', {}],
    ['/api/v1/statuses', { method: 'POST', body: JSON.stringify({ status: 'Must be rejected' }) }],
  ] as const) {
    const r = await fetch(`${gtsOrigin}${path}`, { ...init, headers: {
      Authorization: `Bearer ${accessTokens[0]}`, 'Content-Type': 'application/json',
    } });
    assert.ok([401, 403].includes(r.status), `Expired token request returned ${r.status}`);
  }
  assert.equal((await api('/api/v1/accounts/verify_credentials', accessTokens[1])).id, accounts[1].id);
  if (elkSession) await elkSession.assertRejectedAfterEnforcement();
  await runWorker(); // Completed jobs do not need a repeated suspension.
  const removedIds = [statusIds[0], latePost.id];
  let localPostsRemoved = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const statuses = await Promise.all(removedIds.map(async id => (await fetch(`${gtsOrigin}/api/v1/statuses/${id}`,
      { headers: { Authorization: `Bearer ${accessTokens[1]}` } })).status));
    if (statuses.every(status => status === 404 || status === 410)) { localPostsRemoved = true; break; }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.ok(localPostsRemoved, 'Suspension eventually removes public access to expired-account posts');
  assert.equal((await api(`/api/v1/statuses/${statusIds[1]}`, accessTokens[1])).id, statusIds[1]);
  // Already-open streams are observed, not treated as an exact-time revocation boundary.
  const existingStreamClosedAfterEnforcement = streamClosed;
  stream.close();
  for (const record of processes.filter(p => p.name !== 'gotosocial')) {
    assert.ok(record.logs.split('\n').filter(Boolean).every(line => /^\{"event":"[a-z_]+"\}$/.test(line)),
      'Non-GoToSocial process diagnostics must contain only fixed event categories');
    for (const forbidden of [credential.secret, credential.signature, ...accessTokens, ...personas.map(p => p.id)])
      assert.ok(!record.logs.includes(forbidden), 'Sensitive value in non-GoToSocial diagnostics');
  }
  if (elkSession) await elkSession.close();
  await writeFile(resolve(runDir, 'expiration-report.json'), JSON.stringify({
    result: 'passed', oldTokenRejected: true, unexpiredAccountUnaffected: true,
    localPostsRemoved, postAcceptedBeforeEnforcement: true, existingStreamClosedAfterEnforcement,
    streamEventTypes: [...new Set(streamEvents)], graphical, elk: elkEnabled,
    remoteErasure: 'not established',
    restartSafe: true, action: 'suspend (includes deletion)',
  }, null, 2));
  console.log('External expiration worker: existing OAuth token rejected; unexpired account unaffected');
});
