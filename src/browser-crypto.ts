import { BBS } from 'bbs-node-reference/src/bbs.ts';
import { z } from 'zod';
import { eligibilityHeader, eligibilityMessages, challengeBytes } from './serialization.ts';
import { browserRecordSchema, type BrowserRecord } from './browser-vault.ts';
export const encode = (b: Uint8Array) => btoa(Array.from(b, c => String.fromCharCode(c)).join('')).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
export const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const header = eligibilityHeader();
const challengeSchema = z.object({ version: z.literal('gchat-v2'), action: z.literal('register'), audience: z.string(), nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.number().int(), publicKey: z.string(), personaId: z.literal(''), personaExpiresAt: z.number().int(), binding: z.literal('') }).strict();
export class BrowserBbs {
  private bbs = new BBS();
  private generators = this.bbs.create_generators(4);
  private messages(epoch: number, secret: string) { return eligibilityMessages(epoch, secret).map(v => this.bbs.MapMessageToScalarAsHash(v)); }
  async verify(record: Extract<BrowserRecord, { kind: 'credential' }>['record']) {
    const item = browserRecordSchema.parse({ kind: 'credential', record });
    if (item.kind !== 'credential') throw new Error();
    this.bbs.Verify(this.bbs.octets_to_pubkey(decode(record.publicKey)), decode(record.credential.signature), header, this.messages(record.credential.epoch, record.credential.secret), await this.generators);
  }
  async registration(record: Extract<BrowserRecord, { kind: 'credential' }>['record'], pending: Extract<BrowserRecord, { kind: 'persona' }>, input: unknown) {
    const c = challengeSchema.parse(input), now = Date.now();
    if (c.audience !== pending.record.audience || c.publicKey !== pending.record.publicKey || c.personaExpiresAt !== pending.record.expiresAt || c.personaExpiresAt <= now || c.expiresAt <= now || c.expiresAt > now + 120000 || record.credential.epoch !== Math.floor(now / 86400000)) throw new Error('Invalid or expired registration');
    await this.verify(record);
    const message = challengeBytes(c);
    const proof = this.bbs.ProofGen(this.bbs.octets_to_pubkey(decode(record.publicKey)), decode(record.credential.signature), header, message, this.messages(record.credential.epoch, record.credential.secret), await this.generators, [0, 1, 2]);
    const raw = pending.record.privateKey.replace(/-----[^-]+-----|\s/g, '');
    const key = await crypto.subtle.importKey('pkcs8', decode(raw), 'Ed25519', false, ['sign']);
    return { nonce: c.nonce, signature: encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, message))), presentation: { epoch: record.credential.epoch, proof: encode(proof) } };
  }
}
export async function newPersona(audience: string, expiresAt: number): Promise<Extract<BrowserRecord, { kind: 'persona' }>> {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 7 * 86400000) throw new Error('Expiration must be within seven days');
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const pk = encode(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)));
  const raw = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  const pem = btoa(Array.from(raw, c => String.fromCharCode(c)).join(''));
  return { kind: 'persona', record: { version: 1, audience, publicKey: pk, privateKey: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`, expiresAt } };
}
