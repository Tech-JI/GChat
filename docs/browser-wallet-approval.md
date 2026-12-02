# Browser Wallet Approval Flow

This document specifies the **version 1** login approval handoff between the GChat
IdP interaction UI and the isolated-origin [web wallet](web-wallet.md).

During login, the IdP never sees the user's persona list, BBS credentials, hidden
secrets, or private keys—and BBS admission proofs never travel over this login
handoff. Only a single Ed25519 signature for the explicitly chosen persona is
returned.

## Running locally

1. Start the issuer and IdP (`npm run demo` or separate services; see
   [README](../README.md#quick-start)).
2. Start the web wallet on its own origin (matching `WALLET_ORIGIN` on the IdP):

   ```sh
   IDP_ORIGIN=http://127.0.0.1:3000 WALLET_ORIGIN=http://127.0.0.1:3002 npm run wallet:web
   ```

3. Either create a persona directly in the web wallet (when `ISSUER_ORIGIN` and
   `ISSUER_PUBLIC_KEY` are configured; see [web-wallet.md](web-wallet.md)) or export
   an existing CLI persona with its `.persona.json` receipt and import it:

   ```sh
   npm run wallet -- backup --file .local/alice.json --output .local/alice-backup.json --passphrase-file .local/passphrase
   ```

4. Start an OIDC login from GoToSocial/Elk. On the GChat IdP page, choose **Open
   wallet** (popup) or **Continue in this tab** (top-level POST fallback), unlock
   your vault, verify the requesting OIDC client ID, IdP origin, persona ID, and
   expiration date, and click **Approve sign-in**.

> **Browser requirements & diagnostics:** Requires a secure context with Web Crypto
> Ed25519 and IndexedDB (unsupported browsers fail closed). Keep encrypted backups
> separate from your passphrase; clearing site data destroys IndexedDB storage. Manual
> challenge/signature copy-paste remains available under **CLI diagnostics** on the
> IdP page.

## Security contract and trust boundaries

```text
IdP Interaction Page (IDP_ORIGIN)                 Web Wallet (WALLET_ORIGIN)
---------------------------------                 --------------------------
1. Create 256-bit 2-min capability token
2. Open popup (postMessage) OR POST /approval --> 3. POST /wallet-approval {action:"context"}
                                                  4. User unlocks vault & picks 1 persona
                                              <-- 5. POST /wallet-approval {action:"challenge", persona}
                                                  6. Verify context/receipt & sign gchat-v2 challenge
7. Receive signature (postMessage or /wallet-return)
8. Same-origin POST /interaction/:uid/wallet (checks Origin + Lax cookie + 1-use token)
```

- **Short-lived capability:** The IdP generates a random 256-bit, 2-minute capability
  bound to the cookie-protected OIDC `interaction.uid` and provider-resolved
  `client_id`. It lives only in memory (wiped on restart) and never appears in a URL.
- **Popup messaging (`Open wallet`):** Uses `window.postMessage` with exact origin
  checks, `event.source` window verification, version checks, and token correlation
  (never `*` target origins).
- **Direct context & challenge fetch:** The wallet calls `POST /wallet-approval` on
  the configured IdP without cookies, redirects, or ambient credentials (15s
  timeout). CORS on `/wallet-approval` permits only `WALLET_ORIGIN`.
- **Cryptographic challenge binding:** The wallet signs a `gchat-v2` login challenge
  whose `binding` field is `JSON.stringify(['wallet-v1', interactionUid, clientId, capability])`,
  checking audience, persona ID, public key, and absolute persona expiry against its
  local receipt before signing.
- **Single-use & strict isolation:** Each capability allows only one persona
  challenge selection and is consumed upon valid or invalid signature submission.
  Reloading the interaction, switching personas, or cancelling invalidates that
  interaction's capability without affecting other tabs.
- **Denial & timeout:** Clicking **Deny** sends `access_denied` back to the OIDC
  client. Closing the popup or hitting the 2-minute deadline shows a local recovery
  prompt without sending a signature.

## Top-level POST fallback (`Continue in this tab`)

When popups are blocked, on mobile browsers, or when opener references are
unavailable, the top-level flow avoids URL query/fragment leaks and keeps cookies
`SameSite=Lax`:

1. **IdP -> Wallet (`POST /approval`):** Submitting **Continue in this tab** closes
   any open popup and form-POSTs `{token}` to `WALLET_ORIGIN/approval`.
2. **Wallet verification & approval:** The wallet verifies `Origin === IDP_ORIGIN`,
   renders a `Cache-Control: no-store` page (always starting locked with no
   remembered persona), fetches context via `/wallet-approval`, and prompts for
   approval or denial.
3. **Wallet -> IdP (`POST /wallet-return`):** The wallet form-POSTs `{token, signature?}`
   to `IDP_ORIGIN/wallet-return`. The IdP verifies `Origin === WALLET_ORIGIN` and
   live capability state, then renders a minimal same-origin **Continue** button
   without consuming the capability yet or needing cross-site cookies.
4. **Same-origin completion (`POST /interaction/:uid/wallet`):** Clicking
   **Continue** submits from `IDP_ORIGIN` to `IDP_ORIGIN`, allowing the browser to
   attach its `SameSite=Lax` interaction cookie for final Origin, cookie, client,
   eligibility, and single-use signature verification.

> **Navigation & header rules:**
> - Navigating back, reloading, or restoring from BFCache locks the wallet and
>   invalidates the handoff (`pagehide` listener); recover by starting a fresh
>   approval. Note that browsers may still hold POST payloads in session history
>   memory despite `no-store`.
> - Both IdP form pages and the wallet set `Referrer-Policy: strict-origin` (so
>   Chromium sends the `Origin` header on form POSTs without leaking URL paths or
>   queries) and `frame-ancestors 'none'`.
> - Keep `Cross-Origin-Opener-Policy` (`COOP`) unset (`unsafe-none`) on both origins
>   so popup `window.opener` messaging works; reverse proxies must preserve these
>   headers and never log POST bodies.

## Version 1 wire schemas

All schemas reject unknown fields (`z.object(...).strict()`). Identifiers and tokens
use unpadded `base64url` (`token` and `persona`: 43 chars / 32 bytes; `signature`:
86 chars / 64 bytes).

| Transport | Payload / behavior |
| --- | --- |
| `postMessage` (Wallet -> IdP opener) | `{version: 1, action: "ready"}` *(no wallet metadata or vault state)* |
| `postMessage` (IdP -> Wallet popup) | `{version: 1, action: "approve", token}` |
| `postMessage` (Wallet -> IdP opener) | `{version: 1, action: "signed", token, signature}` or `{version: 1, action: "denied", token}` |
| `POST /wallet-approval` (JSON request) | `{token, action: "context"}` \| `{token, action: "challenge", persona}` \| `{token, action: "cancel"}` |
| `POST /wallet-approval` (`context` response) | `{version: 1, audience, client, interaction, expiresAt}` *(Unix ms, <= 2 min from creation)* |
| `POST /wallet-approval` (`challenge` response) | Strict `gchat-v2` login challenge validated by `signApproval()` |
| `POST /approval` (Wallet form) | `token=<base64url>` |
| `POST /wallet-return` (IdP form) | `token=<base64url>` and optional `signature=<base64url>` *(omitted = denied)* |
| `POST /interaction/:uid/wallet` (IdP form) | `token=<base64url>` and optional `signature=<base64url>` |

## IdP interaction UI behavior

- **Minimal surface:** Displays the provider-resolved OIDC client ID and requested
  scopes (`openid`, `email`, `profile`). Uses zero browser storage, external
  assets, or analytics. CSP `form-action` allows only `'self'`, `WALLET_ORIGIN`, and
  the configured GoToSocial origin (required because Chromium checks `form-action`
  across OIDC post-submit redirects).
- **Accessible, privacy-preserving errors:** Live status regions announce waiting,
  blocked popups, completion, cancellation, closure, and timeouts. Unknown,
  malformed, and expired persona IDs return the same generic unavailable error
  (though CLI diagnostic challenge lookup intentionally works for active IDs and
  does not claim timing-attack resistance).

## Verification

- **Unit & HTTP suites (`npm run check && npm test`):** Cover Node/Web Crypto
  Ed25519 interoperability, field tampering, wrong client/interaction bindings,
  expiry, cancellation, server restarts, replay rejection, `postMessage` origin/source
  checks, forged HTTP `Origin` headers, missing cookies, and popup-after-fallback
  races.
- **Playwright Chromium suite (`npm run test:wallet-browser`):** Exercises both
  popup and cross-site (`localhost` vs. `127.0.0.1`) top-level POST approvals and
  denials, out-of-order concurrent tabs, keyboard navigation, blocked popups,
  timeouts, and masked 375px/1280px screenshots (cleaned up automatically; see
  [sensitive-logging.md](sensitive-logging.md)). Multi-engine (Firefox/Safari),
  physical mobile device, and full GoToSocial/Elk UI gates are tracked separately in
  [gotosocial-integration.md](gotosocial-integration.md) and `P2-3`/`P3-7`.
