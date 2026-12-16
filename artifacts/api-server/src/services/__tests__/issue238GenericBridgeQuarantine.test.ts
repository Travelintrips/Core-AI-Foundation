import { describe, expect, it, vi } from "vitest";
import { genericClaimNotIssue238QaSql, isReservedIssue238GenericMetadata }
  from "../issue238GenericBridgeQuarantine.js";

describe("Issue238 dedicated QA origin remains quarantined from the generic bridge", () => {
  it.each([
    { issue238QaPurpose:"issue238-pg17-disposable-qa" },
    { issue238QaPurpose:null }, { issue238QaPurpose:false },
    { issue238QaPurpose:"" }, { issue238QaPurpose:undefined },
  ])("refuses even empty/spoofed reserved markers before any DB access", (metadata) => {
    expect(isReservedIssue238GenericMetadata(metadata)).toBe(true);
  });
  it.each([null,undefined,{},[],{other:"regular-work"}, "issue238QaPurpose"])(
    "does not quarantine unrelated metadata", metadata => {
      expect(isReservedIssue238GenericMetadata(metadata)).toBe(false);
    }
  );
  it("uses a SQL key-existence predicate, not a truthy value predicate", () => {
    const rendered=genericClaimNotIssue238QaSql();
    expect(rendered).toBeTruthy();
    const parts=JSON.stringify(rendered);
    expect(parts).toContain("NOT (metadata_json ?");
    expect(parts).toContain("issue238QaPurpose");
  });
  it.each([
    "appendCodingBridgeResponse",
    "recordClaimedCodingBridgeProgress",
    "renewCodingBridgeCommandClaim",
    "completeCodingBridgeCommand",
  ])("enforces the quarantine in ordinary %s before persistence", async (name) => {
    const {readFileSync}=await import("node:fs");
    const source=readFileSync(new URL("../localCodingControlBridgeService.ts",import.meta.url),"utf8");
    const start=source.indexOf("export async function "+name+"(");
    expect(start).toBeGreaterThanOrEqual(0);
    const next=source.slice(start+1).search(/\nexport (?:async )?function /);
    const body=next<0?source.slice(start):source.slice(start,start+1+next);
    expect(body).toContain("genericClaimNotIssue238QaSql()");
    if(name==="appendCodingBridgeResponse") {
      expect(body).toContain(".where(and(eq(aiCodingBridgeCommandsTable.id, input.commandId), genericClaimNotIssue238QaSql()))");
      const transaction = body.indexOf("await db.transaction(async (tx) =>");
      const guard = body.indexOf("genericClaimNotIssue238QaSql()");
      const lock = body.indexOf('.for("update")');
      const denial = body.indexOf("if (!sourceCommand)");
      const write = body.indexOf(".insert(aiCodingBridgeResponsesTable)");
      const publish = body.indexOf("return publishPersistedCodingBridgeResponse");
      expect(transaction).toBeGreaterThan(0);
      expect(body).toContain("await tx.select({ taskId: aiCodingBridgeCommandsTable.taskId })");
      expect(guard).toBeGreaterThan(transaction);
      expect(lock).toBeGreaterThan(guard);
      expect(denial).toBeGreaterThan(lock);
      expect(write).toBeGreaterThan(denial);
      expect(publish).toBeGreaterThan(write);
      expect(body).not.toMatch(/await db\s*\.insert\(aiCodingBridgeResponsesTable\)/);
      expect(body).toContain("if (!created) return response;");
    } else {
      const guard=body.indexOf("AND ${genericClaimNotIssue238QaSql()}");
      expect(guard).toBeGreaterThan(0);
      expect(guard).toBeLessThan(body.indexOf("RETURNING"));
    }
  });

  it("generic submit and claim explicitly enforce the guard", async () => {
    const {readFileSync}=await import("node:fs");
    const source=readFileSync(new URL("../localCodingControlBridgeService.ts",import.meta.url),"utf8");
    expect(source).toContain("isReservedIssue238GenericMetadata(input.metadata)");
    expect(source).toContain("genericClaimNotIssue238QaSql()");
    expect(source).toContain("DEDICATED_OWNER_QA_ISSUER_REQUIRED");
  });
});
