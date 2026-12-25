import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const routeSource = readFileSync(
  fileURLToPath(new URL("../coding-control-bridge.ts", import.meta.url)),
  "utf8",
);

describe("issue #604: PCHP bounded routing preflight (source contract)", () => {
  const boundedTargetsMatch = routeSource.match(/const isModelFreePc=\[([^\]]+)\]\.includes\(target\);/);
  it("classifies the exact PCHP client ID as model-free bounded", () => {
    expect(boundedTargetsMatch).not.toBeNull();
    expect(boundedTargetsMatch?.[1]).toContain('"openclaw-pchp-dev"');
  });
  it("does not authorize arbitrary model text or tool requests for PCHP", () => {
    expect(routeSource).toContain('const boundedPcInstructions=new Set(["ping","status"])');
    expect(routeSource).toContain('if(isModelFreePc && !(boundedPcInstructions.has(normalizedInstruction)');
    expect(routeSource).toContain('error:"AI_CORE_REASONING_ROUTE_REQUIRED"');
    expect(routeSource).toContain('dispatched:false,executed:false');
  });
  it("keeps command dispatch after the fail-closed bounded gate", () => {
    const gate = routeSource.indexOf("if(isModelFreePc && !");
    const dispatch = routeSource.indexOf("const x=await dispatchExternalAgentWork({", gate);
    expect(gate).toBeGreaterThan(0);
    expect(dispatch).toBeGreaterThan(gate);
  });
});
