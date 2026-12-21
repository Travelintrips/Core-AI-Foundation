/** Exact-purpose JOB-08 admission. No generic dispatcher authority. */
export const JOB08_PURPOSE = "master483-job08-v1";
export const JOB08_DEV_HOST = "dev.cstlogistic.co.id";
export const JOB08_DEV_PROJECT = "xssrfshdrtdfupgqwfdw";
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const JOB08_INTENT = "ADMIT_EXACTLY_ONE_JOB08_DEV_NO_MODEL";

type Env = Record<string, string | undefined>;
export function exactDevDatabaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    const user = decodeURIComponent(url.username);
    return ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.pathname === "/postgres" && url.hash === "" &&
      (url.search === "" || url.search === "?sslmode=require" || url.search === "?sslmode=verify-full") &&
      ((url.hostname === "aws-1-ap-southeast-2.pooler.supabase.com" && url.port === "6543" &&
        user === "aicore_dev_runtime." + JOB08_DEV_PROJECT) ||
       (url.hostname === "db." + JOB08_DEV_PROJECT + ".supabase.co" && url.port === "5432" &&
        user === "aicore_dev_runtime"));
  } catch { return false; }
}

export function exactJob08Scope(env: Env, buildSha: string, host: string, dbUrl: string, nowMs = Date.now()) {
  const jobId = env.JOB08_CORE_EXPECTED_JOB_ID ?? "";
  const sha = env.JOB08_CORE_REVIEWED_SHA ?? "";
  const expiry = env.JOB08_CORE_ACTIVATION_EXPIRES_AT ?? "";
  const expiryMs = Date.parse(expiry);
  if (!Number.isFinite(expiryMs) || new Date(expiryMs).toISOString() !== expiry ||
      !Number.isFinite(nowMs) || expiryMs <= nowMs || expiryMs - nowMs > 900_000) return null;
  if (env.APP_ENV !== "development" || env.NODE_ENV !== "development" ||
    env.JOB08_CORE_ADMISSION_ENABLED !== "true" || env.AI_DEV_SAFE_WORKERS_ENABLED !== "false" ||
    env.AI_DISPATCHER_ENABLED !== "false" || env.AI_PRODUCTION_WORKERS_ALLOWED !== "false" || env.B00106_REVIEWER_ISSUANCE_ENABLED !== "false" ||
    env.SUPABASE_PROD_DATABASE_URL ||
    env.SUPABASE_URL_DEV !== "https://" + JOB08_DEV_PROJECT + ".supabase.co" ||
    host !== JOB08_DEV_HOST || !UUID.test(jobId) || !SHA.test(sha) ||
    sha !== buildSha || !exactDevDatabaseUrl(dbUrl)) return null;
  return { jobId, sha };
}

export function exactJob08Intent(input: unknown, jobId: string): input is {
  jobId: string; intent: typeof JOB08_INTENT; ownerApprovalRef: string;
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const b = input as Record<string, unknown>;
  return Object.keys(b).sort().join(",") === "intent,jobId,ownerApprovalRef" &&
    b.jobId === jobId && b.intent === JOB08_INTENT &&
    typeof b.ownerApprovalRef === "string" && /^[a-f0-9]{64}$/.test(b.ownerApprovalRef);
}
