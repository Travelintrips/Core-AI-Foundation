import { createHash } from "node:crypto";

/** Exact CST-DEV Batch 001/B001-03 TEST_ONLY admission. Pure and fail-closed. */
export const B00103_BATCH_ID = "cca69bba-0582-474b-aec8-1c478afbf09e";
export const B00103_JOB_KEY = "B001-03";
export type BoundB00103 = { accountAlias: "GPT02"; jobAlias: "B001-03"; instruction: string };

export function parseBoundB00103Job(value: string): BoundB00103 | null {
  const lines = value.trim().split(/\r?\n/);
  if (lines[0]?.trim().toLowerCase() !== "/job" || lines.length < 7) return null;
  const headers = [
    ["environment", "DEV"],
    ["target", "GPT02"],
    ["mode", "TEST_ONLY"],
    ["batchid", B00103_BATCH_ID.toUpperCase()],
    ["jobkey", B00103_JOB_KEY],
  ] as const;
  for (let i = 0; i < headers.length; i++) {
    const expected = headers[i]!;
    const match = /^([A-Za-z]+):\s*(\S+)\s*$/.exec(lines[i + 1]?.trim() ?? "");
    if (!match || match[1]!.toLowerCase() !== expected[0] ||
        match[2]!.toUpperCase() !== expected[1]) return null;
  }
  const instruction = lines.slice(6).join("\n").trim();
  if (instruction.length < 12 || instruction.length > 1900 ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/.test(instruction)) return null;
  if (/\b(?:bypass|disable\s+(?:the\s+)?guard|deploy\s+(?:to\s+)?prod|promote\s+prod|enable\s+production)\b/i.test(instruction) ||
      /^(?:environment|target|mode|batchid|jobkey):/im.test(instruction)) return null;
  return {
    accountAlias: "GPT02",
    jobAlias: B00103_JOB_KEY,
    instruction: "CST-DEV ONLY / Batch " + B00103_BATCH_ID +
      " / " + B00103_JOB_KEY + " / TEST_ONLY. " + instruction,
  };
}

/** Stable event across retries. Different text is rejected by the existing
 * queueDevBrowserWake exact command reconciliation instead of silently
 * launching a second job. This function never queries or modifies state. */
export function b00103StableEventId(): string {
  return createHash("sha256").update(
    "CST-DEV/BATCH-001/B001-03/one-dispatch/v1|" + B00103_BATCH_ID,
  ).digest("hex");
}
