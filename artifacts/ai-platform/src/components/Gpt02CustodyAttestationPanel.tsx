import { useEffect, useRef, useState } from "react";
import { useInternalAuth } from "@/hooks/use-internal-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const DEV_ORIGIN = "https://dev.cstlogistic.co.id";
const SERVICE = "openclaw-vps-dev-consumer";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BINDING = /^[a-f0-9]{64}$/;
const TARGET = {
  audience: "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
  project: "xssrfshdrtdfupgqwfdw",
  scope: "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
  principal: "openclaw-vps-main",
  service: SERVICE,
  issuer: "CST_DEV_AGENT_CREDENTIAL_ADMIN",
} as const;

export type Gpt02CustodyCredential = {
  id: string;
  name: string;
  scopes: string[];
  isActive: boolean;
};

type PublicEnvelope = {
  receipt: typeof TARGET & {
    credentialId: string;
    credentialBinding: string;
    nonce: string;
    notBefore: number;
    expiresAt: number;
  };
  signature: string;
};

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key));
}

// This is a response-shape check for displaying public evidence. The server
// verifies the signing key; the custody verifier still authenticates the proof.
function publicEnvelope(value: unknown, id: string, binding: string): PublicEnvelope | null {
  if (!exactObject(value, ["receipt", "signature"]) ||
      typeof value.signature !== "string" || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(value.signature)) return null;
  const receipt = value.receipt;
  if (!exactObject(receipt, [...Object.keys(TARGET), "credentialId", "credentialBinding", "nonce", "notBefore", "expiresAt"]) ||
      Object.entries(TARGET).some(([key, expected]) => receipt[key] !== expected) ||
      receipt.credentialId !== id || receipt.credentialBinding !== binding ||
      typeof receipt.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(receipt.nonce) ||
      typeof receipt.notBefore !== "number" || !Number.isSafeInteger(receipt.notBefore) || receipt.notBefore < 0 ||
      typeof receipt.expiresAt !== "number" || !Number.isSafeInteger(receipt.expiresAt) ||
      receipt.expiresAt <= receipt.notBefore || receipt.expiresAt - receipt.notBefore > 60 * 60 * 1000 ||
      receipt.expiresAt <= Date.now()) return null;
  return value as PublicEnvelope;
}

type CanonicalReady = {
  state: "READY";
  nonce: string;
  digest: string;
  ackVerifiedAt: number;
  expiresAt: number;
  readerE2eVerified: false;
  signingPermitted: false;
  dispatchPermitted: false;
};
type CanonicalIntent = {
  state: "AUTHORIZED";
  intentId: string;
  expiresAt: number;
  readerE2eVerified: false;
  signingPermitted: false;
  dispatchPermitted: false;
};

function canonicalReadyResponse(value: unknown): CanonicalReady | null {
  const now = Date.now();
  if (!exactObject(value, ["state", "nonce", "digest", "ackVerifiedAt", "expiresAt",
    "readerE2eVerified", "signingPermitted", "dispatchPermitted"]) ||
    value.state !== "READY" || typeof value.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.nonce) ||
    typeof value.digest !== "string" || !BINDING.test(value.digest) ||
    typeof value.ackVerifiedAt !== "number" || !Number.isSafeInteger(value.ackVerifiedAt) ||
    value.ackVerifiedAt < 0 || value.ackVerifiedAt > now || now - value.ackVerifiedAt > 60_000 ||
    typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= now || value.expiresAt > value.ackVerifiedAt + 60_000 ||
    value.readerE2eVerified !== false || value.signingPermitted !== false || value.dispatchPermitted !== false) return null;
  return value as CanonicalReady;
}

function canonicalIntentResponse(value: unknown): CanonicalIntent | null {
  // The exact proof may receive a newer independent ACK between the explicit
  // readiness check and authorization. The server fixes this intent's expiry;
  // it must remain bounded, but need not equal the earlier READY deadline.
  const now = Date.now();
  if (!exactObject(value, ["state", "intentId", "expiresAt", "readerE2eVerified", "signingPermitted", "dispatchPermitted"]) ||
    value.state !== "AUTHORIZED" || typeof value.intentId !== "string" || !UUID.test(value.intentId) ||
    typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= now || value.expiresAt > now + 60_000 ||
    value.readerE2eVerified !== false || value.signingPermitted !== false || value.dispatchPermitted !== false) return null;
  return value as CanonicalIntent;
}

function canonicalResponseHeaders(response: Response): boolean {
  return /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") &&
    response.headers.get("cache-control")?.split(",").some((value) => value.trim().toLowerCase() === "no-store") === true;
}

function canonicalFailure(status: number): string {
  if (status === 401) return "Sesi Owner tidak berlaku. Masuk kembali melalui login internal.";
  if (status === 403) return "Pemasangan canonical memerlukan sesi Owner internal yang aktif.";
  if (status === 404) return "Pemasangan canonical belum diaktifkan di Core DEV.";
  if (status === 409) return "Bukti atau readback belum siap, sudah berubah, kedaluwarsa, atau sudah digunakan. Periksa status sebelum melanjutkan.";
  return "Pemasangan canonical belum tersedia. Periksa kesiapan layanan sebelum melanjutkan.";
}

function issuanceFailure(status: number): string {
  if (status === 401) return "Sesi Owner tidak berlaku. Masuk kembali melalui login internal.";
  if (status === 403) return "Penerbitan ditolak. Diperlukan sesi Owner internal yang aktif di Core DEV.";
  if (status === 409) return "Kredensial atau binding sudah berubah atau kedaluwarsa. Ambil binding publik terbaru sebelum mencoba lagi.";
  if (status === 404) return "Penerbit custody belum diaktifkan di Core DEV.";
  return `Bukti custody belum tersedia (HTTP ${status}). Periksa kesiapan penerbit sebelum mencoba lagi.`;
}

export function Gpt02CustodyAttestationPanel({ credentials, credentialsReady }: {
  credentials: readonly Gpt02CustodyCredential[];
  credentialsReady: boolean;
}) {
  const { user, loading: sessionLoading } = useInternalAuth();
  const [binding, setBinding] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ ownerId: number; envelope: PublicEnvelope; automatic: boolean } | null>(null);
  const [handoffStatus, setHandoffStatus] = useState("");
  const [canonicalReady, setCanonicalReady] = useState<{ scope: string; value: CanonicalReady } | null>(null);
  const [canonicalIntent, setCanonicalIntent] = useState<{ scope: string; value: CanonicalIntent } | null>(null);
  const [canonicalStatus, setCanonicalStatus] = useState("");
  const [canonicalError, setCanonicalError] = useState("");
  const [canonicalUncertain, setCanonicalUncertain] = useState(false);
  const [canonicalBusy, setCanonicalBusy] = useState(false);
  const canonicalGeneration = useRef(0);
  const inFlight = useRef(false);
  const owner = !sessionLoading && user?.role === "owner" && user.accountType === "internal" &&
    user.status === "active" && user.mustChangePassword === false;
  const isDev = window.location.origin === DEV_ORIGIN;
  const candidates = credentials.filter((item) => item && item.name === SERVICE && item.isActive === true &&
    typeof item.id === "string" && UUID.test(item.id) && Array.isArray(item.scopes) &&
    (item.scopes.includes("agent:presence") || item.scopes.includes("*")));
  const credential = candidates.length === 1 ? candidates[0] : undefined;
  const expectedBinding = binding.trim();
  const canIssue = owner && isDev && credentialsReady && !!credential && BINDING.test(expectedBinding);
  const envelope = owner && isDev && result !== null && result.ownerId === user?.id &&
    result.envelope.receipt.credentialId === credential?.id &&
    result.envelope.receipt.credentialBinding === expectedBinding ? result.envelope : null;

  const canonicalScope = canIssue && user && credential ? `${user.id}|${credential.id}|${expectedBinding}` : "";
  const ready = canonicalReady?.scope === canonicalScope ? canonicalReady.value : null;
  const intent = canonicalIntent?.scope === canonicalScope ? canonicalIntent.value : null;

  function clearCanonical() {
    canonicalGeneration.current += 1;
    setCanonicalReady(null);
    setCanonicalIntent(null);
    setCanonicalStatus("");
    setCanonicalError("");
    setCanonicalUncertain(false);
  }

  useEffect(() => {
    clearCanonical();
    return () => { canonicalGeneration.current += 1; };
  }, [canonicalScope]);

  // Expiry updates local controls only. It never polls, issues, or publishes.
  useEffect(() => {
    if (!ready) return;
    const generation = canonicalGeneration.current;
    const timer = window.setTimeout(() => {
      if (generation !== canonicalGeneration.current) return;
      setCanonicalReady(null);
      setCanonicalStatus("Kesiapan pemasangan kedaluwarsa. Periksa kembali sebelum memberi izin.");
    }, Math.max(0, ready.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [ready]);

  async function checkCanonicalReadiness() {
    if (!canIssue || !credential || !canonicalScope || inFlight.current || canonicalUncertain || intent) return;
    clearCanonical();
    const generation = canonicalGeneration.current;
    const scope = canonicalScope;
    inFlight.current = true;
    setBusy(true);
    setCanonicalBusy(true);
    try {
      const response = await fetch(`/api/ai/agent-runtime/credentials/${credential.id}/canonical-publication/ready?expectedCredentialBinding=${encodeURIComponent(expectedBinding)}`, {
        method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
      });
      if (generation !== canonicalGeneration.current) return;
      if (response.status !== 200) { setCanonicalError(canonicalFailure(response.status)); return; }
      if (!canonicalResponseHeaders(response)) {
        setCanonicalError("Respons kesiapan canonical tidak sesuai kontrak. Izin belum tersedia."); return;
      }
      const value = canonicalReadyResponse(await response.json());
      if (generation !== canonicalGeneration.current) return;
      if (!value) { setCanonicalError("Respons kesiapan canonical tidak sesuai kontrak. Izin belum tersedia."); return; }
      setCanonicalReady({ scope, value });
      setCanonicalStatus("Bukti dan readback siap untuk izin pemasangan sekali pakai.");
    } catch {
      if (generation === canonicalGeneration.current) setCanonicalError("Kesiapan pemasangan belum dapat dipastikan. Tidak ada izin yang dikirim.");
    } finally {
      inFlight.current = false;
      setBusy(false);
      setCanonicalBusy(false);
    }
  }

  async function authorizeCanonicalPublication() {
    if (!canIssue || !credential || !canonicalScope || !ready || inFlight.current || canonicalUncertain || intent) return;
    if (!canonicalReadyResponse(ready)) {
      setCanonicalReady(null);
      setCanonicalStatus("Kesiapan pemasangan kedaluwarsa. Periksa kembali sebelum memberi izin.");
      return;
    }
    const generation = canonicalGeneration.current;
    const scope = canonicalScope;
    inFlight.current = true;
    setBusy(true);
    setCanonicalBusy(true);
    setCanonicalReady(null);
    setCanonicalError("");
    setCanonicalStatus("Mencatat izin pemasangan…");
    try {
      const response = await fetch(`/api/ai/agent-runtime/credentials/${credential.id}/canonical-publication/intent`, {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedCredentialBinding: expectedBinding, nonce: ready.nonce,
          digest: ready.digest, action: "PUBLISH_CANONICAL_WORKER_ATTESTATION" }),
      });
      if (generation !== canonicalGeneration.current) return;
      if (response.status !== 201) {
        setCanonicalStatus("");
        setCanonicalError(canonicalFailure(response.status));
        setCanonicalUncertain(true);
        return;
      }
      if (!canonicalResponseHeaders(response)) throw new Error("CANONICAL_RESPONSE_INVALID");
      const value = canonicalIntentResponse(await response.json());
      if (generation !== canonicalGeneration.current) return;
      if (!value) throw new Error("CANONICAL_RESPONSE_INVALID");
      setCanonicalIntent({ scope, value });
      setCanonicalStatus("Izin pemasangan tercatat. Pemasangan dan verifikasi DBA serta Reader E2E masih menunggu.");
    } catch {
      if (generation === canonicalGeneration.current) {
        setCanonicalStatus("");
        setCanonicalError("Hasil izin pemasangan belum dapat dipastikan. Periksa audit sebelum mencoba lagi.");
        setCanonicalUncertain(true);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
      setCanonicalBusy(false);
    }
  }

  async function issue(automatic = false) {
    if (!canIssue || !credential || !user || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setResult(null);
    setHandoffStatus("");
    clearCanonical();
    try {
      const response = await fetch(`/api/ai/agent-runtime/credentials/${credential.id}/custody-attestation`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedCredentialBinding: expectedBinding, ...(automatic ? { delivery: "publisher_handoff" } : {}) }),
      });
      if (response.status !== 201) {
        setError(automatic && response.status === 404 ? "Pengiriman otomatis DEV belum diaktifkan." : automatic && response.status === 409 ? "Handoff belum siap atau masih menunggu readback. Jangan terbitkan ulang." : issuanceFailure(response.status));
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
          !response.headers.get("cache-control")?.split(",").some((value) => value.trim().toLowerCase() === "no-store")) {
        setError("Respons penerbit tidak sesuai kontrak bukti publik. Tidak ada berkas yang ditampilkan.");
        return;
      }
      const proof = publicEnvelope(await response.json(), credential.id, expectedBinding);
      if (!proof) {
        setError("Respons penerbit tidak sesuai kontrak bukti publik. Tidak ada berkas yang ditampilkan.");
        return;
      }
      if (automatic && response.headers.get("X-GPT02-Custody-Handoff") !== "pending_runtime_readback") {
        setError("Status handoff tidak terkonfirmasi. Jangan terbitkan ulang sebelum pemeriksaan.");
        return;
      }
      setResult({ ownerId: user.id, envelope: proof, automatic });
      if (automatic) setHandoffStatus("Handoff tercatat; menunggu readback runtime. Belum PASS.");
    } catch {
      setError("Hasil penerbitan belum dapat dipastikan. Periksa audit penerbit sebelum mengirim ulang.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function checkHandoff() {
    if (!owner || !isDev || !credential || !credentialsReady || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const response = await fetch(`/api/ai/agent-runtime/credentials/${credential.id}/custody-attestation/handoff`, {
        credentials: "same-origin", cache: "no-store", redirect: "error",
      });
      if (!response.ok) throw new Error("HANDOFF_STATUS_UNAVAILABLE");
      const body = await response.json();
      if (body?.readerE2eVerified !== false || body?.dispatchPermitted !== false || body?.enabled !== true ||
          !body?.status || !Number.isSafeInteger(body.status.expiresAt) || body.status.expiresAt <= Date.now() ||
          (envelope && result?.automatic && (body.status.nonce !== envelope.receipt.nonce ||
           body.status.expiresAt !== envelope.receipt.expiresAt))) {
        setHandoffStatus("Status handoff tidak tersedia atau kedaluwarsa. Belum PASS.");
      } else if (body.status.state === "ISSUANCE_PENDING_OR_UNCERTAIN") {
        setHandoffStatus("Hasil penerbitan belum pasti. Jangan terbitkan ulang.");
      } else if (body.status.state === "RUNTIME_READBACK_VERIFIED" && Number.isSafeInteger(body.status.verifiedAt) &&
                 typeof body.status.nonce === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.status.nonce) &&
                 body.status.verifiedAt <= Date.now() && Date.now() - body.status.verifiedAt <= 60_000 &&
                 body.status.verifiedAt < body.status.expiresAt &&
                 (!envelope || body.status.verifiedAt >= envelope.receipt.notBefore)) {
        setHandoffStatus("Readback runtime terakhir terverifikasi. DBA, Reader E2E dan dispatch tetap terpisah.");
      } else if (body.status.state === "RUNTIME_READBACK_LOST" || body.status.state === "RUNTIME_READBACK_STALE") {
        setHandoffStatus("Readback tidak lagi terverifikasi. Hentikan percobaan ulang; belum PASS.");
      } else {
        setHandoffStatus("Menunggu readback runtime. Belum PASS.");
      }
    } catch {
      setHandoffStatus("Status handoff belum dapat dipastikan. Jangan terbitkan ulang.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function download() {
    if (!envelope || busy) return;
    let url: string | undefined;
    try {
      url = URL.createObjectURL(new Blob([JSON.stringify(envelope, null, 2) + "\n"], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "worker-attestation.json";
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
    } catch {
      setError("Unduhan belum berhasil. Bukti publik tetap tersedia di bawah untuk disimpan.");
    } finally {
      if (url) {
        const downloadUrl = url;
        window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
      }
    }
  }

  return (
    <section aria-labelledby="gpt02-custody-heading" className="space-y-3 rounded-md border p-4">
      <h3 id="gpt02-custody-heading" className="text-sm font-semibold">Bukti custody worker GPT02 — DEV</h3>
      {!owner ? (
        <p role="status" className="text-sm text-muted-foreground">
          {sessionLoading ? "Memeriksa sesi internal…" : "Masuk sebagai Owner internal yang aktif untuk menerbitkan bukti custody. Akun admin tidak memiliki izin ini."}
        </p>
      ) : !isDev ? (
        <p role="status" className="text-sm text-muted-foreground">Penerbitan tersedia di https://dev.cstlogistic.co.id.</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Terbitkan bukti publik untuk {SERVICE} dengan sesi Owner saat ini.
            Gunakan binding publik dari permintaan attestation worker yang terbaru.
          </p>
          <p className="break-all text-sm">
            Kredensial: {credentialsReady && credential ? credential.id : "Belum tersedia. Muat ulang daftar kredensial aktif."}
          </p>
          <div className="space-y-2">
            <Label htmlFor="gpt02-custody-binding">Binding kredensial publik (64 karakter heksadesimal)</Label>
            <Input id="gpt02-custody-binding" value={binding} maxLength={64} autoComplete="off" spellCheck={false}
              disabled={busy || !credentialsReady || !credential}
              aria-describedby="gpt02-custody-binding-help"
              onChange={(event) => { setBinding(event.target.value); setResult(null); setError(""); setHandoffStatus(""); clearCanonical(); }} />
            <p id="gpt02-custody-binding-help" className="text-xs text-muted-foreground">
              Tempel nilai credentialBinding dari paket unsigned worker.
            </p>
          </div>
          <Button type="button" disabled={!canIssue || busy} onClick={() => void issue()}>
            {busy && !canonicalBusy ? "Menerbitkan bukti…" : "Terbitkan bukti custody worker"}
          </Button>
          <Button type="button" disabled={!canIssue || busy} onClick={() => void issue(true)}>
            Terbitkan &amp; kirim otomatis (DEV pilot)
          </Button>
          <p className="text-xs text-muted-foreground">Pilot hanya berjalan setelah diaktifkan di DEV. Satu klik meminta penerbitan dan pengiriman bukti; tidak mengaktifkan reader, DBA, atau dispatch.</p>
          <Button type="button" variant="outline" disabled={busy || !credentialsReady || !credential} onClick={() => void checkHandoff()}>
            Periksa status handoff terakhir
          </Button>
          {handoffStatus && !result?.automatic && <p role="status">{handoffStatus}</p>}
          <div className="space-y-2 rounded-md border p-3" aria-labelledby="gpt02-canonical-heading">
            <h4 id="gpt02-canonical-heading" className="text-sm font-semibold">Pemasangan bukti canonical</h4>
            <p className="text-xs text-muted-foreground">Periksa bukti dan readback, lalu berikan izin pemasangan sekali pakai. DBA dan Reader E2E tetap memerlukan verifikasi.</p>
            <Button type="button" variant="outline" disabled={!canIssue || busy || canonicalUncertain || !!intent}
              onClick={() => void checkCanonicalReadiness()}>Periksa kesiapan pemasangan</Button>
            {ready && <Button type="button" disabled={busy} onClick={() => void authorizeCanonicalPublication()}>
              Izinkan pemasangan bukti canonical
            </Button>}
            {canonicalStatus && <p role="status" className="text-sm">{canonicalStatus}</p>}
            {intent && <p className="text-xs text-muted-foreground">Izin {intent.intentId} berlaku sampai {new Date(intent.expiresAt).toLocaleString()}.</p>}
            {canonicalError && <p role="alert" className="text-sm text-destructive">{canonicalError}</p>}
          </div>
          {envelope && (
            <div className="space-y-3 rounded-md border p-3">
              <div role="status" className="space-y-1 text-sm">
                <p>Bukti publik diterbitkan. Berlaku sampai {new Date(envelope.receipt.expiresAt).toLocaleString()}.</p>
                <p>Verifikasi reader E2E masih belum dilakukan. Pemasangan bukti dan verifikasi DBA merupakan langkah terpisah.</p>
              </div>
              {result?.automatic && <div className="space-y-2">
                <p role="status">{handoffStatus}</p>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void checkHandoff()}>Periksa readback handoff</Button>
              </div>}
              <Button type="button" variant="outline" disabled={busy} onClick={download}>Unduh bukti publik JSON</Button>
              <details>
                <summary className="cursor-pointer text-sm">Lihat bukti publik JSON</summary>
                <pre aria-label="Bukti custody publik JSON" className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(envelope, null, 2)}</pre>
              </details>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </>
      )}
    </section>
  );
}
