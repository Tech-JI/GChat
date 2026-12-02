# Server Backup, Restore, and Retention Policy

> **Scope:** Milestone `P1-7` defines the **server-side** backup/retention policy
> and provides the offline SQLite restore tool (`npm run server:restore`). It is
> completely separate from user-controlled [wallet backups](wallet-storage.md) and
> does not provide automated backup scheduling or GoToSocial token revocation.
> Rehearse this runbook end to end before admitting real users.

## Roles, targets, and encryption rules

- **Ownership:** Deployment operators run daily backups, retention cleanup, and
  quarterly restore drills; a **separate custodian** holds the private decryption
  key/passphrase (separate upload/delete permissions from decryption permissions).
- **Targets (not guarantees):** RPO <= **24 hours**, RTO <= **1 business day**. If
  post-snapshot account mappings cannot be reconciled cleanly, keep services offline
  longer rather than opening traffic early.
- **Archive encryption:** Use a vetted authenticated encryption tool (such as `age`
  with an offline recipient key) inside `0700` staging directories (`0600` files,
  `umask 0077`). Never invent custom archive crypto, reuse wallet envelopes for
  server backups, or pass passphrases in `argv`, shell history, or co-located bucket
  files.

### What goes into an encrypted recovery set (and what never does)

| Artifact | Include? | Rules |
| --- | --- | --- |
| **Authentication SQLite DB (`AUTH_DB`)** | **Yes** | Contains personas, expiration jobs, and OIDC state. Capture via SQLite backup API; wipe `oidc` rows with `server:restore` before use. |
| **Issuer BBS key file (`ISSUER_KEY_FILE`)** | **Yes** | Contains signing seed and public key. Never regenerate as a shortcut. |
| **IdP key file (`IDP_KEYS_FILE`)** | **Yes** | Contains RS256 private signing key and cookie secrets. |
| **Config, lockfile hashes, schema version & origin inventory** | **Yes** | Restores must use the exact original issuer, IdP, wallet, and GoToSocial origins. |
| **GoToSocial DB, media & config** | **Yes** | Capture at the same maintenance boundary under GoToSocial's UID using its supported offline backup procedure. |
| **Operator & OIDC client secrets** | *Prefer secret manager* | If archived, restrict custody and rotate/revoke during restoration (never reinstate previously revoked secrets). |
| **Logs, `.local/gts-integration-*`, crash dumps, wallet files** | **NEVER** | Exclude raw GoToSocial callback logs, diagnostics, browser profiles, and user wallets. |

## Consistent backup capture procedure

*(Note: Normal service restarts with existing live files preserve OIDC sessions and
must **not** run `server:restore`.)*

1. **Quiesce & stop writers:** Block external admission, login, issuer approval, and
   GoToSocial traffic at the proxy edge; stop the issuer, IdP, worker, and
   GoToSocial (disabling auto-restart).
2. **Stage SQLite safely:** Use SQLite's `.backup` command or backup API to write
   `AUTH_DB` (including committed WAL state) to a fresh `0700` staging directory—never
   copy a raw `.db` while ignoring `-wal`/`-shm` or mix sidecars from different runs.
   Verify `PRAGMA integrity_check` and `PRAGMA user_version` on the staged file, and
   capture GoToSocial's backup at the same boundary.
3. **Encrypt & verify:** Bundle the staged DB, key files, config, and version
   manifest into an encrypted archive, `fsync` before publishing, and test
   decryption + checksums in isolation without overwriting the previous good backup.
4. **Resume & clean staging:** Restart live services and delete plaintext staging
   files within **24 hours**.

## Offline restore runbook

1. **Fence & stage offline:** Permanently fence the old host/instance. Keep all
   restored services offline (no public traffic, no outbound federation, no
   auto-start). Decrypt into a clean `0700` staging directory and verify checksums,
   `0600` permissions, schema version, and original origins. Keep the failed
   instance's disk image privately (<= 7 days) for comparison.
2. **Reconcile post-snapshot state:** A backup cannot know about personas registered
   *after* the snapshot was taken. Compare GoToSocial accounts against restored
   `AUTH_DB` persona records via GoToSocial's admin tools: quarantine/suspend
   orphaned accounts, preserve newer deadlines/bindings where trustworthy, and never
   extend deadlines or trust client wallet receipts as authoritative server state.
   **If you cannot establish completeness, keep admission and login closed.**
3. **Wipe OIDC bearer state & reopen jobs on staged `AUTH_DB`:**

   ```sh
   npm run server:restore -- --offline-staging /private/staging/auth.db
   ```

   What this command does inside one atomic SQLite transaction (after checking
   ownership, `0600` mode, `user_version = 1`, `integrity_check`, and matching
   persona/job deadlines):
   - Deletes **every** row in `oidc` (sessions, grants, consumed/unconsumed codes,
     access/refresh tokens, interactions).
   - Resets every expiration job's completion status, retry timer, and attempt count
     while preserving persona IDs, public keys, `expiresAt`, target origin, and
     bound GoToSocial account IDs—so the worker re-verifies suspension even if
     GoToSocial also rolled back.
   *(Note: `--offline-staging` is an operator assertion, not an automatic process
   lock—never run it against a running IdP!)*
4. **Wait out in-flight ID tokens:** Signed ID tokens have a 300s TTL. Keep relying
   party callbacks closed for at least **300 seconds + clock-skew margin** after the
   old IdP was fenced before starting the restored issuer and IdP on an isolated
   network. (If `IDP_KEYS_FILE` itself may have leaked, perform a full key-compromise
   incident rather than reusing keys.)
5. **Revoke GoToSocial & client sessions:** Use GoToSocial's supported admin
   procedures to revoke all GoToSocial OAuth tokens, browser sessions, and Elk
   sessions (`server:restore` only cleans GChat's `AUTH_DB`, not GoToSocial). Rotate
   the OIDC client secret and provision a fresh worker admin token.
6. **Run worker reconciliation in isolation:** Start a single expiration worker
   against the isolated GoToSocial instance and let it recheck and confirm all
   overdue jobs (including previously completed ones). Investigate any mismatched
   account bindings manually.
7. **Acceptance checks before reopening traffic:** Confirm old codes/cookies/tokens
   fail, an unexpired persona can log in fresh, an expired persona is rejected at
   both the IdP and GoToSocial, and metrics/logs are clean. Promote the staged files
   while stopped and reopen edge traffic only after operator sign-off.

## Retention windows and tombstone rules

| Data category | Maximum retention | Notes |
| --- | --- | --- |
| **Encrypted server recovery sets** | **7 days** | Daily capture; no weekly/monthly archives. Enforce automated + verified daily expiry across all buckets/versions. |
| **Plaintext restore staging** | **24 hours** | Delete immediately after backup verification or restore completion. |
| **Unchanged GoToSocial logs & crash/test artifacts** | **24 hours** | Never include in backups (see [sensitive-logging.md](sensitive-logging.md)). |
| **Sanitized service diagnostics** | **7 days** | Aggregate fixed-category events only. |
| **OIDC provider rows (`oidc` table)** | TTL / lazy delete | Denied immediately on expiry; wiped on offline restore. |
| **Personas & expiration jobs (`personas`, `expiration_jobs`)** | **Deployment lifetime** | Retained permanently as public-key/ID uniqueness tombstones and worker reconciliation records (counts toward the 10,000-persona cap; compaction is future `P2-6` work). |
| **User wallet exports** | User-controlled | Stored locally by users; changing a passphrase does not invalidate old backup files. |

**Decommissioning & physical storage caveat:** When retiring a deployment, fence
traffic, revoke external tokens, finish pending worker suspensions, stop writers,
and delete `.db`/`-wal`/`-shm` and key files together, expiring remaining backups
within 7 days. Remember that SQLite `DELETE` and file `unlink` do not erase SSD
wear-leveling blocks, ZFS/EBS snapshots, S3 object versions, or federated remote
ActivityPub copies—never use storage providers with mandatory retention > 7 days.

## Automated & operational verification

- **Automated suite (`test/server-restore.test.ts`):** Tests replaying an older DB
  snapshot, verifying total `oidc` wipe, public-key reuse rejection, re-execution of
  rolled-back suspension jobs, mid-transaction `SIGKILL` rollback, idempotency, and
  corrupt/unsafe file rejection.
- **Mandatory operator drills:** Rehearse the full runbook on an isolated clone
  before launch, after schema/`oidc-provider` updates, and **at least quarterly**.
