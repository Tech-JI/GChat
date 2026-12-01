import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, chmod, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { generateKeyPairSync, verify } from 'node:crypto';
import { BbsCrypto } from '../src/crypto.ts';
import { b64, context, randomId, DAY } from '../src/protocol.ts';

function cli(args: string[], stdin = '') {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/wallet-cli.ts', ...args], { stdio: 'pipe' });
    let out = ''; let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}
test('wallet help, validation, private inspection and signing', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gchat-wallet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'alice.json');
  const keys = generateKeyPairSync('ed25519');
  const key = { version: 1, audience: 'http://127.0.0.1:3000',
    publicKey: b64(keys.publicKey.export({ format: 'der', type: 'spki' })),
    privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) };
  const receipt = { id: randomId(), publicKey: key.publicKey, expiresAt: Date.now() + 3600000 };
  const put = (path: string, data: unknown) => writeFile(path, JSON.stringify(data), { mode: 0o600 });
  await put(file, key); await put(`${file}.persona.json`, receipt);
  const challenge = { version: 'gchat-v2' as const, action: 'login' as const, audience: key.audience,
    publicKey: key.publicKey, personaId: receipt.id, personaExpiresAt: receipt.expiresAt,
    nonce: randomId(), binding: randomId(), expiresAt: Date.now() + 120000 };
  assert.equal((await cli(['--help'])).code, 0);
  assert.equal((await cli(['sign', '--help'])).code, 0);
  const secret = randomId();
  const rejected = await cli(['issue', '--token', secret]);
  assert.equal(rejected.code, 1); assert.ok(!rejected.err.includes(secret));
  const info = await cli(['inspect', '--file', file]);
  assert.equal(info.code, 0); assert.equal(JSON.parse(info.out).personaId, receipt.id);
  assert.ok(!info.out.includes('PRIVATE KEY')); assert.ok(!info.out.includes(key.publicKey));
  const signed = await cli(['sign', '--file', file, '--challenge-file', '-'], b64(Buffer.from(JSON.stringify(challenge))));
  assert.equal(signed.code, 0, signed.err);
  assert.ok(verify(null, context(challenge), keys.publicKey, Buffer.from(signed.out.trim(), 'base64url')));
  for (const changes of [{ version: 'gchat-v1' }, { expiresAt: Date.now() - 1 }, { personaId: randomId() },
    { audience: 'http://127.0.0.1:3002' }, { binding: '' }, { personaExpiresAt: receipt.expiresAt + 1 }]) {
    const result = await cli(['sign', '--file', file, '--challenge-file', '-'], JSON.stringify({ ...challenge, ...changes }));
    assert.equal(result.code, 1); assert.equal(result.out, '');
  }
  await chmod(file, 0o644);
  assert.match((await cli(['inspect', '--file', file])).err, /0600/);
  await chmod(file, 0o600);
  const link = join(dir, 'link.json');
  await symlink(file, link);
  assert.equal((await cli(['inspect', '--file', link])).code, 1);
  await rm(link);
  assert.equal((await cli(['inspect', '--file', join(dir, 'missing.json')])).code, 1);
  const challengeFile = join(dir, 'challenge.txt');
  await writeFile(challengeFile, JSON.stringify(challenge), { mode: 0o600 });
  assert.equal((await cli(['sign', '--file', file, '--challenge-file', challengeFile])).code, 0);
  await writeFile(challengeFile, '{invalid');
  assert.equal((await cli(['sign', '--file', file, '--challenge-file', challengeFile])).code, 1);
  await put(`${file}.persona.json`, { ...receipt, version: 99 });
  assert.equal((await cli(['inspect', '--file', file])).code, 1);
  await put(`${file}.persona.json`, receipt);
  for (const data of [{ ...key, version: 2 }, { ...key, privateKey: secret }, { ...key, publicKey: randomId() }]) {
    await put(file, data);
    const result = await cli(['inspect', '--file', file]);
    assert.equal(result.code, 1); assert.ok(!result.err.includes(secret));
  }
  await writeFile(file, `{"privateKey":"${secret}"`);
  const malformed = await cli(['inspect', '--file', file]);
  assert.equal(malformed.code, 1); assert.ok(!malformed.err.includes(secret));
  await put(file, key); await put(`${file}.persona.json`, { ...receipt, expiresAt: Date.now() - 1 });
  assert.match((await cli(['inspect', '--file', file])).out, /expired/);
  assert.match((await cli(['sign', '--file', file, '--challenge-file', '-'])).err, /expired/);
  await put(`${file}.persona.json`, { ...receipt, publicKey: b64(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' })) });
  assert.match((await cli(['inspect', '--file', file])).err, /does not match/);
  await rm(`${file}.persona.json`);
  assert.match((await cli(['list', '--directory', dir])).out, /outcome unknown/);
});

test('wallet issuance, creation and interrupted registration retain private keys', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gchat-wallet-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const crypto = await BbsCrypto.create(); const issuer = crypto.issuer();
  const issued = issuer.issue(); let challenge: any; let interrupt = false; let registrations = 0;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/issue') return res.end(JSON.stringify({ publicKey: issuer.publicKey, credential: issued }));
    if (req.url === '/admission/challenge') {
      challenge = { version: 'gchat-v2', action: 'register', audience: origin, ...input,
        personaId: '', binding: '', nonce: randomId(), expiresAt: Date.now() + 120000 };
      return res.end(JSON.stringify(challenge));
    }
    registrations++;
    crypto.verify(issuer.publicKey, input.presentation, challenge);
    if (interrupt) return res.destroy();
    res.end(JSON.stringify({ id: randomId(), publicKey: challenge.publicKey, expiresAt: challenge.personaExpiresAt }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const credentialFile = join(dir, 'credential.json');
  const issue = await cli(['issue', '--file', credentialFile, '--issuer', origin, '--issuer-key', issuer.publicKey, '--token-file', '-'], randomId());
  assert.equal(issue.code, 0, issue.err);
  assert.ok(!issue.out.includes(issued.secret)); assert.ok(!issue.out.includes(issued.signature));
  assert.equal((await stat(credentialFile)).mode & 0o777, 0o600);
  const create = (file: string) => cli(['create', '--file', file, '--credential', credentialFile,
    '--idp', origin, '--expires-at', new Date(Date.now() + 3600000).toISOString()]);
  const file = join(dir, 'persona.json');
  const created = await create(file); assert.equal(created.code, 0, created.err);
  assert.equal(JSON.parse(created.out).issuer, origin);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await create(file)).code, 1); assert.equal(registrations, 1);
  interrupt = true;
  const pending = join(dir, 'pending.json');
  const interrupted = await create(pending);
  assert.equal(interrupted.code, 1); assert.match(interrupted.err, /outcome unknown/);
  assert.ok(JSON.parse(await readFile(pending, 'utf8')).payload.privateKey);
  assert.match((await cli(['inspect', '--file', pending])).out, /outcome unknown/);
  assert.equal((await create(pending)).code, 1); assert.equal(registrations, 2);
  await writeFile(credentialFile, JSON.stringify({ publicKey: issuer.publicKey, credential: issuer.issue(Date.now() - DAY) }));
  assert.match((await cli(['inspect', '--file', credentialFile])).out, /expired/);
  assert.match((await create(join(dir, 'expired.json'))).err, /expired/);
  assert.equal(registrations, 2);
  for (const record of [
    { version: 99, publicKey: issuer.publicKey, credential: issued },
    { publicKey: issuer.publicKey, credential: { ...issued, secret: randomId() } },
    { publicKey: issuer.publicKey, credential: { ...issued, signature: 'invalid' } },
  ]) {
    await writeFile(credentialFile, JSON.stringify(record));
    const result = await cli(['inspect', '--file', credentialFile]);
    assert.equal(result.code, 1); assert.ok(!result.err.includes(issued.secret));
  }
});
