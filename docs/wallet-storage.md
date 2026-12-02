# Wallet Storage, Encryption, Migration, and Backups

GChat wallets store credentials, independent Ed25519 persona keys, and registration
receipts locally—either as `0600` JSON files via the CLI (`src/wallet-cli.ts`) or
inside an encrypted IndexedDB vault in the browser (`src/browser-vault.ts`).

All BBS secrets and persona private keys stay local to the wallet and user-created
backups; only zero-knowledge presentations and challenge signatures ever leave the
wallet.

## CLI file envelopes and migration

Current CLI files use a strict version 1 envelope (`z.object(...).strict()`):

```json
{
  "format": "gchat-wallet",
  "version": 1,
  "kind": "credential | persona | receipt | backup",
  "payload": { "...": "..." }
}
```

- **Fail-closed validation:** Unknown versions, kinds, encryption parameters, or
  extra fields are rejected. Before use, BBS credential signatures and Ed25519
  public/private key pairs are cryptographically verified, and `.persona.json`
  receipts must match the persona's public key and requested `expiresAt`.
- **Legacy migration:** Older unversioned or bare version-1 files remain readable
  and can be upgraded to current envelopes (optionally adding encryption) without
  overwriting or deleting the originals:

  ```sh
  npm run wallet -- migrate \
    --file .local/alice.json \
    --output .local/protected/alice.json \
    --passphrase-file /private/wallet-passphrase
  ```

  Omit `--passphrase-file` to migrate to an unencrypted version-1 envelope. Migrating
  a persona automatically migrates its adjacent `.persona.json` receipt if present.

## Passphrase encryption (`--passphrase-file`)

By default, CLI files are stored as plaintext JSON (`0600`), while the browser vault
is **always** encrypted. Pass `--passphrase-file PATH` to any CLI command to unlock
encrypted inputs and encrypt newly written credentials, personas, receipts, and
backups.

| Parameter | Value |
| --- | --- |
| Envelope format | `format: "gchat-wallet-encrypted"`, `version: 1` |
| Cipher | `AES-256-GCM` (fresh 12-byte nonce + 16-byte auth tag per file) |
| Key derivation | `scrypt` (`N=32768, r=8, p=1`, 32-byte key, fresh 32-byte salt per file) |
| Authenticated AAD | Fixed format, version, and algorithm identifiers |

Passphrase and file-handling rules:

- **No CLI flags or env vars for secrets:** Passphrases are read only from an owned
  regular `0600` file (no symlinks). A single trailing `LF` or `CRLF` is stripped;
  all other whitespace counts.
- **Minimum length:** At least **12 UTF-8 bytes**. Use a strong random passphrase
  kept in a password manager or separate medium—never next to backups or in git.
- **No recovery or in-place rotation:** Wrong passphrases or tampered ciphertexts
  fail with a generic error. Lost passphrases cannot be recovered. Rotating a CLI
  passphrase currently requires migrating to a secure temporary plaintext location
  and re-migrating with the new passphrase.
- **Host limits:** Derived key buffers are zeroed after use, but JS strings, swap,
  crash dumps, filenames, file sizes, and timestamps remain visible to a compromised
  or unlocked OS.

## Browser IndexedDB vault (`src/browser-vault.ts`)

The [web wallet](web-wallet.md) stores a single `gchat-browser-vault` (version 1)
encrypted record in IndexedDB containing a `gchat-wallet-collection` of all
credentials, hidden secrets, persona keys, receipts, and metadata. Nothing is ever
written to `localStorage`, `sessionStorage`, cookies, or Cache APIs.

- **Same crypto baseline:** Uses the same `scrypt` (`N=32768, r=8, p=1`) +
  `AES-256-GCM` parameters and AAD checks as the CLI, holding only the non-exportable
  Web Crypto `CryptoKey` in memory while unlocked.
- **Auto-lock:** Calling `lock()`, hiding/closing the tab, or 5 minutes of
  inactivity clears the in-memory key.
- **Transactional concurrency:** Updates run inside an IndexedDB read/write
  transaction with a monotonic revision check so stale tabs cannot clobber newer
  writes, and quota/transaction errors leave prior data intact. A persona key can be
  saved before network registration and later completed only by its matching receipt.
- **Import/export interoperability:**
  - `exportFile()` creates a passphrase-encrypted full-wallet collection download.
  - `exportRecordFile()` creates a single-record CLI-compatible encrypted backup
    (without marking the full wallet as backed up).
  - `importFile()` validates the entire candidate file before merging and accepts
    both full-wallet exports and encrypted version-1 CLI backups/records.
- **Persistence caveats:** The app requests durable storage via
  `BrowserVault.persistence()` (and provides `benchmarkKdf()` for device testing),
  but clearing site data or losing a browser profile still wipes IndexedDB—keep
  external encrypted exports.

## CLI backup, restore, and crash safety

Backups always require `--passphrase-file` and back up one credential or one persona
(including its adjacent receipt) per file:

```sh
npm run wallet -- backup --file .local/protected/alice.json --output /private/backups/alice.json --passphrase-file /private/wallet-passphrase
npm run wallet -- restore --file /private/backups/alice.json --output .local/restored/alice.json --passphrase-file /private/wallet-passphrase
```

Important boundaries:

- **Wallet records only:** Backups use an allowlisted schema and reject OIDC
  databases, server signing/cookie keys, sessions, tokens, issuance approvals, and
  login challenges. Store backup files outside the live `--directory` used by
  `wallet list`.
- **Offline restore:** `restore` makes zero network calls. It preserves original
  `expiresAt` timestamps and incomplete-registration states; it cannot renew expired
  personas, reverse server-side suspension, or reconcile missing receipts. Never
  restore an old server database as part of a wallet restore (see
  [backup-restore-retention.md](backup-restore-retention.md)).
- **Atomic file writes:** New directories use `0700` and files use `0600`, written
  via `fsync`ed `.tmp` files, atomic no-overwrite rename, and parent-directory
  `fsync`. Because writing a persona key file and its `.persona.json` receipt file
  spans two files, an interrupted `restore` can leave a key without its receipt—keep
  the key, inspect with `wallet inspect`, and re-run `restore` to a fresh output
  path rather than overwriting keys.
- **Retiring old files:** `migrate` leaves plaintext originals untouched until you
  verify the encrypted output and test a restore. Remember that `rm` does not
  guarantee physical erasure on SSDs, copy-on-write filesystems, or cloud sync
  folders.
