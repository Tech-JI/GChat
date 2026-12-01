# Sensitive Logging Policy

## Boundary

GoToSocial v0.22.3 logging is unchanged: no source/configuration changes, output
filter, or suppression layer is applied to it. Its private integration artifacts
still contain OIDC callback codes, state, timestamps and potentially identifiers
in error messages. They are not secret-free logs. Access controls and retention
reduce exposure but do not remove it. Public deployment requires explicit review
and acceptance of this risk.

## Supported Service Launch

Use `npm run issuer`, `npm start`, `npm run wallet:web`, and `npm run worker --
--once` (omit `--once` for continuous operation). These launch `src/run-service.ts`,
which starts the service with dependency debug settings cleared and production
error handling, then reconstructs diagnostics from an allowlist of fixed event
names before forwarding either output stream. Unknown, malformed, oversized,
partial, and multiline output is replaced with `diagnostic_suppressed`. No raw
fallback is permitted. `npm run demo` uses the same capture boundary for its
children. Collect only supervisor output; do not attach a second collector to
the child process.

HTTP errors never log request/error objects. Provider errors and worker retries
emit fixed categories. Counts of these categories may be aggregated by service;
never label metrics with subjects, wallets, credentials, accounts, paths, request
IDs, interaction IDs, URLs, or arbitrary error strings. The reduced diagnostics
are deliberate: monitor readiness and process exits rather than retaining raw
errors for debugging. The supervisor preserves nonzero service exit status.

Directly launching a server entrypoint bypasses the output boundary. Its own
logging is sanitized, but unexpected dependency/import/runtime output is not a
reviewed diagnostic interface. Runtime failures before the supervisor executes,
OS/core dumps, a hostile runtime, and externally injected preload scripts are
outside this guarantee. Deploy with a trusted Node runtime and no `NODE_OPTIONS`,
`NODE_DEBUG`, `NODE_DEBUG_NATIVE`, or `DEBUG` in the launcher environment; disable
core dumps. Do not capture environment dumps or secret-bearing command lines.

CLI `sign` output and `inspect`/`list` metadata are intentional user outputs,
not diagnostics. Do not collect CLI stdout into logs or telemetry. Wallet errors
exclude arbitrary filenames and unknown exception details. Browser code does
not forward console/network data to telemetry. Browser integration screenshots
mask wallet identifiers and inputs, live in a private temporary directory, and
are removed on test completion, including ordinary failures. Process termination
can leave temporary directories behind.

## Integration Artifacts

Non-GoToSocial child output is sanitized before capture. Startup failures do not
echo GoToSocial output; worker/CLI subprocess failures do not print captured
buffers. GoToSocial log files retain raw content from every process lifetime in
the run, including restarts, inside the private `gts-integration-*` directory.
Files use mode 0600 and fresh run directories mode 0700. Do not upload these
directories as CI artifacts. Share only reviewed summary reports, never raw
configuration, databases, logs, traces, request bodies, or page HTML.

Assertion failures and third-party test runners can serialize actual/expected
values. Run tests only with disposable synthetic identities and private local
output; do not automatically publish raw failing test output. Review/redact any
failure report before sharing. No real wallet or production key material belongs
in a test run. Browser HAR, tracing, video, and console forwarding are not enabled.

## Retention

These are operator-enforced prototype limits, not an installed scheduler:

| Data | Retention and deletion |
| --- | --- |
| Sanitized service diagnostics and aggregate monitoring | At most 7 days; rotate daily and delete expired archives from every sink. |
| GoToSocial integration run directories, including raw logs and fixture databases/keys | Delete after review, within 24 hours of completion; never back up or upload. |
| Other test temporary directories and masked screenshots | Delete at test teardown; remove crash leftovers within 24 hours after confirming no test owns them. |
| Legacy `.local/*.log`, screenshots and old integration artifacts | Treat as sensitive; inventory and remove within 24 hours of adopting this policy, after confirming they are not active files. No automatic deletion of existing user files is performed by this change. |
| Deployed unchanged GoToSocial logs | Restrict to authorized operators, rotate daily, retain at most 24 hours, and exclude from general telemetry and backups. Configure retention in the storage/collector, not by altering emitted content. |
| Live authentication/expiration queue database, WAL and persona tombstones | No time-based file deletion: retain identity and job records for the deployment lifetime under the [P1-7 retention policy](backup-restore-retention.md). On decommission, resolve enforcement, stop services and delete the database and sidecars together. |
| Server database/key backups | No installed automatic backup. Operator-managed encrypted recovery copies have a seven-day lifetime under the [P1-7 runbook](backup-restore-retention.md); follow its invalidation and reconciliation gates before restoration. Logs/test artifacts are excluded. |
| User-controlled encrypted wallet exports | User controlled; never collected as diagnostics or removed by server retention tasks. |

Deletion does not guarantee physical erasure from snapshots, remote collectors,
filesystem history, or storage media. Operators must inventory those copies and
apply the same retention limits. Do not delete live SQLite/WAL files to satisfy
log cleanup. Follow the P1-7 restore runbook; automated tombstone compaction remains P2-6 work.

## Deployment Checks

There is no installed reverse-proxy or Elk deployment in this repository. The
[production deployment contract](production-deployment.md) defines their required
boundaries. Before adding one, require all of the following rather than assuming
P1-5 covers it:

- Disable request logging on authentication/wallet endpoints or use fixed route
  categories, numeric status, and aggregate counts only. Omit raw paths, query
  strings, client IPs, user agents, headers, bodies, and redirect locations.
- Review proxy error logs as well as access logs: error messages may contain full
  request lines. Disable unsafe error sinks or apply a fail-closed allowlist
  before any journal, container driver, disk buffer, or remote collector.
- Disable Elk/client telemetry, session replay, network/console forwarding, and
  dependency debug output. Do not attach identifiers to monitoring labels.
- Send disposable canaries through successful and failed redirects, malformed
  bodies, 4xx/5xx responses, upstream outages, restarts and startup failures.
  Search every retained diagnostic sink, including CI and collector buffers.
  Check URI-encoded and serialized forms as well as exact values.
- Verify permissions, rotation/deletion, collector ordering, and service exit
  monitoring. Record unchanged GoToSocial logs as an explicit exception, never
  as a passing secret-free assertion.

`test/logging.test.ts` exercises stream framing/allowlisting, malformed/oversized
output, HTTP success/rejection/restart, startup errors and worker upstream failure.
`test/http.test.ts` checks real OIDC flow secrets against captured diagnostics,
including restart, stale approval and reused-code failures. The pinned GoToSocial
integration remains a separate compatibility gate; it does not assert that raw
GoToSocial callbacks are safe to log.
