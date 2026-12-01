import { BrowserVault } from './browser-vault.ts';
import { approvalContext, signApproval } from './browser-approval.ts';

const idp = document.body.dataset.idp!;
const status = document.querySelector<HTMLElement>('#status')!;
const select = document.querySelector<HTMLSelectElement>('#persona')!;
const approve = document.querySelector<HTMLButtonElement>('#approve')!;
const pass = document.querySelector<HTMLInputElement>('#passphrase')!;
const vault = await BrowserVault.open('gchat-wallet', async () => { throw new Error('This approval wallet accepts persona backups only'); });
let token: string | undefined;
let context: ReturnType<typeof approvalContext.parse> | undefined;
let finished = false;
async function api(action: string, persona?: string) {
  const response = await fetch(`${idp}/wallet-approval`, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, action, ...(persona ? { persona } : {}) }) });
  if (!response.ok) throw new Error('Approval unavailable. Start a new sign-in.');
  return response.json();
}
function showSelection() { document.querySelector('#selected')!.textContent = select.selectedOptions[0]?.textContent ?? ''; }
select.addEventListener('change', showSelection);
function lock() { vault.lock(); select.replaceChildren(); showSelection(); approve.disabled = true; pass.value = ''; }
function respond(action: 'signed' | 'denied', signature?: string) {
  if (finished) return;
  finished = true;
  window.opener?.postMessage({ version: 1, action, token, ...(signature ? { signature } : {}) }, idp);
  lock(); status.textContent = action === 'signed' ? 'Approved.' : 'Approval denied.';
}
async function refresh() {
  select.replaceChildren();
  for (const item of await vault.records()) {
    if (item.kind !== 'persona' || !item.receipt || item.record.audience !== idp || item.receipt.expiresAt <= Date.now()) continue;
    const option = document.createElement('option'); option.value = item.receipt.id;
    option.textContent = `${item.receipt.id} | Expires ${new Date(item.receipt.expiresAt).toLocaleString()}`;
    select.append(option);
  }
  showSelection();
  approve.disabled = !context || !select.options.length || finished;
  status.textContent = select.options.length ? 'Wallet unlocked.' : 'No available personas.';
}
function run(operation: () => Promise<void>) {
  void operation().catch(error => { status.textContent = error instanceof Error ? error.message : 'Operation failed'; });
}
window.addEventListener('message', event => {
  if (event.origin !== idp || event.source !== window.opener || token || finished) return;
  const data = event.data;
  if (!data || data.version !== 1 || data.action !== 'approve' || typeof data.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.token)) return;
  token = data.token;
  run(async () => {
    context = approvalContext.parse(await api('context'));
    if (context.audience !== idp || context.expiresAt <= Date.now() || context.expiresAt > Date.now() + 120_000) throw new Error('Invalid approval request');
    document.querySelector('#request')!.textContent = `Sign in to ${context.client} at ${context.audience}`;
    setTimeout(() => respond('denied'), Math.max(0, context.expiresAt - Date.now()));
    if (!vault.locked) await refresh();
  });
});
window.opener?.postMessage({ version: 1, action: 'ready' }, idp);
document.querySelector('#unlock')!.addEventListener('click', () => run(async () => { const value = pass.value; pass.value = ''; await vault.unlock(value); await refresh(); }));
document.querySelector('#create')!.addEventListener('click', () => run(async () => { const value = pass.value; pass.value = ''; await vault.initialize(value); await BrowserVault.persistence(); await refresh(); }));
document.querySelector('#lock')!.addEventListener('click', () => { lock(); status.textContent = 'Wallet locked.'; });
document.querySelector('#import')!.addEventListener('click', () => run(async () => {
  const file = document.querySelector<HTMLInputElement>('#file')!.files?.[0];
  const input = document.querySelector<HTMLInputElement>('#backup-passphrase')!;
  const password = input.value; input.value = '';
  if (!file || file.size > 4_100_000) throw new Error('Select an encrypted persona backup under 4.1 MB');
  await vault.importFile(await file.text(), password); await refresh();
}));
approve.addEventListener('click', () => run(async () => {
  if (!context || !token || finished) return;
  approve.disabled = true;
  const item = (await vault.records()).find(item => item.kind === 'persona' && item.receipt?.id === select.value);
  if (!item) throw new Error('Persona unavailable');
  const signature = await signApproval(await api('challenge', select.value), context, token, item);
  if (vault.locked || finished || context.expiresAt <= Date.now()) throw new Error('Approval expired or wallet locked');
  respond('signed', signature);
}));
document.querySelector('#deny')!.addEventListener('click', () => respond('denied'));
window.addEventListener('pagehide', () => { lock(); });
setInterval(() => { if (vault.locked) { select.replaceChildren(); showSelection(); approve.disabled = true; } }, 1000);
