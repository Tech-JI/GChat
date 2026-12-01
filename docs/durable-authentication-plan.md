# Durable authentication state: implementation plan

## Goal

Restarting the issuer, persona IdP, or expiration worker must not invalidate an
unexpired credential or make an unexpired account inaccessible. Every user persona
remains temporary with a mandatory, immutable expiration date. Persistent storage
does not introduce persistent accounts or manual revocation.

Keep credential issuance and identity verification separate from persona
registration and ActivityPub. Do not add a verified-person-to-personas index.
GoToSocial continues to use standard OIDC and its supported administration API.

## Current gap

The expiration queue is durable, but issuer keys, persona records, OIDC signing
keys, cookie keys, and provider state reset on restart. The persona-registration
callback writes an expiration job before storing the persona in memory; these
operations are not one atomic durable transaction. The demo also regenerates its
OIDC client secret and issuer administration token on each launch.

## Scope

- Durable issuer signing keys and stable issuer public-key configuration.
- Durable persona IDs, authentication public keys, and absolute expiration dates.
- Stable OIDC signing keys, cookie keys, and client configuration.
- A persistent adapter for the OIDC provider's supported state models.
- Atomic persona and expiration-job creation.
- Restart-safe deployment configuration and integration tests.

Out of scope: persistent user accounts, manual account revocation, credential
revocation, key rotation workflows, persona recovery, anonymous quotas, remote
federation validation, and production-readiness claims. Design stored key metadata
so future rotation does not require changing persona identities.

## Storage boundaries

### Issuer

Use an issuer-only persistent location for the signing key material and versioned
metadata: key ID, algorithm/ciphersuite, schema version, and public key. The IdP
must receive only the trusted public key, never access to the issuer's private
key store. Never regenerate a key silently when a configured key file is corrupt
or unreadable.

Decide explicitly how outstanding manual issuance authorizations behave during
restart. The initial implementation may invalidate them and require a fresh
operator approval; document and test this behavior. Persisting credentials or
verification evidence is not necessary for this work.

### Persona IdP and expiration worker

Use an authentication-layer database, separate from GoToSocial's database, to
store personas and expiration jobs. Store only the persona ID, authentication
public key, expiration date, and operational metadata required for these flows.
Do not store BBS credentials, presentations, hidden credential values, or verified
person identifiers.

Insert a persona and its expiration job in one transaction. Preserve uniqueness
of persona IDs and authentication public keys. Enforce the same expiration checks
on loaded records as on newly registered personas. Never reset the expiration
relative to restart time.

The worker continues to use only its queue tables and GoToSocial's HTTP API.
Future process isolation may require a narrower queue service or database role;
sharing one local SQLite database is a prototype deployment choice, not a claim
of per-process table isolation.

### OIDC provider

Implement the installed provider version's documented adapter contract. Inspect
its model requirements before designing the tables. Cover model-specific lookup,
upsert, expiry, consume, destroy, and grant-revocation operations. Do not invent
OAuth or JWT handling outside the provider.

Persist signing keys with stable key IDs, cookie-signing keys, and registered
client credentials. Persist provider sessions, grants, tokens, and other required
models with their original expiration times. Consume authorization codes and
other one-use artifacts atomically so a restart or concurrent request cannot
permit replay.

A surviving OIDC session must not bypass persona expiration. Recheck account
eligibility at the appropriate provider hooks and test token issuance and reuse
across the expiration boundary. Existing GoToSocial application tokens remain
subject to the external worker's eventual enforcement.

## Implementation sequence

1. Inventory startup-generated secrets and in-memory state in the issuer, IdP,
   persona service, provider adapter, and demo launcher. Document ownership,
   retention, and restart behavior for each item.
2. Define versioned schemas and startup initialization. Use explicit migrations,
   stable paths, restrictive directory/file permissions, and transactional writes.
   Fail closed on incompatible schema versions or invalid key material.
3. Add load-or-initialize issuer and IdP key stores. Make initialization safe
   against concurrent startup. Keep secret contents out of logs and reports.
4. Replace the in-memory persona map with a repository backed by SQLite. Create
   persona and expiration-job records atomically. Preserve existing expiration
   worker jobs during migration; never clear the queue as a startup shortcut.
5. Implement and test the OIDC provider adapter, including persisted one-use
   consumption and expiry. Load stable signing keys, cookie keys, and client
   configuration before accepting requests.
6. Update the demo launcher and operational documentation to reuse secrets and
   data by default. Make destructive reset an explicit, separately documented
   operation, never an implicit consequence of restart.
7. Extend unit, HTTP, and real GoToSocial integration tests with process restarts,
   crash boundaries, replay attempts, and exact expiration checks.

## Challenge and registration semantics

Short-lived BBS admission and persona-login challenges may deliberately remain
ephemeral: challenges issued before an IdP restart then fail closed and the wallet
must request a new one. Document this explicitly rather than promising seamless
continuation of every in-flight login. A proof accepted before restart must not
become replayable afterward.

Atomic storage prevents partial persona/job commits but does not itself solve a
lost HTTP response after successful registration. Specify a persona-key-authenticated
registration receipt/reconciliation mechanism as a separate part of this step if
retry-safe registration is included. It must recover only that persona's receipt,
not list every persona belonging to a credential. Do not claim full registration
idempotency without implementing and testing it.

## Migration and retention

Existing in-memory persona keys and records cannot be recovered after their process
has stopped. Do not fabricate records from expiration jobs, which lack the persona
public keys. Preserve existing jobs so already-enrolled GoToSocial accounts still
expire. Document whether deployment requires a clean test environment or an
explicit export while the old IdP remains running.

Retain minimal expired-persona records or tombstones long enough to prevent
identity reuse and support pending worker reconciliation. Define cleanup ordering
so neither unfinished expiration jobs nor needed token-consumption records are
removed prematurely. Backups contain sensitive keys and bearer-token state;
protect them separately from source control and logs. An old backup can resurrect
consumed artifacts, so restoring one needs an explicit session/token invalidation
policy rather than a claim of replay-safe transparent recovery.

## Verification

### Unit and HTTP tests

- Keys and public-key identifiers remain stable after normal restart.
- Corrupt key files and incompatible schemas fail startup without replacement.
- Persona ID, public key, and expiration date survive repository reload.
- Duplicate persona keys remain rejected after restart.
- Persona and expiration-job inserts either both commit or both roll back.
- Authorization codes cannot be redeemed twice, including across restart.
- Provider expiry timestamps do not extend when records are reloaded.
- Expired personas cannot authenticate or obtain fresh authorization through a
  surviving OIDC session.
- Expiration jobs remain actionable after the IdP and worker restart.
- Credentials, proofs, and verified-person identifiers do not enter persona or
  worker storage.

### Real GoToSocial acceptance test

1. Issue one credential and create two temporary personas with distinct keys.
2. Provision their GoToSocial accounts and post using normal OAuth tokens.
3. Restart the issuer, IdP, and worker without changing their data directories or
   configuration. Keep GoToSocial's accounts and database intact.
4. Use the original credential to prove eligibility again before its epoch ends.
5. Authenticate both original personas and verify that each returns to its
   original GoToSocial account before its expiration date.
6. Verify the defined behavior of existing OIDC sessions and unconsumed codes;
   ensure consumed codes remain unusable.
7. Let one persona expire. Confirm IdP denial, run the external worker, and confirm
   that an earlier GoToSocial token cannot authenticate or post after suspension.
8. Confirm the other, still-unexpired persona remains usable.

The worker still requires explicit acknowledgment that GoToSocial suspension
invokes deletion processing. No test should target an existing real deployment.

## Completion criteria

All existing tests and new restart tests pass. The real GoToSocial acceptance flow
passes with stable account identities, stable issuer trust, and unchanged absolute
expiration dates. Documentation distinguishes durable state from persistent
accounts, deliberate challenge invalidation from data loss, and eventual worker
enforcement from an exact-time guarantee. Remaining recovery, rotation, retention,
and security-review limitations are stated explicitly.
