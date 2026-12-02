import assert from 'node:assert/strict';
import { chromium, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomId } from '../src/protocol.ts';
import { saveRecord } from '../src/wallet.ts';

// Real GoToSocial OAuth client flow. No tracing, console forwarding, or raw browser errors.
export async function browserCoverage(fixture: {
  idpOrigin: string; gtsOrigin: string; walletOrigin: string; callback: string;
  app: { client_id: string; client_secret: string }; personas: any[]; accounts: any[];
  restartIdp: () => Promise<void>;
}) {
  const { idpOrigin, gtsOrigin, walletOrigin, app, callback, personas, accounts } = fixture;
  const directory = await mkdtemp(join(tmpdir(), 'gchat-gts-browser-'));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  let phase = 'launch';
  const responses: string[] = [];
  try {
    const backups: string[] = [];
    for (const [i, persona] of personas.entries()) {
      const path = join(directory, `persona-${i}.json`);
      await saveRecord(path, 'backup', { kind: 'persona', record: {
        audience: idpOrigin, publicKey: persona.publicKey, expiresAt: persona.expiresAt,
        privateKey: persona.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }, receipt: { id: persona.id, publicKey: persona.publicKey, expiresAt: persona.expiresAt } }, 'integration backup password');
      backups.push(path);
    }
    async function begin(page: Page) {
      const state = randomId();
      await page.goto(`${gtsOrigin}/oauth/authorize?${new URLSearchParams({ client_id: app.client_id,
        redirect_uri: callback, response_type: 'code', scope: 'read write', state })}`);
      await page.locator('#approve').waitFor();
      assert.equal(new URL(page.url()).origin, idpOrigin);
      return state;
    }
    async function popup(page: Page) {
      phase = 'open wallet';
      const opened = page.waitForEvent('popup');
      await page.locator('#approve').focus();
      await page.keyboard.press('Enter');
      const wallet = await opened;
      wallet.on('dialog', dialog => dialog.accept());
      await wallet.locator('#unlock').waitFor();
      assert.equal(new URL(wallet.url()).origin, walletOrigin);
      phase = 'create vault';
      await wallet.fill('#passphrase', 'integration wallet password');
      await wallet.click('#create');
      await wallet.getByText('No available personas.', { exact: true }).waitFor();
      for (const [index, backup] of backups.entries()) {
        phase = 'import backup';
        await wallet.setInputFiles('#file', backup);
        await wallet.fill('#backup-passphrase', 'integration backup password');
        await wallet.click('#import');
        await wallet.waitForFunction(count => document.querySelector<HTMLSelectElement>('#persona')?.options.length === count, index + 1);
        await wallet.waitForFunction(() => !(document.querySelector('#approve') as HTMLButtonElement).disabled);
      }
      return wallet;
    }
    for (const [i, width] of [1280, 375].entries()) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      try {
        const page = await context.newPage();
        context.on('response', response => {
          const url = new URL(response.url());
          const category = url.origin === idpOrigin ? (url.pathname === '/wallet-approval' ? 'handoff' : 'idp') : url.origin === gtsOrigin ? 'gts' : 'wallet';
          responses.push(`${category}:${response.status()}`);
        });
        let returned: URL | undefined;
        await page.route(`${callback}**`, async route => {
          returned = new URL(route.request().url());
          await route.fulfill({ contentType: 'text/plain', body: 'OAuth complete' });
        });
        phase = 'start OAuth';
        const state = await begin(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const wallet = await popup(page);
        await wallet.setViewportSize({ width, height: 800 });
        phase = 'select persona';
        await wallet.selectOption('#persona', personas[1 - i].id);
        await wallet.selectOption('#persona', personas[i].id);
        await wallet.waitForFunction(id => document.querySelector('#selected')?.textContent?.includes(id), personas[i].id);
        assert.ok(await wallet.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.equal(returned, undefined, 'Selection alone must not authorize OAuth');
        await page.screenshot({ path: join(directory, `idp-${width}.png`), fullPage: true });
        await wallet.screenshot({ path: join(directory, `wallet-${width}.png`), fullPage: true,
          mask: [wallet.locator('#selected'), wallet.locator('#persona'), wallet.locator('input')] });
        phase = 'approve wallet';
        await wallet.click('#approve');
        phase = 'authorize OAuth';
        await page.locator('form[action="/oauth/authorize"] button[type="submit"]').click();
        await page.getByText('OAuth complete', { exact: true }).waitFor();
        const target = new URL(page.url());
        assert.ok(returned);
        assert.equal(target.searchParams.get('state'), state);
        assert.equal(target.searchParams.get('error'), null);
        const tokenResponse = await fetch(`${gtsOrigin}/oauth/token`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: app.client_id,
            client_secret: app.client_secret, redirect_uri: callback, grant_type: 'authorization_code',
            code: target.searchParams.get('code') }) });
        assert.equal(tokenResponse.status, 200);
        const token = await tokenResponse.json() as { access_token: string };
        const accountResponse = await fetch(`${gtsOrigin}/api/v1/accounts/verify_credentials`, {
          headers: { Authorization: `Bearer ${token.access_token}` },
        });
        assert.equal(accountResponse.status, 200);
        assert.equal((await accountResponse.json() as { id: string }).id, accounts[i].id);
      } finally { await context.close(); }
    }
    for (const scenario of ['deny', 'restart', 'expiry', 'unavailable'] as const) {
      const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
      try {
        const page = await context.newPage();
        let oauthReturned = false;
        await page.route(`${callback}**`, async route => { oauthReturned = true; await route.fulfill({ body: 'Unexpected callback' }); });
        if (scenario === 'expiry') await page.clock.install();
        await begin(page);
        phase = scenario;
        if (scenario === 'expiry') {
          await page.clock.fastForward(120001);
          await page.getByRole('status').filter({ hasText: 'Approval expired' }).waitFor();
          assert.ok(await page.locator('#approve').isDisabled());
        } else if (scenario === 'unavailable') {
          await context.route(`${walletOrigin}/**`, route => route.abort());
          const opened = page.waitForEvent('popup');
          await page.click('#approve');
          const failed = await opened;
          await failed.close();
          await page.getByRole('status').filter({ hasText: 'Wallet closed' }).waitFor();
          assert.ok(await page.locator('#retry').isVisible());
        } else {
          const wallet = await popup(page);
          if (scenario === 'restart') {
            await fixture.restartIdp();
            phase = 'restart approval';
            await wallet.click('#approve');
            await wallet.getByRole('status').filter({ hasText: 'Approval unavailable' }).waitFor();
          } else {
            phase = 'denial callback';
            const rejected = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/callback');
            await wallet.click('#deny');
            assert.ok((await rejected).status() >= 400);
          }
        }
        assert.equal(oauthReturned, false, 'Failed approval must not return an OAuth code');
      } finally { await context.close(); }
    }
  } catch {
    throw new Error(`GoToSocial graphical acceptance failed at ${phase} (${responses.slice(-15).join(',')}; browser diagnostics withheld)`);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}
