import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@workspace/db";
import { authorizeUji10Qa, consumeUji10QaRequest, isUji10QaIdentity, UJI10_QA_GRANT, UJI10_QA_HOST, UJI10_QA_ROLES, UJI10_QA_RETEST_GRANT, UJI10_QA_RETEST_ROLES, UJI10_QA_OBSERVER_RETEST_GRANT, UJI10_QA_OBSERVER_RETEST_ROLES, UJI10_QA_TEAM_GRANT, UJI10_QA_TEAM_ROLES, UJI10_QA_TEAM_RESUME_GRANT, UJI10_QA_TEAM_RESUME_ROLES } from "../uji10QaModelGrant.js";

const NOW = 1797768000000;
const env = { APP_ENV: "development", UJI10_QA_OPENAI_GRANT_ID: UJI10_QA_GRANT,
  AI_DISPATCHER_ENABLED: "false", AI_DEV_SAFE_WORKERS_ENABLED: "false", AI_PRODUCTION_WORKERS_ALLOWED: "false" };
function service(role = UJI10_QA_ROLES[0] as (typeof UJI10_QA_ROLES)[number], now = NOW) {
  return { id: role.id, name: role.name, scopes: ["model:chat"], authenticatedTokenHash: "a".repeat(64),
    createdAt: new Date(now - 1_000), expiresAt: new Date(now + 60_000) };
}

describe("UJI-10 one-time DEV grant (synthetic tests)", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("admits only two dedicated role identities with total max six credits", () => {
    expect(UJI10_QA_ROLES.reduce((sum, role) => sum + role.limit, 0)).toBe(6);
    for (const role of UJI10_QA_ROLES) {
      expect(authorizeUji10Qa(service(role), UJI10_QA_HOST, NOW, env)).toEqual(role);
    }
    expect(UJI10_QA_ROLES[0].id).not.toBe(UJI10_QA_ROLES[1].id);
  });

  it("fails closed on wrong environment, host, grant, or enabled workers", () => {
    const candidate = service();
    expect(authorizeUji10Qa(candidate, "aicore.cstlogistic.co.id", NOW, env)).toBeNull();
    for (const key of ["APP_ENV", "UJI10_QA_OPENAI_GRANT_ID", "AI_DISPATCHER_ENABLED", "AI_DEV_SAFE_WORKERS_ENABLED", "AI_PRODUCTION_WORKERS_ALLOWED"]) {
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, { ...env, [key]: "true" })).toBeNull();
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, { ...env, [key]: undefined })).toBeNull();
    }
  });
  it("reserves names and IDs even when mismatched, never authorizes malformed scope, token or lease", () => {
    const candidate = service();
    const wrongName = { ...candidate, name: "openclaw-pc-worker-dev" };
    const wrongId = { ...candidate, id: "11111111-1111-4111-8111-111111111111" };
    expect(isUji10QaIdentity(wrongName)).toBe(true);
    expect(isUji10QaIdentity(wrongId)).toBe(true);
    for (const invalid of [wrongName, wrongId, { ...candidate, scopes: ["*"] }, { ...candidate, scopes: ["agent:work", "model:chat"] },
      { ...candidate, authenticatedTokenHash: "x" }, { ...candidate, expiresAt: new Date(NOW) },
      { ...candidate, createdAt: new Date(NOW + 1) }, { ...candidate, expiresAt: new Date(NOW + 15 * 60_000) },
      { ...candidate, expiresAt: new Date(NaN) }]) {
      expect(authorizeUji10Qa(invalid, UJI10_QA_HOST, NOW, env)).toBeNull();
    }
    expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, {
      ...env, AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS: candidate.id,
    })).toBeNull();
  });

  it("locks exact token and debits bounded per-role counter only with live DB clock", async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "");
    const candidate = service(UJI10_QA_ROLES[1], Date.now());
    const dialect = new PgDialect();
    let lockQuery: { sql: string; params: unknown[] } | undefined;
    let whereQuery: { sql: string; params: unknown[] } | undefined;
    let values: Record<string, unknown> | undefined;
    let returned: { id: string }[] = [{ id: candidate.id }];
    const transaction = vi.spyOn(db, "transaction").mockImplementation((async (operation: (tx: any) => Promise<unknown>) => operation({
      select: () => ({ from: () => ({ where: (predicate: unknown) => {
        lockQuery = dialect.sqlToQuery(predicate as never);
        return { for: (mode: string) => { expect(mode).toBe("update"); return { limit: async () => [{ id: candidate.id }] }; } };
      } }) }),
      update: () => ({ set: (v: Record<string, unknown>) => { values = v; return {
        where: (predicate: unknown) => { whereQuery = dialect.sqlToQuery(predicate as never); return { returning: async () => returned }; },
      }; } }),
    })) as never);
    expect(await consumeUji10QaRequest(candidate, UJI10_QA_HOST)).toBe(true);
    expect(lockQuery!.sql).toContain("token_hash");
    expect(lockQuery!.params).toContain(candidate.authenticatedTokenHash);
    expect(whereQuery!.params).toContain(candidate.authenticatedTokenHash);
    expect(whereQuery!.params).toContain(2);
    expect(whereQuery!.params).toContain(UJI10_QA_GRANT);
    expect(whereQuery!.sql).toContain("clock_timestamp()");
    expect(whereQuery!.sql).toContain("interval '15 minutes'");
    expect(dialect.sqlToQuery(values!["metadata"] as never).sql).toContain("jsonb_set");
    expect(dialect.sqlToQuery(values!["isActive"] as never).params).toContain(2);
    returned = [];
    expect(await consumeUji10QaRequest(candidate, UJI10_QA_HOST)).toBe(false);
    returned = [{ id: UJI10_QA_ROLES[0].id }];
    expect(await consumeUji10QaRequest(candidate, UJI10_QA_HOST)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(3);
    vi.stubEnv("APP_ENV", "production");
    expect(await consumeUji10QaRequest(candidate, UJI10_QA_HOST)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(3);
  });
});

describe("one-time #13 retest identity isolation", () => {
  it("does not reopen the retired pair or permit non-mobile retest access", () => {
    const retestEnv = { ...env, UJI10_QA_OPENAI_GRANT_ID: UJI10_QA_RETEST_GRANT, UJI10_QA_VPS_MOBILE_ENABLED: "true", B00106_REVIEWER_ISSUANCE_ENABLED: "false" };
    for (const role of UJI10_QA_RETEST_ROLES) {
      const candidate = { ...service(), id: role.id, name: role.name };
      expect(isUji10QaIdentity(candidate)).toBe(true);
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, retestEnv)).toEqual(role);
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, env)).toBeNull();
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, { ...retestEnv, UJI10_QA_VPS_MOBILE_ENABLED: "false" })).toBeNull();
      expect(authorizeUji10Qa(candidate, UJI10_QA_HOST, NOW, { ...retestEnv, B00106_REVIEWER_ISSUANCE_ENABLED: "true" })).toBeNull();
    }
    for (const role of UJI10_QA_ROLES) {
      expect(isUji10QaIdentity(service(role))).toBe(true);
      expect(authorizeUji10Qa(service(role), UJI10_QA_HOST, NOW, retestEnv)).toBeNull();
    }
  });
});


describe("#13 observer retest exact identities and reserved budget", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const observerEnv = {...env, UJI10_QA_OPENAI_GRANT_ID: UJI10_QA_OBSERVER_RETEST_GRANT, UJI10_QA_VPS_MOBILE_ENABLED:"true", B00106_REVIEWER_ISSUANCE_ENABLED:"false"};
  it("admits only two new model:chat principals and rejects both historical pairs", () => {
    expect(UJI10_QA_OBSERVER_RETEST_ROLES.reduce((sum, role) => sum+role.limit,0)).toBe(6);
    for(const role of UJI10_QA_OBSERVER_RETEST_ROLES){
      const candidate={...service(),id:role.id,name:role.name};
      expect(isUji10QaIdentity(candidate)).toBe(true);
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,observerEnv)).toEqual(role);
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...observerEnv,UJI10_QA_VPS_MOBILE_ENABLED:"false"})).toBeNull();
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...observerEnv,B00106_REVIEWER_ISSUANCE_ENABLED:"true"})).toBeNull();
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...observerEnv,UJI10_QA_OPENAI_GRANT_ID:UJI10_QA_RETEST_GRANT})).toBeNull();
      expect(authorizeUji10Qa(candidate,"aicore.cstlogistic.co.id",NOW,observerEnv)).toBeNull();
    }
    for(const role of [...UJI10_QA_ROLES,...UJI10_QA_RETEST_ROLES]){
      const candidate={...service(),id:role.id,name:role.name};
      expect(isUji10QaIdentity(candidate)).toBe(true);
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,observerEnv)).toBeNull();
    }
  });
  it("uses exactly the new grant ID for durable counter lock and update", async ()=>{
    for(const [k,v] of Object.entries(observerEnv))vi.stubEnv(k,v);
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS","");
    const role=UJI10_QA_OBSERVER_RETEST_ROLES[1];
    const candidate={...service(UJI10_QA_ROLES[1],Date.now()),id:role.id,name:role.name};
    const dialect=new PgDialect();
    let lock: any, update: any;
    vi.spyOn(db,"transaction").mockImplementation((async (operation:(tx:any)=>Promise<unknown>)=>operation({
      select:()=>({from:()=>({where:(p:any)=>{lock=dialect.sqlToQuery(p);return {for:()=>({limit:async()=>[{id:role.id}]})};}})}),
      update:()=>({set:()=>({where:(p:any)=>{update=dialect.sqlToQuery(p);return {returning:async()=>[{id:role.id}]};}})}),
    })) as never);
    expect(await consumeUji10QaRequest(candidate,UJI10_QA_HOST)).toBe(true);
    expect(lock.params).toContain(UJI10_QA_OBSERVER_RETEST_GRANT);
    expect(update.params).toContain(UJI10_QA_OBSERVER_RETEST_GRANT);
    expect(update.params).toContain(2);
    expect(update.params).not.toContain(UJI10_QA_RETEST_GRANT);
  });
});

describe("#483 five role DEV team pilot", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const teamEnv = {...env, UJI10_QA_OPENAI_GRANT_ID: UJI10_QA_TEAM_GRANT, UJI10_QA_VPS_MOBILE_ENABLED:"true", B00106_REVIEWER_ISSUANCE_ENABLED:"false"};
  it("reserves exactly five new identities and six disjoint credits, denies historical and unsafe scope", () => {
    expect(UJI10_QA_TEAM_ROLES.map(r => r.limit)).toEqual([2,1,1,1,1]);
    expect(new Set(UJI10_QA_TEAM_ROLES.map(r => r.id)).size).toBe(5);
    for (const role of UJI10_QA_TEAM_ROLES) {
      const candidate={...service(),id:role.id,name:role.name};
      expect(isUji10QaIdentity(candidate)).toBe(true);
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,teamEnv)).toEqual(role);
      for(const key of ["AI_DISPATCHER_ENABLED","AI_DEV_SAFE_WORKERS_ENABLED","AI_PRODUCTION_WORKERS_ALLOWED","B00106_REVIEWER_ISSUANCE_ENABLED"]) {
        expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...teamEnv,[key]:"true"})).toBeNull();
      }
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...teamEnv,UJI10_QA_VPS_MOBILE_ENABLED:"false"})).toBeNull();
      expect(authorizeUji10Qa({...candidate,scopes:["model:chat","agent:work"]},UJI10_QA_HOST,NOW,teamEnv)).toBeNull();
      expect(authorizeUji10Qa(candidate,"aicore.cstlogistic.co.id",NOW,teamEnv)).toBeNull();
    }
    for(const role of [...UJI10_QA_ROLES,...UJI10_QA_RETEST_ROLES,...UJI10_QA_OBSERVER_RETEST_ROLES]){
      expect(authorizeUji10Qa({...service(),id:role.id,name:role.name},UJI10_QA_HOST,NOW,teamEnv)).toBeNull();
    }
  });
  it("debits each leader/team budget against its exact grant and identity", async () => {
    for (const [k,v] of Object.entries(teamEnv)) vi.stubEnv(k,v);
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS","");
    const dialect=new PgDialect();
    for(const role of UJI10_QA_TEAM_ROLES){
      const candidate={...service(UJI10_QA_ROLES[0],Date.now()),id:role.id,name:role.name};
      let lock: any, update: any;
      vi.spyOn(db,"transaction").mockImplementation((async (operation:(tx:any)=>Promise<unknown>)=>operation({
        select:()=>({from:()=>({where:(p:any)=>{lock=dialect.sqlToQuery(p);return {for:()=>({limit:async()=>[{id:role.id}]})};}})}),
        update:()=>({set:()=>({where:(p:any)=>{update=dialect.sqlToQuery(p);return {returning:async()=>[{id:role.id}]};}})}),
      })) as never);
      expect(await consumeUji10QaRequest(candidate,UJI10_QA_HOST)).toBe(true);
      expect(lock.params).toContain(UJI10_QA_TEAM_GRANT);
      expect(lock.params).toContain(role.id);
      expect(update.params).toContain(role.limit);
      vi.restoreAllMocks();
    }
  });
});

describe("#483 five role DEV team resume", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const teamEnv = {...env, UJI10_QA_OPENAI_GRANT_ID: UJI10_QA_TEAM_RESUME_GRANT, UJI10_QA_VPS_MOBILE_ENABLED:"true", B00106_REVIEWER_ISSUANCE_ENABLED:"false"};
  it("reserves exactly five new identities and five disjoint credits, denies historical and unsafe scope", () => {
    expect(UJI10_QA_TEAM_RESUME_ROLES.map(r => r.limit)).toEqual([1,1,1,1,1]);
    expect(new Set(UJI10_QA_TEAM_RESUME_ROLES.map(r => r.id)).size).toBe(5);
    for (const role of UJI10_QA_TEAM_RESUME_ROLES) {
      const candidate={...service(),id:role.id,name:role.name};
      expect(isUji10QaIdentity(candidate)).toBe(true);
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,teamEnv)).toEqual(role);
      for(const key of ["AI_DISPATCHER_ENABLED","AI_DEV_SAFE_WORKERS_ENABLED","AI_PRODUCTION_WORKERS_ALLOWED","B00106_REVIEWER_ISSUANCE_ENABLED"]) {
        expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...teamEnv,[key]:"true"})).toBeNull();
      }
      expect(authorizeUji10Qa(candidate,UJI10_QA_HOST,NOW,{...teamEnv,UJI10_QA_VPS_MOBILE_ENABLED:"false"})).toBeNull();
      expect(authorizeUji10Qa({...candidate,scopes:["model:chat","agent:work"]},UJI10_QA_HOST,NOW,teamEnv)).toBeNull();
      expect(authorizeUji10Qa(candidate,"aicore.cstlogistic.co.id",NOW,teamEnv)).toBeNull();
    }
    for(const role of [...UJI10_QA_ROLES,...UJI10_QA_RETEST_ROLES,...UJI10_QA_OBSERVER_RETEST_ROLES,...UJI10_QA_TEAM_ROLES]){
      expect(authorizeUji10Qa({...service(),id:role.id,name:role.name},UJI10_QA_HOST,NOW,teamEnv)).toBeNull();
    }
  });
  it("debits each leader/team budget against its exact grant and identity", async () => {
    for (const [k,v] of Object.entries(teamEnv)) vi.stubEnv(k,v);
    vi.stubEnv("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS","");
    const dialect=new PgDialect();
    for(const role of UJI10_QA_TEAM_RESUME_ROLES){
      const candidate={...service(UJI10_QA_ROLES[0],Date.now()),id:role.id,name:role.name};
      let lock: any, update: any;
      vi.spyOn(db,"transaction").mockImplementation((async (operation:(tx:any)=>Promise<unknown>)=>operation({
        select:()=>({from:()=>({where:(p:any)=>{lock=dialect.sqlToQuery(p);return {for:()=>({limit:async()=>[{id:role.id}]})};}})}),
        update:()=>({set:()=>({where:(p:any)=>{update=dialect.sqlToQuery(p);return {returning:async()=>[{id:role.id}]};}})}),
      })) as never);
      expect(await consumeUji10QaRequest(candidate,UJI10_QA_HOST)).toBe(true);
      expect(lock.params).toContain(UJI10_QA_TEAM_RESUME_GRANT);
      expect(lock.params).toContain(role.id);
      expect(update.params).toContain(role.limit);
      vi.restoreAllMocks();
    }
  });
});
