import { describe, expect, it } from "vitest";
import { confirmsFinalizedB00106ReviewerGeneration } from "../b00106ReviewerStatus";

const ID = "b5b7b4d2-bb56-467f-bd39-a20969563243";
const GENERATION = "d1c46f6e-7d83-4e92-8b9c-4b94b8d04a22";

describe("confirmsFinalizedB00106ReviewerGeneration", () => {
  it.each(["revoked", "exhausted", "stale", "expired"])(
    "accepts exact UUID/generation when backend eligibility proves finalized (%s)",
    (state) => {
      expect(confirmsFinalizedB00106ReviewerGeneration({
        state,
        id: ID,
        generationId: GENERATION,
        canReissue: true,
        canRevoke: false,
      }, ID, GENERATION)).toBe(true);
    },
  );

  it("accepts a finalized legacy generation with null generation ID only on exact UUID readback", () => {
    expect(confirmsFinalizedB00106ReviewerGeneration({
      state: "expired",
      id: ID,
      generationId: null,
      canReissue: true,
      canRevoke: false,
    }, ID, null)).toBe(true);
  });

  it.each([
    { state: "stale", id: "0738dd31-c8fd-4e01-b73e-80a5f76fed8b", generationId: GENERATION, canReissue: true, canRevoke: false },
    { state: "stale", id: ID, generationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", canReissue: true, canRevoke: false },
    { state: "expired", id: ID, generationId: GENERATION, canReissue: false, canRevoke: true },
    { state: "active", id: ID, generationId: GENERATION, canReissue: false, canRevoke: true },
    { state: "invalid", id: ID, generationId: GENERATION, canReissue: false, canRevoke: false },
    { state: "target_unavailable", id: ID, generationId: GENERATION, canReissue: false, canRevoke: false },
    null,
  ])("rejects mismatched or non-finalized readback %#", (status) => {
    expect(confirmsFinalizedB00106ReviewerGeneration(
      status,
      ID,
      GENERATION,
    )).toBe(false);
  });
});
