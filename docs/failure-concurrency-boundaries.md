# Failure And Concurrency Boundaries

P1-9 exercises repository-owned services as separate OS processes with private,
isolated SQLite databases and key files. Run `npm run check` and `npm test`.
No real GoToSocial installation is required for these tests.

## Coverage

| Boundary | Regression coverage | Expected outcome |
| --- | --- | --- |
| Issuer crash before issuance and after successful issuance | `test/failure-boundaries.test.ts` | SIGKILL and restart preserve the signing key. Old pending and consumed approvals are rejected; a fresh approval issues a credential that the IdP accepts. |
| IdP crash between registration challenge and submission | `test/failure-boundaries.test.ts` | The old proof is rejected; a fresh challenge and proof succeed with the same key and absolute deadline. |
| Lost successful registration response | `test/failure-boundaries.test.ts` | A relay waits for upstream 201, discards the receipt and destroys the downstream response. After SIGKILL/restart, replay and registration with the same public key fail. Exactly one persona and matching expiration job remain with the original deadline. |
| Restart during login | `test/http.test.ts`, `test/core.test.ts` | Pending wallet capabilities and signing challenges become unusable; fresh approval recovers the retained interaction without changing the persona. |
| Restart before and after code redemption and around expiry | `test/oidc-expiry.test.ts` | Persistent sessions, tokens and pending codes retain their deadlines. Expired personas cannot authorize, redeem or use UserInfo; the other persona remains usable. Consumed codes remain rejected after restart. |
| Concurrent HTTP code redemption across processes | `test/oidc-expiry.test.ts` | Two IdPs with the same issuer, keys and database, on distinct listeners, race the same code. Exactly one response succeeds; the loser and subsequent replay return no credentials. This runs in each expiry/restart matrix case. |
| Both processes read an unconsumed code before racing | `test/failure-boundaries.test.ts`, `test/fixtures/queue-process.ts` | An IPC barrier ensures both independent SQLite connections have read the code before either consumes it. Exactly one atomic consume succeeds. |
| SQLite registration contention | `test/failure-boundaries.test.ts` | A separate connection holds a write transaction beyond the five-second busy timeout. Registration fails with neither a persona nor job committed. After unlocking, the same process succeeds; a second process cannot duplicate the public key. |
| Worker API failure and restart | `test/failure-boundaries.test.ts`, `test/expiration.test.ts` | API failures persist retry attempts; unit coverage checks backoff deadlines and independent job progress. A restarted worker resumes the pending job. |
| Worker death after an external side effect | `test/failure-boundaries.test.ts` | A controlled HTTP server accepts suspension but withholds its response. The worker is killed after durable account binding. Restart confirms the bound suspended account, even with its email cleared, without resubmitting suspension. Completion survives reopening the database. |
| Worker startup under prolonged SQLite contention | `test/failure-boundaries.test.ts` | Startup exits unsuccessfully after the busy timeout without losing the pending job. Unlocking and restarting permits completion. |
| Revocation and cleanup isolation | `test/failure-boundaries.test.ts`, `test/expiration.test.ts`, `test/oidc-expiry.test.ts` | Grant cleanup leaves the same persona's other client intact. Persona revocation removes that persona's artifacts across clients. Another persona's artifacts for both clients retain identical payloads and deadlines after reopening. HTTP expiry coverage separately verifies the surviving persona's claims and authorization. |

## Operational Limits

- Registration is not an idempotent receipt-retrieval API. A lost response can
  leave a committed server persona and an incomplete wallet record. Retain the
  pending private key; these tests do not add registration reconciliation or
  promise automatic recovery.
- SQLite lock waits are bounded, not an unlimited internal retry mechanism.
  Worker startup can fail under contention and needs a supervisor or operator
  restart. If recording a retry itself fails because the database is locked,
  the current worker can also exit; the durable job remains pending. This suite
  tests startup contention, not every database-error instruction boundary.
- The worker crash test uses a controlled GoToSocial-shaped HTTP fixture, not
  the real server. It demonstrates durable binding and confirmation after a
  lost response, not exactly-once delivery of external suspension requests.
  If suspension has not yet become observable, another submission is possible.
- The two-IdP fixture tests shared-database code redemption, not a supported
  active-active deployment. Persona records and pending challenges are held in
  process memory; replicas do not synchronize newly registered personas.
- Production currently configures only the `gotosocial` OIDC client. The
  second-client isolation assertions run at the production storage adapter
  boundary, not through a second configured HTTP client.
- Tests use SIGKILL at observable protocol boundaries and explicit SQLite locks.
  They do not simulate power loss, storage-device failure, every internal crash
  instruction, or network partitions. Backup rollback is covered separately by
  `test/server-restore.test.ts` and the backup/restore policy.
- Keep single-worker ownership. Multi-worker leases, long outages, backlog
  recovery, rate limits and operational alerts remain P2-5. These results do not
  certify public deployment or replace the real GoToSocial integration gate.
