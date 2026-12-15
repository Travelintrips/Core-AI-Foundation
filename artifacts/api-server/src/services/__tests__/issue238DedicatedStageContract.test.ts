import { describe, expect, it, vi } from "vitest";
import { ISSUE238_QA_TESTS } from "../issue238QaOwnerOriginContract.js";
import {
  reserveIssue238Stage, type DedicatedOwnerContext, type DedicatedStageStore,
  type StageSnapshot,
} from "../issue238DedicatedStageContract.js";

// Test-only fixtures; no real reservation, credentials, DB, QA runner or OTP.
const owner: DedicatedOwnerContext = Object.freeze({
  principalId:"11111111-1111-4111-8111-111111111111", role:"owner",
  environment:"dev", scope:"issue238:stage",
});
const intent = Object.freeze({
  requestId:"22222222-2222-4222-8222-222222222222", selectedTest:ISSUE238_QA_TESTS[0]!,
});
const job = "33333333-3333-4333-8333-333333333333";
const command = "44444444-4444-4444-8444-444444444444";
function row(patch:Partial<StageSnapshot> = {}):StageSnapshot {
  return { requestId:intent.requestId, ownerId:owner.principalId, selectedTest:intent.selectedTest,
    source:"issue238-dedicated-owner-stage", environment:"dev", state:"AWAITING_OWNER_APPROVAL",
    taskId:job, taskState:"AWAITING_OWNER_APPROVAL", commandId:command, commandTaskId:job,
    commandState:"AWAITING_OWNER_APPROVAL", commandMetadata:{ issue238QaPurpose:"issue238-pg17-disposable-qa" }, ...patch };
}
function fixture(snapshot:StageSnapshot|null = row(), context:DedicatedOwnerContext|null = owner) {
  const reserveOrRead = vi.fn(async (_key:unknown) => snapshot);
  let commits=0, rollbacks=0;
  const store:DedicatedStageStore = { async transaction<T>(callback:(tx:{reserveOrRead:typeof reserveOrRead})=>Promise<T>) {
    try { const result=await callback({reserveOrRead}); commits++; return result; }
    catch (error) { rollbacks++; throw error; }
  }};
  const spy=vi.spyOn(store,"transaction");
  return { deps:{getOwnerContext:vi.fn(async()=>context),store}, reserveOrRead, spy,
    counts:()=>({commits,rollbacks}) };
}
describe("Issue238 dedicated stage source-only transaction contract", () => {
  it("returns only a frozen identity after trusted transaction success", async () => {
    const f=fixture(); const pair=await reserveIssue238Stage(intent,f.deps);
    expect(pair).toEqual({jobId:job,commandId:command,source:"issue238-dedicated-owner-stage",state:"AWAITING_OWNER_APPROVAL",selectedTest:intent.selectedTest});
    expect(Object.isFrozen(pair)).toBe(true);
    expect(f.reserveOrRead).toHaveBeenCalledOnce();
    expect(f.reserveOrRead).toHaveBeenCalledWith({...intent,ownerId:owner.principalId});
    expect(f.counts()).toEqual({commits:1,rollbacks:0});
  });
  it.each([null,{...owner,role:"admin"},{...owner,role:"agent"},{...owner,environment:"prod"},{...owner,scope:"agent:work"},{...owner,principalId:"not-uuid"}])(
    "denies unauthorized context before storage", async context => {
      const f=fixture(row(),context as DedicatedOwnerContext|null);
      await expect(reserveIssue238Stage(intent,f.deps)).rejects.toThrow("DEDICATED_OWNER_CONTEXT_REQUIRED");
      expect(f.spy).not.toHaveBeenCalled();
    });
  it.each([null,[],{}, {...intent,jobId:job},{...intent,commandId:command},{...intent,ownerId:owner.principalId},
    {...intent,requestId:"invalid"},{...intent,selectedTest:"unlisted"}, {...intent,role:"owner"}])(
    "rejects invalid intent and request-supplied authority", async input => {
      const f=fixture();
      await expect(reserveIssue238Stage(input,f.deps)).rejects.toThrow();
      expect(f.spy).not.toHaveBeenCalled();
    });
  it.each([
    [null,"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({requestId:job}),"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
    [row({ownerId:job}),"AUTHORITATIVE_STAGE_INTENT_MISMATCH"],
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
  ] as const)("rejects an invalid joined snapshot INSIDE the transaction", async (snapshot, reason) => {
    const f=fixture(snapshot);
    await expect(reserveIssue238Stage(intent,f.deps)).rejects.toThrow(reason);
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("allows a storage-managed idempotent re-read without client UUIDs", async()=>{
    const f=fixture();
    expect(await reserveIssue238Stage(intent,f.deps)).toEqual(await reserveIssue238Stage(intent,f.deps));
    expect(f.reserveOrRead).toHaveBeenCalledTimes(2);
  });
  it("does not turn a commit failure into a successful identity", async()=>{
    const store:DedicatedStageStore={async transaction<T>(callback:(tx:{reserveOrRead:(key:unknown)=>Promise<StageSnapshot|null>})=>Promise<T>){
      await callback({reserveOrRead:async()=>row()});throw new Error("COMMIT_FAILED");
    }};
    await expect(reserveIssue238Stage(intent,{store,getOwnerContext:async()=>owner})).rejects.toThrow("COMMIT_FAILED");
  });
  it("does not swallow a storage conflict or synthesize another pair", async()=>{
    const f=fixture(); f.reserveOrRead.mockRejectedValueOnce(new Error("INTENT_CONFLICT"));
    await expect(reserveIssue238Stage(intent,f.deps)).rejects.toThrow("INTENT_CONFLICT");
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
    expect(f.reserveOrRead).toHaveBeenCalledOnce();
  });
});
