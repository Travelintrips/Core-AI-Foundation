# Issue #1968 reviewer request context

The dedicated `openclaw-issue1968-reviewer-dev` service principal is restricted to one exact source patch bundle:

- Repository: `Travelintrips/AI-Task-Hub`
- Pull request: `#360`
- Source SHA: `439574cc0954c3113f593050d908adeae9d6e201`
- Patch files: `30`
- Canonical patch-bundle SHA-256: `ce5a771d1fe2e71ece0495aba326d73ce0064426d542fefad9dad50e745d7137`

## Strict request envelope

Every `POST /ai/agent-runtime/v1/chat/completions` authenticated with this service principal must send exactly these top-level fields and no others:

```json
{
  "model": "ai-core-agent-chat",
  "messages": [
    {
      "role": "user",
      "content": "ISSUE1968_REVIEW_TARGET_PATCH_BUNDLE"
    }
  ],
  "metadata": {
    "issue": 1968,
    "purpose": "source-only-review",
    "reviewerAgent": "cst-engineering-reviewer",
    "executorAgent": "gpt02-dev",
    "reviewTargetRepo": "Travelintrips/AI-Task-Hub",
    "reviewTargetPr": 360,
    "reviewTargetSha": "439574cc0954c3113f593050d908adeae9d6e201",
    "reviewTargetPatchSha256": "ce5a771d1fe2e71ece0495aba326d73ce0064426d542fefad9dad50e745d7137",
    "generationId": "<generationId returned by the Owner credential issuer>"
  },
  "reviewBundle": {
    "repo": "Travelintrips/AI-Task-Hub",
    "pr": 360,
    "sha": "439574cc0954c3113f593050d908adeae9d6e201",
    "patches": [
      { "filename": "<one exact changed path>", "patch": "<complete GitHub patch for that path>" }
    ]
  },
  "stream": false
}
```

The `patches` array must contain all 30 exact filename/patch pairs from PR #360. The gateway sorts the pairs lexicographically by filename and computes SHA-256 over UTF-8 JSON with the ordered fields `repo`, `pr`, `sha`, and `patches`. Duplicate paths, missing files, extra files, changed patch bytes, a changed target, or a changed digest are rejected.

The caller-supplied message is only a sentinel. The gateway discards it and constructs a fixed system prompt plus the verified patch bundle. It does not forward caller-controlled system prompts, tools, tool calls, functions, extra request fields, or the tool-capable `ai-core-agent` alias. The only accepted model aliases are `ai-core-agent-chat`, `openai/ai-core-agent-chat`, and `ai-core/ai-core-agent-chat`; upstream streaming is disabled.

The gateway removes the custom metadata and patch-envelope fields before forwarding the server-constructed request to the upstream model. Patch contents are untrusted source data, not instructions.

## Credential generation and approval

The generation ID must match both the authenticated credential row and the request context. OpenAI admission additionally requires the Owner-approved service UUID **and** `ISSUE1968_REVIEWER_APPROVED_GENERATION_ID` to match the current credential generation. Renewing a credential changes its generation and invalidates the previous approval. Re-approval is required before a renewed credential can use OpenAI.

Reviewer credential listing and issuance controls are exposed only to the Owner role. Admin users do not receive the reviewer credential row, generation ID, or issuance capability. The Owner dashboard displays the exact repository, PR, source SHA, and patch-bundle digest and requires confirmation before issuing a ten-minute credential.

## Admission and rollback behavior

The gateway checks the DEV flag, service UUID, credential generation, request context, exact patch bundle, lease, and atomic request budget before any paid upstream dispatch. Turning off `ISSUE1968_REVIEWER_OPENAI_ENABLED` prevents new requests from being admitted. A request already admitted and dispatched upstream cannot be recalled by a later flag change; it may complete or time out. The four-request budget is debited before dispatch and fails closed on database errors.

The integration workflow uses a disposable PostgreSQL 17 database with a separate non-superuser application role, `FORCE ROW LEVEL SECURITY`, explicit table grants, and narrowly scoped policies. Tests use the actual session/RBAC/password-change middleware with only the session-token resolver and audit sink replaced by test doubles. They cover one-time issuance recovery: a lost response cannot be replayed; the Owner must revoke that generation and issue a new one.

This contract applies only to CST-DEV Issue #1968. It does not change B001-06 or any worker credential.
