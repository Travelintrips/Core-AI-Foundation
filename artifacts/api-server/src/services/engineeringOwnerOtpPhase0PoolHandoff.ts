/**
 * CST-DEV Issue #1947 — OPTIONAL existing Owner OTP Pool handoff.
 *
 * Keep the immutable legacy OTP route/core untouched. Its scoped identity
 * reader already receives the ONE private Pool(max:1), as a trusted port.
 * Capture that object only following a successful, pinned Owner lookup.
 *
 * No second PostgreSQL connection, no service restart, no Owner OTP reuse,
 * no SQL writes, no granting consent, no claim or worker execution.
 * A standalone Phase-0 router can become available ONLY after its existing
 * independent source/role/audit gates approve. OFF is always harmless.
 */
import type { Pool } from "@workspace/db/pg";
import type { NextFunction, Request, Response, Router } from "express";
import type { OwnerIdentity } from "./engineeringOwnerOtpCore.js";

export interface Phase0OtpPoolHandoffPorts {
  enabled: boolean;
  expectedOwnerId: number;
  lookupOwnerById(pool: Pool, id: number): Promise<OwnerIdentity | null>;
  lookupOwnerByEmail(pool: Pool, email: string): Promise<OwnerIdentity | null>;
  prepare(pool: Pool): Promise<Router | null>;
}
type HandoffState =
  "OFF" | "WAITING_OWNER" | "VERIFYING_SOURCE" | "READY" | "DENIED";

export function createPhase0OtpPoolHandoff(ports: Phase0OtpPoolHandoffPorts) {
  const enabled = ports.enabled === true;
  let state: HandoffState = enabled ? "WAITING_OWNER" : "OFF";
  let observedPool: Pool | null = null;
  let phase0: Router | null = null;

  const validOwner = (owner: OwnerIdentity | null): boolean =>
    !!owner && Number.isSafeInteger(ports.expectedOwnerId) &&
    ports.expectedOwnerId > 0 && owner.id === ports.expectedOwnerId &&
    owner.role === "owner" && owner.accountType === "internal" &&
    owner.status === "active" && owner.mustChangePassword === false;

  const capture = (pool: Pool, owner: OwnerIdentity | null): void => {
    if (!enabled || !validOwner(owner) || state === "DENIED") return;
    // If the existing OTP runtime unexpectedly changes Pool instances, deny
    // Phase-0 permanently for this process. Never disturb legacy OTP.
    if (observedPool && observedPool !== pool) {
      state = "DENIED";
      phase0 = null;
      return;
    }
    if (state !== "WAITING_OWNER") return;
    if (!pool || pool.options?.max !== 1 ||
        typeof pool.query !== "function") {
      state = "DENIED";
      return;
    }
    observedPool = pool;
    state = "VERIFYING_SOURCE";
    // Never delay the legacy Owner lookup on a GitHub/network/disk preflight.
    void Promise.resolve().then(() => ports.prepare(pool)).then((router) => {
      if (state !== "VERIFYING_SOURCE") return;
      if (typeof router !== "function") {
        state = "DENIED";
        return;
      }
      phase0 = router;
      state = "READY";
    }).catch(() => {
      state = "DENIED";
      phase0 = null;
    });
  };

  return Object.freeze({
    lookupOwnerById: async (pool: Pool, id: number) => {
      const owner = await ports.lookupOwnerById(pool, id);
      capture(pool, owner);
      return owner;
    },
    lookupOwnerByEmail: async (pool: Pool, email: string) => {
      const owner = await ports.lookupOwnerByEmail(pool, email);
      capture(pool, owner);
      return owner;
    },
    router: (req: Request, res: Response, next: NextFunction) => {
      res.set("Cache-Control", "private, no-store");
      if (!enabled) {
        res.status(404).json({ error: "NOT_FOUND" });
        return;
      }
      if (state !== "READY" || !phase0) {
        res.status(503).json({ error: "PHASE0_NOT_READY" });
        return;
      }
      phase0(req, res, next);
    },
    // Local diagnostic only. Not mounted on HTTP or exposed to callers.
    state: (): HandoffState => state,
  });
}