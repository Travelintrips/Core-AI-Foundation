// Read-only LOCAL FIRST pilot adapter. No queue, runtime or authority mutation.
// All expected facts, document pins, auth and store ports must originate from
// the existing authenticated Core/Hub control plane, not a worker payload.
import {createHash} from "node:crypto";
import {validateSopRead} from "./validate-sop-read.mjs";
const canonicalRepo = "Travelintrips/Core-AI-Foundation";
const canonicalPath = "CST-GLOBAL-DEVELOPMENT-SOP.md";
const fieldNames = ["jobId","repository","branch","environment","policyVersion",
  "policyCommit","projectGuidancePath","projectGuidanceBlob","baseSha",
  "checkpointRef","executorId","leaseId","leaseFence","approvedActions"];
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
// Snapshot JSON-compatible request/context data before async document reads.
// This does not replace the authoritative store CAS against live state.
function snapshot(value) {
  const copy = structuredClone(value);
  const seen = new WeakSet();
  function freeze(v) {
    if (v && typeof v === "object" && !seen.has(v)) {
      seen.add(v); for (const child of Object.values(v)) freeze(child); Object.freeze(v);
    }
    return v;
  }
  return freeze(copy);
}
export function gitBlobSha(bytes) {
  return hash("sha1", Buffer.concat([Buffer.from("blob "+bytes.length+"\0"), bytes]));
}
// Staged external project pins only; a name is not a dispatch or adoption grant.
const stagedExternalProjectPins = new Set(["bizportal/bizportal-app", "divarestorxr-dev/Tenant-POS"]);
const validPin = (p, targetRepo) => p && typeof p.repo === "string" &&
  (/^Travelintrips\/[A-Za-z0-9_.-]+$/.test(p.repo) ||
    (p.repo === targetRepo && stagedExternalProjectPins.has(targetRepo))) &&
  typeof p.commit === "string" && /^[a-f0-9]{40}$/.test(p.commit) &&
  typeof p.blob === "string" && /^[a-f0-9]{40}$/.test(p.blob) &&
  typeof p.path === "string" && /^[A-Za-z0-9_.\/-]+$/.test(p.path) &&
  !p.path.split("/").some(x => !x || x === "." || x === "..");
const uniqueKey = p => [p.repo,p.commit,p.path].join(":");
function pinsFor(context) {
  const {policyPin, projectPin, runbookPins} = context;
  if (!validPin(policyPin) || policyPin.repo !== canonicalRepo ||
      policyPin.path !== canonicalPath || policyPin.commit !== context.policyCommit ||
      !validPin(projectPin, context.repository) || projectPin.repo !== context.repository ||
      projectPin.commit !== context.baseSha || projectPin.path !== context.projectGuidancePath ||
      projectPin.blob !== context.projectGuidanceBlob || !Array.isArray(runbookPins) ||
      !runbookPins.every(p => validPin(p, context.repository))) throw Error("INVALID_DOCUMENT_PINS");
  const pins = [policyPin, projectPin, ...runbookPins];
  if (new Set(pins.map(uniqueKey)).size !== pins.length) throw Error("DUPLICATE_DOCUMENT_PIN");
  return pins;
}
async function verifiedDocuments(context, readDocument) {
  const docs = [];
  for (const pin of pinsFor(context)) {
    const bytes = await readDocument(Object.freeze({...pin}));
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 1024*1024 ||
        gitBlobSha(bytes) !== pin.blob) throw Error("DOCUMENT_CONTENT_MISMATCH");
    const text = bytes.toString("utf8");
    if (pin.path === canonicalPath && pin.repo === canonicalRepo &&
        (!text.split(/\r?\n/).some(line => line.startsWith("Versi "+context.policyVersion+" ")) ||
         !text.includes("LOCAL FIRST") || !text.includes("SOP_READ")))
      throw Error("POLICY_CONTENT_MISMATCH");
    docs.push({...pin, sha256:hash("sha256", bytes)});
  }
  return docs;
}
function boundContext(context) {
  if (!context || context.environment !== "CST-DEV" ||
      !["commandId","correlationId","eventId"].every(k =>
        typeof context[k] === "string" && /^[A-Za-z0-9:._-]{1,160}$/.test(context[k])) ||
      !Number.isSafeInteger(context.leaseIssuedAtMs) ||
      context.leaseIssuedAtMs > context.nowMs ||
      !Array.isArray(context.approvedActions) || context.approvedActions.length !== 1 ||
      context.approvedActions[0] !== "read")
    throw Error("PILOT_SCOPE_DENIED");
}
// OpenClaw-side read-only adapter. The caller supplies the already authenticated
// assignment and a pinned read connector. It may not call the runtime claim API.
export async function buildSopReadReceipt(context, readDocument) {
  context = snapshot(context);
  boundContext(context);
  const receipt = Object.fromEntries(fieldNames.map(k => [k, context[k]]));
  receipt.kind = "SOP_READ";
  receipt.commandId = context.commandId;
  receipt.correlationId = context.correlationId;
  receipt.eventId = context.eventId;
  receipt.readAt = new Date(context.nowMs).toISOString();
  if (!validateSopRead(receipt,context).matched) throw Error("SOP_SCOPE_DENIED");
  receipt.documents = await verifiedDocuments(context,readDocument);
  return receipt;
}
// Core/Hub-side independently verify the received reference and content hashes.
// Authentication is supplied by existing transport; worker claims are not trusted.
export async function verifySopReadReceipt(receipt, context, authenticatedExecutorId, readDocument) {
  try {
    receipt = snapshot(receipt); context = snapshot(context);
    boundContext(context);
    if (!receipt || authenticatedExecutorId !== context.executorId ||
        ["commandId","correlationId","eventId"].some(k => receipt[k] !== context[k]) ||
        Date.parse(receipt.readAt) < context.leaseIssuedAtMs ||
        !validateSopRead(receipt,context).matched) return {matched:false,reason:"RECEIPT_SCOPE_DENIED"};
    const docs = await verifiedDocuments(context,readDocument);
    if (!Array.isArray(receipt.documents) || docs.length !== receipt.documents.length ||
        docs.some((d,i) => !receipt.documents[i] ||
          !["repo","commit","path","blob","sha256"].every(k => d[k] === receipt.documents[i][k])))
      return {matched:false,reason:"DOCUMENT_RECEIPT_MISMATCH"};
    return {matched:true,reason:"SOP_READ_VERIFIED"};
  } catch { return {matched:false,reason:"POLICY_READ_FAILED"}; }
}
// The existing durable store must atomically compare current policy, job and
// lease/fence and consume the unique event. No fallback or in-memory store here.
export async function acceptSopReadReceipt(receipt, context, authenticatedExecutorId, readDocument, store) {
  try { receipt = snapshot(receipt); context = snapshot(context); }
  catch { return {matched:false,reason:"RECEIPT_SCOPE_DENIED"}; }
  const check = await verifySopReadReceipt(receipt,context,authenticatedExecutorId,readDocument);
  if (!check.matched) return check;
  if (typeof store?.commitIfCurrent !== "function" || typeof store?.readBack !== "function")
    return {matched:false,reason:"PERSISTENCE_UNAVAILABLE"};
  const evidence = Object.fromEntries([...fieldNames,"kind","commandId","correlationId","eventId","readAt"].map(k => [k,receipt[k]]));
  evidence.documents = receipt.documents.map(d => Object.fromEntries(
    ["repo","commit","path","blob","sha256"].map(k => [k,d[k]])));
  // Hash canonical evidence (ordered by the adapter, not arbitrary input fields).
  const fingerprint = hash("sha256",Buffer.from(JSON.stringify(evidence)));
  try {
    const result = await store.commitIfCurrent({context,evidence,fingerprint});
    if (result !== "inserted" && result !== "duplicate")
      return {matched:false,reason:"STALE_OR_CONFLICT"};
    const persisted = await store.readBack(context.eventId);
    if (persisted?.fingerprint !== fingerprint || persisted?.jobId !== context.jobId)
      return {matched:false,reason:"ACK_READBACK_MISMATCH"};
    return {matched:true,reason:"SOP_READ_ACK_VERIFIED",duplicate:result === "duplicate",fingerprint};
  } catch { return {matched:false,reason:"STORE_RESULT_UNCERTAIN_RECONCILE"}; }
}
