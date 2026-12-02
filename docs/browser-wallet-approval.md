# Browser Wallet Approval

P1-3 introduced isolated-origin approval, separate from the IdP interaction UI and
Elk/GoToSocial. The [P2-1 web wallet](web-wallet.md) now also supports browser
credential issuance, BBS registration, encrypted imports/exports, and restoration.
This document specifies the version 1 popup and top-level POST approval contract;
credential proofs never pass through that handoff.

## Run

Start the issuer and IdP using the existing README instructions. Start the wallet:

```sh
IDP_ORIGIN=http://127.0.0.1:3000 WALLET_ORIGIN=http://127.0.0.1:3002 npm run wallet:web
```

Set the same `WALLET_ORIGIN` on the IdP process. Defaults are shown above. The
wallet must have its own origin, separate from the IdP and GoToSocial/Elk. This
prototype defaults to loopback HTTP. HTTPS origins and the required private
proxy topology are defined in [production deployment boundaries](production-deployment.md).
The wallet server bundles local dependencies at
startup; it loads no third-party scripts, images, telemetry, or fonts.

Prepare a registered persona using the CLI, then export its encrypted backup:

```sh
npm run wallet -- backup --file .local/persona.json --output .local/persona-backup.json --passphrase-file .local/passphrase
```

The backup includes the adjacent `.persona.json` receipt when present. An
incomplete persona without a receipt cannot sign in. On an OIDC sign-in, choose
**Open wallet**, create or unlock the browser vault, import the encrypted persona
backup, select a persona, and explicitly approve. The screen shows the actual
OIDC client ID, IdP origin, selected persona ID and absolute expiration. Keep the
original encrypted backup or generate a new full-wallet export; there is no key recovery.
Clearing browser storage can destroy the imported wallet; lost passphrases cannot
be recovered. Full export, onboarding and registration are covered by P2-1.

Web Crypto Ed25519, IndexedDB, and secure-context APIs are required. Unsupported
browsers fail closed. A supported desktop/mobile browser matrix is not yet
established. **Continue in this tab** is available for mobile, blocked popups, or
opener isolation. It uses top-level form POST navigation, not query parameters,
fragments, native deep links, extensions, or a loopback daemon. The deployed wallet
and IdP may be separate HTTPS sites. Loopback origins are development fixtures only.

## Contract And Boundaries

- The IdP creates a random 256-bit, two-minute capability for the cookie-bound
  OIDC login interaction and its provider-resolved client ID. It is ephemeral,
  capacity-bounded, and invalidated by restart. It is never placed in a URL.
- A user-initiated popup loads only the configured wallet origin. Both windows
  check exact message origin and source window, protocol version, and request
  correlation. Messages always specify an exact target origin.
- The wallet receives the capability via `postMessage`, then obtains context
  directly from the configured IdP using credential-free POST requests. CORS is
  restricted to that wallet origin and `/wallet-approval` for this contract;
  admission and issuer APIs have separate P2-1 policies, and OIDC endpoints are
  not opened to cross-origin browser requests.
- Persona selection stays local until approval. Only the selected persona ID is
  sent to request a challenge. The IdP never receives a persona list, BBS
  credentials, hidden values, or private keys. The response to the interaction
  window contains only version/action/correlation metadata and the signature.
- The existing `gchat-v2` signed challenge binds the IdP audience, persona ID,
  public key, absolute persona expiry, nonce, and challenge expiry. Its binding
  is `JSON.stringify(['wallet-v1', interactionUid, clientId, capability])`.
  The wallet checks every field against the trusted context and local receipt.
- Final submission requires the IdP Origin header and the original interaction
  cookie; interaction and client must match. Successful or invalid-signature
  completion consumes the capability and challenge. Each capability permits
  only one persona selection. Reloading the interaction or choosing another
  persona invalidates its previous capability and pending challenge, without
  affecting other interactions.
- Denial and explicit cancellation return `access_denied` to the client. Popup
  closure and the UI timeout show a local recovery state; no signature is sent.
  Choosing another persona reloads the interaction and invalidates the previous
  approval. Abandoned capabilities expire after two minutes. Server expiry,
  one-use checks, account eligibility checks, and restart invalidation do not
  depend on browser timers. Late responses cannot reactivate an account.
- Wallet CSP excludes frames and external scripts. Vault data is encrypted in
  IndexedDB, with explicit and inactivity locking. Encryption cannot protect
  against malicious JavaScript delivered from the wallet origin. This remains a
  distinct trusted deployment surface, not part of Elk or the IdP frontend.

The CLI diagnostic form is still available under **CLI diagnostics**. It keeps
the existing challenge/signature format and expiry behavior.

## Version 1 Wire Schemas

All objects reject unknown fields. Encodings are unpadded base64url: capabilities
and persona IDs are 43 characters (32 random/hash bytes), signatures 86 characters
(64 Ed25519 bytes). No negotiation or silent downgrade is supported.

| Transport | Request or response |
| --- | --- |
| Wallet to opener | `{version: 1, action: "ready"}` |
| IdP to popup | `{version: 1, action: "approve", token}` |
| Wallet to opener | `{version: 1, action: "signed", token, signature}` or `{version: 1, action: "denied", token}` |
| POST `/wallet-approval` JSON | `{token, action: "context"}`, `{token, action: "challenge", persona}`, or `{token, action: "cancel"}` |
| Context response | `{version: 1, audience, client, interaction, expiresAt}` |
| Challenge response | Strict `gchat-v2` login challenge validated by `signApproval` |
| POST wallet `/approval` form | `{token}` |
| POST IdP `/wallet-return` form | `{token, signature?}`; absence means denial |
| POST IdP `/interaction/:uid/wallet` form | `{token, signature?}` |

Form and API routes are the version 1 contract; their bodies do not add a second
version field. Breaking changes require distinct routes and message versions.
The context comes from the configured IdP, never a supplied client name or return
URL. `expiresAt` is an absolute Unix-millisecond deadline, at most two minutes
after creation. Challenge selection does not extend the capability deadline.
Network failures are generic and require fresh approval; API calls omit cookies,
reject redirects, and time out after 15 seconds. Ready messages contain no wallet
identity, persona count, or vault status. Approval exposes only the chosen persona.

## Top-Level Navigation And Headers

1. A user submits **Continue in this tab** from the cookie-bound IdP interaction.
   The popup is closed and its late messages are ignored. The form posts only the
   capability to the fixed configured wallet `/approval` endpoint.
2. The wallet accepts only the exact configured IdP Origin, validates the bounded
   form, renders a no-store page, then fetches authoritative context. It starts
   locked, with no remembered selection. The same explicit persona approval or
   denial controls used by the popup apply.
3. The wallet posts the signature or denial to the fixed IdP `/wallet-return`
   endpoint. This endpoint accepts only the configured wallet Origin, validates
   schema and live capability, and renders a no-store **Continue** form. It does
   not log in, consume the capability, accept return URLs, or require cross-site
   cookies. It derives the interaction path from server-held context.
4. Clicking **Continue** submits from the IdP origin to the original interaction.
   The existing Origin, interaction-cookie, client, eligibility, expiry and
   one-use checks apply. This explicit same-origin step supports SameSite=Lax
   without changing cookies to SameSite=None. Missing/wrong cookies fail closed.

The continuation is intentionally not an HTTP redirect carrying the result.
Capabilities/signatures appear only in memory, HTML and POST bodies, never URLs,
localStorage, sessionStorage, caches or wallet exports. Browsers can retain POST
bodies in session history despite `no-store`; do not claim history erasure. Back,
reload, restoration or interrupted navigation is not recovery: request a fresh
approval from the application. Wallet pagehide locks and invalidates its request;
BFCache restoration cannot sign again. Resubmission cannot replay a consumed or
expired capability. An abandoned return page expires after the original deadline.

Both surfaces deny framing. CSP permits only the configured cross-origin form
destinations; Referrer-Policy is `strict-origin` on form pages so Chromium sends
Origin while excluding paths and queries. Other service responses remain
`no-referrer`. Keep COOP absent (`unsafe-none`) on both surfaces when enabling the
popup path; COOP `same-origin`, `noopener`, or a proxy that severs opener references
breaks that path. The top-level flow needs no opener and remains the explicit
alternative. Do not add COEP/cross-origin isolation headers without browser tests.
Reverse proxies must preserve these headers and never log form bodies.

Multiple interactions have separate capabilities; replacing one invalidates only
that interaction. There is no persisted last persona, person-to-personas lookup,
shared-browser auto-approval, or wallet telemetry. A shared profile still contains
the same encrypted vault; tab locking is local, not a promise to lock other tabs.
Elk remains solely a GoToSocial OAuth client and receives none of this wallet data.

## IdP Interaction UI

The same-origin GChat page shows the OIDC client ID and requested scope names.
Persona selection and explicit approval remain on the wallet origin, not in Elk
or the IdP page. CLI challenge/signature forms are collapsed diagnostics, not the
primary flow. The IdP page uses no browser storage, remote assets or analytics;
responses are `no-store` with self-only script/style CSP. Interaction forms allow
only the IdP, configured wallet, and configured GoToSocial origin, because Chromium enforces
`form-action` across the OIDC redirect chain. Interaction pages use
`Referrer-Policy: strict-origin`: paths and query strings are omitted while
Chromium retains the Origin header required by the form POST CSRF check.
Other application responses retain `no-referrer`.

Status announcements cover waiting, blocked popups, approval receipt, cancellation,
closure and expiry. Server failures render accessible HTML: restart/expired
capabilities request fresh approval, invalid signatures and unavailable selections
share a generic verification error, and missing interactions direct the user back
to the application. Unknown, malformed and expired persona IDs receive the same
unavailable response. This does not claim timing-resistant account enumeration;
the CLI diagnostics intentionally support challenge lookup for an active ID.

The retry link stays within the cookie-bound OIDC interaction. It never forwards
an arbitrary return URL. Restored back/forward-cache pages disable approval and
require a fresh request; leaving the page closes the wallet popup. A successful
approval immediately submits to the provider, so the live completion announcement
may be brief before navigation. Existing provider session reuse remains subject
to eligibility checks; this change adds no remembered persona preference.

## Verification

`npm run check` and `npm test` cover browser/server Ed25519 interoperability,
field substitution, wrong interaction/client, expiration, cancellation, restart,
replay, message origin/source/correlation checks, and HTTP OIDC completion with
cross-origin approval and final-submission origin checks.

The real-service `integration/wallet-application.test.ts` also covers cross-site
(`localhost` versus `127.0.0.1`) top-level approval and denial, simultaneous tabs
completed out of order, fresh locked entry, consumed-capability rejection, and
375px/1280px continuation screenshots. HTTP tests reject forged origins, malformed
results, absent interaction cookies, and replayed returns. Unit tests reject
extra message fields and popup responses arriving after a top-level handoff.
This is a Chromium baseline, not physical-device, Safari/Firefox, installed TLS
proxy, or independent security-review acceptance; those remain P2-3/P3-7 gates.

`npm run test:wallet-browser` runs a Playwright popup integration test against the
real bundled wallet with an isolated protocol fixture. It imports a CLI-encrypted
backup, checks explicit approval and denial, and captures desktop/mobile images
in a private temporary directory removed at teardown. Wallet identifiers and
inputs are masked. Install Chromium with `npx playwright install chromium` and its
host system dependencies first; `CHROMIUM_PATH` can select an installed binary.
The test uses the real IdP page renderer and stylesheet, verifies keyboard
activation, popup closure, switching, blocked popups, timeout and narrow layout,
and captures temporary IdP and wallet screenshots. See the
[sensitive logging policy](sensitive-logging.md) for artifact retention and crash
leftovers. Chromium verification passes; broader browser and assistive-technology
acceptance remain outstanding. The real IdP HTTP integration test is separate
from this browser fixture and covers restart recovery and sanitized errors; full
GoToSocial/Elk graphical acceptance remains P1-8.
