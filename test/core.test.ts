import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { BbsCrypto } from '../src/crypto.ts';
import { Personas, ManualApprovals } from '../src/personas.ts';
import { durableIdp, durableIssuer } from '../src/durable.ts';
import { ExpirationQueue } from '../src/expiration.ts';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64, context, DAY, type Challenge } from '../src/protocol.ts';

const crypto = await BbsCrypto.create();
const issuer = crypto.issuer();
const NOW = 20000 * DAY + 1000;
const credential = issuer.issue(NOW);
const audience = 'http://127.0.0.1:3000';
function wallet() {
  const keys = generateKeyPairSync('ed25519');
  return { pk: b64(keys.publicKey.export({ format: 'der', type: 'spki' })),
    sign: (c: Challenge) => b64(sign(null, context(c), keys.privateKey)) };
}
function request(c: Challenge, w: ReturnType<typeof wallet>) {
  return { nonce: c.nonce, signature: w.sign(c), presentation: crypto.present(issuer.publicKey, credential, c) };
}

test('issuer and IdP key stores fail closed on corruption and preserve identities', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-keys-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const issuerPath = join(directory, 'issuer.json');
  const first = await durableIssuer(issuerPath);
  const second = await durableIssuer(issuerPath);
  assert.equal(second.issuer.publicKey, first.issuer.publicKey);
  const idpPath = join(directory, 'idp.json');
  const idpFirst = durableIdp(idpPath);
  const idpSecond = durableIdp(idpPath);
  assert.deepEqual(idpSecond.cookieKeys, idpFirst.cookieKeys);
  writeFileSync(issuerPath, JSON.stringify({ version: 99 }));
  await assert.rejects(durableIssuer(issuerPath));
});

test('persona records and absolute expiry survive repository restart; expired records remain unavailable', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-personas-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'auth.db');
  let now = NOW;
  const db = new ExpirationQueue(path);
  const w = wallet();
  const service = new Personas(crypto, issuer.publicKey, audience, () => now, undefined, db);
  const p = service.register(request(service.registration(w.pk, NOW + DAY), w));
  db.close();
  const reopened = new ExpirationQueue(path);
  const afterRestart = new Personas(crypto, issuer.publicKey, audience, () => now, undefined, reopened);
  assert.deepEqual(afterRestart.active(p.id), p);
  assert.throws(() => afterRestart.register(request(afterRestart.registration(w.pk, NOW + DAY), w)));
  now = p.expiresAt - 1;
  assert.deepEqual(afterRestart.active(p.id), p);
  now = p.expiresAt;
  assert.throws(() => afterRestart.active(p.id));
  reopened.close();
});

test('restart invalidates pending challenges and approvals while fresh requests remain usable', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gchat-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'auth.db');
  const db = new ExpirationQueue(path);
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW, undefined, db);
  const w = wallet(); const pendingWallet = wallet();
  const p = service.register(request(service.registration(w.pk, NOW + DAY), w));
  const pendingRegistration = request(service.registration(pendingWallet.pk, NOW + DAY), pendingWallet);
  const pendingLogin = service.loginChallenge(p.id, 'interaction');
  const pendingApproval = new ManualApprovals(() => NOW).approve();
  db.close();

  const reopened = new ExpirationQueue(path);
  t.after(() => reopened.close());
  const restarted = new Personas(crypto, issuer.publicKey, audience, () => NOW, undefined, reopened);
  const approvals = new ManualApprovals(() => NOW);
  // The clock has not advanced: rejection must come from lost ephemeral state.
  assert.throws(() => restarted.register(pendingRegistration), /Invalid or expired challenge/);
  assert.throws(() => restarted.login(pendingLogin.nonce, w.sign(pendingLogin), 'interaction'), /Invalid or expired challenge/);
  assert.throws(() => approvals.consume(pendingApproval), /Invalid approval/);
  assert.deepEqual(restarted.active(p.id), p);
  const freshLogin = restarted.loginChallenge(p.id, 'interaction');
  assert.equal(restarted.login(freshLogin.nonce, w.sign(freshLogin), 'interaction').id, p.id);
  const freshPersona = restarted.register(request(restarted.registration(pendingWallet.pk, NOW + DAY), pendingWallet));
  assert.notEqual(freshPersona.id, p.id);
  approvals.consume(approvals.approve());
});

test('real BBS signature and randomized proofs verify without disclosing secret', () => {
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW);
  const w = wallet();
  const c = service.registration(w.pk, NOW + DAY);
  const first = crypto.present(issuer.publicKey, credential, c);
  const second = crypto.present(issuer.publicKey, credential, c);
  assert.notEqual(first.proof, second.proof);
  assert.deepEqual(Object.keys(first).sort(), ['epoch', 'proof']);
  crypto.verify(issuer.publicKey, first, c, NOW);
  crypto.verify(issuer.publicKey, second, c, NOW);
  assert.throws(() => crypto.checkCredential(issuer.publicKey, { ...credential, secret: b64(Buffer.alloc(32)) }));
});

test('independent personas and strict admission replay rejection', () => {
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW);
  const a = wallet(); const b = wallet();
  const input = request(service.registration(a.pk, NOW + DAY), a);
  const first = service.register(input);
  assert.throws(() => service.register(input));
  const second = service.register(request(service.registration(b.pk, NOW + DAY), b));
  assert.notEqual(first.id, second.id);
  assert.notEqual(service.claims(first.id).email, service.claims(second.id).email);
  assert.deepEqual(Object.keys(first).sort(), ['expiresAt', 'id', 'publicKey']);
  assert.equal(service.claims(first.id).email_verified, false);
});

test('proof cannot be moved to another nonce, key, expiration or audience', () => {
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW);
  const w = wallet(); const c = service.registration(w.pk, NOW + DAY);
  const proof = crypto.present(issuer.publicKey, credential, c);
  for (const changed of [
    { ...c, audience: 'http://127.0.0.1:4000' },
    { ...c, publicKey: wallet().pk }, { ...c, personaExpiresAt: NOW + 60000 },
    { ...c, nonce: b64(Buffer.alloc(32)) },
  ]) assert.throws(() => crypto.verify(issuer.publicKey, proof, changed, NOW));
  assert.throws(() => crypto.verify(crypto.issuer().publicKey, proof, c, NOW));
  assert.throws(() => crypto.verify(issuer.publicKey, { ...proof, epoch: proof.epoch + 1 }, c, NOW));
  assert.throws(() => crypto.verify(issuer.publicKey, { ...proof, proof: 'invalid' }, c, NOW));
});

test('wrong persona key rejected and failure consumes challenge', () => {
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW);
  const a = wallet(); const b = wallet(); const c = service.registration(a.pk, NOW + DAY);
  assert.throws(() => service.register(request(c, b)));
  assert.throws(() => service.register(request(c, a)));
});

test('login binds persona key to interaction and rejects replay', () => {
  const service = new Personas(crypto, issuer.publicKey, audience, () => NOW);
  const w = wallet(); const p = service.register(request(service.registration(w.pk, NOW + DAY), w));
  const c = service.loginChallenge(p.id, 'interaction-a');
  assert.throws(() => service.login(c.nonce, w.sign(c), 'interaction-b'));
  const next = service.loginChallenge(p.id, 'interaction-a');
  assert.equal(service.login(next.nonce, w.sign(next), 'interaction-a').id, p.id);
  assert.throws(() => service.login(next.nonce, w.sign(next), 'interaction-a'));
});

test('challenge, credential, and temporary persona expiration', () => {
  let now = NOW;
  const service = new Personas(crypto, issuer.publicKey, audience, () => now);
  const w = wallet();
  const p = service.register(request(service.registration(w.pk, NOW + 1000), w));
  const c = service.registration(w.pk, NOW + DAY);
  now += 1001;
  assert.throws(() => service.active(p.id));
  now += 120000;
  assert.throws(() => service.register(request(c, w)));
  const fresh = service.registration(w.pk, NOW + DAY);
  assert.throws(() => crypto.verify(issuer.publicKey, request(fresh, w).presentation, fresh, NOW + DAY));
});

test('temporary accounts require a valid absolute expiration; delayed registration never extends it', () => {
  let now = NOW;
  const service = new Personas(crypto, issuer.publicKey, audience, () => now);
  const w = wallet();
  for (const expiry of [undefined, null, 0, NOW, NOW - 1, NOW + 7 * DAY + 1, NaN, Infinity, NOW + 0.5]) {
    assert.throws(() => service.registration(w.pk, expiry as number));
  }
  const c = service.registration(w.pk, NOW + 60000);
  const input = request(c, w);
  now += 10000;
  const p = service.register(input);
  assert.equal(p.expiresAt, NOW + 60000);
  const login = service.loginChallenge(p.id, 'pending');
  assert.equal(login.personaExpiresAt, p.expiresAt);
  now = p.expiresAt;
  assert.throws(() => service.login(login.nonce, w.sign(login), 'pending'));
  assert.throws(() => service.loginChallenge(p.id, 'new'));
  assert.throws(() => service.claims(p.id));
});

test('registration fails when the persona expires before the challenge', () => {
  let now = NOW;
  const service = new Personas(crypto, issuer.publicKey, audience, () => now);
  const w = wallet();
  const input = request(service.registration(w.pk, NOW + 1000), w);
  now += 1000;
  assert.throws(() => service.register(input), /expiration has passed/);
});

test('manual approvals are one-use and expire', () => {
  let now = NOW;
  const approvals = new ManualApprovals(() => now);
  const token = approvals.approve(); approvals.consume(token);
  assert.throws(() => approvals.consume(token));
  const stale = approvals.approve(); now += 300000;
  assert.throws(() => approvals.consume(stale));
});
