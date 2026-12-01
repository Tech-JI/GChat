import 'fake-indexeddb/auto';
import { IDBObjectStore } from 'fake-indexeddb';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserVault, type BrowserRecord } from '../src/browser-vault.ts';
import { BbsCrypto } from '../src/crypto.ts';
import { saveRecord } from '../src/wallet.ts';

const pass = 'long-test-passphrase';
const verify = async (record: any) => (await BbsCrypto.create()).checkCredential(record.publicKey, record.credential);
const open = (name = randomUUID(), timeout?: number) => BrowserVault.open(name, verify, timeout);
function pending(): Extract<BrowserRecord, { kind: 'persona' }> {
  const keys = generateKeyPairSync('ed25519');
  return { kind: 'persona', record: { version: 1, audience: 'http://127.0.0.1:3000', expiresAt: 1,
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() } };
}
async function stored(name: string, change?: (v: any) => any) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = reject; });
  try {
    return await new Promise<any>((resolve, reject) => {
      const tx = db.transaction('vault', change ? 'readwrite' : 'readonly');
      const s = tx.objectStore('vault'), r = s.get('current'); let value: any;
      r.onsuccess = () => { value = r.result; if (change) s.put(change(value), 'current'); };
      tx.oncomplete = () => resolve(value); tx.onabort = reject;
    });
  } finally { db.close(); }
}

test('encrypted collection, pending completion, offline restoration, conflicts and export tracking', async () => {
  const name = randomUUID(), vault = await open(name), restored = await open();
  try {
    await vault.initialize(pass);
    assert.equal(await vault.changedSinceExport(), true);
    const item = pending(); await vault.merge([item]);
    const persisted = JSON.stringify(await stored(name));
    assert.ok(!persisted.includes(item.record.privateKey)); assert.ok(!persisted.includes(item.record.publicKey));
    assert.ok(!persisted.includes('127.0.0.1')); assert.ok(!persisted.includes('expiresAt'));
    const file = await vault.exportFile(pass);
    assert.equal(await vault.changedSinceExport(), false);
    await restored.initialize(pass); await restored.importFile(file, pass);
    assert.deepEqual(await restored.records(), [item]);
    await restored.importFile(file, pass); assert.equal((await restored.records()).length, 1);
    const completed = { ...item, receipt: { id: Buffer.alloc(32).toString('base64url'), publicKey: item.record.publicKey, expiresAt: 1 } };
    await vault.merge([completed]); assert.equal(await vault.changedSinceExport(), true);
    await assert.rejects(vault.merge([item]), /Conflicting/);
    await assert.rejects(vault.merge([{ ...completed, receipt: { ...completed.receipt, expiresAt: 2 } }]), /Receipt mismatch/);
    await assert.rejects(vault.merge([{ ...item, record: { ...item.record, approvalToken: 'secret' } } as BrowserRecord]));
    assert.deepEqual(await vault.records(), [completed]);
    vault.lock(); await assert.rejects(vault.records(), /locked/);
    await assert.rejects(vault.unlock('wrong'), /Cannot unlock/);
    await vault.unlock(pass); assert.deepEqual(await vault.records(), [completed]);
  } finally { vault.close(); restored.close(); }
});

test('tampering, incompatible KDFs, and unsupported imports fail without changing records', async () => {
  const name = randomUUID(), vault = await open(name);
  try {
    await vault.initialize(pass); await vault.merge([pending()]);
    const before = await vault.records(), file = JSON.parse(await vault.exportFile(pass));
    await assert.rejects(vault.importFile(JSON.stringify({ ...file, kdf: 'scrypt-N2-r8-p1' }), pass));
    await assert.rejects(vault.importFile(JSON.stringify({ ...file, tag: Buffer.alloc(16).toString('base64url') }), pass), /Cannot unlock/);
    await assert.rejects(vault.importFile(JSON.stringify({ format: 'gchat-wallet', version: 1, kind: 'backup', payload: before[0] }), pass));
    assert.deepEqual(await vault.records(), before);
    vault.lock(); await stored(name, value => ({ ...value, envelope: { ...value.envelope, tag: Buffer.alloc(16).toString('base64url') } }));
    await assert.rejects(vault.unlock(pass), /Cannot unlock/); assert.equal(vault.locked, true);
  } finally { vault.close(); }
});

test('CLI encrypted credential and persona backups migrate without changing expiration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'browser-wallet-')), vault = await open();
  try {
    await vault.initialize(pass);
    const bbs = await BbsCrypto.create(), issuer = bbs.issuer();
    const record = { version: 1 as const, publicKey: issuer.publicKey, credential: issuer.issue() };
    const path = join(directory, 'credential.json'); await saveRecord(path, 'credential', record, pass);
    await vault.importFile(await readFile(path, 'utf8'), pass);
    const item = pending(), backup = join(directory, 'backup.json'); await saveRecord(backup, 'backup', item, pass);
    await vault.importFile(await readFile(backup, 'utf8'), pass);
    assert.deepEqual(await vault.records(), [{ kind: 'credential', record }, item]);
    const invalid = { ...record, credential: { ...record.credential, signature: Buffer.alloc(80).toString('base64url') } };
    await assert.rejects(vault.merge([{ kind: 'credential', record: invalid }]));
    assert.equal((await vault.records()).length, 2);
  } finally { vault.close(); await rm(directory, { recursive: true, force: true }); }
});

test('concurrent tabs cannot overwrite a committed update; initialization cannot replace a vault', async () => {
  const name = randomUUID(), first = await open(name), second = await open(name);
  try {
    await first.initialize(pass); await second.unlock(pass);
    const results = await Promise.allSettled([first.merge([pending()]), second.merge([pending()])]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await first.records()).length, 1);
    await assert.rejects(second.initialize(pass));
    assert.equal((await first.records()).length, 1);
  } finally { first.close(); second.close(); }
});

test('quota failure aborts the transaction and preserves the previous collection', async () => {
  const vault = await open();
  const original = IDBObjectStore.prototype.put;
  try {
    await vault.initialize(pass); const item = pending(); await vault.merge([item]);
    IDBObjectStore.prototype.put = function () { throw new DOMException('Quota exceeded', 'QuotaExceededError'); };
    await assert.rejects(vault.merge([pending()]), /quota exceeded/);
    IDBObjectStore.prototype.put = original;
    assert.deepEqual(await vault.records(), [item]);
  } finally { IDBObjectStore.prototype.put = original; vault.close(); }
});

test('inactivity and explicit locking invalidate in-flight operations; persistence denial is nonfatal', async () => {
  const vault = await open(undefined, 20);
  try {
    await vault.initialize(pass);
    await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(vault.locked, true);
    await vault.unlock(pass);
    const operation = vault.exportFile(pass); vault.lock(); await assert.rejects(operation, /locked/);
    assert.equal(await BrowserVault.persistence(undefined), 'unavailable');
    assert.equal(await BrowserVault.persistence({ persist: async () => false } as StorageManager), 'denied');
    assert.equal(await BrowserVault.persistence({ persist: async () => { throw new Error(); } } as unknown as StorageManager), 'unavailable');
    assert.equal(await BrowserVault.persistence({ persist: async () => true } as StorageManager), 'granted');
  } finally { vault.close(); }
});
