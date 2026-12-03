import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGpt02OwnerLedgerReadRouter } from "../gpt02-owner-ledger-read.js";
import { verifyCstHubGpt02OwnerSession } from "../../services/cstHubGpt02OwnerIdentityVerifier.js";

const NOW = 1_800_000_000_000;
const HOST = "dev-ai-task.cstlogistic.co.id";
const CHALLENGE = "9c4f21e1-48af-4f7f-9830-931b84e3e846";
const OWNER = {
  id: "google_owner123456",
  role: "super_admin",
  companyId: "default",
  email: "admcst001@gmail.com",
  authSource: "supabase_google_identity",
  authSupabaseId: "11111111-2222-4333-8444-555555555555",
};
const RECEIPT = {
  challengeId: CHALLENGE,
  scope: "GPT02_RELOCK_CST_DEV" as const,
  status: "CONSUMED" as const,
  decision: "APPROVED" as const,
  manifestSha256: "a".repeat(64),
  decidedAt: "2026-11-24T07:25:16.637Z",
};

function sessionReadiness(overrides: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({
    googleProofFresh: true,
    googleProofStatus: "SIGNED_SESSION_GOOGLE_PROOF_FRESH",
    requiresFreshGoogleLogin: false,
    proofSource: "signed_app_session",
    readOnly: true,
    operatorApprovalRecorded: false,
    commandBoundConsentVerified: false,
    issuerLeaseGranted: false,
    dispatchPermitted: false,
    resumePermitted: false,
    statusChanged: false,
    ...overrides,
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function makeApp(ageMs: number) {
  // Synthetic signed-session envelope only; the real Hub verifier is stubbed.
  const claims = { ...OWNER, authVerifiedAt: NOW - ageMs, exp: NOW / 1_000 + 600 };
  const token = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unit-only-hub-signature`;
  const verifyOwnerEligibility = vi.fn().mockResolvedValue(true);
  const readReceipt = vi.fn().mockResolvedValue(RECEIPT);
  const app = express();
  app.use("/api/gpt02-owner-ledger", createGpt02OwnerLedgerReadRouter({
    verifyOwnerSession: (bearerToken) => verifyCstHubGpt02OwnerSession({ bearerToken }),
    verifyOwnerEligibility,
    readReceipt,
  }));
  const get = () => request(app).get(`/api/gpt02-owner-ledger/decision/${CHALLENGE}`)
    .set({ Host: HOST, Origin: `https://${HOST}`, Authorization: `Bearer ${token}` });
  return { get, verifyOwnerEligibility, readReceipt };
}

describe("Owner ledger uses the existing Core five-minute Google proof policy", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("accepts exactly five minutes and still verifies the signed Hub session", async () => {
    fetchMock.mockResolvedValueOnce(sessionReadiness());
    const { get, verifyOwnerEligibility, readReceipt } = makeApp(300_000);
    const result = await get();
    expect(result.status).toBe(200);
    expect(result.body.readOnly).toBe(true);
    expect(result.body.releaseDecision).toBe("NO_GO");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(verifyOwnerEligibility).toHaveBeenCalledOnce();
    expect(readReceipt).toHaveBeenCalledOnce();
  });

  it.each([300_001, 451_561])("requires Google login at age %i ms even when Hub reports fresh", async (ageMs) => {
    fetchMock.mockResolvedValueOnce(sessionReadiness());
    const { get, verifyOwnerEligibility, readReceipt } = makeApp(ageMs);
    const result = await get();
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "GPT02_LEDGER_FRESH_OWNER_SESSION_REQUIRED" });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(verifyOwnerEligibility).not.toHaveBeenCalled();
    expect(readReceipt).not.toHaveBeenCalled();
  });

  it("also requests login when the authenticated Hub reports expired Google proof", async () => {
    fetchMock.mockResolvedValueOnce(sessionReadiness({
      googleProofFresh: false,
      googleProofStatus: "SIGNED_SESSION_GOOGLE_PROOF_EXPIRED",
      requiresFreshGoogleLogin: true,
    }));
    const { get, verifyOwnerEligibility, readReceipt } = makeApp(1_000);
    const result = await get();
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "GPT02_LEDGER_FRESH_OWNER_SESSION_REQUIRED" });
    expect(verifyOwnerEligibility).not.toHaveBeenCalled();
    expect(readReceipt).not.toHaveBeenCalled();
  });

  it("keeps verifier transport failure redacted as 503 without reading the ledger", async () => {
    fetchMock.mockRejectedValueOnce(new Error("synthetic-private-transport-detail"));
    const { get, verifyOwnerEligibility, readReceipt } = makeApp(1_000);
    const result = await get();
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ error: "GPT02_LEDGER_READER_OR_SESSION_UNAVAILABLE" });
    expect(verifyOwnerEligibility).not.toHaveBeenCalled();
    expect(readReceipt).not.toHaveBeenCalled();
  });

  it("does not classify a reader failure as an authentication expiry", async () => {
    fetchMock.mockResolvedValueOnce(sessionReadiness());
    const { get, readReceipt } = makeApp(1_000);
    readReceipt.mockRejectedValueOnce(new Error("GPT02_HUB_OWNER_GOOGLE_SESSION_NOT_FRESH"));
    const result = await get();
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ error: "GPT02_LEDGER_READER_OR_SESSION_UNAVAILABLE" });
  });
});
