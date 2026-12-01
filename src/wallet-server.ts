import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import { build } from 'esbuild';
import { errors, listenHost, listenPort, localApp, originUrl } from './http.ts';

const origin = originUrl(process.env.WALLET_ORIGIN ?? 'http://127.0.0.1:3002');
const idp = originUrl(process.env.IDP_ORIGIN ?? 'http://127.0.0.1:3000');
if (origin.startsWith('https:') && !idp.startsWith('https:')) throw new Error('HTTPS wallet requires HTTPS IdP');
if (origin === idp) throw new Error('Wallet must use a separate origin');
const bundle = await build({ logLevel: 'silent', entryPoints: ['src/wallet-browser.ts'], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022' });
const app = localApp(origin);
app.use((_req, res, next) => {
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${idp}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  next();
});
app.get('/wallet.js', (_req, res) => res.type('js').send(bundle.outputFiles[0].text));
app.get('/wallet.css', (_req, res) => res.type('css').send(`body{font:16px system-ui;color:#202124;background:#fff;margin:0}main{max-width:640px;margin:24px auto;padding:0 20px}h1{font-size:26px}h2{font-size:18px}section{border-top:1px solid #ccc;padding:16px 0}label{display:block;margin:12px 0}input,select,button{font:inherit;box-sizing:border-box;max-width:100%}input,select{display:block;width:100%;padding:8px}button{padding:8px 14px;margin:4px 4px 4px 0;cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #087f5b}#approve{background:#087f5b;color:white;border:1px solid #087f5b}button:disabled{opacity:.5}p{overflow-wrap:anywhere}#status{color:#9c341b;min-height:24px}`));
app.get('/', (_req, res) => res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GChat wallet</title><link rel="stylesheet" href="/wallet.css"></head><body data-idp="${idp}"><main><h1>GChat wallet</h1><p id="request">No sign-in request</p><section><h2>Unlock wallet</h2><label>Wallet passphrase<input id="passphrase" type="password" autocomplete="off"></label><button id="unlock">Unlock</button><button id="create">Create wallet</button><button id="lock">Lock</button></section><section><h2>Import persona</h2><label>Encrypted persona backup<input id="file" type="file" accept="application/json,.json"></label><label>Backup passphrase<input id="backup-passphrase" type="password" autocomplete="off"></label><button id="import">Import</button></section><section><h2>Approve sign-in</h2><label>Persona and expiration<select id="persona"></select></label><p id="selected"></p><button id="approve" disabled>Approve sign-in</button><button id="deny">Deny</button></section><p id="status" role="status" aria-live="polite"></p></main><script type="module" src="/wallet.js"></script></body></html>`));
app.use(errors);
app.listen(listenPort('WALLET_PORT', Number(new URL(origin).port) || 3002), listenHost('WALLET_HOST'), () => diagnostic('wallet_ready'));
