#!/usr/bin/env python3
"""Pure preflight budget for GPT02-1782; never grants opening authority.

Caller must separately verify native issuer signatures, the original pinned
database role, independent timer registration and the fresh Owner session.
A successful mathematical budget is NOT a runtime authorization.
"""
from __future__ import annotations

from dataclasses import dataclass

MAX_LEASE_MS = 90_000
REQUIRED_REMAINING_MS = 35_000
MAX_OWNER_AGE_MS = 300_000
MAX_ISSUER_AGE_MS = 240_000
MIN_PRIMARY_RESTORE_HEADROOM_MS = 25_000
MAX_CLOCK_DIFFERENCE_MS = 2_000


class BudgetRejected(ValueError):
    pass


@dataclass(frozen=True)
class BudgetObservation:
    remaining_lease_ms: int
    remaining_primary_ms: int
    remaining_proof_ms: int
    minimum_margin_ms: int
    eligible_for_further_checks: bool = True
    permission_granted: bool = False
    reader_e2e_verified: bool = False
    can_dispatch: bool = False


def require_budget(
    *, now_ms: int, server_now_ms: int, anchor_ms: int, lease_expires_ms: int,
    owner_verified_ms: int, issuer_observed_ms: int, issuer_expires_ms: int,
    worker_expires_ms: int, primary_deadline_ms: int,
    role_can_login: bool, connection_limit: int,
    transaction_timeout_ms: int, idle_session_timeout_ms: int,
) -> BudgetObservation:
    """Strictly validate a fixed generation's time and role *observations*."""
    fields = (now_ms, server_now_ms, anchor_ms, lease_expires_ms,
              owner_verified_ms, issuer_observed_ms, issuer_expires_ms,
              worker_expires_ms, primary_deadline_ms)
    if (any(type(x) is not int or x <= 0 or x > 2**53 - 1 for x in fields)
        or type(role_can_login) is not bool
        or type(connection_limit) is not int
        or type(transaction_timeout_ms) is not int
        or type(idle_session_timeout_ms) is not int):
        raise BudgetRejected("INVALID_MEASUREMENT")
    if (abs(server_now_ms - now_ms) > MAX_CLOCK_DIFFERENCE_MS or
        now_ms < anchor_ms or
        not anchor_ms < lease_expires_ms <= anchor_ms + MAX_LEASE_MS or
        lease_expires_ms <= now_ms + REQUIRED_REMAINING_MS or
        not owner_verified_ms <= now_ms < owner_verified_ms + MAX_OWNER_AGE_MS or
        not issuer_observed_ms <= now_ms <= issuer_expires_ms or
        issuer_observed_ms < now_ms - MAX_ISSUER_AGE_MS or
        worker_expires_ms <= now_ms + REQUIRED_REMAINING_MS or
        primary_deadline_ms <= now_ms + MIN_PRIMARY_RESTORE_HEADROOM_MS or
        role_can_login is not True or connection_limit != 1 or
        transaction_timeout_ms != 15_000 or idle_session_timeout_ms != 5_000):
        raise BudgetRejected("WINDOW_NOT_READY")
    remaining_lease = lease_expires_ms - now_ms
    remaining_primary = primary_deadline_ms - now_ms
    remaining_proof = min(issuer_expires_ms, worker_expires_ms,
                          owner_verified_ms + MAX_OWNER_AGE_MS) - now_ms
    # Issuer lifetime can be shorter than all other lifetimes; reject rather
    # than treating public proof freshness as sufficient for both GETs.
    if remaining_proof < REQUIRED_REMAINING_MS:
        raise BudgetRejected("PROOF_HEADROOM_INSUFFICIENT")
    return BudgetObservation(
        remaining_lease, remaining_primary, remaining_proof,
        min(remaining_lease, remaining_primary, remaining_proof))
