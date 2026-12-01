# Backup, Restore, And Retention

P1-7 defines the server recovery contract and implements offline authentication
DB invalidation. This is not wallet recovery, an automatic backup service, or
public deployment approval. Follow [deployment boundaries](production-deployment.md)
and the P3-7 reviews. Operators must rehearse their actual storage/encryption and
GoToSocial recovery procedures before admitting real users.

## Ownership And Backup Scope

The deployment operator owns daily backups, deletion checks and recovery drills;
a separate authorized custodian holds the recovery passphrase/private decryption
key. Record named owners and substitutes outside application telemetry. Target
RPO is 24 hours and target RTO is one working day, not a guarantee: missing
lifecycle records or incomplete reconciliation require a longer closed outage.

Use a reviewed authenticated-encryption backup tool (for example age with an
operator-managed recipient) and private staging directories (0700, files 0600,
umask 0077). Encryption, off-host transport, scheduling and retention are operator
responsibilities, not implemented by the restore command. Never invent archive
cryptography or use the wallet envelope for server archives. Test decryption with
the separately held recovery key before relying on a backup. Do not put a
passphrase in argv, shell history, the archive, its bucket, or a co-located file.
Separate backup upload/delete access from recovery-key access; restrict both to
named operators and audit access without persona identifiers. Encrypt transport
and storage; an encrypted archive is still sensitive.

| Include in private encrypted recovery sets | Handling |
| --- | --- |
| Authentication SQLite DB | Contains personas, expiration jobs, private OIDC state and bearer artifacts. Preserve all tables; restoration clears provider rows. |
| Issuer key file | Contains signing seed; retain exact identity/public-key metadata. Never regenerate it as a recovery shortcut. |
| IdP key file | Contains RSA signing private key and cookie keys. Treat as credential material even after provider rows are cleared. |
| Reviewed configuration, release/lockfile hashes, schema version and origin inventory | Bind a recovery set to its original issuer, client and GoToSocial origins. Do not guess changed origins. |
| GoToSocial DB/media/configuration | Back up using the pinned release's supported offline procedure under its own UID. Preserve account mappings and deletion state. |
| Client/operator secrets | Prefer independently recoverable secret-manager versions. If archived, isolate access and replace/revoke after restoration. Never recover revoked secrets as current credentials. |

Exclude logs (especially unchanged GoToSocial callback logs), test artifacts,
traces, core dumps, browser profiles and wallet files. Server archives never
contain users' BBS secrets or persona private keys. User-controlled encrypted
[wallet exports](wallet-storage.md) stay local to their owners, with separately
stored passphrases; server schedules neither collect nor delete them. A wallet
import cannot revive an expired identity or repair lost server records.

## Consistent Capture

1. Close public admission/login, issuer approval and GoToSocial traffic at the
   edge; stop issuer, IdP, worker and GoToSocial writers, including background
   tasks. Prevent automatic restarts. Record capture time and release privately.
2. With the authentication services stopped, use SQLite's backup API or the
   SQLite CLI `.backup` into an unused private staging path. This includes
   committed WAL state. Never copy just a live `.db`, delete WAL/SHM to force a
   clean start, or mix sidecars from another snapshot. Check `PRAGMA
   integrity_check` and `PRAGMA user_version` on the staged database. Coordinate
   GoToSocial's capture at the same closed maintenance boundary.
3. Include the matching key/configuration files in the encrypted recovery set.
   Record encrypted-set checksums, component versions and capture boundary in a
   private manifest. Flush files and directories with the backup tool's supported
   durability procedure before publishing the archive; verify decryptability and
   integrity in isolation. Do not overwrite the last verified recovery set.
4. Resume the unchanged live services. Remove plaintext staging promptly after
   verification, within 24 hours. Do not upload staging to general CI storage.

An interrupted capture is not a verified backup. Keep the previous verified set;
remove partial output only after confirming no backup process owns it. A normal
restart with unchanged DB/key files preserves provider state and must **not** run
the restore invalidation command.

## Restore Runbook

1. Fence the old deployment and keep all restored services offline, with no
   public traffic, outbound federation, or automatic service startup. Disable
   collection of raw command output. Restore into a new private staging directory,
   never over a live database. Use the reviewed runtime/release and validate
   manifest, decryption, integrity, permissions, schema and original origins.
   Restore sidecars only as part of their consistent SQLite set, never from the
   old live directory. Keep the incident's current state privately for comparison
   within the same seven-day recovery-copy limit.
2. Reconcile against the newest trustworthy lifecycle state before opening
   traffic. A snapshot cannot recover post-backup personas, public-key uniqueness
   records, revocations or pending jobs. Preserve newer identity/deadline records
   and account bindings; never extend deadlines or infer keys from GoToSocial
   email addresses. Reconcile GoToSocial local persona accounts with the restored
   records through its supported administrative interface. Suspend/quarantine
   orphan accounts; do not silently recreate identities or accept wallet receipts
   as authoritative server state. If completeness cannot be established, keep
   admission and authentication closed. Waiting seven days alone does not repair
   lost uniqueness records. There is no automated merge or lost-record recovery.
3. On the isolated authentication DB, run:

   ```sh
   npm run server:restore -- --offline-staging /private/staging/auth.db
   ```

   The command requires an existing owned private file, schema version 1,
   SQLite integrity, and matching jobs/deadlines for every persona. It deletes
   **all** `oidc` rows, including consumed/unconsumed codes, sessions, grants,
   access/refresh tokens, interactions, unbound artifacts and future model names.
   In the same durable transaction it resets every job's completion, retry time
   and attempts, retaining persona IDs, public keys, absolute expiry, origin and
   bound GoToSocial account ID. This permits rechecking suspension even when a
   GoToSocial restore rolled it back. Missing jobs/deadline mismatches fail closed
   and require reviewed reconciliation, not invented origins. The command is
   idempotent while offline. It does not prove that services were stopped and is
   destructive if run on a live DB; `--offline-staging` is an operator assertion,
   not a process fence.
4. Restart issuer/IdP only in isolation after invalidation; memory-only approvals,
   challenges and wallet capabilities must be discarded. Retaining signing/cookie
   keys does not retain database sessions after the wipe. Key rotation alone is
   not a substitute for clearing opaque bearer artifacts. Already-issued signed
   ID tokens remain cryptographically valid until expiry (currently 300 seconds).
   Keep relying-party callbacks closed for at least 300 seconds plus the reviewed
   clock-skew allowance after the last possible issuance by the fenced old IdP;
   verify synchronized clocks. Review each relying party's cached state. Suspected
   signing/cookie key exposure requires a separately reviewed rotation incident,
   not reuse of known-compromised keys.
5. Revoke GoToSocial OAuth tokens, client/browser sessions and pending upstream
   login state using the pinned deployment's supported administration procedures;
   also invalidate any Elk session state. The authentication DB command cannot do
   this. If the deployment lacks a verified way to invalidate these, keep it
   closed. Rotate/revoke worker and client secrets with coordinated configuration,
   provisioning a fresh worker token after global GoToSocial token invalidation.
   Do not modify GoToSocial tables with ad hoc SQL.
6. Run one worker against the original GoToSocial origin on the isolated network.
   Review all overdue jobs, including formerly completed jobs, until suspension
   is confirmed. Missing/ambiguous accounts and API failures stay pending; they
   are not successful deletion. Bound IDs are preserved because suspension may
   erase email metadata. Wrong bindings require investigation, never blind
   suspension. Future jobs retain their original deadlines.
7. Verify old codes, cookies, grants and bearer tokens fail; fresh login for a
   surviving unexpired persona works; expired personas fail at the IdP; worker
   suspension and GoToSocial token rejection work. Check persona isolation,
   ephemeral-state invalidation and retention configuration. Record only aggregate
   results and release/backup identifiers. Promote the verified set while stopped,
   retain fencing of the old instance, and reopen only after operator sign-off.

A crash before the preparation transaction commits leaves the original state;
a crash after commit leaves cleared provider state and reset jobs. After any
interruption keep staging offline, rerun preparation and repeat reconciliation
and acceptance. SQLite recovery is not proof against power loss in storage that
lies about fsync. Never use a success message alone as permission to serve.

## Retention And Cleanup Ordering

| State | Policy |
| --- | --- |
| Encrypted server recovery sets, including keys and incident copies | Daily capture, maximum 7 days from capture, no weekly/monthly archive tier. Check daily and delete versions before they exceed the limit; check again after missed runs. Alert on failed capture/deletion. Do not silently extend retention for a failed backup. |
| Plaintext recovery staging | Remove after verification/incident work, within 24 hours; an ongoing isolated recovery must be explicitly owned and reviewed daily. |
| Provider artifacts | Exact eligibility/TTL denial already applies. Lazy deletion only today; no installed periodic sweep. Retain remaining rows until provider removal or offline restore wipe. |
| Persona identity/public-key/deadline records | Retain for the deployment lifetime as uniqueness tombstones, including expired personas. No automatic deletion or identity reuse. |
| Expiration jobs, including completed jobs and bound account IDs | Retain for the deployment lifetime for late provisioning, retries and restore reconciliation. No age-based pruning. |
| Diagnostics, unchanged GoToSocial logs and test artifacts | Follow [sensitive logging](sensitive-logging.md): diagnostics at most 7 days, unchanged GoToSocial logs and crash artifacts at most 24 hours, no backup inclusion. |
| Wallet exports | User controlled; retain only as needed, test restores, separate passphrase from exports. Changing a passphrase does not invalidate older copies. |

Required future cleanup order (P2-6): enforce absolute persona ineligibility;
remove its provider artifacts and expired provider rows; confirm worker
suspension; only then consider compacting completed jobs and persona records into
reviewed minimal tombstones. Never drop uncompleted jobs, unknown-account jobs,
consumed-artifact protection or public-key uniqueness to reclaim capacity. Retain
identity ID/public-key uniqueness and deadline plus the job origin/account binding
needed for every still-restorable snapshot. Seven days is a backup lifetime,
**not** authorization to delete tombstones: late provisioning and missing
reconciliation have no proven finite bound. The current 10,000-persona cap counts
retained records; reaching it requires capacity review, not deleting expired
identities. Automated compaction and physical reclamation remain P2-6 work.

On decommission fence all services, revoke external credentials, finish or
explicitly resolve outstanding enforcement and stop writers before removing live
DB/WAL/SHM and key files together. Expire remaining backups within seven days.
Deletion of rows/files is not physical erasure: WAL, freelists, SSDs, snapshots,
replicas, cloud object versions, soft-delete/trash and immutable retention may
retain bytes. Inventory all copies and configure version/snapshot expiry before
use; a provider with a longer mandatory retention period does not meet this
policy. Encryption reduces exposure but does not prove erasure or rollback
freshness; copied decryption keys and old valid archives remain usable. No claim
of remote ActivityPub erasure follows from these operations.

## Verification

`test/server-restore.test.ts` uses disposable isolated SQLite databases to replay
an older snapshot after code consumption/session deletion, clear all provider
models, preserve identities and deadlines, reject key reuse, retry completed jobs
against a simulated rolled-back GoToSocial account, and admit fresh provider state.
It kills a child mid-transaction to verify crash rollback and safe rerun, tests
idempotency, and rejects incompatible/inconsistent/unsafe input without exposing
raw errors. These are storage/adapter tests, not an installed backup-tool or live
GoToSocial restore certification. Existing HTTP expiry/restart and GoToSocial
integration tests remain separate gates.

Before deployment, after storage/schema/provider changes, and at least quarterly,
rehearse the complete runbook on an isolated clone using synthetic accounts and
no outbound federation. Include lost post-snapshot records, clock skew, missing
keys, decryption failure, crash/retry, token invalidation at both services and
backup deletion/version expiry. Record duration, achieved RPO, failures and
operator sign-off privately; keep shared reports secret-free. Failure leaves the
restore gate closed.
