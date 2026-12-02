import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { load } from 'cheerio';
import { loginPage, interactionFailure } from '../src/interaction-ui.ts';

function setup(blocked = false) {
  const token = 'A'.repeat(43), origin = 'https://wallet.example';
  const listeners: Record<string, (event: any) => void> = {};
  let submitted = 0, timeout = () => {}, poll = () => {};
  const messages: any[] = [], inputs: any[] = [];
  const popup = { closed: false, close() { this.closed = true; }, focus() {}, postMessage(...args: any[]) { messages.push(args); } };
  const elements: Record<string, any> = {
    '#approve': { dataset: { wallet: origin, token } }, '#redirect-wallet': {}, '#cancel': {}, '#status': {}, '#retry': { hidden: true },
    '#result': { submit() { submitted++; }, append(input: any) { inputs.push(input); } },
  };
  runInNewContext(readFileSync('src/interaction-browser.js', 'utf8'), {
    document: { querySelector: (selector: string) => elements[selector], createElement: () => ({}) },
    window: { open: () => blocked ? null : popup, addEventListener: (name: string, cb: (event: any) => void) => { listeners[name] = cb; } },
    setTimeout(cb: () => void) { timeout = cb; }, setInterval(cb: () => void) { poll = cb; },
  });
  return { token, origin, popup, elements, messages, inputs, listeners, submitted: () => submitted,
    timeout: () => timeout(), poll: () => poll(), message: (data: any) => listeners.message({ origin, source: popup, data }),
    open: () => elements['#approve'].onclick() };
}

test('interaction accepts only the selected wallet window, origin, version and correlation', () => {
  const h = setup(); h.open();
  const { token, origin, popup } = h;
  const data = { version: 1, action: 'signed', token, signature: 'B'.repeat(86) };
  for (const event of [
    { origin: 'https://evil.example', source: popup, data },
    { origin, source: {}, data },
    { origin, source: popup, data: { ...data, version: 2 } },
    { origin, source: popup, data: { ...data, token: 'C'.repeat(43) } },
    { origin, source: popup, data: { ...data, extra: 'unexpected' } },
    { origin, source: popup, data: { ...data, signature: 'bad' } },
  ]) h.listeners.message(event);
  assert.equal(h.submitted(), 0);
  h.message({ version: 1, action: 'ready' });
  assert.equal(h.messages[0][1], origin);
  assert.equal(h.messages[0][0].token, token);
  h.message(data);
  assert.equal(h.submitted(), 1); assert.equal(h.inputs[0].value, data.signature);
  assert.match(h.elements['#status'].textContent, /Completing sign-in/);
  h.message(data); h.elements['#cancel'].onclick();
  assert.equal(h.submitted(), 1);
});

test('blocked wallet, denial, closure, timeout and restored pages have recoverable states', () => {
  const blocked = setup(true); blocked.open();
  assert.match(blocked.elements['#status'].textContent, /Allow popups/);
  assert.equal(blocked.submitted(), 0);
  const denied = setup(); denied.open();
  denied.message({ version: 1, action: 'denied', token: denied.token });
  assert.equal(denied.submitted(), 1); assert.equal(denied.inputs.length, 0);
  assert.match(denied.elements['#status'].textContent, /cancelled/);
  for (const action of ['close', 'expire', 'restore', 'leave']) {
    const h = setup(); h.open();
    if (action === 'close') { h.popup.closed = true; h.poll(); }
    if (action === 'expire') h.timeout();
    if (action === 'restore') h.listeners.pageshow({ persisted: true });
    if (action === 'leave') h.listeners.pagehide({});
    h.message({ version: 1, action: 'signed', token: h.token, signature: 'B'.repeat(86) });
    assert.equal(h.submitted(), 0);
    assert.equal(h.popup.closed, true);
    if (action !== 'leave') {
      assert.equal(h.elements['#retry'].hidden, false);
      assert.equal(h.elements['#approve'].disabled, true);
    }
  }
});

test('top-level handoff closes the popup and ignores its late response', () => {
  const h = setup(); h.open();
  let prevented = false;
  h.elements['#redirect-wallet'].onsubmit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(h.popup.closed, true);
  h.message({ version: 1, action: 'signed', token: h.token, signature: 'B'.repeat(86) });
  assert.equal(h.submitted(), 0);
  h.elements['#redirect-wallet'].onsubmit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
});

test('IdP page escapes request context, labels controls and keeps diagnostics collapsed', () => {
  const page = loginPage({ uid: 'uid', client: '<script>evil</script>', scopes: 'openid email <img>', wallet: 'http://127.0.0.1:3002', token: 'A'.repeat(43), expiresAt: 1234 });
  const $ = load(page);
  assert.equal($('html').attr('lang'), 'en');
  assert.equal($('.client').text(), '<script>evil</script>');
  assert.equal($('script').length, 1);
  assert.equal($('img').length, 0);
  assert.deepEqual($('.scopes li').map((_i, el) => $(el).text()).get(), ['openid', 'email', '<img>']);
  assert.equal($('#status').attr('role'), 'status');
  assert.equal($('details').attr('open'), undefined);
  assert.equal($('label[for="persona"]').length, 1);
  assert.equal($('#retry').attr('href'), '/interaction/uid');
  assert.equal($('#redirect-wallet').attr('method'), 'post');
  assert.equal($('#redirect-wallet').attr('action'), 'http://127.0.0.1:3002/approval');
  assert.equal($('#redirect-wallet input').attr('value'), 'A'.repeat(43));
  assert.equal($('input[name="signature"]').length, 0);
  assert.match(interactionFailure('Unavailable', 'Try again'), /role="alert"/);
});
