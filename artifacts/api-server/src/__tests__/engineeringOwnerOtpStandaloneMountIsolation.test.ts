import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const src = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(src, path), "utf8");

describe("PR2055 Owner OTP remains isolated and default-off", () => {
  it("never imports or mounts Owner OTP in the shared application", () => {
    const app = read("app.ts");
    const routes = read("routes/index.ts");
    expect(app).not.toMatch(/engineering-owner-otp|engineeringOwnerOtp/i);
    expect(routes).not.toMatch(/engineering-owner-otp|engineeringOwnerOtp/i);
  });

  it("preserves strict standalone-only bootstrap gates", () => {
    const standalone = read("engineering-owner-otp-standalone.ts");
    expect(standalone).toContain('env["APP_ENV"] !== "development"');
    expect(standalone).toContain('env["NODE_ENV"] === "production"');
    expect(standalone).toContain('env["ENGINEERING_OWNER_OTP_ENABLED"] !== "true"');
    expect(standalone).toContain('env["ENGINEERING_OWNER_OTP_STANDALONE_ENABLED"] !== "true"');
    expect(standalone).toContain('env["ENGINEERING_OWNER_OTP_BIND_HOST"] !== HOST');
    expect(standalone).toContain('const HOST = "127.0.0.1"');
    expect(standalone).toContain('throw new Error("CST_DEV_OWNER_OTP_STANDALONE_DISABLED")');
  });

  it("uses a dedicated scoped Owner reader and a loopback-only listener", () => {
    const runtime = read("engineering-owner-otp-runtime.ts");
    expect(runtime).toContain('import { loadScopedOtpOwner }');
    expect(runtime).toContain("lookupOwnerById:(pool,id)=>loadScopedOtpOwner(pool,{id})");
    expect(runtime).toContain("lookupOwnerByEmail:(pool,email)=>loadScopedOtpOwner(pool,{email})");
    expect(runtime).toContain('app.listen(port,"127.0.0.1")');
    expect(runtime).not.toMatch(/internalAuthService|emailService|from\s+["']@workspace\/db["']/);
  });
});