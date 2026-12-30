import { describe, expect, it } from "vitest";
import { canIssueDedicatedOpenClawCredential, dedicatedOpenClawCredentialScopes, isDedicatedOpenClawCredential } from "./dedicatedOpenClawCredential";
import type { InternalUser } from "@/hooks/use-internal-auth";

const owner: Pick<InternalUser, "role" | "accountType" | "status" | "mustChangePassword"> =
  { role: "owner", accountType: "internal", status: "active", mustChangePassword: false };
const dev = "https://dev.cstlogistic.co.id";

describe("dedicated OpenClaw credential policy", () => {
  it("allows only an active internal Owner session on exact HTTPS DEV origin", () => {
    expect(canIssueDedicatedOpenClawCredential(dev, owner, false)).toBe(true);
    for (const origin of ["https://cstlogistic.co.id", "http://dev.cstlogistic.co.id", "https://dev.cstlogistic.co.id.evil.example", "https://dev.cstlogistic.co.id:8443", ""]) {
      expect(canIssueDedicatedOpenClawCredential(origin, owner, false)).toBe(false);
    }
    expect(canIssueDedicatedOpenClawCredential(dev, null, false)).toBe(false);
    expect(canIssueDedicatedOpenClawCredential(dev, owner, true)).toBe(false);
    expect(canIssueDedicatedOpenClawCredential(dev, { ...owner, role: "admin" }, false)).toBe(false);
    expect(canIssueDedicatedOpenClawCredential(dev, { ...owner, accountType: "external" }, false)).toBe(false);
    expect(canIssueDedicatedOpenClawCredential(dev, { ...owner, status: "suspended" }, false)).toBe(false);
    expect(canIssueDedicatedOpenClawCredential(dev, { ...owner, mustChangePassword: true }, false)).toBe(false);
  });
  it("returns separate exact scope sets without changing legacy names", () => {
    expect(dedicatedOpenClawCredentialScopes("cst-owner-reviewer")).toEqual(["agent:presence", "agent:work"]);
    expect(dedicatedOpenClawCredentialScopes("cst-openclaw-model")).toEqual(["model:chat"]);
    expect(isDedicatedOpenClawCredential("openclaw-pc-worker-dev")).toBe(false);
    expect(isDedicatedOpenClawCredential("openclaw-pchp-dev")).toBe(false);
    expect(isDedicatedOpenClawCredential("GPT02")).toBe(false);
    expect(isDedicatedOpenClawCredential("cst-owner-reviewer")).toBe(true);
    expect(isDedicatedOpenClawCredential("cst-openclaw-model")).toBe(true);
  });
});
