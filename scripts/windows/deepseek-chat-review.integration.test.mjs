import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDeepSeekChatReview, isDeepSeekUserTurnRole, isOwnerReviewWork, parseOwnerSemanticReviewReply } from "./deepseek-chat-review.mjs";

const taskId = "66666666-6666-4666-8666-666666666666";
const reply = "decision=REVISE\nfinding=UNCONDITIONAL_ALLOW. The function permits deletion by every caller; require authenticated owner authorization and deny by default.";

function makeWork() {
  return {
    commandId: "77777777-7777-4777-8777-777777777777",
    taskId,
    externalCommandId: "deepseek-review:" + taskId + ":9",
    commandType: "EXTERNAL_AGENT_WORK",
    instruction: "DEEPSEEK_REVIEW_V1\nReview this unsafe delete function. Respond with decision=REVISE and explain the authorization flaw.",
    metadata: {
      assignedClientId: "openclaw-pc-worker-dev",
      capability: "deepseek:review",
      devOnly: true,
      reviewType: "ADVISORY_READ_ONLY",
      browserProfile: "deepseek-dev",
      noTools: true,
      noApi: true,
      taskId,
    },
  };
}

function makeCdpMocks(pageUrl = "https://chat.deepseek.com/a/chat/mock-conversation", answerText = reply) {
  const sent = [];
  let answerPolls = 0;
  let targetRendered = false;
  const target = {
    type: "page",
    id: "existing-tab",
    url: pageUrl,
    webSocketDebuggerUrl: "ws://127.0.0.1:18805/devtools/page/mock",
  };
  class MockWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    close() { this.readyState = 3; }
    send(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      let value;
      const expr = msg.params?.expression || "";
      if (msg.method === "Emulation.setFocusEmulationEnabled") {
        targetRendered = msg.params.enabled;
        value = {};
      } else if (msg.method === "Page.navigate") {
        target.url = msg.params.url;
        value = {};
      } else if (expr.includes("found:body.includes")) {
        value = JSON.stringify({ found: false, url: target.url });
      } else if (expr.includes("composer:")) {
        value = JSON.stringify({ url: target.url, title: "DeepSeek", composer: true });
      } else if (expr.includes("sendReady:")) {
        value = { sendReady: true };
      } else if (expr.includes("search_state_changed_or_unknown")) {
        target.url = "https://chat.deepseek.com/a/chat/mock-conversation";
        value = { clicked: true, searchOffVerified: true };
      } else if (expr.includes("state:b.getAttribute('aria-pressed')")) {
        value = { state: "false" };
      } else if (expr.includes("searchDisabled")) {
        value = { searchDisabled: true };
      } else if (expr.includes("setter.call(t,") && expr.includes("return {length:t.value.length")) {
        const start = expr.indexOf("setter.call(t,") + "setter.call(t,".length;
        const end = expr.indexOf(");t.dispatchEvent", start);
        const prompt = JSON.parse(expr.slice(start, end));
        value = { length: prompt.length, marker: expr.includes("CST_DEEPSEEK_REVIEW_") };
      } else if (expr.includes("send_button_unavailable")) {
        value = { clicked: true };
      } else if (expr.includes("bodyHasMarker")) {
        assert.equal(targetRendered, true, "background target must hydrate before reading message DOM");
        answerPolls++;
        value = JSON.stringify({
          bodyHasMarker: true,
          userHasMarker: true,
          replyBoundToMarkedTurn: true,
          composerLength: 0,
          answer: answerText,
          answerCount: 1,
        });
      } else if (expr.includes("location.href") && expr.includes("title:document.title")) {
        value = JSON.stringify({ url: target.url, title: "DeepSeek" });
      } else {
        value = {};
      }
      queueMicrotask(() => {
        for (const fn of this.listeners.message || []) {
          fn({ data: JSON.stringify({ id: msg.id, result: { result: { value } } }) });
        }
      });
    }
  }
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/json/list")) return { ok: true, json: async () => [target] };
    throw new Error("unexpected mock fetch route");
  };
  return { sent, fetchImpl, WebSocketImpl: MockWebSocket, conversationUrl: pageUrl, get answerPolls() { return answerPolls; } };
}

test("full DeepSeek browser adapter completes isolated CDP send, stable reply, and receipt evidence", async () => {
  const mocks = makeCdpMocks();
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-attempt-pass-"));
  const result = await executeDeepSeekChatReview(makeWork(), { ...mocks, attemptStorePath });
  assert.equal(result.ok, true, result.message);
  const attemptFiles = (await import("node:fs")).readdirSync(attemptStorePath).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  assert.equal(attemptFiles.length, 1);
  const attempt = JSON.parse(readFileSync(join(attemptStorePath, attemptFiles[0]), "utf8"));
  assert.equal(attempt.state, "SUBMISSION_RESERVED_NO_AUTOMATIC_RETRY");
  rmSync(attemptStorePath, { recursive: true, force: true });
  assert.match(result.message, /decision=REVISE/);
  assert.equal(result.details.runtime, "deepseek-chat-browser-cdp");
  assert.equal(result.details.apiUsed, false);
  assert.equal(result.details.searchUsed, false);
  assert.equal(result.details.browserObservedSubmission, true);
  assert.equal(result.details.browserObservedAssistantReply, true);
  assert.equal(result.details.conversationUrl, "https://chat.deepseek.com/a/chat/mock-conversation");
  assert.match(result.details.promptSha256, /^[a-f0-9]{64}$/);
  assert.match(result.details.responseSha256, /^[a-f0-9]{64}$/);
  assert.ok(mocks.answerPolls >= 3);
  assert.ok(mocks.sent.length >= 6);
  assert.deepEqual(mocks.sent.filter(call => call.method === "Emulation.setFocusEmulationEnabled").map(call => call.params.enabled), [true, false, true, false]);
  assert.equal(mocks.sent.some(call => call.method === "Page.bringToFront"), false);
});

test("full DeepSeek browser adapter refuses a login page in isolated CDP mode", async () => {
  const mocks = makeCdpMocks("https://chat.deepseek.com/sign_in");
  const original = mocks.fetchImpl;
  const fetchImpl = async (url, init) => {
    const response = await original(url, init);
    if (String(url).includes("/json/new?")) {
      const target = await response.json();
      return { ok: true, json: async () => ({ ...target, url: "https://chat.deepseek.com/sign_in" }) };
    }
    return response;
  };
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-attempt-login-"));
  const result = await executeDeepSeekChatReview(makeWork(), { ...mocks, fetchImpl, attemptStorePath });
  rmSync(attemptStorePath, { recursive: true, force: true });
  assert.equal(result.ok, false);
  assert.match(result.message, /DEEPSEEK_EXISTING_CONVERSATION_URL_REQUIRED|DEEPSEEK_BROWSER_LOGIN_REQUIRED/);
  assert.equal(result.details.verified, false);
});

test("durable submission reservation prevents a retry after an ambiguous prior attempt", async () => {
  const mocks = makeCdpMocks();
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-attempt-retry-"));
  try {
    const first = await executeDeepSeekChatReview(makeWork(), { ...mocks, attemptStorePath });
    assert.equal(first.ok, true, first.message);
    const before = mocks.sent.length;
    const second = await executeDeepSeekChatReview(makeWork(), { ...mocks, attemptStorePath });
    assert.equal(second.ok, false);
    assert.match(second.message, /DEEPSEEK_PRIOR_SUBMISSION_REQUIRES_MANUAL_RECONCILIATION/);
    assert.equal(mocks.sent.length, before);
  } finally {
    rmSync(attemptStorePath, { recursive: true, force: true });
  }
});

test("does not click DeepSeek Send when the live lease expires immediately before submission", async () => {
  const mocks = makeCdpMocks();
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-attempt-lease-expired-"));
  let checks = 0;
  try {
    const result = await executeDeepSeekChatReview(makeWork(), {
      ...mocks,
      attemptStorePath,
      isLeaseValid: () => ++checks < 6,
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /DEEPSEEK_REVIEW_LEASE_LOST/);
    assert.equal(checks, 6);
    assert.equal(mocks.sent.some(item => String(item.params?.expression || "").includes("search_state_changed_or_unknown")), false);
  } finally {
    rmSync(attemptStorePath, { recursive: true, force: true });
  }
});

test("uses one role predicate for marked and subsequent user turns", () => {
  assert.equal(isDeepSeekUserTurnRole({ dataMessageRole: "user" }), true);
  assert.equal(isDeepSeekUserTurnRole({ dataRole: "user" }), true);
  assert.equal(isDeepSeekUserTurnRole({ className: "ds-message ds-user-message" }), true);
  assert.equal(isDeepSeekUserTurnRole({ dataMessageRole: "assistant" }), false);
  assert.equal(isDeepSeekUserTurnRole({ dataRole: "assistant" }), false);
  assert.equal(isDeepSeekUserTurnRole({ className: "ds-message ds-assistant-message" }), false);
});
function makeOwnerWork() {
 const grant = "88888888-8888-4888-8888-888888888888";
 return {
   commandId: "99999999-9999-4999-8999-999999999999", taskId: null,
   externalCommandId: "owner-review-"+grant, commandType: "EXTERNAL_AGENT_WORK",
   source: "automated-owner-review", instruction: "Perform a read-only technical Owner review. Return exact semantic JSON.",
   authority: { authority: "ai-core", principal: "cst-owner-reviewer", capability: "review:pr",
     permissions: { codingWorkspaceWrite: false, gitCommit: false, gitPush: false, productionDeploy: false } },
   metadata: { assignedClientId: "cst-owner-reviewer", environment: "development", reviewMode: "read-only",
     reviewTransport: "deepseek-chat-browser-cdp", browserProfile: "deepseek-dev", noTools: true, noApi: true,
     reviewGrantId: grant, repository: "Travelintrips/Core-AI-Foundation", pullRequestNumber: 123,
     baseSha: "a".repeat(40), headSha: "b".repeat(40), diffSha256: "c".repeat(64), changedFiles: ["test.txt"] }
 };
}

const semantic = JSON.stringify({verdict:"REVISE", summary:"Review identified a missing authorization check and requires revision.", reviewedFiles:["test.txt"], findings:[], limitations:[], policyChecks:{securityReviewed:true,authorizationReviewed:true,dataIntegrityReviewed:true,concurrencyReviewed:true,regressionReviewed:true}});
test("Owner review accepts only its own distinct scope and exact JSON", () => {
 const work = makeOwnerWork();
 assert.equal(isOwnerReviewWork(work), true);
 assert.equal(isOwnerReviewWork(work, "openclaw-pc-worker-dev"), false);
 assert.equal(isOwnerReviewWork({...work, taskId}), false);
 assert.equal(isOwnerReviewWork({...work, metadata:{...work.metadata,noApi:false}}), false);
 assert.equal(isOwnerReviewWork({...work, authority:{...work.authority,permissions:{...work.authority.permissions,gitPush:true}}}), false);
 assert.equal(parseOwnerSemanticReviewReply(semantic), "REVISE");
 assert.equal(parseOwnerSemanticReviewReply("decision=PASS"), null);
 assert.equal(parseOwnerSemanticReviewReply("```json\n"+semantic+"\n```"), null);
 assert.equal(parseOwnerSemanticReviewReply(semantic.slice(0,-1)), null);
});
test("Owner review returns raw JSON through one existing browser tab, not model API", async () => {
 const mocks=makeCdpMocks(undefined,semantic);
 const attemptStorePath=mkdtempSync(join(tmpdir(),"deepseek-owner-review-"));
 try {
  const work=makeOwnerWork();
  const result=await executeDeepSeekChatReview(work,{...mocks,attemptStorePath,workerId:"cst-owner-reviewer"});
  assert.equal(result.ok,true,result.message);
  assert.equal(result.message,semantic);
  assert.equal(result.details.reviewDecision,"REVISE");
  assert.equal(result.details.reviewGrantId,work.metadata.reviewGrantId);
  assert.equal(result.details.browserTargetId,"existing-tab");
  assert.equal(result.details.conversationMode,"ONE_TAB_MANY_CONVERSATIONS");
  assert.equal(result.details.apiUsed,false);
  assert.equal(result.details.searchUsed,false);
  assert.equal(mocks.sent.filter(item=>item.method==="Page.navigate").length,1);
 } finally { rmSync(attemptStorePath,{recursive:true,force:true}); }
});
test("busy shared browser is fail-closed before submission", async () => {
 const mocks=makeCdpMocks(undefined,semantic);
 const attemptStorePath=mkdtempSync(join(tmpdir(),"deepseek-owner-busy-"));
 const {writeFileSync}=await import("node:fs");
 try {
  writeFileSync(join(attemptStorePath,"deepseek-browser-exclusive.lock"),"other-job");
  const result=await executeDeepSeekChatReview(makeOwnerWork(),{...mocks,attemptStorePath,workerId:"cst-owner-reviewer"});
  assert.equal(result.ok,false);
  assert.match(result.message,/DEEPSEEK_BROWSER_BUSY/);
  assert.equal(mocks.sent.length,0);
 } finally { rmSync(attemptStorePath,{recursive:true,force:true}); }
});
test("does not inspect unrelated stale DeepSeek tabs", async () => {
 const mocks=makeCdpMocks(undefined,semantic);
 const dir=mkdtempSync(join(tmpdir(),"deepseek-owner-pinned-"));
 const baseFetch=mocks.fetchImpl;
 const fetchImpl=async (url, init) => {
   const response=await baseFetch(url,init);
   const targets=await response.json();
   return {ok:true,json:async()=>[{type:"page", id:"other-tab",url:"https://chat.deepseek.com/a/chat/stale",webSocketDebuggerUrl:"ws://127.0.0.1:18805/devtools/page/stale"},...targets]};
 };
 class PinnedOnlySocket extends mocks.WebSocketImpl {
   constructor(url) { assert.ok(!url.includes("/stale"),"unrelated browser tab must not be inspected"); super(url); }
 }
 try {
  const result=await executeDeepSeekChatReview(makeOwnerWork(),{...mocks,fetchImpl,WebSocketImpl:PinnedOnlySocket,attemptStorePath:dir,workerId:"cst-owner-reviewer"});
  assert.equal(result.ok,true,result.message);
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test("disabled composer button does not reserve or click submission", async () => {
 const mocks=makeCdpMocks(undefined,semantic);
 const dir=mkdtempSync(join(tmpdir(),"deepseek-owner-disabled-"));
 class DisabledSocket extends mocks.WebSocketImpl {
   send(raw) {
     const m=JSON.parse(raw);
     if(m.params?.expression?.includes("sendReady:")) {
       mocks.sent.push(m);
       queueMicrotask(()=>{for(const fn of this.listeners.message||[])fn({data:JSON.stringify({id:m.id,result:{result:{value:{sendReady:false}}}})})});
       return;
     }
     super.send(raw);
   }
 }
 try {
  const result=await executeDeepSeekChatReview(makeOwnerWork(),{...mocks,WebSocketImpl:DisabledSocket,attemptStorePath:dir,workerId:"cst-owner-reviewer"});
  assert.equal(result.ok,false);
  assert.match(result.message,/DEEPSEEK_SEND_BUTTON_NOT_READY/);
  assert.equal(result.details.browserObservedSubmission,false);
  assert.equal(mocks.sent.some(m=>String(m.params?.expression||"").includes("search_state_changed_or_unknown")),false);
  assert.equal((await import("node:fs")).readdirSync(dir).length,0);
 } finally {rmSync(dir,{recursive:true,force:true});}
});
