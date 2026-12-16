import { describe, expect, it, vi } from "vitest";
import type { DedicatedStageTransaction, StageSnapshot } from "../issue238DedicatedStageContract.js";
import { createDedicatedStageTransactionalStore } from "../issue238DedicatedStageTransactionalStore.js";
import { ISSUE238_QA_TESTS } from "../issue238QaOwnerOriginContract.js";

const key: Parameters<DedicatedStageTransaction["reserveOrRead"]>[0] = Object.freeze({ownerId:101,requestId:"11111111-1111-4111-8111-111111111111",selectedTest:ISSUE238_QA_TESTS[0]!});
// Synthetic contract-shaped data only; no real identity, persistence or authority.
const snapshot: StageSnapshot = {
  ...key, source:"issue238-dedicated-owner-stage",environment:"dev",
  state:"AWAITING_OWNER_APPROVAL",taskState:"AWAITING_OWNER_APPROVAL",commandState:"AWAITING_OWNER_APPROVAL",
  taskId:"22222222-2222-4222-8222-222222222222",commandTaskId:"22222222-2222-4222-8222-222222222222",
  commandId:"33333333-3333-4333-8333-333333333333",commandMetadata:{issue238QaPurpose:"issue238-pg17-disposable-qa"},
};
function harness() {
  const client = Object.freeze({fixture:true});
  const repository = vi.fn(async (_client:typeof client,_key:typeof key):Promise<StageSnapshot|null> => snapshot);
  let commits=0, rollbacks=0;
  const host = { async transaction<T>(fn:(tx:typeof client)=>Promise<T>):Promise<T> {
    try { const result=await fn(client); commits++;return result; }
    catch(e){rollbacks++;throw e;}
  }};
  return {client,repository,host,store:createDedicatedStageTransactionalStore(host,repository),
    counts:()=>({commits,rollbacks})};
}
describe("source-only dedicated transaction adapter",()=>{
  it("passes the same database transaction to repository and commits after validation",async()=>{
    const f=harness();expect(await f.store.transaction(async tx=>tx.reserveOrRead(key))).toBe(snapshot);
    expect(f.repository).toHaveBeenCalledWith(f.client,key);
    expect(f.counts()).toEqual({commits:1,rollbacks:0});
  });
  it.each([
    null,
    {requestId:key.requestId} as StageSnapshot,
    {...snapshot,ownerId:202},
    {...snapshot,commandTaskId:null},
    {...snapshot,commandMetadata:{}},
    {...snapshot,source:"LOCAL_FIXTURE_ONLY"},
  ])("rolls back an invalid repository result even when callback catches denial",async invalid=>{
    const f=harness();f.repository.mockResolvedValueOnce(invalid);
    await expect(f.store.transaction(async tx=>{try{await tx.reserveOrRead(key);}catch{}return "not-authority";}))
      .rejects.toThrow("DEDICATED_TRANSACTION_INCOMPLETE");
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("rolls back invalid output even when callback does not explicitly inspect it",async()=>{
    const f=harness();f.repository.mockResolvedValueOnce(null);
    await expect(f.store.transaction(async tx=>{await tx.reserveOrRead(key);return 1;}))
      .rejects.toThrow();
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("rolls back if validation throws after persistence",async()=>{
    const f=harness();await expect(f.store.transaction(async tx=>{await tx.reserveOrRead(key);throw Error("VALIDATION_DENIED");})).rejects.toThrow("VALIDATION_DENIED");
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("fails if repository error is swallowed",async()=>{
    const f=harness();f.repository.mockRejectedValueOnce(Error("DB_ERROR"));
    await expect(f.store.transaction(async tx=>{try{await tx.reserveOrRead(key);}catch{}return "not-authority";})).rejects.toThrow("DEDICATED_TRANSACTION_INCOMPLETE");
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("rejects a second reservation even if callback catches it",async()=>{
    const f=harness();await expect(f.store.transaction(async tx=>{await tx.reserveOrRead(key);try{await tx.reserveOrRead(key);}catch{}return 1;})).rejects.toThrow("DEDICATED_TRANSACTION_INCOMPLETE");
    expect(f.repository).toHaveBeenCalledOnce();expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("rejects a callback that did not reserve",async()=>{
    const f=harness();await expect(f.store.transaction(async()=>1)).rejects.toThrow("DEDICATED_TRANSACTION_INCOMPLETE");
    expect(f.repository).not.toHaveBeenCalled();
  });
  it("rejects and drains an unawaited database operation",async()=>{
    const f=harness();let finish!:()=>void;const barrier=new Promise<void>(r=>{finish=r;});
    f.repository.mockImplementationOnce(async()=>{await barrier;return snapshot;});
    const operation=f.store.transaction(async tx=>{void tx.reserveOrRead(key);return 1;});
    const rejected=expect(operation).rejects.toThrow("DEDICATED_TRANSACTION_INCOMPLETE");
    await Promise.resolve();expect(f.counts()).toEqual({commits:0,rollbacks:0});finish();await rejected;
    expect(f.counts()).toEqual({commits:0,rollbacks:1});
  });
  it("invalidates the transaction handle after callback ends",async()=>{
    const f=harness();let saved!:DedicatedStageTransaction;
    await f.store.transaction(async tx=>{saved=tx;return tx.reserveOrRead(key);});
    await expect(saved.reserveOrRead(key)).rejects.toThrow("DEDICATED_TRANSACTION_CALL_DENIED");
    expect(f.repository).toHaveBeenCalledOnce();
  });
  it("does not claim success or automatically retry on commit uncertainty",async()=>{
    const f=harness();const host={async transaction<T>(fn:(tx:typeof f.client)=>Promise<T>):Promise<T>{await fn(f.client);throw Error("COMMIT_UNCERTAIN");}};
    const store=createDedicatedStageTransactionalStore(host,f.repository);
    await expect(store.transaction(async tx=>tx.reserveOrRead(key))).rejects.toThrow("COMMIT_UNCERTAIN");
    expect(f.repository).toHaveBeenCalledOnce();
  });
});
