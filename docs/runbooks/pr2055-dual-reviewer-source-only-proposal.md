# PR #2055 — proposed dual reviewer migration (inactive source-only design)

Status: PROPOSED / NOT ACTIVATED / NO_GO. This document does not authorize changes to GitHub rules, workflows, keys, services, databases, worker dispatch, release or production.

## Existing contract and blocker

The live OpenClaw Advisory Evidence job checks out immutable checker
`b3e19bb55e881f663ff085578d6c344f3e26cb7a`. That verifier expects one
`CST_OPENCLAW_REVIEW_V1` packet, `cst-engineering-reviewer` and
`gpt02-dev`, with an exact head SHA, complete reviewed paths, and
`PASS_ADVISORY_SOURCE_ONLY`. It validates packet shape, not cryptographic
reviewer provenance. A pinned exceptional manual packet for an unrelated
historical source SHA cannot be reused. A separate distinct current-head
GitHub human approval is required for sensitive paths.

For this PR, do not fabricate the legacy agent identity, reuse a stale
receipt, write a self-review marker as if it were independent, or change
the workflow pin to PR-controlled source. A ChatGPT or DeepSeek chat
response is advisory evidence only; no native provider signature was
established. Existing Stage2 reviewer custody is purpose-specific, not
authority to sign PR evidence.

## Proposed contract: CST_DUAL_REVIEW_SOURCE_V1

- Primary: ChatGPT (OpenAI); second opinion: DeepSeek Chat (DeepSeek).
  Each review must record the actual model/service label as observed,
  plus a separate response/session reference. Neither reviewer gets repo
  write access, credentials, runtime tools, database access or dispatch.
- Executor: GPT02 / source contributor, cannot sign for either reviewer.
- Input: exact repository, PR number, base/head SHA, full changed-path
  list, native diff SHA-256/byte count from trusted read-only acquisition,
  sanitized diff SHA-256/byte count, sanitization manifest digest, and
  prompt SHA-256. Both reviewers see the same sanitized bytes. Preserve
  test semantics when redacting; independently verify the mapping on
  private native source. No secrets leave the authorized environment.
- Output per opinion: role, provider, observed model, session reference,
  response-byte SHA-256, reviewed/unreviewed paths, UTC review time,
  unique review run ID, source and input digests, findings, verdict.
  Both must independently report PASS_SOURCE_ONLY with full coverage,
  no open material findings, and no claim of release authority.
- Provenance: an independently authorized read-only attestation process
  verifies actual provider/session evidence, source binding, sanitization
  mapping and report bytes before signing each opinion. An authenticated
  chat, session URL, content digest or model name alone is insufficient.
  A custodian signature attests the verification, not a native model
  signature. Do not claim provider-native signing without provider proof.
- Trust: two distinct Owner-pinned attestor identities/public keys,
  independent of executor. Trust roots are outside PR-author control;
  no keys or enrollment are created by this proposal. Use purpose-bound
  Ed25519 signatures over canonical UTF-8 receipt payloads, with explicit
  version/domain, bounded lifetime, one nonce/run ID per opinion, and
  independently verified provenance. Verify each key's role/provider
  binding, signatures, expiry, unique run IDs and exact current GitHub
  head, base and paths; reject duplicate packets, stale/mixed scopes,
  missing report bytes, absent trust roots and unverified provenance.
- Retain distinct current-head human GitHub approval and branch rules.
  Advisory PASS grants neither Owner Stage2 decision nor release, merge,
  deployment, worker, database or PROD authority.

## Activation boundary

A separately authorized governance change must establish the approved
trust roots, read-only attestation source and immutable checker pin.
No PR candidate code may select its own trust root or evaluate its own
review. Until that change is independently reviewed and activated, the
legacy advisory job remains fail-closed. Only the source design is
proposed here; it cannot make the existing live advisory check PASS.

Required offline verifier tests before activation: valid dual fixture
signatures; swapped roles/providers; same key; executor as signer;
untrusted key; changed native/sanitized digest, path list, head/base or
report bytes; duplicate/replayed run; expiry; incomplete coverage;
REVISE/REJECTED verdict; unverified provenance; unauthorized release
flags; absent current-head distinct human approval. Synthetic signing
keys are test-only and must never be accepted by real trust policy.
