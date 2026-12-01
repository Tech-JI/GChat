import { constants } from 'node:fs';
import { open, mkdir, lstat, link, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createPrivateKey, createPublicKey, randomBytes, scrypt, createCipheriv, createDecipheriv } from 'node:crypto';
import { z } from 'zod';
import { credentialSchema, BbsCrypto } from './crypto.ts';
import { b64, encoded, publicKeySchema } from './protocol.ts';
import { loopbackUrl } from './http.ts';

export class WalletError extends Error {}
export function fail(message: string): never { throw new WalletError(message); }
const origin = z.string().refine(value => {
  try { return loopbackUrl(value) === value; } catch { return false; }
});
const timestamp = z.number().int().positive().safe().max(8.64e15);
export const credentialFileSchema = z.object({
  version: z.literal(1).optional(), issuer: origin.optional(),
  publicKey: encoded(96), credential: credentialSchema,
}).strict();
export const keyFileSchema = z.object({
  version: z.literal(1).optional(), audience: origin, publicKey: publicKeySchema,
  privateKey: z.string().max(4096), issuer: origin.optional(), expiresAt: timestamp.optional(),
}).strict().superRefine((value, ctx) => {
  try {
    const key = createPrivateKey(value.privateKey);
    if (key.asymmetricKeyType !== 'ed25519' ||
        b64(createPublicKey(key).export({ format: 'der', type: 'spki' })) !== value.publicKey) throw new Error();
  } catch { ctx.addIssue({ code: 'custom', message: 'Invalid key pair' }); }
});
export const receiptSchema = z.object({ id: encoded(32), publicKey: publicKeySchema, expiresAt: timestamp }).strict();
export function validate<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) fail(`Invalid ${label}: malformed data or incompatible version. Use an original supported wallet file.`);
  return parsed.data;
}
export async function readPrivate(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid()))
      fail('Input must be an owned regular file with mode 0600 (no symlinks). Check ownership and permissions.');
    if (stat.size > 65536) fail('Input file exceeds the 64 KiB limit.');
    return await handle.readFile('utf8');
  } catch (error) {
    if (error instanceof WalletError) throw error;
    return fail('Cannot read input file. Check that it exists, is readable, and is not a symlink.');
  } finally { await handle?.close(); }
}
export function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return fail('Invalid JSON file. Supply a complete wallet JSON record.'); }
}
export const load = async (path: string) => json(await readPrivate(path));
export async function exists(path: string) {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return fail('Cannot inspect storage location. Check directory access.');
  }
}
export async function save(path: string, data: unknown) {
  let handle;
  const temporary = `${path}.${randomBytes(16).toString('hex')}.tmp`;
  let created = false;
  try {
    const text = JSON.stringify(data, null, 2) + '\n';
    if (Buffer.byteLength(text) > 65536) fail('Wallet record exceeds the 64 KiB limit.');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    handle = await open(temporary, 'wx', 0o600);
    created = true;
    await handle.writeFile(text);
    await handle.sync();
    await handle.close(); handle = undefined;
    // Hard-link publication is atomic and cannot overwrite an existing destination.
    await link(temporary, path);
    const directory = await open(dirname(path), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } catch { fail('Cannot save wallet file. Choose an unused path in a writable private directory; existing files are never overwritten.'); }
  finally {
    await handle?.close();
    if (created) await unlink(temporary).catch(() => {});
  }
}
export async function credential(path: string, passphrase?: string) {
  const record = validate(credentialFileSchema, await loadRecord(path, 'credential', passphrase), 'credential file');
  try { (await BbsCrypto.create()).checkCredential(record.publicKey, record.credential); }
  catch { fail('Credential signature is invalid. Obtain a valid credential from the trusted issuer.'); }
  return record;
}
export async function persona(path: string, passphrase?: string) {
  const key = validate(keyFileSchema, await loadRecord(path, 'persona', passphrase), 'persona key file');
  const receiptPath = `${path}.persona.json`;
  const receipt = await exists(receiptPath) ? validate(receiptSchema, await loadRecord(receiptPath, 'receipt', passphrase), 'persona receipt') : undefined;
  if (receipt && (receipt.publicKey !== key.publicKey || (key.expiresAt !== undefined && receipt.expiresAt !== key.expiresAt)))
    fail('Receipt does not match the persona key or requested expiration. Restore the matching original files.');
  return { key, receipt, receiptPath };
}

const kindSchema = z.enum(['credential', 'persona', 'receipt', 'backup']);
type RecordKind = z.infer<typeof kindSchema>;
const backupSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('credential'), record: credentialFileSchema }).strict(),
  z.object({ kind: z.literal('persona'), record: keyFileSchema, receipt: receiptSchema.optional() }).strict(),
]);
const recordSchema = z.object({
  format: z.literal('gchat-wallet'), version: z.literal(1), kind: kindSchema, payload: z.unknown(),
}).strict();
const encryptedSchema = z.object({
  format: z.literal('gchat-wallet-encrypted'), version: z.literal(1),
  kdf: z.literal('scrypt-N32768-r8-p1'), cipher: z.literal('aes-256-gcm'),
  salt: encoded(32), iv: encoded(12), tag: encoded(16),
  ciphertext: z.string().min(1).max(60000).regex(/^[A-Za-z0-9_-]+$/),
}).strict();
const aad = Buffer.from('gchat-wallet-encrypted:1:scrypt-N32768-r8-p1:aes-256-gcm');
async function encryptionKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(passphrase, salt, 32,
    { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
    (error, key) => error ? reject(error) : resolve(key)));
}
function payload(kind: RecordKind, value: unknown) {
  const schemas = { credential: credentialFileSchema, persona: keyFileSchema, receipt: receiptSchema, backup: backupSchema };
  return validate(schemas[kind] as z.ZodType<unknown>, value, `${kind} storage`);
}
export async function loadRecord(path: string, expected?: RecordKind, passphrase?: string): Promise<unknown> {
  let raw = await load(path);
  if (typeof raw === 'object' && raw !== null && 'format' in raw) {
    if (raw.format === 'gchat-wallet-encrypted') {
      const envelope = validate(encryptedSchema, raw, 'encrypted wallet');
      if (!passphrase) fail('Encrypted wallet requires --passphrase-file. Lost passphrases cannot be recovered.');
      const key = await encryptionKey(passphrase, Buffer.from(envelope.salt, 'base64url'));
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
        decipher.setAAD(aad);
        decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
        raw = json(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64url')), decipher.final()]).toString('utf8'));
      } catch { fail('Cannot unlock wallet: incorrect passphrase or damaged storage.'); }
      finally { key.fill(0); }
    }
    const record = validate(recordSchema, raw, 'wallet envelope');
    if (expected && record.kind !== expected) fail('Wallet record type does not match the requested operation.');
    return payload(record.kind, record.payload);
  }
  // Only the historical credential, key and receipt schemas may migrate implicitly on read.
  if (expected === 'backup') fail('Restore requires a versioned wallet backup.');
  return payload(expected ?? (typeof raw === 'object' && raw !== null && 'credential' in raw ? 'credential' : 'persona'), raw);
}
export async function saveRecord(path: string, kind: RecordKind, value: unknown, passphrase?: string) {
  const normalized = payload(kind, value);
  const record = { format: 'gchat-wallet', version: 1, kind, payload: normalized };
  if (!passphrase) return save(path, record);
  if (Buffer.byteLength(passphrase) < 12) fail('Use a passphrase of at least 12 bytes.');
  const salt = randomBytes(32); const iv = randomBytes(12);
  const key = await encryptionKey(passphrase, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
    await save(path, { format: 'gchat-wallet-encrypted', version: 1,
      kdf: 'scrypt-N32768-r8-p1', cipher: 'aes-256-gcm', salt: b64(salt), iv: b64(iv),
      tag: b64(cipher.getAuthTag()), ciphertext: b64(ciphertext) });
  } finally { key.fill(0); }
}
export async function walletSnapshot(path: string, passphrase?: string): Promise<z.infer<typeof backupSchema>> {
  const raw = await loadRecord(path, undefined, passphrase);
  if (typeof raw === 'object' && raw !== null && 'credential' in raw)
    return { kind: 'credential', record: await credential(path, passphrase) };
  const { key, receipt } = await persona(path, passphrase);
  return { kind: 'persona', record: key, ...(receipt ? { receipt } : {}) };
}
export async function restoreSnapshot(path: string, value: unknown, passphrase?: string) {
  const snapshot = validate(backupSchema, value, 'wallet backup');
  if (snapshot.kind === 'credential') {
    try { (await BbsCrypto.create()).checkCredential(snapshot.record.publicKey, snapshot.record.credential); }
    catch { fail('Credential signature is invalid.'); }
  } else if (snapshot.receipt && (snapshot.receipt.publicKey !== snapshot.record.publicKey ||
      (snapshot.record.expiresAt !== undefined && snapshot.receipt.expiresAt !== snapshot.record.expiresAt))) {
    fail('Receipt does not match the persona key or requested expiration.');
  }
  if (await exists(path) || await exists(`${path}.persona.json`)) fail('Restore destination already exists. Choose an unused path.');
  await saveRecord(path, snapshot.kind, { ...snapshot.record, version: 1 }, passphrase);
  if (snapshot.kind === 'persona' && snapshot.receipt)
    await saveRecord(`${path}.persona.json`, 'receipt', snapshot.receipt, passphrase);
}

