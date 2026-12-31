# PR #2081: bounded pre-merge DEV admission evidence
Keep the application PR open at e60897b59df95e682e8799a5ecaae3633024c1e4.
The existing current-develop release script, watcher, timer, and PROD
promotion gate are unchanged. The separate source-review change avoids
invalidating the application PR review/build. This is a candidate admission
verifier, not an executable release lane or a release authorization.

The verifier obtains PR, current base, ruleset, exact GitHub check-run
results and review provenance via the existing authenticated GitHub CLI
and compares the local candidate immutable image ID. It rejects the normal
source review as a release grant. The proposed grant format is generated
by canonical_grant(expires); only a distinct custodian review binding the
exact head, base, image, DEV reviewer-only scope and 30-minute maximum
expiry qualifies. The maintainer must independently approve the mechanism
and confirm the custodian role before installing it; the verifier does
not bootstrap trust or authorize deployment.

Before any actual activation, the separately reviewed operational gate
must consume admission evidence under a release lock, re-verify the live
DEV baseline, back up and test rollback, use only an isolated dedicated
reviewer runtime and scoped credential, disable normal workers and
dispatcher, check DEV project identity and enforce no PROD changes.
The existing live health header currently reports unknown; do not assume
a valid baseline from HTTP 200. No current deployment script accepts
admission evidence. Do not manually launch an image to circumvent that.

SOP_READ: CST Global Development SOP v1.2.0 from develop
055bd275a7e3a6b907576e2a505274a26874a888, SOP blob
8866eb666f74dfa4b5432c8b3abc75a3ac2c8711, AGENTS blob
3bbe392d3275f7ba63b2180c0f4dcc5a497e5e2d; communication SOP v1.1.
Scope: PR2081 reviewer-only DEV, checkpoint e60897b5; no merge, PROD,
OTP, business data or unrelated worker modifications.
