import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import express, { type ErrorRequestHandler } from 'express';
import Provider, { errors as oidcErrors, interactionPolicy } from 'oidc-provider';
import { z } from 'zod';
import { BbsCrypto } from './crypto.ts';
import { Personas } from './personas.ts';
import { b64, bytes, encoded, publicKeySchema } from './protocol.ts';
import { ExpirationQueue } from './expiration.ts';
import { durableIdp } from './durable.ts';
import { html, interactionPage, loginPage, interactionFailure } from './interaction-ui.ts';
import { WalletHandoffs } from './wallet-handoff.ts';
import { readFileSync } from 'node:fs';
import { env, errors, listenHost, listenPort, localApp, originUrl, secret } from './http.ts';

const origin = originUrl(process.env.IDP_ORIGIN ?? 'http://127.0.0.1:3000');
const secureCookies = new URL(origin).protocol === 'https:';
const issuerKey = encoded(96).parse(env('ISSUER_PUBLIC_KEY'));
const clientSecret = secret('GTS_CLIENT_SECRET');
if (clientSecret.length < 32) throw new Error('GTS_CLIENT_SECRET must contain at least 32 characters');
const redirect = new URL(env('GTS_REDIRECT_URI'));
if (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(redirect.hostname)))
  throw new Error('GoToSocial redirect must use HTTPS or loopback HTTP');
if (redirect.username || redirect.password || redirect.hash || redirect.search || redirect.pathname !== '/auth/callback' ||
    (secureCookies && redirect.protocol !== 'https:')) throw new Error('Invalid GoToSocial callback');
const authDbPath = process.env.AUTH_DB ?? process.env.EXPIRATION_DB ?? '.local/auth.db';
const expirationQueue = new ExpirationQueue(authDbPath);
const personas = new Personas(await BbsCrypto.create(), issuerKey, origin, Date.now, undefined, expirationQueue, redirect.origin);
const idpState = durableIdp(process.env.IDP_KEYS_FILE ?? '.local/idp-keys.json');
// Account lookup covers session reuse, code exchange, and UserInfo.
function eligible(id: string) {
  try { return personas.active(id); }
  catch (error) { expirationQueue.revokePersona(id); throw error; }
}
const policy = interactionPolicy.base();
// A session identifies the previous persona, not approval for a new sign-in.
policy.get('login')!.checks.add(new interactionPolicy.Check(
  'fresh_persona_approval', 'Fresh persona approval is required', 'login_required',
  ctx => !ctx.oidc.result?.login,
));
const provider = new Provider(origin, {
  adapter: (model: string) => expirationQueue.oidcAdapter(model, id => {
    try { eligible(id); return true; } catch { return false; }
  }, detail => new oidcErrors.InvalidGrant(detail)),
  clients: [{ client_id: 'gotosocial', client_secret: clientSecret,
    redirect_uris: [redirect.href], response_types: ['code'], grant_types: ['authorization_code'],
    token_endpoint_auth_method: 'client_secret_basic' }],
  jwks: { keys: [{ ...idpState.signingJwk, kid: idpState.signingKid, use: 'sig', alg: 'RS256' }] },
  cookies: { keys: idpState.cookieKeys,
    long: { httpOnly: true, secure: secureCookies, sameSite: 'lax' },
    short: { httpOnly: true, secure: secureCookies, sameSite: 'lax' } },
  features: { devInteractions: { enabled: false } },
  // GoToSocial reads profile/email from the ID token, not the UserInfo endpoint.
  conformIdTokenClaims: false,
  claims: { openid: ['sub'], email: ['email', 'email_verified'] },
  scopes: ['openid', 'email', 'profile'],
  ttl: { Session: 3600, AccessToken: 300, IdToken: 300, Interaction: 300, Grant: 300 },
  interactions: { policy, url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
  async findAccount(_ctx, id) {
    try { eligible(id); } catch { return undefined; }
    return { accountId: id, async claims() { eligible(id); return personas.claims(id); } };
  },
});
provider.proxy = secureCookies;
provider.on('server_error', () => diagnostic('provider_error'));
const walletOrigin = originUrl(process.env.WALLET_ORIGIN ?? 'http://127.0.0.1:3002');
if (secureCookies && !walletOrigin.startsWith('https:')) throw new Error('HTTPS IdP requires HTTPS wallet');
if (walletOrigin === origin || walletOrigin === redirect.origin) throw new Error('Wallet must use a separate origin');
const handoffs = new WalletHandoffs(personas);
const app = localApp(origin);
const json = express.json({ limit: '8kb' });
app.get('/interaction.css', (_req, res) => res.type('css').send(readFileSync(new URL('./interaction.css', import.meta.url), 'utf8')));
app.use('/interaction', (_req, res, next) => {
  // Chromium suppresses the Origin of form POSTs under no-referrer. Send only
  // the origin so same-origin CSRF validation works without leaking path/query.
  res.set('Referrer-Policy', 'strict-origin');
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; object-src 'none'; form-action 'self' ${redirect.origin} ${walletOrigin}; base-uri 'none'; frame-ancestors 'none'`);
  next();
});
app.get('/wallet-login.js', (_req, res) => res.type('js').send(readFileSync(new URL('./interaction-browser.js', import.meta.url), 'utf8')));
app.use('/wallet-approval', (req, res, next) => {
  if (req.path !== '/' || req.headers.origin !== walletOrigin) { res.sendStatus(403); return; }
  res.set({ 'Access-Control-Allow-Origin': walletOrigin, 'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '300' });
  if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
  next();
});
app.post('/wallet-approval', json, (req, res) => {
  const body = z.discriminatedUnion('action', [
    z.object({ token: encoded(32), action: z.literal('context') }).strict(),
    z.object({ token: encoded(32), action: z.literal('cancel') }).strict(),
    z.object({ token: encoded(32), action: z.literal('challenge'), persona: encoded(32) }).strict(),
  ]).parse(req.body);
  if (body.action === 'context') res.json(handoffs.context(body.token));
  else if (body.action === 'cancel') { handoffs.cancel(body.token); res.json({ cancelled: true }); }
  else res.json(handoffs.challenge(body.token, encoded(32).parse(body.persona)));
});
app.post('/wallet-return', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
  if (req.headers.origin !== walletOrigin) { res.sendStatus(403); return; }
  const body = z.object({ token: encoded(32), signature: encoded(64).optional() }).strict().parse(req.body);
  const context = handoffs.context(body.token);
  // A same-origin continuation restores Lax-cookie access without weakening the
  // cookie-bound interaction endpoint or putting the result in a redirect URL.
  res.set('Referrer-Policy', 'strict-origin');
  res.set('Content-Security-Policy', `default-src 'none'; style-src 'self'; form-action 'self' ${redirect.origin}; base-uri 'none'; frame-ancestors 'none'`);
  res.type('html').send(interactionPage('Return to sign-in', `<form method="post" action="/interaction/${encodeURIComponent(context.interaction)}/wallet"><input type="hidden" name="token" value="${html(body.token)}">${body.signature ? `<input type="hidden" name="signature" value="${html(body.signature)}">` : ''}<button>Continue</button></form>`));
});
app.post('/interaction/:uid/wallet', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  if (req.headers.origin !== origin) { res.sendStatus(403); return; }
  const details = await provider.interactionDetails(req, res);
  if (details.uid !== req.params.uid) throw new Error('Wrong interaction');
  if (details.prompt.name !== 'login') throw new Error('Wrong interaction');
  const body = z.object({ token: encoded(32), signature: encoded(64).optional() }).strict().parse(req.body);
  if (!body.signature) {
    handoffs.cancel(body.token, details.uid);
    await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'Wallet approval cancelled' }, { mergeWithLastSubmission: false });
    return;
  }
  let p;
  const retry = `/interaction/${encodeURIComponent(details.uid)}`;
  try { handoffs.context(body.token); }
  catch {
    res.status(400).type('html').send(interactionFailure('Approval unavailable', 'This approval expired or was cleared when the identity provider restarted. Request a fresh approval.', retry));
    return;
  }
  try { p = handoffs.finish(body.token, details.uid, String(details.params.client_id), body.signature); }
  catch {
    res.status(400).type('html').send(interactionFailure('Sign-in could not be verified', 'The signature could not be accepted or the selected persona is unavailable. Choose a persona in your wallet and approve again.', retry));
    return;
  }
  await provider.interactionFinished(req, res, { login: { accountId: p.id, remember: false } }, { mergeWithLastSubmission: false });
});
app.use(['/admission/challenge', '/admission/register'], (req, res, next) => {
  if (req.headers.origin) {
    if (req.headers.origin !== walletOrigin) { res.sendStatus(403); return; }
    res.set({ 'Access-Control-Allow-Origin': walletOrigin, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' });
    if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
  }
  next();
});
app.post('/admission/challenge', json, (req, res) => {
  const body = z.object({ publicKey: publicKeySchema, personaExpiresAt: z.number().int().positive().safe() }).strict().parse(req.body);
  res.json(personas.registration(body.publicKey, body.personaExpiresAt));
});
app.post('/admission/register', json, (req, res) => res.status(201).json(personas.register(req.body)));

app.get('/interaction/:uid', async (req, res) => {
  const details = await provider.interactionDetails(req, res);
  if (details.uid !== req.params.uid) throw new Error('Wrong interaction');
  if (details.prompt.name === 'consent') {
    const id = details.session?.accountId;
    if (!id) throw new Error('Missing account');
    personas.active(id);
    const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({
      accountId: id, clientId: String(details.params.client_id),
    });
    if (!grant) throw new Error('Missing grant');
    grant.addOIDCScope(String(details.params.scope ?? ''));
    await provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
    return;
  }
  if (details.prompt.name !== 'login') throw new Error('Unsupported interaction');
  const persona = req.query.persona;
  if (typeof persona !== 'string') {
    const token = handoffs.create(details.uid, String(details.params.client_id));
    res.type('html').send(loginPage({ uid: details.uid, client: String(details.params.client_id),
      scopes: String(details.params.scope ?? ''), wallet: walletOrigin, token, expiresAt: handoffs.context(token).expiresAt }));
    return;
  }
  let c;
  try { c = personas.loginChallenge(encoded(32).parse(persona), details.uid); }
  catch {
    res.status(400).type('html').send(interactionFailure('Persona unavailable', 'This persona cannot be used for sign-in.', `/interaction/${encodeURIComponent(details.uid)}`));
    return;
  }
  res.type('html').send(interactionPage('CLI signing challenge', `<pre>${html(b64(bytes(c)))}</pre><form method="post" action="/interaction/${html(details.uid)}"><input type="hidden" name="nonce" value="${c.nonce}"><label>Wallet signature <input name="signature" required autocomplete="off"></label><button>Sign in</button></form>`));
});
app.post('/interaction/:uid', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  if (secureCookies && req.headers.origin !== origin) { res.sendStatus(403); return; }
  const details = await provider.interactionDetails(req, res);
  if (details.uid !== req.params.uid) throw new Error('Wrong interaction');
  if (details.prompt.name !== 'login') throw new Error('Wrong interaction');
  const body = z.object({ nonce: encoded(32), signature: encoded(64) }).strict().parse(req.body);
  const p = personas.login(body.nonce, body.signature, details.uid);
  await provider.interactionFinished(req, res, { login: { accountId: p.id, remember: false } }, { mergeWithLastSubmission: false });
});
const interactionErrors: ErrorRequestHandler = (_error, _req, res, _next) => {
  res.status(400).type('html').send(interactionFailure('Sign-in unavailable', 'The sign-in expired, was interrupted, or could not be verified.'));
};
app.use(['/interaction', '/wallet-return'], interactionErrors);
app.use((_req, res, next) => {
  // The provider adds an exact script hash for its session-switch form.
  res.set('Content-Security-Policy', `default-src 'none'; script-src 'self'; form-action 'self' ${redirect.origin}; base-uri 'none'; frame-ancestors 'none'`);
  next();
});
app.use(provider.callback());
app.use(errors);
app.listen(listenPort('IDP_PORT', Number(new URL(origin).port) || 3000), listenHost('IDP_HOST'), () => diagnostic('idp_ready'));
