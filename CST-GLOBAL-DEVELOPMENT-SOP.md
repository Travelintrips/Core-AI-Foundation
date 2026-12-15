# CST Global Development SOP & Auto-Recovery

Versi 1.2.0 (usulan) · 15 Desember 2026 · Pemilik: CST

## Sumber resmi dan cakupan

Core AI Foundation menyimpan standar ini. GPT02, OpenClaw, dan sesi ChatGPT yang diberi akses membaca versi aktif untuk DEV dari branch `develop` dan mencatat versi serta commit sumber pada setiap job. Aktivasi untuk PROD membutuhkan persetujuan pemilik. Saat melanjutkan job, baca checkpoint dan periksa apakah perubahan standar memengaruhi izin atau langkah selanjutnya. Gunakan [SOP komunikasi Core AI](docs/SOP_AI_CORE_CHATGPT_OPENCLAW_COMMUNICATION.md) untuk otoritas, transport, callback, dan bukti penerimaan. Gunakan [protokol job Core AI](docs/ai-core-autonomous-job-protocol-v1.md) untuk identitas pesan, status dan handoff.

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

## Kebijakan review berbasis risiko — keputusan Owner 13 Desember 2026

ChatGPT adalah coder sekaligus reviewer utama untuk pekerjaan yang diterima melalui ChatGPT. Self-review harus jujur, terikat SHA dan cakupan perubahan, serta tidak boleh diklaim sebagai review independen. OpenClaw adalah asisten eksekusi; review independen AI bersifat opsional. Tidak ada panggilan API reviewer otomatis untuk pekerjaan rutin, setiap commit, atau pengulangan tanpa perubahan material.

- Untuk perubahan rutin, cukup self-review, pengujian lokal relevan, CI dan verifikasi fungsional DEV. Catat self-review pada PR bila checker mewajibkannya.
- Untuk perubahan sensitif (auth, OTP, hak akses, keamanan, keuangan, migrasi, deployment atau gerbang review), pertahankan review manusia GitHub yang berbeda dari author dan terikat HEAD sesuai aturan yang berlaku. Review AI tambahan dapat diminta sesuai risiko, bukan pengganti approval manusia.
- Bukti lama hanya digunakan dalam batas SHA dan cakupan yang valid. Jika review AI opsional gagal karena saldo, jangan mengulang seluruh source; lanjutkan uji yang diizinkan. Jangan memalsukan receipt OpenClaw.
- CI, pembatasan akses, OTP Owner dan persetujuan PROD tidak berubah. Aktivasi kebijakan runtime dan ruleset memerlukan implementasi serta verifikasi; SOP ini sendiri bukan bypass.

Format self-review PR (DEV): satu komentar JSON `CST_CHATGPT_SELF_REVIEW_V1` dengan `reviewer: ChatGPT`, `sourceSha`, `verdict: PASS_SELF_REVIEW`, dan `reviewedPaths` yang sama dengan daftar file PR. Ini deklarasi author, bukan bukti independen atau otorisasi rilis.

## Prosedur rilis baku — TERIMA BERES

Gunakan satu jalur rilis resmi yang sudah ada untuk setiap aplikasi. Satu kandidat memiliki satu catatan bukti rilis yang mengikat repo, lingkungan, commit kandidat, baseline DEV aktif, artefak, review, CI, persetujuan yang diwajibkan, dan hasil pengujian. Jangan membuat prosedur deployment baru untuk setiap bugfix.

| Tahap | Syarat dan keluaran |
| --- | --- |
| 1. Kandidat siap | Coding, pengujian relevan, CI dan review sesuai risiko PASS pada kandidat yang tepat. Build sekali untuk kandidat rilis; verifikasi asal dan integritas artefak. |
| 2. DEV FINAL PASS | Jalankan prosedur deployment DEV resmi dengan seluruh izin yang berlaku. Canary, readiness, identitas environment, rollback, dan pengujian fungsional alur terdampak harus terbukti. Pertahankan pembatasan worker, provider, data, dan akses. |
| 3. PROD | Hanya setelah DEV FINAL PASS dan persetujuan Owner yang diwajibkan, termasuk OTP Owner sesuai kebijakan rilis. Gunakan artefak terverifikasi yang sesuai target, deployment resmi, rollback dan verifikasi PROD. Sebelum syarat terpenuhi, PROD HOLD. |

### Hilangkan pekerjaan berulang

- Gunakan kembali bukti PASS dan artefak untuk SHA, target, cakupan, serta konfigurasi yang sama dan masih valid. Jangan build ulang karena transfer gagal; perbaiki transfer, lalu periksa checksum.
- Jika kandidat, baseline, konfigurasi atau bukti berubah, ulangi hanya pemeriksaan yang terdampak. Jangan gunakan review atau CI lama sebagai bukti untuk SHA yang berbeda.
- Bedakan PR base (riwayat perubahan source) dari baseline DEV aktif (target rollback). Keduanya harus diverifikasi secara terpisah ketika berbeda. Jangan mengganti pin lama, mengabaikan mismatch, atau menyalin receipt lama untuk menyatakan kandidat baru siap.
- Gunakan satu laporan konsolidasi per kandidat, bukan rangkaian laporan pemeriksaan yang sama. Catat hasil aktual, hambatan, dan satu tindakan berikutnya. Owner hanya dilibatkan bila diperlukan oleh kewenangan, OTP atau keputusan risiko yang berlaku.
- Pekerjaan source-only menggunakan klasifikasi resmi yang sudah tersedia. Jangan restart layanan semata untuk perubahan dokumentasi, dan jangan mengabaikan klasifikasi fail-closed bila bukti tidak cukup.

### Standar pemeliharaan jalur rilis

Tujuan desain adalah prosedur resmi yang dapat digunakan kembali pada kandidat berbeda dengan bukti yang terikat pada kandidat, bukan skrip baru yang ditulis ulang untuk setiap SHA. Perubahan terhadap pengendali rilis, trust boundary, aturan review, atau otorisasi adalah perubahan sensitif: wajib mengikuti review independen, CI, dan persetujuan yang berlaku sebelum dipasang. SOP ini tidak memberi izin baru, tidak mengubah aturan release grant, tidak menonaktifkan OTP, dan tidak mengaktifkan otomatisasi atau worker.

Jika jalur resmi belum mendukung kandidat, status tetap RELEASE HOLD. Selesaikan masalah jalur rilis melalui pemeliharaan yang berwenang tanpa mengulang pekerjaan aplikasi. Jangan gunakan deploy manual alternatif untuk melewati kontrol, dan jangan menyamakan keberhasilan validasi atau build dengan keberhasilan deployment.

Untuk Core AI, gunakan workflow resmi sesuai trigger, branch dan environment. Sport Center DEV memakai pembayaran, WhatsApp, dan X904 yang terisolasi dari operasi nyata. BizPortal memakai data QA dan jurnal DEV. GPT02 DEV memakai layanan dan role yang diizinkan untuk job dan tidak mengaktifkan signer, dispatch, atau writer PROD.

## Recovery dan OpenClaw

Gunakan operasi berizin yang sudah ada. Klasifikasikan gangguan sebagai koneksi, kredensial kedaluwarsa, izin, autentikasi interaktif, atau kebijakan platform. Untuk gangguan sementara gunakan maksimal tiga percobaan total dengan jeda meningkat, atau batas yang lebih ketat dari konektor. Mutasi dengan hasil belum diketahui harus direkonsiliasi melalui ID operasi sebelum retry. Hentikan retry otomatis saat izin ditolak, verifikasi pengguna dibutuhkan, atau platform membatasi tindakan.

Gunakan alternatif resmi yang telah diberi izin. Bila perlu OpenClaw, simpan permintaan sebelum dikirim melalui transport terautentikasi. Sertakan job, command, dan correlation ID, target, tindakan yang diizinkan, alasan dan bukti kegagalan, serta kriteria penerimaan. Pakai ID command yang sama pada retry dan deduplikasi event. Worker mengembalikan status, identitas worker, hasil eksekusi, dan referensi bukti. Catat penerimaan hasil dan lanjutkan dari checkpoint setelah memverifikasi korelasi serta kepemilikan lease. Jika terjadi handoff, fence pemilik lama sebelum melanjutkan.

Gunakan profil khusus OpenClaw yang telah diberi izin untuk layanan CST. Pakai sesi sah dan pengelola sandi browser yang disetujui. Pemilik menangani OTP, CAPTCHA, dan verifikasi kehadiran ketika diminta layanan. Setelah sesi pulih, lanjutkan dari checkpoint. Jalur alternatif tidak boleh mengabaikan pembatasan akses. Worker hanya menerima izin minimum untuk tindakan yang disetujui.

## Checkpoint lintas sesi

Simpan dalam penyimpanan job persisten Core AI melalui API atau konektor yang dibatasi per role. Catat job ID, aplikasi, repo, versi/commit SOP, status, langkah terakhir berhasil, bukti PASS yang masih berlaku, commit/PR, CI, deployment DEV, E2E, koneksi yang digunakan, hambatan, tindakan berikutnya, dan status persetujuan pemilik. Simpan sebelum dispatch, setelah side effect terverifikasi, dan ketika pekerjaan berhenti. Bukti mencakup sumber, waktu, dan referensi serta tidak memuat kredensial. Sesi yang melanjutkan membaca job yang sama dan memperoleh lease sebelum menulis atau mengeksekusi.

## Kriteria penerimaan integrasi

Jalankan satu job baca-saja melalui GPT02 DEV. Buktikan klasifikasi, pembacaan versi SOP, dan konektivitas normal. Simulasikan gangguan sementara di DEV, verifikasi klasifikasi, kirim handoff ke OpenClaw yang terautentikasi dan periksa hasil kembali ke GPT02. Buktikan pemulihan dari checkpoint, deduplikasi request, penyimpanan bukti, pembacaan lintas sesi berizin dan penolakan tanpa izin. Catat target DEV dan bukti bahwa alur uji tidak melakukan mutasi PROD.

Bedakan uji unit, verifikasi source, simulasi, CI, dan E2E runtime. Status selesai memerlukan bukti untuk seluruh kriteria job. Ketika akses benar-benar terblokir, simpan penyebab, hasil pemeriksaan dan satu tindakan yang dibutuhkan untuk melanjutkan.
