# Issue #1968 reviewer request context

The dedicated `openclaw-issue1968-reviewer-dev` service principal is restricted to a single source-review target.

The gateway requires every `POST /ai/agent-runtime/v1/chat/completions` request authenticated with this principal to include the following exact `metadata` object:

```json
{
  "issue": 1968,
  "purpose": "source-only-review",
  "reviewerAgent": "cst-engineering-reviewer",
  "executorAgent": "gpt02-dev",
  "reviewTargetRepo": "Travelintrips/AI-Task-Hub",
  "reviewTargetPr": 360,
  "reviewTargetSha": "439574cc0954c3113f593050d908adeae9d6e201",
  "generationId": "<generationId returned by the Owner credential issuer>"
}
```

The `generationId` must match the generation stored in the authenticated credential row. It is returned by the Owner-only issuer and is also available to the Owner dashboard through the credentials list. It is not a secret and must not be confused with the bearer token.

The gateway checks the metadata against its server-pinned contract and the authenticated credential generation before consuming one of the four model-request credits. The gateway then removes this custom `metadata` field before forwarding the request to the upstream model provider.

The metadata is a request-context binding, not an authentication mechanism. Authorization still comes from the bearer token hash, Owner-issued credential row, exact service identity, server-side DEV policy flags, and atomic request budget.

If the metadata is absent, has extra fields, names another repository/PR/SHA, or carries an old generation ID, the request is rejected with `reviewer_target_context_denied`. Do not weaken this check to make a client compatible; update the reviewer adapter to send the exact context.

This contract applies only to CST-DEV Issue #1968. It does not change B001-06 or any worker credential.