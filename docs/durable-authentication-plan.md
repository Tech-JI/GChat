# Durable Authentication State (Design Record)

> **Status:** Implemented (`P0` baseline). This document records the architectural
> plan and requirements that moved the issuer, IdP, persona store, and OIDC adapter
> from ephemeral in-memory state to restart-safe durable storage. For current
> operational behavior, see [prototype-baseline.md](prototype-baseline.md) and
> [backup-restore-retention.md](backup-restore-retention.md).

## Objective

Restarting the issuer, persona IdP, or expiration worker must **not** invalidate
unexpired BBS credentials or lock users out of unexpired temporary personas. At the
same time:

- Every persona remains **temporary** with an immutable UTC `expiresAt` timestamp
  (durable storage does not introduce persistent accounts or manual revocation).
- Credential issuance stays strictly separated from persona registration and
  GoToSocial—no verified-person-to-personas index is ever stored.
- GoToSocial continues to integrate solely via standard OIDC and its admin HTTP API.

## Prior prototype gap (resolved)

Originally, only the expiration queue survived restarts: issuer BBS keys, persona
records, IdP RSA signing keys, cookie keys, OIDC provider state, and `.local/demo.json`
secrets regenerated on restart, and persona registration wrote the expiration job
before storing the persona in memory rather than in one atomic SQLite transaction.

## Storage boundaries

### 1. Issuer (`src/issuer-server.ts`, `src/durable.ts`)

- Stores the BBS signing seed and versioned metadata (key ID, ciphersuite, schema
  version, public key) in an issuer-private `0600` file (`.local/issuer-key.json` in
  the demo).
- Fails closed on corrupt or incompatible key files—never silently regenerates keys.
- Exposes only the public key to the IdP and wallet.
- Keeps pending manual issuance approvals and browser credential requests in memory
  so restarts cleanly invalidate unconsumed requests.

### 2. Persona IdP & expiration queue (`src/personas.ts`, `src/expiration.ts`)

- Uses an authentication-layer SQLite database (`AUTH_DB`, separate from GoToSocial's
  DB) to store `{id, publicKey, expiresAt}` and operational expiration jobs.
- Never stores BBS credentials, zero-knowledge proofs, hidden secrets, or
  person-level identifiers.
- Inserts each persona and its matching expiration job inside **one atomic SQLite
  transaction**, enforcing unique persona IDs and unique Ed25519 public keys.
- Preserves original `expiresAt` timestamps across reloads (never recalculating TTLs
  relative to restart time) and retains expired persona rows as uniqueness
  tombstones.

### 3. OIDC provider (`src/idp-server.ts`, `src/expiration.ts`)

- Persists IdP RS256 signing keys (with stable `kid`), cookie secrets, and client
  configuration (`.local/idp-keys.json` + secret files).
- Implements the `oidc-provider` SQLite adapter for sessions, grants, authorization
  codes, tokens, and interactions—preserving original expirations and atomic
  one-use code consumption across restarts.
- Re-verifies `Personas.active(id)` on account lookup and adapter reads/writes so a
  surviving session cookie can never mint tokens after `expiresAt` (see
  [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md)).

### 4. Deliberately ephemeral challenges & registration edge cases

- Short-lived registration challenges, login challenges, and browser wallet handoff
  capabilities stay in memory: after an IdP restart, in-flight challenges fail
  closed and clients simply request a new challenge. Consumed proofs cannot be
  replayed after restart.
- Atomic SQLite commits prevent half-written persona/job state, though a dropped
  HTTP response *after* commit can still leave a server persona without a client
  receipt (tracked separately from this milestone).

## Verification summary

Covered by `npm test` and `npm run test:gotosocial`:

- Stable issuer/IdP keys and fail-closed startup on corrupt/incompatible state files.
- Atomic persona + job commits, duplicate public-key rejection, and single-use OIDC
  code consumption across restarts.
- End-to-end GoToSocial restart test: two personas from one credential provision
  accounts, post via OAuth, survive issuer/IdP restarts, re-authenticate to their
  same GoToSocial accounts, and honor both immediate IdP expiry and eventual worker
  suspension.
