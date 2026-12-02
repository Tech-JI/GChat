# Production Deployment Boundaries

P1-6 defines a supported deployment contract, not permission to expose this
research prototype publicly. The [P1-7 restore runbook](backup-restore-retention.md)
and the P3-7 independent security,
cryptography and privacy gates remain mandatory. No live public deployment has
been certified by the repository tests.

## Supported Topology

Use one trusted Linux host with a TLS edge proxy and private loopback upstreams.
Only the edge listens publicly. TLS 1.2/1.3, valid certificates, renewal monitoring,
and HTTPS-only browser traffic are required. Reject HTTP authentication requests;
do not redirect POST bodies or sensitive query strings to HTTPS. Reject unknown
SNI/Host values. No CDN, third-party TLS terminator, or shared hosting is reviewed.

| Surface | Public origin example | Private listener | Ownership and access |
| --- | --- | --- | --- |
| Issuer | `https://issuer.example.org` | `127.0.0.1:3001` | Dedicated issuer UID, issuer key and approval secret only |
| IdP/admission/interaction | `https://idp.example.org` | `127.0.0.1:3000` | Authentication UID, IdP keys, client secret and authentication DB |
| Wallet | `https://wallet.example.net` | `127.0.0.1:3002` | Separate wallet UID, read-only application; no server secrets or DB |
| Worker | None | No inbound listener | Authentication UID, shared auth DB, dedicated GoToSocial operator token |
| GoToSocial | `https://social.example.org` | Private GoToSocial listener | Separate UID, separate database/media and private unchanged logs |
| Elk, if deployed | `https://elk.example.org` | Separate client service | No wallet or IdP secrets, no shared writable application files |

Wallet must never be an IdP/Elk URL path. Prefer a separate registrable domain
for wallet delivery; never share parent-domain cookies. Wallet and IdP origins
must differ, and the IdP rejects a wallet matching GoToSocial. Operators must
also verify separation from Elk, whose origin is not configured in this repo.

IdP and worker are separate processes but **not isolated database principals**:
the current SQLite file includes provider bearer state as well as queue tables.
Use the same dedicated authentication UID and regard worker compromise as IdP
storage compromise. Do not claim table-level least privilege. Issuer, wallet and
GoToSocial must not mount this directory. SQLite must be local, not NFS. Run one
IdP, one issuer and one worker; challenge state and queue leasing do not support
replicas. Host root and the edge remain trusted across all services.

## Configuration and Proxy Contract

Use supervised `npm run issuer`, `npm start`, `npm run wallet:web`, and
`npm run worker`. Keep each service environment separate. Configure:

- Issuer: `ISSUER_ORIGIN`, `ISSUER_PORT=3001`, `ISSUER_KEY_FILE`, `ISSUER_ADMIN_TOKEN_FILE`.
- IdP: `IDP_ORIGIN`, `WALLET_ORIGIN`, `IDP_PORT=3000`, `ISSUER_PUBLIC_KEY`,
  `IDP_KEYS_FILE`, `AUTH_DB`, `GTS_CLIENT_SECRET_FILE`, and exact HTTPS
  `GTS_REDIRECT_URI=https://social.example.org/auth/callback`.
- Wallet: the same `IDP_ORIGIN`/`WALLET_ORIGIN`, `WALLET_PORT=3002`.
- Worker: the same `AUTH_DB`, `GTS_ORIGIN=https://social.example.org`,
  `GTS_ADMIN_TOKEN_FILE`, `GTS_EXPIRATION_ACTION=suspend-and-delete`.

All three HTTP services default to binding `127.0.0.1`. `ISSUER_HOST`, `IDP_HOST`,
and `WALLET_HOST` are explicit overrides for isolated networks only; public
upstream binding is unsupported. Public origins and private listening ports are
independent. Origin URLs reject credentials, paths, queries and fragments.
Loopback HTTP remains available for tests/demo; it is not production mode.
`NODE_ENV` does not select deployment security (the diagnostic launcher already
sets it to production). Every deployed origin must explicitly use HTTPS.

For each HTTPS upstream, overwrite Host with its configured canonical host,
overwrite `X-Forwarded-Proto` with exactly `https`, and remove client-supplied
`Forwarded` and `X-Forwarded-Host`. Never append forwarding headers. The app rejects
requests violating this contract. IdP enables provider proxy handling only for
HTTPS origins; Express never trusts forwarded client addresses. Network controls
must prevent direct upstream access: headers alone cannot authenticate a proxy.
Do not rewrite paths, cookie Domain/Path, Location, CSP or Origin headers. Preserve
query parameters for OIDC routing but never log them. No caching of authentication,
wallet HTML, bundles or API responses. HTTPS responses send HSTS for one year;
configure equivalent HSTS at the edge for edge-generated responses.

The edge must impose an 8 KiB request-body ceiling for these three services,
4 KiB for interaction POSTs, bounded headers, a 15-second request/header deadline,
connection/concurrency caps and per-source abuse limits without retained IP labels.
Application parsers independently cap JSON at 8 KiB and interaction forms at 4 KiB.
The in-process 120 requests/minute limit is per socket peer: behind this topology
it is a **shared upstream budget**, not a per-browser limit. Size the pilot to
that budget; higher throughput requires a separately tested limiter policy.
GoToSocial media limits are separate and must not inherit these small API limits.

## Browser Boundary

OIDC long/short cookies are HttpOnly, SameSite=Lax and Secure for HTTPS issuers,
host-only with provider-managed paths. Do not use Domain cookies or SameSite=None.
The custom UI stays same-origin with IdP. Wallet completion requires exact IdP
Origin plus the provider interaction cookie and one-use capability; the HTTPS CLI
form also requires exact Origin. Consent remains the single preconfigured-client
automatic grant, not a general consent UI.

Only `/wallet-approval` permits the exact configured wallet origin, POST/OPTIONS
and Content-Type; it never allows credentialed CORS. No wildcard or reflected
origin. Admission, issuance and OIDC endpoints are not opened for browser wallet
registration in this milestone. That remains P2-1 work. Server-to-server CLI calls
are not protected by CORS and retain their protocol authentication requirements.
Block public `/approve` at the issuer edge; expose it only through an authenticated
operator network, still requiring the issuer bearer token. No operator browser UI.

The top-level fallback accepts exact IdP-origin form POSTs at wallet `/approval`
and exact wallet-origin form POSTs at IdP `/wallet-return`; these are navigation
endpoints, not credentialed CORS APIs. The return page requires an explicit
same-origin continuation before cookie-bound completion. Capabilities and signatures
must never enter proxy body capture. See the [version 1 contract](browser-wallet-approval.md).

Wallet CSP is default-deny with self-only scripts/styles, configured IdP/issuer
connect-src, no frames or base URL, and form-action limited to the configured IdP.
IdP interaction form-action also permits the configured wallet and GoToSocial.
No external scripts, fonts, analytics,
telemetry, service workers, PWA installation or remote translation. Do not set
COOP `same-origin`: it breaks the reviewed cross-origin popup opener handoff.
Keep COOP absent on both popup surfaces; the explicit top-level fallback does not
need an opener. Form pages use strict-origin referrers to preserve Origin checks
without exposing paths or queries. Test the actual proxy headers on target browsers.
Encryption at rest does not protect an unlocked vault from malicious wallet JS.
Deploy a reviewed immutable application and lockfile using `npm ci`; wallet
bundling uses local esbuild dependencies, never browser CDN imports. Build/install
in a separate unprivileged environment, review lockfile and transitive changes,
run checks and browser acceptance, then promote a hashed release read-only.
Do not update dependencies or mount writable source at runtime. Respond to wallet
JS compromise by stopping delivery and notifying users; encryption cannot undo
key exfiltration. Signing-key rotation/recovery is not implemented here.

## Files and Operator Secrets

Provision private service directories mode 0700, files mode 0600, and umask 0077.
Use absolute paths outside the application tree. Issuer owns its signing file;
authentication UID owns IdP signing/cookie keys and SQLite DB/WAL/SHM; wallet owns
no key files. Existing key and database files fail closed if symlinks, nonregular,
wrong-owner or group/other-accessible. Parent directories and ancestors must be
operator-reviewed, not writable by other principals; checks are not protection
against a hostile same-UID process racing file opens. Do not auto-chmod imported
state. Fix ownership offline only after inspecting provenance and exposure.

Secrets support `*_FILE` as above; an inline value and file together are rejected.
Files must be owned private regular files under 4 KiB. Use a secret manager's
private file delivery, never argv, shell history, source control, image layers,
shared environment files or logs. Disable core dumps and process inspection by
unrelated UIDs. Environment-value compatibility remains for the disposable demo.
Services read secrets at startup, not on every request.

Worker token must be a dedicated non-persona administrator's user token with only
`admin:read:accounts admin:write:accounts`; application tokens do not suffice.
These scopes still permit broad account administration, not only persona actions.
Restrict worker egress to GoToSocial HTTPS and never share its token with IdP,
issuer, wallet, Elk or ordinary users. The shared UID is a documented residual
risk. Issuer approval tokens and GoToSocial client secret are independent secrets.

Rotate operator tokens at least every 90 days and immediately on suspected
exposure: issue a replacement through normal GoToSocial OAuth, validate its
account/scopes privately, atomically replace its private file, restart the worker,
verify a disposable due job, revoke the previous token, and verify rejection.
For compromise revoke first and accept delayed expiration while recovering.
Rotate issuer admin secrets by replacing the file and restarting issuer (pending
approvals are invalidated). Rotate the OIDC client secret with a coordinated IdP/
GoToSocial maintenance restart; no dual-secret grace is implemented. Do not rotate
issuer signing or IdP key files by deletion: key lifecycle remains separate work.

Missing/malformed secret files fail startup with fixed diagnostics. Upstream
401/403/timeouts retain jobs and retry; they do not count as successful expiration.
Alert on process exit, repeated `expiration_retry`, overdue backlog and disk health
using aggregate metrics only. `--once` may exit zero with retryable jobs, so exit
status alone is not health. During failure existing GoToSocial access can continue;
there is no exact-deadline fail-closed guarantee. Never delete jobs to clear alerts.

## Logs and Exposure Gate

Follow [sensitive logging](sensitive-logging.md). Disable proxy access logs and
unsafe error logs before any disk, journal or telemetry sink; fixed categories
and aggregate status counts only. Application diagnostics retain at most seven
days. Do not collect browser console/network data, CLI output or environment dumps.

**GoToSocial logs remain unchanged and contain callback authorization codes,
state and timestamps.** Store their raw output separately, mode 0600 in a 0700
operator-only directory; rotate daily and delete within 24 hours. No forwarding to
general telemetry, CI reports or backups. Collector retention does not modify
emitted content. Require recorded privacy/security acceptance of this exposure;
TLS, origin isolation and remediated proxy logs do not eliminate it.

Before opening traffic, record the exact proxy/runtime release and configuration,
origin inventory, filesystem owners, network rules, secret rotation owner and log
retention owner. Verify from outside that upstreams and issuer approval are
unreachable; test wrong Host/forwarding headers, HTTP rejection, TLS renewal,
Secure/HttpOnly/Lax host-only cookies, exact CORS, CSRF, size/time/rate limits and
popup approval/denial on supported browsers. Run disposable secret canaries through
success, callback failure, malformed input, upstream outage, restart and startup
failure; inspect every retained non-GoToSocial sink. Record GoToSocial as an
explicit exception, never a secret-free result. Repository tests cover helpers and
local HTTP regressions, not an installed proxy or live TLS certificate lifecycle.

Run `npm run check`, `npm test`, `npm run test:wallet-browser`, and
`npm run test:gotosocial` before release. Rehearse the P1-7 restore runbook and
complete P3-7 reviews before public/real-user use. Do not treat deployment configuration as
cryptographic hardening or a guarantee of anonymity.
