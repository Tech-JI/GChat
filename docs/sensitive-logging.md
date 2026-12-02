# Sensitive Logging and Artifact Retention Policy

GChat enforces a strict **fixed-event allowlist** across all repository-owned
services so authorization codes, tokens, cookies, BBS credentials, zero-knowledge
proofs, private keys, URLs, and raw exception strings never reach stdout/stderr or
monitoring sinks.

> **Explicit GoToSocial exception:** By project policy, GoToSocial v0.22.3 is run
> completely unmodified (with no output wrapper or log filter). Its `info` logs
> record OIDC callback `code`, `state`, and timestamps. Treat GoToSocial logs as
> **secret-bearing data**: isolate them in `0600` operator-only files, never upload
> them to CI or telemetry, and delete them within **24 hours**.

## Supervised service launch (`src/run-service.ts`)

Always start services via the supervised npm scripts:

```sh
npm run issuer
npm start                # IdP
npm run wallet:web       # Web wallet
npm run worker           # Continuous expiration worker (append `-- --once` for single batch)
```

*(Note: `npm run demo` applies the exact same supervisor wrapper to its child
processes.)*

How the supervisor protects output:

1. **Sanitized child environment:** Clears `NODE_OPTIONS`, `NODE_DEBUG`,
   `NODE_DEBUG_NATIVE`, and `DEBUG` before spawning the service.
2. **Strict event allowlist:** Parses child stdout/stderr line-by-line and forwards
   only known fixed event tokens (e.g., `issuer_ready`, `idp_ready`, `wallet_ready`,
   `provider_error`, `expiration_retry`). Any unknown, multiline, partial, or
   oversized line is replaced with `diagnostic_suppressed`.
3. **Zero identifier labels:** HTTP and provider errors never serialize `req`, `res`,
   URLs, query strings, paths, persona IDs, interaction UIDs, or `Error.message`.
   Aggregate metrics may count event categories per service only.

Operational cautions:

- Running `tsx src/idp-server.ts` directly bypasses the outer stream allowlist—only
  collect output from the supervisor process.
- Disable OS core dumps and never log environment variables or CLI stdout (`wallet
  sign`, `inspect`, and `list` intentionally print user-requested signatures or
  metadata to stdout).

## Test and integration artifacts

- **GoToSocial integration runs (`.local/gts-integration-*`):** Created with `0700`
  directory permissions and `0600` files. Non-GoToSocial child streams are
  allowlist-filtered, and subprocess failures never dump raw GoToSocial logs to the
  terminal. Never upload `.local/gts-integration-*` to CI; share only reviewed
  summary JSON.
- **Playwright browser gates:** Browser HARs, traces, videos, and console forwarding
  are disabled. Temporary UI screenshots mask wallet inputs/IDs inside a private
  temp directory and are deleted automatically on teardown (clean up any `SIGKILL`
  leftovers within 24 hours).
- **Test runners:** Only run tests with synthetic disposable keys/identities, and
  review/redact any raw assertion diff before sharing externally.

## Retention schedule

*(Prototype operators must enforce these windows via host cron/logrotate; no
background deleter is bundled.)*

| Artifact / state | Max retention | Handling rules |
| --- | --- | --- |
| **Sanitized service diagnostics & aggregate counts** | **7 days** | Rotate daily and purge expired logs from all local/remote sinks. |
| **Deployed GoToSocial raw logs** | **24 hours** | `0600` in a `0700` operator directory; rotate daily; exclude from telemetry and backups. |
| **`.local/gts-integration-*` & legacy `.local/*.log`** | **24 hours** | Delete within 24h of test completion; never back up or upload to CI. |
| **Playwright temp dirs & masked screenshots** | **Teardown** *(<= 24h on crash)* | Deleted automatically when tests finish; sweep orphaned temp dirs within 24h. |
| **Encrypted server backups** | **7 days** | Managed under [backup-restore-retention.md](backup-restore-retention.md); logs excluded. |
| **Live `AUTH_DB` (personas & expiration jobs)** | **Deployment lifetime** | Never delete live `.db`/`-wal`/`-shm` files during log cleanup! Retained as uniqueness/reconciliation tombstones until full service decommission. |
| **User encrypted wallet exports** | **User-controlled** | Local to users; never collected or deleted by server scripts. |

## Reverse-proxy, Elk, and canary checks

Before placing an external reverse proxy or Elk instance in front of GChat (see
[production-deployment.md](production-deployment.md)):

1. **Proxy access & error logs:** Disable request logging on IdP, issuer, wallet, and
   Elk routes (or emit fixed route categories + status counts only). Audit **error
   logs** too—web servers often log full request URLs and query strings on upstream
   errors.
2. **Client telemetry:** Keep Elk telemetry, PWA caching, session replay, and remote
   error reporting disabled.
3. **Secret canary sweep:** Push unique canary strings through normal logins, failed
   callbacks, malformed bodies, 4xx/5xx errors, upstream outages, and restarts, then
   search every non-GoToSocial log/journal/collector for raw, JSON-escaped, and
   URL-encoded matches.

Automated regression suites (`test/logging.test.ts` and `test/http.test.ts`) verify
line framing, oversized/malformed output suppression, startup/upstream failures, and
canary absence across full OIDC flows.
