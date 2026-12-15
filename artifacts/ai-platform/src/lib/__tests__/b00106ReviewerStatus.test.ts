import { describe, expect, it } from "vitest";
import {
  canReissueB00106ReviewerCredential,
  canRevokeB00106ReviewerCredential,
  confirmsFinalizedB00106ReviewerGeneration,
  parseB00106ReviewerStatusReadback,
} from "../b00106ReviewerStatus";

const ID = "b5b7b4d2-bb56-467f-bd39-a20969563243";
const GENERATION = "d1c46f6e-7d83-4e92-8b9c-4b94b8d04a22";
const NAME = "openclaw-pc-worker-413";
const status = (state: string, generationId: string | null = GENERATION) => ({
  state,
  id: ID,
  name: NAME,
  generationId,
  canReissue: true,
  canRevoke: false,
});

describe("confirmsFinalizedB00106ReviewerGeneration", () => {
  it.each(["revoked", "exhausted", "stale", "expired"])(
    "accepts exact UUID/generation when backend eligibility proves finalized (%s)",
    (state) => {
      expect(confirmsFinalizedB00106ReviewerGeneration(status(state), ID, GENERATION)).toBe(true);
    },
  );

  it("accepts a finalized legacy generation with explicit null generation ID only on exact UUID readback", () => {
    expect(confirmsFinalizedB00106ReviewerGeneration(status("expired", null), ID, null)).toBe(true);
  });

  it.each([
    ["unknown state", { ...status("unknown"), canReissue: true, canRevoke: false }, ID, GENERATION],
    ["malformed state", { ...status("active?"), canReissue: true, canRevoke: false }, ID, GENERATION],
    ["malformed approved UUID", { ...status("expired"), id: "not-a-uuid" }, ID, GENERATION],
    ["mismatched approved UUID", { ...status("expired"), id: "0738dd31-c8fd-4e01-b73e-80a5f76fed8b" }, ID, GENERATION],
    ["malformed generation", { ...status("expired"), generationId: "not-a-uuid" }, ID, GENERATION],
    ["mismatched generation", { ...status("expired"), generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, ID, GENERATION],
    ["wrong reviewer principal", { ...status("expired"), name: "other-worker" }, ID, GENERATION],
    ["stale legacy generation", status("stale", null), ID, null],
    ["legacy generation must be explicit null", { ...status("expired"), generationId: "" }, ID, null],
    ["invalid expected UUID", status("expired"), "bad-id", GENERATION],
    ["invalid expected generation", status("expired"), ID, "bad-generation"],
    ["reissue not allowed", { ...status("expired"), canReissue: false }, ID, GENERATION],
    ["revocation still allowed", { ...status("expired"), canRevoke: true }, ID, GENERATION],
    ["active state", { ...status("active"), canReissue: false, canRevoke: true }, ID, GENERATION],
    ["invalid state", { ...status("invalid"), canReissue: false, canRevoke: false }, ID, GENERATION],
    ["target unavailable", { ...status("target_unavailable"), canReissue: false, canRevoke: false }, ID, GENERATION],
    ["missing readback", null, ID, GENERATION],
  ])("rejects %s", (_label, value, expectedId, expectedGenerationId) => {
    expect(confirmsFinalizedB00106ReviewerGeneration(
      value as ReturnType<typeof status> | null,
      expectedId as string,
      expectedGenerationId as string | null,
    )).toBe(false);
  });
});

describe("parseB00106ReviewerStatusReadback", () => {
  const raw = () => ({
    state: "expired",
    id: ID,
    name: NAME,
    generationId: GENERATION,
    canReissue: true,
    canRevoke: false,
  });

  it("passes exact raw boolean eligibility evidence to finalization confirmation", () => {
    const parsed = parseB00106ReviewerStatusReadback(raw());
    expect(parsed).not.toBeNull();
    expect(confirmsFinalizedB00106ReviewerGeneration(parsed, ID, GENERATION)).toBe(true);
    expect(canReissueB00106ReviewerCredential(parsed)).toBe(true);
    expect(canRevokeB00106ReviewerCredential(parsed)).toBe(false);
  });

  it.each([
    ["approval not configured", { state: "approval_not_configured", name: NAME, canReissue: false, canRevoke: false }],
    ["approved principal not provisioned", { state: "approved_principal_not_provisioned", id: ID, name: NAME, canReissue: false, canRevoke: false }],
  ])("preserves valid informational state: %s", (_label, value) => {
    expect(parseB00106ReviewerStatusReadback(value)).not.toBeNull();
    expect(canReissueB00106ReviewerCredential(parseB00106ReviewerStatusReadback(value))).toBe(false);
  });

  it("allows revocation only for a validated non-finalized generation", () => {
    const parsed = parseB00106ReviewerStatusReadback({
      state: "active", id: ID, name: NAME, generationId: GENERATION,
      canReissue: false, canRevoke: true,
    });
    expect(parsed).not.toBeNull();
    expect(canRevokeB00106ReviewerCredential(parsed)).toBe(true);
    expect(canReissueB00106ReviewerCredential(parsed)).toBe(false);
  });

  it.each([
    ["missing canRevoke", (() => { const value = raw(); delete (value as Partial<typeof value>).canRevoke; return value; })()],
    ["null canRevoke", { ...raw(), canRevoke: null }],
    ["string canRevoke", { ...raw(), canRevoke: "false" }],
    ["numeric canRevoke", { ...raw(), canRevoke: 0 }],
    ["missing canReissue", (() => { const value = raw(); delete (value as Partial<typeof value>).canReissue; return value; })()],
    ["null canReissue", { ...raw(), canReissue: null }],
    ["string canReissue", { ...raw(), canReissue: "true" }],
    ["missing state", (() => { const value = raw(); delete (value as Partial<typeof value>).state; return value; })()],
    ["unknown state", { ...raw(), state: "mystery" }],
    ["wrong reviewer principal", { ...raw(), name: "other-worker" }],
    ["malformed service UUID", { ...raw(), id: "bad-id" }],
    ["malformed generation UUID", { ...raw(), generationId: "bad-generation" }],
    ["ambiguous stale legacy generation", { ...raw(), state: "stale", generationId: null }],
    ["contradictory eligibility flags", { ...raw(), canRevoke: true }],
    ["active status cannot allow reissue", { ...raw(), state: "active" }],
    ["stale status must prove finalization", { ...raw(), state: "stale", canReissue: false }],
    ["numeric informational UUID", { state: "approval_not_configured", name: NAME, id: 7, canReissue: false, canRevoke: false }],
    ["numeric informational generation", { state: "approval_not_configured", name: NAME, generationId: 7, canReissue: false, canRevoke: false }],
  ])("rejects %s before finalization confirmation", (_label, value) => {
    const parsed = parseB00106ReviewerStatusReadback(value);
    expect(parsed).toBeNull();
    expect(confirmsFinalizedB00106ReviewerGeneration(parsed, ID, GENERATION)).toBe(false);
  });
});
