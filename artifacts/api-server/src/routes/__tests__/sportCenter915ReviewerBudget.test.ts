import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
// No Supabase/PG connection or real service credential is ever loaded in this test.
vi.mock("@workspace/db", async () => {
  const { pgTable, uuid, text, boolean, jsonb, timestamp } = await import("drizzle-orm/pg-core");
  return {
    aiAgentServiceTokensTable: pgTable("sc915_fixture_tokens", {
      id: uuid("id"), tokenHash: text("token_hash"), name: text("name"),
      isActive: boolean("is_active"), metadata: jsonb("metadata"),
      expiresAt: timestamp("expires_at", { withTimezone: true }),
      updatedAt: timestamp("updated_at", { withTimezone: true }),
    }),
    db: { update: () => { throw new Error("NO_REAL_DB_ALLOWED"); } },
  };
});
import { isSc915BudgetClaim, consumeSc915ReviewerBudget } from "../sportCenter915ReviewerBudget.js";
const claim = () => ({ serviceId: "11111111-1111-4111-8111-111111111111", generationId: "22222222-2222-4222-8222-222222222222", tokenHash: "a".repeat(64) });
describe("SC915 atomic reviewer budget candidate — source-only",()=>{
 it("accepts only authenticated claim shape",()=>expect(isSc915BudgetClaim(claim())).toBe(true));
 it("rejects untrusted job fields and weak/missing IDs",()=>{
  expect(isSc915BudgetClaim({...claim(), jobId:"untrusted"})).toBe(false);
  expect(isSc915BudgetClaim({...claim(), serviceId:"wrong"})).toBe(false);
  expect(isSc915BudgetClaim({...claim(), tokenHash:"secret"})).toBe(false);
  expect(isSc915BudgetClaim(null)).toBe(false);
 });
 it("denies invalid claims without querying database",async()=>{
  let called=0;
  const database={update:()=>{called++;throw new Error("DB must not be touched");}} as any;
  expect(await consumeSc915ReviewerBudget({...claim(),jobId:"faked"},database)).toBe(false);
  expect(called).toBe(0);
 });
 it("denies when database fails",async()=>{
  const db={update:()=>{throw new Error("DB unavailable");}} as any;
  expect(await consumeSc915ReviewerBudget(claim(),db)).toBe(false);
 });
 it("has atomic WHERE predicate on exact service/token/generation and server-pinned SHA, budget",()=>{
  const code=readFileSync(new URL("../sportCenter915ReviewerBudget.ts",import.meta.url),"utf8");
  const runtime=readFileSync(new URL("../agent-runtime.ts",import.meta.url),"utf8");
  expect(code).toContain("modelRequestsUsed");
  expect(code).toContain("jsonb_build_object");
  expect(code).toContain("SC915_MAX_CALLS");
  expect(code).toContain("SC915_TARGET_SHA");
  expect(code).toContain("SC915_PATCH_SHA256");
  expect(code).toContain("input.tokenHash");
  expect(code).toContain("input.generationId");
  expect(code).toContain(".returning(");
  expect(runtime).toContain("consumeSc915ReviewerBudget(claim)");
 });
});