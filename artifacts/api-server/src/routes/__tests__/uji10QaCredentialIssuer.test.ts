import express from "express";
import { createHash } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { UJI10_QA_GRANT, UJI10_QA_HOST, UJI10_QA_ROLES, UJI10_QA_RETEST_GRANT, UJI10_QA_RETEST_ROLES, UJI10_QA_OBSERVER_RETEST_GRANT, UJI10_QA_OBSERVER_RETEST_ROLES, UJI10_QA_TEAM_GRANT, UJI10_QA_TEAM_ROLES, UJI10_QA_TEAM_RESUME_GRANT, UJI10_QA_TEAM_RESUME_ROLES, createUji10QaCredentialRouter } from "../uji10QaModelGrant.js";

const auth = vi.hoisted(() => ({ owner: true, role: "owner", passwordChanged: true }));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!auth.owner) return res.sendStatus(401);
    req.internalUser = { id: "synthetic-owner" }; next();
  },
  requireInternalRole: (...roles: string[]) => (_req: any, res: any, next: any) => roles.includes(auth.role) ? next() : res.sendStatus(403),
  requirePasswordChanged: (_req: any, res: any, next: any) => auth.passwordChanged ? next() : res.sendStatus(403),
}));

function app() {
  const result = express();
  result.use(express.json());
  result.use(createUji10QaCredentialRouter());
  return result;
}
function issue(application: ReturnType<typeof app>, origin = "https://" + UJI10_QA_HOST) {
  return request(application).post("/ai/agent-runtime/credentials/uji10-qa")
    .set("Host", UJI10_QA_HOST).set("Origin", origin).send({});
}
describe("UJI-10 QA issuer (synthetic data)", () => {
  beforeEach(() => {
    auth.owner = true;
    auth.role = "owner";
    auth.passwordChanged = true;
    vi.stubEnv("UJI10_QA_VPS_MOBILE_ENABLED", "false");
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_GRANT);
    vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
    vi.stubEnv("AI_DEV_SAFE_WORKERS_ENABLED", "false");
    vi.stubEnv("AI_PRODUCTION_WORKERS_ALLOWED", "false");
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "");
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("requires authenticated Owner, exact origin and enable flag before DB access", async () => {
    const tx = vi.spyOn(db, "transaction");
    const application = app();
    auth.owner = false;
    expect((await issue(application)).status).toBe(401);
    auth.owner = true;
    expect((await issue(application, "https://aicore.cstlogistic.co.id")).status).toBe(403);
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", "");
    expect((await issue(application)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
  });
  it("inserts a one-time pair with exact identities and only model:chat; duplicate cannot renew", async () => {
    let rows: any[] = [];
    let audit: any;
    let attempts = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
      attempts += 1;
      let inserts = 0;
      return operation({ insert: () => ({ values: (v: any) => {
        inserts += 1;
        if (inserts === 1) {
          rows = v;
          return { onConflictDoNothing: () => ({ returning: async () => attempts === 1 ? rows.map(r => ({ id: r.id })) : [] }) };
        }
        audit = v;
        return { execute: async () => ({ rowCount: 1 }) };
      } }) });
    }) as never);
    const application = app();
    const created = await issue(application);
    expect(created.status).toBe(201);
    expect(created.headers["cache-control"]).toContain("no-store");
    expect(created.body.roles).toHaveLength(2);
    expect(rows.map(row => row.id)).toEqual(UJI10_QA_ROLES.map(role => role.id));
    for (const [i, row] of rows.entries()) {
      expect(row.scopes).toEqual(["model:chat"]);
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(900_000);
      expect(row.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(row.tokenHash).not.toBe(created.body.roles[i].token);
      expect(row.metadata.requestsUsed).toBe(0);
      expect(row).not.toHaveProperty("token");
    }
    expect(JSON.stringify(audit)).not.toContain(created.body.roles[0].token);
    const duplicated = await issue(application);
    expect(duplicated.status).toBe(409);
    expect(duplicated.body).not.toHaveProperty("roles");
  });
});

const mobile = "/ai/agent-runtime/credentials/uji10-qa/vps";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const synthetic = { coordinator: "A".repeat(64), reviewer: "B".repeat(64), revoke: "C".repeat(64) };
function arm() {
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_GRANT);
  vi.stubEnv("AI_DISPATCHER_ENABLED", "false");
  vi.stubEnv("AI_DEV_SAFE_WORKERS_ENABLED", "false");
  vi.stubEnv("AI_PRODUCTION_WORKERS_ALLOWED", "false");
  vi.stubEnv("B00106_REVIEWER_ISSUANCE_ENABLED", "false");
  vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "");
  vi.stubEnv("UJI10_QA_VPS_MOBILE_ENABLED", "true");
  vi.stubEnv("UJI10_QA_VPS_APPROVAL_EXPIRES_AT", new Date(Date.now() + 600_000).toISOString());
  vi.stubEnv("UJI10_QA_VPS_COORDINATOR_TOKEN_SHA256", sha(synthetic.coordinator));
  vi.stubEnv("UJI10_QA_VPS_REVIEWER_TOKEN_SHA256", sha(synthetic.reviewer));
  vi.stubEnv("UJI10_QA_VPS_REVOKE_TOKEN_SHA256", sha(synthetic.revoke));
}
describe("UJI-10 VPS mobile Owner approval", () => {
  beforeEach(() => { auth.owner = true; auth.role = "owner"; auth.passwordChanged = true; arm(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const approve = (a: ReturnType<typeof app>, host = UJI10_QA_HOST, origin = "https://" + UJI10_QA_HOST, body: Record<string, unknown> = {}) =>
    request(a).post(mobile + "/approve").set("Host", host).set("Origin", origin).send(body);

  it("rejects anonymous, non-Owner, pending password, cross-origin, PROD, unpinned or unsafe mode before DB access", async () => {
    const tx = vi.spyOn(db, "transaction");
    const a = app();
    auth.owner = false;
    expect((await approve(a)).status).toBe(401);
    auth.owner = true; auth.role = "admin";
    expect((await approve(a)).status).toBe(403);
    auth.role = "owner"; auth.passwordChanged = false;
    expect((await approve(a)).status).toBe(403);
    auth.passwordChanged = true;
    expect((await approve(a, "aicore.cstlogistic.co.id")).status).toBe(403);
    expect((await approve(a, UJI10_QA_HOST, "https://untrusted.example")).status).toBe(403);
    expect((await approve(a, UJI10_QA_HOST, "https://" + UJI10_QA_HOST, { tokenHash: sha("attacker") })).status).toBe(400);
    vi.stubEnv("APP_ENV", "production");
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("AI_DISPATCHER_ENABLED", "true");
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("B00106_REVIEWER_ISSUANCE_ENABLED", "true");
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("UJI10_QA_VPS_MOBILE_ENABLED", "false");
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("UJI10_QA_VPS_APPROVAL_EXPIRES_AT", new Date(Date.now() - 1).toISOString());
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("UJI10_QA_VPS_APPROVAL_EXPIRES_AT", new Date(Date.now() + 1_800_000).toISOString());
    expect((await approve(a)).status).toBe(403);
    arm(); vi.stubEnv("UJI10_QA_VPS_REVIEWER_TOKEN_SHA256", sha(synthetic.coordinator));
    expect((await approve(a)).status).toBe(403);
    arm();
    expect((await issue(a)).status).toBe(403); // no plaintext issuance during mobile mode
    expect(tx).not.toHaveBeenCalled();
  });

  it("status and approval expose no credential material; Owner inserts only pinned hashes, with fixed one-time roles and budgets", async () => {
    let rows: any[] = [];
    let audit: any;
    let attempts = 0;
    vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => {
      attempts++;
      let inserts = 0;
      return operation({ insert: () => ({ values: (v: any) => {
        if (++inserts === 1) {
          rows = v;
          return { onConflictDoNothing: () => ({ returning: async () => attempts === 1 ? rows.map(r => ({ id: r.id })) : [] }) };
        }
        audit = v;
        return { execute: async () => ({ rowCount: 1 }) };
      } }) });
    }) as never);
    const a = app();
    const status = await request(a).get(mobile + "/status").set("Host", UJI10_QA_HOST);
    expect(status.status).toBe(200);
    expect(status.headers["cache-control"]).toContain("no-store");
    expect(status.body).toMatchObject({ grant: UJI10_QA_GRANT, ready: true, maxRequests: 6, leaseMinutes: 15 });
    const result = await approve(a);
    expect(result.status).toBe(201);
    expect(result.body.roles).toEqual(UJI10_QA_ROLES);
    expect(rows.map(r => r.id)).toEqual(UJI10_QA_ROLES.map(r => r.id));
    expect(rows.map(r => r.tokenHash)).toEqual([sha(synthetic.coordinator), sha(synthetic.reviewer)]);
    for (const row of rows) {
      expect(row.scopes).toEqual(["model:chat"]);
      expect(row.metadata).toMatchObject({ grant: UJI10_QA_GRANT, delivery: "vps-mobile", requestsUsed: 0 });
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(900_000);
    }
    expect(audit).toMatchObject({ actorId: "synthetic-owner", actorType: "internal_user" });
    const publicEvidence = JSON.stringify([status.body, result.body, audit]);
    for (const secret of Object.values(synthetic)) {
      expect(publicEvidence).not.toContain(secret);
      expect(publicEvidence).not.toContain(sha(secret));
    }
    expect((await approve(a)).status).toBe(409);
  });

  it("accepts only the separate VPS cleanup proof and fences revocation to the pinned mobile rows", async () => {
    const tx = vi.spyOn(db, "transaction");
    const a = app();
    const cleanup = (token: string, host = UJI10_QA_HOST, body: Record<string, unknown> = {}) =>
      request(a).post(mobile + "/revoke").set("Host", host).set("Authorization", "Bearer " + token).send(body);
    expect((await cleanup(synthetic.coordinator)).status).toBe(403);
    expect((await cleanup(synthetic.revoke, "aicore.cstlogistic.co.id")).status).toBe(403);
    expect((await cleanup(synthetic.revoke, UJI10_QA_HOST, { role: "other" })).status).toBe(400);
    vi.stubEnv("UJI10_QA_VPS_APPROVAL_EXPIRES_AT", new Date(Date.now() - 901_000).toISOString());
    expect((await cleanup(synthetic.revoke)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
    arm();
    const wheres: any[] = [];
    let audit: any;
    tx.mockImplementation((async (operation: (dbTx: any) => Promise<unknown>) => operation({
      update: () => ({ set: (v: any) => { expect(v.isActive).toBe(false); return ({
        where: (w: any) => { wheres.push(w); return { returning: async () => [{ id: "synthetic" }] }; },
      }); } }),
      insert: () => ({ values: (v: any) => { audit = v; return { execute: async () => ({ rowCount: 1 }) }; } }),
    })) as never);
    const result = await cleanup(synthetic.revoke);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ revoked: 2 });
    expect(wheres).toHaveLength(2);
    const dialect = new PgDialect();
    for (let i = 0; i < 2; i++) {
      const query = dialect.sqlToQuery(wheres[i]);
      expect(query.params).toContain(UJI10_QA_ROLES[i].id);
      expect(query.params).toContain(sha(synthetic[UJI10_QA_ROLES[i].role]));
      expect(query.sql).toContain("vps-mobile");
    }
    expect(audit).toMatchObject({ actorId: "uji10-qa-vps-cleanup", actorType: "worker" });
    expect(JSON.stringify(audit)).not.toContain(synthetic.revoke);
  });
});

describe("separately reviewed #13 retest issuance", () => {
  beforeEach(() => { auth.owner = true; auth.role = "owner"; auth.passwordChanged = true; arm(); vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_RETEST_GRANT); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  it("requires explicit retest path, original both revoked, exact new pinned roles and no reissue", async () => {
    let activeOld = true;
    let attempts = 0;
    let rows: any[] = [];
    const tx = vi.spyOn(db, "transaction").mockImplementation((async (operation: (dbTx: any) => Promise<unknown>) => {
      let inserts = 0;
      return operation({
        select: () => ({ from: () => ({ where: () => ({ for: async () => UJI10_QA_ROLES.map(role => ({ id: role.id, name: role.name, isActive: activeOld })) }) }) }),
        insert: () => ({ values: (v: any) => {
          if (++inserts === 1) {
            rows = v;
            return { onConflictDoNothing: () => ({ returning: async () => ++attempts === 1 ? rows.map(r => ({ id: r.id })) : [] }) };
          }
          expect(v.resourceId).toBe(UJI10_QA_RETEST_GRANT);
          return { execute: async () => ({ rowCount: 1 }) };
        } }),
      });
    }) as never);
    const a = app();
    const approve = (path: string) => request(a).post(path).set("Host", UJI10_QA_HOST).set("Origin", "https://" + UJI10_QA_HOST).send({});
    expect((await approve(mobile + "/approve")).status).toBe(403);
    expect((await issue(a)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
    expect((await approve(mobile + "/retest/approve")).status).toBe(503);
    expect(rows).toHaveLength(0);
    activeOld = false;
    const result = await approve(mobile + "/retest/approve");
    expect(result.status).toBe(201);
    expect(result.body.grant).toBe(UJI10_QA_RETEST_GRANT);
    expect(rows.map(row => row.id)).toEqual(UJI10_QA_RETEST_ROLES.map(role => role.id));
    expect(rows.map(row => row.tokenHash)).toEqual([sha(synthetic.coordinator), sha(synthetic.reviewer)]);
    expect(rows.every(row => row.metadata.grant === UJI10_QA_RETEST_GRANT && row.metadata.delivery === "vps-mobile")).toBe(true);
    expect((await approve(mobile + "/retest/approve")).status).toBe(409);
  });
});


describe("one distinct #13 observer retest approval (synthetic fixtures only)", () => {
  const historical = [...UJI10_QA_ROLES, ...UJI10_QA_RETEST_ROLES];
  beforeEach(() => { auth.owner = true; auth.role = "owner"; auth.passwordChanged = true; arm(); vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID", UJI10_QA_OBSERVER_RETEST_GRANT); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  it("fences old routes and requires four exact revoked historical rows before issuing two new pinned roles once", async () => {
    const prior = historical.map(role => ({ id: role.id, name: role.name, isActive: false }));
    let observed = prior.slice(0, 3);
    let attempts = 0;
    let rows: any[] = [];
    const dialect = new PgDialect();
    const tx = vi.spyOn(db, "transaction").mockImplementation((async (operation: (dbTx: any) => Promise<unknown>) => {
      let inserts = 0;
      return operation({
        select: () => ({ from: () => ({ where: (predicate: any) => {
          expect(dialect.sqlToQuery(predicate).params).toEqual(historical.map(role => role.id));
          return { for: async (mode: string) => { expect(mode).toBe("update"); return observed; } };
        } }) }),
        insert: () => ({ values: (v: any) => {
          if (++inserts === 1) {
            rows = v;
            return { onConflictDoNothing: () => ({ returning: async () => ++attempts === 1 ? rows.map(r => ({ id: r.id })) : [] }) };
          }
          expect(v.resourceId).toBe(UJI10_QA_OBSERVER_RETEST_GRANT);
          return { execute: async () => ({ rowCount: 1 }) };
        } }),
      });
    }) as never);
    const a = app();
    const approve = (suffix: string) => request(a).post(mobile + suffix).set("Host", UJI10_QA_HOST).set("Origin", "https://" + UJI10_QA_HOST).send({});
    expect((await approve("/approve")).status).toBe(403);
    expect((await approve("/retest/approve")).status).toBe(403);
    expect((await issue(a)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
    expect((await approve("/observer-retest/approve")).status).toBe(503);
    observed = prior.map((r, i) => i === 3 ? {...r,isActive:true} : r);
    expect((await approve("/observer-retest/approve")).status).toBe(503);
    observed = prior.map((r, i) => i === 2 ? {...r,name:"wrong"} : r);
    expect((await approve("/observer-retest/approve")).status).toBe(503);
    expect(rows).toHaveLength(0);
    observed = prior;
    const status = await request(a).get(mobile + "/status").set("Host", UJI10_QA_HOST);
    expect(status.body).toMatchObject({ grant: UJI10_QA_OBSERVER_RETEST_GRANT, ready:true, maxRequests:6, leaseMinutes:15 });
    const result = await approve("/observer-retest/approve");
    expect(result.status).toBe(201);
    expect(result.body.roles).toEqual(UJI10_QA_OBSERVER_RETEST_ROLES);
    expect(rows.map(r => r.id)).toEqual(UJI10_QA_OBSERVER_RETEST_ROLES.map(r => r.id));
    expect(rows.map(r => r.tokenHash)).toEqual([sha(synthetic.coordinator), sha(synthetic.reviewer)]);
    expect(rows.every(r => r.metadata.grant === UJI10_QA_OBSERVER_RETEST_GRANT && r.metadata.delivery === "vps-mobile" && r.metadata.requestsUsed === 0 && r.expiresAt.getTime()-r.createdAt.getTime() === 900000)).toBe(true);
    expect(JSON.stringify(result.body)).not.toContain(sha(synthetic.coordinator));
    expect((await approve("/observer-retest/approve")).status).toBe(409);
  });
  it("VPS cleanup proof touches only the observer retest identities", async () => {
    const dialect = new PgDialect(), where: any[] = [];
    const tx = vi.spyOn(db, "transaction").mockImplementation((async (operation: (dbTx: any) => Promise<unknown>) => operation({
      update: () => ({ set: (v: any) => { expect(v.isActive).toBe(false); return {
        where: (predicate: any) => { where.push(dialect.sqlToQuery(predicate)); return { returning: async () => [{ id: "fixture" }] }; },
      }; } }),
      insert: () => ({ values: (v: any) => { expect(v.resourceId).toBe(UJI10_QA_OBSERVER_RETEST_GRANT); return {execute: async()=>({rowCount:1})}; } }),
    })) as never);
    const a = app();
    const revoke = (token: string) => request(a).post(mobile + "/revoke").set("Host", UJI10_QA_HOST).set("Authorization","Bearer " + token).send({});
    expect((await revoke(synthetic.coordinator)).status).toBe(403);
    expect(tx).not.toHaveBeenCalled();
    expect((await revoke(synthetic.revoke)).body).toEqual({revoked:2});
    expect(where).toHaveLength(2);
    for(let i=0;i<2;i++){
      expect(where[i].params).toContain(UJI10_QA_OBSERVER_RETEST_ROLES[i].id);
      expect(where[i].params).toContain(UJI10_QA_OBSERVER_RETEST_GRANT);
      expect(where[i].params).toContain(sha(synthetic[UJI10_QA_OBSERVER_RETEST_ROLES[i].role]));
      for(const old of historical)expect(where[i].params).not.toContain(old.id);
    }
  });
});

describe("#483 five role mobile Owner approval", () => {
  const historical = [...UJI10_QA_ROLES,...UJI10_QA_RETEST_ROLES,...UJI10_QA_OBSERVER_RETEST_ROLES];
  const tokens=Object.fromEntries(UJI10_QA_TEAM_ROLES.map((r,i)=>[r.role,String(i+1).repeat(64)]));
  beforeEach(()=>{
    auth.owner=true; auth.role="owner"; auth.passwordChanged=true; arm();
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID",UJI10_QA_TEAM_GRANT);
    for(const role of UJI10_QA_TEAM_ROLES)vi.stubEnv("UJI10_QA_VPS_"+role.role.toUpperCase()+"_TOKEN_SHA256",sha(tokens[role.role]));
  });
  afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
  it("requires six retired identities, five unique commitments, one atomic issuance, no legacy route",async()=>{
    const prior=historical.map(r=>({id:r.id,name:r.name,isActive:false}));
    let observed=prior.slice(0,5), rows:any[]=[], attempts=0;
    const dialect=new PgDialect();
    const tx=vi.spyOn(db,"transaction").mockImplementation((async(operation:(tx:any)=>Promise<unknown>)=>{
      let inserts=0;
      return operation({
        select:()=>({from:()=>({where:(p:any)=>{
          expect(dialect.sqlToQuery(p).params).toEqual(historical.map(r=>r.id));
          return {for:async(mode:string)=>{expect(mode).toBe("update");return observed;}};
        }})}),
        insert:()=>({values:(v:any)=>{
          if(++inserts===1){rows=v;return {onConflictDoNothing:()=>({returning:async()=>++attempts===1?rows.map(r=>({id:r.id})):[]})};}
          expect(v.resourceId).toBe(UJI10_QA_TEAM_GRANT);
          expect(v.details.limits).toEqual({leader:2,team_a:1,team_b:1,team_c:1,team_d:1});
          return {execute:async()=>({rowCount:1})};
        }}),
      });
    }) as never);
    const a=app();
    const approve=(suffix:string)=>request(a).post(mobile+suffix).set("Host",UJI10_QA_HOST).set("Origin","https://"+UJI10_QA_HOST).send({});
    for(const suffix of ["/approve","/retest/approve","/observer-retest/approve"])expect((await approve(suffix)).status).toBe(403);
    auth.owner=false;expect((await approve("/team/approve")).status).toBe(401);auth.owner=true;
    vi.stubEnv("UJI10_QA_VPS_TEAM_D_TOKEN_SHA256",sha(tokens.team_c));
    expect((await approve("/team/approve")).status).toBe(403);
    vi.stubEnv("UJI10_QA_VPS_TEAM_D_TOKEN_SHA256",sha(tokens.team_d));
    expect(tx).not.toHaveBeenCalled();
    expect((await approve("/team/approve")).status).toBe(503);
    observed=prior.map((r,i)=>i===5?{...r,isActive:true}:r);
    expect((await approve("/team/approve")).status).toBe(503);
    observed=prior;
    const result=await approve("/team/approve");
    expect(result.status).toBe(201);
    expect(result.body.roles).toEqual(UJI10_QA_TEAM_ROLES);
    expect(rows.map(r=>r.tokenHash)).toEqual(UJI10_QA_TEAM_ROLES.map(r=>sha(tokens[r.role])));
    expect(rows.every(r=>r.metadata.grant===UJI10_QA_TEAM_GRANT && r.metadata.requestsUsed===0 && r.expiresAt.getTime()-r.createdAt.getTime()===900000 && r.scopes.join(",")==="model:chat")).toBe(true);
    expect(JSON.stringify(result.body)).not.toContain(sha(tokens.leader));
    expect((await approve("/team/approve")).status).toBe(409);
  });
  it("cleanup proof revokes only five fixed team identities", async()=>{
    const dialect=new PgDialect(), predicates:any[]=[];
    vi.spyOn(db,"transaction").mockImplementation((async(operation:(tx:any)=>Promise<unknown>)=>operation({
      update:()=>({set:(v:any)=>{expect(v.isActive).toBe(false);return {where:(p:any)=>{predicates.push(dialect.sqlToQuery(p));return {returning:async()=>[{id:"fixture"}]};}};}}),
      insert:()=>({values:(v:any)=>{expect(v.resourceId).toBe(UJI10_QA_TEAM_GRANT);return {execute:async()=>({rowCount:1})};}}),
    })) as never);
    const a=app(), revoke=(token:string)=>request(a).post(mobile+"/revoke").set("Host",UJI10_QA_HOST).set("Authorization","Bearer "+token).send({});
    expect((await revoke(tokens.leader)).status).toBe(403);
    expect((await revoke(synthetic.revoke)).body).toEqual({revoked:5});
    expect(predicates).toHaveLength(5);
    for(const [i,role] of UJI10_QA_TEAM_ROLES.entries()){
      expect(predicates[i].params).toContain(role.id);
      expect(predicates[i].params).toContain(sha(tokens[role.role]));
      for(const old of historical)expect(predicates[i].params).not.toContain(old.id);
    }
  });
});

describe("#483 team resume mobile Owner approval", () => {
  const historical = [...UJI10_QA_ROLES,...UJI10_QA_RETEST_ROLES,...UJI10_QA_OBSERVER_RETEST_ROLES,...UJI10_QA_TEAM_ROLES];
  const tokens=Object.fromEntries(UJI10_QA_TEAM_RESUME_ROLES.map((r,i)=>[r.role,String(i+1).repeat(64)]));
  beforeEach(()=>{
    auth.owner=true; auth.role="owner"; auth.passwordChanged=true; arm();
    vi.stubEnv("UJI10_QA_OPENAI_GRANT_ID",UJI10_QA_TEAM_RESUME_GRANT);
    for(const role of UJI10_QA_TEAM_RESUME_ROLES)vi.stubEnv("UJI10_QA_VPS_"+role.role.toUpperCase()+"_TOKEN_SHA256",sha(tokens[role.role]));
  });
  afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
  it("requires eleven retired identities, five unique commitments, one atomic issuance, no legacy route",async()=>{
    const prior=historical.map(r=>({id:r.id,name:r.name,isActive:false}));
    let observed=prior.slice(0,10), rows:any[]=[], attempts=0;
    const dialect=new PgDialect();
    const tx=vi.spyOn(db,"transaction").mockImplementation((async(operation:(tx:any)=>Promise<unknown>)=>{
      let inserts=0;
      return operation({
        select:()=>({from:()=>({where:(p:any)=>{
          expect(dialect.sqlToQuery(p).params).toEqual(historical.map(r=>r.id));
          return {for:async(mode:string)=>{expect(mode).toBe("update");return observed;}};
        }})}),
        insert:()=>({values:(v:any)=>{
          if(++inserts===1){rows=v;return {onConflictDoNothing:()=>({returning:async()=>++attempts===1?rows.map(r=>({id:r.id})):[]})};}
          expect(v.resourceId).toBe(UJI10_QA_TEAM_RESUME_GRANT);
          expect(v.details.limits).toEqual({leader:1,team_a:1,team_b:1,team_c:1,team_d:1});
          return {execute:async()=>({rowCount:1})};
        }}),
      });
    }) as never);
    const a=app();
    const approve=(suffix:string)=>request(a).post(mobile+suffix).set("Host",UJI10_QA_HOST).set("Origin","https://"+UJI10_QA_HOST).send({});
    for(const suffix of ["/approve","/retest/approve","/observer-retest/approve","/team/approve"])expect((await approve(suffix)).status).toBe(403);
    auth.owner=false;expect((await approve("/team-resume/approve")).status).toBe(401);auth.owner=true;
    vi.stubEnv("UJI10_QA_VPS_TEAM_D_TOKEN_SHA256",sha(tokens.team_c));
    expect((await approve("/team-resume/approve")).status).toBe(403);
    vi.stubEnv("UJI10_QA_VPS_TEAM_D_TOKEN_SHA256",sha(tokens.team_d));
    expect(tx).not.toHaveBeenCalled();
    expect((await approve("/team-resume/approve")).status).toBe(503);
    observed=prior.map((r,i)=>i===10?{...r,isActive:true}:r);
    expect((await approve("/team-resume/approve")).status).toBe(503);
    observed=prior;
    expect((await request(a).get(mobile+"/status").set("Host",UJI10_QA_HOST)).body).toMatchObject({grant:UJI10_QA_TEAM_RESUME_GRANT,ready:true,maxRequests:5,leaseMinutes:15});
    const result=await approve("/team-resume/approve");
    expect(result.status).toBe(201);
    expect(result.body.roles).toEqual(UJI10_QA_TEAM_RESUME_ROLES);
    expect(rows.map(r=>r.tokenHash)).toEqual(UJI10_QA_TEAM_RESUME_ROLES.map(r=>sha(tokens[r.role])));
    expect(rows.every(r=>r.metadata.grant===UJI10_QA_TEAM_RESUME_GRANT && r.metadata.requestsUsed===0 && r.expiresAt.getTime()-r.createdAt.getTime()===900000 && r.scopes.join(",")==="model:chat")).toBe(true);
    expect(JSON.stringify(result.body)).not.toContain(sha(tokens.leader));
    expect((await approve("/team-resume/approve")).status).toBe(409);
  });
  it("cleanup proof revokes only five fixed team identities", async()=>{
    const dialect=new PgDialect(), predicates:any[]=[];
    vi.spyOn(db,"transaction").mockImplementation((async(operation:(tx:any)=>Promise<unknown>)=>operation({
      update:()=>({set:(v:any)=>{expect(v.isActive).toBe(false);return {where:(p:any)=>{predicates.push(dialect.sqlToQuery(p));return {returning:async()=>[{id:"fixture"}]};}};}}),
      insert:()=>({values:(v:any)=>{expect(v.resourceId).toBe(UJI10_QA_TEAM_RESUME_GRANT);return {execute:async()=>({rowCount:1})};}}),
    })) as never);
    const a=app(), revoke=(token:string)=>request(a).post(mobile+"/revoke").set("Host",UJI10_QA_HOST).set("Authorization","Bearer "+token).send({});
    expect((await revoke(tokens.leader)).status).toBe(403);
    expect((await revoke(synthetic.revoke)).body).toEqual({revoked:5});
    expect(predicates).toHaveLength(5);
    for(const [i,role] of UJI10_QA_TEAM_RESUME_ROLES.entries()){
      expect(predicates[i].params).toContain(role.id);
      expect(predicates[i].params).toContain(sha(tokens[role.role]));
      for(const old of historical)expect(predicates[i].params).not.toContain(old.id);
    }
  });
});
