const approve = document.querySelector('#approve');
const form = document.querySelector('#result');
const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
const origin = approve.dataset.wallet;
const token = approve.dataset.token;
let popup, done = false, submitted = false;
function show(message) { status.textContent = message; }
function stop(message) {
  done = true;
  popup?.close();
  approve.disabled = true;
  if (retry) retry.hidden = false;
  show(message);
}
function finish(signature) {
  if (done || submitted) return;
  submitted = true;
  stop(signature ? 'Approval received. Completing sign-in...' : 'Sign-in cancelled. Returning to the application...');
  if (signature) {
    const input = document.createElement('input');
    input.type = 'hidden'; input.name = 'signature'; input.value = signature; form.append(input);
  }
  form.submit();
}
approve.onclick = () => {
  if (done) return;
  if (popup && !popup.closed) { popup.focus(); return; }
  popup = window.open(origin, 'gchat-' + token, 'popup,width=520,height=720');
  show(popup ? 'Waiting for wallet approval. Choose a persona in your wallet.' : 'Wallet could not open. Allow popups, then try again.');
  if (retry) retry.hidden = !popup;
};
window.addEventListener('message', event => {
  if (done || !popup || event.origin !== origin || event.source !== popup || !event.data || event.data.version !== 1) return;
  if (event.data.action === 'ready') popup.postMessage({ version: 1, action: 'approve', token }, origin);
  if (event.data.token !== token) return;
  if (event.data.action === 'denied') finish();
  if (event.data.action === 'signed' && typeof event.data.signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(event.data.signature)) finish(event.data.signature);
});
document.querySelector('#cancel').onclick = () => {
  // Cancellation can still return to the client after the popup was closed or denied.
  done = false;
  finish();
};
setTimeout(() => {
  if (!done) stop('Approval expired. Request a fresh approval to continue.');
}, Math.max(0, Number(approve.dataset.expires || Date.now() + 120000) - Date.now()));
setInterval(() => {
  if (!done && popup?.closed) stop('Wallet closed. Sign-in cancelled.');
}, 500);
window.addEventListener('pagehide', () => { done = true; popup?.close(); });
window.addEventListener('pageshow', event => {
  if (event.persisted) stop('This sign-in page was restored. Request a fresh approval to continue.');
});
