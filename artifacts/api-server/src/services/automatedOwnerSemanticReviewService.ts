import { createHash } from "node:crypto";
import { z } from "zod";

const SafeRelativePath = z.string().min(1).max(500).refine(
  (value) =>
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.split("/").some((part) => part === "." || part === "..") &&
    !value.includes("\0"),
  "Path must be a safe repository-relative path",
);

const FindingSchema = z.object({
  id: z.string().regex(/^F-[0-9]{3}$/),
  severity: z.enum(["BLOCKER", "MAJOR", "MINOR", "INFO"]),
  category: z.enum([
    "SECURITY",
    "CORRECTNESS",
    "DATA_INTEGRITY",
    "CONCURRENCY",
    "AUTHORIZATION",
    "RELIABILITY",
    "PERFORMANCE",
    "TEST_GAP",
    "MAINTAINABILITY",
  ]),
  file: SafeRelativePath,
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  title: z.string().min(8).max(180),
  evidenceSnippet: z.string().min(8).max(1200),
  explanation: z.string().min(20).max(3000),
  recommendation: z.string().min(10).max(1800),
}).strict().refine((finding) => finding.lineEnd >= finding.lineStart, {
  message: "lineEnd must be greater than or equal to lineStart",
  path: ["lineEnd"],
});

const SemanticReviewSchema = z.object({
  verdict: z.enum(["APPROVED", "REVISE", "REJECTED"]),
  summary: z.string().min(30).max(4000),
  reviewedFiles: z.array(SafeRelativePath).min(1).max(100),
  findings: z.array(FindingSchema).max(100),
  limitations: z.array(z.string().min(8).max(500)).max(30),
  policyChecks: z.object({
    securityReviewed: z.boolean(),
    authorizationReviewed: z.boolean(),
    dataIntegrityReviewed: z.boolean(),
    concurrencyReviewed: z.boolean(),
    regressionReviewed: z.boolean(),
  }).strict(),
}).strict();

// Deliver the exact validator contract to the isolated reviewer, which cannot read source files.
export const AUTOMATED_OWNER_SEMANTIC_REVIEW_CONTRACT = [
  "Return exactly one JSON object, without Markdown fences, commentary, or additional keys.",
  "Required root fields: verdict (APPROVED | REVISE | REJECTED), summary (30-4000 characters), reviewedFiles (all exact changed repository-relative paths, once each), findings (array, max 100), limitations (array of 8-500 character strings, max 30), policyChecks (object).",
  "Each finding has exactly: id (F-001 style, unique), severity (BLOCKER | MAJOR | MINOR | INFO), category (SECURITY | CORRECTNESS | DATA_INTEGRITY | CONCURRENCY | AUTHORIZATION | RELIABILITY | PERFORMANCE | TEST_GAP | MAINTAINABILITY), file (exact changed path), lineStart and lineEnd (positive integers, inclusive new-file unified-diff hunk range), title (8-180 characters), evidenceSnippet (8-1200 characters, exact diff text), explanation (20-3000 characters), recommendation (10-1800 characters).",
  "policyChecks must contain exactly these boolean fields: securityReviewed, authorizationReviewed, dataIntegrityReviewed, concurrencyReviewed, regressionReviewed. Report checks truthfully; any false check means incomplete review and cannot yield a receipt.",
  "Do not invent findings. Use findings: [] when none are supported and limitations: [] only when there are no unresolved limitations. APPROVED is invalid with a BLOCKER, MAJOR or unresolved limitation. REJECTED requires a BLOCKER or MAJOR. Use REVISE when correction or further review is required.",
].join("\n");

export type AutomatedOwnerSemanticFinding = z.infer<typeof FindingSchema>;
export type AutomatedOwnerSemanticReview = z.infer<typeof SemanticReviewSchema>;

export type SemanticReviewCandidateResult =
  | { accepted: true; review: AutomatedOwnerSemanticReview; evidenceDigest: string }
  | { accepted: false; reason: string };

export interface SemanticReviewDiffFile {
  path: string;
  diffText: string;
}

function lineIsInChangedHunk(diffText: string, lineStart: number, lineEnd: number): boolean {
  const ranges = [...diffText.matchAll(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .map((match) => {
      const start = Number(match[2]);
      const count = match[3] === undefined ? 1 : Number(match[3]);
      return { start, end: count === 0 ? start - 1 : start + count - 1 };
    });
  return ranges.some((range) => lineStart >= range.start && lineEnd <= range.end);
}
function stableJson(value: unknown): string {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (input && typeof input === "object") {
      const record = input as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
      );
    }
    return input;
  };
  return JSON.stringify(canonicalize(value));
}

/**
 * Parse untrusted model output as a candidate semantic review.
 * This function does not authenticate the model or grant reviewer identity.
 * It only accepts findings that cite exact, changed-file diff text.
 */
export function validateSemanticReviewCandidate(input: {
  modelOutput: unknown;
  expectedChangedFiles: string[];
  diffFiles: SemanticReviewDiffFile[];
}): SemanticReviewCandidateResult {
  const parsed = SemanticReviewSchema.safeParse(input.modelOutput);
  if (!parsed.success) {
    return { accepted: false, reason: "MODEL_OUTPUT_SCHEMA_INVALID" };
  }

  const expected = [...new Set(input.expectedChangedFiles)].sort();
  const reviewed = [...new Set(parsed.data.reviewedFiles)].sort();
  if (expected.length === 0 || expected.length > 100 ||
      expected.length !== input.expectedChangedFiles.length ||
      expected.some((path) => !SafeRelativePath.safeParse(path).success)) {
    return { accepted: false, reason: "EXPECTED_DIFF_SCOPE_INVALID" };
  }
  if (reviewed.length !== parsed.data.reviewedFiles.length ||
      reviewed.length !== expected.length ||
      reviewed.some((path, index) => path !== expected[index])) {
    return { accepted: false, reason: "REVIEWED_FILE_COVERAGE_MISMATCH" };
  }

  const diffByPath = new Map(input.diffFiles.map((file) => [file.path, file.diffText]));
  if (diffByPath.size !== input.diffFiles.length ||
      input.diffFiles.length !== expected.length ||
      expected.some((path) => !diffByPath.has(path))) {
    return { accepted: false, reason: "DIFF_CONTENT_SCOPE_MISMATCH" };
  }

  const findingIds = new Set<string>();
  for (const finding of parsed.data.findings) {
    if (findingIds.has(finding.id)) {
      return { accepted: false, reason: "DUPLICATE_FINDING_ID" };
    }
    findingIds.add(finding.id);
    if (!expected.includes(finding.file)) {
      return { accepted: false, reason: "FINDING_OUTSIDE_CHANGED_FILES" };
    }
    const diffText = diffByPath.get(finding.file) ?? "";
    if (!diffText.includes(finding.evidenceSnippet)) {
      return { accepted: false, reason: "FINDING_EVIDENCE_NOT_IN_DIFF" };
    }
    if (!lineIsInChangedHunk(diffText, finding.lineStart, finding.lineEnd)) {
      return { accepted: false, reason: "FINDING_LINE_RANGE_OUTSIDE_DIFF" };
    }
  }

  const hasBlockingFinding = parsed.data.findings.some(
    (finding) => finding.severity === "BLOCKER" || finding.severity === "MAJOR",
  );
  if (parsed.data.verdict === "APPROVED" && hasBlockingFinding) {
    return { accepted: false, reason: "APPROVED_WITH_BLOCKING_FINDINGS" };
  }
  if (parsed.data.verdict === "REJECTED" && !hasBlockingFinding) {
    return { accepted: false, reason: "REJECTED_WITHOUT_BLOCKING_FINDING" };
  }
  if (parsed.data.limitations.length > 0 && parsed.data.verdict === "APPROVED") {
    return { accepted: false, reason: "APPROVED_WITH_UNRESOLVED_LIMITATIONS" };
  }
  if (Object.values(parsed.data.policyChecks).some((passed) => passed !== true)) {
    return { accepted: false, reason: "REQUIRED_POLICY_REVIEW_INCOMPLETE" };
  }

  const canonical = stableJson({
    verdict: parsed.data.verdict,
    summary: parsed.data.summary,
    reviewedFiles: [...parsed.data.reviewedFiles].sort(),
    findings: parsed.data.findings,
    limitations: parsed.data.limitations,
    policyChecks: parsed.data.policyChecks,
  });
  return {
    accepted: true,
    review: parsed.data,
    evidenceDigest: createHash("sha256").update(canonical, "utf8").digest("hex"),
  };
}
