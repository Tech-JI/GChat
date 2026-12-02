# Failure and Concurrency Boundaries

This document summarizes the multi-process crash, lock-contention, race-condition,
and isolation tests added in milestone `P1-9` (`npm run check && npm test`).

All tests launch real OS child processes against isolated temporary SQLite databases
and key files; no GoToSocial binary is needed for this suite.

## Tested failure and concurrency scenarios

| Scenario | Test suite | Verified behavior |
| --- | --- | --- |
| **Issuer `SIGKILL` before & after issuance** | `test/failure-boundaries.test.ts` | Restarting preserves the BBS signing key. Pending and already-used approvals are invalidated; a fresh approval issues a valid credential. |
| **IdP `SIGKILL` mid-registration** | `test/failure-boundaries.test.ts` | Proof against the pre-crash challenge is rejected; requesting a fresh challenge succeeds with the same Ed25519 key and deadline. |
| **Lost HTTP `201` registration response** | `test/failure-boundaries.test.ts` | A proxy drops the upstream `201` receipt and closes the socket. Across `SIGKILL` + restart, replaying or re-registering the same public key fails, and exactly one persona + expiration job exists with the original deadline. |
| **IdP restart mid-login** | `test/http.test.ts`, `test/core.test.ts` | In-flight wallet handoffs and login challenges fail closed; requesting a fresh approval completes the surviving OIDC interaction cleanly. |
| **IdP restart around OIDC code redemption & expiry** | `test/oidc-expiry.test.ts` | Sessions, tokens, and unconsumed codes keep their original TTLs; consumed codes stay consumed; expired personas fail closed while other personas stay usable. |
| **Cross-process HTTP code race** | `test/oidc-expiry.test.ts` | Two IdP processes sharing one SQLite DB race to redeem the same authorization code—exactly one succeeds and all replays fail. |
| **Synchronized SQLite read-before-consume race** | `test/failure-boundaries.test.ts` | An IPC barrier forces two separate SQLite connections to read an unconsumed code before either updates it—atomic consumption still lets only one win. |
| **SQLite write-lock timeout during registration** | `test/failure-boundaries.test.ts` | Holding an external write lock past the 5s busy timeout aborts registration cleanly (neither persona nor job is written); unlocking allows registration without duplicate keys. |
| **Worker upstream API failure & restart** | `test/failure-boundaries.test.ts`, `test/expiration.test.ts` | Failed admin API calls record retry attempts and backoff timestamps without blocking other jobs; a restarted worker picks up where it left off. |
| **Worker `SIGKILL` after external `suspend` call** | `test/failure-boundaries.test.ts` | If killed after GoToSocial accepts `suspend` (before the HTTP response arrives), the restarted worker uses the pre-bound account ID to confirm suspension—even if the account's email was cleared—without re-POSTing `suspend`. |
| **Worker startup under prolonged SQLite lock** | `test/failure-boundaries.test.ts` | Worker exits nonzero after the busy timeout without corrupting or dropping pending jobs; restarting after lock release completes the job. |
| **Persona & OIDC client revocation isolation** | `test/failure-boundaries.test.ts`, `test/expiration.test.ts`, `test/oidc-expiry.test.ts` | Revoking one grant spares other clients for that persona; revoking an expired persona wipes all of its OIDC rows while leaving other personas' rows and TTLs untouched. |

## Operational limits (what these tests do *not* claim)

- **No registration receipt reconciliation:** If a client loses the HTTP response to
  `POST /admission/register`, the persona is committed on the server while the
  wallet holds an incomplete pending key. Retain that key—automatic receipt recovery
  is not implemented.
- **Bounded SQLite lock waits:** If SQLite stays locked past the 5s busy timeout,
  requests fail or the worker exits nonzero so an external supervisor (`systemd`,
  etc.) can restart it.
- **At-least-once external suspension:** If the worker dies *before* GoToSocial
  visibly marks an account suspended, the restarted worker may submit `suspend` a
  second time.
- **Single-instance deployment only:** Running two IdP processes in the race test
  verifies SQLite atomic code consumption—it does **not** make active-active IdP
  replicas supported (personas and challenges are cached in-memory per process).
  Likewise, run only a single expiration worker (`P2-5` tracks multi-worker leases).
- **Single production OIDC client:** Production registers only `gotosocial`;
  multi-client isolation is verified directly at the storage adapter layer.
- **Host & hardware scope:** `SIGKILL` and explicit SQLite locks do not simulate
  faulty SSD `fsync`, kernel panics, or network partitions. Server snapshot rollback
  is tested separately in `test/server-restore.test.ts` (see
  [backup-restore-retention.md](backup-restore-retention.md)).
