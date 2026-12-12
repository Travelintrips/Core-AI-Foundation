# Issue #1986 — Sport Center PR #915 reviewer (CST-DEV, source candidate)

Owner authorization on 2026-12-11 covered preparation only. The code below is a **review-only DEV candidate**, not a deployed gateway or permission to issue credentials, call a provider, send OTP, or deploy PROD.

## Immutable review target

- Repository: Travelintrips/Sport-Center-Admin; PR #915.
- Head: 3c0c74f90c3e25fe18e5d0241a14326a2203c16f; base: d2f0d3cf7c7d1afc97c105f60c23d6207eed7381.
- Canonical Git patch SHA-256: a299f52fe4de79acb6892b54eef5d291510f7268c021c4e4d5f4139ab596de76 (8 files; 25,149 bytes, eight-character Git blob index abbreviations).
- Dedicated reviewer identity: openclaw-sportcenter915-reviewer-dev; agent: cst-engineering-reviewer. Never reuse the Issue #1968 AI Task identity, a worker token or an unrelated project credential.

## Integrated source candidate

The existing Owner-only issuer/revocation router is registered by agent-runtime only for the development environment. Issuance retains the independent default-OFF flag, exact target binding, authenticated Owner/password-changed and same-origin requirements, hash-only storage, ten-minute lease and transactional audit.

The reserved reviewer uses a dedicated admission branch of the existing chat gateway, not its general model route or provider fallback. The branch validates the exact source bundle, authenticated service and credential binding, current generation, row state and lease. The general OpenAI approval mode must remain disabled with an empty allowlist; the separate SC915 authorization must be explicitly approved before activation. The database budget is debited atomically before any provider attempt, with a maximum of four attempts. Denied requests do not reach a provider. Each attempt has no fallback, streaming or tool configuration.

The source-review request contract accepts only the chat-only model, a single fixed user sentinel, a non-streaming request and the exact repository/PR/SHA/patch bundle. The gateway constructs its own review prompt, treats patch text as untrusted data, and rejects tool/function output. Arbitrary caller prompts, extra fields and executable tools are not admitted. This contract is tested with a synthetic client; actual OpenClaw envelope compatibility remains unproven.

## Verification

- Local DELL DEV baseline bd179706: 47/47 targeted tests passed, including existing gateway regression, exact canonical patch acceptance, dedicated HTTP admission, four-attempt cap with a mock database, provider failure/no fallback, and rejection of tool output. API TypeScript passed.
- Disposable local PostgreSQL 17: 6/6 passed, including the real issuer/revoke transactions, actual admission lookup and atomic Drizzle budget. A batch of 24 competing budget claims accepted exactly four. Owner authentication in the fixture is simulated; no real login or provider call occurred.
- Fixture rows were zero after testing and PostgreSQL was shut down. Normal CI skips the opt-in canonical-patch tests when the fixture is absent, and skips the PG17 test file without its opt-in flag.

## Release boundary

The candidate stays source-only on a review branch. No live credentials, provider dispatch, deployment, OTP, or physical X904 actions are authorized by the tests or GitHub approval. Review the new exact candidate, verify the real OpenClaw client and independent receipt under a separately authorized DEV activation, and require the Owner email OTP plus supervised acceptance before any VMSC PROD rollout. Routine OpenAI remains OFF. A changed target head or patch digest requires a new target decision. Do not merge this review branch into main or develop as a release shortcut.