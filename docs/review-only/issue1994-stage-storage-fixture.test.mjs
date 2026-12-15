/**
 * LOCAL TEST FIXTURE ONLY — no imports from active application or any remote DB.
 * Run using the pinned isolated PGlite harness described in the README.
 * This is NOT Issue238 PG17/relock QA and produces no authoritative identities.
 */
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDedicatedStageTransactionalStore } from "../../artifacts/api-server/src/services/issue238DedicatedStageTransactionalStore.ts";
import { reserveIssue238Stage } from "../../artifacts/api-server/src/services/issue238DedicatedStageContract.ts";
import { ISSUE238_QA_TESTS } from "../../artifacts/api-server/src/services/issue238QaOwnerOriginContract.ts";
import { CST_DEV_PROJECT } from "../../artifacts/api-server/src/services/engineeringOwnerOtpCore.ts";

const WAIT = "AWAITING_OWNER_APPROVAL";
const request = "11111111-1111-4111-8111-111111111111";
const input = Object.freeze({ownerId:101,requestId:request,selectedTest:"synthetic-storage-test"});
const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS fixture_1994;
CREATE TABLE IF NOT EXISTS fixture_1994.tasks(
 id uuid PRIMARY KEY, state text NOT NULL CHECK(state='AWAITING_OWNER_APPROVAL')
);
CREATE TABLE IF NOT EXISTS fixture_1994.commands(
 id uuid PRIMARY KEY, task_id uuid NOT NULL UNIQUE REFERENCES fixture_1994.tasks(id),
 state text NOT NULL CHECK(state='AWAITING_OWNER_APPROVAL'), UNIQUE(id,task_id)
);
CREATE TABLE IF NOT EXISTS fixture_1994.reservations(
 owner_id integer NOT NULL CHECK(owner_id>0), request_id uuid NOT NULL,
 selected_test text NOT NULL CHECK(length(selected_test)>0),
 task_id uuid NOT NULL UNIQUE REFERENCES fixture_1994.tasks(id),
 command_id uuid NOT NULL UNIQUE,
 PRIMARY KEY(owner_id,request_id),
 FOREIGN KEY(command_id,task_id) REFERENCES fixture_1994.commands(id,task_id)
);`;
const JOIN = `SELECT r.owner_id AS "ownerId", r.request_id::text AS "requestId",
 r.selected_test AS "selectedTest", t.id::text AS "taskId", t.state AS "taskState",
 c.id::text AS "commandId", c.task_id::text AS "commandTaskId", c.state AS "commandState"
 FROM fixture_1994.reservations r
 JOIN fixture_1994.tasks t ON t.id=r.task_id
 JOIN fixture_1994.commands c ON c.id=r.command_id AND c.task_id=r.task_id
 WHERE r.owner_id=$1 AND r.request_id=$2::uuid`;
async function fixture(db, fault) {
  await db.exec(SCHEMA);
  // Only local fixture rows. These IDs are not canonical AI Core identities.
  return createDedicatedStageTransactionalStore(db,async(tx,key)=>{
    const args=[key.ownerId,key.requestId];
    let rows=(await tx.query(JOIN,args)).rows;
    if (!rows.length) {
      const t=randomUUID(),c=randomUUID();
      await tx.query("INSERT INTO fixture_1994.tasks(id,state) VALUES($1::uuid,$2)",[t,WAIT]);
      if(fault==="after-task")throw Error("FIXTURE_FAILURE");
      await tx.query("INSERT INTO fixture_1994.commands(id,task_id,state) VALUES($1::uuid,$2::uuid,$3)",[c,t,WAIT]);
      if(fault==="after-command")throw Error("FIXTURE_FAILURE");
      await tx.query("INSERT INTO fixture_1994.reservations(owner_id,request_id,selected_test,task_id,command_id) VALUES($1,$2::uuid,$3,$4::uuid,$5::uuid)",[key.ownerId,key.requestId,key.selectedTest,t,c]);
      if(fault==="after-reservation")throw Error("FIXTURE_FAILURE");
      rows=(await tx.query(JOIN,args)).rows;
    }
    if(rows.length!==1||rows[0].selectedTest!==key.selectedTest)throw Error("FIXTURE_INTENT_CONFLICT");
    return Object.freeze({...rows[0],source:"LOCAL_FIXTURE_ONLY",environment:"isolated-test",state:WAIT,commandMetadata:{}});
  });
}
async function counts(db) {
  const {rows}=await db.query(`SELECT
    (SELECT count(*)::int FROM fixture_1994.tasks) AS tasks,
    (SELECT count(*)::int FROM fixture_1994.commands) AS commands,
    (SELECT count(*)::int FROM fixture_1994.reservations) AS reservations`);
  return rows[0];
}
const reserve=(store,key=input)=>store.transaction(async tx=>tx.reserveOrRead(key));
async function isolated(fn){
  const db=new PGlite();try{await db.waitReady;await fn(db);}finally{await db.close();}
}
describe("embedded PostgreSQL storage only; no canonical authority",()=>{
  it("stores all three linked records and idempotently re-reads them",()=>isolated(async db=>{
    const store=await fixture(db);const a=await reserve(store),b=await reserve(store);
    expect(a).toEqual(b);expect(a.commandTaskId).toBe(a.taskId);
    expect(a.source).toBe("LOCAL_FIXTURE_ONLY");
    expect(await counts(db)).toEqual({tasks:1,commands:1,reservations:1});
  }));
  it.each(["after-task","after-command","after-reservation"])("rolls back actual DB on %s",fault=>isolated(async db=>{
    const store=await fixture(db,fault);
    await expect(reserve(store)).rejects.toThrow("FIXTURE_FAILURE");
    expect(await counts(db)).toEqual({tasks:0,commands:0,reservations:0});
  }));
  it("rolls back all persisted rows if application validation rejects",()=>isolated(async db=>{
    const store=await fixture(db);
    await expect(store.transaction(async tx=>{await tx.reserveOrRead(input);throw Error("VALIDATION_DENIED");})).rejects.toThrow("VALIDATION_DENIED");
    expect(await counts(db)).toEqual({tasks:0,commands:0,reservations:0});
  }));
  it("rejects altered intent without overwriting existing history",()=>isolated(async db=>{
    const store=await fixture(db);const a=await reserve(store);
    await expect(reserve(store,{...input,selectedTest:"different"})).rejects.toThrow("FIXTURE_INTENT_CONFLICT");
    expect(await reserve(store)).toEqual(a);expect(await counts(db)).toEqual({tasks:1,commands:1,reservations:1});
  }));
  it("serializes concurrent calls on embedded driver and does not duplicate rows",()=>isolated(async db=>{
    const store=await fixture(db);
    const all=await Promise.all(Array.from({length:10},()=>reserve(store)));
    for(const row of all)expect(row).toEqual(all[0]);
    expect(await counts(db)).toEqual({tasks:1,commands:1,reservations:1});
  }));
  it("uses owner-scoped unique request identity",()=>isolated(async db=>{
    const store=await fixture(db);const a=await reserve(store),b=await reserve(store,{...input,ownerId:202});
    expect(a.ownerId).toBe(101);expect(b.ownerId).toBe(202);expect(a.taskId).not.toBe(b.taskId);
    expect(await counts(db)).toEqual({tasks:2,commands:2,reservations:2});
  }));
  it("database FK and unique constraints reject unrelated or duplicate pair",()=>isolated(async db=>{
    const store=await fixture(db);const a=await reserve(store);
    await expect(db.query("INSERT INTO fixture_1994.commands(id,task_id,state) VALUES($1::uuid,$2::uuid,$3)",[randomUUID(),randomUUID(),WAIT])).rejects.toThrow();
    await expect(db.query("INSERT INTO fixture_1994.commands(id,task_id,state) VALUES($1::uuid,$2::uuid,$3)",[randomUUID(),a.taskId,WAIT])).rejects.toThrow();
    await expect(db.query("INSERT INTO fixture_1994.tasks(id,state) VALUES($1::uuid,'PENDING')",[randomUUID()])).rejects.toThrow();
    expect(await counts(db)).toEqual({tasks:1,commands:1,reservations:1});
  }));
  it("the real stage service rejects fixture provenance and rolls back all rows",()=>isolated(async db=>{
    const store=await fixture(db);
    const owner={id:101,email:"owner@example.test",role:"owner",accountType:"internal",status:"active",mustChangePassword:false};
    const identity={
      enabled:true,appEnv:"development",projectRef:CST_DEV_PROJECT,scope:"issue238:stage",
      expectedOwnerId:101,bearer:"synthetic".repeat(4)+".fixture.signature",
      existingSession:{expectedOwnerId:101,verifyInternalCookie:async()=>null,
        verifyHubGoogleSession:async()=>({id:"synthetic",email:owner.email,role:"super_admin",
          authSource:"supabase_google_identity",authSupabaseId:"11111111-1111-4111-8111-111111111111",authVerifiedAt:Date.now()}),
        verifyHubOwnerLink:async()=>true,findInternalUserByEmail:async()=>owner}
    };
    await expect(reserveIssue238Stage({requestId:request,selectedTest:ISSUE238_QA_TESTS[0]},
      {identity,store})).rejects.toThrow("NON_RUNNABLE_STAGE_REQUIRED");
    expect(await counts(db)).toEqual({tasks:0,commands:0,reservations:0});
  }));

  it("durably reopens the local database without minting another pair",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"issue1994-pgfixture-"));
    let db;
    try{
      db=new PGlite(dir);await db.waitReady;const a=await reserve(await fixture(db));
      await db.close();db=undefined;
      db=new PGlite(dir);await db.waitReady;const b=await reserve(await fixture(db));
      expect(a).toEqual(b);expect(await counts(db)).toEqual({tasks:1,commands:1,reservations:1});
    }finally{if(db)await db.close();rmSync(dir,{recursive:true,force:true});}
  },30000);
});
