import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { b64, randomId } from '../src/protocol.ts';
import { BbsCrypto } from '../src/crypto.ts';
import { loadRecord, saveRecord, walletSnapshot, restoreSnapshot, credential } from '../src/wallet.ts';

test('versioned encrypted storage authenticates data and rejects incompatible formats', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wallet-storage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const issuer = (await BbsCrypto.create()).issuer();
  const record = { version: 1, publicKey: issuer.publicKey, credential: issuer.issue() };
  const passphrase = 'long unique test passphrase';
  const file = join(dir, 'credential.json');
  await saveRecord(file, 'credential', record, passphrase);
  const original = await readFile(file, 'utf8');
  assert.ok(!original.includes(record.credential.secret));
  assert.ok(!original.includes(record.credential.signature));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await credential(file, passphrase), record);
  await assert.rejects(loadRecord(file), /requires/);
  await assert.rejects(loadRecord(file, 'credential', 'incorrect passphrase'), /Cannot unlock/);
  await assert.rejects(loadRecord(file, 'persona', passphrase), /type/);
  await assert.rejects(saveRecord(file, 'credential', record, passphrase), /never overwritten/);
  assert.equal(await readFile(file, 'utf8'), original);
  const envelope = JSON.parse(original);
  for (const changes of [{ version: 2 }, { kdf: 'scrypt-N1' }, { extra: true },
    { tag: b64(Buffer.alloc(16)) }, { salt: b64(Buffer.alloc(32)) },
    { iv: b64(Buffer.alloc(12)) }, { ciphertext: 'AAAA' }]) {
    await writeFile(file, JSON.stringify({ ...envelope, ...changes }));
    await assert.rejects(loadRecord(file, 'credential', passphrase));
  }
  for (const raw of [{ ...record, version: 99 }, { format: 'unknown', ...record },
    { format: 'gchat-wallet', version: 2, kind: 'credential', payload: record }]) {
    await writeFile(file, JSON.stringify(raw));
    await assert.rejects(loadRecord(file));
  }
  await writeFile(file, JSON.stringify(record));
  const snapshot = await walletSnapshot(file);
  const backup = join(dir, 'backup.json');
  await saveRecord(backup, 'backup', snapshot, passphrase);
  const restored = join(dir, 'restored.json');
  await restoreSnapshot(restored, await loadRecord(backup, 'backup', passphrase), passphrase);
  assert.deepEqual(await credential(restored, passphrase), record);
  await assert.rejects(loadRecord(file, 'backup'), /versioned wallet backup/);
  await assert.rejects(restoreSnapshot(join(dir, 'bad.json'), { ...snapshot, providerArtifacts: [] }));
  await assert.rejects(saveRecord(join(dir, 'bad.json'), 'backup', { kind: 'AccessToken', record: {} }, passphrase));
});

test('CLI migration and encrypted backup/restore preserve legacy, expired and incomplete personas', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wallet-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = generateKeyPairSync('ed25519');
  const key = { audience: 'http://127.0.0.1:3000',
    publicKey: b64(keys.publicKey.export({ format: 'der', type: 'spki' })),
    privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) };
  const receipt = { id: randomId(), publicKey: key.publicKey, expiresAt: Date.now() - 1000 };
  const legacy = join(dir, 'legacy.json');
  await writeFile(legacy, JSON.stringify(key), { mode: 0o600 });
  await writeFile(`${legacy}.persona.json`, JSON.stringify(receipt), { mode: 0o600 });
  const password = join(dir, 'passphrase');
  await writeFile(password, 'long unique test passphrase\n', { mode: 0o600 });
  const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/wallet-cli.ts', ...args], { encoding: 'utf8' });
  const encrypted = join(dir, 'encrypted.json');
  const migrated = run(['migrate', '--file', legacy, '--output', encrypted, '--passphrase-file', password]);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /expired/);
  assert.deepEqual(JSON.parse(await readFile(legacy, 'utf8')), key);
  for (const path of [encrypted, `${encrypted}.persona.json`]) {
    const text = await readFile(path, 'utf8');
    assert.ok(!text.includes(key.privateKey.toString()));
    assert.ok(!text.includes(receipt.id));
    assert.equal(JSON.parse(text).format, 'gchat-wallet-encrypted');
  }
  const backup = join(dir, 'backup.json');
  assert.equal(run(['backup', '--file', encrypted, '--output', backup]).status, 1);
  assert.equal(run(['backup', '--file', encrypted, '--output', backup, '--passphrase-file', password]).status, 0);
  const restored = join(dir, 'restored.json');
  const args = ['restore', '--file', backup, '--output', restored, '--passphrase-file', password];
  assert.equal(run(args).status, 0);
  assert.equal(run(args).status, 1);
  const signed = run(['sign', '--file', restored, '--challenge-file', '-', '--passphrase-file', password]);
  assert.equal(signed.status, 1); assert.match(signed.stderr, /expired/); assert.equal(signed.stdout, '');
  await rm(`${legacy}.persona.json`);
  const pending = join(dir, 'pending.json');
  await restoreSnapshot(pending, await walletSnapshot(legacy));
  assert.match(run(['inspect', '--file', pending]).stdout, /outcome unknown/);
  await assert.rejects(restoreSnapshot(join(dir, 'mismatch.json'), { kind: 'persona', record: key,
    receipt: { ...receipt, publicKey: b64(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' })) } }), /does not match/);
});
