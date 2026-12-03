import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { pathToFileURL } from "node:url";
import { canonicalPublicationTrust, createCanonicalWorkerPublisher } from "./gpt02-canonical-worker-publisher.mjs";

/** Separate canonical boundary. The pilot service and its mounts are unchanged.
 * Only public intent identifiers enter the body; worker identity stays in the
 * existing Authorization channel and is checked by the fixed DEV API. */
export function createCanonicalPublisherHttpHandler({ env = process.env,
  publisher = createCanonicalWorkerPublisher } = {}) {
  let tail = Promise.resolve(), queued = 0;
  const serialize = task => {
    if (queued >= 4) throw new Error("CANONICAL_BUSY");
    queued++; const result = tail.then(task, task); tail = result.catch(() => {});
    return result.finally(() => { queued--; });
  };
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    try {
      if (env.APP_ENV !== "development" || env.NODE_ENV !== "development" || env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED !== "true") {
        return send(404, { error: "CANONICAL_PUBLICATION_DISABLED" });
      }
      if (req.method !== "POST" || req.url !== "/v1/canonical-worker-attestation") return send(404, { error: "NOT_FOUND" });
      if (req.headers.host !== "dev.cstlogistic.co.id") return send(403, { error: "CANONICAL_DEV_HOST_REQUIRED" });
      if (typeof req.headers.authorization !== "string" || !/^Bearer [A-Za-z0-9_-]{43,256}$/.test(req.headers.authorization)) {
        return send(401, { error: "CANONICAL_WORKER_IDENTITY_REQUIRED" });
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return send(415, { error: "CANONICAL_JSON_REQUIRED" });
      const chunks = []; let length = 0;
      for await (const chunk of req) { length += chunk.length; if (length > 1024) return send(413, { error: "CANONICAL_BODY_TOO_LARGE" }); chunks.push(chunk); }
      let input;
      try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { return send(400, { error: "CANONICAL_REQUEST_INVALID" }); }
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 3 ||
          Object.keys(input).some(k => !["intentId", "nonce", "digest"].includes(k)) ||
          typeof input.intentId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.intentId) ||
          typeof input.nonce !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(input.nonce) ||
          typeof input.digest !== "string" || !/^[a-f0-9]{64}$/.test(input.digest)) return send(400, { error: "CANONICAL_REQUEST_INVALID" });
      const result = await serialize(() => publisher({ env, authorization: req.headers.authorization }).publish(input));
      return send(201, result);
    } catch {
      // Never reflect arbitrary exceptions or Authorization/SQL/TLS data.
      if (!res.headersSent) return send(503, { error: "CANONICAL_PUBLICATION_UNCONFIRMED" });
    }
  };
}

export function canonicalServerEnabled(env) {
  return env.APP_ENV === "development" && env.NODE_ENV === "development" &&
    env.GPT02_DEV_CANONICAL_PUBLICATION_ENABLED === "true" && env.GPT02_CANONICAL_PUBLISHER_CONTAINER_MODE === "true" &&
    env.CREDENTIALS_DIRECTORY === "/run/canonical-publisher-tls";
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!canonicalServerEnabled(process.env) || process.getuid?.() !== 0 || process.getgid?.() !== 0) process.exit(78);
  try {
    canonicalPublicationTrust(process.env);
    const tls = { key: readFileSync("/run/canonical-publisher-tls/server-key.pem"), cert: readFileSync("/run/canonical-publisher-tls/server-cert.pem") };
    const certificate = new X509Certificate(tls.cert), host = "dev.cstlogistic.co.id";
    if (certificate.subjectAltName !== "DNS:" + host || certificate.checkHost(host) !== host ||
        Date.now() < Date.parse(certificate.validFrom) || Date.now() >= Date.parse(certificate.validTo)) throw new Error();
    const server = createServer({ ...tls, minVersion: "TLSv1.2" }, createCanonicalPublisherHttpHandler());
    server.maxConnections = 8; server.headersTimeout = 10000; server.requestTimeout = 15000; server.keepAliveTimeout = 2000;
    server.listen(18893, "0.0.0.0", () => process.stdout.write("GPT02_CANONICAL_PUBLISHER_LISTENING_TLS\n"));
  } catch { process.stdout.write("GPT02_CANONICAL_PUBLISHER_START_DENIED\n"); process.exit(78); }
}
