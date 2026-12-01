# External GoToSocial expiration worker

## Behavior and consequences

No GoToSocial patch is required. On v0.22.3 the worker uses:

- `GET /api/v1/admin/accounts?local=true&email=...` for an exact persona-email mapping.
- `GET /api/v1/admin/accounts/{id}` to inspect suspension state.
- `POST /api/v1/admin/accounts/{id}/action` with `type=suspend` to expire access.

**GoToSocial suspension invokes account deletion processing. This is not a
reversible login lock. It can remove posts, media, relationships, and other
account data and send federated deletion activities.** This implementation
therefore requires `GTS_EXPIRATION_ACTION=suspend-and-delete` explicitly. No
suspension is automatically enabled against an existing deployment.

The real integration test verifies that a token issued before expiry can no
longer verify credentials or create posts after suspension. It also verifies
that a nonexpired account remains usable. This is behavioral invalidation of
existing access, not a claim that every token row was individually deleted.
Completion means the admin API confirms suspension; it does not certify that all
asynchronous cleanup or remote deletion has finished. Remote copies may persist.

## Configuration

Run the IdP with a durable queue path **before registering accounts**:

```sh
export AUTH_DB="$PWD/.local/auth.db"
npm start
```

The other IdP environment variables from README.md are still required. The demo
uses this database by default and records it in `.local/demo.json`. Personas,
OIDC model records, and expiration jobs share this authentication-layer SQLite
database, separate from GoToSocial's database. Legacy jobs remain intact, but
persona keys/records from a previous in-memory IdP cannot be reconstructed from
them.

Obtain a GoToSocial user access token for a dedicated operator with admin rights
and scopes `admin:read:accounts admin:write:accounts`. Use the normal application
OAuth authorization flow. A client-credentials/application token is insufficient.
Do not give ordinary persona users administrative roles or tokens. Keep the
operator account outside the temporary-persona enrollment flow, so expiration of
the operator cannot disable the worker. Manual revocation and persistent *user*
accounts remain out of scope; the operator is a service-administration prerequisite.

Run one worker per queue/GoToSocial origin:

```sh
export AUTH_DB="$PWD/.local/auth.db"
export GTS_ORIGIN="http://127.0.0.1:8080"
export GTS_ADMIN_TOKEN_FILE="/private/path/to/operator-token"
export GTS_EXPIRATION_ACTION="suspend-and-delete"
npm run worker
```

Provision the token file as an owned regular file, mode 0600, in a private
0700 directory. Never paste the token into argv or shell history. See
[production deployment boundaries](production-deployment.md) for service ownership,
rotation, shared-database trust, proxy controls, and failure handling.

Use HTTPS for non-loopback origins. The worker does not follow redirects, does
not accept a URL with embedded credentials, and uses bounded request timeouts.
The IdP and worker must share the same authentication database file and agree on GoToSocial's origin;
the IdP derives the origin from its configured GoToSocial callback, never from a
user request. Keep the `.invalid` persona-email convention exclusive to this IdP,
and leave OIDC email-based account linking disabled.

`EXPIRATION_POLL_MS` defaults to 1000 (range 100 to 60000). `npm run worker --
--once` processes one batch and exits, for supervisors/scheduled runs. Protect the
environment and queue directory; new queue files are created with mode 0600. Do
not store this database in GoToSocial's database path.

Provider account resolution rechecks the persona's original absolute `expiresAt`
for reused authorization sessions, authorization-code exchange, and UserInfo.
At `expiresAt <= now`, the lookup fails and all OIDC model rows carrying that
account ID are transactionally deleted, including sessions, grants, codes, and
tokens. This is account-scoped and does not change the stored persona expiry.
The deployment enables only the authorization-code grant and does not expose
token introspection. GoToSocial application tokens are enforced only by the
separate eventual suspension worker. Requests already accepted and active
streams may outlive the boundary. OIDC records for personas not yet encountered
at the boundary may remain stored until normal expiry; their presence does not
mean they remain usable. Restoring a backup can resurrect consumed artifacts
and requires invalidating provider sessions and tokens before serving traffic.

## Reliability and privacy

The authentication database stores persona ID, authentication public key,
absolute expiration, operational expiration-job metadata, and OIDC provider model
payloads. It never stores BBS credentials, presentations, hidden values, or
verified-person identifiers. Expired persona records are retained to prevent ID
and key reuse. Startup never deletes jobs or provider records. Expired provider
records are ignored; automatic cleanup is not yet implemented because one-use
and grant reconciliation records must not be removed prematurely.

Admission/login challenges and issuer manual approvals remain ephemeral. An issuer
or IdP restart invalidates outstanding challenges/approvals; request fresh ones.
Consumed proofs cannot be replayed after restart because accepted challenges are
not restored. Provider sessions, grants, tokens, and unconsumed codes persist with
their original expirations; consumed codes stay consumed. Restoring an older backup
can resurrect them, so backup restoration requires explicit session/token
invalidation. Backups include signing keys and bearer-token state and must be
protected separately from source and logs.

Registration atomically commits the persona and expiration job, but a lost HTTP
response can leave a committed persona. There is no persona-key-authenticated
receipt/reconciliation endpoint, so full registration retry idempotency is not
claimed. Jobs cannot run before their stored expiration date. Processing uses batches of
100 with per-job backoff from one second up to one minute. HTTP errors, timeouts,
conflicts, and missing accounts remain retryable. Missing accounts are deliberately
not marked complete: an OIDC registration already in flight can finish late.

The first exact local email match is durably bound to a GoToSocial account ID
before submission. Ambiguous, remote, or changed email mappings fail closed.
After submission, a later poll must confirm suspension. A restart after an
accepted action therefore reconciles the existing result instead of assuming
that the action failed. Already-completed jobs are skipped. Run only one worker;
this prototype does not implement multi-worker leases.

This is **eventual enforcement**, not an exact-time guarantee. Under normal light
load, the next poll starts the action, which GoToSocial processes asynchronously.
During downtime, backlog, rate limiting, or API failures, old application tokens
can remain usable beyond their expiration date. Monitor worker failures, backlog,
oldest overdue job, queue disk health, and operator-token validity. The current
CLI emits counts/errors without persona identifiers, but is not a full monitoring
system. A deployment requiring fail-closed exact deadlines needs native checks or
an authorization gateway instead.

## Tests and remaining limits

`npm test` covers future-job exclusion, origin separation, persistence, retries,
late provisioning, asynchronous confirmation, duplicate suppression after
completion, and mismatched mappings. `npm run test:gotosocial` runs the real
worker in repeated fresh processes against pinned GoToSocial, proving restart
recovery and rejection of existing tokens. A fixture-only operator is promoted
with GoToSocial's supported CLI after ordinary-account assertions finish; the
worker itself only uses HTTP APIs and never writes GoToSocial's database.

WebSocket/streaming connections and already-executing requests are not tested.
Neither complete content deletion nor remote erasure is guaranteed. Expiration
extension, manual account revocation, and persistent user personas are not exposed.
