import { describe, expect, it, vi } from "vitest";
import { ISSUE238_QA_TESTS } from "../issue238QaOwnerOriginContract.js";
import {
  reserveIssue238Stage, inspectIssue238StageSnapshotForReview, type DedicatedStageStore,
  type StageSnapshot,
} from "../issue238DedicatedStageContract.js";

const intent = Object.freeze({
  requestId:"22222222-2222-4222-8222-222222222222", selectedTest:ISSUE238_QA_TESTS[0]!,
});
const ownerId=101;
const job = "33333333-3333-4333-8333-333333333333";
const command = "44444444-4444-4444-8444-444444444444";
function row(patch:Partial<StageSnapshot> = {}):StageSnapshot {
  return { requestId:intent.requestId, ownerId, selectedTest:intent.selectedTest,
    source:"issue238-dedicated-owner-stage", environment:"dev", state:"AWAITING_OWNER_APPROVAL",
    taskId:job, taskState:"AWAITING_OWNER_APPROVAL", commandId:command, commandTaskId:job,
    commandState:"AWAITING_OWNER_APPROVAL", commandMetadata:{ issue238QaPurpose:"issue238-pg17-disposable-qa" }, ...patch };
}
function fixture(snapshot:StageSnapshot|null = row()) {
  const reserveOrRead = vi.fn(async (_key:unknown) => snapshot);
  let commits=0, rollbacks=0;
  const store:DedicatedStageStore = { async transaction<T>(callback:(tx:{reserveOrRead:typeof reserveOrRead})=>Promise<T>) {
    try { const result=await callback({reserveOrRead}); commits++; return result; }
    catch (error) { rollbacks++; throw error; }
  }};
  const spy=vi.spyOn(store,"transaction");
  return { store, reserveOrRead, spy, counts:()=>({commits,rollbacks}) };
}
const inspectInTransaction = (store:DedicatedStageStore) => store.transaction(async tx =>
  inspectIssue238StageSnapshotForReview(intent,ownerId,await tx.reserveOrRead({...intent,ownerId})));

describe("Issue238 staging cannot execute after upstream retirement",()=>{
  it.each([undefined,null,{},true,"claimed-owner",
    {enabled:true,appEnv:"development",scope:"issue238:stage",expectedOwnerId:101},
    {enabled:true,appEnv:"production"},
    {role:"owner",approved:true},
    {ownerId,sessionVerified:true},
    {enabled:true,existingSession:{expectedOwnerId:ownerId}},
  ])("denies even asserted identity or enablement, without touching storage",async identity=>{
    const f=fixture();
    await expect(reserveIssue238Stage(intent,{identity,store:f.store}))
      .rejects.toThrow("DEDICATED_OWNER_BINDING_UNAVAILABLE");
    expect(f.spy).not.toHaveBeenCalled();
    expect(f.reserveOrRead).not.toHaveBeenCalled();
    expect(f.counts()).toEqual({commits:0,rollbacks:0});
  });
  it("does not read untrusted identity or store getters",async()=>{
    const read=vi.fn(()=>{throw Error("MUST_NOT_READ");});
    const deps=Object.defineProperties({}, {identity:{get:read},store:{get:read}});
    await expect(reserveIssue238Stage(intent,deps)).rejects.toThrow("DEDICATED_OWNER_BINDING_UNAVAILABLE");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("non-authorizing snapshot review and isolated transaction checks",()=>{
  it("returns only an immutable review result, never a trusted pair",async()=>{
    const f=fixture();const result=await inspectInTransaction(f.store);
    expect(result).toEqual({validation:"REVIEW_ONLY",executionAuthorized:false});
    expect(Object.isFrozen(result)).toBe(true);
    expect(f.counts()).toEqual({commits:1,rollbacks:0});
  });
  it.each([null,[],{}, {...intent,jobId:job},{...intent,commandId:command},{...intent,ownerId},
    {...intent,requestId:"invalid"},{...intent,selectedTest:"unlisted"}, {...intent,role:"owner"}])(
    "rejects invalid intent and request-supplied authority", input=>{
      expect(()=>inspectIssue238StageSnapshotForReview(input,ownerId,row())).toThrow();
    });
  it.each([undefined,null,0,-1,1.5,"101",Number.NaN,Number.MAX_SAFE_INTEGER+1])(
    "rejects invalid numeric identity in review input", id=>{
      expect(()=>inspectIssue238StageSnapshotForReview(intent,id,row())).toThrow("INVALID_REVIEW_OWNER_ID");
    });
  it.each([
    [null,"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({requestId:job}),"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({ownerId:202}),"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({selectedTest:ISSUE238_QA_TESTS[1]}),"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({source:"generic-bridge"}),"NON_RUNNABLE_STAGE_REQUIRED"],
    [row({environment:"prod"}),"NON_RUNNABLE_STAGE_REQUIRED"],
    [row({state:"APPROVED"}),"NON_RUNNABLE_STAGE_REQUIRED"],
    [row({taskState:"PENDING"}),"NON_RUNNABLE_STAGE_REQUIRED"],
    [row({commandState:"PROCESSING"}),"NON_RUNNABLE_STAGE_REQUIRED"],
    [row({commandTaskId:null}),"DURABLE_PAIR_LINK_REQUIRED"],
    [row({commandTaskId:command}),"DURABLE_PAIR_LINK_REQUIRED"],
    [row({commandId:job}),"DURABLE_PAIR_LINK_REQUIRED"],
    [row({taskId:"invalid"}),"DURABLE_PAIR_LINK_REQUIRED"],
    [row({commandMetadata:{}}),"DEDICATED_QUARANTINE_REQUIRED"],
    [row({commandMetadata:{issue238QaPurpose:false}}),"DEDICATED_QUARANTINE_REQUIRED"],
    [row({commandMetadata:{issue238QaPurpose:"wrong"}}),"DEDICATED_QUARANTINE_REQUIRED"],
    [row({commandMetadata:{issue238QaPurpose:"issue238-pg17-disposable-qa",claimToken:"test"}}),"UNEXPECTED_EXECUTION_METADATA"],
    [row({commandMetadata:{issue238QaPurpose:"issue238-pg17-disposable-qa",permit:null}}),"UNEXPECTED_EXECUTION_METADATA"],
    [row({commandMetadata:{issue238QaPurpose:"issue238-pg17-disposable-qa",unknown:"unexpected"}}),"UNREVIEWED_STAGE_METADATA"],
  ] as const)("rejects an invalid joined snapshot INSIDE the fixture transaction",async(snapshot,reason)=>{
    const f=fixture(snapshot);
    await expect(inspectInTransaction(f.store)).rejects.toThrow(reason);
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("idempotent fixture reads never return a pair",async()=>{
    const f=fixture();
    expect(await inspectInTransaction(f.store)).toEqual(await inspectInTransaction(f.store));
    expect(f.reserveOrRead).toHaveBeenCalledTimes(2);
  });
  it("does not turn a fixture commit failure into a successful review",async()=>{
    const store:DedicatedStageStore={async transaction<T>(callback:(tx:{reserveOrRead:(key:unknown)=>Promise<StageSnapshot|null>})=>Promise<T>){
      await callback({reserveOrRead:async()=>row()});throw Error("COMMIT_FAILED");
    }};
    await expect(inspectInTransaction(store)).rejects.toThrow("COMMIT_FAILED");
  });
  it("does not swallow a storage conflict",async()=>{
    const f=fixture();f.reserveOrRead.mockRejectedValueOnce(Error("INTENT_CONFLICT"));
    await expect(inspectInTransaction(f.store)).rejects.toThrow("INTENT_CONFLICT");
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
    expect(f.reserveOrRead).toHaveBeenCalledOnce();
  });
});
