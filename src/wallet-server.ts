import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { errors, listenHost, listenPort, localApp, originUrl } from './http.ts';
import express from 'express';
import { z } from 'zod';
import { html } from './interaction-ui.ts';
import { encoded } from './protocol.ts';

const origin = originUrl(process.env.WALLET_ORIGIN ?? 'http://127.0.0.1:3002');
const idp = originUrl(process.env.IDP_ORIGIN ?? 'http://127.0.0.1:3000');
const issuer = originUrl(process.env.ISSUER_ORIGIN ?? 'http://127.0.0.1:3001');
const issuerKey = process.env.ISSUER_PUBLIC_KEY ? encoded(96).parse(process.env.ISSUER_PUBLIC_KEY) : '';
if (origin.startsWith('https:') && (!idp.startsWith('https:') || !issuer.startsWith('https:'))) throw new Error('HTTPS wallet requires HTTPS services');
if (origin === idp || origin === issuer) throw new Error('Wallet must use a separate origin');
const bundle = await build({ logLevel: 'silent', entryPoints: ['src/wallet-browser.ts', 'src/wallet-worker.ts'], outdir: 'out', bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', inject: ['src/browser-bbs-platform.ts'], alias: { crypto: './src/browser-bbs-platform.ts' } });
const app = localApp(origin);
app.use((_req, res, next) => {
  res.set('Referrer-Policy', 'strict-origin');
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src ${idp} ${issuer}; frame-ancestors 'none'; base-uri 'none'; form-action ${idp}`);
  next();
});
for (const file of bundle.outputFiles) app.get(file.path.endsWith('wallet-worker.js') ? '/wallet-worker.js' : '/wallet.js', (_req, res) => res.type('js').send(file.text));
app.get('/wallet.css', (_req, res) => res.type('css').send(readFileSync(new URL('./wallet.css', import.meta.url), 'utf8')));
app.post('/approval', express.urlencoded({ extended: false, limit: '1kb' }), (req, res, next) => {
  if (req.headers.origin !== idp) { res.sendStatus(403); return; }
  res.locals.approvalToken = z.object({ token: encoded(32) }).strict().parse(req.body).token;
  next();
});
app.all(['/', '/approval'], (req, res) => {
  if (!(req.method === 'GET' && req.path === '/') && !(req.method === 'POST' && res.locals.approvalToken)) { res.sendStatus(405); return; }
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GChat wallet</title><link rel="stylesheet" href="/wallet.css"></head><body data-approval="${html(res.locals.approvalToken ?? '')}" data-idp="${html(idp)}" data-issuer="${html(issuer)}" data-key="${issuerKey}"><main>
<header><h1>GChat wallet</h1><button id="lock">Lock</button></header><p id="request">No sign-in request</p><p id="status" role="status" aria-live="polite"></p>
<section><h2>Wallet access</h2><label>Wallet passphrase<input id="passphrase" type="password" autocomplete="off"></label><button id="unlock">Unlock</button><button id="create">Create wallet</button><p>Lost keys and passphrases cannot be recovered without a usable encrypted backup. Clearing site data can destroy this wallet.</p><p id="persistence"></p></section>
<div id="unlocked" hidden>
<section><h2>Credentials</h2><p>Issuer: ${html(issuer)}</p>${issuerKey ? '' : '<p>Credential service unavailable: trusted issuer key not configured.</p>'}<div id="credentials"></div><button id="request-credential" ${issuerKey ? '' : 'disabled'}>Request issuer approval</button><button id="check-request" disabled>Check approval</button><button id="receive" disabled>Receive credential</button><p id="issuance" role="status"></p><label>Credential JSON<input id="credential-file" type="file" accept="application/json,.json"></label><button id="import-credential" ${issuerKey ? '' : 'disabled'}>Import credential</button></section>
<section><h2>Personas</h2><div id="personas"></div><label>Credential<select id="credential"></select></label><label>Absolute expiration (local time)<input id="expiration" type="datetime-local"></label><button id="register" ${issuerKey ? '' : 'disabled'}>Create persona</button></section>
<section><h2>Encrypted backup</h2><p id="backup-state"></p><label>Encrypted wallet or CLI backup<input id="file" type="file" accept="application/json,.json"></label><label>Backup passphrase<input id="backup-passphrase" type="password" autocomplete="off"></label><button id="import">Import</button><label>Export contents<select id="export-scope"><option value="all">Full wallet</option></select></label><button id="export">Export wallet</button><p>A generated download does not prove a safe backup. Keep the file and passphrase separately. Restoring does not renew expired or revoked accounts.</p></section>
</div><section><h2>Approve sign-in</h2><label>Persona and expiration<select id="persona"></select></label><p id="selected"></p><button id="approve" disabled>Approve sign-in</button><button id="deny">Deny</button></section>
</main><script type="module" src="/wallet.js"></script></body></html>`);
});
app.use(errors);
app.listen(listenPort('WALLET_PORT', Number(new URL(origin).port) || 3002), listenHost('WALLET_HOST'), () => diagnostic('wallet_ready'));
