#!/usr/bin/env python3
"""CST-DEV GPT02-1782 public/read-only admission chain; NEVER grants execution.

Binds one still-current VERIFIED native canonical intent (existing restricted
Supabase PostgreSQL17 pooler) with existing Ed25519 attestor/issuer receipts,
fixed publisher handoff and exactly closed Nginx source. All public proof
sources are fixed root0600 files; no CLI credentials, service IDs, URLs,
arbitrary paths, private keys, timers or role mutations.

A PASS is strictly public-source consistency, not fresh Owner/DBA private
custody, role lease, timer arming, session termination, E2E, or dispatch
permission. The root live reserve and opener remain unimplemented.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import os
import time

import gpt02_1782_attempt_context as context
from gpt02_1782_native_canonical_readonly import (
    read_current_verified_native_intent, CanonicalReadBlocked,
)
from gpt02_1782_reservation_preflight import (
    normalize_native_canonical_intent, ReservationRejected,
)
from gpt02_1782_signed_evidence_preflight import (
    validate_signed_public_evidence, validate_signed_worker_publication,
    PublicEvidenceRejected,
)

VHOST = Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id")
CONFIG = Path("/etc/gpt02-dev/reader-custodian.env")
WORKER = Path("/run/credentials/gpt02-reader-custody/worker-attestation.json")
ISSUER = Path("/run/credentials/gpt02-reader-custody/issuer-receipt.json")
PUBLISHER = Path("/var/lib/gpt02-worker-proof-public-dev/worker-attestation.json")
MAILBOX = Path("/var/lib/gpt02-custody-handoff-dev/mailbox-v1.json")
PROOF_HEADROOM_MS = 15_000
CLOCK_MAX_DRIFT_MS = 2_000


class PublicPreflightBlocked(ValueError):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class PublicPreflight:
    scope: str = context.SCOPE
    state: str = "CURRENT_NATIVE_PUBLIC_SOURCE_ONLY"
    authenticated_cst_dev_native_row: bool = True
    current_signed_worker: bool = True
    current_signed_worker_and_issuer: bool = True
    publisher_lineage_current: bool = True
    closed_nginx_source_verified: bool = True
    live_registry_idle: bool = True
    owner_fresh_one_use_session_verified: bool = False
    native_private_issuer_custody_verified: bool = False
    reader_role_lease_verified: bool = False
    independent_closeout_verified: bool = False
    execution_permitted: bool = False
    reserve_permitted: bool = False
    reader_e2e_verified: bool = False
    job_checkpoint_changed: bool = False


def inspect_one_current_public_intent(
    intent_id: str, claim_id: str, *, phase: str = "opening"
) -> PublicPreflight:
    """No filesystem writes, systemd calls or arbitrary role/credential selection."""
    if (phase not in ("reservation", "opening") or
            os.geteuid() != 0 or os.getegid() != 0 or
            type(intent_id) is not str or
            context.UUID.fullmatch(intent_id) is None or
            type(claim_id) is not str or
            context.UUID.fullmatch(claim_id) is None):
        raise PublicPreflightBlocked("ROOT_AND_VALID_INTENT_REQUIRED")
    try:
        current_vhost = context.read_root_file(VHOST, limit=200_000, mode=0o600).data
        if (len(current_vhost) != context.CLOSED_BYTES or
                sha256(current_vhost).hexdigest() != context.CLOSED_SHA256 or
                current_vhost.count(context.GATE) != 1):
            raise PublicPreflightBlocked("CLOSED_VHOST_PIN_INVALID")
        inspected = context.inspect_registry()
        if (inspected.get("state") != "IDLE_CLOSED_UNVERIFIED" or
                inspected.get("readerE2eVerified") is not False or
                inspected.get("jobCheckpointChanged") is not False):
            raise PublicPreflightBlocked("ACTIVE_OR_UNRESOLVED_GENERATION")

        # All input paths are constant and descriptor-reader enforced. They
        # contain PUBLIC metadata and signatures only, not bearer tokens.
        config = context.read_root_file(CONFIG, limit=8192, mode=0o600).data
        # A genuine publisher ACK is mandatory. The older verifier allows
        # deployments whose feature flag is OFF to omit mailbox checks;
        # this reader path never accepts that fallback.
        if (config.splitlines().count(
                b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true") != 1):
            raise PublicPreflightBlocked("PUBLISHER_ACK_REQUIRED")
        worker = context.read_root_file(WORKER, limit=8192, mode=0o600).data
        # The issuer receipt does not exist yet at reservation time; the
        # native custodian produces it AFTER reserving the generation.
        # Opening phase separately demands a current signed issuer receipt.
        issuer = (context.read_root_file(ISSUER, limit=8192, mode=0o600).data
                  if phase == "opening" else None)
        published = context.read_root_file(PUBLISHER, limit=8192, mode=0o600).data
        mailbox = context.read_root_file(MAILBOX, limit=16384, mode=0o600).data
        now = int(time.time() * 1000)

        # Reject stale/forged local public receipts BEFORE opening any DB
        # connection. Even signed bytes can be old or from the wrong worker.
        if phase == "opening":
            proof = validate_signed_public_evidence(
                config, worker, issuer, observed_ms=now,
                published_worker=published, native_mailbox=mailbox,
            )
        else:
            proof = validate_signed_worker_publication(
                config, worker, published, mailbox, observed_ms=now,
            )
        if (proof.worker_expires_ms < now + PROOF_HEADROOM_MS or
                (phase == "opening" and
                 proof.issuer_expires_ms < now + PROOF_HEADROOM_MS)):
            raise PublicPreflightBlocked("PUBLIC_PROOF_HEADROOM_INSUFFICIENT")

        native = read_current_verified_native_intent(intent_id)
        normalized = normalize_native_canonical_intent(native.native_row, worker)
        check_now = int(time.time() * 1000)
        row = native.native_row
        if (native.intent_id != intent_id or
                native.dev_pooler_tls_verified is not True or
                native.db_transaction_read_only is not True or
                native.db_role_non_elevated is not True or
                native.reserve_permitted is not False or
                normalized["id"] != intent_id or
                normalized["claim_id"] != row["claim_id"] or
                normalized["claim_id"] != claim_id or
                normalized["digest"] != proof.worker_digest or
                normalized["credential_id"] != proof.credential_id or
                normalized["credential_binding"] != proof.credential_binding or
                normalized["nonce"] != proof.worker_nonce or
                normalized["worker_not_before_ms"] != proof.worker_not_before_ms or
                normalized["worker_expires_at_ms"] != proof.worker_expires_ms or
                type(native.db_server_now_ms) is not int or
                abs(native.db_server_now_ms - check_now) > CLOCK_MAX_DRIFT_MS or
                type(row["expires_at"]) is not int or
                row["expires_at"] <= check_now + PROOF_HEADROOM_MS):
            raise PublicPreflightBlocked("NATIVE_CANONICAL_LINEAGE_NOT_CURRENT")

        # Re-read closed vhost, registry, and public proof bytes to reject
        # changed local filesystem input during the bounded DB round trip.
        if (context.read_root_file(VHOST, limit=200_000, mode=0o600).data != current_vhost or
                context.inspect_registry() != inspected or
                context.read_root_file(CONFIG, limit=8192, mode=0o600).data != config or
                context.read_root_file(WORKER, limit=8192, mode=0o600).data != worker or
                (phase == "opening" and
                 context.read_root_file(ISSUER, limit=8192, mode=0o600).data != issuer) or
                context.read_root_file(PUBLISHER, limit=8192, mode=0o600).data != published or
                context.read_root_file(MAILBOX, limit=16384, mode=0o600).data != mailbox):
            raise PublicPreflightBlocked("PUBLIC_SOURCE_CHANGED_DURING_READ")
        if phase == "reservation":
            return PublicPreflight(
                state="CURRENT_NATIVE_WORKER_RESERVATION_SOURCE_ONLY",
                current_signed_worker_and_issuer=False,
            )
        return PublicPreflight()
    except PublicPreflightBlocked:
        raise
    except (CanonicalReadBlocked, ReservationRejected, PublicEvidenceRejected,
            context.ContextError, FileNotFoundError, OSError):
        # Never expose credential, native row/envelope, signer or driver traces.
        raise PublicPreflightBlocked("CURRENT_PUBLIC_SOURCE_UNVERIFIED") from None
    except Exception:
        raise PublicPreflightBlocked("READONLY_PREFLIGHT_UNAVAILABLE") from None
