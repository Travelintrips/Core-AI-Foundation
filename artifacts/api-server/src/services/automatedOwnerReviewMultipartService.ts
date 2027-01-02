import { createHash } from "node:crypto";
import { createOwnerReviewChunkManifest, verifyOwnerReviewChunkCoverage } from "./automatedOwnerReviewChunkManifest.js";
import { canonicalOwnerReviewDiffWithRanges } from "./automatedOwnerReviewGitHubDiffService.js";
import { validateSemanticReviewCandidate, type AutomatedOwnerSemanticReview, type SemanticReviewDiffFile } from "./automatedOwnerSemanticReviewService.js";

type Binding = Parameters<typeof createOwnerReviewChunkManifest>[0];
export type ChunkOutput = { commitment: string; ordinal: number; digest: string; responseSha256: string; response: string };
const MAX_RESPONSE_BYTES = 16_000;
const MAX_SYNTHESIS_BYTES = 128_000;

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function fail(reason: string): never { throw new Error("OWNER_REVIEW_MULTIPART_" + reason); }

/** Derives exact per-file patch intersections from the server's canonical bytes,
 * never by interpreting FILE delimiters embedded in untrusted source patches. */
export function buildOwnerReviewMultipartPlan(binding: Binding, files: SemanticReviewDiffFile[]) {
  const manifest = createOwnerReviewChunkManifest(binding, files);
  // Use exactly the legacy canonicalizer's ranges, not a second ordering rule.
  const {canonical,ranges} = canonicalOwnerReviewDiffWithRanges(files);
  const bytes = Buffer.from(canonical,"utf8");
  if (manifest.totalBytes !== bytes.length || manifest.chunks.map(c=>c.text).join("") !== canonical ||
      ranges.some(r=>{ const file=files.find(f=>f.path===r.path); return !file || !bytes.subarray(r.start,r.end).equals(Buffer.from(file.diffText,"utf8")); })) fail("CANONICAL_SCOPE_MISMATCH");
  const chunks = manifest.chunks.map(chunk => {
    const fragments = ranges.flatMap(range => {
      const start = Math.max(range.start, chunk.startByte);
      const end = Math.min(range.end, chunk.endByte);
      if (start >= end) return [];
      const patch = bytes.subarray(start, end).toString("utf8");
      if (!Buffer.from(patch,"utf8").equals(bytes.subarray(start,end))) fail("INVALID_UTF8_FRAGMENT");
      return [{ path: range.path, startByte: start, endByte: end, patchOffset: start-range.start, patch }];
    });
    // A framing-only chunk cannot establish semantic review coverage.
    if (!fragments.length) fail("EMPTY_CHUNK_SCOPE");
    return { ...chunk, fragments, reviewedFiles: [...new Set(fragments.map(f => f.path))] };
  });
  const coveredPatchBytes = chunks.reduce((n,c)=>n+c.fragments.reduce((m,f)=>m+f.endByte-f.startByte,0),0);
  const expectedPatchBytes = ranges.reduce((n,r)=>n+r.end-r.start,0);
  if (coveredPatchBytes !== expectedPatchBytes) fail("CANONICAL_SCOPE_MISMATCH");
  return { ...manifest, chunks, coveredPatchBytes, expectedPatchBytes };
}

// Match evidence inside the claimed new-file line range, within the exact
// chunk. A deletion anchors to the next new-file coordinate within its hunk;
// evidence may not cross hunk boundaries, which have no contiguous line range.
function anchoredEvidence(file: SemanticReviewDiffFile, fragment: {patchOffset:number;patch:string},
  finding: AutomatedOwnerSemanticReview["findings"][number]): boolean {
  let nextLine: number | undefined;
  let hunkEnd = 0;
  let offset = 0;
  let span = "";
  const fragmentEnd = fragment.patchOffset + Buffer.byteLength(fragment.patch,"utf8");
  for (const line of file.diffText.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const end = offset + Buffer.byteLength(line,"utf8");
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) { nextLine = Number(hunk[1]); hunkEnd=nextLine+Number(hunk[2]??1)-1; span = ""; }
    else if (nextLine !== undefined && (line.startsWith("+") || line.startsWith(" ") || line.startsWith("-"))) {
      if (offset >= fragment.patchOffset && end <= fragmentEnd &&
          nextLine <= hunkEnd && nextLine >= finding.lineStart && nextLine <= finding.lineEnd) {
        span += line;
        if (span.includes(finding.evidenceSnippet)) return true;
      } else span = "";
      if (!line.startsWith("-")) nextLine++;
    } else span = "";
    offset = end;
  }
  return false;
}

function findingKey(f: AutomatedOwnerSemanticReview["findings"][number]): string {
  // Renumbered IDs are not semantic identity. Preserve every other field.
  return JSON.stringify([f.severity,f.category,f.file,f.lineStart,f.lineEnd,f.title,f.evidenceSnippet,f.explanation,f.recommendation]);
}

/** Validate an individual response before durable persistence. */
export function validateOwnerReviewChunkOutput(plan: ReturnType<typeof buildOwnerReviewMultipartPlan>,
    files: SemanticReviewDiffFile[], result: ChunkOutput): AutomatedOwnerSemanticReview {
  if (!Number.isSafeInteger(result.ordinal) || result.ordinal < 1 || result.ordinal > plan.chunkCount ||
      result.commitment !== plan.commitment || result.digest !== plan.chunks[result.ordinal-1].digest) fail("COVERAGE_INVALID");
    if (typeof result.response !== "string" || Buffer.byteLength(result.response,"utf8") > MAX_RESPONSE_BYTES ||
        !/^[a-f0-9]{64}$/.test(result.responseSha256) || hash(result.response) !== result.responseSha256 ||
        Buffer.from(result.response,"utf8").toString("utf8") !== result.response) fail("RESPONSE_DIGEST_INVALID");
    const chunk = plan.chunks[result.ordinal-1];
    let modelOutput: unknown;
    try { modelOutput = JSON.parse(result.response); } catch { fail("RESPONSE_JSON_INVALID"); }
    const validation = validateSemanticReviewCandidate({
      modelOutput, expectedChangedFiles: chunk.reviewedFiles,
      diffFiles: files.filter(file => chunk.reviewedFiles.includes(file.path)),
    });
    if (!validation.accepted) fail("CHUNK_SEMANTIC_INVALID:" + validation.reason);
    for (const f of validation.review.findings) {
      const file = files.find(file=>file.path===f.file);
      if (!file || !chunk.fragments.some(fragment => fragment.path === f.file && anchoredEvidence(file,fragment,f))) {
        fail("FINDING_OUTSIDE_CHUNK");
      }
    }
  return validation.review;
}

/**
 * Validate each bounded response against the exact independently computed
 * chunk and whole-file evidence, then validate the separate cross-file synthesis.
 * This is not a lease check, a persistent callback, a signer, or an authorization.
 * A caller must authenticate and store each accepted response before relying on it.
 */
export function validateOwnerReviewMultipartCandidate(input: {
  binding: Binding;
  files: SemanticReviewDiffFile[];
  outputs: readonly ChunkOutput[];
  synthesis: unknown;
}): { review: AutomatedOwnerSemanticReview; evidenceDigest: string; chunkResponseDigests: string[] } {
  const plan = buildOwnerReviewMultipartPlan(input.binding, input.files);
  if (!verifyOwnerReviewChunkCoverage(input.binding,input.files,input.outputs)) fail("COVERAGE_INVALID");
  const ordered = [...input.outputs].sort((a,b) => a.ordinal-b.ordinal);
  if (ordered.length !== plan.chunkCount || ordered.some((o,i) =>
      !Number.isSafeInteger(o.ordinal) || o.ordinal !== i+1 ||
      o.commitment !== plan.commitment || o.digest !== plan.chunks[i].digest)) fail("COVERAGE_INVALID");
  let synthesisJson: string | undefined;
  try { synthesisJson = JSON.stringify(input.synthesis); } catch { fail("SYNTHESIS_SIZE_INVALID"); }
  if (!synthesisJson || Buffer.byteLength(synthesisJson,"utf8") > MAX_SYNTHESIS_BYTES) fail("SYNTHESIS_SIZE_INVALID");
  const findings = new Set<string>();
  const limitations = new Set<string>();
  let needsRevision = false, needsRejection = false;
  for (const result of ordered) {
    const review = validateOwnerReviewChunkOutput(plan,input.files,result);
    for (const f of review.findings) findings.add(findingKey(f));
    for (const limitation of review.limitations) limitations.add(limitation);
    needsRevision ||= review.verdict === "REVISE";
    needsRejection ||= review.verdict === "REJECTED";
  }
  const combined = validateSemanticReviewCandidate({
    modelOutput: JSON.parse(synthesisJson), expectedChangedFiles: input.files.map(f => f.path), diffFiles: input.files,
  });
  if (!combined.accepted) fail("SYNTHESIS_INVALID:" + combined.reason);
  const keys = new Set(combined.review.findings.map(findingKey));
  if ([...findings].some(key => !keys.has(key)) ||
      [...limitations].some(value => !combined.review.limitations.includes(value))) fail("SYNTHESIS_EVIDENCE_LOST");
  // A more conservative synthesis is allowed: it can identify cross-file issues
  // not visible from any single chunk. Existing semantic rules still apply.
  if ((needsRejection && combined.review.verdict !== "REJECTED") ||
      (needsRevision && combined.review.verdict === "APPROVED")) fail("SYNTHESIS_VERDICT_DOWNGRADED");
  return { review: combined.review, evidenceDigest: combined.evidenceDigest,
    chunkResponseDigests: ordered.map(o => o.responseSha256) };
}
