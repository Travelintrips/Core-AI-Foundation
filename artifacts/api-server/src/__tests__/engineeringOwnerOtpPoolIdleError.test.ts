import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { attachOwnerOtpPgIdleErrorHandler } from "../routes/engineering-owner-otp-http.js";

describe("CST-DEV Owner OTP idle pg.Pool error handler", () => {
  it("keeps an idle error from being unhandled and logs only fixed labels", () => {
    const pool = new EventEmitter();
    const reports:string[][] = [];
    attachOwnerOtpPgIdleErrorHandler(pool, (...labels) => { reports.push(labels); });
    expect(() => pool.emit("error", new Error("password=DO_NOT_LOG"))).not.toThrow();
    expect(reports).toEqual([["[owner-otp-failclosed]", "DB_IDLE_POOL_ERROR"]]);
    expect(JSON.stringify(reports)).not.toContain("DO_NOT_LOG");
  });

  it("the dedicated HTTP router installs the handler on its pg.Pool", () => {
    const source=readFileSync(
      new URL("../routes/engineering-owner-otp-http.ts",import.meta.url),"utf8");
    expect(source).toMatch(/new PostgresPool[\s\S]*?attachOwnerOtpPgIdleErrorHandler\(pool\);/);
  });

  it("does not crash when the diagnostics sink itself throws", () => {
    const pool = new EventEmitter();
    attachOwnerOtpPgIdleErrorHandler(pool, () => { throw new Error("sink unavailable"); });
    expect(() => pool.emit("error", new Error("secret=DO_NOT_LOG"))).not.toThrow();
  });
});
