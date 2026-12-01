import './runtime-logging.ts';
import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { BbsCrypto } from './crypto.ts';
import { b64, challengeSchema, context, encoded, epoch, DAY } from './protocol.ts';
import { loopbackUrl } from './http.ts';
import { WalletError, fail, loadRecord, saveRecord, walletSnapshot, restoreSnapshot, json, readPrivate, exists, validate,
  credentialFileSchema, receiptSchema, credential, persona } from './wallet.ts';

const help = `GChat local wallet
Usage: npm run wallet -- COMMAND [OPTIONS]

issue   --file PATH --issuer-key PUBLIC_KEY --token-file PATH|- [--issuer URL]
create  --file PATH --credential PATH --expires-at UTC_ISO [--idp URL]
sign    --file PATH --challenge-file PATH|-
inspect --file PATH
list    --directory PATH
migrate --file PATH --output PATH
backup  --file PATH --output PATH --passphrase-file PATH
restore --file PATH --output PATH --passphrase-file PATH
help    (or --help on any command)

--file is a credential or persona key JSON path. New files are never overwritten.
--issuer defaults to http://127.0.0.1:3001; --idp to http://127.0.0.1:3000.
--issuer-key is the trusted public BBS key (not a secret).
--expires-at is a future YYYY-MM-DDTHH:mm:ss.sssZ timestamp within seven days.
--token-file contains a one-use approval token; '-' reads piped stdin.
--challenge-file contains JSON or the page's base64url challenge; '-' reads piped stdin.
Input files must be owned regular files with mode 0600. No secret argv options exist.
inspect/list print only metadata, including expired and incomplete records.
list scans direct .json children, excluding receipt sidecars; invalid files cause failure.
sign writes only the requested signature to stdout; do not log it.

Examples:
  npm run wallet -- issue --file .local/credential.json --issuer-key PUBLIC_KEY --token-file .local/approval.txt
  npm run wallet -- create --file .local/alice.json --credential .local/credential.json --expires-at 2027-01-01T12:00:00.000Z
  npm run wallet -- inspect --file .local/alice.json
  npm run wallet -- list --directory .local/wallet
  npm run wallet -- sign --file .local/alice.json --challenge-file .local/challenge.txt

Credentials expire at the next UTC day boundary; persona expiration is independent.
--passphrase-file PATH optionally unlocks inputs and encrypts all new wallet records.
Use an owned 0600 file containing a strong passphrase (at least 12 bytes); no argv secrets.
backup/restore require it. migrate writes current schemas to a new path, retaining originals.
Backups contain only one credential or one persona key plus its receipt, never provider state.
Restoring keys does not reactivate expired/revoked accounts or replay consumed artifacts.
Lost keys or passphrases cannot be recovered. Keep files and backups private.
A key without a receipt means registration is incomplete or its outcome is unknown.
Keep that key; automatic retry/reconciliation and account recovery do not exist.
`;
const options = {
  file: { type: 'string' }, credential: { type: 'string' }, directory: { type: 'string' },
  issuer: { type: 'string' }, idp: { type: 'string' }, 'issuer-key': { type: 'string' },
  'expires-at': { type: 'string' }, 'token-file': { type: 'string' },
  'challenge-file': { type: 'string' }, 'passphrase-file': { type: 'string' },
  output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} as const;
async function input(path: string) {
  if (path !== '-') return (await readPrivate(path)).trim();
  if (process.stdin.isTTY) fail('Pipe input to stdin or use a private file; interactive secret entry is not supported.');
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (Buffer.byteLength(text) > 65536) fail('Input exceeds the 64 KiB limit.');
  }
  return text.trim();
}
async function post(origin: string, path: string, body: unknown): Promise<unknown> {
  try {
    const response = await fetch(`${loopbackUrl(origin)}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) fail(`Request rejected (HTTP ${response.status}). Check service configuration and obtain a fresh approval or challenge.`);
    return await response.json();
  } catch (error) {
    if (error instanceof WalletError) throw error;
    return fail('Service unavailable or invalid response. Check the service URL and whether it is running.');
  }
}
async function inspect(path: string, passphrase?: string) {
  const raw = await loadRecord(path, undefined, passphrase);
  if (typeof raw === 'object' && raw !== null && 'credential' in raw) {
    const stored = await credential(path, passphrase);
    const expiresAt = (stored.credential.epoch + 1) * DAY;
    console.log(JSON.stringify({ type: 'credential', issuer: stored.issuer ?? 'unknown (legacy file)',
      audience: 'not bound (admission credential)', expiresAt: new Date(expiresAt).toISOString(),
      status: stored.credential.epoch === epoch() ? 'active' : expiresAt <= Date.now() ? 'expired' : 'not yet valid',
      storage: resolve(path) }, null, 2));
  } else {
    const { key, receipt, receiptPath } = await persona(path, passphrase);
    const expiration = receipt?.expiresAt ?? key.expiresAt;
    console.log(JSON.stringify({ type: 'persona', personaId: receipt?.id ?? 'unknown',
      issuer: key.issuer ?? 'unknown (legacy file)', audience: key.audience,
      expiresAt: expiration ? new Date(expiration).toISOString() : 'unknown',
      status: !receipt ? 'incomplete / registration outcome unknown' : receipt.expiresAt <= Date.now() ? 'expired' : 'active',
      storage: resolve(path), receipt: resolve(receiptPath) }, null, 2));
  }
}
async function main() {
  let args;
  try { args = parseArgs({ allowPositionals: true, options }); }
  catch { return fail('Invalid options. Use --help. Tokens and challenges must be read from files or piped stdin, never arguments.'); }
  const { positionals, values } = args;
  if (values.help || positionals[0] === 'help' || positionals.length === 0) { console.log(help); return; }
  const command = positionals[0];
  const allowed: Record<string, string[]> = {
    issue: ['file', 'issuer-key', 'token-file', 'issuer'], create: ['file', 'credential', 'expires-at', 'idp'],
    sign: ['file', 'challenge-file'], inspect: ['file'], list: ['directory'],
    migrate: ['file', 'output'], backup: ['file', 'output'], restore: ['file', 'output'],
  };
  if (positionals.length !== 1 || !allowed[command] || Object.keys(values).some(key => key !== 'passphrase-file' && !allowed[command].includes(key)))
    fail('Unknown command or option for this command. Use --help.');
  const required = (name: keyof typeof options) => {
    const value = values[name];
    if (typeof value !== 'string' || !value) return fail(`Missing --${name}. Use --help for examples.`);
    return value;
  };
  const passphrase = values['passphrase-file'] ? (await readPrivate(values['passphrase-file'])).replace(/\r?\n$/, '') : undefined;
  if (passphrase !== undefined && Buffer.byteLength(passphrase) < 12) fail('Use a passphrase of at least 12 bytes.');
  if ((command === 'backup' || command === 'restore') && !passphrase) fail('Backup and restore require --passphrase-file.');
  if (command === 'list') {
    const directory = required('directory');
    const entries = await readdir(directory);
    let invalid = false;
    for (const name of entries.sort().filter(name => name.endsWith('.json') && !name.endsWith('.persona.json'))) {
      try { await inspect(join(directory, name), passphrase); }
      catch (error) { invalid = true; console.error(`Invalid wallet entry: ${error instanceof WalletError ? error.message : 'Cannot inspect record.'}`); }
    }
    if (invalid) process.exitCode = 1;
    return;
  }
  const file = required('file');
  if (command === 'inspect') return inspect(file, passphrase);
  if (command === 'backup') {
    await saveRecord(required('output'), 'backup', await walletSnapshot(file, passphrase), passphrase);
    return;
  }
  if (command === 'restore' || command === 'migrate') {
    const snapshot = command === 'restore' ? await loadRecord(file, 'backup', passphrase) : await walletSnapshot(file, passphrase);
    await restoreSnapshot(required('output'), snapshot, passphrase);
    return inspect(required('output'), passphrase);
  }
  if (command === 'issue') {
    const issuerKey = validate(encoded(96), required('issuer-key'), 'issuer public key');
    const token = validate(encoded(32), await input(required('token-file')), 'approval token');
    if (await exists(file)) fail('Destination already exists. Choose a new file before consuming an approval.');
    const issuer = loopbackUrl(values.issuer ?? 'http://127.0.0.1:3001');
    const result = validate(credentialFileSchema, await post(issuer, '/issue', { token }), 'issuer response');
    if (result.publicKey !== issuerKey) fail('Unexpected issuer key. Check the trusted issuer configuration.');
    try { (await BbsCrypto.create()).checkCredential(issuerKey, result.credential); }
    catch { fail('Issuer returned an invalid credential signature.'); }
    if (result.credential.epoch !== epoch()) fail('Issuer credential is expired or not yet valid. Request a current credential.');
    await saveRecord(file, 'credential', { ...result, version: 1, issuer }, passphrase);
    return inspect(file, passphrase);
  }
  if (command === 'create') {
    const expiration = required('expires-at');
    const expiresAt = Date.parse(expiration);
    if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== expiration ||
        expiresAt <= Date.now() || expiresAt > Date.now() + 7 * DAY)
      fail('--expires-at must be a future UTC ISO timestamp (YYYY-MM-DDTHH:mm:ss.sssZ), within seven days.');
    const stored = await credential(required('credential'), passphrase);
    if (stored.credential.epoch !== epoch()) fail('Credential is expired or not yet valid. Obtain a current credential before creating a persona.');
    if (await exists(file) || await exists(`${file}.persona.json`)) fail('Destination key or receipt already exists. Choose a new path; never retry an incomplete registration with the same files.');
    const crypto = await BbsCrypto.create();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pk = b64(publicKey.export({ format: 'der', type: 'spki' }));
    const audience = loopbackUrl(values.idp ?? 'http://127.0.0.1:3000');
    const c = validate(challengeSchema, await post(audience, '/admission/challenge', { publicKey: pk, personaExpiresAt: expiresAt }), 'registration challenge');
    if (c.action !== 'register' || c.audience !== audience || c.publicKey !== pk || c.personaId !== '' || c.binding !== '' ||
        c.personaExpiresAt !== expiresAt || c.expiresAt <= Date.now() || c.expiresAt > Date.now() + 120000)
      fail('Unexpected registration challenge. Check the IdP and request a fresh challenge.');
    const presentation = crypto.present(stored.publicKey, stored.credential, c);
    await saveRecord(file, 'persona', { version: 1, audience, publicKey: pk, issuer: stored.issuer, expiresAt,
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) }, passphrase);
    try {
      const receipt = validate(receiptSchema, await post(audience, '/admission/register', {
        nonce: c.nonce, signature: b64(sign(null, context(c), privateKey)), presentation,
      }), 'registration receipt');
      if (receipt.publicKey !== pk || receipt.expiresAt !== expiresAt) fail('Mismatched registration receipt.');
      await saveRecord(`${file}.persona.json`, 'receipt', receipt, passphrase);
    } catch {
      fail('Registration outcome unknown: key retained at the requested --file, but no usable receipt was saved. Keep the key and inspect it. No automatic retry, reconciliation, or account recovery exists.');
    }
    return inspect(file, passphrase);
  }
  const { key, receipt } = await persona(file, passphrase);
  if (!receipt) fail('No receipt: registration is incomplete or its outcome is unknown. Keep the key; account recovery is not available.');
  if (receipt.expiresAt <= Date.now()) fail('Persona has expired. Create a new persona with a current credential.');
  const text = await input(required('challenge-file'));
  let decoded = text;
  if (!text.startsWith('{')) {
    if (!/^[A-Za-z0-9_-]+$/.test(text) || b64(Buffer.from(text, 'base64url')) !== text) fail('Invalid challenge encoding. Save the complete challenge from the login page.');
    decoded = Buffer.from(text, 'base64url').toString('utf8');
  }
  const c = validate(challengeSchema, json(decoded), 'login challenge');
  if (c.action !== 'login' || c.audience !== key.audience || c.publicKey !== key.publicKey || !c.binding ||
      c.personaId !== receipt.id || c.personaExpiresAt !== receipt.expiresAt ||
      c.expiresAt <= Date.now() || c.expiresAt > Date.now() + 120000)
    fail('Login challenge is expired or does not match this persona. Start a fresh login for the intended persona.');
  console.log(b64(sign(null, context(c), createPrivateKey(key.privateKey))));
}
main().catch(error => {
  console.error(`Wallet: ${error instanceof WalletError ? error.message : 'Operation failed. Check file access, input formats, and loopback service URLs; use --help.'}`);
  process.exitCode = 1;
});
