# Development Roadmap

This roadmap covers the anonymous ActivityPub admission prototype, its OIDC lifecycle, GoToSocial integration, user experience, and client wallet. Priorities reflect dependency and risk, not feature desirability.

The target client is entirely web-based. The wallet runs on a dedicated browser
origin, separate from Elk and the IdP interaction UI, with encrypted IndexedDB as
working storage and user-controlled encrypted file exports for backup and transfer.
No local daemon, desktop application, or browser extension is required. The CLI
remains a diagnostic and migration tool. Server-hosted wallet backups, automatic
multi-device synchronization, and passkey-assisted unlocking are deferred.

Priority levels:

- P0: Required to complete the current prototype safely or validate a core security boundary.
- P1: Required before a serious pilot or externally reachable deployment.
- P2: Important product capability or operational hardening after the pilot foundation.
- P3: Future research or optional product expansion.

Scope labels use one or more of: frontend, wallet, backend, protocol, security, privacy, operations, testing, integration, documentation.

## P0: Finish The Current Prototype

### P0-1: Complete OIDC expiry-boundary acceptance tests

**Scope:** backend, security, testing

**Status:** Complete. `test/oidc-expiry.test.ts` covers deterministic HTTP boundaries,
process restarts with unchanged database/key files, retained sessions and tokens,
unconsumed codes, concurrent one-use redemption, and persona isolation. Refresh
is disabled; a grant-inventory assertion requires coverage changes if enabled.
See [acceptance coverage](oidc-expiry-boundary-plan.md#implemented-acceptance-coverage)
for the tested denial behavior and limits.

- Preserve browser sessions, authorization codes, access tokens, and provider state across an IdP restart.
- Prove that authorization is denied exactly at `expiresAt` and after it.
- Test unconsumed authorization-code exchange across the expiry boundary.
- Test enabled token paths, including refresh if the grant is enabled later.
- Verify concurrent authorization-code redemption remains one-use.
- Confirm an unexpired persona remains usable and cannot observe another persona's claims.
- Cover restart behavior with the same database and signing/cookie key files.

### P0-2: Verify provider lifecycle enforcement against the installed version

**Scope:** backend, security, testing

**Status:** Complete for pinned `oidc-provider` 9.15.1. Adapter lookup and write
checks cover account-bound artifacts even on paths that bypass `findAccount`;
HTTP and adapter tests cover expiry, restart, revocation, and isolation. See
[provider inventory](oidc-expiry-boundary-plan.md#installed-provider-inventory).

- Keep the provider inventory tied to the installed `oidc-provider` version.
- Confirm every enabled operation that can return or issue credentials invokes account eligibility.
- Verify authorization sessions, code exchange, UserInfo, and artifact lookup fail closed for expired personas.
- Keep custom OAuth and JWT parsing out of the implementation.

### P0-3: Stabilize the prototype test and documentation baseline

**Scope:** testing, documentation, operations

**Status:** Complete. All three verification gates pass against the pinned
GoToSocial v0.22.3 fixture. The [prototype baseline](prototype-baseline.md)
records reproduction prerequisites, exact IdP denial versus eventual suspension,
restart-invalidated challenges, backup restoration risks, and lazy provider
cleanup. Regression coverage includes fresh-request recovery after ephemeral
challenge and approval state is discarded.

- Keep `npm run check`, `npm test`, and the isolated GoToSocial integration test passing.
- Document the distinction between exact IdP denial and eventual GoToSocial suspension.
- Document challenge invalidation on restart, backup restoration risks, and lazy provider-artifact cleanup.
- Record the tested GoToSocial version and pinned integration fixture.

## P1: Wallet And Interaction Usability

### P1-1: Finish the CLI wallet workflow

**Scope:** wallet, frontend, security, testing

**Status:** Complete. The CLI provides help/examples, metadata-only `inspect` and
`list`, validated credential/key/receipt/challenge inputs, file or piped-stdin
approval and challenge input, private-file checks, and sanitized errors.
`test/wallet.test.ts` covers issuance, creation, signing, malformed/incompatible
imports, expired records, permissions, and lost registration responses. See the
[wallet workflow](../README.md#manual-verification-and-wallet) for usage and
limitations: storage is plaintext unless passphrase protection is selected, legacy issuer metadata may be unknown,
and lost-key recovery and registration reconciliation are not implemented.

- Add complete command help, examples, and actionable errors.
- Add credential and persona listing/inspection without exposing private material.
- Display persona ID, expiration, issuer, audience, and storage location clearly.
- Validate imported credential, key, receipt, and challenge files before use.
- Add tests for malformed files, incompatible versions, expired records, permissions, and interrupted registration.
- Prevent secrets from being placed in terminal history or emitted in logs.
- Make the lost-key limitation explicit; do not imply account recovery exists.

### P1-2: Improve wallet storage protection

**Scope:** wallet, security, privacy, operations

**Status:** Complete for the versioned CLI and browser storage foundations; the
browser wallet application and approval flow remain P2-1/P2-2 integration work.
Typed version 1 storage envelopes support validated legacy migration and fail closed on incompatible
formats. Optional scrypt/AES-256-GCM passphrase protection covers credentials, keys, receipts, and mandatory-encrypted
wallet backups. Offline restore accepts only wallet records, preserves expiration
and incomplete registration state, and never imports provider or consumed artifacts.
The browser vault stores the full wallet collection in an encrypted IndexedDB
record, supports bounded KDF parameters, explicit/inactivity locking, transactional
revision checks, pending persona keys, encrypted full-wallet export/import, CLI
interoperability, persistence requests, and KDF benchmarking. Tests cover migration,
encryption, tampering, incorrect passphrases, schema rejection, restore boundaries,
quota failures, concurrent tabs, locking, and persistence denial. See [wallet storage and backups](wallet-storage.md) for
format details, crash behavior, retention, and limits; server rollback policy remains P1-7.

- Define versioned wallet and credential-storage schemas.
- Add migration handling and fail-closed behavior for incompatible formats.
- Store browser wallet records in encrypted IndexedDB, including BBS credentials, hidden values, persona private keys, receipts, and identifying metadata; do not persist plaintext secrets in localStorage, cookies, or caches.
- Use passphrase-protected authenticated encryption with versioned, bounded KDF parameters. Keep passphrases and unlocked keys in memory only, with explicit lock and inactivity locking; benchmark derivation on supported mobile browsers.
- Define browser vault schemas and explicit migration from existing CLI envelopes. Preserve encrypted file interoperability or introduce a separately versioned format; never silently reinterpret existing encryption parameters.
- Use IndexedDB transactions for related local records. Persist pending persona keys before registration and preserve incomplete state after interrupted requests; browser transactions cannot make server registration atomic.
- Provide user-controlled encrypted file export/import, including a versioned full-wallet collection schema. Back up independent persona keys and matching receipts, not only BBS credentials; credentials cannot regenerate those keys.
- Request persistent browser storage where supported, handle quota and persistence denial, and explain that clearing site data or losing a browser profile can still destroy the wallet. Track changes since the last export without claiming a download proves a safe backup.
- Validate restores before committing, define duplicate/conflict handling, and preserve absolute expiration and incomplete registrations. Exclude approval tokens, challenges, OAuth tokens, and provider state; restoring keys must not reactivate revoked or expired accounts.
- Keep secrets local to the wallet origin and explicitly selected encrypted exports. Require no server backup account or automatic synchronization for normal use; lost keys or passphrases remain unrecoverable without a usable backup.

### P1-3: Replace browser copy/paste signing

**Scope:** frontend, wallet, backend, security, privacy

**Status:** Complete for the loopback prototype. The Chromium Playwright popup
integration test passes, covering encrypted persona-backup import, explicit
approval, denial, and no horizontal overflow at a 375px viewport; desktop and
mobile-sized screenshots are generated. This test uses an isolated protocol
fixture, not the full GoToSocial/Elk graphical flow.
The minimal isolated-origin wallet imports encrypted persona backups, unlocks the
vault, displays the selected persona and expiration, and explicitly approves or
denies sign-in. Exact-origin/source messaging, provider-resolved client context,
short-lived interaction-bound capabilities, one-use signatures, cancellation,
timeout, and restart invalidation are covered by unit and HTTP tests. CLI signing
remains available. See [browser wallet approval](browser-wallet-approval.md) for
the contract and limits. Browser registration/BBS management remain P2-1;
top-level navigation and the broader browser matrix are covered by P2-2/P2-3.

- Add approval through the isolated-origin web wallet using a narrowly scoped browser handoff; retain the CLI signing path for diagnostics. Implement the minimum browser crypto and storage foundation from P1-2/P2-1 before this flow; P2-1 covers the complete wallet experience.
- Bind every request to the IdP origin, client, persona, interaction, challenge, and expiration, and return only the persona-key signature to the IdP.
- Require explicit user confirmation showing which persona is being used and when it expires.
- Add cancellation, timeout, replay rejection, origin validation, and denial states.
- Never expose BBS credentials, hidden values, or wallet private keys to Elk or the IdP interaction frontend. Generate admission proofs in the wallet and send them only to the admission verifier during registration, never through the login handoff.
- Treat the wallet origin, custom IdP interaction UI, and Elk client as separate trust and deployment surfaces.

### P1-4: Improve the IdP interaction UI

**Scope:** frontend, backend, accessibility, privacy

**Status:** Complete for the loopback prototype. The custom same-origin GChat
page displays the provider-resolved client and requested scopes, with responsive
layout, keyboard controls, live status, and sanitized HTML recovery states.
Persona choice stays in the separate wallet; switching issues a new capability
and invalidates the previous selection and challenge. No selection is persisted
by the IdP frontend. HTTP tests cover stale/restarted approvals, privacy-safe
errors and route/cookie binding; Chromium covers approval, denial, closure,
blocked popups, expiry, keyboard activation and a 375px layout. Full graphical
GoToSocial/Elk and broader browser acceptance remain P1-8/P2-3.

- Replace the raw persona ID and signature form with a clear login flow.
- Implement this as a small custom, same-origin GChat interaction frontend; do not use Elk as the OIDC interaction surface. Elk and similar ActivityPub clients authenticate to GoToSocial through its OAuth flow. The upstream GChat OIDC interaction initiates the handoff; persona selection and explicit approval occur on the separate wallet origin.
- Identify the requesting client and requested scopes without exposing unnecessary account data.
- Provide accessible loading, success, cancellation, expiry, restart, invalid-signature, and unavailable-persona states.
- Support keyboard navigation and narrow/mobile layouts.
- Make persona switching explicit in shared-browser scenarios.
- Avoid retaining persona-selection state longer than the OIDC interaction requires.
- Ensure errors cannot reveal whether unrelated persona IDs exist.
- Keep the interaction UI same-origin with the IdP so its cookies, CSRF protections, and origin checks remain within the reviewed boundary; do not introduce third-party analytics, remote translation, or other external UI services.

## P1: Privacy And Deployment Hardening

### P1-5: Remediate sensitive logging outside GoToSocial

**Scope:** privacy, security, operations, backend, frontend, testing

**Status:** Complete for repository-owned prototype services and diagnostic capture.
Fixed-category HTTP/provider/worker diagnostics, supervised service launch,
fail-closed child-output capture, private unchanged GoToSocial artifacts, temporary
masked browser screenshots, and secret-canary tests are implemented. See
[sensitive logging policy](sensitive-logging.md) for retention limits, supported
launch commands, operator cleanup, test-output limits, and required deployment
checks. Reverse-proxy/Elk deployment is not present and must pass those checks
when introduced; production acceptance and lifecycle-safe database cleanup remain
P1-6/P1-7 work.

**Boundary:** Keep GoToSocial logs as-is. This item does not change GoToSocial
source, logging configuration, or emitted log content, and does not introduce a
filter or suppression layer for its output. The pinned v0.22.3 fixture's logs
include OIDC callback authorization codes, state, and timestamps. Treat this as
an explicit privacy limitation, not as remediated logging; reducing logging in
other components does not remove that exposure.

- Remediate issuer, admission/IdP, wallet, Elk, expiration-worker, reverse-proxy, dependency, and test-harness logging. Exclude authorization codes, state, tokens, cookies, authorization headers, credentials, proofs, signatures, private keys, and request/response bodies from diagnostic output.
- Omit query strings and redirect locations from access and error logs. Use fixed route categories where paths contain interaction or persona identifiers; avoid raw URLs, user agents, and arbitrary error objects or messages that may contain sensitive inputs.
- Replace raw error logging with bounded, allowlisted event categories and aggregate counts. Disable dependency debug/trace output that can expose protocol state; do not forward browser console or network data to telemetry services.
- Review the complete redirect chain and all log sinks, including process stdout/stderr, startup failures, CI output, reverse-proxy error logs, browser traces, screenshots, and test reports. Sanitize non-GoToSocial diagnostics before capture or persistence, including failure paths.
- Keep unchanged GoToSocial logs restricted to authorized operators and out of general CI output, shared reports, and telemetry. Test-harness failure reporting must not echo raw GoToSocial output; private GoToSocial log artifacts remain unchanged and subject to explicit access and retention controls.
- Define retention and deletion periods for logs, test artifacts, queue databases, and backups in coordination with P1-7. Include existing sensitive artifacts and unchanged GoToSocial logs; distinguish diagnostic cleanup from lifecycle-safe deletion of operational state.
- Ensure monitoring does not introduce stable wallet, credential, persona, or cross-persona identifiers.
- Add secret-canary tests and deployment checks for non-GoToSocial logging across success, malformed input, callback failure, upstream failure, restart, and startup-error paths. Verify all retained diagnostic sinks and shared test output; document GoToSocial's unchanged log artifacts as an explicit exception, not a passing secret-free logging assertion.

### P1-6: Define production deployment boundaries

**Scope:** security, operations, backend, privacy

**Status:** Complete as a deployment contract and configuration foundation, not
public deployment approval. [Production deployment boundaries](production-deployment.md)
defines the single-host TLS proxy topology, origin/cookie/CORS/CSRF policy,
service ownership (including shared IdP/worker storage trust), private secret
files, rotation/failure procedures, wallet delivery, request limits and unchanged
GoToSocial log controls. HTTPS origin configuration, proxy-header validation,
secure cookies and private state-file checks have regression coverage. Installed
proxy/TLS/browser acceptance and P1-7/P3-7 gates remain operator prerequisites.

- Replace loopback-only assumptions with a reviewed TLS and origin configuration.
- Define service isolation between issuer, wallet, IdP, worker, and GoToSocial.
- Serve the wallet on a dedicated HTTPS origin, not an Elk or IdP URL path. Restrict API CORS to reviewed wallet origins and endpoints; keep interaction cookies and CSRF protections on the IdP origin.
- Apply a strict wallet CSP, exclude third-party scripts and telemetry, and review dependency delivery and updates. Encryption at rest does not protect against malicious wallet JavaScript; a worker or PWA installation is not a substitute for trusted application delivery.
- Restrict database and key-file permissions and document ownership.
- Define operator-token storage, rotation, failure handling, and least-privilege requirements.
- Review browser cookie settings, proxy behavior, CORS, CSRF, and request limits.
- Specify a supported deployment topology before public exposure. Document access controls and retention for unchanged GoToSocial logs separately from remediated application/proxy logs; the topology must not imply callback-query exposure has been eliminated.

### P1-7: Define backup, restore, and retention policy

**Scope:** operations, security, backend, privacy

**Status:** Complete as a policy and offline authentication restore foundation,
not certification of an installed backup system. The [backup, restore, and
retention policy](backup-restore-retention.md) defines encrypted seven-day recovery
sets, separate passphrase custody, consistent capture, closed restore gates,
GoToSocial token/account reconciliation, and lifetime identity/job tombstones.
`npm run server:restore -- --offline-staging /private/staging/auth.db` atomically
clears all provider artifacts and reopens jobs without changing identities,
account bindings or absolute deadlines. Isolated tests cover snapshot rollback,
interrupted transactions, idempotency and rejected inputs. Operator drills of the
actual backup tool and GoToSocial invalidation remain deployment prerequisites;
automated cleanup/compaction remains P2-6.

- Keep server restore procedures separate from user-controlled encrypted wallet exports in P1-2. Document backup retention, passphrase separation, and the limits of deletion from snapshots or cloud storage.
- Protect backups containing issuer keys, IdP signing keys, cookie keys, private provider state, and bearer-token state.
- Define restore-time invalidation for consumed authorization codes, sessions, grants, and tokens.
- Define cleanup ordering for expired personas, expiration jobs, and provider artifacts.
- Preserve tombstones or minimal expired-persona records long enough to prevent identity reuse and reconcile worker jobs.
- Test crash recovery and restore procedures in an isolated environment.

## P1: Integration And Lifecycle Validation

### P1-8: Complete GoToSocial integration coverage

**Scope:** integration, testing, backend, privacy

**Status:** Partial. The pinned real-server fixture covers two-persona account
mapping, posting, repeat login, timelines, worker enforcement, local status
removal and stream limits. The optional Chromium gate tests the GChat wallet
chain. A separate Elk gate pins Elk v0.15.0 at commit
`fe58a2b52281e80cc275e9016518b54dbf76c515` and tests Mastodon OAuth login,
account mapping, timelines, posting, and token rejection after enforcement
through local TLS. Independent-server federation remains untested. Elk's
callback access-token query behavior is a documented privacy limitation. See
[coverage and limits](gotosocial-integration.md).

- Keep validating two independent personas from one credential.
- Validate repeat login, account mapping, normal OAuth posting, and token rejection after worker enforcement.
- Add remote federation tests against an independent ActivityPub server.
- Test existing streams and requests around persona expiry, documenting expected limits.
- Verify asynchronous cleanup behavior without claiming complete local or remote erasure.
- Validate the custom GChat OIDC interaction UI with graphical and mobile flows, including persona selection, wallet approval, cancellation, expiry, restart invalidation, and unavailable-wallet states.
- Validate Elk against the pinned GoToSocial version as a separate Mastodon-compatible OAuth client, including login, account mapping, timelines, posting, and token rejection after worker enforcement.
- Do not treat successful Elk login as proof that the persona approval flow is safe; test the complete redirect chain and verify non-GoToSocial callback/query logging remediation. Record unchanged GoToSocial callback logging as a known privacy limitation.

### P1-9: Test failure and concurrency boundaries

**Scope:** backend, security, testing, operations

**Status:** Complete for the prototype's single-worker boundary. Process tests
cover issuer/IdP crashes, lost committed registration responses, durable worker
retry and suspension confirmation, SQLite lock timeouts, and cross-process HTTP
code redemption with a synchronized adapter race. Revocation tests preserve
another persona and client across cleanup and database reopening. Second-client
coverage is adapter-level because production configures only GoToSocial. See
[failure and concurrency boundaries](failure-concurrency-boundaries.md) for the
coverage matrix, restart requirements, and limits; this does not establish
active-active IdP or multi-worker deployment support.

- Test issuer, IdP, and worker restarts during registration, login, code redemption, and expiry processing.
- Test lost HTTP responses after successful persona registration.
- Test SQLite contention and worker retry behavior.
- Test concurrent authorization-code redemption across processes.
- Verify another persona and another client remain isolated during revocation and cleanup.

## P2: Product-Ready Wallet And Frontend

### P2-1: Build the web wallet application

**Scope:** frontend, wallet, security, accessibility

**Status:** Complete for the Chromium prototype baseline. The dedicated-origin
wallet supports onboarding, locking, credential requests with operator approval,
validated imports, worker-based BBS registration, independent persona keys,
absolute expiry, encrypted full-wallet and CLI-compatible exports, and restoration.
Real issuer/IdP browser tests cover issuance, registration and fresh-profile restore.
See [web wallet](web-wallet.md) for configuration, operator APIs, acceptance and
failure limits. Cross-browser/mobile-device acceptance remains P2-3; production
review, account reconciliation and lost-key recovery are not implied.

- Use Elk as the planned ActivityPub web-client base for the GoToSocial account surface; do not fork the Mastodon web frontend or make Elk responsible for the GChat OIDC provider interaction.
- Build the wallet as a browser application on its own origin; optional PWA installation must not be required for use.
- Integrate the encrypted IndexedDB vault and user-controlled encrypted exports from P1-2, with onboarding, unlock/lock, backup reminders, file import/export, and restore flows. Use standard file selection/download as the baseline, not mandatory File System Access APIs.
- Let a new user obtain an initial credential entirely through the browser wallet, including requesting issuer approval, handling pending/denied/expired approval states, receiving and validating the issued credential, and storing it in the encrypted vault without CLI commands. Keep eligibility verification and approval with the issuer/operator; never expose operator admin tokens to the wallet or put approval tokens or credentials in URLs or logs.
- Provide credential import and validation.
- Create and manage independent personas with explicit absolute expiration dates.
- Show issuer, credential validity, persona expiry, and GoToSocial account association where known.
- Generate BBS proofs and persona-key signatures in the browser. Separate portable schemas/serialization from Node-only APIs, use browser cryptographic randomness, and validate Web Crypto Ed25519 support against a defined browser baseline.
- Prove browser/server BBS and signature interoperability and CLI/browser encrypted import/export compatibility. Use a vetted browser KDF implementation where Web Crypto lacks support; never substitute algorithms silently. Run expensive crypto in a worker for responsiveness, not as a claimed security boundary.
- Require confirmation before every sensitive operation.
- Support multiple personas without creating a shared disclosed identifier.
- Provide clear states for expired credentials, expired personas, unavailable IdP, restart-invalidated challenges, and lost keys.
- Remove or disable any Elk integrations that transmit telemetry or content to third-party services unless they are explicitly reviewed for the project privacy model.

### P2-2: Establish a browser-wallet integration contract

**Scope:** frontend, wallet, backend, protocol, security

**Status:** Complete for the Chromium prototype baseline. The version 1
[browser wallet contract](browser-wallet-approval.md) specifies strict popup
messages, authenticated client context, two-minute interaction-bound capabilities,
and a top-level POST fallback with no secrets in URLs. A same-origin continuation
preserves Lax interaction cookies and the existing completion checks. Unit, HTTP,
and cross-site Chromium tests cover origin/source/correlation, approval, denial,
replay, missing cookies, concurrent tabs, locked entry and narrow layouts.
Header requirements and POST-history/interruption limits are documented; broader
browser/device acceptance and independent review remain P2-3/P3-7 gates.

- Define an isolated-origin browser handoff using a user-initiated wallet popup and exact-origin messaging, with a reviewed top-level redirect fallback for mobile and blocked popups. Do not require a loopback service, extension, or native deep link.
- Validate message origin, source window, request correlation, action, and expiration; never use wildcard target origins or put secrets in URLs. Review opener isolation headers and mobile navigation behavior.
- Specify request and response schemas, versioning, origin policy, and capability lifetime.
- Bind requests to the exact OIDC interaction and prevent cross-site request abuse. Include authenticated requesting-client context so the wallet can display and approve the actual client, not an untrusted caller-supplied label.
- Define wallet approval UI and denial semantics.
- Test browser isolation, multiple tabs, shared browsers, interrupted requests, and replay attempts.
- Ensure the integration does not become a person-to-personas index or analytics channel.
- Keep the wallet handoff contract independent of Elk's GoToSocial OAuth token flow; Elk must not receive BBS credentials, hidden values, persona proofs, or wallet private keys.

### P2-3: Add frontend component and browser test coverage

**Status:** Partial. Component tests now assert semantic headings/regions, live
status and alert roles, and escaping of untrusted client/error text. Chromium
wallet/IdP flows exercise accessible-name locators, keyboard activation, visible
focus, wrong-passphrase recovery, explicit lock/unlock, encrypted export/restore,
and desktop/375px layouts. Existing vault tests cover migration, interrupted
updates, multi-tab locking/conflicts, tampering, quota failure, persistence
denial, and plaintext/provider-artifact exclusion. See [web wallet](web-wallet.md)
for the automated baseline. Elk keyboard/screen-reader coverage, other browser
engines, physical-mobile KDF performance, and assistive-technology acceptance
remain open.

- Test desktop, mobile, narrow-width, keyboard-only, and screen-reader-relevant flows across the wallet, custom IdP interaction UI, and Elk-based ActivityPub client.
- Test encrypted IndexedDB migration, transaction interruption, multi-tab updates and locking, wrong passphrases, tampering, quota failures, and persistence denial.
- Test storage clearing/profile loss followed by encrypted export restoration, malformed or incompatible imports, duplicate/conflicting records, and expired or pending personas. Verify that plaintext secrets and provider artifacts never enter persisted wallet data or exports.
- Test browser/server crypto and CLI/browser backup interoperability on the supported browser matrix, including mobile KDF performance and unsupported-crypto failure states.
- Test wallet onboarding, persona creation, login approval, cancellation, and expiry.
- Test browser restart, wallet restart, IdP restart, and stale interaction recovery.
- Verify text does not reveal private identifiers or leak another persona's state.
- Test error recovery without requiring users to delete databases or manually clear cookies.
- Pin and document the Elk revision and GoToSocial compatibility level used for the pilot.

## P2: Operational Security And Reliability

### P2-4: Add key and credential lifecycle controls

**Scope:** security, wallet, backend, protocol

- Design issuer key rotation with stable trust configuration and overlap periods.
- Define IdP signing-key rotation and cookie-key rotation without invalidating valid sessions unexpectedly.
- Extend the wallet export/import and backup foundation in P1-2 with passphrase changes and key lifecycle controls. Document that changing a passphrase does not invalidate older backups and authenticated encryption alone cannot detect rollback to an older valid snapshot.
- Design persona-specific key replacement only if the protocol can preserve account security without recovery ambiguity.
- Add auditability without stable cross-persona identifiers.

### P2-5: Improve expiration worker operations

**Scope:** operations, backend, testing

- Add metrics for overdue jobs, retry counts, oldest expiry, API failures, and queue health.
- Ensure metrics cannot correlate personas or expose persona IDs.
- Add worker health checks and operator alerts.
- Define single-worker ownership or introduce a safe lease mechanism for multi-worker deployments.
- Test long outages, backlog recovery, rate limits, and GoToSocial API changes.

### P2-6: Define data cleanup and deletion behavior

**Scope:** backend, privacy, operations, integration

- Specify when expired persona records, OIDC rows, jobs, logs, and backups may be removed.
- Preserve required one-use and reconciliation records until their safety window closes.
- Document that GoToSocial suspension may trigger deletion processing and remote deletion activities.
- Test cleanup idempotency and recovery after partial cleanup.

## P3: Future Identity Features

### P3-1: Persistent personas

**Scope:** product, backend, protocol, security

- Define persistent-account policy separately from temporary personas.
- Decide whether persistent personas require different claims, lifetimes, moderation, and recovery.
- Do not add persistent mode by merely removing expiry checks.
- Revisit GoToSocial account lifecycle, storage, and abuse controls before implementation.

### P3-2: Manual revocation

**Scope:** backend, security, operations, privacy

- Define whether revocation applies to one persona, one credential, an issuer authorization, or a verified person.
- Keep persona-specific revocation separate from person-wide revocation.
- Do not introduce a verified-person-to-personas index without a separate privacy and threat-model review.
- Define behavior for active GoToSocial tokens, OIDC sessions, streams, and federated content.

### P3-3: Credential renewal and private revocation

**Scope:** protocol, wallet, backend, security

- Define renewal without creating a link between old and new credentials.
- Define private revocation or status checking without a stable disclosed credential identifier.
- Evaluate whether the current BBS reference implementation is suitable for the required security properties.
- Obtain independent cryptographic review before changing the credential protocol.

### P3-4: Persona recovery and key rotation

**Scope:** wallet, protocol, security, backend

- Treat recovery as a new authentication and account-control protocol, not a password-reset feature.
- Define recovery authority, evidence, privacy implications, and compromise handling.
- Ensure recovery cannot accidentally expose all personas belonging to one credential holder.
- Do not promise recovery while persona private keys remain the sole authentication factor.

## P3: Research And Security Review

### P3-5: Harden cryptography and dependencies

**Scope:** protocol, security, dependencies

- Review the pinned BBS reference implementation and its upstream security limitations.
- Establish dependency update and vulnerability response procedures.
- Consider a production-grade cryptographic implementation only after compatibility and privacy review.
- Add fuzzing and broader malformed-input testing around protocol boundaries.

### P3-6: Independent privacy and threat-model review

**Scope:** privacy, security, protocol, operations

- Review network metadata, browser state, timing, cookies, writing style, media metadata, and federation correlation.
- Review issuer, wallet, admission, IdP, worker, GoToSocial, proxy, and logging trust boundaries. Explicitly assess residual correlation and credential exposure from unchanged GoToSocial logs, including operator access, retention, and backups.
- Review abuse, Sybil, credential transfer, denial-of-service, operator compromise, and backup restoration scenarios.
- Publish explicit non-goals: this system does not guarantee cryptographic unlinkability or traffic-analysis resistance.

### P3-7: Production readiness gate

**Scope:** all scopes

Before any public or real-user deployment, require:

- Independent cryptographic and privacy review.
- Reviewed TLS, origin, cookie, proxy, and service-isolation configuration.
- Durable transactional storage with tested backup and restore procedures.
- Key rotation, operator-token, and incident-response procedures.
- Verified sensitive-logging remediation outside GoToSocial and privacy-preserving monitoring. Require explicit security/privacy review and acceptance of unchanged GoToSocial logging exposure, with restricted access, defined retention, and documented residual risk; P1-5 completion alone does not establish safe public deployment.
- Tested expiration-worker deployment with alerts and recovery.
- Remote federation, client UX, stream, and cleanup validation appropriate to the deployment.
- Clear user-facing documentation of expiration, deletion, recovery, anonymity limits, and data retention.

## Current Status

The repository currently demonstrates:

- Real BBS issuance and randomized proofs using the pinned reference implementation.
- Manual issuer approval and a local CLI wallet.
- Optional passphrase-encrypted CLI wallet storage and wallet-only backup/restore.
- Independent Ed25519 persona keys and absolute persona expiration.
- Durable issuer, IdP, persona, OIDC, and expiration-worker state.
- OIDC expiry checks for reused account paths and account-scoped artifact invalidation.
- Standard authorization-code OIDC integration with GoToSocial v0.22.3.
- External-worker enforcement of expired GoToSocial access on an eventual basis.
- Deterministic OIDC restart-and-expiry-boundary HTTP acceptance coverage.
- An isolated-origin web wallet with operator-approved browser credential issuance, persona registration, encrypted imports/exports, and explicit sign-in confirmation.
- An isolated-origin browser handoff with popup approval and a top-level POST fallback, without secrets in URLs.
- Unit, HTTP, and isolated GoToSocial integration tests.
- Unchanged GoToSocial logs that retain sensitive OIDC callback query data; P1-5 remediation of repository-owned services and diagnostic capture does not eliminate this exposure.

The project does not yet provide:

- Cross-browser and physical-mobile acceptance of the web wallet beyond the Chromium prototype baseline.
- Remote federation validation.
- Persona recovery, key rotation, renewal, private revocation, persistent personas, or manual revocation.
- Production-grade anonymity, traffic-analysis resistance, or independent security review.
