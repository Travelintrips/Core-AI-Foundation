/**
 * CST-DEV Issue #1947: minimal isolated OTP HTTP entrypoint.
 * Never imports main app/index, dispatchers, schedulers or worker entrypoints.
 * Default OFF. This file is not wired into the shared Docker CMD.
 * A deployment requires independent proxy/auth/DB/Owner acceptance.
 */
import express from "express";
import cookieParser from "cookie-parser";

const PROJECT = "xssrfshdrtdfupgqwfdw";
const HOST = "127.0.0.1";

export function assertOwnerOtpStandaloneGate(env: NodeJS.ProcessEnv = process.env): number {
  if (
    env["APP_ENV"] !== "development" ||
    env["NODE_ENV"] === "production" ||
    env["ENGINEERING_OWNER_OTP_ENABLED"] !== "true" ||
    env["ENGINEERING_OWNER_OTP_STANDALONE_ENABLED"] !== "true" ||
    env["ENGINEERING_OWNER_OTP_PROJECT"] !== PROJECT ||
    env["ENGINEERING_OWNER_OTP_BIND_HOST"] !== HOST
  ) {
    throw new Error("CST_DEV_OWNER_OTP_STANDALONE_DISABLED");
  }
  const rawPort = env["ENGINEERING_OWNER_OTP_STANDALONE_PORT"] ?? "";
  if (!/^[1-9][0-9]{3,4}$/.test(rawPort)) {
    throw new Error("CST_DEV_OWNER_OTP_STANDALONE_PORT_INVALID");
  }
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === 3000) {
    throw new Error("CST_DEV_OWNER_OTP_STANDALONE_PORT_INVALID");
  }
  return port;
}

async function main(): Promise<void> {
  // Fail BEFORE loading any DB, email or session authentication modules.
  const port = assertOwnerOtpStandaloneGate();
  const { createEngineeringOwnerOtpRouter } =
    await import("./routes/engineering-owner-otp.js");
  // The route itself fail-closes if the restricted TLS DSN, pinned Owner
  // identity, source, reviewer evidence and server-only pepper are missing.
  const router = createEngineeringOwnerOtpRouter();
  const app = express();
  app.disable("x-powered-by");
  // Forwarded HTTPS is trusted only from the local reverse proxy.
  app.set("trust proxy", "loopback");
  app.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  app.use(express.json({ limit: "8kb", strict: true }));
  app.use(cookieParser());
  app.get("/_healthz", (_req, res) => {
    res.status(200).json({ ready: true, scope: "CST_DEV_OWNER_OTP_STANDALONE" });
  });
  app.use("/api/engineering-owner-review", router);
  app.use((_req, res) => {
    res.status(404).json({ error: "NOT_FOUND" });
  });
  const server = app.listen(port, HOST);
  server.on("error", (error) => {
    console.error("[owner-otp-standalone] Listen failed:", error instanceof Error ? error.name : "unknown");
    process.exitCode = 1;
  });
}

main().catch((error: unknown) => {
  console.error(
    "[owner-otp-standalone] Refusing startup:",
    error instanceof Error ? error.message.replace(/postgresql:\/\/[^\s]+/g, "[redacted]") : "UNKNOWN",
  );
  process.exitCode = 1;
});
