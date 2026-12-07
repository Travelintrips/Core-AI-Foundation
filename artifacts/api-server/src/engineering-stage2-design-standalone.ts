/**
 * CST-DEV Issue #1947: independent isolated Stage-2 design-approval entrypoint.
 * Never imports main app/index, dispatchers, schedulers or worker entrypoints.
 * Default OFF. This file is not wired into the shared Docker CMD.
 * A deployment requires independent proxy/auth/DB/Owner acceptance.
 */

const PROJECT = "xssrfshdrtdfupgqwfdw";
const HOST = "127.0.0.1";

export function assertStage2DesignStandaloneGate(env: NodeJS.ProcessEnv = process.env): number {
  if (
    env["APP_ENV"] !== "development" ||
    env["NODE_ENV"] === "production" ||
    env["ENGINEERING_STAGE2_DESIGN_ENABLED"] !== "true" ||
    env["ENGINEERING_STAGE2_DESIGN_STANDALONE_ENABLED"] !== "true" ||
    env["ENGINEERING_STAGE2_DESIGN_PROJECT"] !== PROJECT ||
    env["ENGINEERING_STAGE2_DESIGN_BIND_HOST"] !== HOST
  ) {
    throw new Error("CST_DEV_STAGE2_DESIGN_STANDALONE_DISABLED");
  }
  const rawPort = env["ENGINEERING_STAGE2_DESIGN_STANDALONE_PORT"] ?? "";
  if (!/^[1-9][0-9]{3,4}$/.test(rawPort)) {
    throw new Error("CST_DEV_STAGE2_DESIGN_STANDALONE_PORT_INVALID");
  }
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === 3000 || port === 18947) {
    throw new Error("CST_DEV_STAGE2_DESIGN_STANDALONE_PORT_INVALID");
  }
  return port;
}

async function main(): Promise<void> {
  // Fail BEFORE loading any DB, email or session authentication modules.
  const port = assertStage2DesignStandaloneGate();
  // Verify Owner identity is pinned BEFORE the lazy import resolves any
  // database, email or main-auth dependencies. No secret is read or printed.
  if (!/^[1-9][0-9]{0,8}$/.test(process.env["ENGINEERING_STAGE2_DESIGN_INTERNAL_OWNER_ID"] ?? "")) {
    throw new Error("ENGINEERING_STAGE2_DESIGN_OWNER_ID_NOT_PINNED");
  }
  const { serveEngineeringStage2Design } =
    await import("./engineering-stage2-design-runtime.js");
  serveEngineeringStage2Design(port);
}

main().catch((error: unknown) => {
  console.error(
    "[stage2-design-standalone] Refusing startup:",
    error instanceof Error ? error.message.replace(/postgresql:\/\/[^\s]+/g, "[redacted]") : "UNKNOWN",
  );
  process.exitCode = 1;
});
