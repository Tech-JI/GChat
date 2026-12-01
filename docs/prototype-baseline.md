# Prototype baseline

## Verification gates

From the repository root, install the lockfile dependencies using the command in
[README](../README.md#run), then run all three gates:

```sh
npm run check
npm test
npm run test:gotosocial
```

The baseline was verified on Linux x64 with Node.js v24.21.0. Node.js 22.13+
is required; the GoToSocial fixture supports Linux x64 only and needs `tar`.
Its first run needs network access to the release archive; subsequent runs use
the cached archive and verify its checksum again. The integration suite is
explicitly separate from `npm test`, not silently skipped on unsupported hosts.

- `check`: TypeScript checks application, unit/HTTP tests, and integration code.
- `test`: real BBS proofs, durable keys/personas, restart-invalidated challenges,
  one-use approvals, provider adapters, worker retries, and HTTP/OIDC boundaries.
  The exact-expiry matrix uses a controlled clock and real IdP child processes.
- `test:gotosocial`: isolated issuer, IdP, and unmodified GoToSocial; two personas
  from one credential, provisioning, repeat login, service restarts, normal OAuth
  posting, and eventual worker suspension with old-token rejection.

The integration fixture is pinned in
[`integration/gotosocial-release.ts`](../integration/gotosocial-release.ts):
GoToSocial **v0.22.3**, archive `gotosocial_0.22.3_linux_amd64.tar.gz`, SHA-256
`10ae814b5389aaaf6d1e2520fd2c61767a26b1a2c000a5c02f693d2f79ca448a`.
See the [integration report](gotosocial-integration.md) for reproduction and limits.
A dependency or fixture upgrade requires rerunning all gates and updating the
version-specific findings, including the [provider inventory](oidc-expiry-boundary-plan.md#installed-provider-inventory).

Each integration run creates `.local/gts-integration-*` without resetting an
existing demo, and stops its service processes on success or failure. Preserve
`report.json`, `expiration-report.json`, and logs when diagnosing a failure;
passing provisioning alone is not a passing expiration test. Configuration and
logs contain secrets and OAuth callback codes/state. Keep artifacts private and
remove completed run directories within 24 hours under the
[sensitive logging policy](sensitive-logging.md). GoToSocial logs remain unchanged;
other service diagnostics use fixed event categories. The fixture uses a short real-time persona
lifetime; a setup-before-expiration assertion failure on a slow host is not
proof of an expiry-enforcement defect. Exact boundary evidence comes from the
deterministic OIDC suite, not wall-clock integration timing.

## Two Expiration Boundaries

The IdP denies an account when `now >= persona.expiresAt`, using its clock and
the original stored absolute deadline. Login, claims, account-bound provider
lookups/writes, code exchange, and UserInfo cannot extend that deadline through
stored sessions or a normal restart. Refresh is disabled. Tests cover the last
millisecond before expiry, the exact boundary, and one millisecond after it;
see [acceptance coverage](oidc-expiry-boundary-plan.md#implemented-acceptance-coverage).
This is request-time authorization, not a guarantee to cancel already executing
requests or revoke previously delivered signed data at an exact wall-clock time.

GoToSocial owns separate application tokens. IdP denial does **not** revoke them.
The external worker eventually finds and suspends the account using the admin
API. Without a working worker, those tokens can remain usable after persona
expiry. Polling, downtime, retries, backlogs, and GoToSocial processing delay
suspension. The integration test explicitly checks a token still works after
the deadline before enforcement, then fails after confirmed suspension, while
the other persona remains usable. On v0.22.3 suspension invokes deletion
processing and requires `suspend-and-delete` acknowledgment. Existing streams,
complete local deletion, and remote erasure are not established by these tests.
See [worker operations](expiration-worker.md).

## Restart And Restore

Normal restart with the same database and key files preserves personas and their
deadlines, issuer identity, IdP signing/cookie keys, provider state, and expiration
jobs. Admission challenges and persona-key login challenges live only in IdP
memory; pending manual issuance approvals live only in issuer memory. Restarting
the corresponding service invalidates them even before their time limit.
Request a fresh admission challenge and proof, a fresh login challenge and
signature, or a new operator approval. Persisted OIDC interaction state does not
make an old persona-key challenge usable. Lost responses after a committed
registration are a separate unresolved reconciliation problem; do not assume
replaying the old proof recovers a receipt.

A backup restore is **not** an ordinary restart. An older snapshot can resurrect
an unconsumed authorization code, removed grant/token/session, or outdated worker
job state. Backups may contain private signing/cookie keys and bearer-token
state; protect them as secrets. Preserving absolute persona deadlines does not
prevent replay for personas that are still unexpired.

Use the [backup, restore, and retention runbook](backup-restore-retention.md).
The offline `server:restore` command clears every provider artifact and reopens
expiration jobs transactionally, preserving persona identity/deadline records
and bound GoToSocial account IDs. Storage tests cover snapshot rollback and
interrupted preparation. Keep restored services isolated until post-snapshot
lifecycle records, GoToSocial tokens/accounts and relying-party state are
reconciled. Key rotation alone cannot invalidate every database-backed bearer
artifact; clearing IdP rows cannot revoke GoToSocial tokens. Installed backup
and full deployment recovery drills remain operator prerequisites.

## Lazy Provider Cleanup

Authorization denial does not depend on a scheduled database sweep. The adapter
filters artifacts whose own TTL has expired. An eligible-time artifact lookup
that finds an ineligible account removes that account's provider rows; the IdP's
eligibility checks also revoke account-bound rows. Provider destroy and grant
revocation operations delete their corresponding records.

There is no periodic TTL deletion job: filtered-out expired rows can remain in
SQLite, and untouched account artifacts may remain until an eligibility check or
explicit provider deletion. Row presence is not evidence of usable credentials,
and denial is not evidence of physical erasure. Persona records and completed
expiration jobs also remain stored. Do not promise disk reclamation, backup
purging, or privacy erasure from lazy cleanup. Retention and cleanup ordering,
including preserving identity uniqueness and worker reconciliation records,
are defined in the retention policy; automated compaction remains P2-6 work.
