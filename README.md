# GChat anonymous admission prototype

A standalone BBS credential issuer, local CLI wallet, anonymous admission verifier,
and persona-key OIDC provider for ActivityPub software such as GoToSocial.
See [PLAN.md](PLAN.md) for the architecture and delivery plan, and the
[prototype baseline](docs/prototype-baseline.md) for verification gates, restart
and restore safety, and provider-artifact retention.

**Research prototype only.** Uses Microsoft's real BBS reference implementation,
pinned to `e43cce1d7c3174889dde33df9a1d2a6ba135bb52` (draft 14), not mock signatures.
Do not use real identity documents or expose this demo publicly. Servers default
to loopback; the [production deployment contract](docs/production-deployment.md)
defines HTTPS origins, private proxy upstreams and the remaining exposure gates.
Issuer keys, persona records, OIDC keys, provider state, and
expiration jobs are durable under `.local/`. Short-lived challenges and pending
manual issuance approvals intentionally reset on restart.

## Contents

- [Run](#run)
- [Manual verification and wallet](#manual-verification-and-wallet)
- [Browser approval wallet](#browser-approval-wallet)
- [GoToSocial configuration](#gotosocial-configuration)
- [Integration test](#repeat-the-gotosocial-integration-test)
- [Boundaries and tests](#boundaries-and-tests)
- [Security and operations documents](#security-and-operations-documents)

## Run

Requires Node.js 22.13+ and npm (Node 24 recommended for the SQLite integration
inspection). TypeScript 5.6 is pinned for upstream source
compatibility; the upstream unused Babel import needs its type dependency.

```sh
npm ci --ignore-scripts --allow-remote=all --cache .local/npm-cache
npm run check
npm test
npm run demo
```

The launcher selects available ports starting at 3000/3001. Configuration and
local-only secrets are written to `.local/demo.json` (mode 0600, gitignored).
The issuer and IdP run as separate processes. The IdP receives only the issuer's
public key. Normal restarts reuse issuer keys, IdP keys, client configuration,
personas, OIDC records, and the authentication database. In-flight challenges and
manual approval tokens are deliberately invalidated. Use `npm run demo -- --reset`
for an explicit destructive reset; it removes `.local/`. Set `GTS_REDIRECT_URI`
before the first launch to change the registered callback.

## Manual verification and wallet

The manual approval endpoint is the prototype verification method. An operator
must verify eligibility outside this system before approving. Possession of the
admin token authorizes approvals; this is not a third-party identity integration.
The following commands require `jq` and use the demo configuration. Disable shell
tracing (`set +x`) before handling secrets. Approval tokens are piped to the wallet,
never supplied as command arguments:

```sh
set +x
ISSUER=$(jq -r .issuerOrigin .local/demo.json)
IDP=$(jq -r .idpOrigin .local/demo.json)
KEY=$(jq -r .issuerKey .local/demo.json)
jq -r '"Authorization: Bearer " + .adminToken' .local/demo.json |
  curl -fsS -X POST "$ISSUER/approve" -H @- |
  jq -er .token |
  npm run wallet -- issue --file .local/credential.json --issuer "$ISSUER" --issuer-key "$KEY" --token-file -
EXPIRES_AT=$(node -e 'console.log(new Date(Date.now() + 3600000).toISOString())')
npm run wallet -- create --file .local/alice.json --credential .local/credential.json --idp "$IDP" --expires-at "$EXPIRES_AT"
npm run wallet -- create --file .local/bob.json --credential .local/credential.json --idp "$IDP" --expires-at "$EXPIRES_AT"
```

Each create command prints a distinct persona ID. For command help and safe local
metadata inspection:

```sh
npm run wallet -- --help
npm run wallet -- inspect --file .local/credential.json
npm run wallet -- inspect --file .local/alice.json
npm run wallet -- list --directory .local/wallet
```

Use a dedicated wallet directory for listing: it scans direct `.json` children,
excludes receipt sidecars, and reports invalid entries with a nonzero exit status.
Inspection shows issuer, audience, expiration, persona ID where applicable, and
absolute storage paths, never credential secrets, signatures, or private keys.
Expired records remain inspectable but cannot be used for admission or login.
Legacy unversioned files are validated and remain readable; their issuer metadata
is reported as unknown. New files use typed version 1 storage envelopes; unknown
versions fail closed. See [wallet storage and backups](docs/wallet-storage.md) for
schemas, migration, encryption, and restore procedures.

The wallet stores independent
Ed25519 keys and receipts with mode 0600 and refuses overwrites. Imported files
must be owned regular files with no group/other permissions; symlinks are rejected.
Use `chmod 600 PATH` for an intentionally imported file after checking ownership.
Malformed credentials, keys, receipts, and challenges fail closed without dumping
input values or stack traces. Storage is plaintext by default for the CLI; use
`--passphrase-file PATH` to unlock encrypted inputs and encrypt new CLI files with
scrypt and AES-256-GCM. The browser vault below is always encrypted. `migrate`,
`backup`, and `restore` write to unused paths; backups exclude provider state and
one-use artifacts. Protect the local device and keep passphrases separate from
backups. The CLI generates
BBS proofs locally; credentials and hidden values are never sent to the IdP.
Admission challenges bind audience, nonce, challenge expiry, action, key, and the
absolute account expiration date.

### Browser approval wallet

The IdP now offers **Open wallet** for isolated-origin browser approval. Run
`npm run wallet:web` to serve the wallet at `http://127.0.0.1:3002`. Import a
CLI-encrypted persona backup containing its receipt, then explicitly approve the
selected persona and expiration. See [browser wallet approval](docs/browser-wallet-approval.md)
for setup, the handoff contract, security boundaries, and verification limits.
CLI copy/paste signing remains available under **CLI diagnostics**.

### Browser vault foundation

`src/browser-vault.ts` provides the storage layer for the dedicated wallet
origin. It creates an IndexedDB database containing one encrypted version-1 vault
envelope. The envelope uses scrypt N=32768, r=8, p=1 and Web Crypto AES-256-GCM;
all credentials, hidden values, persona private keys, receipts, and identifying
metadata are inside the authenticated ciphertext. The passphrase and derived
`CryptoKey` are held only in memory, with explicit `lock()` and a five-minute
inactivity timeout by default. The browser never uses localStorage, cookies, or
caches for wallet records.

Vault updates use an IndexedDB read/write transaction with a revision check, so a
stale tab cannot overwrite a newer tab. Persona keys can be committed without a
receipt before registration; a matching receipt may complete that pending record,
while conflicting changes are rejected. Import validation occurs before commit,
including CLI version-1 encrypted envelopes, BBS credential verification supplied
by the caller, Ed25519 key-pair validation, receipt matching, duplicate detection,
and rejection of provider or consumed-artifact records. `exportFile()` produces a
separately passphrase-encrypted version-1 full-wallet collection; its change marker
only records an export operation, not that a download was saved or tested.

The foundation exposes `BrowserVault.persistence()` for the browser persistence
request and `benchmarkKdf()` for device-specific measurement. Persistence denial,
profile clearing, quota exhaustion, lost passphrases, and lost browser profiles
remain destructive conditions. The minimal approval UI integrates vault creation,
unlock/lock, and encrypted persona-backup import. Full onboarding, export controls,
credential management, and browser registration remain P2-1/P2-2 work.

All accounts are temporary for now. `--expires-at` is required: supply a UTC ISO
timestamp such as `2027-01-01T12:00:00.000Z`, in the future and within seven days
(the existing prototype maximum). There is no persistent mode or manual account
revocation endpoint. Persistent accounts and manual revocation are future work.

The API requires `personaExpiresAt` as Unix milliseconds on registration. Protocol
`gchat-v2` binds this timestamp into both proofs; old lifetime-based challenges
are incompatible. The stored receipt's `expiresAt` is exactly the requested date,
not a duration recalculated at registration. Login and claim retrieval fail at or
after that instant, including a login challenge issued before expiration.
The wallet displays the date and refuses to sign expired-persona login requests.

IdP login expires immediately. Existing GoToSocial access is expired by the
optional [external worker](docs/expiration-worker.md), which must be configured
and running. It uses a durable queue and GoToSocial's admin suspension API, without
a GoToSocial patch. **Suspension also invokes account deletion**, so running the
worker requires explicit `suspend-and-delete` acknowledgment. API tests confirm
that old tokens cannot authenticate or post after suspension. Enforcement is
eventual: downtime, retries, and GoToSocial processing can delay it past the date.
Without the worker, existing application tokens remain usable. Account expiry is
distinct from the credential's daily admission epoch.

## GoToSocial configuration

On a local GoToSocial deployment reachable by the same browser and host:

```yaml
oidc-enabled: true
oidc-idp-name: "Local persona prototype"
oidc-issuer: "http://127.0.0.1:3000" # use idpOrigin from demo.json
oidc-client-id: "gotosocial"
oidc-client-secret: "REPLACE_WITH_clientSecret_FROM_demo.json"
oidc-scopes: ["openid", "email", "profile"]
oidc-skip-verification: false
oidc-link-existing: false
```

Register the exact GoToSocial `/auth/callback` URL using `GTS_REDIRECT_URI` when
starting the demo. Loopback inside a container refers to that container, so the
current demo assumes both services run on the host; it is not a Docker deployment.

Start normal GoToSocial login. At the persona IdP, enter the persona ID. Sign the
base64url challenge displayed on the next screen using the local wallet:

Save the displayed challenge in a private file (mode 0600), using an editor rather
than pasting it into a shell command. JSON challenge files are also accepted.

```sh
npm run wallet -- sign --file .local/alice.json --challenge-file .local/challenge.txt
```

Alternatively, pipe the challenge from a trusted local source using
`--challenge-file -`. `--token` and `--challenge` argument inputs are deliberately
unsupported. Do not enable shell tracing, session recording, or output logging
while handling approvals or signatures. Signing intentionally prints the signature
for the login form; this is sensitive, short-lived authentication material.

Paste the signature into the login form. The wallet validates audience, key,
persona, action, and expiry. The server binds the signature to the OIDC interaction
cookie. The IdP automatically grants its single preconfigured GoToSocial client
only `openid email profile`; it is not a general multi-client consent service.
GoToSocial chooses its own account username and retains its normal client OAuth
and ActivityPub behavior. ID tokens are signed by `oidc-provider`. Profile/email
claims are included in ID tokens because GoToSocial does not fetch them from
UserInfo during login; signature and other token validation remain enabled.

Each persona has an independent random subject and synthetic
`<subject>@personas.invalid` email, explicitly unverified. These addresses are
non-deliverable, not real mailboxes. **Provisioning and repeat login have been
validated against unmodified GoToSocial v0.22.3**, with ordinary OAuth posting and
retrieval for two personas created from one credential. GoToSocial internally
marks OIDC emails as confirmed even though our signed claim says
`email_verified: false`. No mailbox confirmation was required and no SMTP server
was configured. Notification delivery and password recovery via these addresses
are not supported. Automatic suspension and old-token rejection are tested;
complete deletion, existing streams, and remote federation are not.
See [the integration report](docs/gotosocial-integration.md) for privacy findings.
Do not disable token validation to work around provisioning problems.

## Repeat the GoToSocial integration test

```sh
npm run test:gotosocial
```

On Linux x64 this downloads the pinned v0.22.3 release archive, verifies a committed
SHA-256, and extracts it into `.local/`. It launches an isolated issuer, IdP, and
GoToSocial on available loopback ports, creates two personas, provisions accounts,
reauthenticates with fresh cookie jars, and publishes/retrieves posts through
GoToSocial's OAuth API. It reads GoToSocial's SQLite database without modifying it
to check account mappings and absence of credential material. It then promotes a
fixture operator using GoToSocial's CLI and tests the expiration worker against
an existing token, including fresh worker processes to verify durable recovery.
All test-owned services are stopped afterward; an existing demo is not touched.

Each run prints its `.local/gts-integration-*` directory containing `report.json`,
logs, configuration, and the isolated database. These are sensitive test artifacts:
configuration contains client secrets and info logs include OAuth callback codes
and state. Keep them private and delete completed runs within 24 hours. See the
[sensitive logging policy](docs/sensitive-logging.md) for retention, deployment
checks, and the explicit unchanged-GoToSocial exception. The standard service
scripts supervise output through a fixed-event allowlist; raw dependency errors
are not a supported diagnostic interface. Do not collect wallet CLI stdout or
upload raw failing test output.
The integration test uses closed ordinary registration, OIDC verification enabled,
email linking disabled, and an explicit loopback HTTP-client allowlist. This is a
local fixture, not a public deployment configuration.

## Boundaries and tests

- `src/crypto.ts`: fixed four-message BBS schema, one hidden random value; only
  schema version, eligibility, and current daily epoch are disclosed.
- `src/issuer-server.ts`: admin-authenticated, five-minute one-use manual approvals.
- `src/personas.ts`: bounded challenge storage over durable persona records, key possession,
  independent persona identities, and absolute lifetime enforcement; no credential/person index.
- `src/durable.ts`: versioned, fail-closed issuer and IdP key stores.
- `src/idp-server.ts`: OIDC via an established provider library, not custom JWT/OAuth.
- `src/wallet-cli.ts`: local issuance, proof creation, independent keys, login signing.
- `src/expiration.ts`: durable expiration queue and GoToSocial API adapter.
- `src/expiration-worker.ts`: external scheduled suspension worker with retries.
- `test/`: real crypto negative tests and full HTTP/OIDC authorization-code flow,
  including ID-token signature/claims, userinfo, and code replay rejection.

Credentials expire at the next UTC day boundary; this gates new admission only.
They are transferable if copied. Renewal, recovery, key rotation, private credential
revocation, and anonymous quotas are not implemented. Persona and OIDC state are
minimal durable prototype state, not persistent user accounts. Lost persona keys
cannot be recovered. Existing in-flight challenges and operator approvals are
intentionally invalid after restart. Registration commits the persona and its
expiration job atomically, but a lost HTTP response can still leave a committed
persona; no retry/reconciliation receipt is implemented. The wallet retains the
private key before submitting registration and reports an unknown outcome if the
response or receipt save fails. `inspect`/`list` mark keys without receipts as
incomplete. Keep these keys; do not overwrite them or assume a retry can recover
the account. Lost keys cannot be recovered, and a retained key alone does not
recover a missing receipt. Database backups contain
bearer-token/provider state; recovery sets also contain private keys. Follow the
[server backup, restore, and retention policy](docs/backup-restore-retention.md)
for encrypted capture, offline provider invalidation and worker reconciliation.
`npm run server:restore -- --offline-staging /private/staging/auth.db` prepares an
isolated restored authentication DB; it does not revoke GoToSocial tokens or
replace the runbook's closed-traffic acceptance gates.

Neither cryptographic unlinkability nor separate services hide IP addresses,
browser cookies, timing, writing style, media metadata, or a shared device.
The admission service must not add analytics, credential hashes, or a shared
wallet identifier. This local demo does not offer traffic-analysis resistance.

## Security and operations documents

- [Wallet storage, encryption, migration, and backups](docs/wallet-storage.md)
- [Browser wallet approval flow](docs/browser-wallet-approval.md)
- [GoToSocial integration findings](docs/gotosocial-integration.md)
- [Expiration worker](docs/expiration-worker.md)
- [Backup, restore, and retention](docs/backup-restore-retention.md)
- [Sensitive logging policy](docs/sensitive-logging.md)
- [Production deployment contract](docs/production-deployment.md)
- [Development roadmap](docs/development-roadmap.md)

Production requires the gates in PLAN.md, including hardened cryptography,
transactional persistence, origin/TLS deployment review, privacy-preserving
operations, recovery, and monitored expiration-worker deployment.
