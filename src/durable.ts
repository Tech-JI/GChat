import { privateFile } from './private-file.ts';
import { closeSync, chmodSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { BbsCrypto } from './crypto.ts';
import { randomId } from './protocol.ts';

function loadOrCreate<T>(path: string, schema: z.ZodType<T>, create: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomId()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    const value = create();
    writeFileSync(fd, JSON.stringify(value));
    closeSync(fd);
    try { linkSync(temp, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally {
    try { closeSync(fd); } catch { /* Already closed before publishing. */ }
    unlinkSync(temp);
  }
  privateFile(path);
  const value = schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  chmodSync(path, 0o600);
  return value;
}

const issuerSchema = z.object({ version: z.literal(1), kid: z.string(), algorithm: z.literal('BBS-draft14-shake256'), seed: z.string(), publicKey: z.string() }).strict();
export async function durableIssuer(path: string) {
  const crypto = await BbsCrypto.create();
  const stored = loadOrCreate(path, issuerSchema, () => {
    const seed = randomBytes(32);
    const signer = crypto.issuer(seed);
    return { version: 1, kid: randomId(), algorithm: 'BBS-draft14-shake256' as const, seed: seed.toString('base64url'), publicKey: signer.publicKey };
  });
  if (!/^[A-Za-z0-9_-]{43}$/.test(stored.seed) || Buffer.from(stored.seed, 'base64url').length !== 32)
    throw new Error('Invalid issuer key material');
  const issuer = crypto.issuer(Buffer.from(stored.seed, 'base64url'));
  if (issuer.publicKey !== stored.publicKey) throw new Error('Issuer key metadata does not match key material');
  return { crypto, issuer, kid: stored.kid };
}

const idpSchema = z.object({ version: z.literal(1), signingJwk: z.record(z.string(), z.unknown()), signingKid: z.string(), cookieKeys: z.array(z.string()).length(2) }).strict();
export function durableIdp(path: string) {
  const stored = loadOrCreate(path, idpSchema, () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { version: 1 as const, signingJwk: privateKey.export({ format: 'jwk' }) as unknown as Record<string, unknown>, signingKid: randomId(), cookieKeys: [randomId(), randomId()] };
  });
  const signingKey = createPrivateKey({ key: stored.signingJwk as unknown as import('node:crypto').JsonWebKey, format: 'jwk' });
  if (signingKey.asymmetricKeyType !== 'rsa' || (stored.cookieKeys as string[]).some(key => Buffer.from(key).length < 32))
    throw new Error('Invalid IdP key material');
  return stored;
}

export function atomicJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomId()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
