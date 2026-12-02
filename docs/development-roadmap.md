# Development Roadmap

This roadmap tracks the GChat anonymous ActivityPub admission prototype, its OIDC
lifecycle, GoToSocial/Elk integration, web wallet, and operational hardening.
Priorities reflect security and dependency order rather than feature wishlists.

## Target architecture & priority definitions

The target user experience is **100% web-based**:

- **Web wallet:** Runs on its own dedicated origin (separate from Elk and the IdP UI),
  using encrypted IndexedDB for working storage and user-downloaded encrypted files
  for backup/transfer. No browser extension, local daemon, or desktop app is needed.
- **CLI wallet:** Retained for diagnostics, scripting, and encrypted backup
  interoperability.
- **Deferred:** Server-hosted wallet backups, automatic multi-device sync, and
  passkey-assisted vault unlocking.

Priority tiers:

- **P0** — Core prototype safety and lifecycle correctness.
- **P1** — Usability, privacy, and operational hardening required before any pilot.
- **P2** — Product-ready browser wallet, broader browser matrix, and operational
  maturity.
- **P3** — Future identity capabilities and independent external security reviews.

## Milestone summary

| ID | Milestone | Tier | Status | Key doc / suite |
| --- | --- | --- | --- | --- |
| **P0-1** | OIDC expiry-boundary acceptance tests | P0 | **Complete** | [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md) |
| **P0-2** | `oidc-provider` 9.15.1 hook & adapter enforcement | P0 | **Complete** | [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md) |
| **P0-3** | Prototype test & documentation baseline | P0 | **Complete** | [prototype-baseline.md](prototype-baseline.md) |
| **P1-1** | CLI wallet usability, inspection & file safety | P1 | **Complete** | [README.md](../README.md#cli-wallet-and-manual-login) |
| **P1-2** | Encrypted CLI & IndexedDB wallet storage foundations | P1 | **Complete** | [wallet-storage.md](wallet-storage.md) |
| **P1-3** | Isolated-origin browser popup approval | P1 | **Complete** *(Chromium)* | [browser-wallet-approval.md](browser-wallet-approval.md) |
| **P1-4** | Accessible same-origin IdP interaction UI | P1 | **Complete** *(Chromium)* | [browser-wallet-approval.md](browser-wallet-approval.md) |
| **P1-5** | Sensitive logging remediation (outside GoToSocial) | P1 | **Complete** *(repo services)* | [sensitive-logging.md](sensitive-logging.md) |
| **P1-6** | Production deployment & TLS proxy contract | P1 | **Complete** *(contract)* | [production-deployment.md](production-deployment.md) |
| **P1-7** | Server backup, offline restore & retention policy | P1 | **Complete** *(policy + CLI)* | [backup-restore-retention.md](backup-restore-retention.md) |
| **P1-8** | GoToSocial & Elk end-to-end integration validation | P1 | **Partial** *(federation open)* | [gotosocial-integration.md](gotosocial-integration.md) |
| **P1-9** | Multi-process crash, SQLite lock & race testing | P1 | **Complete** *(single-worker)* | [failure-concurrency-boundaries.md](failure-concurrency-boundaries.md) |
| **P2-1** | Standalone web wallet (issuance, BBS proofs, backups) | P2 | **Complete** *(Chromium)* | [web-wallet.md](web-wallet.md) |
| **P2-2** | Version 1 popup + top-level POST handoff contract | P2 | **Complete** *(Chromium)* | [browser-wallet-approval.md](browser-wallet-approval.md) |
| **P2-3** | Multi-browser, mobile KDF & screen-reader coverage | P2 | **Partial** *(Chromium baseline)* | [web-wallet.md](web-wallet.md) |
| **P2-4** | Key & credential rotation controls | P2 | Planned | — |
| **P2-5** | Expiration worker metrics, alerts & multi-worker leases | P2 | Planned | [expiration-worker.md](expiration-worker.md) |
| **P2-6** | Automated tombstone compaction & expired-row cleanup | P2 | Planned | [backup-restore-retention.md](backup-restore-retention.md) |
| **P3-1** | Persistent personas | P3 | Planned | — |
| **P3-2** | Manual persona/credential revocation | P3 | Planned | — |
| **P3-3** | Unlinkable credential renewal & private revocation | P3 | Planned | — |
| **P3-4** | Persona recovery & key replacement protocol | P3 | Planned | — |
| **P3-5** | Hardened BBS implementation & fuzzing | P3 | Planned | — |
| **P3-6** | Independent privacy & threat-model review | P3 | Planned | — |
| **P3-7** | Public / real-user production readiness gate | P3 | Gate closed | [production-deployment.md](production-deployment.md) |

---

## P0: Finish the Current Prototype

### P0-1: Complete OIDC expiry-boundary acceptance tests
- **Scope:** backend, security, testing — **Status:** **Complete**
- `test/oidc-expiry.test.ts` verifies deterministic HTTP expiry boundaries (`expiresAt - 1ms`, `expiresAt`, `expiresAt + 1ms`), IdP restarts with unchanged SQLite/key files, surviving sessions and tokens, unconsumed codes, concurrent single-use code races, and persona isolation (refresh remains disabled). See [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md#deterministic-http-acceptance-matrix-testoidc-expirytestts).

### P0-2: Verify provider lifecycle enforcement against `oidc-provider` 9.15.1
- **Scope:** backend, security, testing — **Status:** **Complete**
- Both `findAccount` and SQLite adapter read/write hooks (`find`, `findByUid`, `findByUserCode`, `upsert`) enforce `Personas.active(id)` and transactionally revoke expired account rows without custom OAuth/JWT parsing. See [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md#installed-oidc-provider-9151-hook-inventory).

### P0-3: Stabilize prototype test and documentation baseline
- **Scope:** testing, documentation, operations — **Status:** **Complete**
- `npm run check`, `npm test`, and `npm run test:gotosocial` (GoToSocial v0.22.3) pass cleanly, with documented boundaries for exact IdP denial vs. eventual worker suspension, restart-invalidated challenges, backup restore risks, and lazy OIDC row cleanup in [prototype-baseline.md](prototype-baseline.md).

---

## P1: Usability, Privacy, and Deployment Hardening

### P1-1: Finish the CLI wallet workflow
- **Scope:** wallet, frontend, security, testing — **Status:** **Complete**
- `src/wallet-cli.ts` provides `--help`, secret-free `inspect` and `list`, strict input validation, stdin/file-only secret inputs, `0600` file checks, sanitized errors, and explicit incomplete-registration handling when responses are lost (`test/wallet.test.ts`).

### P1-2: Improve wallet storage protection
- **Scope:** wallet, security, privacy, operations — **Status:** **Complete**
- Version 1 CLI envelopes and the browser IndexedDB vault (`src/browser-vault.ts`) implement `scrypt` (`N=32768, r=8, p=1`) + `AES-256-GCM` authenticated encryption, legacy migration, inactivity auto-lock, multi-tab revision checks, pending pre-registration persona keys, and validated offline wallet-only backups/restores. See [wallet-storage.md](wallet-storage.md).

### P1-3: Replace browser copy/paste signing
- **Scope:** frontend, wallet, backend, security, privacy — **Status:** **Complete** *(Chromium baseline)*
- Isolated-origin wallet approval binds every signature to the IdP origin, client ID, interaction UID, capability token, persona key, and `expiresAt`, returning only the Ed25519 signature while keeping CLI signing under **CLI diagnostics**.

### P1-4: Improve the IdP interaction UI
- **Scope:** frontend, backend, accessibility, privacy — **Status:** **Complete** *(Chromium baseline)*
- Custom same-origin IdP interaction pages display the verified OIDC client and scopes, support keyboard navigation, ARIA live announcements, and 375px viewports, persist zero persona state, and avoid revealing whether arbitrary persona IDs exist.

### P1-5: Remediate sensitive logging outside GoToSocial
- **Scope:** privacy, security, operations, backend, frontend, testing — **Status:** **Complete** *(repository services)*
- `src/run-service.ts` enforces a fixed-event diagnostic allowlist across issuer, IdP, wallet, worker, and demo processes, backed by secret-canary tests. Unchanged GoToSocial v0.22.3 callback logs remain an explicit privacy limitation governed by 24-hour retention rules in [sensitive-logging.md](sensitive-logging.md).

### P1-6: Define production deployment boundaries
- **Scope:** security, operations, backend, privacy — **Status:** **Complete** *(contract & config validation)*
- [production-deployment.md](production-deployment.md) specifies single-host TLS proxy rules, dedicated per-service UIDs, separate HTTPS origins, `HttpOnly`/`Secure`/`Lax` cookies, strict CORS/CSP, `0600` `*_FILE` secrets, and 90-day token rotation.

### P1-7: Define backup, restore, and retention policy
- **Scope:** operations, security, backend, privacy — **Status:** **Complete** *(policy & offline CLI)*
- [backup-restore-retention.md](backup-restore-retention.md) and `npm run server:restore` implement atomic `oidc` table invalidation and worker job reopening on staged SQLite snapshots while preserving lifetime persona/job tombstones. Live operator drills remain a pre-pilot prerequisite.

### P1-8: Complete GoToSocial & Elk integration coverage
- **Scope:** integration, testing, backend, privacy — **Status:** **Partial**
- Automated suites cover GoToSocial v0.22.3 provisioning, OAuth posting, restarts, worker suspension, WebSocket stream behavior, Playwright GChat wallet login (`test:gotosocial-browser`), and pinned Elk v0.15.0 HTTPS login/timeline/expiry (`test:gotosocial-elk`). **Remaining:** remote ActivityPub federation against an independent server (see [gotosocial-integration.md](gotosocial-integration.md)).

### P1-9: Test failure and concurrency boundaries
- **Scope:** backend, security, testing, operations — **Status:** **Complete** *(single-worker boundary)*
- `test/failure-boundaries.test.ts` covers `SIGKILL` crashes across issuer/IdP/worker, dropped HTTP `201` registration responses, SQLite busy-timeout contention, cross-process atomic code races, and per-persona/per-client revocation isolation. See [failure-concurrency-boundaries.md](failure-concurrency-boundaries.md).

---

## P2: Product-Ready Wallet and Operations

### P2-1: Build the standalone web wallet application
- **Scope:** frontend, wallet, security, accessibility — **Status:** **Complete** *(Chromium baseline)*
- Supports browser vault onboarding, operator-approved browser credential requests, Web Worker BBS proof generation and persona registration, CLI-compatible and full-wallet encrypted exports, and fresh-profile restoration ([web-wallet.md](web-wallet.md)).

### P2-2: Establish the browser-wallet integration contract
- **Scope:** frontend, wallet, backend, protocol, security — **Status:** **Complete** *(Chromium baseline)*
- Version 1 contract combines `postMessage` popups with a URL-secret-free top-level POST fallback (`Continue in this tab`) and same-origin `SameSite=Lax` continuation ([browser-wallet-approval.md](browser-wallet-approval.md)).

### P2-3: Expand frontend, multi-browser, and accessibility test coverage
- **Scope:** frontend, wallet, testing, accessibility — **Status:** **Partial**
- **Done:** Semantic ARIA roles/escaping unit tests, Playwright Chromium keyboard/focus/lock/restore/375px suites, and IndexedDB vault edge-case tests.
- **Remaining:** Firefox and Safari execution, physical mobile device `scrypt` KDF timing, Elk keyboard/screen-reader flows, and manual assistive-technology testing.

### P2-4: Key and credential lifecycle controls *(Planned)*
- Issuer BBS key rotation with overlap windows.
- IdP RS256 signing-key and cookie-key rotation without dropping active sessions.
- In-place wallet passphrase rotation (documenting that old encrypted exports remain decryptable with old passphrases).
- Optional persona-specific key rotation if achievable without recovery ambiguity or cross-persona correlation.

### P2-5: Expiration worker observability and multi-worker safety *(Planned)*
- Identifier-free health checks, alerts, and metrics (overdue count, retry depth, oldest due job, upstream error counts).
- Safe SQLite/DB lease protocol if multiple workers are ever needed, plus long-outage and rate-limit testing.

### P2-6: Automated data compaction and cleanup *(Planned)*
- Safe, idempotent compaction of expired `oidc` rows, completed expiration jobs, and persona records into minimal uniqueness/reconciliation tombstones once all backup and worker safety windows have closed.

---

## P3: Future Capabilities and Production Security Gate

- **P3-1: Persistent personas** — Separate policy, claims, moderation, and GoToSocial lifecycle design (never implemented by simply skipping `expiresAt` checks).
- **P3-2: Manual revocation** — Explicit scoping (single persona vs. credential vs. issuer approval) without introducing a person-to-personas lookup table.
- **P3-3: Unlinkable credential renewal & private revocation** — Requires cryptographic protocol design and external review beyond basic draft-14 BBS.
- **P3-4: Persona recovery** — New account-control protocol that cannot expose all personas created by one credential holder.
- **P3-5: Cryptography & dependency hardening** — Evaluate production-hardened BBS libraries, vulnerability response workflows, and protocol boundary fuzzing.
- **P3-6: Independent privacy & threat-model audit** — External review of network/timing/style correlation, unchanged GoToSocial callback logs, Elk token URLs, Sybil/transfer risks, and backup rollback threats.
- **P3-7: Production readiness gate** — **Must remain closed** until independent cryptographic/privacy reviews, TLS/proxy verification, live backup/restore drills, key rotation, worker alerting, federation tests, and residual-risk sign-offs are complete.

---

## Snapshot: What Works Today vs. What Does Not

**Demonstrated today:**

- Real draft-14 BBS issuance and zero-knowledge proofs + independent Ed25519 temporary personas (<= 7 days).
- Durable SQLite/file state across restarts for issuer, IdP, personas, `oidc-provider`, and expiration worker—plus offline `server:restore` snapshot invalidation.
- Exact-millisecond IdP expiry denial and eventual GoToSocial account suspension/deletion via unmodified GoToSocial v0.22.3.
- Standalone encrypted web wallet (issuance, registration, imports/exports, popup & same-tab POST sign-in) and CLI wallet.
- Automated unit, crash/concurrency, HTTP, GoToSocial, and Elk v0.15.0 Chromium test suites.

**Not yet provided:**

- Non-Chromium (Firefox/Safari) and physical mobile browser certification.
- Independent-server ActivityPub federation tests.
- Key rotation, passphrase rotation, receipt reconciliation, persistent personas, manual revocation, credential renewal, or account recovery.
- Traffic-analysis resistance, GoToSocial callback-log elimination, or production security certification.
