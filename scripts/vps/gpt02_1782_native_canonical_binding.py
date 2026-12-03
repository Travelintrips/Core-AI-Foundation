#!/usr/bin/env python3
"""Strict composition of existing authenticated PG row + public Ed25519 proof.

Makes one bounded root-owned CST-DEV READ ONLY query with the existing
restricted DEV pooler identity, then binds exact signed worker/issuer and
publisher receipt through the already reviewed public-evidence validator.

The output is *evidence*, never authorization. There is no role lease, Owner
session, gate opening, Nginx mutation, dispatcher action, or command writer.
"""
from __future__ import annotations

from dataclasses import dataclass
import time

from gpt02_1782_native_canonical_readonly import (
    read_current_verified_native_intent, CanonicalReadBlocked,
)
from gpt02_1782_verified_source_binding import (
    bind_public_verified_source, SourceBindingRejected,
)
import gpt02_1782_attempt_context as context


class NativeBindingBlocked(ValueError):
    pass


@dataclass(frozen=True)
class AuthenticatedPublicLineage:
    canonical_intent_id: str
    generation_id: str
    public_worker_digest: str
    expires_at_ms: int
    authenticated_existing_dev_db_source: bool = True
    dev_pooler_tls_verified: bool = True
    public_worker_issuer_ed25519_verified: bool = True
    native_private_issuer_receipt_current: bool = False
    owner_fresh_session_proven: bool = False
    readonly_reader_role_lease_proven: bool = False
    independent_closers_armed: bool = False
    reserve_permitted: bool = False
    reader_opening_permitted: bool = False
    reader_e2e_verified: bool = False
    checkpoint_changed: bool = False


def read_and_bind_current_public_lineage(
    intent_id: str, generation_document: dict,
    public_config: bytes, signed_worker: bytes, signed_issuer: bytes,
    *, published_worker: bytes | None = None, native_mailbox: bytes | None = None,
) -> AuthenticatedPublicLineage:
    """All evidence must be loaded by trusted fixed-path readers, not CLI JSON.

    This function accepts public proof bytes as arguments and must only be
    called after the root caller has verified their exact source ownership,
    inode, single-link, mode, size, and root parent chain. It never authorizes
    a runtime phase even if all public lineage is correct.
    """
    try:
        if (type(intent_id) is not str or
                context.UUID.fullmatch(intent_id) is None or
                type(generation_document) is not dict or
                generation_document.get("canonicalIntentId") != intent_id):
            raise NativeBindingBlocked("INTENT_CONTEXT_MISMATCH")
        context.validate_context(generation_document)
        native = read_current_verified_native_intent(intent_id)
        if (native.intent_id != intent_id or
                native.native_row["id"] != intent_id or
                native.source_row_exists_and_current is not True or
                native.reserve_permitted is not False):
            raise NativeBindingBlocked("NATIVE_SOURCE_MISMATCH")
        now = int(time.time()*1000)
        if (now < native.db_server_now_ms - 2000 or
                now > native.db_server_now_ms + 3000 or
                now >= native.expires_at_ms):
            raise NativeBindingBlocked("INTENT_EXPIRED_AFTER_READ")
        response = {
            "state": "CANONICAL_VERIFIED_SOURCE_READBACK",
            "intent": native.native_row,
            "readerE2eVerified": False,
            "signingPermitted": False,
            "dispatchPermitted": False,
        }
        checked = bind_public_verified_source(
            response, generation_document, public_config,
            signed_worker, signed_issuer,
            observed_ms=now, published_worker=published_worker,
            native_mailbox=native_mailbox,
        )
        if (checked.generation_id != intent_id or
                checked.claim_id != native.native_row["claim_id"] or
                checked.expires_at_ms != native.expires_at_ms or
                checked.reserve_permitted is not False):
            raise NativeBindingBlocked("PUBLIC_LINEAGE_MISMATCH")
        return AuthenticatedPublicLineage(
            intent_id, checked.generation_id, checked.worker_digest,
            checked.expires_at_ms)
    except NativeBindingBlocked:
        raise
    except (CanonicalReadBlocked, SourceBindingRejected, context.ContextError):
        raise NativeBindingBlocked("CURRENT_NATIVE_LINEAGE_UNVERIFIED") from None
    except Exception:
        raise NativeBindingBlocked("NATIVE_SOURCE_UNAVAILABLE") from None


if __name__ == "__main__":
    raise SystemExit("NO_AUTHORITATIVE_RUNTIME_CLI")
