# Wallet Storage And Backups

## Format And Migration

New files use a strict envelope with `format: "gchat-wallet"`, `version: 1`,
`kind` (`credential`, `persona`, `receipt`, or `backup`), and `payload`.
Credential and persona payloads use the existing version 1 schema; receipt
versioning is provided by the envelope. Each schema rejects unknown fields.
Unknown versions, types, encryption parameters, and malformed payloads fail closed.
Credential signatures and persona key pairs are validated before use; receipts
must match the key and any recorded requested expiration.

Historical unversioned and version 1 bare credential/key records and bare receipts
remain readable. Migration validates them and writes current envelopes to unused
paths. It never overwrites or deletes originals or invents missing issuer metadata.

```sh
npm run wallet -- migrate --file .local/alice.json --output .local/protected/alice.json --passphrase-file /private/wallet-passphrase
```

Omit `--passphrase-file` to migrate plaintext to the current plaintext schema.
A persona migration includes its `.persona.json` receipt when present.

## Encryption

Every wallet command accepts `--passphrase-file PATH`. It unlocks encrypted inputs
and encrypts new credential, persona-key, and receipt files. Plaintext inputs may
be used with it, allowing migration or creation from a legacy credential.
There is no secret command-line argument or environment-variable interface.
The passphrase file must be an owned regular file without group/other access;
symlinks are rejected. One terminal LF or CRLF is removed; other whitespace is
significant. Passphrases must be at least 12 UTF-8 bytes; use a long randomly
generated passphrase stored separately from wallet data, preferably in a password
manager or on separately protected media. Do not keep the passphrase alongside
backups or commit it to source control. File-based input is not a platform keychain.

Encrypted files use `format: "gchat-wallet-encrypted"`, version 1, AES-256-GCM,
a fresh 12-byte nonce, a 16-byte authentication tag, and a fresh 32-byte scrypt
salt per file. Fixed scrypt parameters are N=32768, r=8, p=1, with a 32-byte key.
The format/version/algorithm identifiers are authenticated as fixed additional
data; the complete typed plaintext envelope is encrypted. Unsupported parameters
are rejected before key derivation. Wrong passphrases and authentication failures
produce a generic error without disclosing plaintext. Derived key buffers are
cleared, but JavaScript strings, process memory, swap, and crash dumps cannot be
reliably erased. Encryption does not protect an unlocked or compromised device.
Filenames, file sizes, and filesystem timestamps remain visible.

Without this option, new CLI storage is plaintext. The browser vault is always
encrypted. Lost passphrases and missing persona keys cannot be recovered. Changing
a passphrase currently requires a separately protected plaintext migration followed
by encrypted migration for CLI files; there is no in-place rotation command. Avoid
this procedure unless the intermediate storage is secure.

## Browser Vault

`src/browser-vault.ts` is the storage foundation used by the [web wallet](web-wallet.md). It
stores one strict `gchat-browser-vault` version-1 envelope in IndexedDB. The
ciphertext contains a full `gchat-wallet-collection` with credentials, hidden
values, persona keys, receipts, and identifying metadata. It never writes wallet
records to localStorage, cookies, or caches.

The vault derives an AES-256-GCM key with the same bounded scrypt parameters as the
CLI format, authenticates the format and algorithm identifiers as additional data,
and holds only the Web Crypto key in memory. `lock()` and the default five-minute
inactivity timer clear the unlock state. The vault rejects unsupported versions or
parameters, wrong passphrases, tampering, malformed records, duplicate records,
provider artifacts, and consumed approvals/challenges. Credential authenticity is
checked through the BBS verifier supplied by the wallet application; persona
Ed25519 key pairs and receipts are checked by the vault.

Related records are committed using a read/write transaction and a revision check.
A persona key may be stored before registration and later completed only by its
matching receipt. A stale tab or conflicting update is rejected. Quota and
transaction errors leave the previously committed collection intact. `merge()`
validates a complete candidate collection before commit.

`exportFile()` returns a separately passphrase-encrypted version-1 full-wallet
collection for standard browser download. `importFile()` validates the entire
candidate before merging and accepts the CLI's encrypted version-1 record or
backup envelopes without silently changing their parameters. The export marker
tracks only that export was attempted, not that a download was saved, copied, or
restored successfully. The browser application must request persistent storage via
`BrowserVault.persistence()`, handle denial and quota failure, and use
`benchmarkKdf()` on supported mobile browsers. Clearing site data or losing a
browser profile still destroys the local copy; encrypted exports are the recovery
path. Browser onboarding, file pickers/downloads, worker crypto and popup approval
are implemented. `exportRecordFile()` produces a CLI-compatible encrypted backup
for one selected credential or persona without marking the full wallet backed up.
Top-level redirect fallback remains P2-2 work.

## Backup And Restore


```sh
npm run wallet -- backup --file .local/protected/alice.json --output /private/backups/alice.json --passphrase-file /private/wallet-passphrase
npm run wallet -- restore --file /private/backups/alice.json --output .local/restored/alice.json --passphrase-file /private/wallet-passphrase
```

Backup and restore require a passphrase file. Back up each credential and each
persona separately. A persona backup contains its private/public key, audience,
known issuer and expiration, and matching receipt if available. A credential backup
contains the BBS credential, hidden values, public issuer key and known issuer.
Backups are encrypted typed envelopes with an allowlisted payload, not directory
archives. Provider databases, signing/cookie keys, OIDC sessions, grants, codes,
access/refresh tokens, approval tokens, and admission/login challenges are not
accepted. Extra fields and incompatible records are rejected. Keep backups outside
the wallet listing directory, which intentionally lists only live wallet records.

Restore is local and offline: it makes no issuer, IdP, or GoToSocial requests and
never restores server/provider state. Consumed approvals and challenges remain
consumed at their issuing service. Restoring a key is not account reactivation,
registration reconciliation, revocation reversal, or account recovery. Absolute
expiration dates are preserved. Expired records remain inspectable but unusable;
incomplete registrations stay incomplete. Server eligibility checks remain
authoritative, including revocation not visible to an offline wallet. Never restore
an old provider database as part of wallet restoration; follow the separate
[server backup, restore, and retention policy](backup-restore-retention.md).

Files are mode 0600 and newly created directories mode 0700. Writes use a synced
private temporary file and atomic no-overwrite publication, then sync the parent
directory. Existing directories must already be private and trusted. A process
crash can leave a private temporary file; inspect and remove stale `.tmp` files
only when no wallet process is writing. Key and receipt publication is not a
multi-file transaction: interruption can leave a key without a receipt. Preserve
that key, inspect the result, and restore again to a fresh destination if needed.
Never overwrite a key or assume a failed registration did not reach the server.

Migration retains plaintext originals. After verifying the migrated files and a
test restore, deliberately retire originals and obsolete backups according to the
operator's retention policy. Deletion cannot guarantee erasure from SSDs, snapshots,
or cloud history. Backup copies extend the lifetime of secrets; restrict access and
retain them only as long as needed. All BBS secrets and persona private keys remain
local to the wallet and its explicitly selected backups; only proofs and signatures
leave the wallet during the existing admission and login flows.
