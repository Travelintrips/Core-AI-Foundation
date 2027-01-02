import { describe, expect, it } from "vitest";
import { AUTOMATED_OWNER_SEMANTIC_REVIEW_CONTRACT, validateSemanticReviewCandidate } from "../automatedOwnerSemanticReviewService.js";

const diffFiles = [
  { path: "src/handler.ts", diffText: "@@ -1,2 +1,3 @@\n+if (!authorized) throw new Error('denied');\n+return result;" },
  { path: "src/handler.test.ts", diffText: "@@ -1,1 +1,2 @@\n+it('rejects unauthorized requests', () => {});" },
];

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    verdict: "APPROVED",
    summary: "Reviewed the complete changed-file set and found no blocking issue.",
    reviewedFiles: ["src/handler.ts", "src/handler.test.ts"],
    findings: [],
    limitations: [],
    policyChecks: {
      securityReviewed: true,
      authorizationReviewed: true,
      dataIntegrityReviewed: true,
      concurrencyReviewed: true,
      regressionReviewed: true,
    },
    ...overrides,
  };
}

describe("Automated Owner semantic review candidate validation", () => {
  it("supplies every required strict response field to a reviewer without source access", () => {
    for (const field of [...Object.keys(candidate()), ...Object.keys(candidate().policyChecks),
      "id", "severity", "category", "file", "lineStart", "lineEnd", "title",
      "evidenceSnippet", "explanation", "recommendation"]) {
      expect(AUTOMATED_OWNER_SEMANTIC_REVIEW_CONTRACT).toContain(field);
    }
    expect(AUTOMATED_OWNER_SEMANTIC_REVIEW_CONTRACT).toContain("without Markdown fences");
    expect(AUTOMATED_OWNER_SEMANTIC_REVIEW_CONTRACT).toContain("Report checks truthfully");
  });

  it("accepts structured review only when it covers the exact changed files", () => {
    const result = validateSemanticReviewCandidate({
      modelOutput: candidate(),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    });
    expect(result.accepted).toBe(true);
    if (result.accepted) expect(result.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("canonicalizes equivalent finding objects regardless of property insertion order", () => {
    const findingA = {
      id: "F-001", severity: "MINOR", category: "TEST_GAP",
      file: "src/handler.ts", lineStart: 1, lineEnd: 1,
      title: "Authorization test coverage",
      evidenceSnippet: "if (!authorized) throw new Error('denied');",
      explanation: "The changed branch should retain a focused regression test.",
      recommendation: "Add a test for the denied authorization branch.",
    };
    const findingB = {
      recommendation: findingA.recommendation,
      explanation: findingA.explanation,
      evidenceSnippet: findingA.evidenceSnippet,
      title: findingA.title,
      lineEnd: findingA.lineEnd,
      lineStart: findingA.lineStart,
      file: findingA.file,
      category: findingA.category,
      severity: findingA.severity,
      id: findingA.id,
    };
    const input = {
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    };
    const first = validateSemanticReviewCandidate({
      ...input, modelOutput: candidate({ verdict: "REVISE", findings: [findingA] }),
    });
    const second = validateSemanticReviewCandidate({
      ...input, modelOutput: candidate({ verdict: "REVISE", findings: [findingB] }),
    });
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    if (first.accepted && second.accepted) {
      expect(first.evidenceDigest).toBe(second.evidenceDigest);
    }
  });

  it("preserves finding array order while canonicalizing object keys", () => {
    const firstFinding = {
      id: "F-001", severity: "MINOR", category: "TEST_GAP",
      file: "src/handler.ts", lineStart: 1, lineEnd: 1,
      title: "Authorization test coverage",
      evidenceSnippet: "if (!authorized) throw new Error('denied');",
      explanation: "The changed branch should retain a focused regression test.",
      recommendation: "Add a test for the denied authorization branch.",
    };
    const secondFinding = {
      id: "F-002", severity: "INFO", category: "MAINTAINABILITY",
      file: "src/handler.ts", lineStart: 2, lineEnd: 2,
      title: "Return expression naming",
      evidenceSnippet: "return result;",
      explanation: "The return expression could use a more descriptive name.",
      recommendation: "Consider a descriptive local name if it improves clarity.",
    };
    const input = {
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    };
    const first = validateSemanticReviewCandidate({
      ...input, modelOutput: candidate({ verdict: "REVISE", findings: [firstFinding, secondFinding] }),
    });
    const reversed = validateSemanticReviewCandidate({
      ...input, modelOutput: candidate({ verdict: "REVISE", findings: [secondFinding, firstFinding] }),
    });
    expect(first.accepted).toBe(true);
    expect(reversed.accepted).toBe(true);
    if (first.accepted && reversed.accepted) {
      expect(first.evidenceDigest).not.toBe(reversed.evidenceDigest);
    }
  });

  it("rejects incomplete or extra changed-file coverage", () => {
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ reviewedFiles: ["src/handler.ts"] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "REVIEWED_FILE_COVERAGE_MISMATCH" });
  });

  it("rejects evidence that does not exist in the exact diff", () => {
    const finding = {
      id: "F-001", severity: "MINOR", category: "TEST_GAP",
      file: "src/handler.ts", lineStart: 1, lineEnd: 1,
      title: "Missing focused test",
      evidenceSnippet: "invented source evidence",
      explanation: "The cited evidence is not present in the supplied diff content.",
      recommendation: "Add a focused regression test for this branch.",
    };
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ verdict: "REVISE", findings: [finding] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "FINDING_EVIDENCE_NOT_IN_DIFF" });
  });

  it("rejects APPROVED when a blocker or major finding exists", () => {
    const finding = {
      id: "F-001", severity: "MAJOR", category: "AUTHORIZATION",
      file: "src/handler.ts", lineStart: 2, lineEnd: 2,
      title: "Authorization check is bypassable",
      evidenceSnippet: "return result;",
      explanation: "The changed path returns data without checking the authorization result.",
      recommendation: "Require the authorization guard before returning the result.",
    };
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ findings: [finding] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "APPROVED_WITH_BLOCKING_FINDINGS" });
  });

  it("rejects unsafe paths, duplicate findings, and incomplete policy checks", () => {
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ reviewedFiles: ["../secrets", "src/handler.test.ts"] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "MODEL_OUTPUT_SCHEMA_INVALID" });

    const finding = {
      id: "F-001", severity: "INFO", category: "MAINTAINABILITY",
      file: "src/handler.ts", lineStart: 2, lineEnd: 2,
      title: "Naming could be clearer",
      evidenceSnippet: "return result;",
      explanation: "The current identifier is not descriptive enough for this branch.",
      recommendation: "Use a more explicit identifier if it improves readability.",
    };
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ verdict: "REVISE", findings: [finding, finding] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "DUPLICATE_FINDING_ID" });

    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ policyChecks: { ...candidate().policyChecks, concurrencyReviewed: false } }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "REQUIRED_POLICY_REVIEW_INCOMPLETE" });
  });

  it("rejects findings whose line range is outside the changed unified-diff hunk", () => {
    const finding = {
      id: "F-001", severity: "MINOR", category: "TEST_GAP",
      file: "src/handler.ts", lineStart: 8, lineEnd: 8,
      title: "Missing focused test",
      evidenceSnippet: "return result;",
      explanation: "The cited line is real diff content but is outside the changed line range.",
      recommendation: "Move the finding to the exact changed line range.",
    };
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ verdict: "REVISE", findings: [finding] }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "FINDING_LINE_RANGE_OUTSIDE_DIFF" });
  });

  it("does not permit a rejected verdict without a blocker or major finding", () => {
    expect(validateSemanticReviewCandidate({
      modelOutput: candidate({ verdict: "REJECTED" }),
      expectedChangedFiles: ["src/handler.ts", "src/handler.test.ts"],
      diffFiles,
    })).toEqual({ accepted: false, reason: "REJECTED_WITHOUT_BLOCKING_FINDING" });
  });
});
