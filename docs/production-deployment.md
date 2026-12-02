# Production Deployment Contract

> **Scope warning:** Milestone `P1-6` defines the required deployment topology and
> configuration boundaries—it is **not** authorization to expose this research
> prototype publicly. Before any real-user pilot, you must also complete the
> [backup & restore drills (`P1-7`)](backup-restore-retention.md) and the
> independent cryptographic, privacy, and security gates (`P3-7` in
> [development-roadmap.md](development-roadmap.md)).

## Supported single-host topology

Deploy on a **single trusted Linux host** behind one local TLS 1.2/1.3 edge reverse
proxy talking to private `127.0.0.1` upstreams. Third-party CDNs, external TLS
terminators, shared hosting, and multi-node replicas are unsupported.

| Service | Public HTTPS origin (example) | Loopback upstream | Linux UID & storage access |
| --- | --- | --- | --- |
| **Issuer** | `https://issuer.example.org` | `127.0.0.1:3001` | Dedicated `issuer` UID; owns `ISSUER_KEY_FILE` and `ISSUER_ADMIN_TOKEN_FILE` only. |
| **IdP & Interaction UI** | `https://idp.example.org` | `127.0.0.1:3000` | Dedicated `auth` UID; owns `IDP_KEYS_FILE`, `GTS_CLIENT_SECRET_FILE`, and `AUTH_DB`. |
| **Web Wallet** | `https://wallet.example.net` | `127.0.0.1:3002` | Dedicated `wallet` UID; read-only static/bundled app with **no** secrets or DB access. |
| **Expiration Worker** | *(none — outbound only)* | *(no listener)* | Runs as `auth` UID; shares `AUTH_DB` and reads `GTS_ADMIN_TOKEN_FILE`. |
| **GoToSocial** | `https://social.example.org` | Private listener | Dedicated `gotosocial` UID; isolated DB, media storage, and private `0600` logs. |
| **Elk** *(optional)* | `https://elk.example.org` | Private listener | Dedicated `elk` UID; no access to wallet, IdP, or GoToSocial secrets/files. |

Critical isolation rules:

- **Separate origins (prefer a separate registrable domain for the wallet):** Never
  mount the wallet on an IdP or Elk URL path, and never use parent-domain cookies.
  The IdP enforces `WALLET_ORIGIN !== IDP_ORIGIN` and `WALLET_ORIGIN !== GTS_ORIGIN`;
  operators must also keep `WALLET_ORIGIN` separate from Elk.
- **Shared IdP / worker UID:** Because `AUTH_DB` holds both the expiration queue and
  `oidc-provider` bearer state in one local SQLite file (never put SQLite on NFS),
  treat worker compromise as equivalent to IdP database compromise. Neither the
  issuer, wallet, nor GoToSocial may mount that directory.
- **Single instance per service:** Run exactly one issuer, one IdP, and one worker
  (in-memory challenges and single-worker queue polling do not support replicas).

## Service configuration & reverse-proxy contract

Launch services only via the supervised scripts (`npm run issuer`, `npm start`,
`npm run wallet:web`, `npm run worker`) with isolated per-service environments:

- **Issuer:** `ISSUER_ORIGIN`, `ISSUER_PORT=3001`, `ISSUER_KEY_FILE`,
  `ISSUER_ADMIN_TOKEN_FILE`, `WALLET_ORIGIN`
- **IdP:** `IDP_ORIGIN`, `WALLET_ORIGIN`, `IDP_PORT=3000`, `ISSUER_PUBLIC_KEY`,
  `IDP_KEYS_FILE`, `AUTH_DB`, `GTS_CLIENT_SECRET_FILE`,
  `GTS_REDIRECT_URI=https://social.example.org/auth/callback`
- **Wallet:** `WALLET_ORIGIN`, `IDP_ORIGIN`, `ISSUER_ORIGIN`, `ISSUER_PUBLIC_KEY`,
  `WALLET_PORT=3002`
- **Worker:** `AUTH_DB`, `GTS_ORIGIN=https://social.example.org`,
  `GTS_ADMIN_TOKEN_FILE`, `GTS_EXPIRATION_ACTION=suspend-and-delete`

*(Note: `NODE_ENV` does not toggle HTTPS security—all public origins must explicitly
use `https://` without URL credentials, paths, queries, or fragments.)*

### Required reverse-proxy rules

1. **HTTPS only:** Reject plain HTTP authentication requests outright (never `301`/`302`
   redirect POST bodies or OAuth query strings from HTTP to HTTPS), reject unknown
   SNI/`Host` headers, monitor certificate renewal, and send 1-year HSTS headers.
2. **Canonical forwarding headers:** Overwrite `Host` with the upstream's exact
   configured host, overwrite `X-Forwarded-Proto: https`, and **strip** client-sent
   `Forwarded` and `X-Forwarded-Host` headers (never append). Firewall loopback
   ports from non-proxy access.
3. **Zero response mutation or caching:** Do not rewrite URL paths, cookie
   `Domain`/`Path`, `Location`, `Content-Security-Policy`, `Referrer-Policy`, or
   `Origin` headers. Never cache IdP, issuer, or wallet HTML, JS bundles, or API
   responses.
4. **Operator endpoint fencing:** Block `/approve`, `/credential-requests`, and
   `/credential-decision` on the public issuer edge; expose them only over an
   authenticated operator network (still requiring the bearer token).
5. **Request size, timeout & rate limits:** Enforce <= **8 KiB** JSON bodies, <=
   **4 KiB** interaction form POSTs, bounded header sizes, 15s header/body timeouts,
   and connection caps at the edge (keep GoToSocial media limits separate). Note
   that the app's built-in 120 req/min limiter keys on socket peer IP—behind one
   loopback proxy it acts as a **shared 120 req/min upstream ceiling** unless you
   configure privacy-safe edge rate limiting.

## Browser security headers, cookies, and CORS

- **Cookies:** IdP cookies are host-only, `HttpOnly`, `SameSite=Lax`, and `Secure`
  on HTTPS origins (never `SameSite=None` or `Domain=...`).
- **CORS:** Never credentialed, never wildcard/reflected:
  - IdP `/wallet-approval` and `/admission/*`: allow `WALLET_ORIGIN` (`POST, OPTIONS`,
    `Content-Type`).
  - Issuer `/credential-request`, `/credential-status`, `/credential-issue`: require
    exact `Origin: WALLET_ORIGIN`.
  - OIDC endpoints (`/auth`, `/token`, etc.) have **no** CORS enabled.
- **Cross-origin form POSTs & headers:** Top-level fallback routes (`WALLET_ORIGIN/approval`
  and `IDP_ORIGIN/wallet-return`) verify exact `Origin` headers and use a same-origin
  continuation page so `SameSite=Lax` cookies work. Keep `Cross-Origin-Opener-Policy`
  unset (`unsafe-none`) so popup `window.opener` messaging works, and preserve
  `Referrer-Policy: strict-origin` on form pages.
- **Immutable wallet delivery:** Encryption in IndexedDB cannot protect an unlocked
  vault from malicious JavaScript served by `WALLET_ORIGIN`. Build in an isolated CI
  environment with `npm ci`, review lockfile diffs, run full checks, and deploy the
  hashed artifact read-only (never run `npm update` or mount writable `src/` in
  production).

## Filesystem permissions, secrets, and token rotation

- **Permissions:** Directories `0700`, files `0600`, `umask 0077`, stored outside
  the application source tree. Services fail closed on symlinks, non-regular files,
  wrong UID ownership, or group/other permissions. Disable core dumps and cross-UID
  `/proc` inspection (`hidepid`).
- **Secret files (`*_FILE`):** Under 4 KiB, provisioned via secret manager—never
  inline env vars + `*_FILE` simultaneously, argv, git, container layers, or logs.
- **Rotation schedule (at least every 90 days, or immediately on suspected leak):**
  - *Worker GoToSocial admin token (`admin:read:accounts admin:write:accounts`):*
    Mint a new user OAuth token on the dedicated non-persona admin account, test
    privately, atomically replace `GTS_ADMIN_TOKEN_FILE`, restart the worker, verify
    a test job, then revoke the old token (on suspected compromise, revoke *first*
    and accept delayed suspension).
  - *Issuer admin token:* Atomically replace `ISSUER_ADMIN_TOKEN_FILE` and restart
    the issuer (clears pending approvals).
  - *GoToSocial OIDC client secret:* Update both IdP and GoToSocial configs during a
    coordinated restart window (dual-secret overlap is not implemented).
  - *Issuer BBS & IdP signing keys:* **Never** delete key files to rotate them; key
    rotation overlap is future `P2-4` work.

## Logging and pre-exposure checklist

Follow [sensitive-logging.md](sensitive-logging.md):

- Disable reverse-proxy access logs and raw error logs (emit only fixed route
  categories and aggregate status counts; retain sanitized service diagnostics <= 7
  days).
- Isolate **unchanged GoToSocial logs** (which contain OIDC callback codes and
  `state`) in a `0700` operator-only directory (`0600` files), excluded from backups
  and telemetry, rotated daily, and deleted within **24 hours**—with written security
  sign-off accepting this residual risk.

Before opening external traffic:

1. Run `npm run check`, `npm test`, `npm run test:wallet-browser`, and
   `npm run test:gotosocial`.
2. Verify externally that loopback ports and issuer operator endpoints are
   unreachable, HTTP is rejected (not redirected), invalid `Host`/forwarding headers
   are rejected, cookies/CORS/CSP match this contract, and popup + fallback sign-in
   work on target browsers.
3. Send disposable secret canaries across success, malformed input, callback error,
   upstream failure, and restart paths, confirming zero canary leaks in all
   non-GoToSocial sinks.
4. Rehearse the [offline backup & restore runbook](backup-restore-retention.md) and
   complete `P3-7` independent security/cryptography reviews.
