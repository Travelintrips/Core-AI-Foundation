import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

// Local source-handler fixture: no server, real DB, credential, network or job.
// Inject only boundary dependencies. The registry and the two route handlers
// below are the actual source, not separately implemented policy replicas.
const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const routeSource = read("artifacts/api-server/src/routes/agent-runtime.ts");
const registrySource = read("artifacts/api-server/src/services/externalAgentRegistryService.ts");
const failoverSource = read("artifacts/api-server/src/services/openClawFailoverSelectionService.ts");
const PCHP = "openclaw-pchp-dev";
const OTHER = "openclaw-pc-worker-dev";
const strip = (src) => stripTypeScriptTypes(src, { mode: "transform" });
const moduleBody = (src) => src.replace(/^\uFEFF/, "").replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const failover = new Function(strip(moduleBody(failoverSource)) +
  "\nreturn { OPENCLAW_PC_CLIENT_IDS, selectOpenClawExecutor };")();

function handler(path) {
  const start = routeSource.indexOf('router.post(\n  "' + path + '",');
  assert.notEqual(start, -1, path);
  const end = routeSource.indexOf("\n);", start);
  assert.notEqual(end, -1);
  return routeSource.slice(start, end + 3);
}

function fixture({ env = "development", worker = "true", dispatcher = "true" } = {}) {
  const rows = new Map();
  const writes = [];
  const claims = [];
  const routes = new Map();
  const db = { select: () => ({ from: () => ({
    where: (clientId) => ({ limit: async () => rows.has(clientId) ? [rows.get(clientId)] : [] }),
  }) }) };
  const lease = async (input) => {
    writes.push(input);
    const row = { clientId: input.clientId, source: input.source, metadataJson: input.metadata,
      leaseExpiresAt: new Date(Date.now() + input.leaseSeconds * 1000), lastSeenAt: new Date() };
    rows.set(input.clientId, row);
    return row;
  };
  const registry = new Function("eq", "aiCodingBridgePresenceTable", "db", "ensureCodingControlBridgeTables",
    "renewCodingBridgePresence", strip(moduleBody(registrySource)) +
    "\nreturn { heartbeatExternalAgent, getExternalAgentRegistrySnapshot, getExternalAgentRule, ExternalAgentRegistryError };")(
      (_field, id) => id, { clientId: "clientId" }, db, async () => {}, lease);
  // The route schema and actual middleware are unchanged; valid fixture bodies
  // and a synthetic authenticated caller, not a real bearer token, are injected.
  const schema = { safeParse: (data) => ({ success: true, data }) };
  const router = { post: (path, scope, fn) => routes.set(path, { scope, fn }) };
  const scope = (name) => name;
  const claim = async (data) => { claims.push(data); return { id: "synthetic-job" }; };
  const processFixture = { env: { APP_ENV: env, AI_DEV_SAFE_WORKERS_ENABLED: worker, AI_DISPATCHER_ENABLED: dispatcher } };
  new Function("router", "requireAgentServiceScope", "ExternalAgentHeartbeatRequest", "ExternalAgentWorkClaimRequest",
    "heartbeatExternalAgent", "ExternalAgentRegistryError", "getExternalAgentRule",
    "getExternalAgentRegistrySnapshot", "OPENCLAW_PC_CLIENT_IDS", "claimCodingBridgeCommand", "process",
    strip(handler("/ai/agent-runtime/presence/:clientId/heartbeat") + "\n" + handler("/ai/agent-runtime/work/claim")))(
      router, scope, schema, schema, registry.heartbeatExternalAgent, registry.ExternalAgentRegistryError,
      registry.getExternalAgentRule, registry.getExternalAgentRegistrySnapshot, failover.OPENCLAW_PC_CLIENT_IDS, claim, processFixture);
  const presence = "/ai/agent-runtime/presence/:clientId/heartbeat";
  const work = "/ai/agent-runtime/work/claim";
  assert.equal(routes.get(presence).scope, "agent:presence");
  assert.equal(routes.get(work).scope, "agent:work");
  const diagnostic = { name: PCHP, scopes: ["agent:presence"] };
  const workCaller = { name: PCHP, scopes: ["agent:work"] };
  async function request(path, caller, body, clientId = PCHP) {
    const { scope: required, fn } = routes.get(path);
    const response = { code: 200, body: null };
    // Scope-bound synthetic middleware result; does not verify live authentication.
    if (!caller) return { code: 401 };
    if (!caller.scopes.includes(required)) return { code: 403 };
    const res = {
      locals: { aiAgentService: caller },
      status(code) { response.code = code; return this; },
      json(body) { response.body = body; return this; },
      end() { return this; },
    };
    await fn({ body, params: { clientId } }, res);
    return response;
  }
  return {
    rows, writes, claims, registry, diagnostic, workCaller,
    heartbeat: (body = { health: "degraded" }, caller = diagnostic, clientId = PCHP) =>
      request(presence, caller, body, clientId),
    claim: (caller = workCaller, clientId = PCHP) => request(work, caller, { clientId }),
  };
}

test("PCHP presence-only heartbeat uses existing registry, remains ineligible and cannot claim", async () => {
  const f = fixture();
  const ack = await f.heartbeat();
  assert.equal(ack.code, 200);
  assert.equal(ack.body.eligible, false);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].metadata.reportedHealth, "degraded");
  const rows = await f.registry.getExternalAgentRegistrySnapshot();
  const pchp = rows.find(row => row.clientId === PCHP);
  assert.equal(pchp.presenceState, "ACTIVE");
  assert.equal(pchp.eligible, false);
  assert.equal(failover.selectOpenClawExecutor(rows), null);
  assert.equal((await f.claim(f.diagnostic)).code, 403);
  assert.equal((await f.claim()).code, 204);
  assert.equal(f.claims.length, 0);
});

test("healthy heartbeat cannot be asserted by PCHP presence-only identity", async () => {
  const f = fixture();
  assert.equal((await f.heartbeat({ health: "healthy" })).code, 403);
  assert.equal((await f.heartbeat({ health: "degraded" }, { name: PCHP, scopes: ["agent:presence", "agent:presence"] })).code, 403);
  assert.equal(f.writes.length, 0);
});

test("PCHP presence-only identity is bound to its own client; another identity cannot report for PCHP", async () => {
  const f = fixture();
  assert.equal((await f.heartbeat({ health: "degraded" }, f.diagnostic, OTHER)).code, 403);
  assert.equal((await f.heartbeat({ health: "degraded" }, { name: OTHER, scopes: ["agent:presence"] })).code, 403);
  assert.equal(f.writes.length, 0);
});

test("PCHP presence-only diagnostic denied outside DEV or without required scope", async () => {
  for (const env of ["production", "", "test"]) {
    const f = fixture({ env });
    assert.equal((await f.heartbeat()).code, 403);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  assert.equal((await f.heartbeat({ health: "degraded" }, null)).code, 401);
  assert.equal((await f.heartbeat({ health: "degraded" }, f.workCaller)).code, 403);
  assert.equal(f.writes.length, 0);
});

test("DEV dispatcher and worker HOLD still deny claim even with healthy fixture", async () => {
  for (const flags of [{ worker: "false" }, { dispatcher: "false" }]) {
    const f = fixture(flags);
    await f.registry.heartbeatExternalAgent({ clientId: PCHP, health: "healthy" });
    assert.equal((await f.claim()).code, 204);
    assert.equal(f.claims.length, 0);
  }
});

test("PCHP missing and expired presence never reach claim", async () => {
  const f = fixture();
  assert.equal((await f.claim()).code, 204);
  await f.registry.heartbeatExternalAgent({ clientId: PCHP, health: "healthy" });
  f.rows.get(PCHP).leaseExpiresAt = new Date(0);
  assert.equal((await f.claim()).code, 204);
  assert.equal(f.claims.length, 0);
});

test("existing elected PC claim remains eligible only when healthy; PCHP not added to failover list", async () => {
  const f = fixture();
  assert.equal(failover.OPENCLAW_PC_CLIENT_IDS.includes(PCHP), false);
  assert.equal((await f.claim(f.workCaller, OTHER)).code, 204);
  await f.registry.heartbeatExternalAgent({ clientId: OTHER, health: "healthy" });
  assert.equal((await f.claim(f.workCaller, OTHER)).code, 200);
  assert.equal(f.claims.length, 1);
});
