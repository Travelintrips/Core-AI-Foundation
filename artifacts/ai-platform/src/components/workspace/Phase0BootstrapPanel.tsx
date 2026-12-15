import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

const action = "REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP";
const purpose = "CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1";
const restricted = [
  "policyBOwnerApprovalRecorded", "policyBOtpRecorded", "canApplySchema",
  "canEnableLogin", "releaseAuthorized", "workerDispatchAuthorized", "prodAuthorized",
];
const hex64 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

type RequestBody = { explicitAction: typeof action };
type Challenge = { nonce: string; csrf: string; contextSha256: string };

// Unmounted candidate. A future authenticated host must bind one stable client per
// Super Admin session, enforce same-origin POST, omit cookies and never retry.
// Only the host handles authentication. The panel cannot grant any permission.
export interface Phase0Client {
  issue(body: RequestBody, signal: AbortSignal): Promise<unknown>;
  confirm(body: RequestBody & Challenge, headers: { "x-cst-owner-csrf": string },
          signal: AbortSignal): Promise<unknown>;
}

type View =
  | { step: "idle" | "requesting" | "confirming" | "unknown" }
  | { step: "denied"; message: string }
  | { step: "review"; deadline: number }
  | { step: "recorded"; receiptId: string; digest: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function scoped(data: Record<string, unknown>, confirmed: boolean) {
  return data.code === (confirmed ? "PHASE0_AUTHENTICATED_INTENT_RECORDED" : "PHASE0_CHALLENGE_ISSUED")
    && data.ownerAuthenticated === true && data.bootstrapIntentRecorded === confirmed
    && data.purpose === purpose && data.scope === "DEV_ONLY_NOLOGIN_SCHEMA"
    && restricted.every(key => Object.hasOwn(data, key) && data[key] === false);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

const idle: View = { step: "idle" };
const expired: View = { step: "denied", message: "Waktu konfirmasi habis. Mulai lagi untuk melanjutkan." };
const unavailable: View = { step: "denied", message: "Permintaan belum dapat diverifikasi. Periksa sesi Super Admin dan layanan DEV." };

export function Phase0BootstrapPanel({ client }: { client?: Phase0Client }) {
  const heading = useId();
  const [view, setView] = useState<View>(idle);
  const [checked, setChecked] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const challenge = useRef<Challenge | null>(null);

  useLayoutEffect(() => {
    setChecked(false);
    setView(idle);
    return () => {
      pending.current?.abort();
      pending.current = null;
      challenge.current = null;
    };
  }, [client]);

  useEffect(() => {
    if (view.step !== "requesting" && view.step !== "confirming") return;
    const op = pending.current;
    if (!op) return;
    const timer = setTimeout(() => {
      if (pending.current !== op) return;
      pending.current = null;
      op.abort();
      setView(view.step === "confirming" ? { step: "unknown" } : unavailable);
    }, 30_000);
    return () => clearTimeout(timer);
  }, [view]);

  useEffect(() => {
    if (view.step !== "review") return;
    const tick = () => {
      const left = view.deadline - Date.now();
      if (left <= 0 && challenge.current) {
        challenge.current = null;
        setView(expired);
      }
      setSeconds(Math.max(0, Math.ceil(left / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [view]);

  async function request() {
    if (!client || pending.current || challenge.current) return;
    const op = new AbortController();
    pending.current = op;
    setChecked(false);
    setView({ step: "requesting" });
    try {
      const data = record(await client.issue({ explicitAction: action }, op.signal));
      if (op.signal.aborted) return;
      if (data.code === "PHASE0_CURRENT_REVIEW_REQUIRED") {
        setView({ step: "denied", message: "Bukti review GitHub untuk versi ini belum memenuhi syarat." });
        return;
      }
      const { nonce, csrf, contextSha256, expiresAt } = data;
      const deadline = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
      const ttl = deadline - Date.now();
      if (!scoped(data, false) || !matches(nonce, /^[a-f0-9]{48}$/)
          || !matches(csrf, hex64) || !matches(contextSha256, hex64)
          || !Number.isFinite(deadline) || new Date(deadline).toISOString() !== expiresAt
          || ttl > 120_000) {
        setView(unavailable);
        return;
      }
      if (ttl <= 0) { setView(expired); return; }
      challenge.current = { nonce, csrf, contextSha256 };
      setSeconds(Math.ceil(ttl / 1000));
      setView({ step: "review", deadline });
    } catch {
      if (!op.signal.aborted) setView(unavailable);
    } finally {
      if (pending.current === op) pending.current = null;
    }
  }

  async function confirm() {
    const current = challenge.current;
    if (!client || pending.current || !current || !checked || view.step !== "review") return;
    challenge.current = null;
    if (Date.now() >= view.deadline) { setView(expired); return; }
    const op = new AbortController();
    pending.current = op;
    setView({ step: "confirming" });
    try {
      const data = record(await client.confirm({ ...current, explicitAction: action },
        { "x-cst-owner-csrf": current.csrf }, op.signal));
      if (op.signal.aborted) return;
      if (scoped(data, true) && matches(data.receiptId, uuid) && matches(data.payloadSha256, hex64)) {
        setView({ step: "recorded", receiptId: data.receiptId, digest: data.payloadSha256 });
      } else if (data.code === "PHASE0_REVIEW_REVOKED" && data.bootstrapIntentRecorded === false) {
        setView({ step: "denied", message: "Bukti review GitHub sudah tidak berlaku. Konfirmasi ditolak." });
      } else {
        setView({ step: "unknown" });
      }
    } catch {
      // A lost response may follow a durable write. Never offer a blind retry.
      if (!op.signal.aborted) setView({ step: "unknown" });
    } finally {
      if (pending.current === op) pending.current = null;
    }
  }

  return (
    <section aria-labelledby={heading} className="max-w-xl space-y-4 rounded-xl border bg-card p-5 text-sm text-card-foreground shadow-sm">
      <div className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">CST-DEV · Super Admin · #1947</p>
        <h2 id={heading} className="text-lg font-semibold">Permintaan awal skema NOLOGIN</h2>
        <p>Catat permintaan untuk menyiapkan skema DEV dengan peran yang tidak bisa login. Administrator database memerlukan otorisasi terpisah untuk menerapkannya.</p>
      </div>
      <p className="rounded-md bg-muted p-3">Konfirmasi ini tidak mengubah database, menyetujui Policy B, mengirim OTP, mengaktifkan worker, atau mengizinkan rilis DEV maupun PROD.</p>
      <div role="status">
        {!client ? "Panel belum aktif." : <>
          {view.step === "requesting" && "Memeriksa sesi dan bukti review…"}
          {view.step === "denied" && view.message}
          {view.step === "review" && "Periksa cakupan permintaan sebelum mengonfirmasi."}
          {view.step === "confirming" && "Menunggu bukti pencatatan…"}
          {view.step === "unknown" && "Hasil konfirmasi belum dapat dipastikan. Periksa catatan audit sebelum membuat permintaan baru."}
          {view.step === "recorded" && <>
            <p className="font-semibold">Permintaan awal tercatat.</p>
            <dl className="mt-2 space-y-1">
              <dt>ID bukti</dt><dd className="break-all font-mono text-xs">{view.receiptId}</dd>
              <dt>SHA-256 bukti</dt><dd className="break-all font-mono text-xs">{view.digest}</dd>
            </dl>
          </>}
        </>}
      </div>
      {client && (view.step === "idle" || view.step === "denied") &&
        <Button type="button" onClick={request}>Periksa permintaan</Button>}
      {client && view.step === "review" && (
        <div className="space-y-3">
          <p role="timer" className="font-medium tabular-nums">Sisa waktu {seconds} detik</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={checked} onChange={e => setChecked(e.target.checked)} />
            Saya meminta pencatatan khusus skema NOLOGIN di CST-DEV.
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => {
              challenge.current = null;
              setView(idle);
            }}>Batal</Button>
            <Button type="button" disabled={!checked} onClick={confirm}>Catat permintaan</Button>
          </div>
        </div>
      )}
    </section>
  );
}
