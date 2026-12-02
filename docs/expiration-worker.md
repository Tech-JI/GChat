# External GoToSocial Expiration Worker

The expiration worker (`src/expiration-worker.ts`) enforces persona deadlines on
GoToSocial without patching GoToSocial or touching GoToSocial's SQLite database.

While the GChat IdP immediately blocks new logins at `now >= persona.expiresAt`,
already-issued GoToSocial OAuth tokens stay active until this worker suspends the
account via GoToSocial's admin HTTP API.

## How suspension works (and why acknowledgment is required)

On GoToSocial v0.22.3, the worker calls three admin endpoints:

1. `GET /api/v1/admin/accounts?local=true&email=<sub>@personas.invalid` — Finds the
   exact local account matching the persona's synthetic email.
2. `GET /api/v1/admin/accounts/{id}` — Checks current suspension state.
3. `POST /api/v1/admin/accounts/{id}/action` (`type=suspend`) — Suspends the account.

> **Destructive action warning:** In GoToSocial v0.22.3, **suspending an account
> triggers asynchronous account deletion**—not a reversible login lock. It can
> delete posts, media, follows, and account metadata, and dispatch federated
> `Delete` activities. Because of this, the worker refuses to start unless you
> explicitly set `GTS_EXPIRATION_ACTION=suspend-and-delete`.

What "completed" means:

- Once GoToSocial's admin API confirms the account is suspended, old OAuth tokens
  can no longer verify credentials or create posts (while other unexpired personas
  keep working).
- Completion confirms **API suspension**, not that GoToSocial's background cleanup
  has wiped every local database/media byte or that federated peers honored deletion.

## Setup and configuration

### 1. Ensure the IdP uses a shared durable SQLite path

Start the IdP with `AUTH_DB` **before** registering personas (`npm run demo` uses
`.local/auth.db` automatically):

```sh
export AUTH_DB="$PWD/.local/auth.db"
npm start
```

Personas, `oidc-provider` records, and expiration jobs live together in this SQLite
database (never inside GoToSocial's database directory).

### 2. Provision a dedicated GoToSocial operator token

Create a permanent non-persona GoToSocial admin account (outside the temporary
persona OIDC flow so the operator never auto-expires) and obtain a **user** OAuth
access token with scopes:

```text
admin:read:accounts admin:write:accounts
```

*(Client-credentials / application tokens are rejected by GoToSocial's admin API.)*
Save the token in an owned `0600` regular file inside a `0700` directory—never pass
tokens on the command line.

### 3. Start a single worker instance

Run **one** worker per `AUTH_DB` / GoToSocial origin (multi-worker leases are not
implemented):

```sh
export AUTH_DB="$PWD/.local/auth.db"
export GTS_ORIGIN="http://127.0.0.1:8080"
export GTS_ADMIN_TOKEN_FILE="/private/path/to/operator-token"
export GTS_EXPIRATION_ACTION="suspend-and-delete"
npm run worker
```

- **Polling & single-shot mode:** `EXPIRATION_POLL_MS` defaults to `1000` (valid
  range: `100`–`60000`). Pass `--once` (`npm run worker -- --once`) to process a
  single batch of up to 100 due jobs and exit.
- **Origin & email safety:** Use `https://` for non-loopback deployments (see
  [production-deployment.md](production-deployment.md)). The worker rejects URLs
  with embedded credentials, disables HTTP redirects, uses bounded request timeouts,
  and must match the GoToSocial origin derived from the IdP's `GTS_REDIRECT_URI`.
  Keep `@personas.invalid` exclusive to this IdP and keep `oidc-link-existing: false`
  in GoToSocial.

## Reliability, retries, and eventual consistency

- **Two-phase account binding & confirmation:**
  1. On the first exact local email match, the worker durably records the GoToSocial
     account `id` in SQLite *before* posting `suspend` (ambiguous, remote, or
     changed email mappings fail closed).
  2. After posting `suspend`, a subsequent poll verifies `suspended === true` via
     `GET /api/v1/admin/accounts/{id}` (using the saved ID even if suspension
     cleared the account's email) before marking the job complete. If the worker
     crashes mid-request, restarting reconciles cleanly.
- **Backoff & late provisioning:** Jobs never run before `expiresAt`. HTTP errors,
  timeouts, conflicts, and `404`s (missing accounts) retry with exponential backoff
  from **1s up to 60s**. Missing accounts stay pending on purpose because a user may
  register a persona at the IdP and finish GoToSocial OIDC provisioning later.
- **Eventual enforcement:** During worker downtime, queue backlogs, rate limits, or
  GoToSocial background processing, expired GoToSocial OAuth tokens and already-open
  streams can remain usable past `expiresAt`. Monitor worker exits,
  `expiration_retry` events, overdue job age, disk space, and operator token
  validity.
- **Privacy & database retention:** `AUTH_DB` stores only persona IDs, public keys,
  `expiresAt`, queue state, and OIDC payloads—never BBS credentials, proofs, or
  person-level identifiers. Expired persona rows and completed jobs are kept as
  uniqueness and restore-reconciliation tombstones (see
  [backup-restore-retention.md](backup-restore-retention.md)).

## Test coverage

- **Unit & crash tests (`npm test`):** Verify future-job exclusion, origin
  isolation, exponential backoff, late account provisioning, crash-after-suspend
  confirmation, and persona-scoped OIDC revocation.
- **Real GoToSocial gate (`npm run test:gotosocial`):** Runs repeated fresh worker
  processes against unmodified GoToSocial v0.22.3, confirming that pre-expiry tokens
  are rejected after suspension while unexpired personas remain unaffected.
