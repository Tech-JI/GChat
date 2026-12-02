import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import express from 'express';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { BbsCrypto } from '../src/crypto.ts';
import { Personas } from '../src/personas.ts';
import { WalletHandoffs } from '../src/wallet-handoff.ts';
import { b64, context } from '../src/protocol.ts';
import { loginPage } from '../src/interaction-ui.ts';
import { saveRecord } from '../src/wallet.ts';

// Run separately: npm run test:wallet-browser (requires Playwright Chromium).
test('isolated wallet popup imports encrypted persona, explicitly approves, and denies', { timeout: 60000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-browser-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const idp = `http://127.0.0.1:${(server.address() as any).port}`;
  const walletOrigin = 'http://127.0.0.1:3098';
  const crypto = await BbsCrypto.create(), issuer = crypto.issuer();
  const personas = new Personas(crypto, issuer.publicKey, idp);
  const keys = generateKeyPairSync('ed25519');
  const publicKey = b64(keys.publicKey.export({ format: 'der', type: 'spki' }));
  const c = personas.registration(publicKey, Date.now() + 3600000);
  const receipt = personas.register({ nonce: c.nonce, signature: b64(sign(null, context(c), keys.privateKey)), presentation: crypto.present(issuer.publicKey, issuer.issue(), c) });
  const handoffs = new WalletHandoffs(personas);
  let completed = 0;
  app.use(express.json(), express.urlencoded({ extended: false }));
  app.use('/wallet-approval', (req, res, next) => {
    assert.equal(req.headers.origin, walletOrigin);
    res.set({ 'Access-Control-Allow-Origin': walletOrigin, 'Access-Control-Allow-Headers': 'Content-Type' });
    if (req.method === 'OPTIONS') { res.sendStatus(204); return; } next();
  });
  app.post('/wallet-approval', (req, res) => res.json(req.body.action === 'context' ? handoffs.context(req.body.token) : handoffs.challenge(req.body.token, req.body.persona)));
  app.get('/wallet-login.js', (_req, res) => res.type('js').send(readFileSync('src/interaction-browser.js')));
  app.get('/interaction.css', (_req, res) => res.type('css').send(readFileSync('src/interaction.css')));
  app.get(['/', '/interaction/interaction'], (_req, res) => {
    const token = handoffs.create('interaction', 'gotosocial');
    res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
    res.send(loginPage({ uid: 'interaction', client: 'gotosocial', scopes: 'openid email profile', wallet: walletOrigin, token, expiresAt: handoffs.context(token).expiresAt }));
  });
  app.post('/interaction/interaction/wallet', (req, res) => {
    if (req.body.signature) { assert.equal(handoffs.finish(req.body.token, 'interaction', 'gotosocial', req.body.signature).id, receipt.id); completed++; res.send('Approved'); }
    else { handoffs.cancel(req.body.token); res.send('Denied'); }
  });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/wallet-server.ts'], { env: diagnosticEnvironment({ IDP_ORIGIN: idp, WALLET_ORIGIN: walletOrigin }), stdio: 'pipe' });
  captureDiagnostics(child, () => {});
  t.after(() => child.kill());
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(walletOrigin)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on('popup', popup => popup.on('dialog', dialog => dialog.accept()));
  await page.goto(idp);
  await page.getByRole('heading', { name: 'Sign in with your wallet' }).waitFor();
  await page.getByRole('region', { name: 'Requesting application' }).waitFor();
  await page.getByRole('region', { name: 'Choose a persona' }).waitFor();
  await page.getByRole('status').filter({ hasText: 'Ready to connect to your wallet.' }).waitFor();
  await page.screenshot({ path: join(directory, 'idp-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 375, height: 667 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(directory, 'idp-mobile.png'), fullPage: true });
  await page.locator('#approve').focus();
  const popupPromise = page.waitForEvent('popup'); await page.keyboard.press('Enter'); const popup = await popupPromise;
  await popup.waitForSelector('#unlock');
  await popup.getByLabel('Wallet passphrase').fill('test wallet password');
  await popup.getByRole('button', { name: 'Create wallet' }).focus();
  await popup.keyboard.press('Enter');
  await popup.getByText('No available personas.', { exact: true }).waitFor();
  const backup = join(directory, 'persona.json');
  await saveRecord(backup, 'backup', { kind: 'persona', record: { audience: idp, publicKey, privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), expiresAt: receipt.expiresAt }, receipt }, 'test backup password');
  await popup.setInputFiles('#file', backup);
  await popup.fill('#backup-passphrase', 'test backup password'); await popup.click('#import');
  await popup.waitForFunction(() => !(document.querySelector('#approve') as HTMLButtonElement).disabled);
  assert.equal(completed, 0);
  assert.ok((await popup.locator('#selected').textContent())?.includes(receipt.id));
  await popup.screenshot({ path: join(directory, 'wallet-desktop.png'), mask: [popup.locator('#selected'), popup.locator('#persona'), popup.locator('#personas'), popup.locator('input')], fullPage: true });
  await popup.setViewportSize({ width: 375, height: 667 });
  assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await popup.screenshot({ path: join(directory, 'wallet-mobile.png'), mask: [popup.locator('#selected'), popup.locator('#persona'), popup.locator('#personas'), popup.locator('input')], fullPage: true });
  await popup.click('#approve'); await page.getByText('Approved', { exact: true }).waitFor();
  assert.equal(completed, 1);
  await page.goto(idp);
  const deniedPromise = page.waitForEvent('popup'); await page.click('#approve'); const denied = await deniedPromise;
  await denied.locator('#request').filter({ hasText: 'gotosocial' }).waitFor();
  await denied.click('#deny'); await page.getByText('Denied', { exact: true }).waitFor();
  assert.equal(completed, 1);
  await page.goto(idp);
  const closedPromise = page.waitForEvent('popup'); await page.click('#approve'); const closed = await closedPromise;
  await closed.close();
  await page.getByRole('status').filter({ hasText: 'Wallet closed' }).waitFor();
  const previous = await page.locator('#approve').getAttribute('data-token');
  await page.locator('#retry').focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(old => document.querySelector<HTMLButtonElement>('#approve')?.dataset.token !== old, previous);
  assert.throws(() => handoffs.context(previous!));
  await page.evaluate(() => { window.open = () => null; });
  await page.click('#approve');
  await page.getByRole('status').filter({ hasText: 'Allow popups' }).waitFor();
  await page.clock.install();
  await page.goto(idp);
  await page.clock.fastForward(120001);
  await page.getByRole('status').filter({ hasText: 'Approval expired' }).waitFor();
  assert.equal(await page.locator('#approve').isDisabled(), true);
  assert.equal(await page.locator('#retry').isVisible(), true);
});
