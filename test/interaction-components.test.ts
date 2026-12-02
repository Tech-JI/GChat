import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { interactionFailure, loginPage } from '../src/interaction-ui.ts';

test('IdP interaction components expose accessible controls and escape untrusted content', () => {
  const html = loginPage({
    uid: 'interaction-test',
    client: '<img src=x onerror=alert(1)>',
    scopes: 'openid profile',
    wallet: 'https://wallet.example',
    token: 'A'.repeat(43),
    expiresAt: 2_000_000_000_000,
  });
  const $ = load(html);
  assert.equal($('main > h1').text(), 'Sign in with your wallet');
  assert.equal($('section[aria-labelledby="request-heading"] #request-heading').text(), 'Requesting application');
  assert.equal($('section[aria-labelledby="persona-heading"] h2').text(), 'Choose a persona');
  assert.equal($('#status').attr('role'), 'status');
  assert.equal($('#status').attr('aria-live'), 'polite');
  assert.equal($('#approve').text(), 'Open wallet');
  assert.equal($('.client').html(), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal($('img').length, 0);
  assert.deepEqual($('.scopes li').map((_i, item) => $(item).text()).get(), ['openid', 'profile']);

  const $failure = load(interactionFailure('Sign-in unavailable', '<script>secret</script>', '/retry'));
  assert.equal($failure('[role="alert"]').text(), '<script>secret</script>');
  assert.equal($failure('script').length, 0);
  assert.equal($failure('a').attr('href'), '/retry');
});
