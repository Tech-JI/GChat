import { BrowserVault } from './browser-vault.ts';
import { WalletWorker, UnsupportedCryptoError } from './wallet-worker-client.ts';
import { approvalContext, signApproval } from './browser-approval.ts';

const redirectToken = document.body.dataset.approval;
const idp = document.body.dataset.idp!;
const status = document.querySelector<HTMLElement>('#status')!;
const select = document.querySelector<HTMLSelectElement>('#persona')!;
const approve = document.querySelector<HTMLButtonElement>('#approve')!;
const pass = document.querySelector<HTMLInputElement>('#passphrase')!;
const vault = new WalletWorker();
const issuer = document.body.dataset.issuer!;
const issuerKey = document.body.dataset.key!;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>('#' + id)!;
let request: { id: string; token: string; expiresAt: number } | undefined;
let session = 0;
let token: string | undefined;
let context: ReturnType<typeof approvalContext.parse> | undefined;
let finished = false;
async function api(action: string, persona?: string) {
  const response = await fetch(`${idp}/wallet-approval`, { method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, action, ...(persona ? { persona } : {}) }) });
  if (!response.ok) throw new Error('Approval unavailable. Start a new sign-in.');
  return response.json();
}
function showSelection() { document.querySelector('#selected')!.textContent = select.selectedOptions[0]?.textContent ?? ''; }
select.addEventListener('change', showSelection);
function lock() { session++; request = undefined; vault.lock(); select.replaceChildren(); showSelection(); approve.disabled = true; pass.value = ''; element<HTMLInputElement>('backup-passphrase').value = ''; element('credentials').replaceChildren(); element('personas').replaceChildren(); element('credential').replaceChildren(); element('issuance').textContent = ''; element('unlocked').hidden = true; }
function respond(action: 'signed' | 'denied', signature?: string) {
  if (finished) return;
  finished = true;
  if (redirectToken && token) {
    const form = document.createElement('form');
    form.method = 'post'; form.action = `${idp}/wallet-return`;
    for (const [name, value] of Object.entries({ token, ...(signature ? { signature } : {}) })) {
      const input = document.createElement('input'); input.type = 'hidden'; input.name = name; input.value = value; form.append(input);
    }
    document.body.append(form); form.submit();
  } else window.opener?.postMessage({ version: 1, action, token, ...(signature ? { signature } : {}) }, idp);
  lock(); status.textContent = action === 'signed' ? 'Approved.' : 'Approval denied.';
}
async function refresh() {
  const started = session;
  const records = await vault.records();
  const changed = await vault.call<boolean>('changedSinceExport');
  if (started !== session || vault.locked) return;
  select.replaceChildren();
  element('unlocked').hidden = false;
  element('credentials').replaceChildren(); element('personas').replaceChildren(); element('credential').replaceChildren();
  const scope = element<HTMLSelectElement>('export-scope'); scope.replaceChildren(new Option('Full wallet', 'all'));
  records.forEach((item, index) => {
    scope.append(new Option(`${item.kind === 'credential' ? 'Credential' : 'Persona'} ${index + 1} (CLI backup)`, String(index)));
    const row = document.createElement('p');
    if (item.kind === 'credential') {
      const end = (item.record.credential.epoch + 1) * 86400000;
      row.textContent = `Credential ${index + 1} | Issuer: ${item.record.issuer ?? 'Unknown'} | ${end <= Date.now() ? 'Expired' : 'Valid until'} ${new Date(end).toLocaleString()}`;
      element('credentials').append(row);
      if (item.record.credential.epoch === Math.floor(Date.now() / 86400000) && item.record.publicKey === issuerKey) {
        const option = document.createElement('option'); option.value = String(index); option.textContent = `Credential ${index + 1}`; element('credential').append(option);
      }
    } else {
      row.textContent = `${item.receipt?.id ?? 'Incomplete registration: keys retained; account status unknown'} | ${item.record.audience} | ${((item.receipt?.expiresAt ?? item.record.expiresAt ?? 0) <= Date.now()) ? 'Expired' : 'Expires'} ${new Date(item.receipt?.expiresAt ?? item.record.expiresAt ?? 0).toLocaleString()} | GoToSocial association unknown`;
      element('personas').append(row);
    }
  });
  element('backup-state').textContent = changed ? 'Changes since last export.' : 'Export generated. Verify your saved backup.';
  for (const item of records) {
    if (item.kind !== 'persona' || !item.receipt || item.record.audience !== idp || item.receipt.expiresAt <= Date.now()) continue;
    const option = document.createElement('option'); option.value = item.receipt.id;
    option.textContent = `${item.receipt.id} | Expires ${new Date(item.receipt.expiresAt).toLocaleString()}`;
    select.append(option);
  }
  showSelection();
  approve.disabled = !context || !select.options.length || finished;
  status.textContent = select.options.length ? 'Wallet unlocked.' : 'No available personas.';
}
let busy = false;
function run(operation: () => Promise<void>) {
  if (busy) return;
  busy = true; status.textContent = 'Working...';
  void operation().catch(error => { status.textContent = error instanceof UnsupportedCryptoError ? 'Web Crypto Ed25519 is unavailable. Use a supported Chromium browser on HTTPS or localhost.' : 'Operation failed. Check the passphrase, file and service availability. Expired or restart-invalidated requests require a fresh request; incomplete registrations keep their keys.'; }).finally(() => { busy = false; });
}
async function acceptRequest(value: string) {
  token = value;
  try {
    context = approvalContext.parse(await api('context'));
    if (context.audience !== idp || context.expiresAt <= Date.now() || context.expiresAt > Date.now() + 120_000) throw new Error('Invalid approval request');
    document.querySelector('#request')!.textContent = `Sign in to ${context.client} at ${context.audience}`;
    setTimeout(() => { if (!finished) { finished = true; lock(); status.textContent = 'Approval expired. Start a new sign-in.'; } }, Math.max(0, context.expiresAt - Date.now()));
    if (!vault.locked) await refresh();
  } catch { context = undefined; status.textContent = 'Approval unavailable. Start a new sign-in.'; }
}
window.addEventListener('message', event => {
  if (redirectToken || !window.opener || event.origin !== idp || event.source !== window.opener || token || finished) return;
  const data = event.data;
  if (!data || Object.keys(data).sort().join(',') !== 'action,token,version' || data.version !== 1 || data.action !== 'approve' || typeof data.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.token)) return;
  void acceptRequest(data.token);
});
if (redirectToken) {
  delete document.body.dataset.approval;
  void acceptRequest(redirectToken);
} else window.opener?.postMessage({ version: 1, action: 'ready' }, idp);
document.querySelector('#unlock')!.addEventListener('click', () => run(async () => { const value = pass.value; pass.value = ''; await vault.unlock(value); await refresh(); }));
document.querySelector('#create')!.addEventListener('click', () => run(async () => { if (!confirm('Create an encrypted wallet? Lost passphrases cannot be recovered.')) return; const value = pass.value; pass.value = ''; await vault.initialize(value); const persistence = await BrowserVault.persistence(); element('persistence').textContent = persistence === 'granted' ? 'Persistent storage granted. Site data can still be cleared.' : 'Persistent storage unavailable or denied. Keep an encrypted backup.'; await refresh(); }));
document.querySelector('#lock')!.addEventListener('click', () => { lock(); status.textContent = 'Wallet locked.'; });
document.querySelector('#import')!.addEventListener('click', () => run(async () => {
  const file = document.querySelector<HTMLInputElement>('#file')!.files?.[0];
  const input = document.querySelector<HTMLInputElement>('#backup-passphrase')!;
  const password = input.value; input.value = '';
  if (!file || file.size > 4_100_000) throw new Error('Select an encrypted backup under 4.1 MB');
  if (!confirm('Import and merge this encrypted backup? Conflicting records will be rejected.')) return;
  await vault.importFile(await file.text(), password); await refresh();
}));
approve.addEventListener('click', () => run(async () => {
  if (!context || !token || finished) return;
  const started = session;
  approve.disabled = true;
  const item = (await vault.records()).find(item => item.kind === 'persona' && item.receipt?.id === select.value);
  if (!item) throw new Error('Persona unavailable');
  const signature = await signApproval(await api('challenge', select.value), context, token, item);
  if (started !== session || vault.locked || finished || context.expiresAt <= Date.now()) throw new Error('Approval expired or wallet locked');
  respond('signed', signature);
}));
document.querySelector('#deny')!.addEventListener('click', () => respond('denied'));
window.addEventListener('pagehide', () => { finished = true; context = undefined; lock(); });
window.addEventListener('pageshow', event => { if (event.persisted) { finished = true; context = undefined; lock(); status.textContent = 'Sign-in interrupted. Start a new sign-in.'; } });
setInterval(() => { if (vault.locked && !element('unlocked').hidden) lock(); }, 1000);
async function issuerPost(path: string, body: unknown) {
  const response = await fetch(issuer + path, { method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Issuer unavailable');
  return response.json();
}
element('request-credential').addEventListener('click', () => run(async () => {
  if (!confirm(`Request eligibility approval from ${issuer}?`)) return;
  const started = session;
  const result = await issuerPost('/credential-request', {});
  if (started !== session || vault.locked) return;
  if (!/^[A-Za-z0-9_-]{43}$/.test(result.id) || !/^[A-Za-z0-9_-]{43}$/.test(result.token) || !Number.isSafeInteger(result.expiresAt)) throw new Error();
  request = result;
  element('issuance').textContent = `Pending issuer approval. Request reference: ${result.id}. Expires ${new Date(result.expiresAt).toLocaleString()}`;
  element<HTMLButtonElement>('check-request').disabled = false;
  element<HTMLButtonElement>('receive').disabled = true;
  status.textContent = 'Approval requested.';
}));
element('check-request').addEventListener('click', () => run(async () => {
  if (!request) throw new Error();
  const current = request;
  const result = await issuerPost('/credential-status', { id: current.id, token: current.token });
  if (request !== current || vault.locked) return;
  if (!['pending', 'approved', 'denied', 'expired'].includes(result.state)) throw new Error();
  element('issuance').textContent = `Issuer approval: ${result.state}`;
  element<HTMLButtonElement>('receive').disabled = result.state !== 'approved';
  status.textContent = 'Approval checked.';
}));
element('receive').addEventListener('click', () => run(async () => {
  if (!request || !confirm('Receive and store this credential? Approval is consumed once.')) return;
  const current = request, started = session;
  const result = await issuerPost('/credential-issue', { id: current.id, token: current.token });
  if (started !== session || vault.locked) return;
  await vault.call('importCredential', { version: 1, issuer, ...result }, issuerKey);
  request = undefined; element<HTMLButtonElement>('receive').disabled = true;
  element('issuance').textContent = 'Credential stored.'; await refresh();
}));
element('import-credential').addEventListener('click', () => run(async () => {
  const file = element<HTMLInputElement>('credential-file').files?.[0];
  if (!file || file.size > 65536) throw new Error();
  if (!confirm('Validate and import this credential from the configured issuer?')) return;
  let value = JSON.parse(await file.text());
  if (value.format === 'gchat-wallet' && value.version === 1 && value.kind === 'credential') value = value.payload;
  await vault.call('importCredential', value, issuerKey); await refresh();
}));
element('register').addEventListener('click', () => run(async () => {
  const index = element<HTMLSelectElement>('credential').value;
  const expiresAt = new Date(element<HTMLInputElement>('expiration').value).getTime();
  if (!index || !Number.isFinite(expiresAt)) throw new Error();
  if (!confirm(`Create an independent persona at ${idp}, expiring ${new Date(expiresAt).toLocaleString()}? This deadline cannot be extended.`)) return;
  try { await vault.call('register', Number(index), idp, expiresAt, issuerKey); }
  finally { if (!vault.locked) await refresh(); }
}));
element('export').addEventListener('click', () => run(async () => {
  const scope = element<HTMLSelectElement>('export-scope').value;
  if (!confirm(scope === 'all' ? 'Generate an encrypted full-wallet backup containing all credentials and persona keys?' : 'Export only the selected record as an encrypted CLI-compatible backup?')) return;
  const input = element<HTMLInputElement>('backup-passphrase'), password = input.value; input.value = '';
  const text = scope === 'all' ? await vault.call<string>('exportFile', password) : await vault.call<string>('exportRecordFile', Number(scope), password);
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = 'gchat-wallet-backup.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000); await refresh();
}));
