# Arsitektur Sistem — WBS Inspektorat Kota Padang

Dokumen ini menjelaskan arsitektur aktual **Whistleblowing System (WBS) Inspektorat Kota Padang** berdasarkan implementasi kode sumber terhardening saat ini (`server.js` dan `public/`).

---

## 1. Ringkasan Arsitektur Aktif

Aplikasi utama berjalan pada tumpukan tunggal ringan yang mendukung PWA, enkripsi berlapis, dan kesiapan *deployment* ke infrastruktur Diskominfotik Kota Padang (`Nginx + PM2 + PostgreSQL`):

1. **Backend & API Server:** Node.js (`>= 20 LTS`) + Express `5.3.0` (`server.js`).
2. **Frontend SPA & PWA:** Vanilla HTML/CSS/JavaScript eksklusif di folder `public/` (`public/index.html`, `public/app.js`, `public/style.css`, `public/manifest.json`, `public/sw.js`, dan font *self-hosted* di `public/fonts/`). Folder root hanya menyimpan berkas backend/konfigurasi dan **tidak pernah** diekspos sebagai direktori statis publik.
3. **Lapisan Basis Data Ganda Otomatis:**
   - **Produksi / Staging Pemko:** PostgreSQL 15+ (`pg.Pool`) aktif otomatis saat `DATABASE_URL` / `POSTGRES_URL` / `STORAGE_URL` disetel.
   - **Pengembangan Lokal:** SQLite (`wbs_database.db`) dengan konversi parameter kueri `$1..$n` otomatis ke `?`.
4. **Penyimpanan Lampiran Terisolasi:** Berkas bukti (maks. 5 MB) disimpan di luar root web publik pada `storage/evidence/<uuid>.enc` dalam kondisi terenkripsi biner **AES-256-GCM** dan bersih dari metadata EXIF/tEXt.

*(Catatan: Direktori `frontend/` dan `backend/` di repositori merupakan artefak riset migrasi terpisah dan tidak dijalankan oleh `server.js`.)*

---

## 2. Diagram Arsitektur & Alur Keamanan

```mermaid
flowchart TD
    subgraph Client["Lapisan Klien (Browser / PWA)"]
        U["Pelapor (Anonim / Bernama)"]
        A["Admin Inspektorat"]
        SPA["Vanilla JS SPA + Service Worker (public/)"]
    end

    subgraph Proxy["Reverse Proxy (Nginx Produksi)"]
        NGX["TLS 1.2/1.3, HSTS, client_max_body_size 10M"]
    end

    subgraph Security["Middleware & Kontrol Keamanan (server.js)"]
        H["Helmet: Strict CSP (no unsafe-inline), XFO DENY, CORP/COOP same-origin, Permissions-Policy"]
        CORS["CORS Whitelist Ketat (Origin Resmi)"]
        RL["Rate Limiter: API (100/15m), Login (10/15m + IP lockout), Submit (15/15m), Track (30/15m)"]
        FP["Blokir Path Sensitif (.env, .git, .db, server.js, storage/) + Static Terbatas ke public/"]
        AUTH["Cookie HttpOnly + SameSite=Strict + HMAC-SHA256 + X-CSRF-Token + DB admin_sessions + Opsional 2FA TOTP"]
    end

    subgraph Crypto["Lapisan Kriptografi HKDF-SHA256 & AES-256-GCM"]
        HKDF["HKDF Key Derivation (ENCRYPTION_KEY)"]
        KPII["KEY_PII: Nama, NIK, Email, HP"]
        KCON["KEY_CONTENT: Judul, Lokasi/OPD, Kronologi, Catatan Chat"]
        KFIL["KEY_FILE: Biner Lampiran (WBSENC1) di storage/evidence/*.enc"]
        KBLD["KEY_BLIND: HMAC-SHA256 token_hash untuk Pelacakan"]
    end

    subgraph Data["Lapisan Data"]
        PG[("PostgreSQL 15+ (Staging/Prod) / SQLite (Lokal)")]
        DISK["storage/evidence/*.enc (chmod 600, di luar web root)"]
    end

    U --> SPA
    A --> SPA
    SPA -->|"HTTPS"| NGX --> H --> CORS --> RL --> FP
    FP -->|"POST /api/reports, /track, /comment"| HKDF
    FP --> AUTH -->|"Admin API + Delete/Update/Analytics"| HKDF
    HKDF --> KPII & KCON & KFIL & KBLD
    KPII & KCON & KBLD --> PG
    KFIL --> DISK
```

---

## 3. Kontrol Keamanan Utama (`server.js` & `public/`)

### 3.1 Kriptografi & Perlindungan Plaintext (HKDF-SHA256 + AES-256-GCM)
Seluruh kunci turunan dihasilkan dari `ENCRYPTION_KEY` (32 byte) menggunakan **HKDF-SHA256** dengan pemisahan domain (*domain separation*):
1. **`KEY_PII` (`wbs-padang-pii-v2`):** Mengenkripsi identitas pelapor non-anonim (`reporter_name`, `reporter_nik`, `reporter_email`, `reporter_hp`) dengan format `v2:<iv>:<authTag>:<cipher>`. Pada mode **Anonim**, seluruh kolom PII bernilai `NULL`.
2. **`KEY_CONTENT` (`wbs-padang-content-v2`):** Mengenkripsi judul laporan (`title`), lokasi/OPD (`location`), kronologi kejadian (`description`), dan seluruh isi catatan komunikasi 2 arah (`report_history.note`) sebelum ditulis ke basis data. Hanya metadata non-sensitif (`status`, `category`, `date_submitted`, `is_anonim`) yang tidak dienkripsi untuk kebutuhan statistik dan SLA.
3. **`KEY_FILE` (`wbs-padang-evidence-v2`):** Sebelum disimpan, berkas bukti divalidasi *magic bytes* binernya (`PDF`, `JPG/JPEG`, `PNG`, `MP4`, `MOV`, `HEIC`), dibersihkan segmen metadata EXIF (`APP1..APP15`, `COM`) dan chunk PNG (`tEXt`, `zTXt`, `iTXt`, `eXIf`), lalu dienkripsi **AES-256-GCM** dengan header biner `WBSENC1` ke `storage/evidence/<uuid>.enc`.
4. **`KEY_BLIND` (`wbs-padang-token-hmac-v2`):** Token pelacakan (`WBS-PDG-YYYYMMDD-XXXXXX`) dibangkitkan CSPRNG server dan di-hash dengan `HMAC-SHA256` pada kolom indeks `token_hash`.

### 3.2 Privasi Pelapor & Zero Token/IP Exposure
- **Pelacakan Tanpa Token di URL:** Endpoint pelacakan memakai **`POST /api/reports/track`** dan **`POST /api/reports/track/evidence`** dengan body JSON sehingga token rahasia tidak masuk URL, riwayat browser, maupun *access log* proxy/Nginx.
- **Masking PII Publik:** Respons pelacakan selalu menyamarkan identitas (`Pelapor (Identitas Dilindungi)` / `Anonim` dan `-` untuk NIK/Email/HP) serta mengirim header `Cache-Control: no-store`.
- **Log Bebas Identitas & IP Pelapor:** `server.log` tidak mencatat alamat IP asli maupun token penuh pelapor (`WBS-PDG-********XXXX`) pada aktivitas pelaporan/komentar sah. Alamat IP dicatat hanya pada anomali/pelanggaran keamanan (`WARN`) serta audit aktivitas Admin.

### 3.3 Autentikasi, Sesi, & Manajemen Data Admin
- **Login Satu Tahap + 2FA TOTP (Anti-Replay):** Tidak ada endpoint enumerasi username; pesan error login bersifat generik, diverifikasi dengan `bcryptjs` cost 12 (`ADMIN_PASSWORD_HASH`) + opsional kode TOTP 6 digit RFC 6238 (`ADMIN_TOTP_SECRET`) yang dilengkapi **pencegahan *replay attack*** (`usedTotpCounters`). Pengelolaan QR Code TOTP dilakukan secara lokal di panel Admin (`qrcode` PNG Data URI, tanpa layanan QR eksternal).
- **Kebijakan Kata Sandi & Transisi Status:** Ubah sandi mewajibkan panjang minimal 12 karakter kompleks serta mencabut seluruh sesi aktif. Perubahan status aduan dikunci melalui *state machine* (`ALLOWED_STATUS_TRANSITIONS`) agar laporan selesai/ditolak tidak dapat dimundurkan sembarangan.
- **Sesi Cookie + Anti-CSRF:** Sesi disimpan di tabel `admin_sessions` (mendukung pencabutan instan saat logout, ubah sandi, login baru, dan *idle timeout* 30 menit / maks 8 jam), dikirim melalui cookie **`HttpOnly; SameSite=Strict`** (plus flag `Secure` di produksi/HTTPS) serta header **`X-CSRF-Token`** yang dicek konstan waktu (`crypto.timingSafeEqual`).
- **Retensi & Penghapusan:** Tersedia fitur **Hapus Aduan Permanen** per tiket (`POST /api/admin/reports/delete`) yang menghapus baris database sekaligus memusnahkan berkas `.enc` fisik dari `storage/evidence/`.

### 3.4 Frontend SPA, PWA, & CSP Ketat
- **Content Security Policy:** `default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'` — nol skrip inline, nol atribut `onclick`, dan nol aset/font CDN eksternal.
- **Dashboard Admin:** Mendukung antrean prioritas SLA otomatis (`1 / 6 / 14` hari kerja dengan kalender libur nasional Indonesia), **pagination default 5 laporan per halaman**, serta menu **Analisa Data** berbasis grafik SVG murni.

---

## 4. Daftar Endpoint API (`server.js`)

### Endpoint Publik
| Method | Endpoint | Middleware / Keamanan | Fungsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | `generalLimiter` | Status ketersediaan server & database tanpa membocorkan metrik sensitif |
| `GET` | `/api/auth/config` | `generalLimiter`, `no-store` | Mengecek status sesi admin aktif lewat cookie `HttpOnly` |
| `GET` | `/api/reports/stats` | `generalLimiter` | Angka agregat statistik publik (`total`, `pending`, `process`, `resolved`) |
| `POST` | `/api/reports` | `reportSubmitLimiter` | Validasi input & *magic bytes*, *EXIF strip*, enkripsi HKDF PII+konten+file, simpan DB |
| `POST` | `/api/reports/track` | `trackLimiter`, `no-store` | Lacak status & riwayat aduan via body JSON `{ token }` (PII disamarkan) |
| `POST` | `/api/reports/track/evidence` | `trackLimiter`, `no-store` | Dekripsi & unduh berkas bukti secara terisolasi (`attachment` + `nosniff`) |
| `POST` | `/api/reports/comment` | `commentLimiter` | Tambah balasan pelapor terenkripsi (`is_user_msg = 1` dikunci server) |

### Endpoint Autentikasi & Admin
| Method | Endpoint | Middleware / Keamanan | Fungsi |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/login` | `loginLimiter`, `no-store` | Verifikasi bcrypt + opsional TOTP, terbitkan cookie `HttpOnly` & `csrfToken` |
| `GET` | `/api/admin/session-status` | `authenticateAdmin`, `no-store` | Informasi sesi aktif admin |
| `POST` | `/api/admin/logout` | `authenticateAdmin` + CSRF | Cabut sesi di `admin_sessions` & hapus cookie |
| `POST` | `/api/admin/change-password` | `authenticateAdmin` + CSRF | Validasi kompleksitas min. 12 karakter & blacklist sandi lemah, hash bcrypt 12, cabut semua sesi |
| `GET` | `/api/admin/totp/status` | `authenticateAdmin`, `no-store` | Mengecek status aktif/nonaktif 2FA TOTP admin |
| `POST` | `/api/admin/totp/setup` | `authenticateAdmin` + CSRF | Generate Base32 secret & QR PNG lokal (Data URI) dengan TTL 10 menit |
| `POST` | `/api/admin/totp/enable` | `authenticateAdmin` + CSRF | Verifikasi password + kode OTP 6 digit untuk mengaktifkan 2FA ke `.env` |
| `POST` | `/api/admin/totp/disable` | `authenticateAdmin` + CSRF | Verifikasi password + OTP aktif (anti-replay) untuk menonaktifkan 2FA |
| `GET` | `/api/admin/reports` | `authenticateAdmin`, `no-store` | Mengambil dan mendekripsi daftar aduan beserta riwayat untuk Dashboard Admin |
| `POST` | `/api/admin/reports/evidence` | `authenticateAdmin` + CSRF, `no-store` | Dekripsi & unduh berkas bukti dari panel Admin via body JSON (tanpa token di URL) |
| `GET` | `/api/admin/audit-logs` | `authenticateAdmin`, `no-store` | Mengambil log audit trail terpaginasi di database (default `limit=5`) |
| `POST` | `/api/admin/reports/update-status` | `authenticateAdmin` + CSRF | Validasi transisi status, enkripsi tanggapan & lampiran resmi Admin |
| `POST` | `/api/admin/reports/delete` | `authenticateAdmin` + CSRF + Step-Up Auth | Verifikasi ulang sandi admin & hapus permanen per tiket + file `.enc` fisik |
| `POST` | `/api/admin/reports/reset` | `authenticateAdmin` + CSRF | Hapus seluruh laporan & file bukti (dinonaktifkan pada `NODE_ENV=production`) |
