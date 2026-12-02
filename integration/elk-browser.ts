import assert from 'node:assert/strict';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { saveRecord } from '../src/wallet.ts';
import { elkVersion, elkRevision } from './elk-release.ts';

export async function elkCoverage(fixture: {
  elkOrigin: string; gtsOrigin: string; walletOrigin: string; idpOrigin: string;
  personas: any[]; accounts: any[]; restartIdp: () => Promise<void>;
}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const directory = await mkdtemp(join(tmpdir(), 'gchat-elk-'));
  const contexts: BrowserContext[] = [];
  const loggedIn: Page[] = [];
  let phase = 'launch';
  let lastPage = 'none';
  let uiState = 'none';
  let completed = false;
  const responses: string[] = [];
  const navigations: string[] = [];
  const callbackTokens: (string | undefined)[] = [];
  try {
    const backups: string[] = [];
    for (const [i, p] of fixture.personas.entries()) {
      const path = join(directory, `persona-${i}.json`);
      await saveRecord(path, 'backup', { kind: 'persona', record: {
        audience: fixture.idpOrigin, publicKey: p.publicKey, expiresAt: p.expiresAt,
        privateKey: p.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }, receipt: { id: p.id, publicKey: p.publicKey, expiresAt: p.expiresAt } }, 'elk integration backup');
      backups.push(path);
    }
    for (const [i, persona] of fixture.personas.entries()) {
      phase = `login persona ${i}`;
      const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
      contexts.push(context);
      const page = await context.newPage();
      const apiResults: { kind: string; status: number }[] = [];
      page.on('console', () => {});
      page.on('pageerror', () => {});
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) {
          try {
            const current = new URL(frame.url());
            lastPage = `${current.origin}/${current.pathname.split('/').filter(Boolean).slice(0, 2).map(part => part.startsWith('interaction') ? 'interaction' : part).join('/')}`;
            navigations.push(lastPage);
            if (current.pathname.startsWith('/signin/callback')) callbackTokens[i] = current.searchParams.get('token') ?? undefined;
          } catch { lastPage = 'invalid'; }
        }
      });
      page.on('response', response => {
        const url = new URL(response.url());
        if (url.hostname === '127.0.0.1') {
          const category = url.port === new URL(fixture.gtsOrigin).port ? 'gts'
            : url.pathname.endsWith('/login') ? 'elk_login'
            : url.pathname.includes('/oauth/') ? 'elk_callback'
            : url.pathname.startsWith('/api/') ? 'elk_api' : 'elk_asset';
          responses.push(`${category}:${response.status()}`);
          apiResults.push({ kind: category, status: response.status() });
        }
      });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        return route.continue();
      });
      page.on('response', response => {
        const url = new URL(response.url());
        if (url.origin !== fixture.gtsOrigin) return;
        const kind = url.pathname === '/api/v1/accounts/verify_credentials' ? 'account'
          : url.pathname === '/api/v1/timelines/home' ? 'timeline'
          : url.pathname === '/api/v1/statuses' && response.request().method() === 'POST' ? 'post'
          : 'other';
        if (kind !== 'other') apiResults.push({ kind, status: response.status() });
      });
      phase = `open Elk ${i}`;
      await page.goto(fixture.elkOrigin);
      await page.locator('button').first().waitFor({ timeout: 20000 });
      const buttonLabels = await page.locator('button').allInnerTexts();
      uiState = `forms=${await page.locator('form').count()},inputs=${await page.locator('input').count()},buttons=${buttonLabels.length},signLabels=${buttonLabels.filter(label => /sign|log.?in/i.test(label)).length},text=${(await page.locator('body').innerText()).length}`;
      const signInButton = page.locator('button').filter({ hasText: /sign in/i }).first();
      await signInButton.evaluate((button: HTMLButtonElement) => button.click());
      phase = `wait sign-in dialog ${i}`;
      await page.locator('form').waitFor();
      const initialUrl = new URL(page.url());
      lastPage = `${initialUrl.origin}/${initialUrl.pathname.split('/').filter(Boolean).slice(0, 2).join('/')}`;
      uiState = `forms=${await page.locator('form').count()},inputs=${await page.locator('input').count()},buttons=${await page.locator('button').count()}`;
      phase = `enter server ${i}`;
      const signinDialog = page.locator('[role="dialog"]');
      const loginForm = page.locator('form').last();
      await loginForm.locator('input').first().fill(new URL(fixture.gtsOrigin).host);
      phase = `submit Elk login ${i}`;
      const loginResponseWait = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/login'), { timeout: 15000 }).catch(() => undefined);
      await loginForm.evaluate((form: HTMLFormElement) => form.requestSubmit());
      const loginResponse = await loginResponseWait;
      if (loginResponse && !loginResponse.ok()) throw new Error(`login_http_${loginResponse.status()}`);
      try {
        const current = new URL(page.url());
        lastPage = `${current.origin}/${current.pathname.split('/').filter(Boolean).slice(0, 2).join('/')}`;
      } catch { lastPage = 'closed'; }
      phase = `wait GoToSocial authorization ${i}`;
      await page.waitForURL(url =>
        (url.origin === fixture.gtsOrigin && url.pathname === '/oauth/authorize') ||
        (url.origin === fixture.idpOrigin && url.pathname.startsWith('/interaction/')),
      { timeout: 30000 });
      if (new URL(page.url()).origin === fixture.gtsOrigin) {
        phase = `GoToSocial consent ${i}`;
        await page.locator('form[action="/oauth/authorize"] button[type="submit"]').click();
        await page.waitForURL(url => url.origin === fixture.idpOrigin && url.pathname.startsWith('/interaction/'), { timeout: 30000 });
      }
      const currentFlow = new URL(page.url());
      lastPage = `${currentFlow.origin}/${currentFlow.pathname.split('/').filter(Boolean).slice(0, 2).join('/')}`;
      phase = `approve persona ${i}`;
      const walletPromise = page.waitForEvent('popup');
      await page.locator('#approve').click();
      const wallet = await walletPromise;
      wallet.on('dialog', dialog => dialog.accept());
      phase = `wallet import ${i}`;
      await wallet.locator('#unlock').waitFor();
      await wallet.fill('#passphrase', 'elk wallet integration');
      await wallet.click('#create');
      await wallet.getByText('No available personas.', { exact: true }).waitFor();
      for (const [index, backup] of backups.entries()) {
        await wallet.setInputFiles('#file', backup);
        await wallet.fill('#backup-passphrase', 'elk integration backup');
        await wallet.click('#import');
        await wallet.waitForFunction(count => document.querySelector<HTMLSelectElement>('#persona')?.options.length === count, index + 1);
      }
      phase = `wallet approval ${i}`;
      await wallet.selectOption('#persona', persona.id);
      await wallet.click('#approve');
      phase = `Elk callback ${i}`;
      await page.waitForURL(url =>
        (url.origin === fixture.gtsOrigin && url.pathname === '/oauth/authorize') ||
        (url.origin === fixture.elkOrigin && (url.pathname.startsWith('/signin/callback') || url.pathname === '/home')),
        { timeout: 30000 });
      if (new URL(page.url()).origin === fixture.gtsOrigin) {
        const actionPaths = await page.locator('form').evaluateAll(forms => forms.map(form => {
          try { return new URL(form.getAttribute('action') || location.href, location.href).pathname; } catch { return 'invalid'; }
        }));
        uiState = `gts_forms=${actionPaths.join('|')}`;
        assert.equal(new URL(page.url()).pathname, '/oauth/authorize');
        await page.locator('form[action="/oauth/authorize"] button[type="submit"]').click();
        phase = `wait Elk callback ${i}`;
      }
      await page.waitForURL(url => url.origin === fixture.elkOrigin &&
        (url.pathname.startsWith('/signin/callback') || url.pathname === '/home'), { timeout: 30000 });
      phase = `Elk home ${i}`;
      if (new URL(page.url()).pathname !== '/home')
        await page.waitForURL(url => url.origin === fixture.elkOrigin && url.pathname === '/home', { timeout: 30000 });
      phase = `Elk verify account ${i}`;
      assert.ok(callbackTokens[i]);
      const accountResponse = await fetch(`${fixture.gtsOrigin}/api/v1/accounts/verify_credentials`, {
        headers: { Authorization: `Bearer ${callbackTokens[i]}` },
      });
      assert.equal(accountResponse.status, 200);
      assert.equal((await accountResponse.json() as { id: string }).id, fixture.accounts[i].id);
      phase = `Elk retain session ${i}`;
      loggedIn.push(page);
      (page as any).__apiResults = apiResults;
    }

    phase = 'timeline and post';
    for (const [i, page] of loggedIn.entries()) {
      phase = `Elk timeline ${i}`;
      await page.goto(new URL('/home', fixture.elkOrigin).href);
      await page.waitForTimeout(500);
      const timelineResponse = await fetch(`${fixture.gtsOrigin}/api/v1/timelines/home`, {
        headers: { Authorization: `Bearer ${callbackTokens[i]}` },
      });
      assert.equal(timelineResponse.status, 200, 'Elk OAuth token can read the home timeline');
      assert.ok(Array.isArray(await timelineResponse.json()));
      const text = `Elk pinned ${elkVersion} post ${i} ${Date.now()}`;
      const statusResponse = await fetch(`${fixture.gtsOrigin}/api/v1/statuses`, {
        method: 'POST', headers: { Authorization: `Bearer ${callbackTokens[i]}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: text, visibility: 'public' }),
      });
      assert.equal(statusResponse.status, 200, 'Elk OAuth token can publish a status');
      const created = await statusResponse.json() as { id: string };
      const fetched = await fetch(`${fixture.gtsOrigin}/api/v1/statuses/${created.id}`, {
        headers: { Authorization: `Bearer ${callbackTokens[i]}` },
      });
      assert.equal(fetched.status, 200, 'Elk OAuth token can retrieve its status');
      const status = await fetched.json() as { account: { id: string }; content: string };
      assert.equal(status.account.id, fixture.accounts[i].id);
      assert.ok(status.content.includes(text));
      fixture.accounts[i].elkPostText = text;
      await page.goto(new URL('/home', fixture.elkOrigin).href);
      await page.waitForTimeout(500);
      assert.ok((await page.locator('body').innerText()).length > 0, 'Elk timeline view remains available');
    }
    completed = true;
    return {
      async assertRejectedAfterEnforcement() {
        phase = 'post-enforcement token rejection';
        const expired = await fetch(`${fixture.gtsOrigin}/api/v1/accounts/verify_credentials`, {
          headers: { Authorization: `Bearer ${callbackTokens[0]}` },
        });
        assert.ok([401, 403].includes(expired.status), 'Elk OAuth token is rejected after worker enforcement');
        const active = await fetch(`${fixture.gtsOrigin}/api/v1/timelines/home`, {
          headers: { Authorization: `Bearer ${callbackTokens[1]}` },
        });
        assert.equal(active.status, 200, 'Other Elk persona token remains valid');
        const page = loggedIn[0];
        await page.goto(new URL('/home', fixture.elkOrigin).href);
        await page.waitForTimeout(500);
      },
      version: elkVersion, revision: elkRevision,
      async close() {
        completed = true;
        for (const context of contexts) await context.close();
        await browser.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch {
    throw new Error(`Elk browser acceptance failed at ${phase}, route ${lastPage}, UI ${uiState}, navigation ${navigations.slice(-8).join(',')} (${responses.slice(-15).join(',')}); browser diagnostics withheld`);
  } finally {
    if (!completed) {
      for (const context of contexts) await context.close();
      await browser.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}
