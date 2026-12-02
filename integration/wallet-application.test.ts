import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import { loadRecord } from '../src/wallet.ts';
import { BrowserVault } from '../src/browser-vault.ts';
import { BbsCrypto } from '../src/crypto.ts';
import { indexedDB } from 'fake-indexeddb';

async function port() {
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const value = (server.address() as { port: number }).port;
  await new Promise<void>(r => server.close(() => r())); return value;
}
test('browser onboarding, operator issuance, BBS registration, encrypted export and restore', { timeout: 90000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-web-wallet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const issuer = `http://127.0.0.1:${await port()}`, idp = `http://127.0.0.1:${await port()}`, wallet = `http://localhost:${await port()}`;
  const callbackServer = httpServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<p>Application callback</p>'); });
  await new Promise<void>(resolve => callbackServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => callbackServer.close(() => resolve())));
  const callbackUri = `http://127.0.0.1:${(callbackServer.address() as { port: number }).port}/auth/callback`;
  const admin = 'test-operator-token-with-32-characters';
  async function start(file: string, env: Record<string, string>, url: string) {
    const child = spawn(process.execPath, ['--import', 'tsx', file], { env: diagnosticEnvironment(env), stdio: 'pipe' });
    captureDiagnostics(child, () => {});
    t.after(() => new Promise<void>(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', () => resolve()); child.kill(); }));
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(url)).ok) return; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('Fixture unavailable');
  }
  await start('src/issuer-server.ts', { ISSUER_ORIGIN: issuer, ISSUER_PORT: new URL(issuer).port, WALLET_ORIGIN: wallet, ISSUER_ADMIN_TOKEN: admin, ISSUER_KEY_FILE: join(directory, 'issuer.json') }, issuer + '/public-key');
  const { publicKey } = await (await fetch(issuer + '/public-key')).json() as any;
  await start('src/idp-server.ts', { IDP_ORIGIN: idp, ISSUER_PUBLIC_KEY: publicKey, WALLET_ORIGIN: wallet, AUTH_DB: join(directory, 'auth.db'), IDP_KEYS_FILE: join(directory, 'idp.json'), GTS_CLIENT_SECRET: admin, GTS_REDIRECT_URI: callbackUri }, idp + '/.well-known/openid-configuration');
  await start('src/wallet-server.ts', { IDP_ORIGIN: idp, ISSUER_ORIGIN: issuer, ISSUER_PUBLIC_KEY: publicKey, WALLET_ORIGIN: wallet }, wallet);
  for (const [origin, path] of [[issuer, '/credential-request'], [idp, '/admission/challenge']]) {
    assert.equal((await fetch(origin + path, { method: 'OPTIONS', headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  }
  assert.equal((await fetch(issuer + '/credential-requests')).status, 401);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext(); const page = await context.newPage();
  page.on('dialog', dialog => dialog.accept());
  await page.goto(wallet);
  await page.getByRole('heading', { name: 'GChat wallet' }).waitFor();
  await page.getByLabel('Wallet passphrase').fill('test wallet password');
  await page.getByRole('button', { name: 'Create wallet' }).focus();
  assert.equal(await page.evaluate(() => document.activeElement?.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  await page.getByRole('status').filter({ hasText: 'No available personas.' }).waitFor();
  await page.click('#request-credential'); await page.locator('#issuance').filter({ hasText: 'Pending' }).waitFor();
  const list = await (await fetch(issuer + '/credential-requests', { headers: { Authorization: `Bearer ${admin}` } })).json() as any[];
  assert.equal(list.length, 1);
  const decision = await fetch(issuer + '/credential-decision', { method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: list[0].id, state: 'approved' }) });
  assert.equal(decision.status, 200);
  await page.click('#check-request'); await page.locator('#issuance').filter({ hasText: 'approved' }).waitFor();
  await page.click('#receive'); await page.locator('#credentials').filter({ hasText: 'Valid until' }).waitFor();
  // Two independently generated Ed25519 keys and BBS proofs are accepted by the real IdP.
  const expiration = new Date(Date.now() + 3600000);
  const local = new Date(expiration.getTime() - expiration.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  await page.fill('#expiration', local);
  for (let count = 1; count <= 2; count++) {
    await page.click('#register');
    await page.waitForFunction(n => document.querySelectorAll('#personas p').length === n && !document.querySelector('#personas')!.textContent!.includes('Incomplete'), count);
  }
  await page.fill('#backup-passphrase', 'test backup password');
  const downloadPromise = page.waitForEvent('download'); await page.click('#export');
  const download = await downloadPromise; const backup = join(directory, 'backup.json'); await download.saveAs(backup);
  await page.locator('#backup-state').filter({ hasText: 'Export generated' }).waitFor();
  await page.selectOption('#export-scope', '1');
  await page.fill('#backup-passphrase', 'test backup password');
  const cliDownloadPromise = page.waitForEvent('download'); await page.click('#export');
  const cliFile = join(directory, 'cli-backup.json'); await (await cliDownloadPromise).saveAs(cliFile); chmodSync(cliFile, 0o600);
  const cliRecord = await loadRecord(cliFile, 'backup', 'test backup password') as any;
  assert.equal(cliRecord.kind, 'persona'); assert.ok(cliRecord.receipt);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(directory, `wallet-${width}.png`), fullPage: true, mask: [page.locator('#personas'), page.locator('#persona'), page.locator('#selected'), page.locator('#issuance'), page.locator('input')] });
  }
  // Node-side vault validates the browser-generated encrypted collection and BBS signature.
  Object.assign(globalThis, { indexedDB });
  const bbs = await BbsCrypto.create();
  const vault = await BrowserVault.open('browser-export-test', async record => bbs.checkCredential(record.publicKey, record.credential));
  t.after(() => vault.close()); await vault.initialize('node restore password');
  await vault.importFile(readFileSync(backup, 'utf8'), 'test backup password');
  const records = await vault.records();
  assert.equal(records.length, 3);
  const personas = records.filter(r => r.kind === 'persona');
  assert.equal(new Set(personas.map(r => r.record.publicKey)).size, 2);
  assert.ok(personas.every(r => r.receipt && r.receipt.expiresAt === new Date(local).getTime()));
  await page.getByRole('button', { name: 'Lock', exact: true }).click(); await page.locator('#unlocked').waitFor({ state: 'hidden' });
  assert.equal(await page.getByLabel('Wallet passphrase').inputValue(), '');
  await page.getByLabel('Wallet passphrase').fill('wrong wallet password');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Operation failed.' }).waitFor();
  await page.getByLabel('Wallet passphrase').fill('test wallet password');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Wallet unlocked.' }).waitFor();
  // A fresh browser profile restores only from the user-controlled file.
  const restored = await browser.newPage(); restored.on('dialog', dialog => dialog.accept());
  await restored.goto(wallet); await restored.fill('#passphrase', 'restored wallet password'); await restored.click('#create');
  await restored.getByText('No available personas.', { exact: true }).waitFor();
  await restored.setInputFiles('#file', backup); await restored.fill('#backup-passphrase', 'test backup password'); await restored.click('#import');
  await restored.waitForFunction(() => document.querySelectorAll('#personas p').length === 2);
  assert.equal(await restored.locator('#credentials p').count(), 1);

  // Different sites exercise Lax interaction cookies across the POST handoff.
  const auth = idp + '/auth?' + new URLSearchParams({ client_id: 'gotosocial', redirect_uri: callbackUri, response_type: 'code', scope: 'openid', state: 'browser-fallback-test' });
  for (const index of [-1, 0, 1]) {
    const denied = index === -1;
    await page.setViewportSize({ width: denied ? 1280 : 375, height: 800 });
    await page.goto(auth);
    await page.locator('#redirect-wallet').waitFor();
    const token = await page.locator('#approve').getAttribute('data-token');
    assert.ok(token);
    const request = page.waitForRequest(r => r.url() === wallet + '/approval' && r.method() === 'POST');
    await page.locator('#redirect-wallet button').click();
    assert.equal(new URLSearchParams((await request).postData()!).get('token'), token);
    await page.locator('#request').filter({ hasText: 'gotosocial' }).waitFor();
    assert.equal(page.url(), wallet + '/approval');
    assert.equal(await page.locator('#unlocked').isHidden(), true);
    if (denied) await page.click('#deny');
    else {
      await page.fill('#passphrase', 'test wallet password'); await page.click('#unlock');
      await page.getByText('Wallet unlocked.', { exact: true }).waitFor();
      assert.equal(await page.locator('#register').isEnabled(), true);
      await page.selectOption('#persona', personas[index].receipt!.id);
      await page.click('#approve');
    }
    await page.getByRole('heading', { name: 'Return to sign-in' }).waitFor();
    assert.equal(page.url(), idp + '/wallet-return');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(directory, `wallet-return-${denied ? 'desktop' : 'mobile'}.png`), fullPage: true });
    const failures: string[] = [];
    page.on('requestfailed', request => { failures.push(request.failure()?.errorText ?? 'failed'); });
    page.on('console', message => { if (message.type() === 'error') failures.push(message.text().includes('Content Security Policy') ? 'CSP violation' : 'browser error'); });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    try { await page.waitForURL(callbackUri + '?**', { timeout: 5000 }); }
    catch { throw new Error(`Fallback navigation failed: ${failures.join(',')}`); }
    const callback = new URL(page.url());
    assert.equal(callback.searchParams.get('state'), 'browser-fallback-test');
    assert.equal(callback.searchParams.get('error'), denied ? 'access_denied' : null);
    assert.equal(callback.searchParams.has('code'), !denied);
    if (!denied) {
      const response = await fetch(idp + '/token', { method: 'POST', headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`gotosocial:${admin}`).toString('base64')}`,
      }, body: new URLSearchParams({ grant_type: 'authorization_code',
        code: callback.searchParams.get('code')!, redirect_uri: callbackUri }) });
      assert.equal(response.status, 200);
      const tokens = await response.json() as { id_token: string };
      const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());
      assert.equal(claims.sub, personas[index].receipt!.id);
    }
    const replay = await fetch(idp + '/wallet-return', { method: 'POST', headers: { Origin: wallet, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) });
    assert.equal(replay.status, 400);
  }
  const tabs = await Promise.all([context.newPage(), context.newPage()]);
  const tabTokens: string[] = [];
  for (const tab of tabs) {
    await tab.goto(auth);
    tabTokens.push((await tab.locator('#approve').getAttribute('data-token'))!);
    await tab.locator('#redirect-wallet button').click();
    await tab.locator('#request').filter({ hasText: 'gotosocial' }).waitFor();
    assert.equal(await tab.locator('#unlocked').isHidden(), true);
  }
  assert.notEqual(tabTokens[0], tabTokens[1]);
  for (const tab of tabs.reverse()) {
    await tab.click('#deny');
    await tab.getByRole('button', { name: 'Continue', exact: true }).click();
    await tab.waitForURL(callbackUri + '?**');
    assert.equal(new URL(tab.url()).searchParams.get('error'), 'access_denied');
    await tab.close();
  }
  assert.equal((await fetch(wallet + '/approval', { method: 'POST', headers: { Origin: 'https://untrusted.invalid', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: 'A'.repeat(43) }) })).status, 403);
});
