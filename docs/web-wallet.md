# Web Wallet

The GChat web wallet (`src/wallet-server.ts` / `src/wallet-browser.ts`) is a
standalone browser application served on its own origin. It requires no browser
extension, local daemon, PWA install, File System Access API, or server-hosted
backup account.

> **Role separation:** Elk is the ActivityPub client for GoToSocial—never the wallet
> or the IdP login UI. The wallet runs on a dedicated origin with strict CSP
> (`script-src 'self'; worker-src 'self'`), no third-party assets, no service
> workers, and no telemetry.

## Configuration

Launch the wallet with `npm run wallet:web` and configure matching origins across
the services:

| Variable | Default | Purpose |
| --- | --- | --- |
| `WALLET_ORIGIN` | `http://127.0.0.1:3002` | Public origin of the web wallet (must also be set identically on the issuer and IdP). |
| `IDP_ORIGIN` | `http://127.0.0.1:3000` | GChat IdP origin for persona registration and login handoffs. |
| `ISSUER_ORIGIN` | `http://127.0.0.1:3001` | GChat credential issuer origin. |
| `ISSUER_PUBLIC_KEY` | *(empty)* | Trusted 96-byte base64url BBS public key. Required for credential requests, imports, and persona registration; if omitted, only backup restoration and login approval remain enabled. |

Security boundaries:

- The wallet never learns or replaces `ISSUER_PUBLIC_KEY` from an imported file.
- Browser issuance endpoints on the issuer require the exact `WALLET_ORIGIN` `Origin`
  header; IdP admission endpoints allow `WALLET_ORIGIN` via CORS while keeping
  originless CLI access working. Neither uses cookies.
- Issuer operator endpoints (`/credential-requests`, `/credential-decision`,
  `/approve`) are never exposed via CORS to the wallet.
- Non-loopback deployments require distinct HTTPS origins and the reverse-proxy rules
  in [production-deployment.md](production-deployment.md).

## User workflow

1. **Create or unlock vault:** Choose a passphrase of at least 12 UTF-8 bytes. Vault
   creation checks Web Crypto Ed25519 support up front and requests persistent
   IndexedDB storage (reporting denial as a warning without blocking use).
2. **Request a BBS credential:** Click **Request issuer approval** to obtain a
   short-lived request reference (not a secret bearer token). Share that reference
   with the operator out of band. Click **Check approval** to view `pending`,
   `approved`, `denied`, or `expired` status, then explicitly click **Receive
   credential** once approved.
3. **Register a persona:** Pick a valid credential and an absolute expiration date
   within 7 days, then confirm. Inside the Web Worker, the wallet generates a fresh
   Ed25519 key pair, saves it encrypted in IndexedDB *before* network submission,
   generates a randomized BBS proof, submits registration to the IdP, and verifies
   the returned receipt against the saved key and deadline.
4. **Export encrypted backups:** Export the full wallet using a dedicated backup
   passphrase (standard browser file download). Single-record exports use the CLI's
   encrypted backup schema and can be restored via `npm run wallet -- restore`. Note
   that the UI's export indicator only confirms a file was generated—not that you
   stored it safely or tested restoring it.
5. **Restore or import:** Unlock (or create) a vault and import an encrypted full
   wallet or CLI backup. Every record in the candidate import is validated before
   commit, and conflicts fail closed. Plaintext credential JSON and version-1 CLI
   credential envelopes use a separate, explicitly confirmed import control pinned
   to `ISSUER_PUBLIC_KEY`.
6. **Approve sign-ins:** During OIDC login, review the IdP-verified client ID,
   persona ID, and expiration date, then explicitly approve or deny (see
   [browser-wallet-approval.md](browser-wallet-approval.md)).

The UI surfaces expired credentials, persona deadlines, incomplete registrations,
and unknown metadata. Because OIDC receipts do not contain GoToSocial usernames, the
wallet never guesses or infers a GoToSocial handle.

## Operator approval API

Operators review and decide browser credential requests using the issuer's bearer
token (`ISSUER_ADMIN_TOKEN` or `ISSUER_ADMIN_TOKEN_FILE`):

- **`GET /credential-requests`** — Lists pending and decided request IDs, states,
  and expiration timestamps (never the browser's private request capability token).
- **`POST /credential-decision`** — Body: `{"id": "<REQUEST_ID>", "state": "approved" | "denied"}`.
  Only currently pending requests can be decided.

Operational rules:

- Verify user eligibility out of band and match `id` to the user's request reference
  before approving. Never expose the operator bearer token to the wallet, shell
  history, or logs.
- Browser wallet endpoints (`POST /credential-request`, `/credential-status`,
  `/credential-issue`) keep request tokens in memory and JSON POST bodies only—never
  in URLs or IndexedDB.
- Requests expire 5 minutes after creation (including time to receive an approved
  credential), cap at 1,000 active entries, and reset if the issuer restarts.
  Approved issuance is strictly single-use. The CLI `/approve` + `/issue` endpoints
  remain separate.

## Cryptography and failure boundaries

- **Worker offload:** BBS proof generation/verification, scrypt (`N=32768, r=8, p=1`
  via `@noble/hashes`), AES-256-GCM vault crypto, and registration run in a
  same-origin Web Worker (`src/wallet-worker.ts`). This keeps the UI responsive; it
  is **not** a sandbox against malicious JavaScript on the wallet origin.
- **Portable BBS adapter:** The pinned Microsoft BBS implementation runs unmodified
  in the browser via a minimal esbuild shim (`src/browser-bbs-platform.ts`) that
  supplies UTF-8 helpers and Web Crypto `getRandomValues`, sharing exact wire
  serialization (`src/serialization.ts`) with Node.
- **Browser baseline:** Tested on Playwright Chromium (secure context with Web
  Crypto Ed25519, IndexedDB, and Web Workers). Unsupported browsers fail closed;
  Firefox/Safari and physical mobile KDF benchmarks remain tracked under `P2-3`.
- **Locking & interrupted requests:** Clicking **Lock**, closing/hiding the page, or
  5 minutes of inactivity clears the in-memory `CryptoKey` so in-flight worker tasks
  cannot write into a newly unlocked session.
  - *Lost registration response:* The pre-committed Ed25519 key stays in the vault as
    an incomplete persona, since the server may have committed it; there is no
    receipt-reconciliation API yet.
  - *Lost issuance response:* Consumes the one-use approval; request a fresh
    credential.
  - *Data loss:* Clearing site data, losing the browser profile, or forgetting the
    passphrase permanently destroys local keys unless you have an encrypted backup
    (BBS credentials cannot regenerate independent Ed25519 persona keys).

## Verification

Run `npm run check`, `npm test`, and `npm run test:wallet-browser`:

- **Real-service browser suite (`integration/wallet-application.test.ts`,
  `integration/wallet-browser.test.ts`):** Launches real issuer and IdP processes to
  verify operator-approved issuance, two independent BBS persona registrations,
  1280px and 375px layouts, keyboard-only vault creation, visible focus, wrong
  passphrase recovery, lock/unlock memory clearing, full-wallet and CLI-compatible
  encrypted exports, and restoration into a fresh browser profile.
- **Vault & UI unit suites:** Verify IndexedDB schema migration, ciphertext
  tampering rejection, quota failures, multi-tab revision conflicts, HTML escaping,
  ARIA live regions/roles, and absence of plaintext secrets or OIDC artifacts in
  IndexedDB and exports. Temporary screenshots mask sensitive values and are deleted
  on teardown.
