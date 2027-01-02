import { createHash } from "node:crypto";
import { canonicalizeOwnerReviewDiff, ownerReviewDiffSha256, MAX_OWNER_REVIEW_MULTIPART_DIFF_BYTES } from "./automatedOwnerReviewGitHubDiffService.js";

const CHUNK_BYTES = 12_000;
const LEGACY_TOTAL_BYTES = 256_000;
const MAX_CHUNKS = 44; // Existing transport bound; reject inefficient packing above it.

type Binding = { repository: string; pullRequestNumber: number; baseSha: string; headSha: string; diffSha256: string };
type DiffFile = { path: string; diffText: string };
type Chunk = { ordinal: number; startByte: number; endByte: number; digest: string; text: string };

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Source-only multipart planning primitive. No dispatch, approval, receipt
 * signing, or database writes. The existing single-prompt gates remain active
 * until a native session can validate each bounded callback and full coverage.
 */
export function createOwnerReviewChunkManifest(binding: Binding, files: DiffFile[]) {
  if (!/^Travelintrips\/[A-Za-z0-9._-]+$/.test(binding.repository) ||
      !Number.isSafeInteger(binding.pullRequestNumber) || binding.pullRequestNumber <= 0 ||
      !/^[a-f0-9]{40}$/.test(binding.baseSha) || !/^[a-f0-9]{40}$/.test(binding.headSha) ||
      !/^[a-f0-9]{64}$/.test(binding.diffSha256)) {
    throw new Error("OWNER_REVIEW_CHUNK_BINDING_INVALID");
  }
  const paths = files.map((f) => f.path);
  const wellFormed = (s: string) => !s.includes("\0") && Buffer.from(s, "utf8").toString("utf8") === s;
  if (!paths.length || paths.length >= 100 || new Set(paths).size !== paths.length ||
      new Set(paths.map((path) => path.normalize("NFC").toLowerCase())).size !== paths.length ||
      files.some((f) => !f.path || f.path.length > 500 || f.path.startsWith("/") ||
        /[\\\0\r\n]/.test(f.path) || f.path.split("/").some((p) => !p || p === "." || p === "..") ||
        typeof f.diffText !== "string" || !f.diffText.trim() || !wellFormed(f.path) || !wellFormed(f.diffText))) {
    throw new Error("OWNER_REVIEW_CHUNK_SCOPE_INVALID");
  }
  // The shared canonicalizer owns the one ordering rule; the exact digest
  // rejects any host-specific collation mismatch.
  const canonical = canonicalizeOwnerReviewDiff(files);
  const totalBytes = Buffer.byteLength(canonical, "utf8");
  if (totalBytes > MAX_OWNER_REVIEW_MULTIPART_DIFF_BYTES) throw new Error("OWNER_REVIEW_CHUNK_TOTAL_TOO_LARGE");
  // Retain the exact commitment for previously admitted sessions. The larger tier
  // is still bound to its own finite byte budget, the exact diff, and 44 chunks.
  const totalLimit = totalBytes <= LEGACY_TOTAL_BYTES ? LEGACY_TOTAL_BYTES : MAX_OWNER_REVIEW_MULTIPART_DIFF_BYTES;
  if (ownerReviewDiffSha256(canonical) !== binding.diffSha256) throw new Error("OWNER_REVIEW_CHUNK_DIFF_MISMATCH");
  const slices: string[] = [];
  let pending = "";
  let pendingBytes = 0;
  for (const line of canonical.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const bytes = Buffer.byteLength(line, "utf8");
    if (bytes > CHUNK_BYTES) throw new Error("OWNER_REVIEW_CHUNK_LINE_TOO_LARGE");
    if (pendingBytes + bytes > CHUNK_BYTES) {
      slices.push(pending);
      pending = "";
      pendingBytes = 0;
    }
    pending += line;
    pendingBytes += bytes;
  }
  if (pending) slices.push(pending);
  if (!slices.length || slices.length > MAX_CHUNKS || slices.join("") !== canonical) {
    throw new Error("OWNER_REVIEW_CHUNK_COVERAGE_INVALID");
  }
  const commitment = digest(JSON.stringify(["CST_OWNER_REVIEW_CHUNKS_V1", binding.repository,
    binding.pullRequestNumber, binding.baseSha, binding.headSha, binding.diffSha256,
    CHUNK_BYTES, totalLimit, MAX_CHUNKS, totalBytes, slices.length]));
  let offset = 0;
  const chunks: Chunk[] = slices.map((text, index) => {
    const startByte = offset;
    offset += Buffer.byteLength(text, "utf8");
    const ordinal = index + 1;
    return { ordinal, startByte, endByte: offset, text,
      digest: digest(JSON.stringify([commitment, ordinal, slices.length, startByte, offset, text])) };
  });
  if (offset !== totalBytes) throw new Error("OWNER_REVIEW_CHUNK_COVERAGE_INVALID");
  return { commitment, totalBytes, chunkCount: chunks.length, chunks };
}

/**
 * Coverage evidence is NOT an authenticated receipt. This only verifies a
 * complete ordered set of chunk identities against the server's exact plan.
 * Never use this helper alone to authorize dispatch, approval or signing.
 */
export function verifyOwnerReviewChunkCoverage(
  binding: Binding,
  files: DiffFile[],
  submitted: readonly { commitment: string; ordinal: number; digest: string }[],
): boolean {
  let plan: ReturnType<typeof createOwnerReviewChunkManifest>;
  try { plan = createOwnerReviewChunkManifest(binding, files); }
  catch { return false; }
  if (submitted.length !== plan.chunkCount) return false;
  const seen = new Set<number>();
  for (const item of submitted) {
    if (!Number.isSafeInteger(item.ordinal) || item.ordinal < 1 ||
        item.ordinal > plan.chunkCount || seen.has(item.ordinal) ||
        item.commitment !== plan.commitment ||
        item.digest !== plan.chunks[item.ordinal - 1].digest) return false;
    seen.add(item.ordinal);
  }
  return seen.size === plan.chunkCount;
}
