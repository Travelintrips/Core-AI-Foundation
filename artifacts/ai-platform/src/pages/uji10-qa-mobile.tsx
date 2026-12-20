import { useEffect, useState } from "react";
import { Redirect } from "wouter";
import { useInternalAuth } from "@/hooks/use-internal-auth";
import Login from "@/pages/login";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const API = "/api/ai/agent-runtime/credentials/uji10-qa";
const DEV_HOST = "dev.cstlogistic.co.id";
type Readiness = { ready: boolean; grant: string; approvalExpiresAt: string | null; maxRequests: number; leaseMinutes: number };
const grant = "uji10-483-20261220";
const retestGrant = "uji10-483-13-retest-20261220";
const observerRetestGrant = "uji10-483-13-observer-retest-20261220";

const teamGrant = "uji10-483-team-pilot-20261221";
const teamResumeGrant = "uji10-483-team-resume-20261221";

export default function Uji10QaMobileApproval() {
  const { user, loading } = useInternalAuth();
  const owner = user?.role === "owner" && user.accountType === "internal" && user.status === "active" && !user.mustChangePassword;
  const [ready, setReady] = useState<Readiness | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [approved, setApproved] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [revoked, setRevoked] = useState(false);

  useEffect(() => {
    if (!owner || window.location.hostname !== DEV_HOST) return;
    let mounted = true;
    fetch(API + "/vps/status", { credentials: "same-origin", cache: "no-store" })
      .then(async res => {
        if (!res.ok) throw Error("status");
        return await res.json() as Readiness;
      })
      .then(data => {
        if (mounted && ((data.grant === teamResumeGrant && data.maxRequests === 5) || ((data.grant === grant || data.grant === retestGrant || data.grant === observerRetestGrant || data.grant === teamGrant) && data.maxRequests === 6)) && data.leaseMinutes === 15) setReady(data);
      })
      .catch(() => { if (mounted) setMessage("Status VPS belum dapat diverifikasi. Jangan lanjutkan."); });
    return () => { mounted = false; };
  }, [owner]);

  async function approve() {
    if (!owner || !ready?.ready || busy || approved || unconfirmed || revoked) return;
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(API + (ready.grant === teamResumeGrant ? "/vps/team-resume/approve" : ready.grant === teamGrant ? "/vps/team/approve" : ready.grant === observerRetestGrant ? "/vps/observer-retest/approve" : ready.grant === retestGrant ? "/vps/retest/approve" : "/vps/approve"), {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (res.status === 201) {
        const data = await res.json();
        if (data.grant !== ready.grant || typeof data.expiresAt !== "string") throw Error("receipt");
        setApproved(true);
        setMessage("Persetujuan tercatat. VPS dapat melanjutkan pengujian khusus DEV hingga 15 menit.");
      } else {
        setUnconfirmed(true);
        setMessage(res.status === 409 ? "Grant satu kali sudah pernah diterbitkan. Jangan ulangi; tunggu verifikasi VPS." :
          "Persetujuan belum dapat dikonfirmasi. Tunggu verifikasi sebelum mencoba lagi.");
      }
    } catch {
      setUnconfirmed(true);
      setMessage("Respons persetujuan tidak terkonfirmasi. Jangan ulangi; tunggu verifikasi.");
    } finally { setBusy(false); }
  }

  async function revoke() {
    if (!owner || busy || revoked) return;
    setBusy(true);
    try {
      const res = await fetch(API + (ready?.grant === teamResumeGrant ? "/team-resume/revoke" : ready?.grant === teamGrant ? "/team/revoke" : ready?.grant === observerRetestGrant ? "/observer-retest/revoke" : ready?.grant === retestGrant ? "/retest/revoke" : "/revoke"), {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!res.ok) throw Error("revoke");
      setRevoked(true);
      setMessage("Hak akses QA telah dicabut. Grant tidak dapat diterbitkan ulang.");
    } catch { setMessage("Pencabutan belum terkonfirmasi; akses tetap tunduk pada batas 15 menit."); }
    finally { setBusy(false); }
  }

  if (window.location.hostname !== DEV_HOST) return <p>Halaman hanya tersedia pada DEV.</p>;
  if (loading) return <p className="p-6 text-center">Memeriksa sesi Owner…</p>;
  if (!user) return <Login />;
  if (user.mustChangePassword) return <Redirect to="/change-password" />;
  if (!owner) return <p className="p-6 text-center">Akses hanya untuk Owner aktif.</p>;

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/40 px-4 py-8">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Persetujuan UJI-10 DEV</CardTitle>
          <CardDescription>{ready?.grant === teamResumeGrant ? "Lanjutkan hanya 4 penugasan Team A–D dan 1 review Leader. Rencana sebelumnya dipertahankan; sebelas principal lama tetap dicabut." : ready?.grant === teamGrant ? "Pilot #483: satu Team Leader dan empat agent QA terpisah, hanya koordinasi baca-saja; enam principal lama tetap dicabut." : ready?.grant === observerRetestGrant ? "Uji nomor 13 dengan observer baru: hanya satu penugasan sintetis. Empat principal lama tetap dicabut." : ready?.grant === retestGrant ? "Uji ulang khusus nomor 13: satu penugasan sintetis. Grant lama tetap dicabut." : "Izinkan OpenClaw di VPS menjalankan satu pengujian sintetis yang terisolasi."}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-4"><dt>Lingkungan</dt><dd className="font-medium">CST-DEV</dd></div>
            <div className="flex justify-between gap-4"><dt>Batas permintaan</dt><dd>{ready?.grant === teamResumeGrant ? "5 (1 + 1 + 1 + 1 + 1)" : ready?.grant === teamGrant ? "6 (2 + 1 + 1 + 1 + 1)" : "6 (4 + 2)"}</dd></div>
            <div className="flex justify-between gap-4"><dt>Masa akses</dt><dd>15 menit</dd></div>
            <div className="flex justify-between gap-4"><dt>B001-06 / worker global</dt><dd>HOLD / OFF</dd></div>
            <div className="flex justify-between gap-4"><dt>PROD</dt><dd>Tidak diubah</dd></div>
          </dl>
          {message && <p role="status" aria-live="polite" className="text-sm">{message}</p>}
          {(!ready?.ready && !message) && <p role="status" className="text-sm text-muted-foreground">{ready ? "Persiapan VPS belum aktif atau telah kedaluwarsa." : "Memeriksa kesiapan VPS…"}</p>}
          <Button className="h-12 w-full" disabled={!ready?.ready || busy || approved || unconfirmed || revoked}
            onClick={approve} data-testid="button-uji10-vps-approve">
            {approved ? "Disetujui" : busy ? "Memproses…" : "Setujui pengujian DEV"}
          </Button>
          {(approved || unconfirmed) && !revoked && (
            <Button variant="outline" className="h-11 w-full" disabled={busy} onClick={revoke}>
              Hentikan akses QA
            </Button>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
