# Additional ChatGPT account bindings in DEV

This change supplies dormant server support. It does not pair an account, change
OAuth users, activate a browser profile, alter RLS, create credentials, or verify
a live round trip. The existing GPT01 settings and worker identity remain in use.

## Configuration and ownership

The optional non-secret `guardrail` setting
`dev.chatgpt_wake.account_bindings` contains JSON with `version: 1` and `bindings`.
The safe default is `{"version":1,"bindings":[]}`. The corresponding environment
override is `AI_CORE_DEV_BROWSER_WAKE_ACCOUNT_BINDINGS_JSON`. No configuration
value is inserted by this patch. Nonempty environment overrides take precedence;
an explicit `AI_CORE_DEV_BROWSER_WAKE_ENABLED=false` disables all wakes even if
the central setting is true.

Each additional entry requires all of these fields:

| Field | Constraint |
| --- | --- |
| `accountAlias` | Uppercase `GPT` plus 2–4 digits; GPT01 is reserved |
| `ownerChannel` | Exact server-derived OAuth principal/client channel |
| `targetConversationId` | Lowercase UUID of the verified target conversation |
| `workerId` | `openclaw-dell-chatgpt-wake-dev` |
| `browserProfile` | Exact OpenClaw profile; letters, digits, underscore or hyphen; 1–64 characters |
| `enabled` | Explicit boolean; false is dormant |

Aliases, owners, conversations and profiles must be unique, including disabled
entries. Profile uniqueness is case-insensitive because DELL uses Windows;
runtime matching is exact. The legacy profile `openclaw`, GPT01 alias, every
existing legacy owner and the legacy conversation cannot be redefined by additions.
Unknown fields and malformed or conflicting entries disable all additions while
retaining a valid GPT01 baseline. Legacy configuration may contain several exact
OAuth owners for the same single GPT01 conversation and worker. All existing
owners are retained, including when no additional binding is configured. Multiple
legacy conversations are rejected; no cross-product of target lists is created.
GPT01 alias lookup selects the authenticated caller's exact owner. A lookup
without a caller is allowed only for a single legacy owner; it never picks the
first owner from a multi-owner configuration.

Every raw wake, REST wake, alias lookup and continuity registration/deadline uses
the same resolver. OAuth channel derivation and relay authentication are
unchanged. A confirmed raw wake can bootstrap only the configured exact pair;
aliases additionally require its signed receipt and final owner-bound MCP ACK.
Alias dispatch fences the verified worker and binding fingerprint against a
configuration change before queueing. Timers reload revocable settings; they do
not activate missing accounts or search for a fallback profile.

## Worker contract

New account commands carry `metadataJson.wakeBinding`:
`version`, `accountAlias`, `ownerChannel`, `targetConversationId`, `workerId`,
`browserProfile`, and `bindingFingerprint`. GPT01 commands keep legacy metadata
without this object. The fingerprint is SHA-256 of UTF-8 strings joined by `|`:

1. `dev-chatgpt-account-binding/v2`
2. accountAlias
3. ownerChannel
4. targetConversationId

Worker and profile are not part of the stable account fingerprint; they are checked independently against the exact session tuple and signed receipt.

The browser instruction remains `DEV_CHATGPT_WAKE_V1` or `DEV_CHATGPT_WAKE_V2`.
For a bound account its challenge hashes the existing owner, target, event,
optional watch ID, optional job ID and optional checkpoint revision, with domain
`dev-chatgpt-assistant-attestation/v2` and the binding fingerprint as the final
pipe-separated field. Missing optional fields are empty strings.

The worker signs attestation version 2 with the existing DELL key. Its canonical
newline-separated payload uses domain `dev-chatgpt-assistant-attestation/v2`, then
the existing `keyId`, `workerId`, `conversationId`, `eventId`, `challenge`,
`assistantMessageId`, `assistantResponseHash`, and `observedAt` lines, followed by
`bindingFingerprint` and `browserProfile`, in that order. Each line after the
domain is `name=value`; there is no trailing newline. A new account cannot use a
version 1 receipt. The signed fingerprint and profile must match the persisted
command and currently enabled server configuration.

Terminal DELL completion and its response remain one transaction under the
existing worker/claim-token fence. A forged, downgraded, revoked or mismatched
successful receipt rolls back before completion or response insertion. A worker
failure can still be recorded without a successful assistant attestation. The
handshake and continuity restore revalidate the account-specific receipt rather
than treating a browser flag or queue ACK as proof.

Historical DELL progress is visible only for the authenticated command owner,
dedicated worker and bounded wake metadata. This read path does not add DELL to
the generic dispatch allowlist, grant shell access, or enable a wake.

## Activation gates

1. Review the server and matching worker PRs; require CI for their exact heads.
   Deploy only through the existing DEV release path and verify backend/gateway
   build identities. Preserve the actual DEV runtime network and rollback data.
2. Verify the target ChatGPT account through its own login and OAuth flow. Record
   its actual server-derived owner channel, conversation ID and dedicated
   OpenClaw profile. A normal Chrome profile or an installed connector without
   its own OAuth tools is insufficient browser execution evidence.
3. Prepare the DELL local configuration with every existing GPT01 owner and
   the exact new binding. Use mutually exclusive `legacyBinding` for one owner or
   `legacyBindings` for multiple owners of the same GPT01 target, worker and
   `openclaw` profile; do not remove an existing owner during migration. Verify
   profile login and isolated composer state. The
   worker upgrade has a separate legacy-config migration gate; this server patch
   does not modify that file or the existing attestation key.
4. Review and separately authorize narrowly scoped DEV database policies for the
   actual tuple. Existing DELL RLS permits only GPT01. Application guards do not
   replace a restrictive owner/target guard, and RLS alone does not prove tuple
   immutability across UPDATE. No migration or grant is included here.
5. Enable only the verified tuple and run one bounded correlated DEV test.
   Verify command ID, worker claim, exact browser destination, assistant-signed
   version 2 receipt, durable callback and final MCP ACK. Verify that the other
   OAuth owner cannot read or acknowledge the result and that GPT01 still routes
   to its original destination. Retry only the same event after reconciliation.

Offline tests and green CI are component evidence. They are not `E2E_VERIFIED`
and do not establish that the second account is connected or running.

## Isolated VPS candidate (2027-01-01)

The candidate adds the dedicated identity `openclaw-vps-chatgpt-wake-dev` for
additional, exact bound DEV sessions only. It is not a GPT01 legacy worker, a
PC failover target, a generic shell executor, or the existing VPS review
consumer. It declares only `chatgpt:wake`. Dispatch requires the exact
owner/conversation/worker binding and explicit DEV routing. Successful
completion must verify a v2 browser receipt even if metadata is missing or
malformed. The public key is selected from
`AI_CORE_DEV_VPS_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64`, with key ID
`openclaw-vps-chatgpt-wake-dev-ed25519-v1`; there is no DELL or other key
fallback. No credential, principal, profile, database policy or live
configuration is created by the source change. OAuth pairing, worker-side
session registration, protected DEV callback provisioning, restricted DB
policies, independent review and a supported cross-turn wake remain separate
activation requirements.

The first real local DeepSeek consultation (correlation
`9cb0bf423c79d24d4a7d7f618ee2accb578137c671a9ac5b980a7a8d8dde7656`)
returned a security REVISE: a stable challenge is not proof of the current
claim attempt, and separately loaded revocation state is not an atomic
authorization fence. Do not deploy or enable this candidate until the
VPS-specific attempt-bound signed receipt and atomic configuration revision
fence have been designed, implemented, negatively tested and independently
reviewed. Also extend continuity result/restore only after those checks;
its existing worker set does not include VPS and its DELL public-key fallback
must not be reused for VPS. The local response and recipient ACK are not
AI Core signed callback, native review receipt, or official Final ACK.

### VPS attempt fence candidate (follow-up REVISE)

VPS claim, lease renewal and successful terminal callback acquire shared row
locks on the five existing nonsecret central guardrail settings. Missing or
duplicate rows, conflicting environment overrides, disabled bindings and missing
VPS public key fail closed. The configuration revision hashes the locked row ID,
MVCC row revision, update timestamp, value and pinned VPS public key. The claim
persists this revision; renewal and terminal UPDATE require the same revision.
A successful terminal UPDATE verifies the live claim token and lease against
the wall clock and records only the proof digest, not the claim token.

For VPS only, extend the existing v2 canonical signed lines by
`claimAttemptDigest=<sha256>` and `configRevision=<sha256>`. The digest is
SHA-256 of UTF-8 compact JSON array:
`["vps-wake-claim/v1",commandId,"openclaw-vps-chatgpt-wake-dev",claimToken,configRevision]`.
This binds the immutable claim token (which changes on reclaim); renewal does
not alter the attempt identity. The existing live lease check remains mandatory.
Continuity restore takes both proof fields from the committed command, not from
a callback assertion; VPS is never allowed a DELL key fallback.

The Windows-only native browser transport cannot be reused as a Linux VPS
runtime merely by changing its worker ID. An independently reviewed Linux
transport, trusted worker registration, exact OAuth owner/session pairing, scoped
DB access, callback authentication and actual cross-turn wake/ACK are still
required. Keep deployment and activation held.

### Dedicated Linux VPS native transport (candidate; activation denied by default)

The existing bound executor has a Linux-only branch for
`openclaw-vps-chatgpt-wake-dev`, with its own Ed25519 identity. It requires
an explicit non-legacy OAuth binding (account alias, owner channel, exact
conversation, worker, browser profile, fingerprint), the server's locked claim
configuration revision, and the normal scoped DEV worker credential. It does
not use a DELL/PCHP identity or grant generic dispatcher admission.

Run the candidate worker in the same private PID/network namespace as its
existing Chrome process, using Node 22+, with the same profile mount at
`/var/lib/cst-chatgpt-desktop`. Private state directory
`/var/lib/cst-chatgpt-wake` must be owned by the execution UID (0700); settings
and allowlist files must be 0600, with a separate 0700 receipt directory.
The required settings are the existing scoped DEV settings plus
`AI_CORE_VPS_NATIVE_WAKE_ENABLED=true`, `AI_CORE_VPS_BROWSER_PID`, and
`AI_CORE_VPS_CDP_PORT`. The worker checks the exact Chrome process and an
exclusive PID-owned IPv4 loopback CDP listener, exact existing conversation tab,
visible idle composer and unique signed reply. No automatic launch, tab creation,
secret export or retry after a reserved send. A reserved event requires
reconciliation if the result is ambiguous. The existing profile must be
preserved; do not expose a CDP port through Docker or a public relay.

Activation requires official OAuth principal readback/pairing, scoped credential
and registered public key, native receipt and independent exact-SHA review,
authorized isolated DEV deployment, and controlled browser restart if Chrome
does not already have a supported loopback CDP listener. A browser login or a
local bridge callback does not establish those conditions. No live activation
is part of the candidate source change.

The VPS registration candidate reuses the existing stage, session/challenge and
session/activate API endpoints. After the independent review and authorized DEV
activation, the separate `--register-vps-session` entry point requires an
explicit `AI_CORE_VPS_NATIVE_REGISTRATION_ENABLED=true` and the exact
`AI_CORE_VPS_OAUTH_OWNER_CHANNEL` obtained from the official authenticated
ChatGPT MCP principal readback. This local value is a consistency check, not
proof of OAuth. Do not populate it from a guessed principal or a logged-in
browser alone. Registration verifies the existing tab and idle composer,
reserves a durable one-shot registration, signs the server challenge and
validates the session receipt. The server fences the verified VPS challenge to
the exact registry snapshot and tuple; registry writes use MVCC compare-and-set
rather than overwriting a concurrent update. An ambiguous registration requires
official reconciliation, not automatic retry. The signed native wake attestation
also includes the VPS-only `nativeProcessEvidenceDigest` canonical final line.
