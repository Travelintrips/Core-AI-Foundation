/** Issue #1986: verify the exact immutable Sport Center review input.
 * Pure validation only. No token issuance, provider access, or executable tools.
 */
import { createHash } from "node:crypto";
import {
  SC915_TARGET_REPO, SC915_TARGET_PR, SC915_TARGET_SHA, SC915_PATCH_SHA256,
} from "./sportCenter915ReviewerScope.js";

const MAX_PATCH_BYTES = 128 * 1024;

export function verifySc915ReviewPatch(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).sort().join("|") !== "patch|pr|repo|sha") return false;
  if (value.repo !== SC915_TARGET_REPO || value.pr !== SC915_TARGET_PR ||
      value.sha !== SC915_TARGET_SHA || typeof value.patch !== "string" ||
      value.patch.length === 0 || Buffer.byteLength(value.patch, "utf8") > MAX_PATCH_BYTES) return false;
  return createHash("sha256").update(value.patch, "utf8").digest("hex") === SC915_PATCH_SHA256;
}