// Candidate for isolated DEV only. No active deployment or global dispatcher is enabled.
type Env = NodeJS.ProcessEnv;
type Job = { id: number; jobType: string; jobCode: string | null; payloadJson: unknown };
type Binding = { jobId: number; workerId: number };
type Consume = (binding: Binding & { attempt: string }) => Promise<unknown>;
function positiveInt(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]{0,9}$/.test(value)) throw new Error("SOP_READ_QA_SCOPE_INVALID");
  const n = Number(value);
  if (n > 2147483647) throw new Error("SOP_READ_QA_SCOPE_INVALID");
  return n;
}
export function internalSopScope(env: Env = process.env): Binding | null {
  if (env.CST_SOP_INTERNAL_QA === undefined || env.CST_SOP_INTERNAL_QA === "0") return null;
  if (env.CST_SOP_INTERNAL_QA !== "1" || env.APP_ENV !== "development" ||
      env.NODE_ENV === "production" || env.AI_DEV_SAFE_WORKERS_ENABLED !== "false" ||
      env.AI_DISPATCHER_ENABLED !== "false") throw new Error("SOP_READ_QA_ENV_DENIED");
  return { jobId: positiveInt(env.CST_SOP_INTERNAL_QA_JOB_ID),
    workerId: positiveInt(env.CST_SOP_INTERNAL_QA_WORKER_ID) };
}
export async function requireInternalSopRead(job: Job, workerId: number, consume: Consume,
    env: Env = process.env): Promise<void> {
  const scope = internalSopScope(env);
  if (!scope) return;
  const p = job.payloadJson as Record<string, unknown> | null;
  const attempt = p?._sopReadAttemptId;
  if (job.id !== scope.jobId || workerId !== scope.workerId || job.jobType !== "noop" ||
      job.jobCode !== "SOP-READ-INTERNAL-QA" || p?._devSmoke !== true ||
      p?._claimedByWorkerId !== workerId || typeof attempt !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attempt))
    throw new Error("SOP_READ_QA_ATTEMPT_DENIED");
  // No caller-supplied receipt, SOP version, fingerprint or claimed PASS.
  // The independent database authority must consume the current attempt once.
  if (await consume({ ...scope, attempt }) !== true) throw new Error("SOP_READ_QA_AUTHORITY_DENIED");
}
