-- ==============================================================================
-- WBS INSPEKTORAT DAERAH KOTA PADANG - POSTGRESQL / SUPABASE HARDENED SCHEMA
-- Catatan: Backend server.js juga menjalankan initDb() secara otomatis saat startup.
-- Skrip ini disediakan bila tim Diskominfotik ingin memprovisikan skema secara manual.
-- ==============================================================================

-- 1. TABEL UTAMA: reports (Seluruh kolom narasi & PII terenkripsi AES-256-GCM via HKDF)
CREATE TABLE IF NOT EXISTS public.reports (
    id BIGSERIAL PRIMARY KEY,
    token VARCHAR(50) UNIQUE NOT NULL,
    token_hash VARCHAR(64),
    date_submitted VARCHAR(50) NOT NULL,
    is_anonim INTEGER NOT NULL DEFAULT 1,
    category VARCHAR(100) NOT NULL,
    title TEXT NOT NULL,                  -- Terenkripsi HKDF AES-256-GCM (v2)
    incident_date VARCHAR(50),
    location TEXT NOT NULL,               -- Terenkripsi HKDF AES-256-GCM (v2)
    description TEXT NOT NULL,            -- Terenkripsi HKDF AES-256-GCM (v2)
    file_name VARCHAR(255),
    file_data TEXT,                       -- Referensi enc:<uuid>.enc terenkripsi atau encdata:...
    status VARCHAR(50) NOT NULL DEFAULT 'Diajukan',
    reporter_name TEXT,                   -- Terenkripsi HKDF AES-256-GCM (v2)
    reporter_nik TEXT,                    -- Terenkripsi HKDF AES-256-GCM (v2)
    reporter_email TEXT,                  -- Terenkripsi HKDF AES-256-GCM (v2)
    reporter_hp TEXT,                     -- Terenkripsi HKDF AES-256-GCM (v2)
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reports_token ON public.reports (token);
CREATE INDEX IF NOT EXISTS idx_reports_token_hash ON public.reports (token_hash);
CREATE INDEX IF NOT EXISTS idx_reports_status ON public.reports (status);
CREATE INDEX IF NOT EXISTS idx_reports_date ON public.reports (date_submitted DESC);

-- 2. TABEL RIWAYAT: report_history (Catatan komunikasi 2 arah terenkripsi)
CREATE TABLE IF NOT EXISTS public.report_history (
    id BIGSERIAL PRIMARY KEY,
    report_token VARCHAR(50) NOT NULL REFERENCES public.reports(token) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL,
    note TEXT,                            -- Terenkripsi HKDF AES-256-GCM (v2)
    date VARCHAR(50) NOT NULL,
    is_user_msg INTEGER NOT NULL DEFAULT 0,
    file_name VARCHAR(255),
    file_data TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_history_token ON public.report_history (report_token);

-- 3. TABEL SESI ADMIN: admin_sessions (Mendukung pencabutan sesi instan di server)
CREATE TABLE IF NOT EXISTS public.admin_sessions (
    jti VARCHAR(64) PRIMARY KEY,
    username VARCHAR(100) NOT NULL,
    csrf_token VARCHAR(64) NOT NULL,
    created_at BIGINT NOT NULL,
    last_activity BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    ip_address VARCHAR(100),
    revoked INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON public.admin_sessions (username);

-- 4. TABEL LOG AUDIT TRAIL & SECURITY STATE (Diakses eksklusif oleh backend)
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id BIGSERIAL PRIMARY KEY,
    created_at VARCHAR(50) NOT NULL,
    level VARCHAR(20) NOT NULL,
    action VARCHAR(60) NOT NULL,
    actor VARCHAR(100) NOT NULL,
    message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_level ON public.audit_logs (level);

CREATE TABLE IF NOT EXISTS public.security_kv (
    k VARCHAR(128) PRIMARY KEY,
    v TEXT NOT NULL,
    expires_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_security_kv_exp ON public.security_kv (expires_at);

-- 5. ROW LEVEL SECURITY (RLS) — BLOKIR AKSES PUBLIK REST/CLIENT LANGSUNG
-- Aplikasi mengakses database eksklusif melalui backend Node.js (pg.Pool) berkredensial server.
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_kv ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public can insert reports" ON public.reports;
DROP POLICY IF EXISTS "Public can view report by token" ON public.reports;
DROP POLICY IF EXISTS "Public can insert history" ON public.report_history;
DROP POLICY IF EXISTS "Public can view history by token" ON public.report_history;

CREATE POLICY "Deny direct client access on reports"
ON public.reports FOR ALL TO anon, authenticated
USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct client access on report_history"
ON public.report_history FOR ALL TO anon, authenticated
USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct client access on admin_sessions"
ON public.admin_sessions FOR ALL TO anon, authenticated
USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct client access on audit_logs"
ON public.audit_logs FOR ALL TO anon, authenticated
USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct client access on security_kv"
ON public.security_kv FOR ALL TO anon, authenticated
USING (false) WITH CHECK (false);

-- 6. BUCKET STORAGE (JIKA MEMAKAI SUPABASE STORAGE):
-- Pastikan Bucket "wbs-evidence" berstatus PRIVATE (Public Bucket = OFF).
