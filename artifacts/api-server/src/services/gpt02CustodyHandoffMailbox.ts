import { createHash } from "node:crypto";
import type { Gpt02WorkerCustodyEnvelope } from "./gpt02ReaderCustodyWorkerIssuer.js";
import type { VerifiedGpt02CustodyWorker } from "./gpt02ReaderCustodyAttestation.js";

type Handoff = Readonly<{
  ownerId: number;
  envelope: Gpt02WorkerCustodyEnvelope;
  digest: string;
}>;
type Reservation = Readonly<{ ownerId: number; credentialId: string; binding: string }>;
type BoundWorker = Readonly<{ id: string; binding: string }>;

export function custodyHandoffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APP_ENV === "development" && env.NODE_ENV === "development" &&
    env.GPT02_DEV_CUSTODY_HANDOFF_ENABLED === "true";
}

/**
 * Single-instance, bounded DEV pilot. Only the existing Owner issuer may
 * reserve/commit a slot. No public upload, private key, raw token, or DBA
 * receipt is accepted here. Restart discards pending handoff (fail closed);
 * no automatic reissuance. The signed evidence expires on its original clock.
 */
export function createGpt02CustodyHandoffMailbox(now = Date.now) {
  let reservation: Reservation | undefined;
  let pending: Handoff | undefined;
  let verifiedAt: number | undefined;
  let readbackLost = false;
  function current() {
    if (pending && pending.envelope.receipt.expiresAt <= now()) {
      pending = undefined;
      verifiedAt = undefined;
      readbackLost = false;
    }
    return pending;
  }
  function matches(item: Handoff, proof: VerifiedGpt02CustodyWorker | null): boolean {
    return current() === item && !!proof &&
      proof.credentialId === item.envelope.receipt.credentialId &&
      proof.credentialBinding === item.envelope.receipt.credentialBinding &&
      proof.nonce === item.envelope.receipt.nonce &&
      proof.digest === item.digest && proof.expiresAt > now();
  }
  return {
    reserve(ownerId: number, credentialId: string, binding: string): Reservation | null {
      if (reservation || (current() && verifiedAt === undefined)) return null;
      reservation = Object.freeze({ ownerId, credentialId, binding });
      return reservation;
    },
    cancel(ticket: Reservation): void {
      if (ticket === reservation) reservation = undefined;
    },
    commit(ticket: Reservation, envelope: Gpt02WorkerCustodyEnvelope): boolean {
      if (ticket !== reservation) return false;
      reservation = undefined;
      const r = envelope.receipt;
      if (r.credentialId !== ticket.credentialId || r.credentialBinding !== ticket.binding ||
          r.notBefore > now() || r.expiresAt <= now()) return false;
      // The issuer constructs the canonical receipt order and verifies it
      // before returning. The runtime independently checks the exact digest.
      pending = Object.freeze({
        ownerId: ticket.ownerId, envelope,
        digest: createHash("sha256").update(JSON.stringify(r), "utf8").digest("hex"),
      });
      verifiedAt = undefined;
      readbackLost = false;
      return true;
    },
    forWorker(worker: BoundWorker): Handoff | null {
      const item = current();
      return item && item.envelope.receipt.credentialId === worker.id &&
        item.envelope.receipt.credentialBinding === worker.binding ? item : null;
    },
    forOwner(ownerId: number, credentialId: string) {
      const item = current();
      if (!item || item.ownerId !== ownerId || item.envelope.receipt.credentialId !== credentialId) return null;
      return { nonce: item.envelope.receipt.nonce, expiresAt: item.envelope.receipt.expiresAt,
        state: readbackLost ? "RUNTIME_READBACK_LOST" : verifiedAt === undefined ? "PENDING_RUNTIME_READBACK" : "RUNTIME_READBACK_VERIFIED",
        verifiedAt: verifiedAt ?? null };
    },
    wasVerified(item: Handoff): boolean {
      return current() === item && verifiedAt !== undefined;
    },
    markReadbackLost(item: Handoff): void {
      if (current() === item && verifiedAt !== undefined) readbackLost = true;
    },
    // ACK is derived from the canonical runtime reader, never from a
    // caller's claimed success or publisher's HTTP response.
    complete(item: Handoff, proof: VerifiedGpt02CustodyWorker | null): boolean {
      if (!matches(item, proof)) return false;
      verifiedAt = now();
      readbackLost = false;
      return true;
    },
  };
}
export const gpt02CustodyHandoffMailbox = createGpt02CustodyHandoffMailbox();
