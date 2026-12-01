import { randomBytes, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';

export const DAY = 86_400_000;
export const epoch = (now = Date.now()) => Math.floor(now / DAY);
export const randomId = () => randomBytes(32).toString('base64url');
export const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
export const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64url');
export const encoded = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/)
  .refine(value => Buffer.from(value, 'base64url').length === length &&
    b64(Buffer.from(value, 'base64url')) === value, 'Invalid encoding');
export const publicKeySchema = encoded(44).refine(value => {
  try { return parseKey(value).asymmetricKeyType === 'ed25519'; } catch { return false; }
}, 'Expected Ed25519 SPKI key');
export function parseKey(value: string) {
  return createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
}
export const challengeSchema = z.object({
  version: z.literal('gchat-v2'), action: z.enum(['register', 'login']),
  audience: z.string().url(), nonce: encoded(32), expiresAt: z.number().int(),
  publicKey: publicKeySchema, personaId: z.string(),
  personaExpiresAt: z.number().int().positive().safe(), binding: z.string(),
}).strict();
export type Challenge = z.infer<typeof challengeSchema>;
export function context(input: Challenge) {
  const c = challengeSchema.parse(input);
  return bytes([c.version, c.action, c.audience, c.nonce, c.expiresAt,
    c.publicKey, c.personaId, c.personaExpiresAt, c.binding]);
}
export function keyProof(c: Challenge, signature: string) {
  return verify(null, context(c), parseKey(c.publicKey), Buffer.from(encoded(64).parse(signature), 'base64url'));
}

// Single-process demo only: consume and the ensuing mutation run without await.
export class Challenges {
  private entries = new Map<string, Challenge>();
  constructor(private now: () => number = Date.now) {}
  create(fields: Omit<Challenge, 'version' | 'nonce' | 'expiresAt'>) {
    for (const [id, c] of this.entries) if (c.expiresAt <= this.now()) this.entries.delete(id);
    if (this.entries.size >= 1000) throw new Error('Challenge capacity reached');
    const c = challengeSchema.parse({ ...fields, version: 'gchat-v2', nonce: randomId(), expiresAt: this.now() + 120_000 });
    this.entries.set(c.nonce, c);
    return structuredClone(c);
  }
  consume(nonce: string, action: Challenge['action']) {
    const c = this.entries.get(nonce);
    this.entries.delete(nonce);
    if (!c || c.action !== action || c.expiresAt <= this.now()) throw new Error('Invalid or expired challenge');
    return c;
  }
}
