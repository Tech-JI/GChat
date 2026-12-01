import { randomBytes } from 'node:crypto';
import { BBS } from 'bbs-node-reference/src/bbs.ts';
import { z } from 'zod';
import { b64, bytes, context, encoded, epoch, randomId, type Challenge } from './protocol.ts';

const HEADER = bytes(['gchat-eligibility', 1, 'draft14-shake256']);
const DISCLOSED = [0, 1, 2];
export const credentialSchema = z.object({
  version: z.literal(1), eligible: z.literal(true), epoch: z.number().int().nonnegative(),
  secret: encoded(32), signature: encoded(80),
}).strict();
export type Credential = z.infer<typeof credentialSchema>;
export const presentationSchema = z.object({
  epoch: z.number().int().nonnegative(), proof: encoded(304),
}).strict();
export type Presentation = z.infer<typeof presentationSchema>;

export class BbsCrypto {
  private bbs = new BBS();
  private generators: Awaited<ReturnType<BBS['create_generators']>>;
  private constructor(generators: Awaited<ReturnType<BBS['create_generators']>>) { this.generators = generators; }
  static async create() { return new BbsCrypto(await new BBS().create_generators(4)); }
  private messages(e: number, secret?: string) {
    const messages: unknown[] = [1, true, e];
    if (secret !== undefined) messages.push(secret);
    return messages.map(value => this.bbs.MapMessageToScalarAsHash(bytes(value)));
  }
  issuer(seed: Uint8Array = randomBytes(32)) {
    const sk = this.bbs.KeyGen(seed);
    const pk = this.bbs.SkToPk(sk);
    return {
      publicKey: b64(pk.toOctets()),
      issue: (now = Date.now()): Credential => {
        const secret = randomId();
        const e = epoch(now);
        const signature = this.bbs.Sign(sk, pk, HEADER, this.messages(e, secret), this.generators);
        return { version: 1, eligible: true, epoch: e, secret, signature: b64(signature) };
      },
    };
  }
  private publicKey(key: string) {
    return this.bbs.octets_to_pubkey(Buffer.from(encoded(96).parse(key), 'base64url'));
  }
  checkCredential(publicKey: string, input: Credential) {
    const c = credentialSchema.parse(input);
    this.bbs.Verify(this.publicKey(publicKey), Buffer.from(c.signature, 'base64url'), HEADER,
      this.messages(c.epoch, c.secret), this.generators);
  }
  present(publicKey: string, input: Credential, challenge: Challenge): Presentation {
    const c = credentialSchema.parse(input);
    this.checkCredential(publicKey, c);
    if (challenge.action !== 'register') throw new Error('Wrong action');
    const proof = this.bbs.ProofGen(this.publicKey(publicKey), Buffer.from(c.signature, 'base64url'),
      HEADER, context(challenge), this.messages(c.epoch, c.secret), this.generators, DISCLOSED);
    return { epoch: c.epoch, proof: b64(proof) };
  }
  verify(publicKey: string, input: Presentation, challenge: Challenge, now = Date.now()) {
    const p = presentationSchema.parse(input);
    if (p.epoch !== epoch(now) || challenge.action !== 'register') throw new Error('Invalid eligibility epoch or action');
    this.bbs.ProofVerify(this.publicKey(publicKey), Buffer.from(p.proof, 'base64url'), HEADER,
      context(challenge), this.messages(p.epoch), this.generators, DISCLOSED);
  }
}
