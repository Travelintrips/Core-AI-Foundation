import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";
import { readFileSync } from "node:fs";
const auth = vi.hoisted(() => ({ ownerCalls: 0, workerCalls: 0, roleCalls: 0, passwordCalls: 0,
  ownerAllowed: true, workerAllowed: true, ownerId: 7, workerName: "openclaw-vps-dev-consumer",
  binding: "b".repeat(64), credentialId: "11111111-1111-4111-8111-111111111111", fail: false }));
vi.mock("../../middleware/internalAuth.js", () => ({
  requireAuth: async (req: Request, res: Response, next: NextFunction) => {
    auth.ownerCalls++;
    if (auth.fail) throw new Error("synthetic secret dependency details");
    if (!auth.ownerAllowed) { res.status(401).json({ error: "fixture unauthorized" }); return; }
    req.internalUser = { id: auth.ownerId } as NonNullable<Request["internalUser"]>; next();
  },
  requireInternalRole: (role: string) => (_req: Request, res: Response, next: NextFunction) => {
    auth.roleCalls++;
    if (role !== "owner") { res.status(403).end(); return; } next();
  },
  requirePasswordChanged: (_req: Request, _res: Response, next: NextFunction) => { auth.passwordCalls++; next(); },
}));
vi.mock("../../middleware/agentServiceAuth.js", () => ({
  requireAgentServiceScope: (scope: string, binding: unknown) => (_req: Request, res: Response, next: NextFunction) => {
    auth.workerCalls++;
    if (!auth.workerAllowed || scope !== "agent:presence" || typeof binding !== "function") { res.status(401).end(); return; }
    res.locals.aiAgentService = { id: auth.credentialId, name: auth.workerName, credentialBinding: auth.binding };
    next();
  },
}));
vi.mock("../../services/internalAuthService.js", () => ({ SESSION_COOKIE_NAME: "synthetic_owner_session" }));
vi.mock("../../services/gpt02CanonicalPublicationRuntime.js", () => ({ createDefaultGpt02CanonicalPublicationService: vi.fn() }));
import { createGpt02CanonicalPublicationRouter } from "../gpt02-canonical-publication.js";
import { Gpt02CanonicalPublicationError, GPT02_CANONICAL_ACTION,
  type Gpt02CanonicalPublicationService } from "../../services/gpt02CanonicalPublicationService.js";

const id = "11111111-1111-4111-8111-111111111111", intentId = "22222222-2222-4222-8222-222222222222";
const claimId = "33333333-3333-4333-8333-333333333333", digest = "a".repeat(64), nonce = Buffer.alloc(32, 7).toString("base64url");
const ownerPath = "/api/ai/agent-runtime/credentials/" + id + "/canonical-publication";
const workerPath = "/api/gpt02-reader-custody/canonical-publication";
const flags = { readerE2eVerified: false, signingPermitted: false, dispatchPermitted: false };
function appFixture() {
  const service = {
    verifyRuntimeIsolation: vi.fn(),
    pending: vi.fn(async (): Promise<{ intentId: string; nonce: string; digest: string } | null> => null),
    ready: vi.fn(async () => ({ state: "READY", nonce, digest, ackVerifiedAt: 1, expiresAt: 60_000, ...flags })),
    authorize: vi.fn(async () => ({ state: "AUTHORIZED", intentId, expiresAt: 60_000, ...flags })),
    claim: vi.fn(async () => ({ state: "CLAIMED", intentId, claimId, ...flags })),
    checkClaim: vi.fn(async () => ({ state: "CLAIMED", intentId, claimId, ...flags })),
    readback: vi.fn(async () => ({ state: "CANONICAL_READBACK_VERIFIED", intentId, claimId, verifiedAt: 2, ...flags })),
    verifiedSource: vi.fn(async () => ({ state: "CANONICAL_VERIFIED_SOURCE_READBACK", intent: {
      id: intentId, claim_id: claimId, state: "VERIFIED", digest }, ...flags })),
  };
  const app = express();
  app.use(express.json()); app.use(cookieParser());
  app.use("/api", createGpt02CanonicalPublicationRouter(service as unknown as Gpt02CanonicalPublicationService));
  app.use((_req, res) => res.status(418).json({ error: "ordinary-route-guard" }));
  return { service, app };
}
function session(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return "synthetic_owner_session=" + jwt.sign({ sub: 7, iat: now, exp: now + 60, ...extra }, "isolated-test-key");
}
function ownerReq(app: express.Express, suffix = "/intent") {
  return request(app).post(ownerPath + suffix).set("Host", "dev.cstlogistic.co.id")
    .set("Origin", "https://dev.cstlogistic.co.id").set("Cookie", session());
}
const intentBody = { expectedCredentialBinding: "b".repeat(64), nonce, digest, action: GPT02_CANONICAL_ACTION };
beforeEach(() => {
  Object.assign(auth, { ownerCalls: 0, workerCalls: 0, roleCalls: 0, passwordCalls: 0,
    ownerAllowed: true, workerAllowed: true, ownerId: 7, workerName: "openclaw-vps-dev-consumer",
    binding: "b".repeat(64), credentialId: id, fail: false });
});
describe("canonical publication routes preserve existing authentication", () => {
  it("captures Owner identity from the authenticated session and no caller identity", async () => {
    const h = appFixture(), response = await ownerReq(h.app).send(intentBody);
    expect(response.status).toBe(201); expect(response.body).toEqual({ state: "AUTHORIZED", intentId, expiresAt: 60_000, ...flags });
    expect(h.service.authorize).toHaveBeenCalledExactlyOnceWith({ ...intentBody, credentialId: id, ownerId: 7 });
    expect(auth.ownerCalls).toBe(1); expect(auth.roleCalls).toBe(1); expect(auth.passwordCalls).toBe(1);
    expect(response.headers["cache-control"]).toBe("no-store");
  });
  it("readiness GET is separate, read-only, and tied to exact credential binding", async () => {
    const h = appFixture();
    const response = await request(h.app).get(ownerPath + "/ready").query({ expectedCredentialBinding: auth.binding })
      .set("Host", "dev.cstlogistic.co.id").set("Cookie", session());
    expect(response.status).toBe(200); expect(response.body).toEqual({ state: "READY", nonce, digest, ackVerifiedAt: 1, expiresAt: 60_000, ...flags });
    expect(h.service.ready).toHaveBeenCalledExactlyOnceWith({ ownerId: 7, credentialId: id, expectedCredentialBinding: auth.binding });
    expect(h.service.authorize).not.toHaveBeenCalled();
  });
  it("rejects password-reset or magic-login tokens before the actual session middleware", async () => {
    const h = appFixture();
    for (const extra of [{ purpose: "password_reset" }, { type: "magic_login" }]) {
      const response = await ownerReq(h.app).set("Cookie", session(extra)).send(intentBody);
      expect(response.status).toBe(401); expect(response.body.error).toBe("CANONICAL_OWNER_SESSION_REQUIRED");
    }
    expect(auth.ownerCalls).toBe(0); expect(h.service.authorize).not.toHaveBeenCalled();
  });
  it("requires real session authentication after the purpose rejection filter", async () => {
    const h = appFixture(); auth.ownerAllowed = false;
    expect((await ownerReq(h.app).send(intentBody)).status).toBe(401);
    expect(auth.ownerCalls).toBe(1); expect(h.service.authorize).not.toHaveBeenCalled();
    expect((await ownerReq(h.app).set("Cookie", "").send(intentBody)).status).toBe(401);
  });
  it("rejects cross-origin/forged Host and JSON-less intent before auth", async () => {
    const h = appFixture();
    expect((await ownerReq(h.app).set("Origin", "https://example.invalid").send(intentBody)).status).toBe(403);
    expect((await ownerReq(h.app).set("Host", "prod.cstlogistic.co.id").send(intentBody)).status).toBe(403);
    expect((await ownerReq(h.app).type("text/plain").send("{}")).status).toBe(415);
    expect(auth.ownerCalls).toBe(0);
  });
  it.each(["ownerId", "approved", "ackVerifiedAt", "envelope", "canonicalPath", "signingPermitted"])("rejects caller-supplied %s", async field => {
    const h = appFixture();
    const response = await ownerReq(h.app).send({ ...intentBody, [field]: true });
    expect(response.status).toBe(400); expect(h.service.authorize).not.toHaveBeenCalled();
  });
  it("strictly rejects wrong action, query extras, and malformed IDs", async () => {
    const h = appFixture();
    expect((await ownerReq(h.app).send({ ...intentBody, action: "RELOCK" })).status).toBe(400);
    expect((await ownerReq(h.app, "/intent?approved=true").send(intentBody)).status).toBe(400);
    expect((await request(h.app).post(ownerPath.replace(id, "invalid") + "/intent")
      .set("Host", "dev.cstlogistic.co.id").set("Origin", "https://dev.cstlogistic.co.id").set("Cookie", session()).send(intentBody)).status).toBe(400);
    expect(h.service.authorize).not.toHaveBeenCalled();
  });
  it("claims with only middleware-derived installed worker identity", async () => {
    const h = appFixture();
    const response = await request(h.app).post(workerPath + "/claim").set("Host", "dev.cstlogistic.co.id").send({ intentId, nonce, digest });
    expect(response.status).toBe(200); expect(auth.workerCalls).toBe(1);
    expect(h.service.claim).toHaveBeenCalledExactlyOnceWith({ credentialId: id, credentialBinding: auth.binding }, { intentId, nonce, digest });
    expect(auth.ownerCalls).toBe(0);
    const denied = await request(h.app).post(workerPath + "/claim").set("Host", "dev.cstlogistic.co.id")
      .send({ intentId, nonce, digest, credentialId: id });
    expect(denied.status).toBe(400); expect(h.service.claim).toHaveBeenCalledTimes(1);
  });
  it("rejects worker names/scopes/auth before consuming anything", async () => {
    const h = appFixture(); auth.workerAllowed = false;
    expect((await request(h.app).post(workerPath + "/claim").set("Host", "dev.cstlogistic.co.id").send({ intentId, nonce, digest })).status).toBe(401);
    auth.workerAllowed = true; auth.workerName = "other-consumer";
    expect((await request(h.app).post(workerPath + "/claim").set("Host", "dev.cstlogistic.co.id").send({ intentId, nonce, digest })).status).toBe(409);
    expect(h.service.claim).not.toHaveBeenCalled();
  });
  it("verify-claim GET and readback POST use exact claim identity and disallow publisher flags", async () => {
    const h = appFixture();
    expect((await request(h.app).get(workerPath + "/claims/" + intentId + "/" + claimId).set("Host", "dev.cstlogistic.co.id")).status).toBe(200);
    expect(h.service.checkClaim).toHaveBeenCalledExactlyOnceWith({ credentialId: id, credentialBinding: auth.binding }, { intentId, claimId });
    const post = () => request(h.app).post(workerPath + "/readback").set("Host", "dev.cstlogistic.co.id");
    expect((await post().send({ intentId, claimId, canonicalPublished: true })).status).toBe(400);
    expect((await post().send({ intentId, claimId })).body).toEqual({ state: "CANONICAL_READBACK_VERIFIED", intentId, claimId, verifiedAt: 2, ...flags });
  });
  it("verified-source GET requires the installed worker identity, has no caller-supplied authority, and never dispatches", async () => {
    const h = appFixture(), url = workerPath + "/verified-source/" + intentId + "/" + claimId;
    const get = () => request(h.app).get(url).set("Host", "dev.cstlogistic.co.id");
    const allowed = await get();
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ state: "CANONICAL_VERIFIED_SOURCE_READBACK",
      intent: { id: intentId, claim_id: claimId, state: "VERIFIED", digest }, ...flags });
    expect(allowed.headers["cache-control"]).toBe("no-store");
    expect(h.service.verifiedSource).toHaveBeenCalledExactlyOnceWith(
      { credentialId: id, credentialBinding: auth.binding }, { intentId, claimId });
    expect(h.service.authorize).not.toHaveBeenCalled();
    expect(h.service.claim).not.toHaveBeenCalled();
    expect(h.service.readback).not.toHaveBeenCalled();
    expect((await get().query({ ownerId: 7 })).status).toBe(400);
    expect((await request(h.app).get(workerPath + "/verified-source/invalid/" + claimId)
      .set("Host", "dev.cstlogistic.co.id")).status).toBe(400);
    auth.workerAllowed = false;
    expect((await get()).status).toBe(401);
    auth.workerAllowed = true;
    auth.workerName = "not-the-installed-consumer";
    expect((await get()).status).toBe(409);
    expect(h.service.verifiedSource).toHaveBeenCalledTimes(1);
  });
  it("disabled/runtime failures stop before auth and return bounded errors", async () => {
    const h = appFixture();
    h.service.verifyRuntimeIsolation.mockImplementation(() => { throw new Gpt02CanonicalPublicationError("CANONICAL_PUBLICATION_DISABLED"); });
    expect((await ownerReq(h.app).send(intentBody)).status).toBe(404);
    expect(auth.ownerCalls).toBe(0); expect(auth.workerCalls).toBe(0);
    h.service.verifyRuntimeIsolation.mockImplementation(() => undefined); auth.fail = true;
    const response = await ownerReq(h.app).send(intentBody);
    expect(response.status).toBe(503); expect(response.body).toEqual({ error: "CANONICAL_PUBLICATION_UNAVAILABLE" });
  });
  it("has no catch-all auth bypass and mounts ahead of optional DB session hydration", async () => {
    const h = appFixture();
    expect((await request(h.app).get("/api/unrelated")).status).toBe(418);
    const source = readFileSync(new URL("../../app.ts", import.meta.url), "utf8");
    expect(source.indexOf('app.use("/api", createGpt02CanonicalPublicationRouter())')).toBeLessThan(source.indexOf('app.use("/api", optionalSessionAuth)'));
    expect(source).toContain('process.env.NODE_ENV === "development" && process.env.APP_ENV === "development"');
  });
});


describe("installed worker canonical pending route", () => {
  it("returns only three public fields with no-store JSON and never claims", async () => {
    const h = appFixture(); h.service.pending.mockResolvedValue({ intentId, nonce, digest });
    const response = await request(h.app).get(workerPath + "/pending").set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(200); expect(response.body).toEqual({ intentId, nonce, digest });
    expect(response.headers["content-type"]).toMatch(/^application\/json/);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(h.service.pending).toHaveBeenCalledExactlyOnceWith({ credentialId: id, credentialBinding: auth.binding });
    expect(h.service.claim).not.toHaveBeenCalled(); expect(h.service.authorize).not.toHaveBeenCalled();
    expect(auth.workerCalls).toBe(1); expect(auth.ownerCalls).toBe(0);
  });
  it("returns empty 204 for no authorized current intent", async () => {
    const h = appFixture();
    const response = await request(h.app).get(workerPath + "/pending").set("Host", "dev.cstlogistic.co.id");
    expect(response.status).toBe(204); expect(response.text).toBe("");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(h.service.claim).not.toHaveBeenCalled();
  });
  it("rejects caller scope/identity/query/body and requires installed worker auth", async () => {
    const h = appFixture();
    const get = () => request(h.app).get(workerPath + "/pending").set("Host", "dev.cstlogistic.co.id");
    expect((await get().query({ credentialId: id })).status).toBe(400);
    expect((await get().send({})).status).toBe(400);
    expect(h.service.pending).not.toHaveBeenCalled();
    auth.workerAllowed = false; expect((await get()).status).toBe(401);
    expect(h.service.pending).not.toHaveBeenCalled();
  });
  it("bounds ambiguity/stale failures and checks disabled gate before auth", async () => {
    const h = appFixture();
    const get = () => request(h.app).get(workerPath + "/pending").set("Host", "dev.cstlogistic.co.id");
    for (const code of ["CANONICAL_INTENT_AMBIGUOUS", "CANONICAL_ACK_NOT_READY"] as const) {
      h.service.pending.mockRejectedValue(new Gpt02CanonicalPublicationError(code));
      const response = await get(); expect(response.status).toBe(409); expect(response.body).toEqual({ error: code });
    }
    h.service.pending.mockRejectedValue(new Error("synthetic private Owner/audit/proof data"));
    expect((await get()).body).toEqual({ error: "CANONICAL_PUBLICATION_UNAVAILABLE" });
    h.service.verifyRuntimeIsolation.mockImplementation(() => { throw new Gpt02CanonicalPublicationError("CANONICAL_PUBLICATION_DISABLED"); });
    const before = auth.workerCalls; expect((await get()).status).toBe(404); expect(auth.workerCalls).toBe(before);
  });
});
