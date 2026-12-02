# OIDC Expiry-Boundary Enforcement (Design & Inventory)

> **Status:** Implemented (`P0-1` / `P0-2`, pinned to `oidc-provider` **9.15.1**).
> This document details how the IdP guarantees exact-millisecond denial for expired
> personas across persisted OIDC sessions, codes, and tokens, and records the
> `oidc-provider` hook inventory that must be rechecked before any package upgrade.

## Security goal

A persisted OIDC browser session, grant, authorization code, or access token must
**never** allow an expired persona (`now >= persona.expiresAt`) to obtain new
authorization or read claims from the IdP—even across IdP restarts.

*(Already-issued GoToSocial OAuth tokens are separate and are invalidated
asynchronously by the [expiration worker](expiration-worker.md).)*

## Installed `oidc-provider` 9.15.1 hook inventory

Recheck every path below before upgrading `oidc-provider` or enabling any new OAuth
grant/feature:

- **Enabled client surface:** One registered client (`gotosocial`) using
  `response_types: ['code']`, `grant_types: ['authorization_code']`, and `UserInfo`.
  Refresh tokens, token introspection, revocation endpoints, device flow, CIBA, and
  client credentials are disabled (though discovery advertises provider-default
  `implicit`, the `gotosocial` client cannot use it).
- **Where `findAccount` runs in 9.15.1:**
  - *Session reuse during authorization:* `actions/authorization/session.js`
  - *Authorization-code exchange:* `helpers/grant_common.js` (after consuming the code)
  - *UserInfo requests:* `shared/access_token.js` (followed by `account.claims()`)
  - *Custom interaction routes:* Explicitly call `eligible(id)` before login/consent
- **Why adapter-level checks are also required:** In `oidc-provider` 9.15.1, paths
  like token introspection read stored tokens/grants directly from the adapter
  *without* calling `findAccount`. To close all direct model-lookup paths:
  1. Adapter `find`, `findByUid`, and `findByUserCode` check account eligibility
     before returning any account-bound row.
  2. Adapter `upsert` refuses writes for ineligible accounts.
  3. Whenever `eligible(id)` fails (`Personas.active(id)` throws),
     `expirationQueue.revokePersona(id)` transactionally deletes all OIDC rows for
     that persona without touching other personas or altering stored `expiresAt`
     deadlines.

## Deterministic HTTP acceptance matrix (`test/oidc-expiry.test.ts`)

Run via `npm test` or directly with `npx tsx --test test/oidc-expiry.test.ts`:

- **Controlled clock:** `test/fixtures/clocked-idp.ts` overrides `Date.now` via a
  private temp file before importing the real IdP server, controlling application,
  SQLite adapter, and `oidc-provider` clocks with zero production backdoors.
- **12 boundary scenarios:** Tests with and without an IdP child-process restart, at
  both `expiresAt` and `expiresAt + 1ms`, with **authorization**, **code exchange**,
  or **UserInfo** as the first post-expiry request—after proving success at
  `expiresAt - 1ms`. Provider TTLs are configured longer than the persona lifetime
  so normal token TTLs cannot mask an expiry bug.
- **Concurrency, replay & isolation:**
  - Verifies SQLite rows and key files stay byte-identical across restart.
  - Races two HTTP code redemptions (only one succeeds) and rejects post-expiry /
    post-restart code replay.
  - Confirms a second unexpired persona's session and access token still return only
    its own claims.
  - Asserts refresh grants remain disabled in OIDC discovery (enabling refresh in
    the future will intentionally fail this test until refresh boundary tests are
    added).
- **Expected error codes:** Code exchange and `UserInfo` return standard HTTP
  `400`/`401` OAuth errors. First-hit expired session reuse may render
  `oidc-provider`'s generic HTTP `500` `server_error` page (issuing zero tokens or
  claims) before subsequent requests return a login error.

## Operational summary

1. **IdP requests** fail closed immediately at `now >= persona.expiresAt`.
2. **GoToSocial OAuth tokens** remain valid until suspended by the external worker.
3. **In-flight HTTP requests / open WebSockets** may outlive the exact millisecond
   boundary.
4. **SQLite rows** for unqueried expired artifacts may remain on disk until lazy
   cleanup or offline restore without being usable.
5. **Server backup restores** must wipe `oidc` rows via `npm run server:restore`
   before traffic resumes (see [backup-restore-retention.md](backup-restore-retention.md)).
