# DEV Event Wake Canary — isolated candidate

The October 2026 historical workflow sent a passive COMPLETED event through PROD.
It is unchanged and must not be run for this DEV test. This candidate adds a
manual credential-free source gate and a separate local observer for an existing
server-issued response, via the existing exact-ID DEV readback endpoint. The
observer makes exactly one
GET, rejects redirects, never posts completion, never ACKs on behalf of GPT,
never submits a duplicate callback, and never exposes raw response or secret.

This is a **partial readback adapter**, not a wake emitter or Final ACK verifier.
The current DEV projection lacks trusted conversation/event correlation and
execution finalization. Its positive result deliberately remains nonzero:
RESPONSE_ACK_READBACK_VERIFIED_FINAL_ACK_UNVERIFIED. The local DeepSeek canary
and scheduled GPT wake cannot be substituted for an AI Core command/response ID.

Activation prerequisites: review and exact-SHA CI/security gate; real DEV
command and response IDs from the authorized callback path; protected,
approved DEV-only readback credential compatible with the existing endpoint
(no PROD admin credential, no new broad grant); verified owner/session event
destination and supported authentic callback transport; independently persisted
server Final ACK bound to the same event, command, and destination.
No secret is created by this patch. No workflow is dispatched, database migrated,
worker activated, or release authorized by source tests.

## Provisioning gate reconciliation (2027-01-01)

GitHub development environment currently has no protection rules or deployment
branch policy. No callback/readback credential is available there. Therefore
the workflow must not receive any credential (including a broad admin key)
or run the live observer. It runs regression tests only. Do not restage or
copy a PROD key, nor assume an environment name grants protection.
Canonical DEV OAuth discovery is working (PKCE S256, ai_core.events, refresh
token advertised); an unauthenticated event read returns 401 as intended.
Native subscriptions require an authenticated OAuth event principal and an
approved destination. DEV relay tokens are not eligible. No tool bound to
this ChatGPT conversation exposes this subscription right now. Pairing and
approval must occur through the supported account authorization flow;
local canary or scheduler evidence cannot replace that principal.
Review a dedicated protected DEV credential and exact owner/event binding
before introducing any live workflow step. The local observer is dormant.
