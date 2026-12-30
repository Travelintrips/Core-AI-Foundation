import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDeepSeekChatReview, isDeepSeekUserTurnRole } from "./deepseek-chat-review.mjs";

const taskId = "66666666-6666-4666-8666-666666666666";
const reply = "decision=REVISE finding=UNCONDITIONAL_ALLOW. The function permits deletion by every caller; require authenticated owner authorization and deny by default.";

function makeWork(browserProfile = "deepseek-dev") {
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
      browserProfile,
      noTools: true,
      noApi: true,
      taskId,
    },
  };
}

function makeCdpMocks(pageUrl = "https://chat.deepseek.com/a/chat/mock-conversation", cdpOrigin = "http://127.0.0.1:18805") {
  const sent = [];
  const requestedUrls = [];
  let answerPolls = 0;
  const target = {
    type: "page",
    url: pageUrl,
    webSocketDebuggerUrl: cdpOrigin.replace("http", "ws") + "/devtools/page/mock",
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
      if (expr.includes("document.title") && expr.includes("composer:")) {
        value = JSON.stringify({ url: target.url, title: "DeepSeek", composer: true });
      } else if (expr.includes("search_state_changed_or_unknown")) {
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
        answerPolls++;
        value = JSON.stringify({
          bodyHasMarker: true,
          userHasMarker: true,
          replyBoundToMarkedTurn: true,
          composerLength: 0,
          answer: reply,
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
    if (String(url).endsWith("/json/list")) return { ok: true, json: async () => [] };
    if (String(url).includes("/json/new?")) return { ok: true, json: async () => target };
    throw new Error("unexpected mock fetch route");
  };
  return { sent, requestedUrls, fetchImpl, WebSocketImpl: MockWebSocket, get answerPolls() { return answerPolls; } };
}

test("full DeepSeek browser adapter completes isolated CDP send, stable reply, and receipt evidence", async () => {
  const mocks = makeCdpMocks();
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-attempt-pass-"));
  const result = await executeDeepSeekChatReview(makeWork(), { ...mocks, attemptStorePath });
  assert.equal(result.ok, true, result.message);
  const attemptFiles = (await import("node:fs")).readdirSync(attemptStorePath);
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
});

test("VPS profile uses the fixed private loopback endpoint and retains DELL worker identity", async () => {
  const mocks = makeCdpMocks("https://chat.deepseek.com/a/chat/vps-mock-conversation", "http://127.0.0.1:18806");
  const attemptStorePath = mkdtempSync(join(tmpdir(), "deepseek-vps-attempt-"));
  const result = await executeDeepSeekChatReview(makeWork("deepseek-vps-dev"), { ...mocks, attemptStorePath });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.workerId, "openclaw-pc-worker-dev");
  assert.equal(result.details.browserProfile, "deepseek-vps-dev");
  assert.ok(mocks.requestedUrls.every(url => url.startsWith("http://127.0.0.1:18806/")));
  assert.equal(result.details.apiUsed, false);
  rmSync(attemptStorePath, { recursive: true, force: true });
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
  assert.match(result.message, /DEEPSEEK_BROWSER_LOGIN_REQUIRED/);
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
