# GPT02 DEV — independent DBA Publisher lineage (source candidate)

This is an additional verification requirement for the existing independent DBA custodian, not a new proof publisher, grant, or automatic issuance mechanism.

With GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true, the custodian requires:
- The existing canonical signed worker attestation at its established path.
- A separately verified Publisher envelope with the exact same signed nonce, canonical digest, credential ID, binding and interval.
- The matching persisted runtime ACK, at most 60 seconds old, without a reservation or lost readback.
- The existing independently signed DBA receipt, protected file checks, DEV-only configuration, exact native read-only TLS probe, and publication revalidation.

The extra flag defaults to false and does not enable DBA preparation. No canonical proof is copied, replaced or automatically promoted by this candidate. A fresh authenticated Owner issuance and the existing authorized canonical proof installation procedure remain required before a live custodian run. The native reader's expired login lease remains a separate one-use authorization requirement. A historical Publisher ACK cannot be used.

The launcher checks the two additional public inputs' metadata before starting either loader or issuer. The isolated issuer revalidates lineage before publishing. The read-only readiness checker requires the same public lineage when the flag is selected. No gate, rollback backup, credentials, authorization roles, or PROD resources are changed. Source-only verification cannot certify live DBA receipt or Reader E2E.

Validation: synthetic signatures, receipt binding, rejection of stale/lost/mismatching ACK, existing DBA and runtime tests, guarded-launcher tests, read-only readiness and negative-window preflight. Keep all activation flags unchanged until the complete candidate passes CI and is deployed through the reviewed DEV process.
