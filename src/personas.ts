import { z } from 'zod';
import { BbsCrypto, presentationSchema } from './crypto.ts';
import { Challenges, encoded, keyProof, publicKeySchema, randomId } from './protocol.ts';
import type { ExpirationQueue } from './expiration.ts';

export type Persona = { id: string; publicKey: string; expiresAt: number };
export const registrationSchema = z.object({
  nonce: encoded(32), signature: encoded(64), presentation: presentationSchema,
}).strict();
export class Personas {
  private records = new Map<string, Persona>();
  readonly challenges: Challenges;
  constructor(private crypto: BbsCrypto, private issuerKey: string,
    readonly audience: string, private now: () => number = Date.now,
    private onCreate: (persona: Persona) => void = () => {}, private storage?: ExpirationQueue,
    private expirationOrigin: string = new URL(audience).origin) {
    this.challenges = new Challenges(now);
    for (const p of storage?.loadPersonas() ?? []) {
      z.object({ id: encoded(32), publicKey: publicKeySchema, expiresAt: z.number().int().positive().safe() }).parse(p);
      this.records.set(p.id, p);
    }
  }
  registration(publicKey: string, personaExpiresAt: number) {
    z.number().int().safe().gt(this.now()).max(this.now() + 7 * 86_400_000).parse(personaExpiresAt);
    return this.challenges.create({ action: 'register', audience: this.audience,
      publicKey: publicKeySchema.parse(publicKey), personaId: '', personaExpiresAt, binding: '' });
  }
  register(input: z.infer<typeof registrationSchema>) {
    const body = registrationSchema.parse(input);
    const c = this.challenges.consume(body.nonce, 'register');
    if (c.personaExpiresAt <= this.now()) throw new Error('Persona expiration has passed');
    if (!keyProof(c, body.signature)) throw new Error('Invalid persona key proof');
    this.crypto.verify(this.issuerKey, body.presentation, c, this.now());
    if (this.records.size >= 10000) throw new Error('Persona capacity reached');
    if ([...this.records.values()].some(p => p.publicKey === c.publicKey)) throw new Error('Each persona requires a fresh key');
    const p: Persona = { id: randomId(), publicKey: c.publicKey,
      expiresAt: c.personaExpiresAt };
    if (this.storage) this.storage.createPersona(p, this.expirationOrigin);
    else this.onCreate(structuredClone(p));
    this.records.set(p.id, p);
    return structuredClone(p);
  }
  active(id: string) {
    const p = this.records.get(id);
    if (!p || p.expiresAt <= this.now()) throw new Error('Persona unavailable');
    return structuredClone(p);
  }
  loginChallenge(id: string, interactionId: string) {
    const p = this.active(id);
    return this.challenges.create({ action: 'login', audience: this.audience, publicKey: p.publicKey,
      personaId: id, personaExpiresAt: p.expiresAt, binding: interactionId });
  }
  login(nonce: string, signature: string, interactionId: string) {
    const c = this.challenges.consume(nonce, 'login');
    const p = this.active(c.personaId);
    if (c.binding !== interactionId || !keyProof(c, signature)) throw new Error('Invalid login');
    return p;
  }
  claims(id: string) {
    const p = this.active(id);
    return { sub: p.id, email: `${p.id}@personas.invalid`, email_verified: false };
  }
}

export class ManualApprovals {
  private tokens = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  approve() {
    for (const [id, expires] of this.tokens) if (expires <= this.now()) this.tokens.delete(id);
    if (this.tokens.size >= 1000) throw new Error('Approval capacity reached');
    const token = randomId();
    this.tokens.set(token, this.now() + 300_000);
    return token;
  }
  consume(token: string) {
    const expires = this.tokens.get(token);
    this.tokens.delete(token);
    if (expires === undefined || expires <= this.now()) throw new Error('Invalid approval');
  }
}
