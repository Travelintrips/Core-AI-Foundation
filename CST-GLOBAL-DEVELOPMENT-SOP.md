# CST Global Development SOP & Auto-Recovery

Versi 1.2.2 · 22 Desember 2026 · Pemilik: CST

## Sumber resmi dan cakupan

Core AI Foundation menyimpan standar ini. GPT02, OpenClaw, dan sesi ChatGPT yang diberi akses membaca versi kebijakan dokumentasi DEV yang ditetapkan Owner pada branch kebijakan `policy/cst-dev-sop-v1.2.2-20261222`, menggunakan commit kanonis immutable yang tercatat pada panduan proyek dan AI Task. Branch `develop` tetap sumber runtime/aplikasi; jangan menganggap versi dokumen ini sebagai deployment. Aktivasi untuk PROD membutuhkan persetujuan pemilik. Saat melanjutkan job, baca checkpoint dan periksa apakah perubahan standar memengaruhi izin atau langkah selanjutnya. Gunakan [SOP komunikasi Core AI](docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md) untuk otoritas, transport, callback, dan bukti penerimaan. Gunakan [protokol job Core AI](docs/ai-core-autonomous-job-protocol-v1.md) untuk identitas pesan, status dan handoff.

Standar ini berlaku untuk Core AI, AI Task, OpenClaw, Sport Center, BizPortal, Customer Portal, Fleet, WA Gateway, dan Tenant POS. Adopsi dokumentasi READ FIRST dan LOCAL FIRST berlaku pada semua proyek DEV setelah keputusan Owner, terpisah dari uji binding runtime. Adopsi dokumen tidak menunggu Final ACK binding dan tidak mengaktifkan runtime. Validasi alur Core AI, GPT02 dan OpenClaw tetap wajib sebelum menyatakan enforcement runtime atau eksekusi otomatis berizin.

## Penerimaan dan klasifikasi

Catat job ID, aplikasi, repo, lingkungan tujuan, identitas pemohon, izin tindakan, dan kriteria selesai. Periksa commit aktif, workflow, konfigurasi, serta bukti PASS sebelumnya. Gunakan kembali hasil yang masih relevan dengan commit dan konfigurasi yang diuji. Batasi perubahan pada penyebab masalah dan pertahankan perilaku yang sudah lulus.

| Jenis | Jalur |
| --- | --- |
| Operasional | Gunakan prosedur dan konektor yang sah. Catat hasil. PR, CI, dan deployment berlaku bila pekerjaan menghasilkan perubahan yang memerlukannya. |
| Bugfix | Perbaiki titik gagal, jalankan uji regresi dan CI yang relevan. Buktikan jalur pengguna yang terdampak pada runtime DEV. |
| Fitur baru | Gunakan komponen yang ada, uji alur utama dan penolakan, jalankan CI dan E2E DEV. |
| Konfigurasi | Catat target dan perbedaan konfigurasi tanpa nilai rahasia. Uji startup, readiness dan alur terkait. Siapkan pemulihan konfigurasi. |
| Kritis | Autentikasi, database, pengamanan, dan tindakan berisiko mengikuti gerbang izin yang berlaku. Perubahan PROD selalu memerlukan persetujuan eksplisit pemilik untuk versi, target dan tindakan terkait. |

## Kebijakan review berbasis risiko — keputusan Owner 13 Desember 2026

ChatGPT adalah coder sekaligus reviewer utama untuk pekerjaan yang diterima melalui ChatGPT. Self-review harus jujur, terikat SHA dan cakupan perubahan, serta tidak boleh diklaim sebagai review independen. OpenClaw adalah asisten eksekusi; review independen AI bersifat opsional. Tidak ada panggilan API reviewer otomatis untuk pekerjaan rutin, setiap commit, atau pengulangan tanpa perubahan material.

- Untuk perubahan rutin, cukup self-review, pengujian lokal relevan, CI dan verifikasi fungsional DEV. Catat self-review pada PR bila checker mewajibkannya.
- Untuk perubahan sensitif (auth, OTP, hak akses, keamanan, keuangan, migrasi, deployment atau gerbang review), pertahankan review manusia GitHub yang berbeda dari author dan terikat HEAD sesuai aturan yang berlaku. Review AI tambahan dapat diminta sesuai risiko, bukan pengganti approval manusia.
- Bukti lama hanya digunakan dalam batas SHA dan cakupan yang valid. Jika review AI opsional gagal karena saldo, jangan mengulang seluruh source; lanjutkan uji yang diizinkan. Jangan memalsukan receipt OpenClaw.
- CI, pembatasan akses, OTP Owner dan persetujuan PROD tidak berubah. Aktivasi kebijakan runtime dan ruleset memerlukan implementasi serta verifikasi; SOP ini sendiri bukan bypass.

Format self-review PR (DEV): satu komentar JSON `CST_CHATGPT_SELF_REVIEW_V1` dengan `reviewer: ChatGPT`, `sourceSha`, `verdict: PASS_SELF_REVIEW`, dan `reviewedPaths` yang sama dengan daftar file PR. Ini deklarasi author, bukan bukti independen atau otorisasi rilis.

## Kebijakan LOCAL FIRST dan kesiapan PR — keputusan Owner 22 Desember 2026

Berlaku untuk pekerjaan baru maupun kelanjutan job CST pada DEV. Pemberlakuan tidak membatalkan izin, checkpoint, evidence, PR, atau persetujuan yang sah sebelumnya dan tidak memperluas otoritas runtime.

### 1. Ketentuan wajib sebelum mulai

- Team Leader/AI Core menyertakan Task ID/job ID, repository, branch, target DEV, scope, tindakan berizin, acceptance criteria, checkpoint dan referensi bukti sebelumnya pada penugasan. Gunakan identitas job persisten; jangan bergantung pada Conversation ID.
- Setiap GPT atau agent (termasuk pengganti setelah restart) membuka SOP global dari commit aktif resmi, membaca `AGENTS.md` pada repository tujuan serta runbook/SOP khusus yang relevan, dan mencatat versi/commit global, path/blob atau commit ketentuan project, serta ringkasan batas pekerjaan. Untuk pekerjaan lintas project, baca ketentuan tiap repository.
- Sebelum coding/dispatch, catat `SOP_READ` dengan identitas agent, waktu, job ID, repository, versi dan commit SOP, referensi ketentuan project, base SHA, environment, scope izin dan checkpoint. Catatan ini hanya bukti pembacaan, bukan otorisasi baru. Team Leader memeriksa kelengkapannya pada setiap handoff. Bila referensi wajib tidak tersedia, catat gap; lanjutkan hanya audit aman sampai ketentuan yang diperlukan tersedia. Jika ada konflik, pertahankan aturan keamanan/otoritas yang lebih ketat dan eskalasi bila benar-benar diperlukan.
- Repository project harus memiliki tautan ke SOP global kanonis dalam `AGENTS.md` atau panduan operasional yang setara. Adopsi per project melalui perubahan terkontrol, bukan mengubah semua repository sekaligus. AI Task/Core/OpenClaw harus memvalidasi referensi SOP dan scope sebelum dispatch pada jalur yang kelak diimplementasikan. Ketentuan ini adalah kontrak kebijakan; jangan klaim enforcement otomatis sampai perubahan dan uji runtime aktual membuktikannya.

### 1A. READ FIRST — gate sebelum LOCAL FIRST (keputusan Owner 22 Desember 2026)

READ FIRST adalah nama tahap wajib yang mempertegas kontrak `SOP_READ` existing; bukan jenis grant, event, atau protokol receipt baru. Urutan kerja DEV: READ FIRST → LOCAL FIRST → CI/review resmi → deployment dan verifikasi berizin → Final ACK.

- **Awal sesi:** sebelum perubahan source, konfigurasi, commit, PR, atau dispatch, baca SOP global kanonis dari commit aktif resmi, seluruh `AGENTS.md` yang berlaku pada path pekerjaan (termasuk instruksi yang lebih spesifik), runbook/arsitektur terkait, Issue/PR/commit dan keputusan Owner relevan, checkpoint terakhir dan bukti pengujian. Untuk pekerjaan lintas repo, lakukan pada setiap repository sasaran. Baca historinya sebelum debugging, bukan setelah buntu. Jangan menganggap ringkasan percakapan atau cache sebagai sumber resmi.
- **Verifikasi:** cocokkan job ID, repo, branch/base SHA, environment, scope, executor/lease dan checkpoint dengan state otoritatif. Catat versi, commit, path/blob dokumen yang benar-benar dibaca, waktu, ringkasan batasan dan bukti yang masih berlaku dalam `SOP_READ` existing. Catat juga referensi Issue/PR/checkpoint yang relevan pada evidence job existing. Jangan menyatakan dokumen dipahami hanya karena hash cocok atau agent mengatakan sudah membaca.
- **Revalidasi sepanjang sesi:** lakukan pada awal task baru, resume/restart/compaction atau pergantian sesi/model/agent, perubahan base/policy/scope/lease/checkpoint, sebelum coding, setelah CI gagal, sebelum merge/deploy dan Final ACK. Periksa ulang referensi aktif dan scope; baca ulang dokumen yang berubah atau konteks yang tidak lagi tersedia. Pertahankan bukti PASS yang masih sah, tanpa mengulang uji historis hanya untuk memenuhi READ FIRST.
- **Fail closed:** jika dokumen wajib tidak dapat dibaca, referensi sudah stale, scope tidak cocok, checkpoint tidak lengkap atau kepemilikan tidak sah, laporkan `BLOCKED_PRE_CODING` sebagai alasan tahap BLOCKED existing. Hanya audit read-only yang sah boleh diteruskan sampai gap diselesaikan. Jangan mengarang receipt, mengganti panduan dengan asumsi, atau menggunakan status tersebut untuk mengambil alih pekerjaan aktif.
- **Enforcement:** Core AI, AI Task dan OpenClaw perlu memakai validasi `SOP_READ` existing pada batas izin tool/dispatch yang relevan dan readback durabel, mengikat policy, job, scope dan lease secara independen sebelum write/exec. Uji negatif missing/stale policy, wrong repo/base, stale/fenced lease, replay, handoff, resume dan percobaan coding tanpa bukti. Hasil source/fixture tidak membuktikan gate runtime atau kepatuhan ChatGPT yang bekerja di luar jalur terintegrasi.
- **Adopsi dokumentasi (keputusan Owner 22 Desember 2026):** perbarui panduan `AGENTS.md` tiap proyek dengan pin immutable kebijakan aktif; catat penerapan di AI Task melalui catatan administratif/checkpoint berizin, atau tracking GitHub jika akses AI Task aktual belum tersedia (jangan mengklaim sinkronisasi). Catatan manual `SOP_READ` yang jujur cukup untuk bukti pembacaan dan kepatuhan prosedural, bukan otorisasi, receipt otomatis, atau Final ACK runtime. Tidak diperlukan binding baru hanya untuk membaca/mengikuti SOP. Uji pilot Core AI, AI Task, GPT02 dan OpenClaw tetap terpisah; tidak boleh mengklaim enforcement otomatis sebelum identity/lease/fence/receipt independen dan Final ACK aktual lulus. Pertahankan gate project dan review sensitif. Gunakan jalur dokumentasi tanpa pemicu deployment konflik; jika merge memicu deployment bersama recovery, tahan merge dan gunakan pin policy-only sementara. Jangan mengubah PR/consent aktif, status B001-06, otorisasi worker/dispatcher, OTP, database aktif, atau PROD. Tidak ada aktivasi otomatis dari perubahan dokumentasi ini.

### 2. LOCAL FIRST — audit, perbaiki, uji, baru integrasikan

1. Identifikasi source-of-truth GitHub dan pin base commit; jika menggunakan source lokal, pastikan berasal dari base yang tepat, periksa working tree dan diff. Perubahan yang belum di-commit harus dibedakan dari source yang telah direview. Catat versi runtime, dependency/lockfile, konfigurasi nonrahasia dan identitas lingkungan uji.
2. Gunakan worktree/workspace lokal atau VPS DEV existing yang terisolasi dengan synthetic/QA fixtures. Jangan memakai PROD maupun database operasional sebagai tempat debugging. Jaga role, worker, dispatcher dan grant sesuai izin job; tidak ada aktivasi baru untuk memaksa kelulusan.
3. Audit keseluruhan jalur terkait (positive path, failure/recovery, state/lease, idempotency, receiver/ACK jika relevan) sebelum membuat PR siap review. Jalankan test terfokus, integrasi dan simulasi E2E yang dapat dilaksanakan secara aman. Bedakan fixture, local, CI, dan E2E DEV aktual. Untuk kendala multi-lapisan, cari akar penyebab dan perbaiki semua temuan terkait dalam scope yang sama. Jangan membuat PR untuk setiap percobaan debugging, jangan melakukan percobaan destruktif pada data aktif.
4. Gabungkan perbaikan terkait menjadi satu kandidat yang koheren dan dapat di-review; jangan menggabungkan perubahan tidak terkait atau menyembunyikan perubahan sensitif. Bila perlu draft PR untuk kolaborasi atau akses runner resmi, tandai belum siap review serta jelaskan uji lokal yang belum tersedia. Draft/branch checkpoint tidak mengizinkan merge/deploy.
5. Sebelum meminta review siap rilis, catat base/candidate SHA, diff dan file terdampak, test command/result, bukti positif/negatif, batas bukti, risiko, regresi yang dipertahankan, dan rencana rollback bila relevan. Bila kemampuan lokal tidak memadai, gunakan runner/fixture resmi terisolasi dan catat alasan; jangan mengarang kelulusan. Jangan ulangi permintaan approval pada perubahan yang belum siap.

### 3. CI dan approval berbasis risiko — tidak melewati gate resmi

- Jalankan pengujian relevan lebih dahulu secara lokal; CI resmi tetap diperlukan pada exact kandidat dan exact merge/release jika diwajibkan. Gunakan workflow dan branch protection existing. Bukti lokal tidak menggantikan CI wajib. Perbedaan hasil harus diselidiki (SHA, lockfile, versi runtime, OS, data fixture, config, build artifact).
- Gunakan ulang bukti PASS bila identitas source, dependency/config/test scope dan kriteria masih berlaku. Dokumentasikan alasan reuse dan uji kembali hanya dampak perubahan atau pemeriksaan wajib. Jangan menandai PASS karena status terdahulu tanpa kecocokan.
- Optimasi CI berbasis path/risk, caching atau parallelism harus melalui PR dan verifikasi; tidak boleh melemahkan mandatory checks, RLS, security, migration, protected execution, approval, exact SHA atau deployment gate. Kebijakan ini tidak mengubah konfigurasi workflow yang ada.
- Minta human review sensitif sekali untuk kandidat siap review pada exact HEAD, sesuai gerbang existing. Jika kandidat berubah, approval lama tidak diperluas; ikuti review exact baru yang diwajibkan. Siapkan CI, readiness, backup, rollback dan koordinasi deployment terlebih dahulu sejauh diizinkan, sebelum meminta consent runtime sementara. Jangan membuat consent yang diketahui akan habis saat masih menunggu persiapan. Masa berlaku consent, OTP, job-specific grants dan kuota tetap mengikuti kebijakan khusus yang sudah direview; SOP ini bukan pemberian grant.
- Team Leader menjaga satu executor per job dan rilis yang terkait, mencegah rollout paralel membatalkan consent atau menggandakan side effect. Owner hanya dihubungi untuk keputusan strategis, gate wajib, atau blocker yang tidak bisa diselesaikan melalui mekanisme resmi; polling rutin tidak memerlukan inference/model call.

### 4. Penerimaan kebijakan

Adopsi dimulai pada DEV. Uji positif pembacaan SOP/ketentuan project dan handoff checkpoint, serta uji negatif missing/stale policy reference, scope/izin tidak cocok, duplikasi executor, klaim PASS tanpa evidence, dan percobaan melewati gate. Catat status adopsi per project dan bedakan dokumentasi, source/CI, maupun enforcement live. Tidak perlu mengulang job historis yang sudah PASS hanya untuk mengadopsi SOP ini.

## Fastlane DEV

1. Selesaikan persiapan LOCAL FIRST sesuai ketentuan di atas. Cocokkan perubahan dengan workflow resmi aplikasi dan periksa trigger, branch, dan environment. Gunakan workflow yang sudah ada dan pertahankan pemeriksaan yang masih berlaku. Untuk Core AI, `dev-fast-verify.yml` menjalankan typecheck pada `develop` atau melalui dispatch yang sah.
2. Catat patch, commit dan bukti uji lokal. Buat PR kandidat koheren ketika perubahan perlu ditinjau atau diintegrasikan; gunakan draft bila belum siap. Jalankan pemeriksaan sumber dan CI resmi yang diwajibkan pada SHA kandidat. Ikuti branch protection dan gerbang persetujuan.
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
