# CCR-01–03 — draft source review (non-authorizing)

Scope: AI-Task-Hub public issue #557, independent CCR checklist. Base develop 19eba0f8fcfa042a14c1106becb1fcc557b1151a. Canonical development SOP v1.2.2 at ba367396384838cf99d226d2b68236f690011170; repository guidance read.

Opt-in, unmounted preview only; integrates the existing workload classifier without changing its decision paths. The documented names from the approved SOP and confirmed public repository names are advisory aliases, not a trusted operational registry or authority. Unknown/out-of-scope/ambiguous messages clarify. No operation is registered, dispatched, authorized or continued by the preview. No database, worker, receiver, deployment, migration, workflow, or route changes.

## Local reproduction

Node 24, repository checkout including exact base commit:
`node ops/dev/ccr-01-03-source-review/run.mjs`

The harness checks the baseline Git blob, uses the actual candidate source, strips TypeScript type syntax, and replaces model/secret dependencies with fail-fast fixtures. All input messages are synthetic. The fixture does not test full repository type checking or authenticated integration.

## Existing contracts (read-only source review)

- The existing Hub Unified Job Registry and execution schema define persistence/idempotency constraints. Do not treat static source as proof of live durable replay prevention. Existing local pure helper checks passed separately.
- The documented global SOP defines project vocabulary. The existing continuation source allowlist supplies the five relevant project references; source parity is checked without loading the operational route. It is not a unified authenticated project registry. Tenant POS has a documented display reference, not a verified repository slug. BizPortal continuation reference differs from the public repository inventory; this candidate classifies labels only, never selects a repository.
- Existing signed checkpoint/continuation controls remain unchanged. Need separate authorized correlation, durable duplicate verification, and actual registry mapping before any runtime integration.

## Review disposition

Local tests 245/245 PASS (106 prior plus 19 second-review regressions and 120 ordered mixed-intent matrix tests); source-only candidate. OpenClaw review of prior head 306ec6e reported two medium findings: explicit unknown project references and mixed directives. This correction holds unresolved explicit project/proyek and bare Tenant markers for clarification and shares directive grammar across intent and mixed-message detection. Unknown names without project markers can still require future context-aware classification; this lexical preview is not a general semantic classifier. Second OpenClaw review of prior head f32901f confirmed the reported project-marker examples and found an additional reverse-order mixed-intent gap (continuation followed by status). The correction checks conflicting supported clause intents in either order, preserving the conservative directive guard. Fresh exact-head review is required. Independent exact-SHA reviewer, required CI, operational registry mapping and persistent deduplication acceptance remain pending. Keep draft; no merge, deploy, auto-merge, live mutation or operational activation. No private evidence.
