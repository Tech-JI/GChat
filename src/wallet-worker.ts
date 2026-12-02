import { BrowserVault, browserRecordSchema } from './browser-vault.ts';
import { BrowserBbs, newPersona } from './browser-crypto.ts';
const bbs = new BrowserBbs();
const ready = BrowserVault.open('gchat-wallet', record => bbs.verify(record));
let vault: BrowserVault;
void ready.then(value => { vault = value; });
async function post(origin: string, path: string, body: unknown) {
  const response = await fetch(origin + path, { method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Request unavailable');
  return response.json();
}
let generation = 0;
async function execute(method: string, args: any[]) {
  await ready;
  switch (method) {
    case 'initialize': {
      // Fail before storing anything on browsers without Web Crypto Ed25519.
      try { await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']); }
      catch { throw new Error('unsupported-crypto'); }
      return vault.initialize(args[0]);
    }
    case 'unlock': return vault.unlock(args[0]);
    case 'records': return vault.records();
    case 'importFile': return vault.importFile(args[0], args[1]);
    case 'exportFile': return vault.exportFile(args[0]);
    case 'exportRecordFile': return vault.exportRecordFile(args[0], args[1]);
    case 'changedSinceExport': return vault.changedSinceExport();
    case 'importCredential': {
      const item = browserRecordSchema.parse({ kind: 'credential', record: args[0] });
      if (item.record.publicKey !== args[1]) throw new Error('Untrusted issuer');
      return vault.merge([item]);
    }
    case 'register': {
      const session = generation;
      const [index, audience, expiresAt, issuerKey] = args;
      const credential = (await vault.records())[index];
      if (!credential || credential.kind !== 'credential' || credential.record.publicKey !== issuerKey) throw new Error('Credential unavailable');
      const pending = await newPersona(audience, expiresAt);
      await vault.merge([pending]);
      const challenge = await post(audience, '/admission/challenge', { publicKey: pending.record.publicKey, personaExpiresAt: expiresAt });
      const proof = await bbs.registration(credential.record, pending, challenge);
      if (vault.locked || generation !== session) throw new Error('Wallet locked');
      const receipt = await post(audience, '/admission/register', proof);
      if (generation !== session) throw new Error('Wallet locked');
      await vault.merge([browserRecordSchema.parse({ ...pending, receipt })]);
      return;
    }
    default: throw new Error('Unknown operation');
  }
}
let queue = Promise.resolve();
self.addEventListener('message', event => {
  const { id, method, args } = event.data;
  if (method === 'lock') { generation++; void ready.then(value => { value.lock(); self.postMessage({ id, result: undefined, locked: true }); }); return; }
  const requestedGeneration = generation;
  queue = queue.then(async () => {
    try { if (requestedGeneration !== generation) throw new Error('Wallet locked'); const result = await execute(method, args); self.postMessage({ id, result, locked: vault.locked }); }
    catch (error) { self.postMessage({ id, error: error instanceof Error && error.message === 'unsupported-crypto' ? 'unsupported-crypto' : 'operation-failed', locked: vault?.locked ?? true }); }
  });
});
setInterval(() => { if (vault?.locked) self.postMessage({ locked: true }); }, 1000);
