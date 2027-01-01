// Reconciles the existing GPT02 callback outbox format from 84d81797b.
// No provider/browser access; only the injected, scoped after-review request.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describeTransportError } from "./deepseek-transport-diagnostics.mjs";
const UUID=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const statuses=new Set(["PENDING","UNAVAILABLE","REJECTED","RECEIPT_MISMATCH"]);
const ROUTE="/ai/agent-runtime/dev/gpt02/continue-partial/after-review";
const MAX_ATTEMPTS=5;
export function createGpt02CallbackOutbox({directory,requestResponse}) {
  if(!directory||typeof requestResponse!=="function") throw Error("GPT02_CALLBACK_OUTBOX_CONFIG_INVALID");
  function valid(item) {
    return item?.version===1 && UUID.test(String(item.commandId||"")) &&
      Number.isInteger(item.attempts) && item.attempts>=0 &&
      statuses.has(item.lastStatus) &&
      typeof item.createdAt==="string" && Number.isFinite(Date.parse(item.createdAt)) &&
      (item.reviewResponseId===undefined||UUID.test(String(item.reviewResponseId)));
  }
  function write(item) {
    if(!valid(item)) throw Error("GPT02_CALLBACK_OUTBOX_RECORD_INVALID");
    fs.mkdirSync(directory,{recursive:true});
    const target=path.join(directory,item.commandId+".json");
    const temporary=target+"."+randomUUID()+".tmp";
    const stored={version:1,commandId:item.commandId,createdAt:item.createdAt,attempts:item.attempts,lastStatus:item.lastStatus,lastError:item.lastError||null};
    if(item.reviewResponseId)stored.reviewResponseId=item.reviewResponseId;
    const fd=fs.openSync(temporary,"wx",0o600);
    try{fs.writeFileSync(fd,JSON.stringify(stored)+"\n","utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(temporary,target);
    return item;
  }
  function read(commandId) {
    if(!UUID.test(String(commandId||"")))throw Error("GPT02_CALLBACK_OUTBOX_COMMAND_ID_INVALID");
    const target=path.join(directory,commandId+".json");
    let item;
    try{item=JSON.parse(fs.readFileSync(target,"utf8"));}
    catch(error){if(error?.code==="ENOENT")return null;throw Error("GPT02_CALLBACK_OUTBOX_UNREADABLE");}
    if(!valid(item)||item.commandId!==commandId)throw Error("GPT02_CALLBACK_OUTBOX_RECORD_INVALID");
    return item;
  }
  function attemptFencePath(commandId) {return path.join(directory,commandId+".attempt");}
  function begin(commandId) {
    const prior=read(commandId);
    if(prior)return prior; // Never reset retry budget or overwrite prior evidence.
    if(fs.existsSync(attemptFencePath(commandId)))throw Error("GPT02_CALLBACK_PRIOR_ATTEMPT_RECONCILIATION_REQUIRED");
    return write({version:1,commandId,createdAt:new Date().toISOString(),attempts:0,lastStatus:"PENDING",lastError:null});
  }
  function confirmReceipt(commandId,reviewResponseId) {
    if(!UUID.test(String(reviewResponseId||"")))throw Error("GPT02_CALLBACK_RECEIPT_INVALID");
    const item=read(commandId);
    if(!item)throw Error("GPT02_CALLBACK_OUTBOX_PENDING_RECORD_REQUIRED");
    if(item.reviewResponseId&&item.reviewResponseId!==reviewResponseId)throw Error("GPT02_CALLBACK_RECEIPT_CONFLICT");
    return write({...item,reviewResponseId});
  }
  async function attempt(commandId) {
    const item=read(commandId);
    if(!item)return {status:"ABSENT"};
    if(item.attempts>=MAX_ATTEMPTS)return {status:"RETRY_BUDGET_EXHAUSTED"};
    // A failed or interrupted POST may already have committed. Even legacy
    // pending records with attempts > 0 must be reconciled, never retried.
    if(item.attempts!==0||item.lastStatus!=="PENDING"||fs.existsSync(attemptFencePath(commandId)))
      return {status:"RECONCILIATION_REQUIRED"};
    // An older pre-receipt item is preserved for read-only reconciliation, never replayed.
    if(!item.reviewResponseId)return {status:"RECEIPT_REQUIRED"};
    // Reserve exactly once across processes. Keep the fence even after success
    // or a crash; an existing fence is never reset by begin/flush.
    let fence;
    try{fence=fs.openSync(attemptFencePath(commandId),"wx",0o600);}
    catch(error){if(error?.code==="EEXIST")return {status:"RECONCILIATION_REQUIRED"};throw error;}
    try{fs.writeFileSync(fence,JSON.stringify({version:1,commandId,reviewResponseId:item.reviewResponseId,createdAt:new Date().toISOString()})+"\n","utf8");fs.fsyncSync(fence);}finally{fs.closeSync(fence);}
    item.attempts++;item.lastStatus="PENDING";item.lastError=null;write(item);
    let result;
    try{
      const response=await requestResponse(ROUTE,{method:"POST",body:JSON.stringify({reviewCommandId:commandId,reviewResponseId:item.reviewResponseId})});
      let body=null;try{body=await response.json();}catch{}
      const matched=response.ok&&body?.accepted===true&&body?.queued===true&&
        body?.reviewCommandId===commandId&&body?.reviewResponseId===item.reviewResponseId&&
        UUID.test(String(body?.commandId||""))&&["PASS","REVISE"].includes(body?.reviewDecision);
      if(matched){
        fs.unlinkSync(path.join(directory,commandId+".json"));
        // A queue receipt is not an assistant ACK or E2E completion.
        return {status:"QUEUED",commandId:body.commandId,alreadyQueued:body.alreadyQueued===true};
      }
      result={status:response.ok?"RECEIPT_MISMATCH":response.status>=400&&response.status<500?"REJECTED":"UNAVAILABLE",httpStatus:response.status};
    }catch(error){result={status:"UNAVAILABLE",diagnostic:describeTransportError(error)};}
    item.lastStatus=result.status;item.lastError=result.httpStatus??result.diagnostic??null;write(item);
    return result;
  }
  async function flush() {
    let names;try{names=fs.readdirSync(directory);}catch(error){if(error?.code==="ENOENT")return {resolved:0,pending:0};throw error;}
    let resolved=0,pending=0;
    for(const name of names){
      // Unknown JSON or interrupted atomic write must not be silently ignored.
      if(!name.endsWith(".json")&&!name.endsWith(".tmp"))continue;
      if(!/^[0-9a-f-]{36}\.json$/i.test(name)){pending++;continue;}
      try{const result=await attempt(name.slice(0,-5));if(result.status==="QUEUED")resolved++;else pending++;}
      catch{pending++;}
    }
    return {resolved,pending};
  }
  return {begin,confirmReceipt,attempt,flush};
}
