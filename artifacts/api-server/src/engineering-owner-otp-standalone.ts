/**
 * CST-DEV Issue #1947: minimal isolated OTP HTTP entrypoint.
 * Never imports main app/index, dispatchers, schedulers or worker entrypoints.
 * Default OFF. This file is not wired into the shared Docker CMD.
 * A deployment requires independent proxy/auth/DB/Owner acceptance.
 */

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
  // Verify Owner identity is pinned BEFORE the lazy import resolves any
  // database, email or main-auth dependencies. No secret is read or printed.
  if (!/^[1-9][0-9]{0,8}$/.test(process.env["ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID"] ?? "")) {
    throw new Error("ENGINEERING_OWNER_OTP_OWNER_ID_NOT_PINNED");
  }
  const { serveEngineeringOwnerOtp } =
    await import("./engineering-owner-otp-runtime.js");
  serveEngineeringOwnerOtp(port);
}

main().catch((error: unknown) => {
  console.error(
    "[owner-otp-standalone] Refusing startup:",
    error instanceof Error ? error.message.replace(/postgresql:\/\/[^\s]+/g, "[redacted]") : "UNKNOWN",
  );
  process.exitCode = 1;
});
