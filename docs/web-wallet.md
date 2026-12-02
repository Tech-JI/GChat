# Web Wallet

The wallet is a standalone application on its own origin. No extension, daemon,
PWA installation, File System Access API, or server backup account is required.
Elk remains the planned GoToSocial account client, not the wallet or OIDC UI.
The existing pinned Elk fixture disables telemetry and PWA features and blocks
third-party browser requests; public Elk deployment still requires the privacy
checks in [GoToSocial integration](gotosocial-integration.md#elk-acceptance).

## Configuration

Run `npm run wallet:web` with `WALLET_ORIGIN` (default
`http://127.0.0.1:3002`), `IDP_ORIGIN`, `ISSUER_ORIGIN`, and
`ISSUER_PUBLIC_KEY`. The key is public, operator-provisioned trust configuration;
it must match the issuer and admission verifier. Without it the wallet supports
backup restoration and approval, but credential acquisition and registration are
disabled. Do not learn a replacement trusted key from a credential import.

Configure the same `WALLET_ORIGIN` on issuer and IdP. Browser issuance endpoints
require that exact Origin. Admission endpoints permit the exact wallet Origin
and retain originless CLI access. Neither uses cookies. The operator endpoints
are not exposed through wallet CORS. Public deployments require distinct HTTPS
origins and the proxy contract in [production deployment](production-deployment.md).
The wallet CSP permits only its own scripts/workers/styles and configured service
connections. There are no third-party assets, telemetry, or service workers.

## User Workflow

1. Create a vault with a passphrase of at least 12 UTF-8 bytes. Creation probes
   Web Crypto Ed25519 support before committing storage. The wallet requests
   persistent storage and reports denial without blocking use.
2. Request issuer approval. The request reference is not a bearer token. Present
   it to the operator through the operator's eligibility-verification process.
   Check approval to see pending, approved, denied, or expired status; approval
   does not happen automatically. Receive the credential explicitly after approval.
3. Choose a current credential and an absolute expiration within seven days.
   Confirm creation. The wallet generates an independent Ed25519 key, commits it
   encrypted before registration, generates a randomized BBS proof, and validates
   the returned receipt against the saved key and expiration.
4. Export the full wallet using a separate backup passphrase. Standard file
   downloads are the baseline. The export indicator means a file was generated,
   not that it was safely saved or tested. A single-record export uses the CLI's
   encrypted backup format and can be restored with `wallet restore`.
5. To restore, create or unlock a vault and import an encrypted browser collection
   or CLI backup. The whole candidate collection is validated before commit;
   conflicts fail closed. Plain credential JSON and version-1 CLI credential
   envelopes have a separate explicitly confirmed, pinned-key import control.

The wallet lists expired credentials, absolute persona deadlines, unknown issuer
metadata, incomplete registrations, and unknown GoToSocial account associations.
It does not infer a GoToSocial account from an IdP receipt. Registration does not
reveal a shared credential identifier. Existing popup approvals remain explicitly
confirmed and bound to the selected persona and provider-resolved client.

## Operator Approval

The issuer provides the following authenticated operator APIs, using the same
`ISSUER_ADMIN_TOKEN` / `ISSUER_ADMIN_TOKEN_FILE` as the diagnostic CLI issuance:

- `GET /credential-requests`: pending and decided request references, deadlines,
  and states, never the browser bearer tokens.
- `POST /credential-decision`: strict JSON `{ "id": "REQUEST_REFERENCE",
  "state": "approved" }` or `"denied"`. Only pending requests can be decided.

The operator must verify eligibility and match the request reference before
approving. The wallet never receives an operator token. Operator tools must read
credentials from private files, not put them into shell history or logs.
Browser APIs are POST-only `/credential-request`, `/credential-status`, and
`/credential-issue`. Request capabilities remain in memory and JSON bodies, never
URLs or persistent wallet records. Requests expire after five minutes, are bounded
to 1,000 entries, and disappear on issuer restart. Approved issuance is one-use.
The legacy `/approve` and `/issue` CLI contract is unchanged.

## Crypto And Failure Boundaries

BBS verification, proof generation, scrypt, vault decryption/encryption and persona
registration run in a same-origin worker. This preserves UI responsiveness, not
isolation from malicious same-origin JavaScript. The pinned BBS implementation is
unchanged: a build adapter supplies only UTF-8 constants and Web Crypto randomness
for its Node platform calls. Node and browser share protocol byte serialization.
Scrypt remains `N=32768, r=8, p=1` using `@noble/hashes`; AES-256-GCM formats and
AAD are unchanged. No algorithm fallback is used.

The acceptance baseline is Playwright Chromium 159 (secure context), including
Web Crypto Ed25519, IndexedDB, workers, standard file inputs and downloads. Other
engines and physical mobile KDF performance remain P2-3 acceptance work; this is
not a claim of browser-matrix support. Unsupported crypto fails closed.

Explicit lock, page exit, and five-minute inactivity drop vault keys; in-flight
registration cannot commit into a newly unlocked session. Pending keys survive a
lost registration response, but there is no reconciliation API or retry with the
same key. Request a new persona only after considering the potentially committed
old registration. A lost issuance response consumes approval and requires a new
request. Service failures and restart-invalidated challenges produce sanitized
recovery states, never response bodies or crypto exceptions.

Site-data deletion, profile loss, and forgotten passphrases cannot be recovered
without a usable export. Credentials cannot regenerate independent persona keys.
Restoration never changes absolute expiration or reactivates server accounts.

## Verification

`npm run check`, `npm test`, and `npm run test:wallet-browser` cover the application
and existing foundations. The browser gate uses real issuer/IdP processes for
operator-approved issuance, two independent registrations (server verification
of browser BBS proofs and Ed25519 signatures), desktop/375px layouts, encrypted
export, Node-side validation, CLI-compatible export, and fresh-profile restore.
Playwright assertions use accessible names and live regions, create the vault
through keyboard activation, check visible focus and wrong-passphrase recovery,
and verify lock clears the passphrase before a successful unlock. The IdP
component test checks semantic regions/status/alert roles and HTML escaping. The
vault unit suite covers migration, tampering, quota failures, multi-tab conflicts,
locking, persistence denial, and ensures plaintext secrets/provider fields are
absent from IndexedDB and exports. Screenshots mask private UI content and are
removed with fixture directories. Browser coverage remains Chromium-only; it
does not establish support for other engines, physical mobile KDF performance,
or assistive-technology combinations. Full GoToSocial/Elk browser acceptance
remains a separate integration gate.
