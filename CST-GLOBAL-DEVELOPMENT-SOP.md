# CST Global Development SOP & Auto-Recovery

Versi 1.2.1 · 2 Januari 2027 · Pemilik: CST

## Sumber resmi dan cakupan

Core AI Foundation menyimpan standar ini. GPT02, OpenClaw, dan sesi ChatGPT yang diberi akses membaca versi aktif untuk DEV dari branch `develop` dan mencatat versi serta commit sumber pada setiap job. Aktivasi untuk PROD membutuhkan persetujuan pemilik. Saat melanjutkan job, baca checkpoint dan periksa apakah perubahan standar memengaruhi izin atau langkah selanjutnya. Gunakan [SOP komunikasi Core AI](docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md) untuk otoritas, transport, callback, dan bukti penerimaan. Gunakan [protokol job Core AI](docs/ai-core-autonomous-job-protocol-v1.md) untuk identitas pesan, status dan handoff.

Standar ini berlaku untuk Core AI, AI Task, OpenClaw, Sport Center, BizPortal, Customer Portal, Fleet, WA Gateway, dan Tenant POS. Validasi alur pada Core AI, GPT02 dan OpenClaw DEV sebelum adopsi repo aplikasi lain.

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

## Single-Owner Governance — CST-DEV (pilot, keputusan Owner 2 Januari 2027)

### Keputusan bisnis dan pemisahan tanggung jawab

- Satu Owner menetapkan kebijakan, keputusan bisnis dan penerimaan risiko per objek keputusan yang terautentikasi, berversi, terikat tujuan, cakupan DEV, versi/digest kandidat, masa berlaku dan batas tindakan. Tidak diperlukan Owner kedua untuk mengulangi keputusan bisnis yang identik. Gunakan kembali bukti keputusan yang masih sah; perubahan material, tujuan/cakupan berbeda, kedaluwarsa atau pencabutan memerlukan keputusan baru dari pemegang kewenangan yang berlaku untuk objek tersebut. Keputusan bisnis, termasuk keputusan baru, tidak menggantikan review manusia untuk perubahan sensitif, security gate, critical approval, review teknis maupun otorisasi operasi/runtime.
- GPT melakukan implementasi dan self-review yang secara jujur diberi label; self-review tidak memenuhi requirement review manusia yang berbeda dari author. Gemini DEV dapat menjadi reviewer teknis dengan identitas khusus, hak minimum dan isolasi dari author hanya jika aturan yang berlaku mengizinkan; penggantian review manusia wajib memerlukan perubahan kebijakan terpisah dan enforcement terverifikasi. DeepSeek memberi masukan advisory non-authorizing, bukan native receipt atau izin. Automated Security Gate memverifikasi sumber, identitas reviewer, native signed receipt dan bukti pemeriksaan secara independen. AI Core tetap pemegang otoritas operasional, audit, durable ledger, callback dan penerimaan hasil; peran ini tidak memberikan kewenangan governance, penerbitan mandat atau penandatanganan receipt yang bukan haknya. OpenClaw hanya dapat melakukan langkah worker yang secara eksplisit diotorisasi oleh AI Core sesuai kontrak dan lease yang berlaku. Tidak ada model atau executor yang dapat menyetujui sendiri pekerjaan, identitas, credential, grant atau lease-nya.
- Review manusia GitHub yang diwajibkan oleh kebijakan berbasis risiko di atas, CODEOWNERS, branch protection, environment protection atau critical approval tetap berlaku. Reviewer manusia berbeda dari author bukan Owner kedua; akun alias yang dikendalikan orang sama tidak dihitung sebagai reviewer independen. Amendment ini tidak menambahkan persetujuan bisnis berulang atau kewajiban auditor administratif yang tidak ditetapkan aturan yang berlaku. Jangan menyatakan independensi jika bukti tidak cukup.
- Review machine yang independen dapat digunakan untuk review teknis tambahan, dan untuk review rutin hanya jika kebijakan/repository gate yang berlaku mengizinkan. Penggantian suatu requirement review manusia yang berlaku memerlukan perubahan kebijakan spesifik melalui prosedur yang sah, review atas exact diff sesuai SOP incumbent, dan implementasi serta verifikasi enforcement yang terpisah; sebelum semuanya terpenuhi, requirement lama tetap berlaku fail-closed. Persetujuan dokumen ini sendiri tidak menyuspend review manusia.

### Adopsi repository dan batas aktivasi

- Adopsi keputusan kebijakan DEV dilakukan melalui perubahan pada sumber SOP kanonis `develop`: PR dengan exact diff yang terbuka untuk review, human review GitHub yang berbeda dari author dan terikat kandidat SHA untuk perubahan sensitif, pemeriksaan/CI yang diwajibkan, dan integrasi hanya melalui aturan repository serta branch protection yang berlaku. Keputusan Owner, review PR, dan keputusan adopsi harus dapat dibaca kembali secara auditable; masing-masing tidak menggantikan native receipt atau otorisasi runtime. Tidak ada persyaratan Owner kedua administratif yang ditambahkan.
- Pilot dibatasi pada Core AI DEV, dengan PR #2089 sebagai konteks evaluasi pertama; dokumen ini tidak memberikan izin runtime bagi PR tersebut atau PR ini. Aktivasi machine reviewer, protected credential delivery, broker custody, ledger, OAuth, callback, sesi, grant, lease, release, deployment dan relock tetap memerlukan otorisasi sesuai scope, reviewer-only least privilege, verifikasi sumber/provenance dan signature independen, pemeriksaan deterministik, durable reservation/readback, kontrol replay, duplikasi, stale source, revocation/rollback, serta bukti runtime aktual. Tidak boleh menggunakan receipt sintetis, secret bersama berlebihan, atau bukti purpose lain.
- Pertahankan seluruh kontrol autentikasi, credential/OTP purpose, database, worker scope, native signed receipt, branch protection, security gate dan pemisahan otorisasi release. E2E dan Final ACK hanya PASS bila acceptance resmi tercatat dan terverifikasi, bukan hanya berdasarkan hasil source/CI. Tidak ada perubahan atau otorisasi PROD; perluasan cakupan membutuhkan review serta otorisasi terpisah.

## Kebijakan LOCAL FIRST dan kesiapan PR — keputusan Owner 22 Desember 2026

Berlaku untuk pekerjaan baru maupun kelanjutan job CST pada DEV. Pemberlakuan tidak membatalkan izin, checkpoint, evidence, PR, atau persetujuan yang sah sebelumnya dan tidak memperluas otoritas runtime.

### 1. Ketentuan wajib sebelum mulai

- Team Leader/AI Core menyertakan Task ID/job ID, repository, branch, target DEV, scope, tindakan berizin, acceptance criteria, checkpoint dan referensi bukti sebelumnya pada penugasan. Gunakan identitas job persisten; jangan bergantung pada Conversation ID.
- Setiap GPT atau agent (termasuk pengganti setelah restart) membuka SOP global dari commit aktif resmi, membaca `AGENTS.md` pada repository tujuan serta runbook/SOP khusus yang relevan, dan mencatat versi/commit global, path/blob atau commit ketentuan project, serta ringkasan batas pekerjaan. Untuk pekerjaan lintas project, baca ketentuan tiap repository.
- Sebelum coding/dispatch, catat `SOP_READ` dengan identitas agent, waktu, job ID, repository, versi dan commit SOP, referensi ketentuan project, base SHA, environment, scope izin dan checkpoint. Catatan ini hanya bukti pembacaan, bukan otorisasi baru. Team Leader memeriksa kelengkapannya pada setiap handoff. Bila referensi wajib tidak tersedia, catat gap; lanjutkan hanya audit aman sampai ketentuan yang diperlukan tersedia. Jika ada konflik, pertahankan aturan keamanan/otoritas yang lebih ketat dan eskalasi bila benar-benar diperlukan.
- Repository project harus memiliki tautan ke SOP global kanonis dalam `AGENTS.md` atau panduan operasional yang setara. Adopsi per project melalui perubahan terkontrol, bukan mengubah semua repository sekaligus. AI Task/Core/OpenClaw harus memvalidasi referensi SOP dan scope sebelum dispatch pada jalur yang kelak diimplementasikan. Ketentuan ini adalah kontrak kebijakan; jangan klaim enforcement otomatis sampai perubahan dan uji runtime aktual membuktikannya.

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
