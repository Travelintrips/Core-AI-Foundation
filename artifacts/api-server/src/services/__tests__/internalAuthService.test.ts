import { afterEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import {
  issueSessionToken,
  verifySessionToken,
} from "../internalAuthService.js";

vi.mock("@workspace/db", () => ({ db: {}, internalUsersTable: {} }));

const originalSecret = process.env["SESSION_SECRET"];

afterEach(() => {
  if (originalSecret === undefined) delete process.env["SESSION_SECRET"];
  else process.env["SESSION_SECRET"] = originalSecret;
});

describe("internal session token purpose isolation", () => {
  it("accepts a genuine session token", () => {
    process.env["SESSION_SECRET"] = "synthetic-session-secret-for-unit-test";
    expect(verifySessionToken(issueSessionToken(7))).toEqual({ sub: 7 });
  });

  it.each(["magic_login", "password_reset"])(
    "rejects a signed %s token as an internal session",
    (purpose) => {
      process.env["SESSION_SECRET"] = "synthetic-session-secret-for-unit-test";
      const token = jwt.sign(
        { sub: 7, purpose },
        process.env["SESSION_SECRET"],
        { expiresIn: "10m" },
      );
      expect(verifySessionToken(token)).toBeNull();
    },
  );
});
