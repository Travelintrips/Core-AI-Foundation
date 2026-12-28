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
