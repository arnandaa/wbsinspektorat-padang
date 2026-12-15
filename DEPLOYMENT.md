# Panduan Deployment Staging & Produksi — WBS Inspektorat Kota Padang

Panduan ini disiapkan untuk tim Inspektorat dan Diskominfotik Kota Padang saat memasang aplikasi di server staging maupun produksi (`wbs.padang.go.id`).

---

## 1. Kebutuhan Runtime Server (Linux Ubuntu 22.04/24.04 LTS)
- **Node.js:** v20 LTS atau v22 LTS (minimal `>= 20.0.0`)
- **Database:** PostgreSQL 15+ (on-premise di server yang sama `127.0.0.1:5432` atau Supabase ber-SSL)
- **Process Manager:** PM2 (`npm install -g pm2`)
- **Reverse Proxy:** Nginx dengan SSL/TLS 1.2 & 1.3 (`deploy/nginx-wbs.conf`)

---

## 2. Langkah Pemasangan di Server Staging / Produksi

### 2.1 Setup PostgreSQL
```bash
sudo apt update && sudo apt install -y postgresql postgresql-contrib
sudo -u postgres psql -c "CREATE USER wbs_user WITH PASSWORD 'GANTI_PASSWORD_DB_KUAT';"
sudo -u postgres psql -c "CREATE DATABASE wbs_padang OWNER wbs_user;"
```
*(Tabel `reports`, `report_history`, dan `admin_sessions` dibuat otomatis oleh `server.js` saat startup, atau gunakan DDL pada `supabase_schema.sql`.)*

### 2.2 Setup Aplikasi Node.js & `.env`
```bash
git clone https://github.com/arnandaa/wbsinspektorat-padang.git /opt/wbs-inspektorat
cd /opt/wbs-inspektorat
npm ci --omit=dev
cp .env.example .env
```

Buat kunci acak & hash password admin (cost 12):
```bash
# Generate SESSION_SECRET dan ENCRYPTION_KEY (masing-masing 64 hex)
node -e "const c=require('crypto'); console.log('SESSION_SECRET=' + c.randomBytes(32).toString('hex')); console.log('ENCRYPTION_KEY=' + c.randomBytes(32).toString('hex'));"

# Generate bcrypt hash untuk ADMIN_PASSWORD_HASH
node -e "const b=require('bcryptjs'); console.log('ADMIN_PASSWORD_HASH=' + b.hashSync('GantiPasswordKuatMin10Karakter!', 12));"
```

Opsional — aktifkan **2FA TOTP Authenticator** untuk login Admin (Kriteria 4 BSSN):
```bash
# Generate Base32 secret 20-byte untuk di-scan/masukkan ke Google Authenticator
node -e "const c=require('crypto'); const a='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; const bytes=c.randomBytes(20); let bits=0,val=0,out=''; for(const b of bytes){val=(val<<8)|b;bits+=8;while(bits>=5){out+=a[(val>>>(bits-5))&31];bits-=5;}} console.log('ADMIN_TOTP_SECRET='+out);"
```

Kunci izin file `.env` dan folder `storage/`:
```bash
chmod 600 .env
mkdir -p storage/evidence
chmod 700 storage storage/evidence
```

### 2.3 Jalankan dengan PM2 & Nginx
```bash
pm2 start deploy/ecosystem.config.js
pm2 save
pm2 startup

sudo cp deploy/nginx-wbs.conf /etc/nginx/sites-available/wbs-padang
sudo ln -s /etc/nginx/sites-available/wbs-padang /etc/nginx/sites-enabled/wbs-padang
sudo nginx -t && sudo systemctl reload nginx
```

### 2.4 Firewall & Logrotate (Kriteria 33, 37, 74 BSSN)
```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
# Batasi SSH hanya dari VPN/IP internal Pemko Padang sebelum mengaktifkan UFW
sudo ufw enable
sudo timedatectl set-ntp true
```

---

## 3. Verifikasi Pra-Pentest Staging (`SKILL bssn.md`)
Setelah staging aktif pada domain HTTPS sementara (mis. `https://staging-wbs.padang.go.id`), uji hal berikut:
1. `curl -sI https://staging-wbs.padang.go.id` (pastikan ada `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, dan tidak ada `X-Powered-By` atau versi Nginx).
2. Cek akses file sensitif harus mengembalikan `403` atau `404`: `/.env`, `/.git/config`, `/server.js`, `/reports_backup.json`, `/supabase_schema.sql`.
3. Cek CORS dengan `Origin: https://situs-asing-uji.com` harus ditolak (`403`).
4. Jalankan `testssl.sh` / SSL Labs memastikan hanya TLS 1.2 & 1.3 aktif.
