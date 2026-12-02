# GoToSocial integration validation

## Reproduction

Run `npm run test:gotosocial` on Linux x64 with Node.js 22.13+ (tested on Node 24).
The fixture pins the unmodified GoToSocial v0.22.3 Linux amd64 release:

- Archive: `gotosocial_0.22.3_linux_amd64.tar.gz`
- SHA-256: `10ae814b5389aaaf6d1e2520fd2c61767a26b1a2c000a5c02f693d2f79ca448a`
- Source: https://codeberg.org/superseriousbusiness/gotosocial/releases/tag/v0.22.3

The installer checks the archive before extraction on every run. This checks
integrity against the pinned published checksum, not an independent signature.
Each run uses fresh processes, ports, secrets, and SQLite storage. The existing
demo is not used or reset. Test-owned processes are shut down on success/failure.

## Results

The automated integration test passes:

1. An administrator authorizes one credential issuance.
2. The same credential generates separate proofs for two independent persona keys.
3. Each persona authenticates to GoToSocial through the OIDC provider and chooses
   its own username. GoToSocial creates distinct account IDs and actor URLs.
4. Each account authorizes an ordinary OAuth application with `read write` scopes.
5. Each account publishes a public post, retrieves it, and verifies its author.
6. Each persona logs in again with a new cookie jar and fresh key signature;
   GoToSocial returns the original account without asking to provision it again.
7. Read-only database inspection finds exactly two users, independent `external_id`
   subjects and emails, approved status, and no administrator privileges.
8. Raw credential signature, hidden value, BBS issuer key, admission proofs, and
   persona authentication public keys are absent from the GoToSocial database
   and captured GoToSocial logs (exact-string checks).

9. Issuer and IdP processes restart with unchanged key/database files; issuer
   identity and both GoToSocial account mappings survive fresh-key login.

See the [prototype baseline](prototype-baseline.md) for all three verification
gates and the distinction between ordinary restart and unsafe backup restoration.

## Compatibility fix

The initial attempt failed at `/oauth/finalize`: GoToSocial saw an empty email.
The OIDC provider's default delivered email through UserInfo but omitted it from
the authorization-code ID token. GoToSocial reads these claims from its ID token.

The provider now sets `conformIdTokenClaims: false`, including scope-authorized
profile/email claims in signed ID tokens. Its existing single-client registration
and minimal claim set are unchanged. The HTTP test asserts the ID token includes
both the synthetic address and `email_verified: false`. Signature, issuer,
audience, expiry, state, and nonce handling were not disabled.

No GoToSocial source or database write was needed for provisioning.

## Email semantics

GoToSocial v0.22.3 accepts the synthetic `.invalid` address. Its OIDC provisioning
path unconditionally considers the email verified and the account preapproved,
even with `email_verified: false`. The inspected user rows have `confirmed_at` set.
This is GoToSocial's trust policy, not a claim of mailbox ownership by our issuer.

No mailbox confirmation or SMTP configuration was needed. These addresses cannot
receive notifications or password-reset email. Email recovery must not be offered
as a working recovery mechanism for this prototype. Email-free provisioning or
more accurate internal email semantics remains a possible upstream improvement.

## Privacy findings

Passing exact-string checks does not prove unlinkability or absence of transformed
identifiers. GoToSocial receives persona-level subjects and synthetic emails, not
credentials or verification records. Its database still has account creation
timestamps, account activity, and shared OAuth application metadata.

With `log-client-ip: false` and database-query logging disabled, the inspected
approved OIDC user rows have `sign_up_ip = NULL`. This is a measured result for
this release and path, not a guarantee for other registration paths or proxies.
Network peers, proxies, cookies, and timing can still correlate users.

**Info-level request logging includes OIDC callback authorization codes, state,
and timestamps.** These can correlate IdP and GoToSocial observations even though
codes are short-lived and single-use. The fixture retains these logs for local
diagnostics only. GoToSocial logging remains unchanged by project policy;
[sensitive logging controls](sensitive-logging.md) restrict these artifacts and
remediate the surrounding services and diagnostic capture. Do not upload raw
GoToSocial logs to CI or telemetry. Reverse-proxy logging must be reviewed
separately before deployment. Merely turning off IP logging does not provide
anonymous operation.

The test uses isolated cookie jars for each fresh login. It does not establish
that switching personas inside a shared browser session is unlinkable. Ordinary
HTTP-signature keys and public posting history are still linked within an actor.

## Still unvalidated

- Remote federation against an independent server; only local posting/retrieval
  and distinct actor URLs were checked.
- Remote federation against an independent server; only local posting/retrieval
  and distinct actor URLs were checked.
- Safari/Firefox and real mobile-device coverage; the browser gates use Chromium.
- Notification delivery, real-world verification providers, backup restoration,
  recovery, rotation, or traffic-analysis resistance. Normal issuer/IdP restart
  and durable worker recovery are tested, not a production durability guarantee.
- Complete asynchronous account cleanup and remote erasure. Local status
  disappearance and existing-stream behavior are tested, not physical deletion
  from SQLite, media storage, backups, caches, or remote servers.

## Automatic expiration

The fixture requests a short expiration for the first persona and one hour for
the second. After completing ordinary-user privacy assertions, it promotes the
second account to a fixture-only operator through GoToSocial's supported CLI,
restarts GoToSocial to clear user caches, and obtains an admin-scoped OAuth token.
This operator bootstrap is not part of the worker and not offered to persona users.

The IdP durably enqueues expiration at registration. The integration test runs
the external worker before the deadline and confirms no effect. After the deadline
it first confirms that the old application token still works without enforcement,
then runs the worker in repeated fresh processes. The worker locates the exact
local persona email, binds the account ID, submits suspension, and later confirms
it through GoToSocial's admin API. The old token is then rejected for credential
verification and posting; the unexpired account remains usable. Results are saved
in `expiration-report.json`. No direct GoToSocial SQL writes are made.

**Suspension invokes deletion processing on v0.22.3.** It is not a reversible
login lock. The worker requires `GTS_EXPIRATION_ACTION=suspend-and-delete` and does
not claim complete or remote erasure. See [worker deployment and limitations](expiration-worker.md).

Persistent user accounts and manual revocation remain future work. External-worker
enforcement is eventual, not an exact-time guarantee during failures or backlog.

## Browser Gate

Run `npm run test:gotosocial-browser` with Playwright Chromium installed, or set
`CHROMIUM_PATH` to an existing Chromium executable. This uses fresh real issuer,
IdP, wallet, and GoToSocial processes. It takes approximately two minutes because
it waits for an absolute persona deadline. The separate Elk acceptance is
`npm run test:gotosocial-elk`; it prepares the pinned Elk build if missing before launching
the same fresh service fixture.

The 1280px and 375px GChat flows import both encrypted persona backups, switch selection,
require explicit approval, complete GoToSocial OAuth consent, exchange the code,
and verify the selected account mapping. Additional fresh contexts cover denial,
IdP restart invalidation, UI approval timeout, and blocked wallet navigation with
closure/retry. The UI timeout uses the browser clock, not a claim about exact
server-side persona expiry (covered separately by OIDC acceptance tests).
Masked screenshots are temporary and deleted after the test; no browser traces,
console forwarding, response bodies, or raw Playwright errors are retained.
Fixed stage labels and response categories/statuses diagnose failures.

The full chain revealed two Chromium failures missed by simulated HTTP clients:
`no-referrer` suppressed the form POST Origin, and `form-action 'self'` blocked
the cross-origin OIDC redirect. Interaction responses now use `strict-origin`
and allow only self plus the configured GoToSocial origin for form navigation.
Origin validation remains mandatory; neither `null` nor arbitrary origins are
accepted. These headers also have HTTP regression assertions.

## Elk Acceptance

The separate `npm run test:gotosocial-elk` gate pins Elk v0.15.0 to commit
`fe58a2b52281e80cc275e9016518b54dbf76c515` and verifies the codeload archive
SHA-256 before build. It uses the committed lockfile with pnpm 9.11.0, no Docker,
no mocked Elk OAuth/Mastodon implementation, and a local in-memory app registry.
The fixture builds upstream Elk with its PWA, telemetry, prerendered remote routes,
and arbitrary console output disabled. Playwright blocks all non-loopback browser
requests. It opens local TLS proxies with an ephemeral test certificate because
Elk's Mastodon OAuth implementation requires HTTPS. These settings do not alter
the OAuth flow or API client code.

For each of the two existing persona accounts, Chromium enters the local
GoToSocial server, approves standard OAuth consent, selects that persona in the
GChat wallet, completes Elk's callback, and verifies the account through
`verify_credentials`. The test loads Elk's home timeline and separately exercises
Mastodon `GET /api/v1/timelines/home`, `POST /api/v1/statuses`, and status retrieval
using the OAuth token Elk received. It checks the fetched status author and
content. For lifecycle enforcement, the same token receives a 401/403 from
`verify_credentials`; the other persona's token still reads its home timeline.
The browser contexts remain open across enforcement and Elk's home route is
reloaded, but posting is API-level rather than a simulated editor interaction.
Requests are recorded only as fixed API categories and status codes. No browser
console, request URL, OAuth callback query, token, response body, or screenshot
is retained.

Elk v0.15.0 sends its OAuth access token in the query string on its own
`/signin/callback` navigation and persists it for the browser session. The fixture
keeps that URL out of diagnostics and records the behavior as a residual privacy
risk; it does not claim the token query exposure is remediated. The test blocks
third-party browser destinations and does not certify reverse-proxy logging in a
deployment. Build prerequisites are Linux x64, Node 22+, pnpm registry access,
OpenSSL, and Playwright Chromium. Dependencies and generated build output are
cached under ignored `.local/elk-0.15.0` / `node_modules` paths. When
`.local/elk-0.15.0/.output/server/index.mjs` exists, preparation reuses that build
without downloading, installing dependencies, or rebuilding. TLS certificates
are regenerated on every invocation independently of the build cache. Delete
`.local/elk-0.15.0/.output` to force a rebuild after changing fixture build settings.
Archive checksums are verified when preparing a missing build.

GoToSocial similarly reuses `.local/gotosocial-0.22.3/gotosocial` when the binary
exists and is executable. Otherwise it verifies and extracts the cached release
archive, downloading it only when absent; GoToSocial is never compiled from source.
Delete its distribution directory to force re-extraction. These local build
caches are trusted; test databases and account state are still created fresh.

## Stream And Cleanup Observations

The fixture opens an authenticated user WebSocket before expiry and asserts it
remains open at expiry before the worker runs. An authenticated post is still
accepted during that enforcement gap. After worker confirmation, new credential
verification and posting requests reject the old token. Bounded polling verifies
that both the earlier post and the gap post become unavailable (404/410) to the
other account, while that account's own post remains retrievable. Repeated worker
execution stays idempotent.

On the tested v0.22.3 run, the already-open stream remained connected after
suspension and emitted update/delete event types. The report records whether it
closed; closure is deliberately not a revocation guarantee. No assertion claims
cancellation of in-flight requests or withdrawal of bytes already delivered.
New stream connection rejection and cross-server deletion still need dedicated
acceptance coverage. Local HTTP disappearance is not proof of complete erasure.

Non-GoToSocial child diagnostics are checked for fixed event-only records and
credential/token/persona canaries. GoToSocial logs remain unchanged and private,
including callback query data. This does not certify external proxies or Elk
logging. `report.json` covers preliminary account checks; only a successful test
and `expiration-report.json` establish completion of lifecycle checks.

