import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createCanonicalPublisherHttpHandler, canonicalServerEnabled } from "./gpt02-canonical-publisher-server.mjs";

const env = { APP_ENV: "development", NODE_ENV: "development", GPT02_DEV_CANONICAL_PUBLICATION_ENABLED: "true" };
const intent = { intentId: "bb6df955-6ee3-47aa-80da-7c11258d0f85", nonce: Buffer.alloc(32, 7).toString("base64url"), digest: "a".repeat(64) };
async function invoke(handler, options = {}) {
  const req = Readable.from([Buffer.from(options.body ?? JSON.stringify(intent))]);
  Object.assign(req, { method: "POST", url: "/v1/canonical-worker-attestation", ...options,
    headers: { host: "dev.cstlogistic.co.id", authorization: "Bearer " + "x".repeat(64), "content-type": "application/json", ...options.headers } });
  const response = { headers: {}, headersSent: false, status: null, body: null,
    setHeader(k, v) { this.headers[k] = v; }, writeHead(status, headers) { this.status = status; this.headersSent = true; Object.assign(this.headers, headers); return this; },
    end(body) { this.body = JSON.parse(body); return this; } };
  await handler(req, response); return response;
}
test("separate canonical route forwards only public intent plus installed identity to fixed factory", async () => {
  let calls = 0;
  const handler = createCanonicalPublisherHttpHandler({ env, publisher: options => {
    assert.deepEqual(Object.keys(options).sort(), ["authorization", "env"]); assert.equal(options.env, env);
    return { async publish(body) { calls++; assert.deepEqual(body, intent); return { state: "CANONICAL_PUBLICATION_VERIFIED", readerE2eVerified: false }; } };
  } });
  const response = await invoke(handler); assert.equal(response.status, 201); assert.equal(calls, 1);
  assert.equal(response.headers["Cache-Control"], "no-store"); assert.equal(response.body.readerE2eVerified, false);
});
test("disabled or non-DEV runtime cannot invoke publisher or trust/credential IO", async () => {
  for (const e of [{}, { ...env, GPT02_DEV_CANONICAL_PUBLICATION_ENABLED: "false" }, { ...env, NODE_ENV: "production" }]) {
    let called = false; const handler = createCanonicalPublisherHttpHandler({ env: e, publisher: () => { called = true; } });
    assert.equal((await invoke(handler)).status, 404); assert.equal(called, false);
  }
});
test("method, path, exact DEV host, worker identity and JSON guards run before publisher", async () => {
  let called = false; const handler = createCanonicalPublisherHttpHandler({ env, publisher: () => { called = true; } });
  for (const [options, status] of [[{ method: "GET" }, 404], [{ url: "/v1/worker-attestation" }, 404],
    [{ headers: { host: "prod.cstlogistic.co.id" } }, 403], [{ headers: { authorization: undefined } }, 401],
    [{ headers: { "content-type": "text/plain" } }, 415], [{ body: "x".repeat(1025) }, 413], [{ body: "{" }, 400]]) {
    assert.equal((await invoke(handler, options)).status, status);
  }
  assert.equal(called, false);
});
test("caller-selected path, forged approval and extra evidence are rejected before factory", async () => {
  let called = false; const handler = createCanonicalPublisherHttpHandler({ env, publisher: () => { called = true; } });
  for (const bad of [{ ...intent, canonicalPath: "/tmp/proof" }, { ...intent, approved: true }, { ...intent, envelope: {} }, { ...intent, digest: "invalid" }]) {
    assert.equal((await invoke(handler, { body: JSON.stringify(bad) })).status, 400);
  }
  assert.equal(called, false);
});
test("unknown publication outcome is bounded and never retried", async () => {
  let calls = 0;
  const handler = createCanonicalPublisherHttpHandler({ env, publisher: () => ({ async publish() { calls++; throw new Error("TOKEN_PRIVATE_ERROR"); } }) });
  const response = await invoke(handler);
  assert.equal(response.status, 503); assert.deepEqual(response.body, { error: "CANONICAL_PUBLICATION_UNCONFIRMED" }); assert.equal(calls, 1);
});
test("TLS startup requires explicit container gate and fixed credential mount", () => {
  assert.equal(canonicalServerEnabled(env), false);
  assert.equal(canonicalServerEnabled({ ...env, GPT02_CANONICAL_PUBLISHER_CONTAINER_MODE: "true", CREDENTIALS_DIRECTORY: "/tmp/cert" }), false);
  assert.equal(canonicalServerEnabled({ ...env, GPT02_CANONICAL_PUBLISHER_CONTAINER_MODE: "true", CREDENTIALS_DIRECTORY: "/run/canonical-publisher-tls" }), true);
});
