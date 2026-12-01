# OIDC expiry-boundary enforcement plan

## Goal

A persisted OIDC session, grant, or token must not let an expired persona obtain fresh authorization or continue using IdP-issued credentials. Eligibility is checked against the persona's original absolute `expiresAt`, never a duration recalculated after restart.

This work does not change GoToSocial's application-token enforcement. Those tokens remain subject to the external expiration worker's eventual suspension behavior. Do not claim exact-time rejection of requests already accepted by GoToSocial.

## Current behavior to verify

- `Personas.active()` rejects missing and expired personas.
- The IdP `findAccount` hook checks persona eligibility when the provider resolves an account.
- OIDC sessions, grants, authorization codes, and tokens persist independently in the provider adapter.
- A session cookie may survive restart, and provider hooks may resolve stored model data without calling `findAccount` on every request.
- Provider token models include access, ID, refresh, and other enabled token types. Inventory the installed `oidc-provider` version and enabled grants before choosing enforcement hooks.

Confirm these behaviors against the installed provider package and its documented configuration/hooks. Do not add custom OAuth or JWT parsing/issuance.

## Implementation

1. Inventory provider lifecycle hooks and model methods used by this deployment. Identify the earliest supported hook for authorization requests, interaction/session reuse, code exchange, refresh, userinfo, and token introspection/revocation as applicable.
2. Centralize the eligibility assertion around `Personas.active(accountId)`. It must reject missing personas and `expiresAt <= now`, and must never change stored expiration dates.
3. Apply the assertion before any provider operation that could issue or return fresh IdP credentials for an account, including existing-session authorization, authorization-code exchange, and refresh if enabled. Ensure account/subject claims are not served after expiry.
4. Revoke or make unusable the persona's provider sessions, grants, authorization codes, and tokens when expiry is detected, using supported `oidc-provider` model APIs and adapter behavior. Do not implement OAuth token parsing yourself. Preserve expiry timestamps and one-use consumption semantics.
5. Make the enforcement restart-safe. A restarted IdP must apply the same eligibility check to persisted state, without requiring a user to log out or an operator to clear rows manually.
6. Keep the worker's GoToSocial suspension path separate. It continues to handle already-issued GoToSocial application tokens eventually through GoToSocial's supported administration API.

## Tests

### Unit and adapter tests

- Eligibility is allowed immediately before `expiresAt` and denied exactly at `expiresAt`.
- Persisted session, grant, code, access-token, and refresh-token records keep their original provider expiry across reload.
- Expired persona records cannot be used through any enabled authorization or token grant.
- Revocation/destruction removes or invalidates all related grant artifacts without affecting another persona or client.
- Concurrent authorization-code redemption remains one-use; expiry checks do not weaken atomic consumption.
- A provider restart does not restore authorization for an expired persona.

### HTTP tests

1. Register a persona with a controlled absolute expiration.
2. Complete OIDC login and retain its browser session cookie, authorization code where applicable, and issued IdP tokens.
3. Restart the IdP using the same database and key files.
4. Before expiry, verify the surviving session behavior is explicitly defined and still belongs to the original persona/account.
5. At exactly the expiry timestamp, attempt authorization through the surviving session and verify it is denied without issuing a code/token.
6. Attempt code exchange or refresh using any unconsumed artifact across the boundary and verify denial and non-replayability.
7. Verify that another unexpired persona's session and authorization remain usable.
8. Verify that no response exposes claims or identifiers for another persona.

Use a controllable clock where the provider supports it. If the provider does not expose a deterministic clock, isolate the hook logic with unit tests and keep HTTP boundary tests short and explicit. Avoid timing assertions with broad, flaky sleeps.

## Implemented acceptance coverage

`test/oidc-expiry.test.ts` runs 12 HTTP scenarios: with and without a pre-expiry
process restart, at `expiresAt` and `expiresAt + 1ms`, and with authorization,
code exchange, or UserInfo as the first expired request. Each independently
proves success at `expiresAt - 1ms`. Provider artifacts outlive the persona
boundary, so their normal TTL cannot account for denial.

The test-only entrypoint `test/fixtures/clocked-idp.ts` sets `Date.now` before
loading the real server. A private temporary clock file controls application,
adapter, and provider time; no production clock setting or HTTP endpoint is
added. The browser cookie jars stay alive across child-process restarts.
Database rows (including payloads and absolute expiries) and signing/cookie key
file contents are compared across restart without clearing or rewriting them.

The suite retains unconsumed codes and access tokens, checks silent session reuse,
rejects code replay after expiry and restart, races two HTTP code redemptions
(exactly one succeeds), and verifies another persona's original access token and
session still return only its own claims. Replay testing runs after isolation
checks because the provider intentionally revokes the replayed code's grant.

Currently the client permits only authorization-code grants. Discovery also
advertises provider-level implicit support; refresh is absent and refresh
requests are rejected. The discovery inventory assertion fails if refresh is
enabled, requiring positive refresh issuance, restart, boundary, and replay
coverage before accepting that change.

Expired session reuse can return the provider's HTTP 500 `server_error` HTML
page on its first lookup; subsequent requests may return an OAuth login error.
The tests explicitly accept that fail-closed response, checking that it issues
no credentials or other persona claims. Improving the error behavior is a
separate UX concern. Code exchange and UserInfo failures must be HTTP 400/401
OAuth errors, not 500s.
These tests concern IdP authorization only; GoToSocial enforcement remains
asynchronous as described below.

Run with `npx tsx --test test/oidc-expiry.test.ts` or as part of `npm test`.

## Installed provider inventory

The dependency and lockfile pin `oidc-provider` **9.15.1**. Recheck the route
and model inventory below before upgrading it. This deployment registers one
client with `response_types: ['code']` and `grant_types: ['authorization_code']`.
Discovery advertises provider-level `implicit` and `authorization_code`, but
the registered client cannot use implicit. Refresh tokens, introspection,
revocation, device flow, CIBA, and client credentials are not enabled for this
client. UserInfo is enabled; discovery and the HTTP suite assert that
introspection and revocation remain disabled.

In 9.15.1, authorization session reuse calls `findAccount` in
`actions/authorization/session.js`; code exchange calls it through
`helpers/grant_common.js` after consuming the code; UserInfo calls it through
`shared/access_token.js`, and claims call the returned account's `claims()`.
The interaction routes additionally check eligibility before consent and
login. The provider's introspection implementation does **not** call
`findAccount`: it reads the token and grant directly. For this reason the
account-bound adapter lookup (`find`, `findByUid`, `findByUserCode`) checks
eligibility before returning stored artifacts, and its `upsert` rejects writes
for ineligible accounts. An expired lookup revokes the persona's account-bound
provider records without changing their absolute expiry or touching another
persona. This also closes direct model lookup and future introspection paths;
any newly enabled feature or token format still needs positive HTTP coverage.

## Operational documentation

Document the precise boundary and limits:

- IdP authorization and token issuance are denied at or after persona expiry.
- Existing GoToSocial application tokens are not revoked synchronously by the IdP; the external worker enforces suspension eventually.
- Existing streams or requests already in progress may outlive the boundary.
- OIDC records can remain stored until normal provider expiry or a defined cleanup policy; their presence does not mean they remain usable.
- Backup restoration may resurrect consumed provider artifacts and requires the documented session/token invalidation policy.

## Completion criteria

- Enforcement covers every enabled OIDC path that can issue or return credentials for an account.
- Tests prove exact-boundary denial before and after IdP restart, including surviving sessions and one-use artifacts.
- An unexpired persona remains usable and other personas are unaffected.
- No custom OAuth/JWT handling or verified-person-to-personas index is introduced.
- `npm run check`, `npm test`, and the isolated GoToSocial integration test pass.
- Documentation clearly separates IdP denial from eventual GoToSocial worker enforcement.
