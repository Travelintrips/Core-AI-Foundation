import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { canIssueSc915ReviewerInDev } from "../sportCenter915ReviewerIssuerGate.js";
import { SC915_TARGET_SHA, SC915_PATCH_SHA256 } from "../sportCenter915ReviewerScope.js";
const valid = () => ({
 appEnv: "development", enabled: "true", approvedSha: SC915_TARGET_SHA,
 approvedPatch: SC915_PATCH_SHA256, host: "dev.cstlogistic.co.id",
 origin: "https://dev.cstlogistic.co.id", ownerId: 301, requestBody: {},
});
const allow = (patch: Record<string, unknown>) =>
  canIssueSc915ReviewerInDev({ ...valid(), ...patch });
describe("Issue1986 source-only Owner issuer contract",()=>{ it("candidate revoke endpoint requires Owner and generation-pinned transactional audit",()=>{
  const issuer=readFileSync(new URL("../sportCenter915ReviewerIssuer.ts",import.meta.url),"utf8");
  const runtime=readFileSync(new URL("../agent-runtime.ts",import.meta.url),"utf8");
  expect(issuer).toContain('`${REVIEWER_ENDPOINT}/:id/revoke`');
  expect(issuer).toContain('requireInternalRole("owner")');
  expect(issuer).toContain('requirePasswordChanged');
  expect(issuer).toContain('revoke_sc915_reviewer_credential');
  expect(issuer).toContain('SC915_REVOCATION_TRANSACTION_FAILED');
  expect(issuer).toContain('SC915_REVIEWER_NOT_ACTIVE_OR_WRONG_GENERATION');
  expect(issuer).toContain("metadata}->>'generationId'");
  expect(runtime).toContain('router.use(createSc915ReviewerIssuerRouter())');
 }); it("DEV issuer remains gated and transactionally audits token issuance",()=>{
  const issuer=readFileSync(new URL("../sportCenter915ReviewerIssuer.ts",import.meta.url),"utf8");
  const runtime=readFileSync(new URL("../agent-runtime.ts",import.meta.url),"utf8");
  expect(issuer).toContain('database.transaction');
  expect(issuer).toContain('aiAuditLogsTable');
  expect(issuer).toContain('onConflictDoNothing');
  expect(issuer).toContain('requireInternalRole("owner")');
  expect(issuer).toContain('requirePasswordChanged');
  expect(issuer).toContain('SC915_REVIEWER_ISSUANCE_ENABLED');
  expect(issuer).not.toMatch(/process\.env\.OPENAI_API_KEY|model:complete|agent:work/);
  expect(runtime).toContain('router.use(createSc915ReviewerIssuerRouter())');
 });
 it("matches explicitly enabled DEV Owner and exact pin",()=>expect(allow({})).toBe(true));
 it("default OFF rejects omitted approval",()=>{
  expect(allow({enabled:undefined})).toBe(false);
  expect(allow({enabled:"false"})).toBe(false);
  expect(allow({appEnv:"production"})).toBe(false);
 });
 it("rejects another project/target SHA and mismatched patch",()=>{
  expect(allow({approvedSha:"a".repeat(40)})).toBe(false);
  expect(allow({approvedPatch:"b".repeat(64)})).toBe(false);
 });
 it("enforces exact DEV origin and host",()=>{
  expect(allow({host:"other.example"})).toBe(false);
  expect(allow({origin:"https://other.example"})).toBe(false);
  expect(allow({origin:undefined})).toBe(false);
 });
 it("rejects missing or invalid authenticated owner identity",()=>{
  for(const ownerId of [undefined,null,0,-1,1.5,"301"]) expect(allow({ownerId})).toBe(false);
 });
 it("rejects arbitrary client-controlled request fields",()=>{
  expect(allow({requestBody:{scopes:["agent:work"]}})).toBe(false);
  expect(allow({requestBody:null})).toBe(false);
  expect(allow({requestBody:[]})).toBe(false);
 });
});