# Browser Wallet Approval

P1-3 adds a minimal approval wallet, separate from the IdP interaction UI and
Elk/GoToSocial. It is not the complete P2-1 wallet application. Registration and
BBS proof generation remain in the CLI; the browser approval application accepts
only encrypted persona backups with matching receipts, not BBS credentials.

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
original encrypted backup: this minimal UI has no export control or key recovery.
Clearing browser storage can destroy the imported wallet; lost passphrases cannot
be recovered. Full export/onboarding/registration UX remains P2-1.

Web Crypto Ed25519, IndexedDB, and secure-context APIs are required. Unsupported
browsers fail closed. A supported desktop/mobile browser matrix is not yet
established. Popup blocking shows an error and allows retry/cancellation; there
is no top-level redirect fallback yet (P2-2). Do not configure opener-isolating
COOP headers on these two surfaces without revisiting this protocol.

## Contract And Boundaries

- The IdP creates a random 256-bit, two-minute capability for the cookie-bound
  OIDC login interaction and its provider-resolved client ID. It is ephemeral,
  capacity-bounded, and invalidated by restart. It is never placed in a URL.
- A user-initiated popup loads only the configured wallet origin. Both windows
  check exact message origin and source window, protocol version, and request
  correlation. Messages always specify an exact target origin.
- The wallet receives the capability via `postMessage`, then obtains context
  directly from the configured IdP using credential-free POST requests. CORS is
  restricted to that wallet origin and `/wallet-approval`; no admission or OIDC
  endpoints are opened to cross-origin browser requests.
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

## IdP Interaction UI

The same-origin GChat page shows the OIDC client ID and requested scope names.
Persona selection and explicit approval remain on the wallet origin, not in Elk
or the IdP page. CLI challenge/signature forms are collapsed diagnostics, not the
primary flow. The IdP page uses no browser storage, remote assets or analytics;
responses are `no-store` with self-only script/style CSP. Interaction forms allow
only the IdP and configured GoToSocial origin, because Chromium enforces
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
