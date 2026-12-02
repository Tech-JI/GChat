import { z } from 'zod';
import { scryptAsync } from '@noble/hashes/scrypt';

const utf8 = new TextEncoder();
const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const encode = (b: Uint8Array) => btoa(Array.from(b, c => String.fromCharCode(c)).join('')).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const encoded = (n: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).refine(s => {
  try { return decode(s).length === n && encode(decode(s)) === s; } catch { return false; }
});
const origin = z.string().url().refine(s => {
  const u = new URL(s);
  return u.origin === s && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)));
});
const timestamp = z.number().int().positive().safe().max(8.64e15);
const credential = z.object({ version: z.literal(1).optional(), issuer: origin.optional(), publicKey: encoded(96),
  credential: z.object({ version: z.literal(1), eligible: z.literal(true), epoch: z.number().int().nonnegative(), secret: encoded(32), signature: encoded(80) }).strict(),
}).strict();
const persona = z.object({ version: z.literal(1).optional(), audience: origin, publicKey: encoded(44), privateKey: z.string().max(4096), issuer: origin.optional(), expiresAt: timestamp.optional() }).strict();
const receipt = z.object({ id: encoded(32), publicKey: encoded(44), expiresAt: timestamp }).strict();
export const browserRecordSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('credential'), record: credential }).strict(),
  z.object({ kind: z.literal('persona'), record: persona, receipt: receipt.optional() }).strict(),
]);
export type BrowserRecord = z.infer<typeof browserRecordSchema>;
const collection = z.object({ format: z.literal('gchat-wallet-collection'), version: z.literal(1), records: z.array(browserRecordSchema).max(1000) }).strict();
const envelopeSchema = z.object({ format: z.enum(['gchat-browser-vault', 'gchat-wallet-encrypted']), version: z.literal(1),
  kdf: z.literal('scrypt-N32768-r8-p1'), cipher: z.literal('aes-256-gcm'), salt: encoded(32), iv: encoded(12), tag: encoded(16),
  ciphertext: z.string().min(1).max(4_000_000).regex(/^[A-Za-z0-9_-]+$/),
}).strict();
type Envelope = z.infer<typeof envelopeSchema>;
const identity = (r: BrowserRecord) => `${r.kind}:${r.record.publicKey}${r.kind === 'credential' ? ':' + r.record.credential.signature : ''}`;
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
};
const aad = (format: Envelope['format']) => utf8.encode(`${format}:1:scrypt-N32768-r8-p1:aes-256-gcm`);
async function derive(passphrase: string, salt: Uint8Array) {
  const bytes = utf8.encode(passphrase);
  try {
    const raw = await scryptAsync(bytes, salt, { N: 32768, r: 8, p: 1, dkLen: 32, maxmem: 64 * 1024 * 1024 });
    try { return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
    finally { raw.fill(0); }
  } finally { bytes.fill(0); }
}
async function encrypt(value: unknown, key: CryptoKey, salt: string, format: Envelope['format'] = 'gchat-browser-vault'): Promise<Envelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = utf8.encode(JSON.stringify(value));
  if (plaintext.length > 2_900_000) throw new Error('Wallet exceeds storage limit');
  try {
    const result = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(format) }, key, plaintext));
    return { format, version: 1, kdf: 'scrypt-N32768-r8-p1', cipher: 'aes-256-gcm', salt,
      iv: encode(iv), tag: encode(result.slice(-16)), ciphertext: encode(result.slice(0, -16)) };
  } finally { plaintext.fill(0); }
}
async function decrypt(envelope: Envelope, key: CryptoKey): Promise<unknown> {
  try {
    const ciphertext = decode(envelope.ciphertext), tag = decode(envelope.tag);
    const joined = new Uint8Array(ciphertext.length + tag.length); joined.set(ciphertext); joined.set(tag, ciphertext.length);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(envelope.iv), additionalData: aad(envelope.format) }, key, joined));
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
    finally { plaintext.fill(0); }
  } catch { throw new Error('Cannot unlock wallet: incorrect passphrase or damaged storage'); }
}
const request = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(new Error('Wallet storage read failed')); });
type Stored = { revision: number; exportedRevision: number; envelope: Envelope };

/** Storage foundation only. The caller must supply cryptographic BBS verification, not merely schema validation. */
export class BrowserVault {
  private key?: CryptoKey;
  private salt?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private deadline = 0;
  private constructor(private db: IDBDatabase, private verifyCredential: (record: z.infer<typeof credential>) => Promise<void>, private inactivityMs: number) {}
  static async open(name: string, verifyCredential: (record: z.infer<typeof credential>) => Promise<void>, inactivityMs = 300_000) {
    if (!Number.isSafeInteger(inactivityMs) || inactivityMs < 1 || inactivityMs > 3_600_000) throw new Error('Invalid inactivity interval');
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('vault');
    const db = await request(r);
    const vault = new BrowserVault(db, verifyCredential, inactivityMs);
    db.onversionchange = () => vault.close();
    return vault;
  }
  lock() { this.generation++; this.key = undefined; this.salt = undefined; clearTimeout(this.timer); }
  close() { this.lock(); this.db.close(); }
  get locked() { if (Date.now() >= this.deadline) this.lock(); return !this.key; }
  private session() {
    if (this.locked || !this.key || !this.salt) throw new Error('Wallet is locked');
    this.deadline = Date.now() + this.inactivityMs;
    clearTimeout(this.timer); this.timer = setTimeout(() => this.lock(), this.inactivityMs);
    return { key: this.key, salt: this.salt, generation: this.generation };
  }
  private assertSession(generation: number) {
    if (this.locked || generation !== this.generation) throw new Error('Wallet was locked during operation');
  }
  private read() { return request<Stored | undefined>(this.db.transaction('vault').objectStore('vault').get('current')); }
  private commit(previous: number | undefined, next: Stored, generation: number) {
    this.assertSession(generation);
    return new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction('vault', 'readwrite');
      const store = tx.objectStore('vault');
      const get = store.get('current');
      get.onsuccess = () => {
        if (get.result?.revision !== previous || this.locked || generation !== this.generation) { tx.abort(); return; }
        try { store.put(next, 'current'); } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error('Wallet update failed: storage unavailable, quota exceeded, locked, or concurrent change. Retry after unlocking.'));
    });
  }
  async initialize(passphrase: string) {
    this.lock(); const generation = this.generation;
    if (utf8.encode(passphrase).length < 12) throw new Error('Use a passphrase of at least 12 UTF-8 bytes');
    const salt = encode(crypto.getRandomValues(new Uint8Array(32)));
    const key = await derive(passphrase, decode(salt));
    if (generation !== this.generation) throw new Error('Wallet was locked during operation');
    this.key = key; this.salt = salt; this.deadline = Date.now() + this.inactivityMs;
    const session = this.session();
    try { await this.commit(undefined, { revision: 1, exportedRevision: 0, envelope: await encrypt({ format: 'gchat-wallet-collection', version: 1, records: [] }, key, salt) }, session.generation); }
    catch (error) { this.lock(); throw error; }
  }
  async unlock(passphrase: string) {
    this.lock(); const generation = this.generation;
    const stored = await this.read(); if (!stored) throw new Error('Wallet has not been initialized');
    const envelope = envelopeSchema.parse(stored.envelope);
    if (envelope.format !== 'gchat-browser-vault') throw new Error('Unsupported vault format');
    const key = await derive(passphrase, decode(envelope.salt));
    await this.validate(await decrypt(envelope, key));
    if (generation !== this.generation) throw new Error('Wallet was locked during operation');
    this.key = key; this.salt = envelope.salt; this.deadline = Date.now() + this.inactivityMs; this.session();
  }
  private async validate(value: unknown) {
    const parsed = collection.parse(value);
    const seen = new Set<string>();
    for (const item of parsed.records) {
      const id = identity(item); if (seen.has(id)) throw new Error('Duplicate wallet record'); seen.add(id);
      if (item.kind === 'credential') await this.verifyCredential(item.record);
      else {
        const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)\s+-----END PRIVATE KEY-----\s*$/.exec(item.record.privateKey);
        if (!pem) throw new Error('Invalid persona private key');
        const privateKey = await crypto.subtle.importKey('pkcs8', decode(pem[1].replace(/\s/g, '')), 'Ed25519', false, ['sign']);
        const publicKey = await crypto.subtle.importKey('spki', decode(item.record.publicKey), 'Ed25519', false, ['verify']);
        const message = utf8.encode('gchat-wallet-key-validation');
        if (!await crypto.subtle.verify('Ed25519', publicKey, await crypto.subtle.sign('Ed25519', privateKey, message), message)) throw new Error('Persona key mismatch');
        if (item.receipt && (item.receipt.publicKey !== item.record.publicKey || (item.record.expiresAt !== undefined && item.receipt.expiresAt !== item.record.expiresAt))) throw new Error('Receipt mismatch');
      }
    }
    return parsed;
  }
  async records() {
    const s = this.session(), stored = await this.read();
    if (!stored) throw new Error('Missing vault');
    const value = await this.validate(await decrypt(envelopeSchema.parse(stored.envelope), s.key));
    this.assertSession(s.generation); return value.records;
  }
  /** Commit pending keys before sending registration. Add receipts only after a confirmed response. */
  async merge(records: BrowserRecord[]) {
    const s = this.session(), stored = await this.read(); if (!stored) throw new Error('Missing vault');
    const existing = await this.validate(await decrypt(envelopeSchema.parse(stored.envelope), s.key));
    const incoming = await this.validate({ format: 'gchat-wallet-collection', version: 1, records });
    const merged = new Map(existing.records.map(r => [identity(r), r]));
    for (const item of incoming.records) {
      const old = merged.get(identity(item));
      if (old && canonical(old) !== canonical(item)) {
        // The only allowed update completes a pending registration with its matching receipt.
        if (old.kind !== 'persona' || item.kind !== 'persona' || old.receipt || !item.receipt || canonical(old.record) !== canonical(item.record)) throw new Error('Conflicting wallet record');
      }
      merged.set(identity(item), item);
    }
    const value = await this.validate({ ...existing, records: [...merged.values()] });
    await this.commit(stored.revision, { ...stored, revision: stored.revision + 1, envelope: await encrypt(value, s.key, s.salt) }, s.generation);
  }
  async exportFile(passphrase: string): Promise<string> {
    const s = this.session(), stored = await this.read(); if (!stored) throw new Error('Missing vault');
    if (utf8.encode(passphrase).length < 12) throw new Error('Use a passphrase of at least 12 UTF-8 bytes');
    const value = await this.validate(await decrypt(envelopeSchema.parse(stored.envelope), s.key));
    const salt = encode(crypto.getRandomValues(new Uint8Array(32)));
    const output = JSON.stringify(await encrypt(value, await derive(passphrase, decode(salt)), salt));
    // This records export generation, not proof that a download was saved or tested.
    await this.commit(stored.revision, { ...stored, exportedRevision: stored.revision + 1, revision: stored.revision + 1 }, s.generation);
    return output;
  }
  async exportRecordFile(index: number, passphrase: string): Promise<string> {
    const s = this.session();
    if (utf8.encode(passphrase).length < 12) throw new Error('Use a passphrase of at least 12 UTF-8 bytes');
    const records = await this.records();
    if (!Number.isInteger(index) || !records[index]) throw new Error('Record unavailable');
    const salt = encode(crypto.getRandomValues(new Uint8Array(32)));
    const output = JSON.stringify(await encrypt({ format: 'gchat-wallet', version: 1, kind: 'backup', payload: records[index] }, await derive(passphrase, decode(salt)), salt, 'gchat-wallet-encrypted'));
    this.assertSession(s.generation);
    return output;
  }
  async changedSinceExport() { const stored = await this.read(); return !!stored && stored.revision !== stored.exportedRevision; }
  async importFile(text: string, passphrase: string) {
    const s = this.session();
    if (utf8.encode(text).length > 4_100_000) throw new Error('Import exceeds size limit');
    const envelope = envelopeSchema.parse(JSON.parse(text));
    const value = await decrypt(envelope, await derive(passphrase, decode(envelope.salt)));
    let records: BrowserRecord[];
    if (envelope.format === 'gchat-browser-vault') records = (await this.validate(value)).records;
    else {
      const cli = z.object({ format: z.literal('gchat-wallet'), version: z.literal(1), kind: z.enum(['credential', 'persona', 'backup']), payload: z.unknown() }).strict().parse(value);
      records = [browserRecordSchema.parse(cli.kind === 'backup' ? cli.payload : { kind: cli.kind, record: cli.payload })];
    }
    this.assertSession(s.generation); await this.merge(records);
  }
  static async persistence(storage: StorageManager | undefined = typeof navigator === 'undefined' ? undefined : navigator.storage) {
    if (!storage) return 'unavailable';
    try { return await storage.persist() ? 'granted' : 'denied'; }
    catch { return 'unavailable'; }
  }
  static async benchmarkKdf() {
    const start = performance.now(); await derive('benchmark-only-not-a-secret', new Uint8Array(32));
    return { milliseconds: performance.now() - start, kdf: 'scrypt-N32768-r8-p1' };
  }
}
