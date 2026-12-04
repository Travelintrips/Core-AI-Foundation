/**
 * Issue #1947: real Node HTTP transport, but ONLY isolated loopback QA.
 *
 * The HTTP adapter is still unmounted in the application. This file spins
 * up a temporary 127.0.0.1-only server in a Vitest test process, feeding
 * measured raw request bytes/headers to the draft HTTP adapter. Synthetic
 * signed sessions and a mock atomic store are never real Owner approvals.
 * Do not infer reverse-proxy, Supabase, DEV runtime or PROD E2E from this QA.
 */
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import { describe, expect, it } from "vitest";
import {
  createEngineeringReviewOwnerHttpAdapterDraft,
  DRAFT_HTTP_ISSUE_PATH,
  DRAFT_HTTP_CONSUME_PATH,
} from "../engineeringReviewOwnerHttpAdapterDraft.js";
import { createTrustedOwnerIntentBoundaryDraft } from "../engineeringReviewTrustedOwnerBoundaryDraft.js";
import {
  OWNER_ATOMIC_DRAFT_INTENT,
  type AtomicIssueRow,
  type AtomicConsumeRow,
} from "../engineeringReviewOwnerAtomicIntentDraft.js";

const SECRET = "issue1947-local-http-only-synthetic-session-secret-for-tests";
const ORIGIN = "https://dev.cstlogistic.co.id";
const HOST = "dev.cstlogistic.co.id";
const CSRF = "issue1947SyntheticCsrfToken32Chars";
const SOURCE_SHA = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN_SHA = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function signedCookie(payload: Record<string, unknown> = { sub: 1001 }): string {
  return jwt.sign(payload, SECRET, { algorithm: "HS256", expiresIn: "10m" });
}

interface FixtureState {
  ownerRole: string;
  recommendation: "APPROVED" | "REVISE" | "REJECTED";
  eventCount: number;
  nonce: AtomicIssueRow | null;
  sessionToken: string;
}

interface HttpReply {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}
interface Fixture {
  state: FixtureState;
  send(input?: {
    path?: string;
    method?: string;
    body?: unknown;
    token?: string | null;
    csrf?: string | null;
    origin?: string;
    host?: string;
    extraHeaders?: Record<string, string>;
    rawBody?: string;
  }): Promise<HttpReply>;
  close(): Promise<void>;
}

/** No externally routable interface, listening on 127.0.0.1 port 0 only. */
async function makeFixture(): Promise<Fixture> {
  const state: FixtureState = {
    ownerRole: "owner",
    recommendation: "APPROVED",
    eventCount: 0,
    nonce: null,
    sessionToken: signedCookie(),
  };
  const fakeStore = {
    async issueReplacingPrevious(row: AtomicIssueRow): Promise<"ISSUE_STORED"> {
      state.nonce = { ...row };
      return "ISSUE_STORED";
    },
    async consumeAndAppendIntentOnce(
      row: AtomicConsumeRow,
    ): Promise<"INTENT_CAPTURED" | "EXPIRED_OR_REPLAYED" | "BINDING_MISMATCH"> {
      const stored = state.nonce;
      if (!stored || stored.expiresAtMs <= Date.now()) return "EXPIRED_OR_REPLAYED";
      if (stored.reviewId !== row.reviewId || stored.ownerId !== row.ownerId ||
          stored.nonceSha256 !== row.nonceSha256 ||
          stored.sessionSha256 !== row.sessionSha256 ||
          stored.bindingSha256 !== row.bindingSha256) return "BINDING_MISMATCH";
      // A single-process fake atomic operation, NOT a Postgres substitute.
      state.nonce = null;
      state.eventCount += 1;
      return "INTENT_CAPTURED";
    },
  };
  const trusted = createTrustedOwnerIntentBoundaryDraft({
    reviewId: "issue1947-loopback-transport-qa",
    devProjectId: "xssrfshdrtdfupgqwfdw",
    server: {
      nodeEnv: "development",
      appEnv: "development",
      featureEnabled: "true",
      allowedOrigin: ORIGIN,
      expectedOwnerId: 1001,
      expectedSourceSha: SOURCE_SHA,
      expectedDesignSha256: DESIGN_SHA,
      protectedJobConflict: false,
    },
  }, {
    getServerSessionSecret: () => SECRET,
    loadFreshInternalUser: async () => ({
      id: 1001, role: state.ownerRole, status: "active",
      accountType: "internal", mustChangePassword: false,
    }),
    loadVerifiedTechnicalReview: async () => ({
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      recommendation: state.recommendation,
      sourceSha: SOURCE_SHA,
      designSha256: DESIGN_SHA,
      evidenceDigest: "a".repeat(64),
    }),
    verifyIndependentTechnicalReview: async () => true,
    verifySessionCsrf: async ({ sessionToken, csrfToken, origin }) =>
      sessionToken === state.sessionToken &&
      csrfToken === CSRF &&
      origin === ORIGIN,
    store: fakeStore,
  });
  const adapter = createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN, trusted);

  const server: Server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        bytes += buf.length;
        if (bytes > 2048) {
          res.writeHead(413, { "Cache-Control": "no-store", "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "LOOPBACK_FIXTURE_BODY_LIMIT", releaseDecision: "NO_GO" }));
          return;
        }
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks);
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8")) as unknown;
      } catch {
        res.writeHead(400, { "Cache-Control": "no-store", "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "LOOPBACK_FIXTURE_JSON_INVALID", releaseDecision: "NO_GO" }));
        return;
      }
      const output = await adapter.handle({
        method: req.method ?? "",
        path: req.url ?? "",
        rawHeaders: req.rawHeaders,
        rawBodyBytes: raw.length,
        body,
      });
      res.writeHead(output.statusCode, output.headers);
      res.end(JSON.stringify(output.body));
    } catch {
      if (!res.headersSent) {
        res.writeHead(503, { "Cache-Control": "no-store", "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ code: "LOOPBACK_FIXTURE_ERROR", releaseDecision: "NO_GO" }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  if (address.address !== "127.0.0.1") {
    server.close();
    throw Error("QA_LOOPBACK_BIND_REQUIRED");
  }

  async function send(opts: Parameters<Fixture["send"]>[0] = {}): Promise<HttpReply> {
    const bodyText = opts.rawBody ?? JSON.stringify(opts.body ?? {});
    const raw = Buffer.from(bodyText, "utf8");
    const headers: Record<string, string> = {
      Host: opts.host ?? HOST,
      Origin: opts.origin ?? ORIGIN,
      "Content-Type": "application/json",
      "Content-Length": String(raw.length),
      "X-CST-Owner-CSRF": opts.csrf === null ? "" : opts.csrf ?? CSRF,
      ...(opts.token === null
        ? {}
        : { Cookie: "internal_session=" + (opts.token ?? state.sessionToken) }),
      ...opts.extraHeaders,
    };
    return await new Promise<HttpReply>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: address.port,
        method: opts.method ?? "POST",
        path: opts.path ?? DRAFT_HTTP_ISSUE_PATH,
        headers,
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
          } catch (error) { reject(error); }
        });
        res.once("error", reject);
      });
      req.once("error", reject);
      req.setTimeout(3000, () => req.destroy(Error("QA_LOOPBACK_TIMEOUT")));
      req.end(raw);
    });
  }
  async function close(): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()));
  }
  return { state, send, close };
}

function assertNoApproval(r: HttpReply) {
  expect(r.body["ownerApprovalRecorded"]).toBe(false);
  expect(r.body["implementationAuthorized"]).toBe(false);
  expect(r.body["mergePermitted"]).toBe(false);
  expect(r.body["dispatchPermitted"]).toBe(false);
  expect(r.body["releaseDecision"]).toBe("NO_GO");
}

describe("Issue #1947 actual loopback HTTP transport, NO deployed route", () => {
  it("binds only to 127.0.0.1 and returns a synthetic nonce without permission", async () => {
    const f = await makeFixture();
    try {
      const r = await f.send();
      expect(r.status).toBe(202);
      expect(r.body["state"]).toBe("TEST_ONLY");
      expect(r.body["code"]).toBe("DRAFT_NONCE_ISSUED");
      expect(r.body["nonce"]).toMatch(/^[a-f0-9]{48}$/);
      expect(r.headers["cache-control"]).toBe("no-store");
      assertNoApproval(r);
    } finally { await f.close(); }
  });

  it("consumes one nonce over real HTTP exactly once, never records approval", async () => {
    const f = await makeFixture();
    try {
      const issued = await f.send();
      expect(issued.status).toBe(202);
      const body = { nonce: issued.body["nonce"], intent: OWNER_ATOMIC_DRAFT_INTENT };
      const first = await f.send({ path: DRAFT_HTTP_CONSUME_PATH, body });
      expect(first.status).toBe(202);
      expect(first.body["code"]).toBe("DRAFT_INTENT_CAPTURED");
      assertNoApproval(first);
      const replay = await f.send({ path: DRAFT_HTTP_CONSUME_PATH, body });
      expect(replay.status).toBe(403);
      assertNoApproval(replay);
      expect(f.state.eventCount).toBe(1);
    } finally { await f.close(); }
  });

  it("denies a purpose-tagged magic_login session over real HTTP", async () => {
    const f = await makeFixture();
    try {
      const token = signedCookie({ sub: 1001, purpose: "magic_login" });
      const denied = await f.send({ token });
      expect(denied.status).toBe(403);
      assertNoApproval(denied);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("denies a purpose-tagged password_reset session over real HTTP", async () => {
    const f = await makeFixture();
    try {
      const token = signedCookie({
        sub: 1001, purpose: "password_reset", passwordChangedAt: null,
      });
      const denied = await f.send({ token });
      expect(denied.status).toBe(403);
      assertNoApproval(denied);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("denies cross-site Origin and mismatched Host with a real HTTP request", async () => {
    const f = await makeFixture();
    try {
      expect((await f.send({ origin: "https://example.invalid" })).status).toBe(403);
      expect((await f.send({ host: "example.invalid" })).status).toBe(403);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("denies missing session cookie and fake Authorization machine keys", async () => {
    const f = await makeFixture();
    try {
      const noCookie = await f.send({ token: null });
      expect(noCookie.status).toBe(401);
      expect((await f.send({ extraHeaders: { Authorization: "Bearer fake-key" } })).status).toBe(400);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("denies a duplicate session cookie on the actual HTTP header", async () => {
    const f = await makeFixture();
    try {
      const token = f.state.sessionToken;
      const result = await f.send({
        extraHeaders: { Cookie: "internal_session=" + token + "; internal_session=" + token },
      });
      expect(result.status).toBe(401);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("rejects an Owner ID or technical verdict introduced in JSON body", async () => {
    const f = await makeFixture();
    try {
      expect((await f.send({ body: { ownerId: 1001 } })).status).toBe(400);
      expect((await f.send({ body: { review: { recommendation: "APPROVED" } } })).status).toBe(400);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("rejects invalid nonce intent despite having a valid synthetic Owner cookie", async () => {
    const f = await makeFixture();
    try {
      const issued = await f.send();
      expect(issued.status).toBe(202);
      const invalid = await f.send({
        path: DRAFT_HTTP_CONSUME_PATH,
        body: { nonce: issued.body["nonce"], intent: "APPROVE_PROD" },
      });
      expect(invalid.status).toBe(400);
      expect(f.state.eventCount).toBe(0);
    } finally { await f.close(); }
  });

  it("session-bound CSRF fails closed when token is wrong", async () => {
    const f = await makeFixture();
    try {
      const denied = await f.send({ csrf: "wrongCsrfTokenOfSameValidSize012" });
      expect(denied.status).toBe(403);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("demoted Owner is rejected before issuing a draft nonce", async () => {
    const f = await makeFixture();
    try {
      f.state.ownerRole = "manager";
      const result = await f.send();
      expect(result.status).toBe(403);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });

  it("technical review downgrade from APPROVED to REVISE prevents consume", async () => {
    const f = await makeFixture();
    try {
      const first = await f.send();
      expect(first.status).toBe(202);
      f.state.recommendation = "REVISE";
      const result = await f.send({
        path: DRAFT_HTTP_CONSUME_PATH,
        body: { nonce: first.body["nonce"], intent: OWNER_ATOMIC_DRAFT_INTENT },
      });
      expect(result.status).toBe(403);
      expect(f.state.eventCount).toBe(0);
      assertNoApproval(result);
    } finally { await f.close(); }
  });

  it("fails closed at the isolated raw parser for malformed or oversized JSON", async () => {
    const f = await makeFixture();
    try {
      const malformed = await f.send({ rawBody: "{bad json" });
      expect(malformed.status).toBe(400);
      const oversized = await f.send({ body: { oversized: "x".repeat(3000) } });
      expect(oversized.status).toBe(413);
      expect(f.state.nonce).toBeNull();
    } finally { await f.close(); }
  });
});
