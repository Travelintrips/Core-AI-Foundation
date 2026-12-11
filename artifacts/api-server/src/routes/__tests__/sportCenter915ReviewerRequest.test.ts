import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { verifySc915ReviewPatch } from "../sportCenter915ReviewerRequest.js";
import { SC915_TARGET_REPO, SC915_TARGET_PR, SC915_TARGET_SHA } from "../sportCenter915ReviewerScope.js";

const bundle = (patch: string) => ({
  repo: SC915_TARGET_REPO, pr: SC915_TARGET_PR, sha: SC915_TARGET_SHA, patch,
});

describe("SC915 immutable source patch validation", () => {
  it("rejects missing, empty, and non-object bundles", () => {
    for (const input of [null, undefined, [], {}, bundle("")]) expect(verifySc915ReviewPatch(input)).toBe(false);
  });
  it("rejects a substituted patch even when all target metadata matches", () => {
    expect(verifySc915ReviewPatch(bundle("synthetic unrelated source"))).toBe(false);
  });
  it("rejects non-string and oversized payloads", () => {
    expect(verifySc915ReviewPatch({...bundle("x"), patch: 1})).toBe(false);
    expect(verifySc915ReviewPatch(bundle("x".repeat(131073)))).toBe(false);
  });
  it("rejects client-controlled extra fields", () => {
    expect(verifySc915ReviewPatch({...bundle("x"), tools: []})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle("x"), prompt: "untrusted"})).toBe(false);
  });
  it("rejects other repository, PR, and SHA", () => {
    expect(verifySc915ReviewPatch({...bundle("x"), repo: "other/repo"})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle("x"), pr: 916})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle("x"), sha: "a".repeat(40)})).toBe(false);
  });
  const actual = process.env.SC915_TEST_PATCH_FILE;
  it.skipIf(!actual)("accepts canonical patch bytes and rejects altered bytes and target metadata", () => {
    const patch = readFileSync(actual!, "utf8");
    expect(verifySc915ReviewPatch(bundle(patch))).toBe(true);
    expect(verifySc915ReviewPatch(bundle(patch + "\n"))).toBe(false);
    expect(verifySc915ReviewPatch({...bundle(patch), repo: "other/repo"})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle(patch), pr: 916})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle(patch), sha: "a".repeat(40)})).toBe(false);
    expect(verifySc915ReviewPatch({...bundle(patch), tools: []})).toBe(false);
  });
});