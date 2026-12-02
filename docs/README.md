# Documentation Guide

This directory contains the architecture baselines, protocol contracts, test reports,
and operational runbooks for the GChat anonymous admission prototype.

If you are new to the repository, start with the top-level [README.md](../README.md)
for a system overview and local setup, and [PLAN.md](../PLAN.md) for the high-level
protocol and trust boundaries.

## Where to start by goal

| If you want to... | Read this |
| --- | --- |
| Understand the current project status, milestones (`P0`–`P3`), and what is out of scope | [development-roadmap.md](development-roadmap.md) |
| Run the verification suite and understand exact IdP expiry vs. eventual GoToSocial expiry | [prototype-baseline.md](prototype-baseline.md) |
| Use or work on the browser wallet, IndexedDB vault, or CLI backups | [web-wallet.md](web-wallet.md), [wallet-storage.md](wallet-storage.md) |
| Understand how OIDC login talks to the isolated-origin wallet without leaking secrets | [browser-wallet-approval.md](browser-wallet-approval.md) |
| See how unmodified GoToSocial v0.22.3 and Elk v0.15.0 behave with persona OIDC accounts | [gotosocial-integration.md](gotosocial-integration.md), [expiration-worker.md](expiration-worker.md) |
| Review crash safety, SQLite locking, durable OIDC state, and expiry enforcement | [failure-concurrency-boundaries.md](failure-concurrency-boundaries.md), [oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md), [durable-authentication-plan.md](durable-authentication-plan.md) |
| Review deployment topology, TLS/proxy rules, logging controls, and server backup/restore | [production-deployment.md](production-deployment.md), [sensitive-logging.md](sensitive-logging.md), [backup-restore-retention.md](backup-restore-retention.md) |

## All documents by category

### 1. Overview, baseline, and roadmap

- **[prototype-baseline.md](prototype-baseline.md)** — Verification commands, the
  difference between immediate IdP denial and eventual GoToSocial worker suspension,
  restart vs. backup-restore semantics, and lazy OIDC artifact cleanup.
- **[development-roadmap.md](development-roadmap.md)** — Prioritized roadmap (`P0`
  prototype completion, `P1` usability and deployment hardening, `P2` product-ready
  wallet and operations, `P3` future identity features and independent security
  reviews) with current completion status for each milestone.

### 2. Wallets and browser login handoff

- **[web-wallet.md](web-wallet.md)** — Standalone browser wallet architecture,
  configuration, user workflow (vault creation, operator-approved credential
  issuance, persona registration, encrypted import/export), operator APIs, and
  Web Worker / Web Crypto boundaries.
- **[browser-wallet-approval.md](browser-wallet-approval.md)** — Version 1 login
  handoff specification between the IdP interaction page and the isolated wallet
  origin: popup `postMessage` protocol, same-tab POST fallback, CSP/CORS/Referrer
  headers, and wire schemas.
- **[wallet-storage.md](wallet-storage.md)** — Version 1 CLI envelope format,
  scrypt + AES-256-GCM encryption, IndexedDB `BrowserVault` design, legacy file
  migration, and offline wallet backup/restore rules.

### 3. GoToSocial lifecycle, durability, and failure testing

- **[gotosocial-integration.md](gotosocial-integration.md)** — Validation findings
  against pinned GoToSocial v0.22.3 and Elk v0.15.0: ID-token email claim
  requirements, `.invalid` email semantics, privacy findings (including raw
  callback logs), WebSocket stream behavior across expiry, and Playwright gates.
- **[expiration-worker.md](expiration-worker.md)** — How the external worker maps
  and suspends expired GoToSocial accounts via the admin API, why
  `GTS_EXPIRATION_ACTION=suspend-and-delete` is required, retry/binding rules, and
  eventual-enforcement limits.
- **[failure-concurrency-boundaries.md](failure-concurrency-boundaries.md)** —
  Multi-process crash (`SIGKILL`), lost HTTP response, SQLite lock contention,
  atomic cross-process authorization-code race, and persona/client revocation
  isolation test matrix.
- **[durable-authentication-plan.md](durable-authentication-plan.md)** — Design
  record for persisting issuer keys, IdP keys, personas, expiration jobs, and
  `oidc-provider` state across restarts while keeping challenges ephemeral.
- **[oidc-expiry-boundary-plan.md](oidc-expiry-boundary-plan.md)** — Design record
  and `oidc-provider` 9.15.1 hook inventory ensuring expired personas fail closed
  at `now >= expiresAt` across session reuse, code exchange, and `UserInfo`.

### 4. Security and operations runbooks

- **[production-deployment.md](production-deployment.md)** — Single-host TLS reverse
  proxy contract, per-service Linux UIDs, origin separation, cookie/CORS/CSP rules,
  private `0600` secret files, token rotation, and pre-exposure verification gates.
- **[backup-restore-retention.md](backup-restore-retention.md)** — Server recovery
  contract: what goes into encrypted 7-day recovery sets, closed-traffic capture,
  offline provider invalidation (`npm run server:restore`), GoToSocial
  reconciliation, and lifetime persona/job tombstones.
- **[sensitive-logging.md](sensitive-logging.md)** — Fixed-event diagnostic
  allowlist via `src/run-service.ts`, strict retention windows (7 days for sanitized
  diagnostics, 24 hours for unchanged GoToSocial logs and test artifacts), and
  secret-canary checks.
