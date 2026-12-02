import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  aiHandoffHeadAdvanceTouchesAllowedFiles,
  buildAiHandoffPackage,
  computeAiHandoffExpiresAt,
  isAiHandoffLeaseFresh,
  resolveAiHandoffTtlSeconds,
  type AiHandoffSnippet,
} from "../localCodingAiHandoffService.js";
import type { LocalFailureContext } from "../localCodingFailureDiagnosticService.js";
import type { LocalFailureRecoveryContext } from "../localCodingFailureRecoveryService.js";

function recoveryContext(): LocalFailureRecoveryContext {
  return {
    status: "DETERMINISTIC_RECOVERY_EXHAUSTED",
    nextAction: "AI_REQUIRED",
    failureCommands: ["pnpm typecheck"],
    failureKinds: ["typescript"],
    errorCodes: ["TS2322"],
    focusFiles: [
      "src/payment.ts",
      "src/reconcile.ts",
      "src/controller.ts",
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
      "src/e.ts",
      "src/f.ts",
      "src/g.ts",
      "src/h.ts",
      "src/i.ts",
      "src/j.ts",
      ".env",
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
      "../outside.ts",
    ],
    focusSymbols: [
      { name: "calculatePayment", kind: "function", file: "src/payment.ts", line: 4, exported: true },
      { name: "outside", kind: "function", file: "src/outside.ts", line: 1, exported: true },
    ],
    dependencies: [
      { file: "src/reconcile.ts", specifier: "./payment", resolvedFile: "src/payment.ts", kind: "import" },
      { file: "src/outside.ts", specifier: "./secret", resolvedFile: ".env", kind: "import" },
    ],
    relatedTests: ["src/__tests__/payment.test.ts", "../escape.test.ts"],
    recentCommits: [
      { sha: "1".repeat(40), date: "2026-09-24", subject: "fix payment" },
    ],
    verificationCommands: ["pnpm typecheck", "pnpm test"],
    deterministicRetry: {
      attempted: true,
      exhausted: true,
      commands: ["pnpm typecheck"],
    },
    warnings: [],
  };
}

function failureContexts(): LocalFailureContext[] {
  return [{
    command: "pnpm typecheck",
    status: "FAILED",
    exitCode: 2,
    kind: "typescript",
    diagnostics: [{
      kind: "typescript",
      file: "src/payment.ts",
      line: 10,
      column: 6,
      code: "TS2322",
      symbol: "calculatePayment",
      message: "password=super-secret Type 'string' is not assignable to type 'number'.",
    }],
    primaryFiles: ["src/payment.ts"],
    errorCodes: ["TS2322"],
    retry: {
      allowed: false,
      reason: "semantic failure",
    },
    warnings: [],
  }];
}

describe("Local Coding AI Handoff HEAD scope stability", () => {
  it("allows repository advancement when changed files are outside the bounded write scope", () => {
    expect(
      aiHandoffHeadAdvanceTouchesAllowedFiles(
        [
          ".github/workflows/ci.yml",
          "artifacts/api-server/src/services/localCodingAutonomousRepairService.ts",
        ],
        [
          "artifacts/api-server/src/services/imageRouterService.ts",
          "scripts/ai-image-gateway.py",
        ],
      ),
    ).toBe(false);
  });

  it("fails closed when any allowed target changed", () => {
    expect(
      aiHandoffHeadAdvanceTouchesAllowedFiles(
        [
          ".github/workflows/ci.yml",
          "scripts/ai-image-gateway.py",
        ],
        [
          "artifacts/api-server/src/services/imageRouterService.ts",
          "scripts/ai-image-gateway.py",
        ],
      ),
    ).toBe(true);
  });

  it("fails closed when the allowed scope is empty or unsafe", () => {
    expect(
      aiHandoffHeadAdvanceTouchesAllowedFiles(
        ["docs/readme.md"],
        [],
      ),
    ).toBe(true);
    expect(
      aiHandoffHeadAdvanceTouchesAllowedFiles(
        [".env"],
        [".env"],
      ),
    ).toBe(true);
  });

  it("rebases the persisted bounded context only after git diff proves target scope unchanged", () => {
    const source = readFileSync(
      new URL("../localCodingAiHandoffService.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('"diff",');
    expect(source).toContain('"--name-only"');
    expect(source).toContain("head_advanced_outside_allowed_scope");
    expect(source).toContain("context.contextPackage.headSha = actualHead");
    expect(source).toContain("payloadContextPackage.headSha = actualHead");
  });
});

describe("Local Coding AI Handoff Package", () => {
  it("builds a bounded read-only package without invoking a model", () => {
    const snippets: AiHandoffSnippet[] = [
      {
        file: "src/payment.ts",
        startLine: 1,
        endLine: 3,
        content: "const password=super-secret;\nexport const x = 1;",
        reason: "diagnostic",
      },
      {
        file: "src/outside.ts",
        startLine: 1,
        endLine: 1,
        content: "must not be included",
        reason: "focus",
      },
    ];

    const pkg = buildAiHandoffPackage({
      task: {
        id: "11111111-1111-4111-8111-111111111111",
        projectName: "Payment recovery",
        instruction: "Fix payment. api_key=abcdef",
        repository: "Travelintrips/Core-AI-Foundation",
        branch: "main",
      },
      baseHeadSha: "a".repeat(40),
      reason: "Semantic mismatch secret=hidden",
      recoveryContext: recoveryContext(),
      failureContexts: failureContexts(),
      snippets,
      currentPatch: [
        "diff --git a/src/payment.ts b/src/payment.ts",
        "--- a/src/payment.ts",
        "+++ b/src/payment.ts",
        "@@ -1 +1 @@",
        "-const password=old-secret",
        "+const password=new-secret",
      ].join("\n"),
    });

    expect(pkg.version).toBe(1);
    expect(pkg.allowedFiles).toHaveLength(12);
    expect(pkg.allowedFiles).not.toContain(".env");
    expect(pkg.allowedFiles).not.toContain("C:/Windows/System32/drivers/etc/hosts");
    expect(pkg.allowedFiles).not.toContain("../outside.ts");
    expect(pkg.policy).toEqual({
      readOnlyContext: true,
      repositoryAccess: false,
      networkAccess: false,
      shellAccess: false,
      secretAccess: false,
      sourceWrite: false,
      commitPushMerge: false,
      modelInvoked: false,
      requiresExplicitApprovalBeforeModel: true,
      allowedFilesOnly: true,
    });
    expect(pkg.snippets).toHaveLength(1);
    expect(pkg.snippets[0]?.content).toContain("password=[REDACTED]");
    expect(pkg.snippets[0]?.content).not.toContain("super-secret");
    expect(pkg.diagnostics[0]?.message).toContain("password=[REDACTED]");
    expect(pkg.diagnostics[0]?.message).not.toContain("super-secret");
    expect(pkg.task.instruction).toContain("api_key=[REDACTED]");
    expect(pkg.currentPatch.excerpt).toContain("[REDACTED_SENSITIVE_DIFF_LINE]");
    expect(pkg.currentPatch.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pkg.symbols.map((item) => item.name)).toEqual(["calculatePayment"]);
    expect(pkg.dependencies).toHaveLength(1);
  });

  it("ignores malformed non-string repository paths instead of crashing the handoff gate", () => {
    const malformed = recoveryContext() as any;
    malformed.focusFiles = [undefined, null, 42, "src/payment.ts"];
    malformed.relatedTests = [undefined, "src/__tests__/payment.test.ts"];
    malformed.dependencies = [
      { file: undefined, specifier: "./payment", resolvedFile: "src/payment.ts", kind: "import" },
    ];

    const pkg = buildAiHandoffPackage({
      task: {
        id: "55555555-5555-4555-8555-555555555555",
        projectName: "Malformed context",
        instruction: "Fix payment",
        repository: "owner/repo",
        branch: "main",
      },
      baseHeadSha: "e".repeat(40),
      reason: "AI required",
      recoveryContext: malformed,
      failureContexts: failureContexts(),
      snippets: [],
      currentPatch: "",
    });

    expect(pkg.allowedFiles).toEqual(["src/payment.ts"]);
    expect(pkg.relatedTests).toEqual(["src/__tests__/payment.test.ts"]);
    expect(pkg.dependencies).toHaveLength(1);
  });

  it("supports an empty current patch for direct initial AI_REQUIRED handoff", () => {
    const pkg = buildAiHandoffPackage({
      task: {
        id: "44444444-4444-4444-8444-444444444444",
        projectName: "Direct AI required",
        instruction: "Create exactly one new file docs/direct-smoke.md",
        repository: "owner/repo",
        branch: "main",
      },
      baseHeadSha: "d".repeat(40),
      reason: "Deterministic executor classified the task as AI_REQUIRED.",
      recoveryContext: {
        ...recoveryContext(),
        focusFiles: ["docs/direct-smoke.md"],
        focusSymbols: [],
        dependencies: [],
        relatedTests: [],
      },
      failureContexts: [{
        command: "local-coding-analysis",
        status: "FAILED",
        exitCode: null,
        kind: "unknown",
        diagnostics: [{
          kind: "unknown",
          file: "docs/direct-smoke.md",
          code: "TARGET_NOT_PRESENT",
          message: "The exact approved target does not exist at the approved base SHA.",
        }],
        primaryFiles: ["docs/direct-smoke.md"],
        errorCodes: ["TARGET_NOT_PRESENT"],
        retry: { allowed: false, reason: "AI reasoning required" },
        warnings: [],
      }],
      snippets: [],
      currentPatch: "",
    });

    expect(pkg.allowedFiles).toEqual(["docs/direct-smoke.md"]);
    expect(pkg.currentPatch.excerpt).toBe("");
    expect(pkg.currentPatch.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pkg.diagnostics[0]).toMatchObject({
      file: "docs/direct-smoke.md",
      code: "TARGET_NOT_PRESENT",
    });
  });

  it("keeps snippets and allowed files bounded", () => {
    const snippets: AiHandoffSnippet[] = Array.from({ length: 20 }, (_, index) => ({
      file: index === 0 ? "src/payment.ts" : "src/reconcile.ts",
      startLine: 1,
      endLine: 100,
      content: "x".repeat(10_000),
      reason: "focus" as const,
    }));

    const pkg = buildAiHandoffPackage({
      task: {
        id: "22222222-2222-4222-8222-222222222222",
        projectName: "Bounded",
        instruction: "inspect",
        repository: "owner/repo",
        branch: "main",
      },
      baseHeadSha: "b".repeat(40),
      reason: "AI required",
      recoveryContext: recoveryContext(),
      failureContexts: failureContexts(),
      snippets,
      currentPatch: "diff --git a/src/payment.ts b/src/payment.ts\n" + "x".repeat(30_000),
    });

    expect(pkg.allowedFiles.length).toBeLessThanOrEqual(12);
    expect(pkg.snippets.length).toBeLessThanOrEqual(10);
    expect(pkg.snippets.every((item) => item.content.length <= 4_000)).toBe(true);
    expect(pkg.currentPatch.excerpt.length).toBeLessThanOrEqual(24_000);
    expect(pkg.currentPatch.truncated).toBe(true);
  });

  it("omits unsafe diagnostic paths from the package", () => {
    const unsafe: LocalFailureContext = {
      ...failureContexts()[0]!,
      diagnostics: [{
        kind: "typescript",
        file: ".env",
        line: 1,
        column: 1,
        code: "TS1005",
        message: "';' expected.",
      }],
      primaryFiles: [".env"],
    };

    const pkg = buildAiHandoffPackage({
      task: {
        id: "33333333-3333-4333-8333-333333333333",
        projectName: "Unsafe",
        instruction: "inspect",
        repository: "owner/repo",
        branch: "main",
      },
      baseHeadSha: "c".repeat(40),
      reason: "AI required",
      recoveryContext: recoveryContext(),
      failureContexts: [unsafe],
      snippets: [],
      currentPatch: "diff --git a/src/payment.ts b/src/payment.ts",
    });

    expect(pkg.diagnostics[0]?.file).toBeUndefined();
    expect(JSON.stringify(pkg)).not.toContain('".env"');
  });
});


describe("Local Coding AI Handoff Lease", () => {
  it("defaults to a short lease and clamps operator configuration", () => {
    expect(resolveAiHandoffTtlSeconds("")).toBe(900);
    expect(resolveAiHandoffTtlSeconds("10")).toBe(60);
    expect(resolveAiHandoffTtlSeconds("120")).toBe(120);
    expect(resolveAiHandoffTtlSeconds("99999")).toBe(3600);
    expect(resolveAiHandoffTtlSeconds("not-a-number")).toBe(900);
  });

  it("computes deterministic expiry and rejects expired leases", () => {
    const approvedAt = new Date("2026-09-24T12:00:00.000Z");
    const expiresAt = computeAiHandoffExpiresAt(approvedAt, 120);

    expect(expiresAt).toBe("2026-09-24T12:02:00.000Z");
    expect(
      isAiHandoffLeaseFresh(
        expiresAt,
        new Date("2026-09-24T12:01:59.999Z"),
      ),
    ).toBe(true);
    expect(
      isAiHandoffLeaseFresh(
        expiresAt,
        new Date("2026-09-24T12:02:00.000Z"),
      ),
    ).toBe(false);
    expect(isAiHandoffLeaseFresh("invalid")).toBe(false);
  });
});
