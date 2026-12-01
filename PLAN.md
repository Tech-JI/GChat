# Anonymous credentials for ActivityPub: implementation plan

## Goal and limits
Verified people receive an anonymous eligibility credential and create independently
keyed temporary personas with mandatory absolute UTC expiration dates. Persistent
personas and manual account revocation are future work. Each persona maps to a normal ActivityPub
account. BBS admission and persona authentication remain outside ActivityPub.
Posts within an account are linked. Network metadata, browser state, writing style,
and disclosed profile information can correlate accounts. This is not guaranteed
anonymity or a production-ready system.

Microsoft's bbs-node-reference implements BBS (not necessarily historical BBS+).
Pin commit e43cce1d7c3174889dde33df9a1d2a6ba135bb52, draft 14, SHAKE-256 suite.
The upstream reference explicitly lacks production security hardening.

## Boundaries
- Verification: third-party/manual eligibility checks; no persona identifiers.
- Issuer: consume short-lived one-use verification authorizations, issue credentials,
  manage renewal and issuer keys; no account history.
- Wallet: keep credentials and independent persona private keys locally; generate
  randomized proofs locally, never upload credentials to the admission service.
- Admission: validate proof, policy, epoch, audience, nonce, and persona-key binding.
- Persona IdP: key-based login and OIDC; no person-to-personas index.
- GoToSocial: ordinary OIDC account provisioning, OAuth clients, and ActivityPub.

## Protocol
1. Verify eligibility using a pluggable verifier (manual administrator approval in
   the prototype). Issue a one-use, short-lived authorization.
2. Sign a fixed schema: schema version, eligibility, broad validity epoch, hidden
   random credential value. Exclude PII and unique disclosed claims.
3. Wallet validates the credential, creates a fresh Ed25519 persona key, obtains
   a server challenge, and creates a randomized selective-disclosure proof.
4. Bind the proof presentation header to protocol version, action, audience,
   nonce, expiry, persona public key, and requested absolute persona expiration. Separately
   sign that context with the persona key.
5. Verify proof and key possession, atomically consume the challenge and create
   the persona. Keep no credential/proof/person identifier in persona records.
6. Subsequent authentication uses the persona key and a fresh single-use challenge.
   Credential possession alone never authorizes access to an existing account.

Use shared issuer keys and coarse epochs. Credentials are transferable if copied.
Blind issuance, non-transferability, private revocation, and anonymous quotas are
not supplied by basic BBS and are not claimed here.

## GoToSocial integration
Use an OIDC provider with a random stable subject per persona, one configured
GoToSocial client, and independent synthetic email addresses. Keep email-based
account linking disabled and never claim mailbox verification. Do not return real
identity, group/admin claims, or proofs. Retain all OIDC token validation.
GoToSocial's existing OAuth and federation signatures stay unchanged.
Test built-in provisioning before introducing a minimal adapter for lifecycle or
email-free accounts. Never write directly to GoToSocial's database.

## Lifecycle and policy
Only temporary personas are supported in the current scope. Each has a fixed
expiration date selected at creation and bound to the registration proof. No
persistent mode, expiry extension, or manual account revocation is exposed.
Persistent personas and manual revocation are explicitly planned for the future.
The prototype accepts future dates within seven days; this cap is deployment policy,
not a BBS requirement. Account expiry is separate from credential validity.
Automatic expiration requires login shutdown, existing OAuth token invalidation,
and a defined retention/deletion policy. Token invalidation at the scheduled date
is automatic lifecycle enforcement, not the deferred manual revocation feature.
Future recovery must remain persona-specific.
Use epoch expiry and renewal refusal initially; federated deletion cannot guarantee
erasure. Immediate private credential
revocation is a separate feature. Credential expiry gates admission, not existing
accounts unless explicitly required. Account moderation remains enabled; do not
claim person-wide bans or anonymous per-person quotas. Never count users using a
stable disclosed credential hash.

## Delivery and acceptance
1. Specify encoding, trust model, shared schema, expiry, and unlinkability limits.
2. Wrap the pinned Microsoft implementation; test randomized proofs and malformed
   input, wrong key, modified attributes, and context substitution.
3. Implement standalone issuer, local wallet, bounded challenges, independent
   persona-key authentication, and OIDC. Keep issuer secrets outside the IdP.
4. Validate GoToSocial provisioning, independent accounts, standard OAuth clients,
   and federation with an unmodified peer.
5. Test replay, concurrency, expiration, rotation, recovery, token revocation, and
   deletion. Audit logging, cookies, analytics, backups, and retention.
6. Production gate: independent crypto/privacy review, hardened crypto, durable
   transactional stores, deployment isolation, monitoring without correlation,
   issuer rotation, recovery, and real lifecycle integration.

## Prototype implementation scope
Implement real BBS issuance/proofs, manual authorization, local CLI wallet,
key-based personas, and OIDC using an established provider library. Bind the demo
server to loopback and keep login state ephemeral. Persist expiration jobs in a
separate SQLite queue before returning persona-registration success. The external
worker uses GoToSocial's admin API to suspend expired accounts, retries failures,
and confirms suspension. Suspension invokes deletion processing in v0.22.3 and
requires explicit operator acknowledgment. Old OAuth-token rejection is tested;
complete local cleanup and remote erasure must not be claimed. Enforcement is
eventual, delayed by polling, backlog, outages, and GoToSocial's asynchronous work.
No public deployment, real-user verification, or production-readiness claim.

## Integration checkpoint

Validated unmodified GoToSocial v0.22.3 with `npm run test:gotosocial`: two personas
from one credential provision separate accounts, repeat fresh-cookie login, and
post/retrieve through ordinary OAuth. No GoToSocial patch was required. Email
claims must be included in signed ID tokens, not only UserInfo. GoToSocial treats
OIDC emails as confirmed despite `email_verified: false`. Info logs retain OAuth
callback query strings, which require deployment privacy remediation. See
`docs/gotosocial-integration.md` for evidence and limits. External-worker suspension
now rejects old OAuth tokens in the real integration test; see
`docs/expiration-worker.md`. Remote federation, stream termination, and complete
cleanup verification remain outstanding.

## Sources
- https://github.com/microsoft/bbs-node-reference
- https://docs.gotosocial.org/en/latest/configuration/oidc/
- https://docs.gotosocial.org/en/latest/api/authentication/
