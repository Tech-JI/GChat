# Prototype Baseline

This document summarizes how to verify the prototype, how its two expiration
deadlines work, and what happens across service restarts, backup restores, and
provider cleanup.

## Verification gates

Install dependencies from the repository root (see [README](../README.md#quick-start)),
then run the three core gates:

```sh
npm run check
npm test
npm run test:gotosocial
```

- **Environment:** Verified on Linux x64 with Node.js v24.21.0 (Node.js 22.13+
  required). `test:gotosocial` supports Linux x64 only, requires `tar`, and
  downloads the release archive on its first run before caching and re-verifying
  its SHA-256 checksum on later runs.
- **`npm run check`:** TypeScript type-checking across `src/`, `test/`, and
  `integration/`.
- **`npm test`:** Unit, adapter, process-crash, and HTTP/OIDC tests—including real
  BBS proofs, durable keys/personas, restart-invalidated challenges, one-use
  approvals, worker retries, and deterministic clock-controlled expiry matrices.
- **`npm run test:gotosocial`:** Spins up isolated issuer, IdP, and unmodified
  GoToSocial processes; registers two personas from one credential; tests OAuth
  posting, repeat login, service restarts, and eventual worker suspension.

### Pinned integration fixture & artifacts

- **Pinned GoToSocial release** ([`integration/gotosocial-release.ts`](../integration/gotosocial-release.ts)):
  v0.22.3 (`gotosocial_0.22.3_linux_amd64.tar.gz`, SHA-256
  `10ae814b5389aaaf6d1e2520fd2c61767a26b1a2c000a5c02f693d2f79ca448a`). Upgrading
  dependencies or fixtures requires rerunning all gates and re-verifying the
  [installed provider inventory](oidc-expiry-boundary-plan.md#installed-oidc-provider-9151-hook-inventory)
  and [GoToSocial integration report](gotosocial-integration.md).
- **Test artifacts:** Each run writes `.local/gts-integration-*` without touching an
  existing `.local/demo.json` environment, and stops its processes on exit. Check
  both `report.json` (provisioning) and `expiration-report.json` (expiry
  enforcement) when diagnosing failures. Note that slow hosts can occasionally miss
  a real-time pre-expiration setup window; exact millisecond boundary proof comes
  from the deterministic `npm test` OIDC suite.
- **Artifact retention:** Integration configs and unchanged GoToSocial logs contain
  client secrets and OAuth callback codes/state. Keep them private and delete
  completed run directories within 24 hours per the
  [sensitive logging policy](sensitive-logging.md).

## Two expiration boundaries

Persona expiration operates across two separate trust boundaries:

| Boundary | Enforcement timing | What stops working |
| --- | --- | --- |
| **1. GChat IdP** | **Exact (`now >= persona.expiresAt`)** | New logins, `claims()`, session reuse, authorization-code exchange, and `UserInfo`. Stored sessions or restarts never extend the original UTC deadline. |
| **2. GoToSocial** | **Eventual (via external worker)** | Existing GoToSocial OAuth tokens. IdP denial does **not** revoke tokens GoToSocial already issued; the [expiration worker](expiration-worker.md) must poll the queue and suspend the account via GoToSocial's admin API. |

Key nuances:

- **IdP boundary:** Checked at request time (tested at `expiresAt - 1ms`,
  `expiresAt`, and `expiresAt + 1ms`; refresh tokens are disabled). It does not
  abort in-flight HTTP responses or retract previously delivered signed tokens.
- **GoToSocial boundary:** Without a running worker, existing GoToSocial tokens keep
  working after `expiresAt`. Polling intervals, downtime, retries, and GoToSocial's
  async jobs add delay. On GoToSocial v0.22.3, suspension triggers account deletion
  processing, so the worker requires explicit `GTS_EXPIRATION_ACTION=suspend-and-delete`
  acknowledgment. Active WebSocket streams, full local disk erasure, and remote
  federated deletion are not guaranteed.

## Normal restart vs. backup restore

### Normal service restart

Restarting with the same SQLite database and key files preserves:

- Durable **state:** Issuer BBS identity, IdP signing/cookie keys, registered
  personas and their original `expiresAt` deadlines, OIDC sessions/codes/tokens,
  and pending expiration jobs.
- Deliberately **ephemeral state:** Admission challenges, persona login challenges,
  browser wallet handoff tokens (in IdP memory), and pending issuance approvals (in
  issuer memory) are wiped on restart. Clients simply request a fresh challenge or
  approval. Note that if an HTTP response was lost *after* registration committed on
  the server, replaying the old proof will fail and automatic receipt reconciliation
  is not yet implemented.

### Backup restore (not an ordinary restart)

Restoring an older database snapshot is **unsafe** without offline preparation
because an old snapshot can resurrect unconsumed authorization codes, revoked
sessions/grants/tokens, or stale worker job states—allowing replay for personas
whose `expiresAt` is still in the future.

Always follow the [backup, restore, and retention runbook](backup-restore-retention.md):

1. Keep restored services completely offline.
2. Run `npm run server:restore -- --offline-staging /private/staging/auth.db` to
   transactionally wipe all `oidc` provider rows and reset expiration jobs for
   re-verification while keeping persona public keys, deadlines, and bound
   GoToSocial account IDs intact.
3. Reconcile post-snapshot state and revoke GoToSocial OAuth tokens/sessions
   separately (clearing IdP tables cannot revoke GoToSocial tokens, and rotating IdP
   keys alone does not invalidate opaque DB-backed artifacts).

## Lazy OIDC provider cleanup

Denying expired credentials does **not** depend on a background cleanup cron job:

- The SQLite OIDC adapter filters out rows whose own TTL has passed.
- Whenever an artifact lookup or IdP check encounters an expired persona, it
  immediately deletes all OIDC rows bound to that account.
- Standard `oidc-provider` `destroy` and grant-revocation calls delete their target
  rows.

Because there is no periodic sweep yet, expired OIDC rows that are never queried
again—along with persona tombstones and completed expiration jobs—remain in SQLite.
Row presence in SQLite does not mean a token is usable, and denial does not imply
physical disk erasure. Tombstone compaction is tracked under `P2-6` in the
[retention policy](backup-restore-retention.md#retention-windows-and-tombstone-rules).
