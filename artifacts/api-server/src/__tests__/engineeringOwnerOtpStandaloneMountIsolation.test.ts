import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const src = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(src, path), "utf8");

describe("CST-DEV issue #1947: no Owner OTP shared-app mounting", () => {
  it("never imports the legacy Owner OTP adapter in the shared app", () => {
    const app = read("app.ts");
    expect(app).not.toMatch(/import\s+[^;]*createEngineeringOwnerOtpRouter/);
    expect(app).not.toMatch(/from\s+["']\.\/routes\/engineering-owner-otp(?:\.js)?["']/);
    expect(app).not.toMatch(/createEngineeringOwnerOtpRouter\s*\(/);
  });

  it("never mounts the Owner OTP path on the shared Express app", () => {
    const app = read("app.ts");
    expect(app).not.toMatch(/app\.use\s*\(\s*["']\/api\/engineering-owner-review/);
    expect(app).toContain("NEVER mount it on this shared AI Core app");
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

  it("standalone uses the existing scoped Owner loader, never the shared DB", () => {
    const runtime = read("engineering-owner-otp-runtime.ts");
    expect(runtime).toContain('import { loadScopedOtpOwner }');
    expect(runtime).toContain("lookupOwnerById:(pool,id)=>loadScopedOtpOwner(pool,{id})");
    expect(runtime).toContain("lookupOwnerByEmail:(pool,email)=>loadScopedOtpOwner(pool,{email})");
    expect(runtime).toContain('app.listen(port,"127.0.0.1")');
    expect(runtime).not.toMatch(/internalAuthService|emailService|from\s+["']@workspace\/db["']/);
  });

  it("rejects direct integration of the legacy adapter even if its file remains", () => {
    const app = read("app.ts");
    const legacy = read("routes/engineering-owner-otp.ts");
    expect(legacy).toContain("internalAuthService");
    expect(app).not.toContain('from "./routes/engineering-owner-otp.js"');
  });
});
