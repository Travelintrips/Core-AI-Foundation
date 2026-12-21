/** Scope-limited same-origin Owner form. No browser transfer of Hub reference or session token. */
import { createHmac, timingSafeEqual } from "node:crypto";
const JOB08_INTENT = "ADMIT_EXACTLY_ONE_JOB08_DEV_NO_MODEL";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
export const JOB08_CORE_APPROVAL_PATH = "/api/ai/agent-runtime/dev/job08-onejob/approval";
export const JOB08_HUB_LINK = "https://dev-ai-task.cstlogistic.co.id/job08-approval";
export function ownerFormToken(secret: string, session: string, jobId: string, sha: string): string {
  if (secret.length < 32 || !session || !UUID.test(jobId) || !SHA.test(sha)) throw Error("invalid scope");
  return createHmac("sha256", secret).update(JSON.stringify(["job08-owner-form-v1", session, jobId, sha])).digest("hex");
}
export function validOwnerForm(body: unknown, jobId: string, expectedCsrf: string): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body) || !DIGEST.test(expectedCsrf)) return false;
  const b = body as Record<string, unknown>;
  return Object.keys(b).sort().join(",") === "csrf,intent,jobId" &&
    UUID.test(jobId) && b.jobId === jobId && b.intent === JOB08_INTENT &&
    typeof b.csrf === "string" && DIGEST.test(b.csrf) &&
    timingSafeEqual(Buffer.from(b.csrf, "hex"), Buffer.from(expectedCsrf, "hex"));
}
type View = "approve" | "committed" | "hold";
export function ownerApprovalHtml(view: View, jobId?: string, csrf?: string): string {
  if (view === "approve" && (!jobId || !UUID.test(jobId) || !csrf || !DIGEST.test(csrf))) throw Error("invalid approval page data");
  const content = view === "approve" ?
    '<p>Setujui tepat satu pekerjaan sintetis DEV. Tidak memakai model, worker global, atau PROD.</p><p>ID pekerjaan: <code>'+jobId+'</code></p>'+
    '<form method="post" action="'+JOB08_CORE_APPROVAL_PATH+'"><input type="hidden" name="jobId" value="'+jobId+
    '"><input type="hidden" name="intent" value="'+JOB08_INTENT+'"><input type="hidden" name="csrf" value="'+csrf+
    '"><button type="submit">Setujui satu pekerjaan DEV</button></form>' :
    view === "committed" ? '<p>Penugasan Core tersimpan. Ini belum final ACK; tunggu verifikasi hasil di AI Task.</p>' :
    '<p>HOLD: sesi Owner, reservasi, atau bukti belum memenuhi syarat. Jangan kirim ulang sebelum membaca status.</p>';
  return '<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Persetujuan JOB-08 DEV</title><main><h1>JOB-08 DEV</h1>'+content+
    '<p><a href="'+JOB08_HUB_LINK+'">Kembali ke AI Task DEV</a></p><p><a href="https://dev.cstlogistic.co.id/">Buka AI Core DEV</a></p></main></html>';
}
