# CST Global Development SOP & Auto-Recovery

Versi 1.0.0 · 21 November 2026 · Pemilik: CST

## Sumber resmi dan cakupan

Core AI Foundation menyimpan standar ini. GPT02, OpenClaw, dan sesi ChatGPT yang diberi akses membaca versi aktif dari branch default dan mencatat versi serta commit sumber pada setiap job. Saat melanjutkan job, baca checkpoint dan periksa apakah perubahan standar memengaruhi izin atau langkah selanjutnya. Gunakan [SOP komunikasi Core AI](docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md) untuk otoritas, transport, callback, dan bukti penerimaan. Gunakan [protokol job Core AI](docs/ai-core-autonomous-job-protocol-v1.md) untuk identitas pesan, status dan handoff.

Standar ini berlaku untuk Core AI, AI Task, Sport Center, BizPortal, Fleet, WA Gateway, dan Tenant POS. Validasi alur pada Core AI, GPT02 dan OpenClaw DEV sebelum adopsi repo aplikasi lain.

## Penerimaan dan klasifikasi

Catat job ID, aplikasi, repo, lingkungan tujuan, identitas pemohon, izin tindakan, dan kriteria selesai. Periksa commit aktif, workflow, konfigurasi, serta bukti PASS sebelumnya. Gunakan kembali hasil yang masih relevan dengan commit dan konfigurasi yang diuji. Batasi perubahan pada penyebab masalah dan pertahankan perilaku yang sudah lulus.

| Jenis | Jalur |
| --- | --- |
| Operasional | Gunakan prosedur dan konektor yang sah. Catat hasil. PR, CI, dan deployment berlaku bila pekerjaan menghasilkan perubahan yang memerlukannya. |
| Bugfix | Perbaiki titik gagal, jalankan uji regresi dan CI yang relevan. Buktikan jalur pengguna yang terdampak pada runtime DEV. |
| Fitur baru | Gunakan komponen yang ada, uji alur utama dan penolakan, jalankan CI dan E2E DEV. |
| Konfigurasi | Catat target dan perbedaan konfigurasi tanpa nilai rahasia. Uji startup, readiness dan alur terkait. Siapkan pemulihan konfigurasi. |
| Kritis | Autentikasi, database, pengamanan, dan tindakan berisiko mengikuti gerbang izin yang berlaku. Perubahan PROD selalu memerlukan persetujuan eksplisit pemilik untuk versi, target dan tindakan terkait. |

## Fastlane DEV

1. Cocokkan perubahan dengan workflow resmi aplikasi dan periksa trigger, branch, dan environment. Gunakan workflow yang sudah ada dan pertahankan pemeriksaan yang masih berlaku. Untuk Core AI, `dev-fast-verify.yml` menjalankan typecheck pada `develop` atau melalui dispatch yang sah.
2. Catat patch dan commit. Jalankan pemeriksaan sumber dan CI yang relevan pada SHA kandidat. Gunakan PR ketika perubahan perlu ditinjau atau diintegrasikan. Ikuti branch protection dan gerbang persetujuan.
3. Deploy kandidat ke DEV yang ditetapkan. Catat SHA/image yang benar-benar aktif, readiness, identitas lingkungan dan rujukan rollback. Verifikasi E2E melalui entry point biasa dengan data QA.
4. Simpan bukti sebelum merge atau menyatakan siap rilis. Bila merge menghasilkan artefak berbeda, verifikasi kandidat rilis yang dihasilkan sesuai kebijakan. Untuk kegagalan, perbaiki penyebab, jalankan ulang pemeriksaan yang terdampak dan perbarui bukti.

Sport Center DEV memakai pembayaran, WhatsApp, dan X904 yang terisolasi dari operasi nyata. BizPortal memakai data QA dan jurnal DEV. GPT02 DEV memakai layanan dan role yang diizinkan untuk job dan tidak mengaktifkan signer, dispatch, atau writer PROD.

## Recovery dan OpenClaw

Gunakan operasi berizin yang sudah ada. Klasifikasikan gangguan sebagai koneksi, kredensial kedaluwarsa, izin, autentikasi interaktif, atau kebijakan platform. Untuk gangguan sementara gunakan maksimal tiga percobaan total dengan jeda meningkat, atau batas yang lebih ketat dari konektor. Mutasi dengan hasil belum diketahui harus direkonsiliasi melalui ID operasi sebelum retry. Hentikan retry otomatis saat izin ditolak, verifikasi pengguna dibutuhkan, atau platform membatasi tindakan.

Gunakan alternatif resmi yang telah diberi izin. Bila perlu OpenClaw, simpan permintaan sebelum dikirim melalui transport terautentikasi. Sertakan job, command, dan correlation ID, target, tindakan yang diizinkan, alasan dan bukti kegagalan, serta kriteria penerimaan. Pakai ID command yang sama pada retry dan deduplikasi event. Worker mengembalikan status, identitas worker, hasil eksekusi, dan referensi bukti. Catat penerimaan hasil dan lanjutkan dari checkpoint setelah memverifikasi korelasi serta kepemilikan lease. Jika terjadi handoff, fence pemilik lama sebelum melanjutkan.

Gunakan profil khusus OpenClaw yang telah diberi izin untuk layanan CST. Pakai sesi sah dan pengelola sandi browser yang disetujui. Pemilik menangani OTP, CAPTCHA, dan verifikasi kehadiran ketika diminta layanan. Setelah sesi pulih, lanjutkan dari checkpoint. Jalur alternatif tidak boleh mengabaikan pembatasan akses. Worker hanya menerima izin minimum untuk tindakan yang disetujui.

## Checkpoint lintas sesi

Simpan dalam penyimpanan job persisten Core AI melalui API atau konektor yang dibatasi per role. Catat job ID, aplikasi, repo, versi/commit SOP, status, langkah terakhir berhasil, bukti PASS yang masih berlaku, commit/PR, CI, deployment DEV, E2E, koneksi yang digunakan, hambatan, tindakan berikutnya, dan status persetujuan pemilik. Simpan sebelum dispatch, setelah side effect terverifikasi, dan ketika pekerjaan berhenti. Bukti mencakup sumber, waktu, dan referensi serta tidak memuat kredensial. Sesi yang melanjutkan membaca job yang sama dan memperoleh lease sebelum menulis atau mengeksekusi.

## Kriteria penerimaan integrasi

Jalankan satu job baca-saja melalui GPT02 DEV. Buktikan klasifikasi, pembacaan versi SOP, dan konektivitas normal. Simulasikan gangguan sementara di DEV, verifikasi klasifikasi, kirim handoff ke OpenClaw yang terautentikasi dan periksa hasil kembali ke GPT02. Buktikan pemulihan dari checkpoint, deduplikasi request, penyimpanan bukti, pembacaan lintas sesi berizin dan penolakan tanpa izin. Catat target DEV dan bukti bahwa alur uji tidak melakukan mutasi PROD.

Bedakan uji unit, verifikasi source, simulasi, CI, dan E2E runtime. Status selesai memerlukan bukti untuk seluruh kriteria job. Ketika akses benar-benar terblokir, simpan penyebab, hasil pemeriksaan dan satu tindakan yang dibutuhkan untuk melanjutkan.

## Automated Owner Review — Human-last (Owner directive, 2026-12-30)

### Purpose and default
Routine technical Owner review for Travelintrips pull requests should run automatically through the approved, independently verifiable reviewer workflow. The purpose is to remove routine manual reviewer handoffs (including routine requests to bizportal) where policy and repository controls permit it. This policy is a review delegation, not a transfer of Owner identity or unrestricted authority.

### Required controls
1. Use a dedicated machine reviewer identity (for example, `cst-owner-reviewer`) with least-privilege, auditable credentials. Never impersonate the Owner, bizportal, or another human reviewer.
2. Bind every review decision and evidence receipt to the exact repository, PR number, head commit SHA, base SHA, workflow/version, reviewer identity, and timestamp. A changed head SHA invalidates the prior decision and requires a fresh review.
3. Run deterministic checks first: diff/scope validation, formatting, typecheck, unit/regression/integration tests, security checks, dependency and secret scanning, and required CI. Reuse only evidence still valid for the exact commit and configuration.
4. Perform independent semantic review for correctness, security, data integrity, concurrency, authorization, and regression risks. The reviewer must return one explicit outcome: `APPROVED`, `REVISE`, or `REJECTED`, with findings and evidence references. Missing, ambiguous, stale, or contradictory evidence is `NO_GO`, never an implicit approval.
5. Verify reviewer provenance and receipt integrity independently. The review executor must not be the sole verifier of its own identity, signature, or evidence. Reject duplicate, replayed, mismatched, or unsigned receipts.
6. Keep review authority separate from merge, release, deployment, and production authorization. An automated review result never grants those permissions.
7. Preserve all existing branch protection, required status checks, CODEOWNERS rules, environment protections, security gates, and critical human approvals. If GitHub or a repository rule explicitly requires a human approval or a specific team/account, automation must not bypass, spoof, or silently remove that requirement. Such a PR remains `NEEDS_HUMAN_APPROVAL` until the authorized human acts or the repository Owner changes that policy through its proper governance process.
8. Human involvement remains required for legal/compliance sign-off, production authorization, secrets/identity changes, destructive or financial actions, unresolved high-risk findings, and any platform verification that requires a person (including CAPTCHA/OTP).
9. On `REVISE` or `REJECTED`, return actionable findings to the coding agent. Re-review only the changed commit and affected checks; do not repeat valid PASS evidence.
10. Roll out repository-by-repository only after verifying the existing workflow, permissions, branch protection, and negative tests. Do not claim this standard is technically enforced in a repository until its implementation and tests are merged and verified.

### Decision semantics
- `APPROVED`: automated technical review passed and a valid, commit-bound receipt is independently verified. This satisfies the routine technical Owner review delegation only where repository policy permits machine review.
- `REVISE`: correctable findings remain; no merge or deployment authorization.
- `REJECTED`: unacceptable risk or policy violation; no merge or deployment authorization.
- `NO_GO`: required checks, reviewer provenance, receipt, or evidence are missing, stale, or contradictory.
- `NEEDS_HUMAN_APPROVAL`: a specific existing governance/platform rule requires a human decision. Identify the exact rule and scope; do not substitute an AI identity.

### Rollout and audit
Core AI Foundation is the canonical policy source. Validate the implementation in Core AI DEV first, including negative tests for stale SHA, forged/duplicate receipt, missing CI, unauthorized reviewer, required-human-review branch protection, and attempted merge/deploy without separate authorization. Only then adopt the verified workflow in other Travelintrips repositories. Record policy version and source commit in each review receipt.

