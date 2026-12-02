# GoToSocial & Elk Integration Report

This report documents automated compatibility, lifecycle, and privacy testing of
GChat against unmodified **GoToSocial v0.22.3** and **Elk v0.15.0**.

## Test commands at a glance

All integration tests run on **Linux x64** with **Node.js 22.13+** (verified on Node
24) using isolated ports, secrets, and SQLite databases—never touching a running
`npm run demo` instance:

| Command | Scope |
| --- | --- |
| `npm run test:gotosocial` | Headless HTTP + SQLite verification against GoToSocial v0.22.3 (`10ae814b...`). |
| `npm run test:gotosocial-browser` | Full Playwright Chromium login, switching, timeout, and error flows through the GChat web wallet and GoToSocial (~2 min). |
| `npm run test:gotosocial-elk` | Full Playwright Chromium Mastodon OAuth flow through pinned Elk v0.15.0 (`fe58a2b5...`) and local HTTPS proxies. |

> **Local build caches:** `test:gotosocial` caches and SHA-256-verifies
> `gotosocial_0.22.3_linux_amd64.tar.gz` under `.local/gotosocial-0.22.3` (delete
> that directory to re-extract). `test:gotosocial-elk` caches the SHA-256-verified
> Elk v0.15.0 build under `.local/elk-0.15.0/.output` (delete `.output` to force a
> fresh pnpm build; ephemeral TLS certs are regenerated on every run).

## What `npm run test:gotosocial` verifies

1. **Unlinkable provisioning:** One operator-approved BBS credential registers two
   independent Ed25519 personas, which log into GoToSocial via OIDC, pick distinct
   usernames, and receive separate GoToSocial account IDs and ActivityPub actor URLs.
2. **Standard OAuth & posting:** Each account authorizes a normal Mastodon-compatible
   OAuth client (`read write`), publishes a public post, and fetches it back.
3. **Repeat login & restart durability:** Fresh cookie jars and new persona
   signatures return each user to their existing GoToSocial account—both before and
   after restarting the issuer and IdP with their durable key/SQLite files.
4. **Read-only SQLite & log inspection:** Confirms two distinct `external_id`
   subjects/emails, non-admin status, `sign_up_ip = NULL` (with `log-client-ip: false`),
   and exact-string absence of raw BBS signatures, hidden secrets, issuer keys,
   admission proofs, and persona public keys in GoToSocial's DB and logs.
5. **Automatic expiration (`expiration-report.json`):** Promotes the long-lived
   second account to a fixture-only admin via GoToSocial's CLI, verifies that the
   first persona's OAuth token still works immediately after `expiresAt` *before* the
   worker runs, runs the [expiration worker](expiration-worker.md) across fresh
   processes, and confirms old-token rejection (`401`/`403`) while the second
   persona stays active.

## Key compatibility & email findings

- **Email claims must be inside the ID token:** GoToSocial's `/oauth/finalize`
  handler reads `email` directly from the authorization-code ID token rather than
  querying `UserInfo`. Setting `conformIdTokenClaims: false` in `oidc-provider`
  includes `email` and `email_verified: false` in signed ID tokens without weakening
  signature, issuer, audience, expiry, `state`, or `nonce` checks.
- **Synthetic `.invalid` emails are treated as confirmed:** GoToSocial v0.22.3
  accepts `<sub>@personas.invalid` and unconditionally sets `confirmed_at` on
  OIDC-provisioned rows despite `email_verified: false`. No SMTP server is needed,
  and email notifications or password resets cannot be used.

## Privacy observations

- **Unchanged GoToSocial callback logs (known limitation):** GoToSocial's `info`
  request logs record OIDC callback `code`, `state`, and timestamps, which can
  correlate IdP and GoToSocial events. By project policy, GoToSocial's logging is
  not patched or filtered; instead, [sensitive-logging.md](sensitive-logging.md)
  restricts raw logs to `0600` operator files and requires deleting integration
  directories within 24 hours.
- **Database & session correlation:** While BBS secrets never reach GoToSocial,
  GoToSocial still stores account creation timestamps, post history, actor keys, and
  OAuth client metadata. Shared browser sessions, IPs, proxies, and timing can also
  correlate personas.

## Browser gates (GChat UI & Elk v0.15.0)

### GChat browser gate (`npm run test:gotosocial-browser`)

Tests 1280px and 375px Chromium viewports across real issuer, IdP, wallet, and
GoToSocial processes—covering encrypted backup import, persona switching, explicit
approval, OAuth consent, denial, IdP restart invalidation, UI timeout, and blocked
popup recovery.

*Real-browser bugs caught by this gate:* Simulated HTTP clients missed two Chromium
protections: `Referrer-Policy: no-referrer` stripped the `Origin` header on form
POSTs, and `CSP: form-action 'self'` blocked the post-login OIDC redirect back to
GoToSocial. Interaction pages now use `Referrer-Policy: strict-origin` and explicitly
allow `'self'`, `WALLET_ORIGIN`, and GoToSocial's origin in `form-action`.

### Elk v0.15.0 gate (`npm run test:gotosocial-elk`)

Builds upstream Elk (`fe58a2b52281e80cc275e9016518b54dbf76c515`, pnpm 9.11.0) with
PWA, telemetry, remote prerendering, and console logging disabled, behind local TLS
proxies (required by Elk's OAuth client) with non-loopback network requests blocked.

- Verifies full sign-in for two personas, `verify_credentials`, home timeline
  loading, Mastodon API status creation/retrieval, post-expiry `401`/`403` token
  rejection for the expired persona, and continued access for the unexpired persona.
- **Elk query-string caveat:** Elk v0.15.0 places its OAuth access token in the URL
  query string on its own `/signin/callback` route. Test diagnostics suppress URLs,
  and any production reverse proxy in front of Elk must never log URLs or queries.

## WebSocket streams and post-suspension cleanup

During `test:gotosocial`:

- An authenticated user WebSocket opened *before* `expiresAt` stays open across the
  IdP deadline and during the pre-worker window (and posts made in that gap succeed).
- After worker suspension is confirmed, new REST requests with the old token fail,
  and bounded polling confirms that both earlier posts and gap posts return
  `404`/`410` to the other account.
- **Caveat:** On GoToSocial v0.22.3, the *already-open* WebSocket remained connected
  after suspension and received update/delete events. Stream disconnection,
  in-flight request cancellation, physical SQLite/media erasure, and remote
  ActivityPub server deletion are **not** guaranteed.

## Still unvalidated

- Remote ActivityPub federation with an independent server.
- Firefox, Safari, and physical mobile browser testing (current browser gates run on
  Playwright Chromium).
- Rejection of *newly* opened WebSocket streams after suspension, notification
  delivery, third-party identity verifiers, key rotation, account recovery, and
  traffic-analysis resistance.
