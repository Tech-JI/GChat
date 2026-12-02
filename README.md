# GChat Anonymous Admission Prototype

A standalone BBS credential issuer, browser and CLI wallets, anonymous admission
verifier, and persona-key OIDC provider for ActivityPub software such as GoToSocial.

See [PLAN.md](PLAN.md) for the protocol and scope, [docs/README.md](docs/README.md)
for the documentation map, and [docs/prototype-baseline.md](docs/prototype-baseline.md)
for verification gates and restart behavior.

> **Research prototype only.** Uses Microsoft's real BBS reference implementation
> pinned to `e43cce1d7c3174889dde33df9a1d2a6ba135bb52` (draft 14, SHAKE-256), not
> mock signatures, and lacks production security hardening. Do not use real
> identity documents or expose this demo publicly. Servers default to loopback;
> [docs/production-deployment.md](docs/production-deployment.md) defines HTTPS
> origins, proxy boundaries, and remaining exposure gates.

## Contents

- [Core concepts and architecture](#core-concepts-and-architecture)
- [Quick start](#quick-start)
- [CLI wallet and manual login](#cli-wallet-and-manual-login)
- [Web wallet and browser approval](#web-wallet-and-browser-approval)
- [Full local browser session (GoToSocial + Elk)](#full-local-browser-session-gotosocial--elk)
- [GoToSocial OIDC configuration](#gotosocial-oidc-configuration)
- [Automated verification and integration tests](#automated-verification-and-integration-tests)
- [Design limits and privacy boundaries](#design-limits-and-privacy-boundaries)
- [Documentation index](#documentation-index)

## Core concepts and architecture

GChat separates **eligibility verification** from **account authentication** using
two distinct credentials:

- **BBS eligibility credential:** Proves that an operator approved an eligible user
  for the current UTC day. It contains no user identifier and is never sent to the
  identity provider (IdP) or GoToSocial.
- **Ed25519 persona key:** Identifies a single locally generated temporary persona.
  The private key stays inside the local CLI wallet file or encrypted browser vault;
  the IdP stores only the public key, a random persona ID, and an immutable UTC
  expiration timestamp (up to 7 days).

One daily BBS credential can register multiple unlinkable personas, each mapping to
an independent GoToSocial account:

```text
operator --admin token--> issuer --BBS credential + public key--> wallet
                                                                    |
       +------------------------------------------------------------+
       | 1. ZK admission proof + fresh Ed25519 public key (registration)
       | 2. Ed25519 signature over bound challenge (login)
       v
      IdP --OIDC code / signed ID token--> GoToSocial <--> ActivityPub client (Elk)
                                                ^
                                                |
                          expiration worker ----+ (admin API suspend-and-delete)
```

### How the four flows work

1. **Credential issuance:** The wallet requests a credential from the issuer. An
   operator verifies eligibility out of band and approves the request (`POST /approve`
   for CLI tokens, or `GET /credential-requests` + `POST /credential-decision` for
   browser requests). The issuer signs four BBS messages (`version`, `eligible`,
   daily UTC `epoch`, and an issuer-generated random `secret`). The issuer never
   learns which personas later use the credential.
2. **Persona registration:** The wallet generates a fresh Ed25519 key pair, picks an
   absolute expiration date within 7 days, requests an IdP registration challenge,
   and submits both a zero-knowledge BBS presentation (disclosing only `version`,
   `eligible`, and today's `epoch`) and an Ed25519 proof-of-possession signature.
   The IdP verifies both, atomically stores `{id, publicKey, expiresAt}` alongside a
   durable expiration job in SQLite, and returns a registration receipt.
3. **GoToSocial OIDC login:** GoToSocial redirects the user to the IdP. Every login
   requires fresh wallet approval—surviving IdP cookies never silently pick a
   persona (`prompt=none` returns `login_required`). The wallet verifies the
   requesting OIDC client and signs a bound login challenge with the chosen persona
   key. `oidc-provider` then issues a standard authorization code and signed ID token
   with a random `sub` and synthetic `<sub>@personas.invalid` address. Elk talks
   only to GoToSocial using normal Mastodon-compatible OAuth.
4. **Persona expiration:** Two separate deadlines apply:
   - **IdP boundary (exact):** At `now >= expiresAt`, the IdP immediately denies new
     logins, code exchanges, session reuse, and `UserInfo` lookups, revoking stored
     OIDC artifacts for that persona.
   - **GoToSocial boundary (eventual):** Existing GoToSocial OAuth tokens stay active
     until the separate [expiration worker](docs/expiration-worker.md) polls the
     durable queue and calls GoToSocial's admin API to suspend (and delete) the
     account.

### Codebase map

| Area | Key files | Role |
| --- | --- | --- |
| **Services & supervision** | `src/issuer-server.ts`, `src/idp-server.ts`, `src/wallet-server.ts`, `src/expiration-worker.ts`, `src/run-service.ts` | Standalone Express/OIDC servers, background worker, and diagnostic log allowlist supervisor (`issuer`, `start`, `wallet:web`, `worker`). |
| **BBS & protocol** | `src/crypto.ts`, `src/protocol.ts`, `src/serialization.ts` | Pinned Microsoft BBS wrapper, `gchat-v2` challenges, daily epochs, Ed25519 signatures, and canonical byte serialization shared by Node and browser. |
| **IdP state & expiry** | `src/personas.ts`, `src/durable.ts`, `src/expiration.ts`, `src/server-restore-cli.ts` | Persona registration/login checks, durable BBS/OIDC keys, SQLite `oidc-provider` adapter + expiration queue, and offline backup restore invalidation. |
| **CLI wallet** | `src/wallet-cli.ts`, `src/wallet.ts`, `src/private-file.ts` | Local issuance, proof generation, challenge signing, scrypt/AES-256-GCM file encryption, migration, backups, and `0600` file safety checks. |
| **Web wallet & handoff** | `src/browser-vault.ts`, `src/wallet-browser.ts`, `src/wallet-worker.ts`, `src/browser-approval.ts`, `src/wallet-handoff.ts` | Encrypted IndexedDB vault, Web Worker BBS/Ed25519 crypto, and isolated-origin popup / top-level POST login approval. |
| **UI & HTTP helpers** | `src/interaction-ui.ts`, `src/interaction-browser.js`, `src/http.ts`, `src/diagnostics.ts`, `src/runtime-logging.ts` | Same-origin IdP interaction pages, strict CSP/CORS/Origin helpers, and secret-free event logging. |

## Quick start

Requires **Node.js 22.13+** and npm (Node 24 recommended; TypeScript 5.6 is pinned
for upstream BBS source compatibility).

```sh
npm ci --ignore-scripts --allow-remote=all --cache .local/npm-cache
npm run check
npm test
npm run demo
```

`npm run demo` starts the issuer and IdP as separate loopback processes (defaulting
to ports `3001` and `3000`) and writes local secrets and paths to `.local/demo.json`
(mode `0600`, gitignored).

- **Normal restarts** reuse issuer keys, IdP signing/cookie keys, personas, OIDC
  state, and expiration jobs under `.local/`. Short-lived challenges, wallet
  handoffs, and pending operator approvals live only in memory and reset on restart.
- **Destructive reset:** Run `npm run demo -- --reset` to wipe `.local/` and start
  fresh.
- **Custom callback:** Set `GTS_REDIRECT_URI` before launching `npm run demo` to
  register a specific GoToSocial `/auth/callback` URL.

## CLI wallet and manual login

In the prototype, an operator verifies user eligibility outside the system and
authorizes issuance with the issuer's bearer `adminToken`.

> **Secret hygiene:** Disable shell tracing (`set +x`) before handling tokens, and
> pass approval tokens or challenges via files or stdin (`-`)—never on the command
> line.

### 1. Issue a credential and register two personas

With `npm run demo` running in another terminal:

```sh
set +x
ISSUER=$(jq -r .issuerOrigin .local/demo.json)
IDP=$(jq -r .idpOrigin .local/demo.json)
KEY=$(jq -r .issuerKey .local/demo.json)

# Operator approves a one-use token and pipes it to the CLI wallet
jq -r '"Authorization: Bearer " + .adminToken' .local/demo.json |
  curl -fsS -X POST "$ISSUER/approve" -H @- |
  jq -er .token |
  npm run wallet -- issue \
    --file .local/credential.json \
    --issuer "$ISSUER" \
    --issuer-key "$KEY" \
    --token-file -

# Register two unlinkable temporary personas (mandatory UTC expiry <= 7 days)
EXPIRES_AT=$(node -e 'console.log(new Date(Date.now() + 3600000).toISOString())')
npm run wallet -- create --file .local/alice.json --credential .local/credential.json --idp "$IDP" --expires-at "$EXPIRES_AT"
npm run wallet -- create --file .local/bob.json --credential .local/credential.json --idp "$IDP" --expires-at "$EXPIRES_AT"
```

### 2. Inspect, encrypt, and back up local records

```sh
npm run wallet -- --help
npm run wallet -- inspect --file .local/credential.json
npm run wallet -- inspect --file .local/alice.json
npm run wallet -- list --directory .local/wallet
```

- `inspect` and `list` display only safe metadata (issuer, audience, persona ID,
  expiration, file path)—never secret values, signatures, or private keys. Use a
  dedicated wallet directory for `list` (it scans direct `.json` files, skips
  `.persona.json` receipt sidecars, and exits nonzero on invalid files).
- Wallet files are created with mode `0600` and refuse to overwrite existing files;
  imported files must be owned regular `0600` files (no symlinks).
- CLI storage is plaintext unless `--passphrase-file PATH` is passed to encrypt new
  files and backups with scrypt (`N=32768, r=8, p=1`) and AES-256-GCM. See
  [docs/wallet-storage.md](docs/wallet-storage.md) for migration, encryption, and
  offline restore details.

### 3. Sign a CLI diagnostic login challenge

If signing in without the web wallet, expand **CLI diagnostics** on the IdP login
page, enter your persona ID, save the displayed challenge to a `0600` file (or pipe
it via stdin), and paste the resulting signature into the form:

```sh
npm run wallet -- sign --file .local/alice.json --challenge-file .local/challenge.txt
```

## Web wallet and browser approval

The web wallet runs on its own origin (`http://127.0.0.1:3002` by default), isolated
from both the IdP interaction page and Elk/GoToSocial. It supports:

- Browser-based credential requests (with out-of-band operator approval via
  `/credential-requests` and `/credential-decision`)
- Worker-backed BBS proof generation and independent persona registration
- Encrypted IndexedDB storage (`src/browser-vault.ts`) with scrypt + Web Crypto
  AES-256-GCM, 5-minute inactivity auto-lock, and multi-tab revision checks
- Encrypted full-wallet and single-record CLI-compatible imports/exports
- Explicit OIDC sign-in approval via a popup window (`postMessage`) or same-tab
  POST fallback (**Continue in this tab**) with zero secrets in URLs

Start the web wallet alongside the demo:

```sh
IDP_ORIGIN="$(jq -r .idpOrigin .local/demo.json)" \
  ISSUER_ORIGIN="$(jq -r .issuerOrigin .local/demo.json)" \
  ISSUER_PUBLIC_KEY="$(jq -r .issuerKey .local/demo.json)" \
  WALLET_ORIGIN=http://127.0.0.1:3002 npm run wallet:web
```

See [docs/web-wallet.md](docs/web-wallet.md) for the user and operator workflows
and [docs/browser-wallet-approval.md](docs/browser-wallet-approval.md) for the
handoff protocol and security headers.

## Full local browser session (GoToSocial + Elk)

To run GoToSocial, Elk, GChat, and the web wallet interactively on your machine
until you stop them (rather than running the self-terminating test suite), follow
the steps below.

> **Local test use only.** Requires Linux x64, Node 24, npm, `tar`, OpenSSL, `jq`,
> `caddy`, `mkcert`, and a current Chromium-based browser with Web Crypto Ed25519
> support. Everything runs on loopback on the same host:
>
> | Service | Internal listener | Browser-facing URL |
> | --- | --- | --- |
> | GChat IdP | `127.0.0.1:3000` (or saved port) | `http://127.0.0.1:3000` |
> | GChat Issuer | `127.0.0.1:3001` (or saved port) | *(API only)* |
> | GChat Web Wallet | `127.0.0.1:3002` | `http://127.0.0.1:3002` |
> | GoToSocial | `127.0.0.1:8080` | `https://127.0.0.1:8443` (via Caddy) |
> | Elk | `127.0.0.1:5314` | `https://127.0.0.1:8843` (via Caddy) |

### 1. Install pinned binaries and local TLS certificates

From the repository root (first Elk build takes several minutes and needs GitHub,
Codeberg, and npm access):

```sh
npm ci --ignore-scripts --allow-remote=all --cache .local/npm-cache
node --import tsx --input-type=module -e 'import { installGoToSocial } from "./integration/gotosocial-release.ts"; await installGoToSocial();'
node --import tsx --input-type=module -e 'import { prepareElk } from "./integration/elk-release.ts"; await prepareElk();'
umask 077
mkdir -p .local/browser-session/storage
mkcert -install
mkcert -cert-file .local/browser-session/cert.pem -key-file .local/browser-session/key.pem 127.0.0.1 localhost
```

Restart your browser after `mkcert -install` so it trusts the local development CA.
Never share the CA private key or disable TLS verification.

### 2. Start GChat and the web wallet

Stop any running demo first (do not pass `--reset`).

**Terminal 1 — GChat issuer & IdP:**

```sh
GTS_REDIRECT_URI=https://127.0.0.1:8443/auth/callback npm run demo
```

Wait for `idp_ready`, then launch the wallet.

**Terminal 2 — Web wallet:**

```sh
IDP_ORIGIN="$(jq -r .idpOrigin .local/demo.json)" \
  ISSUER_ORIGIN="$(jq -r .issuerOrigin .local/demo.json)" \
  ISSUER_PUBLIC_KEY="$(jq -r .issuerKey .local/demo.json)" \
  WALLET_ORIGIN=http://127.0.0.1:3002 npm run wallet:web
```

### 3. Configure and start GoToSocial

Generate `.local/browser-session/gotosocial.json` (mode `0600`) from the demo's
client secret:

```sh
node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const demo = JSON.parse(readFileSync('.local/demo.json', 'utf8'));
const config = {
  host: '127.0.0.1:8443', protocol: 'https',
  'bind-address': '127.0.0.1', port: 8080,
  'db-type': 'sqlite', 'db-address': resolve('.local/browser-session/gotosocial.db'),
  'storage-local-base-path': resolve('.local/browser-session/storage'),
  'web-template-base-dir': resolve('.local/gotosocial-0.22.3/web/template'),
  'web-asset-base-dir': resolve('.local/gotosocial-0.22.3/web/assets'),
  'oidc-enabled': true, 'oidc-idp-name': 'Local personas',
  'oidc-issuer': demo.idpOrigin, 'oidc-client-id': 'gotosocial',
  'oidc-client-secret': demo.clientSecret,
  'oidc-scopes': ['openid', 'email', 'profile'],
  'oidc-link-existing': false, 'oidc-skip-verification': false,
  'accounts-registration-open': false,
  'http-client': { 'allow-ips': ['127.0.0.1/32'] },
};
writeFileSync('.local/browser-session/gotosocial.json',
  JSON.stringify(config, null, 2), { mode: 0o600 });
NODE
```

**Terminal 3 — GoToSocial:**

```sh
umask 077
.local/gotosocial-0.22.3/gotosocial \
  --config-path .local/browser-session/gotosocial.json server start \
  >> .local/browser-session/gotosocial.log 2>&1
```

> GoToSocial's raw logs include OAuth callback query strings. Keep `gotosocial.log`
> private and delete it within 24 hours after your session.

### 4. Start Elk and Caddy HTTPS proxies

**Terminal 4 — Elk:**

```sh
umask 077
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" \
  NUXT_STORAGE_DRIVER=memory NUXT_TELEMETRY_DISABLED=1 \
  HOST=127.0.0.1 PORT=5314 \
  node .local/elk-0.15.0/.output/server/index.mjs \
  >> .local/browser-session/elk.log 2>&1
```

Write `.local/browser-session/Caddyfile` (access logging intentionally omitted):

```caddyfile
{
    admin off
    auto_https off
}
https://127.0.0.1:8443 {
    bind 127.0.0.1
    tls .local/browser-session/cert.pem .local/browser-session/key.pem
    reverse_proxy 127.0.0.1:8080
}
https://127.0.0.1:8843 {
    bind 127.0.0.1
    tls .local/browser-session/cert.pem .local/browser-session/key.pem
    reverse_proxy 127.0.0.1:5314
}
```

**Terminal 5 — Caddy:**

```sh
caddy run --config .local/browser-session/Caddyfile --adapter caddyfile
```

Verify that both `https://127.0.0.1:8443/api/v1/instance` and `https://127.0.0.1:8843`
load in your browser without TLS warnings before signing in.

### 5. Issue a browser credential, create a persona, and sign in

1. Open `http://127.0.0.1:3002` and create a wallet vault with a strong passphrase
   (12+ UTF-8 bytes).
2. Click **Request issuer approval** and note the displayed request reference.
3. In another terminal, list pending requests and approve yours using the operator
   API (requests expire after 5 minutes):

   ```sh
   set +x
   ISSUER=$(jq -r .issuerOrigin .local/demo.json)
   jq -r '"Authorization: Bearer " + .adminToken' .local/demo.json |
     curl -fsS "$ISSUER/credential-requests" -H @- | jq .

   REQUEST_ID='paste-the-wallet-request-reference-here'
   DECISION=approved  # or denied
   jq -r '"Authorization: Bearer " + .adminToken' .local/demo.json |
     curl -fsS -X POST "$ISSUER/credential-decision" \
       -H @- -H 'Content-Type: application/json' \
       --data "$(jq -nc --arg id "$REQUEST_ID" --arg state "$DECISION" '{id: $id, state: $state}')"
   ```

4. In the wallet, click **Check approval**, then **Receive credential**.
5. Pick an expiration within 7 days, create a persona, and export an encrypted
   full-wallet backup (with a separate backup passphrase).
6. Open `https://127.0.0.1:8843` (Elk), click Sign In, enter `127.0.0.1:8443` as
   the server, choose **Local personas** on GoToSocial, click **Open wallet** (or
   **Continue in this tab**), unlock your vault, approve the persona, and finish
   GoToSocial username selection and OAuth consent.

**Stopping & restarting:** Stop services with `Ctrl+C` and restart via steps 2–4
(keep GoToSocial's host/ports unchanged once its DB exists). Note that this manual
session does **not** start the [expiration worker](docs/expiration-worker.md), so
expired personas will be blocked at the IdP while existing Elk/GoToSocial tokens
remain active until a worker runs.

## GoToSocial OIDC configuration

For a local host-based GoToSocial v0.22.3 instance (not inside an isolated container
network where `127.0.0.1` points to the container):

```yaml
oidc-enabled: true
oidc-idp-name: "Local persona prototype"
oidc-issuer: "http://127.0.0.1:3000" # idpOrigin from .local/demo.json
oidc-client-id: "gotosocial"
oidc-client-secret: "REPLACE_WITH_clientSecret_FROM_demo.json"
oidc-scopes: ["openid", "email", "profile"]
oidc-skip-verification: false
oidc-link-existing: false
```

Key integration details (full findings in [docs/gotosocial-integration.md](docs/gotosocial-integration.md)):

- **ID token claims:** GoToSocial reads `email` from the signed ID token rather than
  `UserInfo`, so the IdP sets `conformIdTokenClaims: false` while keeping full token
  signature, audience, state, and nonce validation enabled.
- **Synthetic `.invalid` emails:** Each persona receives `<sub>@personas.invalid`
  with `email_verified: false`. Unmodified GoToSocial v0.22.3 treats OIDC-provisioned
  emails as confirmed (`confirmed_at` set) without SMTP or mailbox confirmation.
  Email notifications and password resets cannot be delivered to these addresses.
- **Single-client consent:** The IdP automatically grants `openid email profile`
  only to its single preconfigured `gotosocial` client.

## Automated verification and integration tests

| Command | What it verifies |
| --- | --- |
| `npm run check` | TypeScript strict type-checking across `src/`, `test/`, and `integration/`. |
| `npm test` | Real BBS crypto negative tests, durable keys/personas, SQLite contention/crashes, offline server restore, secret-free logging allowlists, and deterministic OIDC expiry/restart HTTP matrices. |
| `npm run test:wallet-browser` | Playwright Chromium tests for the bundled web wallet, IndexedDB vault, popup and cross-site top-level POST approvals, keyboard accessibility, and 375px/1280px layouts. |
| `npm run test:gotosocial` | Downloads & SHA-256-verifies GoToSocial v0.22.3 (Linux x64), provisions two personas from one credential, verifies repeat logins, posts via OAuth, inspects SQLite read-only, restarts services, and verifies eventual worker suspension + token rejection. |
| `npm run test:gotosocial-browser` | Runs the real GoToSocial integration fixture driven through Playwright Chromium and the GChat web wallet UI (~2 minutes). |
| `npm run test:gotosocial-elk` | Builds pinned Elk v0.15.0 (`fe58a2b5...`) over local HTTPS proxies and verifies end-to-end Mastodon OAuth sign-in, timelines, posting, and post-expiry token rejection. |

> **Artifact cleanup:** Integration runs write `.local/gts-integration-*` directories
> containing client secrets and raw GoToSocial OAuth callback logs. Keep them private
> and delete completed runs within 24 hours per
> [docs/sensitive-logging.md](docs/sensitive-logging.md). Never collect wallet CLI
> stdout or upload raw failing test logs to shared CI.

## Design limits and privacy boundaries

- **Temporary personas only:** Every persona requires a fixed UTC expiration within
  7 days (`gchat-v2` binds `personaExpiresAt` into both registration proofs).
  Persistent personas, expiry extension, manual revocation, key rotation, credential
  renewal, private credential revocation, and anonymous per-person quotas are not
  implemented.
- **No key or receipt recovery:** Lost wallet passphrases or persona private keys
  cannot be recovered. A credential expires at the next UTC day boundary (gating new
  admissions only) and is transferable if copied. If a network drop loses the HTTP
  response after `POST /admission/register` commits on the server, the wallet keeps
  the pending private key (marked incomplete in `inspect`/`list`), and there is no
  receipt-reconciliation endpoint yet.
- **Backup restore != restart:** Restoring an older server SQLite backup can replay
  consumed authorization codes or revoked sessions unless cleaned offline first with
  `npm run server:restore -- --offline-staging /private/staging/auth.db` under the
  [backup & restore runbook](docs/backup-restore-retention.md).
- **Network and metadata correlation:** Cryptographic unlinkability between BBS
  proofs does **not** hide IP addresses, browser cookies, timing, writing style,
  media metadata, or shared browser profiles. Unmodified GoToSocial v0.22.3 logs OIDC
  callback codes/state at `info` level, and Elk v0.15.0 passes its OAuth token on
  its local `/signin/callback` query string.

## Documentation index

Start with [docs/README.md](docs/README.md) for a guided overview of all design,
wallet, testing, and operations documents:

- **Architecture & roadmap:** [PLAN.md](PLAN.md) · [docs/development-roadmap.md](docs/development-roadmap.md) · [docs/prototype-baseline.md](docs/prototype-baseline.md)
- **Wallets & browser UX:** [docs/web-wallet.md](docs/web-wallet.md) · [docs/browser-wallet-approval.md](docs/browser-wallet-approval.md) · [docs/wallet-storage.md](docs/wallet-storage.md)
- **Lifecycle, reliability & GoToSocial:** [docs/gotosocial-integration.md](docs/gotosocial-integration.md) · [docs/expiration-worker.md](docs/expiration-worker.md) · [docs/oidc-expiry-boundary-plan.md](docs/oidc-expiry-boundary-plan.md) · [docs/durable-authentication-plan.md](docs/durable-authentication-plan.md) · [docs/failure-concurrency-boundaries.md](docs/failure-concurrency-boundaries.md)
- **Security & operations:** [docs/production-deployment.md](docs/production-deployment.md) · [docs/backup-restore-retention.md](docs/backup-restore-retention.md) · [docs/sensitive-logging.md](docs/sensitive-logging.md)
