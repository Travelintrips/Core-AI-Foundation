import { useState } from "react";
import { useInternalAuth } from "@/hooks/use-internal-auth";
import Login from "@/pages/login";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const HOST = "dev.cstlogistic.co.id";
const API = "/api/ai/agent-runtime/dev/job08-onejob";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REF = /^[a-f0-9]{64}$/;

export default function Job08OwnerAdmission() {
  const { user, loading } = useInternalAuth();
  const [jobId, setJobId] = useState("");
  const [approvalRef, setApprovalRef] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [message, setMessage] = useState("");
  const owner = user?.role === "owner" && user.accountType === "internal" && user.status === "active" && !user.mustChangePassword;
  if (window.location.hostname !== HOST) return <p>Halaman hanya tersedia pada DEV.</p>;
  if (loading) return <p>Memuat sesi Owner…</p>;
  if (!user) return <Login />;
  if (!owner) return <p>Akses Owner internal diperlukan.</p>;
  async function admit() {
    if (!owner || window.location.hostname !== HOST || busy || submitted || !checked || !UUID.test(jobId) || !REF.test(approvalRef)) return;
    setBusy(true);
    setSubmitted(true);
    setMessage("");
    try {
      const response = await fetch(API + "/admit", {method:"POST", credentials:"same-origin", cache:"no-store",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({jobId, intent:"ADMIT_EXACTLY_ONE_JOB08_DEV_NO_MODEL", ownerApprovalRef:approvalRef})});
      if (!response.ok) {
        setMessage(response.status===401 ? "Sesi Owner perlu diperbarui. Periksa status sebelum mencoba lagi." : "Admission ditolak atau belum terkonfirmasi. Periksa status, jangan kirim ulang.");
        return;
      }
      const data = await response.json();
      if (data?.purpose==="master483-job08-v1" && data?.source && data?.genericDispatchPermitted===false)
        setMessage("Core admission diterima. Supervisor belum dijalankan; periksa bukti ledger.");
      else setMessage("Respons belum terverifikasi. Jangan ulangi admission.");
    } catch { setMessage("Hasil belum diketahui. Periksa status, jangan kirim ulang."); }
    finally { setApprovalRef(""); setBusy(false); }
  }
  async function check() {
    setBusy(true);
    try {
      const response=await fetch(API,{credentials:"same-origin",cache:"no-store"});
      if(!response.ok) { setMessage("Status belum tersedia ("+response.status+"). Pastikan sesi segar dan aktivasi DEV resmi; jangan resend otomatis."); return; }
      const data=await response.json();
      setMessage(data?.purpose==="master483-job08-v1" && data?.source ? "Ledger source ditemukan: "+String(data.source.source_state??"status tersedia") : "Status belum terverifikasi.");
    } catch {setMessage("Status tidak terbaca.");} finally {setBusy(false);}
  }
  return <main className="mx-auto max-w-lg p-4"><Card><CardHeader><CardTitle>JOB-08 — Core DEV</CardTitle></CardHeader><CardContent className="space-y-4">
    <p>Admit tepat satu job sintetis. Worker global dan model tetap OFF; tidak ada perubahan PROD.</p>
    <label className="block">Job ID<input className="block w-full border rounded p-2" value={jobId} disabled={submitted} onChange={e=>setJobId(e.target.value.trim())} autoComplete="off"/></label>
    <label className="block">Referensi persetujuan Hub<input className="block w-full border rounded p-2" type="password" value={approvalRef} disabled={submitted} autoComplete="off" onChange={e=>setApprovalRef(e.target.value.trim())}/></label>
    <label className="flex gap-2"><input type="checkbox" checked={checked} disabled={submitted} onChange={e=>setChecked(e.target.checked)}/>Saya menyetujui satu admission JOB-08 DEV tanpa model.</label>
    <Button disabled={busy||submitted||!checked||!UUID.test(jobId)||!REF.test(approvalRef)} onClick={()=>void admit()}>Setujui admission Core DEV</Button>
    <Button variant="outline" disabled={busy} onClick={()=>void check()}>Periksa status ledger</Button>
    <p role="status">{message}</p>
  </CardContent></Card></main>;
}
