# J04 / AI-Task-Hub #708 — DEV callback component checkpoint

SOP_READ: ChatGPT; job reference Travelintrips/AI-Task-Hub#708; environment DEV;
CST Global Development SOP v1.2.0 and communication SOP v1.1 read at
Core-AI-Foundation 97c80530878f8a625d02fa17ad703f823ff1ca23; AGENTS.md
in Core AI and AI Task read. Base is the active core-ai-dev image source
and local origin/develop. Scope: receipt-only candidate, no deployment,
dispatch, hostname replay, new approval, paid fallback, or PROD changes.

The existing agent-runtime work/result route authenticates agent scope and
checks a processing claim in the PostgreSQL transaction. The historical
native OpenClaw result is not an AI Core bridge command or an authenticated
reverse callback. Do not manufacture a claim, nonce, worker identity,
or conversation pairing for it. Do not attach SQLite to the PostgreSQL
transaction as if they committed atomically.

The existing DevContinuityRuntime now exposes acceptJ04Callback. Its caller
must supply trusted server ports: authenticateWorker(transport) resolves
the authenticated DEV principal, findCommand(id) reads an existing durable
J04_NATIVE_ACK command with its assigned worker and nonce, readNativeReceipt
reads preserved receipt bytes against the command's trusted nativeEvidence
binding, and receipts is the existing DurableCallbackReceipts store. The
binding must come from independently verified execution/evidence custody.
No caller-provided verification flags or new commands are created here.
The sole callback effect is a durable receipt claim; this method must not
be used as a pre-claim for independent side effects. A duplicate or conflict
is rejected; the worker receipt does not prove conversation delivery.

Native evidence remains in VPS custody (Issue #708); native ACK SHA-256
8c5799e122aa76f686efbdfc90bd034928c2303d67aafd205d86a7a3fa0be97a.
Actual receipt bytes were validated read-only by verifyJ04NativeAck.
The native document alone does not establish correlation to historical
execution or AI Core worker authentication.

Local regression: existing continuity/component gate plus durable receipt
tests, 45 passed on Node 22.23.3. Authenticated callback tests use isolated
QA fixtures; actual HTTP callback and ChatGPT conversation ACK not tested.
No live caller currently instantiates this adapter, no persisted J04 AI Core
command/nonce/assigned-worker binding was established by the audit. These
are mandatory before wiring an authenticated transport or claiming live
CALLBACK_RECEIVED. Integration/release remains HOLD; native isolated PASS
remains valid. Security review and exact SHA CI required before activation.

## Follow-up read-only runtime audit and replay hardening

On the existing DEV container, a single connection with verified matching
DEV Supabase project and BEGIN READ ONLY returned zero bridge command rows
matching the three historical native IDs, zero J04_NATIVE_ACK command rows,
and zero bridge responses matching those IDs. The named openclaw-pchp-dev
credential has one active, unexpired agent:work authorization. No credentials,
token hashes, database rows or unrelated content were disclosed or changed.
On PCHP through Desktop Commander: consumer script exists but does not handle
J04_NATIVE_ACK; consumer process count zero; AI-Core-PCHP-DEV-Watchdog Disabled.
CST-J04-Ollama-Relay Running. No activation was attempted.

The native result is now single-claim across different commands through the
existing durable receipt store, using a single conditional SQLite INSERT.
Generic receipt callers preserve existing per-command behavior. Added
regressions for cross-command replay, two handles, restart and legacy behavior.
48/48 component tests passed. Historical native evidence remains valid,
but callback integration remains HOLD: no original AI Core command exists,
and no live authenticated J04 delivery route was observed. A future receipt-only
binding must be explicitly authorized as a new transport receipt, not retroactively
pretend to be historical command dispatch. Keep worker OFF and review the
exact candidate before any deployment.

## Receipt-only transport wiring candidate (follow-up)

The shared agent-runtime router now exposes POST
`/api/ai/agent-runtime/j04/native-receipt` behind the existing
`requireAgentServiceScope("agent:work")` middleware. The new adapter checks
APP_ENV=development, exact DEV host, explicit default-off
AI_CORE_J04_RECEIPT_TRANSPORT_ENABLED, named PCHP service principal, explicit
agent:work scope, matching service UUID, unexpired trusted binding, strict
event shape and nonce, and the native receipt digest. No request may select a
path or provision a command. The sole persistence is the existing SQLite
DurableCallbackReceipts ledger. No generic work queue, dispatcher, worker
activation, model call, production path, or conversation ACK is involved.

Activation is NOT performed by this change. It requires a separate reviewed
DEV receipt-only custody record and actual authorized PCHP service delivery.
Operator-provisioned inputs: AI_CORE_J04_RECEIPT_BINDING_PATH and
AI_CORE_J04_RECEIPT_LEDGER_PATH must be absolute, in protected directories
with restricted files, and ledger must already exist. Binding schema:
purpose J04_RECEIPT_ONLY_V1, kind J04_NATIVE_ACK, DEV environment, state
DISPATCHED (new receipt transport only, not historical work dispatch),
exact PCHP service UUID / worker name, newly issued command UUID and nonce,
job ID, expiry epoch ms, trusted nativeEvidence (sessionId, executionRunId,
ackRunId, sha256) and server-controlled receiptPath. Creation is not an
authenticated historical execution proof. Never derive binding from
request payload or copy the historical execution run ID into a new command ID.
A new governed receipt-only binding must be recorded before transport;
do not enable dispatcher or inject fake rows into the coding bridge.

QA: 51/51 Node component checks passed. An isolated test of a restricted
temporary copy of the actual preserved native receipt through the adapter,
using a synthetic principal and synthetic transport-only binding, returned
HTTP-style 200, nativeAckVerified=true, historicalDispatchVerified=false,
conversationAckVerified=false, e2eCode=UNKNOWN_UNVERIFIED. Actual native
receipt SHA256 unchanged. QA ledger and copy removed; no live receipt binding
or callback authenticated. Original native PASS retained. Further approval
at the new exact candidate SHA is mandatory before activation.

API route regression: one focused Vitest HTTP test passed in disposable
network-none container with synthetic principal and CI-only database
identity; 26 unrelated tests skipped. No provider fetch. Full local
TypeScript check in a resource-capped disposable container stopped with
V8 heap exhaustion (exit 134); no successful typecheck is asserted.
Use official CI exact SHA for full typecheck/build/regression; no increased
runtime resource allocation. DEV and PROD gateway observed healthy.

## Separate conversation delivery candidate — source-only checkpoint

Issue #708 continuation from a51def77b5fe1b05552fa720ccf5e3ea6757efcf;
SOP_READ record #8162117460, prior live isolated receipt-only PASS #8161968186,
conversation blocker #8162052560. No shared DEV or central binding activation.

The existing DevContinuityRuntime adds optional trusted j04Conversation
ports. Delivery requires an operator-governed binding purpose
J04_RECEIPT_CONVERSATION_V1 with DEV, exact PCHP worker, command/callback/result,
native evidence tuple and digest, exact OAuth owner channel, conversation UUID,
response UUID and expiry. readDeliveryBinding and readNativeReceipt are trusted
server ports, not client arguments. verifyPairing must independently authenticate
the owner and validate the active configured binding and browser issuer evidence.
verifyReceiver must independently verify the receipt-specific receiver
attestation for that exact owner/conversation/command/callback/result/response.
No previous handshake is a substitute for this new receipt-specific proof.
A normal OAuth principal alone does not prove the actual ChatGPT conversation.

Both operations revalidate native evidence; the existing SQLite ledger atomically
requires a matching worker receipt before recording the offer. Its additional
delivery record is created lazily and is immutable by command/response tuple.
A separate authenticated receiver ACK can mark that exact offer once only.
No bridge work command is created, no historical dispatch is inferred, and
even a successful component ACK retains UNKNOWN_UNVERIFIED for full E2E.

This is a source-only component contract, not a live MCP route. No production
caller or trusted per-receipt receiver verifier currently exists. The central
PCHP account binding remains explicitly disabled. Do not connect this adapter
to a generic OAuth ACK, a synthetic attestation or another owner channel.
Next review must identify an authorized receipt-specific receiver verifier and
only then wire the existing delivery route. No activation or release requested.

### Receipt-specific Ed25519 verification checkpoint

Reuse devChatGptWakeEvidenceService and devAssistantAttestation v2 for PCHP,
verified public key fingerprints match between existing runtime and PCHP.
Derive a distinct receipt event ID from owner, target conversation, command,
callback, native digest, response, persisted offer time and expiry. Reuse the
existing v2 challenge and signed visible response hash; require exact deterministic
assistant response text hash, observed after the actual offer, before expiry,
with current active PCHP binding and server-authenticated exact OAuth owner
channel. A historical wake attestation or a generic OAuth ACK is rejected.
The existing ledger returns its persisted offer time and atomically stores the
verified signature fingerprint on ACK; it does not mint an attestation. This
fingerprint is not a substitute for separately retaining the actual signed
observation in authorized custody.

QA: existing two Vitest evidence/attestation suites 11/11 pass in disposable
network-none container with ephemeral synthetic Ed25519 keys; existing Node
component suite 54/54 pass. Initial container startup failed because Vite
needed a writable disposable overlay; rerun used a disposable container with
read-only source bind and no networking. No tests reached shared DEV DB.
No actual signature produced, no native browser wake, no activation, no PROD
change. Existing dev-only gateway authenticates owner OAuth then uses a scoped
server relay; the relay token alone is not receiver authentication. Do not
forward an unverified owner identity or change read-only event reads into
delivery mutations. Wiring requires an explicit owner-authorized offer and
receipt-specific browser observation with the current OAuth receiver, and a
registered active pairing. Central activation endpoint is known but not invoked.

### Direct OAuth MCP offer/ACK wiring candidate (source-only)

Existing subscribe_ai_core_events accepts explicit j04ReceiptCommandId for a
receipt-only offer, separate from generic subscription. Existing ack_ai_core_event
requires the same explicit receipt command and exact signed v2 observation.
No extra tool, work command, dispatch or read mutation. Both branches require
direct authenticated active internal owner OAuth and return without generic
relay/bridge fallback. Ordinary tool requests are unchanged. The DEV-only relay
credential is deliberately denied (no receiver-identity expansion).

Default-off AI_CORE_J04_CONVERSATION_ENABLED may only be enabled in specifically
approved DEV receipt custody. AI_CORE_J04_CONVERSATION_BINDING_PATH must be a
protected, governed delivery binding with exact source command/callback/result,
owner, target conversation, response, expiry, sourceLedgerSha256. Existing receipt
binding and sealed original ledger remain read-only; a distinct protected
AI_CORE_J04_CONVERSATION_LEDGER_PATH must already contain the exact copied sole
receipt row (including original created_at). Path/inode collision, original
ledger sidecars, digest mismatch, absent receipt or wrong owner fail closed.
The original transport expiry does not grant new execution. A new offer can be
created only after current active PCHP configured pairing and independently
revalidated prior owner/browser proof. Prior handshake is pairing proof only;
the actual receipt ACK requires a different receipt/offer-bound Ed25519 v2
observation and exact response hash. Persist signed observation and fingerprint
atomically once on the working ledger. Full historical dispatch/E2E is not inferred.

QA: existing Node component suite 54/54 pass; four focused Vitest suites 80/80
pass, including HTTP route + real SQLite/Ed25519 with synthetic OAuth, pairing,
keys and archived receipt. Default-off, legacy/relay, wrong owner/host, disabled
pairing, wrong response, bad signature and duplicate rejected; generic queue
untouched and source ledger digest unchanged. Disposable network-none container;
no operational DB/provider calls. Direct MCP receiver must be legitimately
available in actual DEV and the exact pairing must be authorized before testing.
No shared DEV deployment, central PCHP activation, browser wake or live ACK yet.
