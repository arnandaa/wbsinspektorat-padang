require('dotenv').config();

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 8000;
const IS_PROD = process.env.NODE_ENV === 'production';
const IS_VERCEL = Boolean(process.env.VERCEL);
const LOG_FILE = path.join(__dirname, 'server.log');
const EVIDENCE_DIR = path.join(__dirname, 'storage', 'evidence');

const SESSION_MAX_MS = 8 * 60 * 60 * 1000; // 8 hours absolute cap
const SESSION_IDLE_MS = 30 * 60 * 1000; // 30 minutes inactivity timeout
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const ALLOWED_CATEGORIES = new Set([
    'Korupsi',
    'Pungli',
    'Gratifikasi',
    'Benturan Kepentingan',
    'Penyalahgunaan Wewenang',
    'Pelanggaran Disiplin'
]);

const ALLOWED_STATUSES = new Set([
    'Diajukan',
    'Diverifikasi',
    'Ditindaklanjuti',
    'Selesai',
    'Ditolak'
]);

// Sequential state-machine guard to prevent unauthorized ticket regression
const ALLOWED_STATUS_TRANSITIONS = {
    Diajukan: new Set(['Diajukan', 'Diverifikasi', 'Ditindaklanjuti', 'Selesai', 'Ditolak']),
    Diverifikasi: new Set(['Diverifikasi', 'Ditindaklanjuti', 'Selesai', 'Ditolak']),
    Ditindaklanjuti: new Set(['Ditindaklanjuti', 'Selesai', 'Ditolak']),
    Selesai: new Set(['Selesai']),
    Ditolak: new Set(['Ditolak'])
};

const ALLOWED_FILE_EXTENSIONS = new Set(['pdf', 'jpg', 'jpeg', 'png', 'mp4', 'mov', 'heic']);

const COMMON_WEAK_PASSWORDS = new Set([
    'admin123', 'admin123!', 'admin12345', 'password', 'password123', 'password123!',
    'password2026!', 'qwerty123', 'qwerty123!', 'inspektorat123', 'inspektorat123!',
    'padang123', 'padang123!', 'wbs123456', '12345678', '1234567890'
]);

// Fail-fast on production if cryptographic secrets are missing or insecure
function getSessionSecret() {
    const secret = process.env.SESSION_SECRET;
    const isDefault = !secret || secret === 'wbs-padang-default-secret-key-change-in-env' || secret.length < 32;
    if (IS_PROD && isDefault) {
        throw new Error('SESSION_SECRET wajib disetel minimal 32 karakter acak pada mode production.');
    }
    return secret || crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = getSessionSecret();

function getEncryptionKeyBuffer() {
    const hex = process.env.ENCRYPTION_KEY;
    if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
        if (IS_PROD) {
            throw new Error('ENCRYPTION_KEY wajib disetel (64 karakter hex / 32 byte) pada mode production.');
        }
        return null;
    }
    return Buffer.from(hex, 'hex');
}

const ENCRYPTION_KEY_BUF = getEncryptionKeyBuffer();

if (!IS_VERCEL && !fs.existsSync(EVIDENCE_DIR)) {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
}

// Trust first reverse-proxy hop (Nginx / Vercel) so req.ip and rate limits reflect real client IPs
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Database-backed rate-lockout, TOTP anti-replay, and lightweight audit logging
const loginAttempts = new Map();

function writeLog(level, message, meta = {}) {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] [${level}] ${message}\n`;
    if (!IS_VERCEL) {
        fs.appendFile(LOG_FILE, logMessage, (err) => {
            if (err) console.error('Error writing to log file:', err);
        });
    }
    console.log(`[${level}] ${message}`);

    if (typeof isDbInitialized !== 'undefined' && isDbInitialized && pool) {
        const action = String(meta.action || level).slice(0, 60);
        const actor = String(meta.actor || 'system').slice(0, 100);
        pool.query(
            'INSERT INTO audit_logs (created_at, level, action, actor, message) VALUES ($1, $2, $3, $4, $5)',
            [timestamp, String(level).slice(0, 20), action, actor, String(message).slice(0, 1000)]
        ).catch(() => {
            // Do not crash request flow on background audit log write
        });
    }
}

function formatError(err) {
    if (!err) return 'Unknown error';
    if (err.errors && Array.isArray(err.errors)) {
        return err.errors.map(e => e.message).join('; ');
    }
    return err.message || err.toString();
}

// Security headers with strict CSP (no unsafe-inline scripts, self-hosted assets)
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            scriptSrcAttr: ["'none'"],
            styleSrc: ["'self'"],
            fontSrc: ["'self'"],
            imgSrc: ["'self'", 'data:', 'blob:'],
            mediaSrc: ["'self'"],
            connectSrc: ["'self'"],
            manifestSrc: ["'self'"],
            workerSrc: ["'self'"],
            frameSrc: ["'none'"],
            frameAncestors: ["'none'"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"]
        }
    },
    hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
    },
    noSniff: true,
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' }
}));

app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    next();
});

// Strict CORS whitelist
const defaultOrigins = IS_PROD
    ? ['https://wbs.padang.go.id']
    : [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
const corsWhitelist = new Set(allowedOrigins.length > 0 ? allowedOrigins : defaultOrigins);

app.use(cors({
    origin: (origin, callback) => {
        // Same-origin / non-browser requests have no Origin header
        if (!origin || corsWhitelist.has(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Origin tidak diizinkan oleh kebijakan CORS'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    credentials: true
}));

app.use((err, req, res, next) => {
    if (err && err.message && err.message.includes('CORS')) {
        writeLog('WARN', `CORS blocked origin ${req.headers.origin} on ${req.url} from IP: ${req.ip}`);
        return res.status(403).json({ success: false, message: 'Akses ditolak oleh kebijakan CORS.' });
    }
    next(err);
});

const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Terlalu banyak permintaan. Silakan coba lagi dalam 15 menit.' },
    handler: (req, res, next, options) => {
        writeLog('WARN', `Rate limit exceeded on ${req.url} from IP: ${req.ip}`);
        res.status(429).json(options.message);
    }
});

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { success: false, message: 'Terlalu banyak percobaan login. Silakan coba lagi dalam 15 menit.' },
    handler: (req, res, next, options) => {
        writeLog('WARN', `Login rate limit exceeded from IP: ${req.ip}`);
        res.status(429).json(options.message);
    }
});

const reportSubmitLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Batas pengiriman pengaduan tercapai sementara. Silakan coba beberapa saat lagi.' }
});

const commentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Terlalu banyak pesan tambahan dikirim. Silakan tunggu beberapa menit.' }
});

const trackLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Terlalu banyak permintaan pelacakan. Silakan coba lagi nanti.' },
    handler: (req, res, next, options) => {
        writeLog('WARN', `Track rate limit exceeded from IP: ${req.ip}`);
        res.status(429).json(options.message);
    }
});

app.use('/api/', generalLimiter);
app.use(express.json({ limit: '10mb' }));

// Prevent browser/proxy caching on sensitive API responses
app.use(['/api/admin', '/api/reports/track', '/api/login', '/api/auth'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

// Defense-in-depth block on sensitive or non-public project files
app.use((req, res, next) => {
    const forbiddenPatterns = [
        /^\/\.env/i,
        /^\/\.git/i,
        /^\/node_modules/i,
        /^\/server\.(js|log)/i,
        /^\/package(-lock)?\.json/i,
        /^\/wbs_database\.db/i,
        /^\/reports(_backup)?\.json/i,
        /\.sql$/i,
        /\.md$/i,
        /^\/api\/index\.js$/i,
        /^\/(backend|frontend|tools|storage|deploy)(\/|$)/i
    ];
    if (forbiddenPatterns.some(regex => regex.test(req.path))) {
        writeLog('WARN', `Blocked access attempt to restricted path: ${req.path} from IP: ${req.ip}`);
        return res.status(403).json({ success: false, message: 'Akses ditolak.' });
    }
    next();
});

// Serve only public/ statically; root directory must never be exposed
app.use(express.static(path.join(__dirname, 'public'), {
    dotfiles: 'deny',
    index: 'index.html'
}));

// HTTPS enforcement behind reverse proxy in production
app.use((req, res, next) => {
    if (IS_PROD && req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto'] !== 'https') {
        return res.redirect(301, `https://${req.hostname}${req.url}`);
    }
    next();
});

// HKDF-SHA256 domain-separated AES-256-GCM cryptography & blind token indexing
const ENCRYPTION_ALGO = 'aes-256-gcm';
const FILE_ENC_MAGIC = Buffer.from('WBSENC1', 'ascii');
const HKDF_SALT = Buffer.from('wbs-inspektorat-kota-padang-hkdf-v2', 'utf8');

function deriveDomainKey(infoLabel) {
    if (!ENCRYPTION_KEY_BUF) return null;
    return Buffer.from(crypto.hkdfSync('sha256', ENCRYPTION_KEY_BUF, HKDF_SALT, Buffer.from(infoLabel, 'utf8'), 32));
}

const KEY_PII = deriveDomainKey('wbs-padang-pii-v2');
const KEY_CONTENT = deriveDomainKey('wbs-padang-content-v2');
const KEY_FILE = deriveDomainKey('wbs-padang-evidence-v2');
const KEY_BLIND = deriveDomainKey('wbs-padang-token-hmac-v2');
const KEY_AUTH = deriveDomainKey('wbs-padang-auth-v2');

function computeTokenHash(token) {
    const clean = String(token || '').trim().toUpperCase();
    const hmacKey = KEY_BLIND || Buffer.from(SESSION_SECRET, 'utf8');
    return crypto.createHmac('sha256', hmacKey).update(clean).digest('hex');
}

function maskToken(token) {
    const s = String(token || '');
    if (s.length <= 12) return 'WBS-***';
    return `${s.slice(0, 8)}********${s.slice(-4)}`;
}

function encryptTextWithKey(text, keyBuf) {
    if (text === null || text === undefined || text === '') return text;
    if (!keyBuf) {
        if (IS_PROD) throw new Error('ENCRYPTION_KEY tidak tersedia');
        return text;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGO, keyBuf, iv);
    let encrypted = cipher.update(String(text), 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `v2:${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decryptTextWithKey(stored, keyBuf) {
    if (!stored || typeof stored !== 'string' || !ENCRYPTION_KEY_BUF) return stored;
    if (stored.startsWith('v2:')) {
        const parts = stored.split(':');
        if (parts.length !== 4 || !keyBuf) return stored;
        try {
            const [, ivHex, authTagHex, encrypted] = parts;
            const decipher = crypto.createDecipheriv(ENCRYPTION_ALGO, keyBuf, Buffer.from(ivHex, 'hex'));
            decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
            let decrypted = decipher.update(encrypted, 'hex', 'utf8');
            decrypted += decipher.final('utf8');
            return decrypted;
        } catch (e) {
            writeLog('WARN', `v2 decryption failed: ${e.message}`);
            return stored;
        }
    }
    // Backward compatibility with v1 raw-key AES-256-GCM ciphertexts
    if (/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]*$/i.test(stored)) {
        try {
            const [ivHex, authTagHex, encrypted] = stored.split(':');
            const decipher = crypto.createDecipheriv(ENCRYPTION_ALGO, ENCRYPTION_KEY_BUF, Buffer.from(ivHex, 'hex'));
            decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
            let decrypted = decipher.update(encrypted, 'hex', 'utf8');
            decrypted += decipher.final('utf8');
            return decrypted;
        } catch (e) {
            writeLog('WARN', `v1 decryption failed: ${e.message}`);
            return stored;
        }
    }
    return stored;
}

function encryptBufferWithKey(buf, keyBuf) {
    if (!keyBuf) {
        if (IS_PROD) throw new Error('ENCRYPTION_KEY tidak tersedia untuk berkas');
        return buf;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGO, keyBuf, iv);
    const ciphertext = Buffer.concat([cipher.update(buf), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([FILE_ENC_MAGIC, iv, authTag, ciphertext]);
}

function decryptBufferWithKey(encBuf, keyBuf) {
    if (!Buffer.isBuffer(encBuf)) return null;
    if (encBuf.length >= 35 && encBuf.slice(0, 7).equals(FILE_ENC_MAGIC)) {
        if (!keyBuf) return null;
        const iv = encBuf.slice(7, 19);
        const tag = encBuf.slice(19, 35);
        const ciphertext = encBuf.slice(35);
        const decipher = crypto.createDecipheriv(ENCRYPTION_ALGO, keyBuf, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    }
    return encBuf;
}

const encryptPii = (t) => encryptTextWithKey(t, KEY_PII);
const decryptPii = (t) => decryptTextWithKey(t, KEY_PII);
const encryptContent = (t) => encryptTextWithKey(t, KEY_CONTENT);
const decryptContent = (t) => decryptTextWithKey(t, KEY_CONTENT);

// Database adapter (PostgreSQL primary, SQLite local fallback)
const postgresUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.STORAGE_URL;
const usePostgres = !!postgresUrl;
let pool;

if (usePostgres) {
    const sslConfig = postgresUrl &&
        !postgresUrl.includes('localhost') &&
        !postgresUrl.includes('127.0.0.1')
        ? { rejectUnauthorized: false }
        : false;

    const pgPool = new Pool({
        connectionString: postgresUrl,
        ssl: sslConfig
    });

    pool = {
        isPostgres: true,
        query: (text, params) => pgPool.query(text, params),
        connect: () => pgPool.connect(),
        end: () => pgPool.end()
    };
} else if (IS_VERCEL) {
    writeLog('WARN', 'DATABASE_URL belum disetel di Vercel. Database berjalan dalam mode aman.');
    pool = {
        isPostgres: false,
        query: async () => ({ rows: [] }),
        connect: async () => ({
            query: async () => ({ rows: [] }),
            release: () => {}
        }),
        end: async () => {}
    };
} else {
    const sqlite3 = require('sqlite3').verbose();
    const sqliteDb = new sqlite3.Database(path.join(__dirname, 'wbs_database.db'));

    const sqliteQuery = (sql, params = []) => {
        const normalizedSql = sql.replace(/\$\d+/g, '?');
        return new Promise((resolve, reject) => {
            const isSelect = /^\s*(select|pragma|with)/i.test(normalizedSql);
            if (isSelect) {
                sqliteDb.all(normalizedSql, params, (err, rows) => {
                    if (err) return reject(err);
                    resolve({ rows });
                });
            } else {
                sqliteDb.run(normalizedSql, params, function (err) {
                    if (err) return reject(err);
                    resolve({ rows: [], lastID: this.lastID, changes: this.changes });
                });
            }
        });
    };

    pool = {
        isPostgres: false,
        query: (text, params) => sqliteQuery(text, params),
        connect: async () => ({
            query: (text, params) => sqliteQuery(text, params),
            release: () => {}
        }),
        end: () => new Promise((resolve, reject) => {
            sqliteDb.close((err) => (err ? reject(err) : resolve()));
        })
    };
}

async function initDb() {
    if (IS_VERCEL && !pool.isPostgres) return;
    const client = await pool.connect();
    try {
        const idType = pool.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';

        await client.query(`
            CREATE TABLE IF NOT EXISTS reports (
                id ${idType},
                token VARCHAR(50) UNIQUE NOT NULL,
                token_hash VARCHAR(64),
                date_submitted VARCHAR(50) NOT NULL,
                is_anonim INTEGER NOT NULL DEFAULT 1,
                category VARCHAR(100) NOT NULL,
                title TEXT NOT NULL,
                incident_date VARCHAR(50),
                location TEXT NOT NULL,
                description TEXT NOT NULL,
                file_name VARCHAR(255),
                file_data TEXT,
                status VARCHAR(50) NOT NULL DEFAULT 'Diajukan',
                reporter_name TEXT,
                reporter_nik TEXT,
                reporter_email TEXT,
                reporter_hp TEXT
            );
        `);

        // Ensure token_hash column exists on pre-existing DBs
        if (pool.isPostgres) {
            await client.query('ALTER TABLE reports ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64);');
        } else {
            const colsRes = await client.query('PRAGMA table_info(reports);');
            const hasTokenHash = colsRes.rows.some((c) => c.name === 'token_hash');
            if (!hasTokenHash) {
                await client.query('ALTER TABLE reports ADD COLUMN token_hash VARCHAR(64);');
            }
        }

        await client.query(`
            CREATE TABLE IF NOT EXISTS report_history (
                id ${idType},
                report_token VARCHAR(50) NOT NULL REFERENCES reports(token) ON DELETE CASCADE,
                status VARCHAR(50) NOT NULL,
                note TEXT,
                date VARCHAR(50) NOT NULL,
                is_user_msg INTEGER NOT NULL DEFAULT 0,
                file_name VARCHAR(255),
                file_data TEXT
            );
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS admin_sessions (
                jti VARCHAR(64) PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                csrf_token VARCHAR(64) NOT NULL,
                created_at BIGINT NOT NULL,
                last_activity BIGINT NOT NULL,
                expires_at BIGINT NOT NULL,
                ip_address VARCHAR(100),
                revoked INTEGER NOT NULL DEFAULT 0
            );
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id ${idType},
                created_at VARCHAR(50) NOT NULL,
                level VARCHAR(20) NOT NULL,
                action VARCHAR(60) NOT NULL,
                actor VARCHAR(100) NOT NULL,
                message TEXT NOT NULL
            );
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS security_kv (
                k VARCHAR(128) PRIMARY KEY,
                v TEXT NOT NULL,
                expires_at BIGINT
            );
        `);

        await client.query('CREATE INDEX IF NOT EXISTS idx_reports_token ON reports(token);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_reports_token_hash ON reports(token_hash);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_history_token ON report_history(report_token);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_sessions_user ON admin_sessions(username);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_audit_level ON audit_logs(level);');
        await client.query('CREATE INDEX IF NOT EXISTS idx_security_kv_exp ON security_kv(expires_at);');

        writeLog('SYSTEM', `${pool.isPostgres ? 'PostgreSQL' : 'SQLite'} database initialized successfully.`);
    } catch (err) {
        writeLog('ERROR', `Failed to initialize database: ${formatError(err)}`);
        throw err;
    } finally {
        client.release();
    }
}

function upgradeLegacyDiskFile(storedData) {
    if (!storedData || !KEY_FILE || IS_VERCEL) return storedData;
    if (storedData.startsWith('file:')) {
        const key = path.basename(storedData.slice(5));
        if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(key)) return storedData;
        const oldPath = path.join(EVIDENCE_DIR, key);
        if (!oldPath.startsWith(EVIDENCE_DIR) || !fs.existsSync(oldPath)) return storedData;
        const raw = fs.readFileSync(oldPath);
        const encBuf = encryptBufferWithKey(raw, KEY_FILE);
        const encKey = `${crypto.randomUUID()}.enc`;
        const encPath = path.join(EVIDENCE_DIR, encKey);
        fs.writeFileSync(encPath, encBuf, { mode: 0o600 });
        try { fs.unlinkSync(oldPath); } catch { /* ignore */ }
        return `enc:${encKey}`;
    }
    if (storedData.startsWith('data:')) {
        const match = storedData.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return storedData;
        const raw = Buffer.from(match[2], 'base64');
        const encBuf = encryptBufferWithKey(raw, KEY_FILE);
        const encKey = `${crypto.randomUUID()}.enc`;
        const encPath = path.join(EVIDENCE_DIR, encKey);
        fs.writeFileSync(encPath, encBuf, { mode: 0o600 });
        return `enc:${encKey}`;
    }
    return storedData;
}

async function migratePlaintextToEncrypted() {
    if ((IS_VERCEL && !pool.isPostgres) || !ENCRYPTION_KEY_BUF) return;
    try {
        const rRes = await pool.query('SELECT id, token, token_hash, title, location, description, file_data, reporter_name, reporter_nik, reporter_email, reporter_hp FROM reports');
        let migratedReports = 0;
        for (const r of rRes.rows) {
            const needTokenHash = !r.token_hash;
            const needContent = (r.title && !r.title.startsWith('v2:')) ||
                (r.location && !r.location.startsWith('v2:')) ||
                (r.description && !r.description.startsWith('v2:'));
            const needPiiUpgrade = [r.reporter_name, r.reporter_nik, r.reporter_email, r.reporter_hp]
                .some((v) => v && !v.startsWith('v2:'));
            const needFileUpgrade = r.file_data && (r.file_data.startsWith('file:') || r.file_data.startsWith('data:'));

            if (!needTokenHash && !needContent && !needPiiUpgrade && !needFileUpgrade) continue;

            const newTokenHash = r.token_hash || computeTokenHash(r.token);
            const newTitle = r.title && !r.title.startsWith('v2:') ? encryptContent(decryptContent(r.title)) : r.title;
            const newLocation = r.location && !r.location.startsWith('v2:') ? encryptContent(decryptContent(r.location)) : r.location;
            const newDesc = r.description && !r.description.startsWith('v2:') ? encryptContent(decryptContent(r.description)) : r.description;
            const newName = r.reporter_name && !r.reporter_name.startsWith('v2:') ? encryptPii(decryptPii(r.reporter_name)) : r.reporter_name;
            const newNik = r.reporter_nik && !r.reporter_nik.startsWith('v2:') ? encryptPii(decryptPii(r.reporter_nik)) : r.reporter_nik;
            const newEmail = r.reporter_email && !r.reporter_email.startsWith('v2:') ? encryptPii(decryptPii(r.reporter_email)) : r.reporter_email;
            const newHp = r.reporter_hp && !r.reporter_hp.startsWith('v2:') ? encryptPii(decryptPii(r.reporter_hp)) : r.reporter_hp;
            const newFileData = needFileUpgrade ? upgradeLegacyDiskFile(r.file_data) : r.file_data;

            await pool.query(`
                UPDATE reports
                SET token_hash = $1, title = $2, location = $3, description = $4,
                    reporter_name = $5, reporter_nik = $6, reporter_email = $7, reporter_hp = $8, file_data = $9
                WHERE id = $10
            `, [newTokenHash, newTitle, newLocation, newDesc, newName, newNik, newEmail, newHp, newFileData, r.id]);
            migratedReports++;
        }

        const hRes = await pool.query('SELECT id, note, file_data FROM report_history');
        let migratedHistory = 0;
        for (const h of hRes.rows) {
            const needNote = h.note && !h.note.startsWith('v2:');
            const needFile = h.file_data && (h.file_data.startsWith('file:') || h.file_data.startsWith('data:'));
            if (!needNote && !needFile) continue;

            const newNote = needNote ? encryptContent(decryptContent(h.note)) : h.note;
            const newFileData = needFile ? upgradeLegacyDiskFile(h.file_data) : h.file_data;
            await pool.query('UPDATE report_history SET note = $1, file_data = $2 WHERE id = $3', [newNote, newFileData, h.id]);
            migratedHistory++;
        }

        if (migratedReports > 0 || migratedHistory > 0) {
            writeLog('SYSTEM', `Upgraded ${migratedReports} reports and ${migratedHistory} history entries to HKDF AES-256-GCM.`);
        }
    } catch (err) {
        writeLog('WARN', `Plaintext-to-encrypted upgrade skipped/partial: ${formatError(err)}`);
    }
}

async function migrateFromJson() {
    if (!pool.isPostgres || IS_PROD) return;
    const jsonPath = path.join(__dirname, 'reports.json');
    if (!fs.existsSync(jsonPath)) return;

    try {
        const countRes = await pool.query('SELECT COUNT(*) as count FROM reports');
        const count = parseInt(countRes.rows[0].count, 10);
        if (count > 0) return;

        const reports = JSON.parse(fs.readFileSync(jsonPath, 'utf8') || '[]');
        if (reports.length === 0) return;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const report of reports) {
                await client.query(`
                    INSERT INTO reports (token, date_submitted, is_anonim, category, title, incident_date, location, description, file_name, file_data, status, reporter_name, reporter_nik, reporter_email, reporter_hp)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                    ON CONFLICT (token) DO NOTHING
                `, [
                    report.token, report.dateSubmitted, report.isAnonim ? 1 : 0, report.category,
                    report.title, report.incidentDate, report.location, report.description,
                    report.fileName || null, report.fileData || null, report.status || 'Diajukan',
                    report.reporterName || null, report.reporterNik || null,
                    report.reporterEmail || null, report.reporterHp || null
                ]);
                if (Array.isArray(report.history)) {
                    for (const hist of report.history) {
                        await client.query(`
                            INSERT INTO report_history (report_token, status, note, date, is_user_msg, file_name, file_data)
                            VALUES ($1, $2, $3, $4, $5, $6, $7)
                        `, [report.token, hist.status, hist.note || null, hist.date, hist.isUserMsg ? 1 : 0, hist.fileName || null, hist.fileData || null]);
                    }
                }
            }
            await client.query('COMMIT');
            writeLog('INFO', `Migrated ${reports.length} reports from JSON to PostgreSQL.`);
        } catch (txErr) {
            await client.query('ROLLBACK');
            throw txErr;
        } finally {
            client.release();
        }
    } catch (err) {
        writeLog('ERROR', `JSON migration error: ${formatError(err)}`);
    }
}

let isDbInitialized = false;
let dbInitPromise = null;

function ensureDbInit() {
    if (!dbInitPromise) {
        dbInitPromise = (async () => {
            await initDb();
            await migrateFromJson();
            await migratePlaintextToEncrypted();
            isDbInitialized = true;
        })();
    }
    return dbInitPromise;
}

(async () => {
    try {
        await ensureDbInit();
    } catch (err) {
        writeLog('ERROR', `Database startup failed: ${formatError(err)}`);
    }
})();

app.use('/api/', async (req, res, next) => {
    if (!isDbInitialized) {
        try {
            await ensureDbInit();
        } catch (err) {
            writeLog('ERROR', `Database not ready on ${req.method} ${req.url}: ${formatError(err)}`);
            return res.status(500).json({ success: false, message: 'Database initialization error' });
        }
    }
    next();
});

// Magic-bytes validation & metadata stripping for uploaded files
const MIME_BY_EXT = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    heic: 'image/heic'
};

function matchesMagicBytes(buf, ext) {
    if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
    if (ext === 'pdf') {
        return buf.slice(0, 5).toString('ascii') === '%PDF-';
    }
    if (ext === 'jpg' || ext === 'jpeg') {
        return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (ext === 'png') {
        return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
            buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
    }
    if (ext === 'mp4' || ext === 'mov' || ext === 'heic') {
        if (buf.length < 12) return false;
        const box = buf.slice(4, 8).toString('ascii');
        if (box !== 'ftyp') return false;
        const brand = buf.slice(8, 12).toString('ascii');
        if (ext === 'heic') {
            return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand);
        }
        if (ext === 'mov') {
            return ['qt  ', 'isom', 'mp42', 'M4V '].includes(brand);
        }
        return ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash'].includes(brand);
    }
    return false;
}

// Strip EXIF/APP/COM metadata segments from JPEG buffers
function stripJpegMetadata(buf) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
    const chunks = [buf.slice(0, 2)];
    let pos = 2;
    while (pos + 1 < buf.length) {
        if (buf[pos] !== 0xff) break;
        const marker = buf[pos + 1];
        // Start of Scan (FFDA) or EOI (FFD9) -> copy remainder as-is
        if (marker === 0xda || marker === 0xd9) {
            chunks.push(buf.slice(pos));
            return Buffer.concat(chunks);
        }
        // Standalone markers (RSTn, TEM)
        if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0x00) {
            chunks.push(buf.slice(pos, pos + 2));
            pos += 2;
            continue;
        }
        if (pos + 3 >= buf.length) break;
        const segLen = buf.readUInt16BE(pos + 2);
        if (segLen < 2 || pos + 2 + segLen > buf.length) break;
        // Drop APP1..APP15 (0xE1..0xEF, including EXIF/XMP/IPTC) and COM (0xFE)
        const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
        if (!isMetadata) {
            chunks.push(buf.slice(pos, pos + 2 + segLen));
        }
        pos += 2 + segLen;
    }
    return buf;
}

// Strip text/EXIF chunks from PNG buffers
function stripPngMetadata(buf) {
    if (buf.length < 8) return buf;
    const chunks = [buf.slice(0, 8)];
    let pos = 8;
    const dropTypes = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);
    while (pos + 12 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.slice(pos + 4, pos + 8).toString('ascii');
        const total = 12 + len;
        if (pos + total > buf.length) return buf;
        if (!dropTypes.has(type)) {
            chunks.push(buf.slice(pos, pos + total));
        }
        pos += total;
        if (type === 'IEND') break;
    }
    return Buffer.concat(chunks);
}

function sanitizeDisplayFileName(name) {
    const base = path.basename(String(name || '')).replace(/[^a-zA-Z0-9._ -]/g, '_');
    return base.slice(0, 120) || 'lampiran';
}

function processUploadedAttachment(fileName, fileData) {
    if (!fileName || typeof fileName !== 'string' || fileName.trim() === '') {
        return { error: null, storedName: null, storedData: null };
    }
    const cleanName = sanitizeDisplayFileName(fileName.trim());
    const ext = cleanName.split('.').pop().toLowerCase();
    if (!ALLOWED_FILE_EXTENSIONS.has(ext)) {
        return { error: 'Format berkas tidak diizinkan. Hanya diperbolehkan: PDF, JPG, JPEG, PNG, MP4, MOV, HEIC.' };
    }
    if (!fileData || typeof fileData !== 'string') {
        return { error: 'Data berkas tidak valid.' };
    }
    const match = fileData.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
        return { error: 'Format encoding berkas tidak valid (harus Data URI Base64).' };
    }
    let buf = Buffer.from(match[2], 'base64');
    if (buf.length === 0 || buf.length > MAX_FILE_BYTES) {
        return { error: 'Ukuran berkas tidak valid atau melebihi batas maksimal 5MB.' };
    }
    if (!matchesMagicBytes(buf, ext)) {
        return { error: 'Isi biner berkas tidak sesuai dengan ekstensi yang dipilih.' };
    }
    if (ext === 'jpg' || ext === 'jpeg') buf = stripJpegMetadata(buf);
    if (ext === 'png') buf = stripPngMetadata(buf);

    if (!IS_VERCEL) {
        const encBuf = encryptBufferWithKey(buf, KEY_FILE);
        const storedKey = KEY_FILE ? `${crypto.randomUUID()}.enc` : `${crypto.randomUUID()}.${ext}`;
        const destPath = path.join(EVIDENCE_DIR, storedKey);
        fs.writeFileSync(destPath, encBuf, { mode: 0o600 });
        return { error: null, storedName: cleanName, storedData: KEY_FILE ? `enc:${storedKey}` : `file:${storedKey}` };
    }
    const safeMime = MIME_BY_EXT[ext] || 'application/octet-stream';
    if (KEY_FILE) {
        const encBuf = encryptBufferWithKey(buf, KEY_FILE);
        return { error: null, storedName: cleanName, storedData: `encdata:${safeMime};base64,${encBuf.toString('base64')}` };
    }
    return { error: null, storedName: cleanName, storedData: `data:${safeMime};base64,${buf.toString('base64')}` };
}

function readStoredAttachment(storedData, displayName) {
    if (!storedData) return null;
    const displayExt = String(displayName || '').split('.').pop().toLowerCase();
    const safeDisplay = sanitizeDisplayFileName(displayName || 'lampiran');

    if (storedData.startsWith('enc:')) {
        const key = path.basename(storedData.slice(4));
        if (!/^[a-f0-9-]+\.enc$/i.test(key)) return null;
        const fullPath = path.join(EVIDENCE_DIR, key);
        if (!fullPath.startsWith(EVIDENCE_DIR) || !fs.existsSync(fullPath)) return null;
        const rawEnc = fs.readFileSync(fullPath);
        const plainBuf = decryptBufferWithKey(rawEnc, KEY_FILE);
        if (!plainBuf) return null;
        return {
            buffer: plainBuf,
            mime: MIME_BY_EXT[displayExt] || 'application/octet-stream',
            fileName: safeDisplay
        };
    }
    if (storedData.startsWith('file:')) {
        const key = path.basename(storedData.slice(5));
        if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(key)) return null;
        const fullPath = path.join(EVIDENCE_DIR, key);
        if (!fullPath.startsWith(EVIDENCE_DIR) || !fs.existsSync(fullPath)) return null;
        const ext = key.split('.').pop().toLowerCase();
        return {
            buffer: fs.readFileSync(fullPath),
            mime: MIME_BY_EXT[ext] || 'application/octet-stream',
            fileName: safeDisplay
        };
    }
    if (storedData.startsWith('encdata:')) {
        const match = storedData.match(/^encdata:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return null;
        const plainBuf = decryptBufferWithKey(Buffer.from(match[2], 'base64'), KEY_FILE);
        if (!plainBuf) return null;
        return {
            buffer: plainBuf,
            mime: match[1],
            fileName: safeDisplay
        };
    }
    const match = storedData.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return null;
    return {
        buffer: Buffer.from(match[2], 'base64'),
        mime: match[1],
        fileName: safeDisplay
    };
}

function safeDeleteStoredFiles(fileDataList) {
    if (IS_VERCEL || !Array.isArray(fileDataList)) return;
    for (const storedData of fileDataList) {
        if (!storedData || typeof storedData !== 'string') continue;
        let key = null;
        if (storedData.startsWith('enc:')) key = path.basename(storedData.slice(4));
        else if (storedData.startsWith('file:')) key = path.basename(storedData.slice(5));
        if (!key || !/^[a-f0-9-]+\.(enc|[a-z0-9]+)$/i.test(key)) continue;
        const fullPath = path.join(EVIDENCE_DIR, key);
        if (fullPath.startsWith(EVIDENCE_DIR) && fs.existsSync(fullPath)) {
            try { fs.unlinkSync(fullPath); } catch (e) { writeLog('WARN', `Evidence delete error: ${e.message}`); }
        }
    }
}

// RFC 6238 TOTP management, anti-replay tracking, and credential helpers
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const usedTotpCounters = new Map();
const pendingTotpSecrets = new Map();

function generateBase32Secret(byteLength = 20) {
    const bytes = crypto.randomBytes(byteLength);
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) {
        output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }
    return output;
}

function decodeBase32(str) {
    const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0;
    let value = 0;
    const out = [];
    for (const ch of clean) {
        const idx = BASE32_ALPHABET.indexOf(ch);
        if (idx === -1) continue;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}

function verifyTotp(secretBase32, code) {
    if (!/^\d{6}$/.test(String(code || ''))) return { valid: false, counter: null };
    const key = decodeBase32(secretBase32);
    if (key.length === 0) return { valid: false, counter: null };
    const counter = Math.floor(Date.now() / 1000 / 30);
    for (const delta of [-1, 0, 1]) {
        const stepCounter = counter + delta;
        const buf = Buffer.alloc(8);
        buf.writeBigUInt64BE(BigInt(stepCounter));
        const hmac = crypto.createHmac('sha1', key).update(buf).digest();
        const offset = hmac[hmac.length - 1] & 0x0f;
        const bin = ((hmac[offset] & 0x7f) << 24) |
            ((hmac[offset + 1] & 0xff) << 16) |
            ((hmac[offset + 2] & 0xff) << 8) |
            (hmac[offset + 3] & 0xff);
        const otp = String(bin % 1000000).padStart(6, '0');
        if (crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(String(code)))) {
            return { valid: true, counter: stepCounter };
        }
    }
    return { valid: false, counter: null };
}

async function getSecurityKv(key) {
    try {
        const res = await pool.query('SELECT v, expires_at FROM security_kv WHERE k = $1', [key]);
        if (res.rows.length === 0) return null;
        const row = res.rows[0];
        if (row.expires_at && Date.now() > Number(row.expires_at)) {
            await pool.query('DELETE FROM security_kv WHERE k = $1', [key]);
            return null;
        }
        return JSON.parse(row.v);
    } catch {
        return null;
    }
}

async function setSecurityKv(key, valueObj, expiresAtMs = null) {
    const valStr = JSON.stringify(valueObj);
    try {
        await pool.query('DELETE FROM security_kv WHERE k = $1', [key]);
        await pool.query('INSERT INTO security_kv (k, v, expires_at) VALUES ($1, $2, $3)', [key, valStr, expiresAtMs]);
    } catch {
        // Fallback already in memory maps
    }
}

async function setSecurityKvStrict(key, valueObj, expiresAtMs = null) {
    const valStr = JSON.stringify(valueObj);
    await pool.query('DELETE FROM security_kv WHERE k = $1', [key]);
    await pool.query('INSERT INTO security_kv (k, v, expires_at) VALUES ($1, $2, $3)', [key, valStr, expiresAtMs]);
}

async function deleteSecurityKv(key) {
    try {
        await pool.query('DELETE FROM security_kv WHERE k = $1', [key]);
    } catch {
        // Ignore cleanup failure
    }
}

function fingerprintSecret(val) {
    return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

async function getActiveAdminPasswordHash() {
    try {
        const dbObj = await getSecurityKv('auth:admin_password_hash');
        const envFp = fingerprintSecret(process.env.ADMIN_PASSWORD_HASH || '');
        if (dbObj && typeof dbObj.value === 'string' && dbObj.baseEnvFp === envFp) {
            const decrypted = decryptTextWithKey(dbObj.value, KEY_AUTH);
            if (decrypted && !decrypted.startsWith('v2:')) {
                return decrypted;
            }
        }
    } catch {
        // Fall back to environment variable on lookup failure
    }
    return process.env.ADMIN_PASSWORD_HASH || null;
}

async function getActiveTotpSecret() {
    try {
        const dbObj = await getSecurityKv('auth:admin_totp_secret');
        const envFp = fingerprintSecret(process.env.ADMIN_TOTP_SECRET || '');
        if (dbObj && dbObj.baseEnvFp === envFp) {
            if (dbObj.disabled === true) return null;
            if (typeof dbObj.value === 'string') {
                const decrypted = decryptTextWithKey(dbObj.value, KEY_AUTH);
                if (decrypted && !decrypted.startsWith('v2:')) {
                    return decrypted;
                }
            }
        }
    } catch {
        // Fall back to environment variable on lookup failure
    }
    return process.env.ADMIN_TOTP_SECRET || null;
}

async function getLastTotpCounter(replayKey) {
    const mem = usedTotpCounters.get(replayKey);
    const dbObj = await getSecurityKv(`totp:${replayKey}`);
    const dbVal = dbObj && typeof dbObj.counter === 'number' ? dbObj.counter : -1;
    return Math.max(typeof mem === 'number' ? mem : -1, dbVal);
}

async function setLastTotpCounter(replayKey, counter) {
    usedTotpCounters.set(replayKey, counter);
    await setSecurityKv(`totp:${replayKey}`, { counter }, Date.now() + 2 * 60 * 60 * 1000);
}

async function verifyAdminPassword(candidate) {
    const adminPass = process.env.ADMIN_PASSWORD;
    const adminPassHash = await getActiveAdminPasswordHash();
    if (adminPassHash) {
        return bcrypt.compare(candidate, adminPassHash);
    }
    if (!IS_PROD && adminPass) {
        return candidate === adminPass;
    }
    return false;
}

function updateEnvKey(key, value, keysToRemove = []) {
    if (IS_VERCEL) return false;
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return false;
    let envContent = fs.readFileSync(envPath, 'utf8');
    for (const rmKey of keysToRemove) {
        const rmRegex = new RegExp(`^${rmKey}=.*(\\r?\\n)?`, 'gm');
        envContent = envContent.replace(rmRegex, '');
    }
    const keyRegex = new RegExp(`^${key}=.*$`, 'gm');
    if (value === null || value === undefined || value === '') {
        envContent = envContent.replace(new RegExp(`^${key}=.*(\\r?\\n)?`, 'gm'), '');
    } else {
        const safeLine = `${key}='${String(value).replace(/'/g, '')}'`;
        if (keyRegex.test(envContent)) {
            envContent = envContent.replace(keyRegex, safeLine);
        } else {
            const sep = envContent.endsWith('\n') || envContent.length === 0 ? '' : '\n';
            envContent += `${sep}${safeLine}\n`;
        }
    }
    fs.writeFileSync(envPath, envContent);
    try {
        fs.chmodSync(envPath, 0o600);
    } catch {
        // Ignore chmod on Windows
    }
    return true;
}

// Server-side cryptographic report token generator (WBS-PDG-YYYYMMDD-XXXXXX)
function generateReportToken() {
    const now = new Date();
    const datePart = String(now.getFullYear()) +
        String(now.getMonth() + 1).padStart(2, '0') +
        String(now.getDate()).padStart(2, '0');
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let randPart = '';
    for (let i = 0; i < 6; i++) {
        randPart += chars.charAt(crypto.randomInt(0, chars.length));
    }
    return `WBS-PDG-${datePart}-${randPart}`;
}

function parseCookies(req) {
    const header = req.headers.cookie;
    const result = {};
    if (!header) return result;
    for (const pair of header.split(';')) {
        const idx = pair.indexOf('=');
        if (idx === -1) continue;
        const key = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        result[key] = decodeURIComponent(val);
    }
    return result;
}

function signSessionToken(payloadObj) {
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('hex');
    return `${payloadB64}.${sig}`;
}

async function verifySessionToken(token) {
    if (!token || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, signature] = parts;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('hex');
    if (signature.length !== expectedSig.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
        return null;
    }
    let payload;
    try {
        payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (!payload || !payload.jti || !payload.u) return null;

    const now = Date.now();
    const res = await pool.query(
        'SELECT jti, username, csrf_token, created_at, last_activity, expires_at, revoked FROM admin_sessions WHERE jti = $1',
        [payload.jti]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    if (row.revoked === 1) return null;
    if (now > Number(row.expires_at)) return null;
    if (now - Number(row.last_activity) > SESSION_IDLE_MS) {
        await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE jti = $1', [row.jti]);
        return null;
    }
    await pool.query('UPDATE admin_sessions SET last_activity = $1 WHERE jti = $2', [now, row.jti]);
    return {
        jti: row.jti,
        username: row.username,
        csrfToken: row.csrf_token,
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at)
    };
}

async function authenticateAdmin(req, res, next) {
    try {
        const cookies = parseCookies(req);
        const token = cookies.wbs_admin_session;
        if (!token) {
            return res.status(401).json({ success: false, message: 'Akses ditolak: Sesi admin tidak ditemukan' });
        }
        const session = await verifySessionToken(token);
        if (!session) {
            res.clearCookie('wbs_admin_session', { path: '/' });
            return res.status(401).json({ success: false, message: 'Akses ditolak: Sesi tidak valid atau telah berakhir' });
        }

        // Enforce CSRF double-submit header on state-changing admin actions
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
            const csrfHeader = req.headers['x-csrf-token'];
            if (!csrfHeader || csrfHeader.length !== session.csrfToken.length ||
                !crypto.timingSafeEqual(Buffer.from(String(csrfHeader)), Buffer.from(session.csrfToken))) {
                writeLog('WARN', `CSRF token mismatch for admin ${session.username} from IP: ${req.ip}`);
                return res.status(403).json({ success: false, message: 'Token keamanan CSRF tidak valid.' });
            }
        }

        req.adminSession = session;
        req.adminUser = session.username;
        next();
    } catch (err) {
        writeLog('ERROR', `Auth middleware error: ${formatError(err)}`);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan autentikasi' });
    }
}

// Query helpers (HKDF AES-256-GCM decryption for PII and narrative content)
async function getReportByToken(token, includeFullAttachmentData = false) {
    const cleanToken = String(token || '').trim().toUpperCase();
    const tokenHash = computeTokenHash(cleanToken);
    const reportRes = await pool.query(
        'SELECT * FROM reports WHERE token_hash = $1 OR UPPER(token) = UPPER($2) LIMIT 1',
        [tokenHash, cleanToken]
    );
    if (reportRes.rows.length === 0) return null;
    const report = reportRes.rows[0];

    const historyRes = await pool.query('SELECT * FROM report_history WHERE report_token = $1 ORDER BY id ASC', [report.token]);

    return {
        token: report.token,
        dateSubmitted: report.date_submitted,
        isAnonim: report.is_anonim === 1,
        category: report.category,
        title: decryptContent(report.title),
        incidentDate: report.incident_date,
        location: decryptContent(report.location),
        description: decryptContent(report.description),
        fileName: report.file_name,
        hasFile: Boolean(report.file_name && report.file_data),
        fileData: includeFullAttachmentData ? report.file_data : null,
        status: report.status,
        reporterName: decryptPii(report.reporter_name),
        reporterNik: decryptPii(report.reporter_nik),
        reporterEmail: decryptPii(report.reporter_email),
        reporterHp: decryptPii(report.reporter_hp),
        history: historyRes.rows.map(h => ({
            id: h.id,
            status: h.status,
            note: decryptContent(h.note),
            date: h.date,
            isUserMsg: h.is_user_msg === 1,
            fileName: h.file_name,
            hasFile: Boolean(h.file_name && h.file_data)
        }))
    };
}

async function getAllReports() {
    const reportsRes = await pool.query('SELECT * FROM reports ORDER BY date_submitted DESC');
    const result = [];
    for (const report of reportsRes.rows) {
        const historyRes = await pool.query('SELECT * FROM report_history WHERE report_token = $1 ORDER BY id ASC', [report.token]);
        result.push({
            token: report.token,
            dateSubmitted: report.date_submitted,
            isAnonim: report.is_anonim === 1,
            category: report.category,
            title: decryptContent(report.title),
            incidentDate: report.incident_date,
            location: decryptContent(report.location),
            description: decryptContent(report.description),
            fileName: report.file_name,
            hasFile: Boolean(report.file_name && report.file_data),
            status: report.status,
            reporterName: decryptPii(report.reporter_name),
            reporterNik: decryptPii(report.reporter_nik),
            reporterEmail: decryptPii(report.reporter_email),
            reporterHp: decryptPii(report.reporter_hp),
            history: historyRes.rows.map(h => ({
                id: h.id,
                status: h.status,
                note: decryptContent(h.note),
                date: h.date,
                isUserMsg: h.is_user_msg === 1,
                fileName: h.file_name,
                hasFile: Boolean(h.file_name && h.file_data)
            }))
        });
    }
    return result;
}

// Telegram notification
function sendTelegramNotification(report) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const primaryChatId = process.env.TELEGRAM_CHAT_ID;
    if (!botToken || !primaryChatId) return;

    const formatDate = (isoString) => {
        if (!isoString) return '-';
        try {
            return new Date(isoString).toLocaleDateString('id-ID', { year: 'numeric', month: 'long', day: 'numeric' });
        } catch {
            return isoString;
        }
    };

    const text = `🔔 *PENGADUAN BARU WBS*\n` +
        `--------------------------------------\n` +
        `*Token:* \`${report.token}\`\n` +
        `*Kategori:* ${report.category}\n` +
        `*Judul:* ${report.title}\n` +
        `*OPD/Lokasi:* ${report.location}\n` +
        `*Tanggal Kejadian:* ${formatDate(report.incidentDate)}\n` +
        `*Tipe Pelapor:* ${report.isAnonim ? 'Anonim (Dirahasiakan)' : 'Identitas Asli'}\n` +
        `*Kronologi:* \n_${report.description.substring(0, 300)}${report.description.length > 300 ? '...' : ''}_\n` +
        `--------------------------------------\n` +
        `Silakan periksa di Dashboard Admin WBS Padang.`;

    const data = JSON.stringify({ chat_id: primaryChatId, text, parse_mode: 'Markdown' });
    const req = https.request({
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
            if (res.statusCode !== 200) {
                writeLog('WARN', `Telegram send failed (${res.statusCode})`);
            } else {
                writeLog('INFO', `Telegram notification sent for token: ${maskToken(report.token)}`);
            }
        });
    });
    req.setTimeout(5000, () => {
        req.destroy(new Error('Telegram request timeout'));
    });
    req.on('error', (error) => writeLog('ERROR', `Telegram error: ${error.message}`));
    req.write(data);
    req.end();
}

// Input validation
function validateReportInput(report) {
    if (!report || typeof report !== 'object') return 'Payload tidak valid';
    if (!report.category || typeof report.category !== 'string' || !ALLOWED_CATEGORIES.has(report.category.trim())) {
        return 'Kategori aduan tidak valid';
    }
    if (!report.title || typeof report.title !== 'string' || report.title.trim().length < 3 || report.title.trim().length > 150) {
        return 'Judul aduan harus antara 3-150 karakter';
    }
    if (!report.incidentDate || typeof report.incidentDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(report.incidentDate)) {
        return 'Tanggal kejadian tidak valid';
    }
    const parsedIncident = new Date(`${report.incidentDate}T00:00:00Z`);
    if (
        Number.isNaN(parsedIncident.getTime()) ||
        parsedIncident.toISOString().slice(0, 10) !== report.incidentDate ||
        parsedIncident.getTime() > Date.now() + 86400000
    ) {
        return 'Tanggal kejadian tidak valid atau melebihi tanggal hari ini';
    }
    if (!report.location || typeof report.location !== 'string' || report.location.trim().length < 2 || report.location.trim().length > 200) {
        return 'Lokasi dinas/OPD harus antara 2-200 karakter';
    }
    if (!report.description || typeof report.description !== 'string' || report.description.trim().length < 10 || report.description.trim().length > 5000) {
        return 'Deskripsi kronologi harus antara 10-5000 karakter';
    }
    if (!report.isAnonim) {
        if (!report.reporterName || typeof report.reporterName !== 'string' || report.reporterName.trim().length < 2 || report.reporterName.trim().length > 100) {
            return 'Nama pelapor tidak valid';
        }
        if (!report.reporterNik || !/^\d{16}$/.test(String(report.reporterNik).trim())) {
            return 'NIK pelapor harus 16 digit angka';
        }
        if (!report.reporterEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(report.reporterEmail).trim())) {
            return 'Email pelapor tidak valid';
        }
        if (!report.reporterHp || !/^[0-9+\-\s]{9,20}$/.test(String(report.reporterHp).trim())) {
            return 'Nomor handphone tidak valid';
        }
    }
    return null;
}

// Public endpoints
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'OK', database: 'connected' });
    } catch (err) {
        writeLog('ERROR', `Health check failed: ${formatError(err)}`);
        res.status(500).json({ status: 'ERROR', message: 'Database connection failed' });
    }
});

app.get('/api/auth/config', async (req, res) => {
    try {
        const cookies = parseCookies(req);
        if (cookies.wbs_admin_session) {
            const session = await verifySessionToken(cookies.wbs_admin_session);
            if (session) {
                const activeTotp = await getActiveTotpSecret();
                return res.json({
                    success: true,
                    mfaEnabled: Boolean(activeTotp),
                    authenticated: true,
                    username: session.username,
                    csrfToken: session.csrfToken
                });
            }
        }
    } catch {
        // Fall through to unauthenticated response without disclosing MFA posture
    }
    res.json({
        success: true,
        authenticated: false
    });
});

app.get('/api/reports/stats', async (req, res) => {
    try {
        const statsRes = await pool.query(`
            SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN status IN ('Diverifikasi', 'Diajukan') THEN 1 ELSE 0 END) as pending,
                SUM(CASE WHEN status = 'Ditindaklanjuti' THEN 1 ELSE 0 END) as process,
                SUM(CASE WHEN status = 'Selesai' THEN 1 ELSE 0 END) as resolved
            FROM reports
        `);
        const stats = statsRes.rows[0];
        res.json({
            success: true,
            total: parseInt(stats.total || 0, 10),
            pending: parseInt(stats.pending || 0, 10),
            process: parseInt(stats.process || 0, 10),
            resolved: parseInt(stats.resolved || 0, 10)
        });
    } catch (err) {
        writeLog('ERROR', `Error in GET /api/reports/stats: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

app.post('/api/reports', reportSubmitLimiter, async (req, res) => {
    try {
        const report = req.body;
        if (report && typeof report === 'object' && report.hpField && String(report.hpField).trim() !== '') {
            writeLog('WARN', 'Automated honeypot submission blocked');
            return res.status(400).json({ success: false, message: 'Permintaan tidak valid' });
        }
        const validationError = validateReportInput(report);
        if (validationError) {
            writeLog('WARN', `Public report validation failed: ${validationError}`, { action: 'REPORT_VALIDATION_REJECTED', actor: 'public' });
            return res.status(400).json({ success: false, message: validationError });
        }

        const attachment = processUploadedAttachment(report.fileName, report.fileData);
        if (attachment.error) {
            writeLog('WARN', `Public file upload rejected: ${attachment.error}`, { action: 'UPLOAD_REJECTED', actor: 'public' });
            return res.status(400).json({ success: false, message: attachment.error });
        }

        // Always generate cryptographic token on server
        let token = generateReportToken();
        for (let attempt = 0; attempt < 5; attempt++) {
            const exists = await pool.query('SELECT token FROM reports WHERE token = $1', [token]);
            if (exists.rows.length === 0) break;
            token = generateReportToken();
        }

        const dateSubmitted = new Date().toISOString();
        const isAnonim = Boolean(report.isAnonim);
        const tokenHash = computeTokenHash(token);

        const cleanTitle = report.title.trim();
        const cleanLocation = report.location.trim();
        const cleanDescription = report.description.trim();
        const initNote = 'Pengaduan berhasil didaftarkan ke sistem WBS Inspektorat Kota Padang.';

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`
                INSERT INTO reports (token, token_hash, date_submitted, is_anonim, category, title, incident_date, location, description, file_name, file_data, status, reporter_name, reporter_nik, reporter_email, reporter_hp)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
            `, [
                token,
                tokenHash,
                dateSubmitted,
                isAnonim ? 1 : 0,
                report.category.trim(),
                encryptContent(cleanTitle),
                report.incidentDate,
                encryptContent(cleanLocation),
                encryptContent(cleanDescription),
                attachment.storedName,
                attachment.storedData,
                'Diajukan',
                isAnonim ? null : encryptPii(report.reporterName.trim()),
                isAnonim ? null : encryptPii(String(report.reporterNik).trim()),
                isAnonim ? null : encryptPii(report.reporterEmail.trim()),
                isAnonim ? null : encryptPii(String(report.reporterHp).trim())
            ]);

            await client.query(`
                INSERT INTO report_history (report_token, status, note, date, is_user_msg)
                VALUES ($1, $2, $3, $4, $5)
            `, [
                token,
                'Diajukan',
                encryptContent(initNote),
                dateSubmitted,
                0
            ]);

            await client.query('COMMIT');
        } catch (txErr) {
            await client.query('ROLLBACK');
            throw txErr;
        } finally {
            client.release();
        }

        // Whistleblower anonymity: never record reporter IP or full token in server.log
        writeLog('INFO', `New report registered: ${maskToken(token)} (${isAnonim ? 'Anonim' : 'Identitas Asli'})`, { action: 'REPORT_CREATED', actor: isAnonim ? 'anonim' : 'pelapor' });
        sendTelegramNotification({
            token,
            category: report.category.trim(),
            title: cleanTitle,
            location: cleanLocation,
            incidentDate: report.incidentDate,
            isAnonim,
            description: cleanDescription
        });

        res.status(201).json({ success: true, token, message: 'Pengaduan berhasil dikirim' });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/reports: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Track reports via POST JSON body so secret whistleblower tokens never leak in URL/access logs
app.post('/api/reports/track', trackLimiter, async (req, res) => {
    try {
        const token = String(req.body?.token || '').trim().toUpperCase();
        if (!/^WBS-PDG-[A-Z0-9-]+$/.test(token)) {
            return res.status(400).json({ success: false, message: 'Format token aduan tidak valid' });
        }
        const report = await getReportByToken(token, false);
        if (!report) {
            return res.status(404).json({ success: false, message: 'Token aduan tidak ditemukan' });
        }

        const secureReport = {
            token: report.token,
            dateSubmitted: report.dateSubmitted,
            isAnonim: report.isAnonim,
            category: report.category,
            title: report.title,
            incidentDate: report.incidentDate,
            location: report.location,
            description: report.description,
            fileName: report.fileName,
            hasFile: report.hasFile,
            status: report.status,
            history: report.history,
            reporterName: report.isAnonim ? 'Anonim' : 'Pelapor (Identitas Dilindungi)',
            reporterNik: '-',
            reporterEmail: '-',
            reporterHp: '-'
        };
        res.json({ success: true, report: secureReport });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/reports/track: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Decrypt & download isolated attachments via POST body (no token in URL/logs)
app.post('/api/reports/track/evidence', trackLimiter, async (req, res) => {
    try {
        const token = String(req.body?.token || '').trim().toUpperCase();
        const rawHid = req.body?.historyId;
        const historyId = rawHid !== undefined && rawHid !== null && rawHid !== '' ? Number(rawHid) : null;
        if (!/^WBS-PDG-[A-Z0-9-]+$/.test(token) || (historyId !== null && (!Number.isInteger(historyId) || historyId < 1))) {
            return res.status(400).json({ success: false, message: 'Parameter token atau lampiran tidak valid' });
        }

        const report = await getReportByToken(token, true);
        if (!report) {
            return res.status(404).json({ success: false, message: 'Token aduan tidak ditemukan' });
        }

        let fileName = null;
        let fileData = null;

        if (historyId) {
            const hRes = await pool.query(
                'SELECT file_name, file_data FROM report_history WHERE id = $1 AND report_token = $2',
                [historyId, report.token]
            );
            if (hRes.rows.length > 0) {
                fileName = hRes.rows[0].file_name;
                fileData = hRes.rows[0].file_data;
            }
        } else {
            fileName = report.fileName;
            fileData = report.fileData;
        }

        const parsed = readStoredAttachment(fileData, fileName);
        if (!parsed) {
            return res.status(404).json({ success: false, message: 'Lampiran tidak ditemukan' });
        }

        res.setHeader('Content-Type', parsed.mime);
        res.setHeader('Content-Disposition', `attachment; filename="${parsed.fileName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(parsed.buffer);
    } catch (err) {
        writeLog('ERROR', `Error downloading tracking evidence: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal mengunduh lampiran' });
    }
});

app.post('/api/reports/comment', commentLimiter, async (req, res) => {
    try {
        const token = String(req.body?.token || '').trim().toUpperCase();
        const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';

        if (!/^WBS-PDG-[A-Z0-9-]+$/.test(token) || !note || note.length > 2000) {
            return res.status(400).json({ success: false, message: 'Token dan pesan wajib diisi (maksimal 2000 karakter)' });
        }

        const attachment = processUploadedAttachment(req.body?.fileName, req.body?.fileData);
        if (attachment.error) {
            return res.status(400).json({ success: false, message: attachment.error });
        }

        const tokenHash = computeTokenHash(token);
        const reportRes = await pool.query(
            'SELECT token, status FROM reports WHERE token_hash = $1 OR UPPER(token) = UPPER($2) LIMIT 1',
            [tokenHash, token]
        );
        if (reportRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Token tidak ditemukan' });
        }
        const report = reportRes.rows[0];
        const serverDate = new Date().toISOString();

        // Always enforce is_user_msg = 1 and encrypt comment note with HKDF KEY_CONTENT
        await pool.query(`
            INSERT INTO report_history (report_token, status, note, date, is_user_msg, file_name, file_data)
            VALUES ($1, $2, $3, $4, 1, $5, $6)
        `, [report.token, report.status, encryptContent(note), serverDate, attachment.storedName, attachment.storedData]);

        writeLog('INFO', `Whistleblower comment added to report: ${maskToken(report.token)}`);
        res.json({ success: true });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/reports/comment: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Admin authentication endpoints (generic errors, single-step login + optional TOTP MFA)
app.post('/api/login', loginLimiter, async (req, res) => {
    const clientIp = req.ip;
    const { username, password, totpCode } = req.body || {};

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ success: false, message: 'Username dan password wajib diisi' });
    }
    if (username.length > 100 || password.length < 6 || password.length > 64) {
        return res.status(401).json({ success: false, message: 'Username atau password salah.' });
    }

    const attemptKey = `login_attempt:${clientIp}`;
    const attemptData = (await getSecurityKv(attemptKey)) || loginAttempts.get(clientIp) || { count: 0, lockedUntil: null };
    if (attemptData.lockedUntil && Date.now() < attemptData.lockedUntil) {
        const remainingMinutes = Math.ceil((attemptData.lockedUntil - Date.now()) / 60000);
        writeLog('WARN', `Blocked login attempt from locked IP: ${clientIp}`, { action: 'LOGIN_LOCKED', actor: 'unknown' });
        return res.status(429).json({
            success: false,
            message: `Terlalu banyak percobaan gagal. Akun terkunci ${remainingMinutes} menit lagi.`
        });
    }

    const adminUser = process.env.ADMIN_USERNAME;
    const adminPass = process.env.ADMIN_PASSWORD;
    const adminPassHash = await getActiveAdminPasswordHash();
    const totpSecret = await getActiveTotpSecret();

    if (!adminUser || (!adminPassHash && (!adminPass || IS_PROD))) {
        writeLog('ERROR', 'Admin credentials are not configured securely');
        return res.status(500).json({ success: false, message: 'Autentikasi admin belum dikonfigurasi di server' });
    }

    const usernameMatch = username.trim().toLowerCase() === adminUser.toLowerCase();
    const passwordMatch = await verifyAdminPassword(password);

    let mfaMatch = true;
    let mfaReplay = false;
    if (totpSecret && usernameMatch && passwordMatch) {
        if (!totpCode) {
            return res.status(401).json({
                success: false,
                mfaRequired: true,
                message: 'Masukkan kode OTP 6 digit dari aplikasi Authenticator.'
            });
        }
        const totpResult = verifyTotp(totpSecret, totpCode);
        if (totpResult.valid) {
            const replayKey = adminUser.toLowerCase();
            const lastCounter = await getLastTotpCounter(replayKey);
            if (totpResult.counter <= lastCounter) {
                mfaMatch = false;
                mfaReplay = true;
                writeLog('WARN', `TOTP replay attempt blocked for ${adminUser} from IP: ${clientIp}`, { action: 'TOTP_REPLAY', actor: adminUser });
            } else {
                await setLastTotpCounter(replayKey, totpResult.counter);
                mfaMatch = true;
            }
        } else {
            mfaMatch = false;
        }
    }

    if (!usernameMatch || !passwordMatch || !mfaMatch) {
        attemptData.count += 1;
        if (attemptData.count >= MAX_LOGIN_ATTEMPTS) {
            attemptData.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
        }
        loginAttempts.set(clientIp, attemptData);
        await setSecurityKv(attemptKey, attemptData, attemptData.lockedUntil || (Date.now() + LOCKOUT_DURATION_MS));
        writeLog('WARN', `Failed admin login attempt from IP: ${clientIp}`, { action: 'LOGIN_FAILED', actor: username.trim().slice(0, 60) });
        return res.status(401).json({
            success: false,
            mfaRequired: Boolean(totpSecret && usernameMatch && passwordMatch),
            message: !mfaMatch
                ? (mfaReplay ? 'Kode OTP sudah digunakan. Tunggu kode 6 digit berikutnya.' : 'Kode OTP Authenticator tidak valid.')
                : 'Username atau password salah.'
        });
    }

    loginAttempts.delete(clientIp);
    await deleteSecurityKv(attemptKey);
    const now = Date.now();
    const jti = crypto.randomBytes(24).toString('hex');
    const csrfToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = now + SESSION_MAX_MS;

    // Enforce single active session per admin by revoking older sessions in DB
    await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE username = $1', [adminUser]);
    await pool.query(
        'INSERT INTO admin_sessions (jti, username, csrf_token, created_at, last_activity, expires_at, ip_address, revoked) VALUES ($1, $2, $3, $4, $5, $6, $7, 0)',
        [jti, adminUser, csrfToken, now, now, expiresAt, clientIp]
    );

    const token = signSessionToken({ jti, u: adminUser, iat: now });
    const useSecureCookie = IS_PROD || req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';

    res.cookie('wbs_admin_session', token, {
        httpOnly: true,
        secure: useSecureCookie,
        sameSite: 'strict',
        path: '/',
        maxAge: SESSION_MAX_MS
    });

    writeLog('INFO', `Admin login successful for ${adminUser} from IP: ${clientIp}`);
    res.json({
        success: true,
        csrfToken,
        expiresIn: SESSION_MAX_MS / 1000,
        idleTimeoutSeconds: SESSION_IDLE_MS / 1000
    });
});

app.get('/api/admin/session-status', authenticateAdmin, (req, res) => {
    const remainingMs = req.adminSession.expiresAt - Date.now();
    res.json({
        success: true,
        username: req.adminUser,
        csrfToken: req.adminSession.csrfToken,
        loginTime: new Date(req.adminSession.createdAt).toISOString(),
        expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000))
    });
});

app.post('/api/admin/logout', authenticateAdmin, async (req, res) => {
    await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE jti = $1', [req.adminSession.jti]);
    res.clearCookie('wbs_admin_session', { path: '/' });
    writeLog('INFO', `Admin logout successful for ${req.adminUser} from IP: ${req.ip}`);
    res.json({ success: true });
});

app.post('/api/admin/change-password', authenticateAdmin, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ success: false, message: 'Password lama dan baru wajib diisi' });
        }
        if (newPassword.length < 12 || newPassword.length > 64) {
            return res.status(400).json({ success: false, message: 'Password baru harus antara 12-64 karakter' });
        }
        if (COMMON_WEAK_PASSWORDS.has(newPassword.toLowerCase())) {
            return res.status(400).json({ success: false, message: 'Password terlalu umum atau mudah ditebak. Gunakan kombinasi yang lebih unik.' });
        }
        const complexityRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,64}$/;
        if (!complexityRegex.test(newPassword)) {
            return res.status(400).json({
                success: false,
                message: 'Password baru wajib minimal 12 karakter serta memuat huruf besar, huruf kecil, angka, dan karakter spesial'
            });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({ success: false, message: 'Password baru tidak boleh sama dengan password lama' });
        }

        const currentValid = await verifyAdminPassword(currentPassword);

        if (!currentValid) {
            writeLog('WARN', `Admin password change failed for ${req.adminUser} from IP ${req.ip}: wrong current password`);
            return res.status(401).json({ success: false, message: 'Password lama tidak sesuai' });
        }

        const newHash = await bcrypt.hash(newPassword, 12);
        const persistedToEnv = updateEnvKey('ADMIN_PASSWORD_HASH', newHash, ['ADMIN_PASSWORD']);
        if (persistedToEnv) {
            process.env.ADMIN_PASSWORD_HASH = newHash;
            delete process.env.ADMIN_PASSWORD;
            await deleteSecurityKv('auth:admin_password_hash');
        } else {
            await setSecurityKvStrict(
                'auth:admin_password_hash',
                {
                    value: encryptTextWithKey(newHash, KEY_AUTH),
                    baseEnvFp: fingerprintSecret(process.env.ADMIN_PASSWORD_HASH || '')
                },
                null
            );
        }

        await pool.query('UPDATE admin_sessions SET revoked = 1 WHERE username = $1', [req.adminUser]);
        res.clearCookie('wbs_admin_session', { path: '/' });

        writeLog('INFO', `Admin password changed by ${req.adminUser} from IP ${req.ip}. All sessions revoked.`);
        res.json({ success: true, message: 'Password berhasil diubah. Silakan login kembali.' });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/change-password: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// TOTP 2FA status, local QR setup, activation, and verified deactivation
app.get('/api/admin/totp/status', authenticateAdmin, async (req, res) => {
    const activeTotp = await getActiveTotpSecret();
    res.json({
        success: true,
        enabled: Boolean(activeTotp),
        issuer: 'WBS Inspektorat Padang'
    });
});

app.post('/api/admin/totp/setup', authenticateAdmin, async (req, res) => {
    try {
        const secret = generateBase32Secret(20);
        const issuer = 'WBS Inspektorat Padang';
        const label = encodeURIComponent(`${issuer}:${req.adminUser}`);
        const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
        const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
            width: 220,
            margin: 1,
            errorCorrectionLevel: 'M'
        });

        const expiresAt = Date.now() + 10 * 60 * 1000;
        pendingTotpSecrets.set(req.adminSession.jti, {
            secret,
            expiresAt
        });
        await setSecurityKvStrict(
            `totp_pending:${req.adminSession.jti}`,
            { value: encryptTextWithKey(secret, KEY_AUTH), expiresAt },
            expiresAt
        );

        writeLog('INFO', `TOTP 2FA setup initiated by ${req.adminUser} from IP ${req.ip}`);
        res.json({
            success: true,
            secret,
            otpauthUri,
            qrDataUrl,
            expiresInSeconds: 600
        });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/totp/setup: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal membuat QR 2FA' });
    }
});

app.post('/api/admin/totp/enable', authenticateAdmin, async (req, res) => {
    try {
        const { currentPassword, totpCode } = req.body || {};
        if (!currentPassword || !totpCode) {
            return res.status(400).json({ success: false, message: 'Password saat ini dan kode OTP 6 digit wajib diisi' });
        }

        let pending = pendingTotpSecrets.get(req.adminSession.jti);
        if (!pending) {
            const dbPending = await getSecurityKv(`totp_pending:${req.adminSession.jti}`);
            if (dbPending && typeof dbPending.value === 'string') {
                const decSecret = decryptTextWithKey(dbPending.value, KEY_AUTH);
                if (decSecret && !decSecret.startsWith('v2:')) {
                    pending = { secret: decSecret, expiresAt: Number(dbPending.expiresAt || 0) };
                }
            }
        }
        if (!pending || Date.now() > pending.expiresAt) {
            pendingTotpSecrets.delete(req.adminSession.jti);
            await deleteSecurityKv(`totp_pending:${req.adminSession.jti}`);
            return res.status(400).json({ success: false, message: 'Sesi konfigurasi 2FA sudah kedaluwarsa. Klik Buat QR 2FA ulang.' });
        }

        const passValid = await verifyAdminPassword(currentPassword);
        if (!passValid) {
            writeLog('WARN', `TOTP enable rejected for ${req.adminUser}: wrong password`);
            return res.status(401).json({ success: false, message: 'Password admin saat ini salah' });
        }

        const totpResult = verifyTotp(pending.secret, String(totpCode).trim());
        if (!totpResult.valid) {
            return res.status(400).json({ success: false, message: 'Kode OTP 6 digit tidak cocok. Periksa jam perangkat Anda.' });
        }

        await setLastTotpCounter(req.adminUser.toLowerCase(), totpResult.counter);
        const persistedToEnv = updateEnvKey('ADMIN_TOTP_SECRET', pending.secret);
        if (persistedToEnv) {
            process.env.ADMIN_TOTP_SECRET = pending.secret;
            await deleteSecurityKv('auth:admin_totp_secret');
        } else {
            await setSecurityKvStrict(
                'auth:admin_totp_secret',
                {
                    value: encryptTextWithKey(pending.secret, KEY_AUTH),
                    baseEnvFp: fingerprintSecret(process.env.ADMIN_TOTP_SECRET || '')
                },
                null
            );
        }
        pendingTotpSecrets.delete(req.adminSession.jti);
        await deleteSecurityKv(`totp_pending:${req.adminSession.jti}`);

        writeLog('INFO', `TOTP 2FA enabled by ${req.adminUser} from IP ${req.ip}`, { action: 'TOTP_ENABLED', actor: req.adminUser });
        res.json({
            success: true,
            enabled: true,
            persistedToEnv: true,
            message: persistedToEnv
                ? 'Autentikasi 2FA (TOTP) berhasil diaktifkan dan disimpan ke server.'
                : 'Autentikasi 2FA (TOTP) berhasil diaktifkan dan disimpan terenkripsi ke basis data.'
        });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/totp/enable: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal mengaktifkan 2FA' });
    }
});

app.post('/api/admin/totp/disable', authenticateAdmin, async (req, res) => {
    try {
        const activeTotp = await getActiveTotpSecret();
        if (!activeTotp) {
            return res.status(400).json({ success: false, message: '2FA saat ini tidak aktif' });
        }
        const { currentPassword, totpCode } = req.body || {};
        if (!currentPassword || !totpCode) {
            return res.status(400).json({ success: false, message: 'Password saat ini dan kode OTP 6 digit wajib diisi' });
        }

        const passValid = await verifyAdminPassword(currentPassword);
        if (!passValid) {
            writeLog('WARN', `TOTP disable rejected for ${req.adminUser}: wrong password`);
            return res.status(401).json({ success: false, message: 'Password admin saat ini salah' });
        }

        const totpResult = verifyTotp(activeTotp, String(totpCode).trim());
        const replayKey = req.adminUser.toLowerCase();
        const lastCounter = await getLastTotpCounter(replayKey);
        if (!totpResult.valid || totpResult.counter <= lastCounter) {
            return res.status(400).json({ success: false, message: 'Kode OTP 6 digit tidak valid atau sudah digunakan' });
        }

        await setLastTotpCounter(replayKey, totpResult.counter);
        const persistedToEnv = updateEnvKey('ADMIN_TOTP_SECRET', null);
        if (persistedToEnv) {
            delete process.env.ADMIN_TOTP_SECRET;
            await deleteSecurityKv('auth:admin_totp_secret');
        } else {
            await setSecurityKvStrict(
                'auth:admin_totp_secret',
                {
                    disabled: true,
                    baseEnvFp: fingerprintSecret(process.env.ADMIN_TOTP_SECRET || '')
                },
                null
            );
        }

        writeLog('WARN', `TOTP 2FA disabled by ${req.adminUser} from IP ${req.ip}`, { action: 'TOTP_DISABLED', actor: req.adminUser });
        res.json({
            success: true,
            enabled: false,
            message: 'Autentikasi 2FA telah dinonaktifkan.'
        });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/totp/disable: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal menonaktifkan 2FA' });
    }
});

app.get('/api/admin/reports', authenticateAdmin, async (req, res) => {
    try {
        const reports = await getAllReports();
        res.json({ success: true, reports });
    } catch (err) {
        writeLog('ERROR', `Error in GET /api/admin/reports: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Admin Audit Trail with DB-level LIMIT/OFFSET pagination (default 5 per page)
app.get('/api/admin/audit-logs', authenticateAdmin, async (req, res) => {
    try {
        const rawPage = parseInt(req.query.page, 10);
        const rawLimit = parseInt(req.query.limit, 10);
        const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
        const limit = Number.isInteger(rawLimit) ? Math.min(25, Math.max(1, rawLimit)) : 5;
        const level = String(req.query.level || 'ALL').trim().toUpperCase();
        const allowedLevels = new Set(['ALL', 'INFO', 'WARN', 'ERROR', 'SYSTEM']);
        const filterLevel = allowedLevels.has(level) ? level : 'ALL';

        const whereClause = filterLevel === 'ALL' ? '' : 'WHERE level = $1';
        const countParams = filterLevel === 'ALL' ? [] : [filterLevel];
        const countRes = await pool.query(`SELECT COUNT(*) as total FROM audit_logs ${whereClause}`, countParams);
        const total = parseInt(countRes.rows[0]?.total || 0, 10);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const offset = (safePage - 1) * limit;

        const dataParams = filterLevel === 'ALL' ? [limit, offset] : [filterLevel, limit, offset];
        const limitParam = filterLevel === 'ALL' ? '$1' : '$2';
        const offsetParam = filterLevel === 'ALL' ? '$2' : '$3';
        const logsRes = await pool.query(
            `SELECT id, created_at, level, action, actor, message FROM audit_logs ${whereClause} ORDER BY id DESC LIMIT ${limitParam} OFFSET ${offsetParam}`,
            dataParams
        );

        res.json({
            success: true,
            logs: logsRes.rows,
            total,
            page: safePage,
            limit,
            totalPages
        });
    } catch (err) {
        writeLog('ERROR', `Error in GET /api/admin/audit-logs: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal memuat log audit trail' });
    }
});

// Admin encrypted attachment download via POST body + CSRF (keeps tokens out of URLs & access logs)
app.post('/api/admin/reports/evidence', authenticateAdmin, async (req, res) => {
    try {
        const token = String(req.body?.token || '').trim().toUpperCase();
        const rawHid = req.body?.historyId;
        const historyId = rawHid !== undefined && rawHid !== null && rawHid !== '' ? Number(rawHid) : null;
        if (!/^WBS-PDG-[A-Z0-9-]+$/.test(token) || (historyId !== null && (!Number.isInteger(historyId) || historyId < 1))) {
            return res.status(400).json({ success: false, message: 'Parameter token atau lampiran tidak valid' });
        }

        const tokenHash = computeTokenHash(token);
        const rRes = await pool.query(
            'SELECT token, file_name, file_data FROM reports WHERE token_hash = $1 OR UPPER(token) = UPPER($2) LIMIT 1',
            [tokenHash, token]
        );
        if (rRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Lampiran tidak ditemukan' });
        }

        const canonicalToken = rRes.rows[0].token;
        let fileName = null;
        let fileData = null;

        if (historyId) {
            const hRes = await pool.query(
                'SELECT file_name, file_data FROM report_history WHERE id = $1 AND report_token = $2',
                [historyId, canonicalToken]
            );
            if (hRes.rows.length > 0) {
                fileName = hRes.rows[0].file_name;
                fileData = hRes.rows[0].file_data;
            }
        } else {
            fileName = rRes.rows[0].file_name;
            fileData = rRes.rows[0].file_data;
        }

        const parsed = readStoredAttachment(fileData, fileName);
        if (!parsed) {
            return res.status(404).json({ success: false, message: 'Lampiran tidak ditemukan' });
        }

        writeLog('INFO', `Admin ${req.adminUser} downloaded evidence for ${maskToken(canonicalToken)} from IP ${req.ip}`, { action: 'EVIDENCE_DOWNLOADED', actor: req.adminUser });
        res.setHeader('Content-Type', parsed.mime);
        res.setHeader('Content-Disposition', `attachment; filename="${parsed.fileName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(parsed.buffer);
    } catch (err) {
        writeLog('ERROR', `Error downloading admin evidence: ${err.message}`);
        res.status(500).json({ success: false, message: 'Gagal mengunduh lampiran' });
    }
});

app.post('/api/admin/reports/update-status', authenticateAdmin, async (req, res) => {
    try {
        const { token, status, note, fileName, fileData } = req.body || {};
        if (!token || !status || !note || typeof note !== 'string' || !note.trim()) {
            return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
        }
        if (!ALLOWED_STATUSES.has(status)) {
            return res.status(400).json({ success: false, message: 'Status laporan tidak valid' });
        }
        if (note.trim().length > 3000) {
            return res.status(400).json({ success: false, message: 'Catatan tanggapan terlalu panjang (maks 3000 karakter)' });
        }

        const attachment = processUploadedAttachment(fileName, fileData);
        if (attachment.error) {
            return res.status(400).json({ success: false, message: attachment.error });
        }

        const cleanToken = String(token).trim().toUpperCase();
        const reportRes = await pool.query(
            'SELECT token, status FROM reports WHERE token_hash = $1 OR UPPER(token) = UPPER($2) LIMIT 1',
            [computeTokenHash(cleanToken), cleanToken]
        );
        if (reportRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Pengaduan tidak ditemukan' });
        }
        const canonicalToken = reportRes.rows[0].token;
        const currentStatus = reportRes.rows[0].status;
        const allowedNext = ALLOWED_STATUS_TRANSITIONS[currentStatus];
        if (allowedNext && !allowedNext.has(status)) {
            writeLog('WARN', `Invalid status transition blocked by ${req.adminUser}: ${currentStatus} -> ${status} (${maskToken(canonicalToken)})`);
            return res.status(400).json({
                success: false,
                message: `Transisi status dari "${currentStatus}" ke "${status}" tidak diizinkan oleh alur penanganan.`
            });
        }
        const serverDate = new Date().toISOString();

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('UPDATE reports SET status = $1 WHERE token = $2', [status, canonicalToken]);
            await client.query(`
                INSERT INTO report_history (report_token, status, note, date, is_user_msg, file_name, file_data)
                VALUES ($1, $2, $3, $4, 0, $5, $6)
            `, [canonicalToken, status, encryptContent(note.trim()), serverDate, attachment.storedName, attachment.storedData]);
            await client.query('COMMIT');
        } catch (txErr) {
            await client.query('ROLLBACK');
            throw txErr;
        } finally {
            client.release();
        }

        writeLog('INFO', `Admin ${req.adminUser} updated ${maskToken(canonicalToken)} to ${status} from IP ${req.ip}`);
        res.json({ success: true });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/reports/update-status: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Per-ticket secure deletion (step-up password check + wipes DB rows + encrypted evidence files)
app.post('/api/admin/reports/delete', authenticateAdmin, async (req, res) => {
    try {
        const cleanToken = String(req.body?.token || '').trim().toUpperCase();
        const currentPassword = req.body?.currentPassword;
        if (!cleanToken) {
            return res.status(400).json({ success: false, message: 'Token pengaduan wajib diisi' });
        }
        if (!currentPassword || typeof currentPassword !== 'string' || !(await verifyAdminPassword(currentPassword))) {
            writeLog('WARN', `Permanent delete blocked (step-up auth failed) for ${req.adminUser} from IP ${req.ip}`, { action: 'DELETE_REAUTH_FAILED', actor: req.adminUser });
            return res.status(401).json({ success: false, message: 'Konfirmasi password admin saat ini diperlukan untuk menghapus laporan permanen.' });
        }

        const reportRes = await pool.query(
            'SELECT token, file_data FROM reports WHERE token_hash = $1 OR UPPER(token) = UPPER($2) LIMIT 1',
            [computeTokenHash(cleanToken), cleanToken]
        );
        if (reportRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Pengaduan tidak ditemukan' });
        }
        const canonicalToken = reportRes.rows[0].token;
        const histFilesRes = await pool.query('SELECT file_data FROM report_history WHERE report_token = $1', [canonicalToken]);
        const filesToWipe = [
            reportRes.rows[0].file_data,
            ...histFilesRes.rows.map((h) => h.file_data)
        ].filter(Boolean);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('DELETE FROM report_history WHERE report_token = $1', [canonicalToken]);
            await client.query('DELETE FROM reports WHERE token = $1', [canonicalToken]);
            await client.query('COMMIT');
        } catch (txErr) {
            await client.query('ROLLBACK');
            throw txErr;
        } finally {
            client.release();
        }

        safeDeleteStoredFiles(filesToWipe);
        writeLog('INFO', `Admin ${req.adminUser} permanently deleted ${maskToken(canonicalToken)} (${filesToWipe.length} file(s)) from IP ${req.ip}`);
        res.json({ success: true });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/reports/delete: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

app.post('/api/admin/reports/reset', authenticateAdmin, async (req, res) => {
    if (IS_PROD && process.env.ALLOW_DB_RESET !== 'true') {
        return res.status(403).json({ success: false, message: 'Fitur reset database dinonaktifkan di lingkungan produksi.' });
    }
    try {
        const repFiles = await pool.query('SELECT file_data FROM reports WHERE file_data IS NOT NULL');
        const histFiles = await pool.query('SELECT file_data FROM report_history WHERE file_data IS NOT NULL');
        const allFiles = [
            ...repFiles.rows.map((r) => r.file_data),
            ...histFiles.rows.map((h) => h.file_data)
        ];

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('DELETE FROM report_history');
            await client.query('DELETE FROM reports');
            await client.query('COMMIT');
        } catch (txErr) {
            await client.query('ROLLBACK');
            throw txErr;
        } finally {
            client.release();
        }

        safeDeleteStoredFiles(allFiles);
        writeLog('INFO', `Database cleared/reset (${allFiles.length} file(s) wiped) by ${req.adminUser} from IP ${req.ip}`);
        res.json({ success: true });
    } catch (err) {
        writeLog('ERROR', `Error in POST /api/admin/reports/reset: ${err.message}`);
        res.status(500).json({ success: false, message: 'Kesalahan internal server' });
    }
});

// Return 404 for unknown directory/file probes (Kriteria 71, 72, 73 BSSN); SPA fallback for navigation routes
app.get('/{*splat}', (req, res) => {
    if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/.well-known/') ||
        /^\/(assets|uploads|images|js|css|fonts|icons)(\/|$)/i.test(req.path) ||
        /\.[a-z0-9]{1,8}$/i.test(req.path)
    ) {
        return res.status(404).json({ success: false, message: 'Sumber daya tidak ditemukan (404)' });
    }
    res.sendFile('index.html', { root: path.join(__dirname, 'public') }, (err) => {
        if (err && !res.headersSent) {
            res.status(err.status || 404).json({ success: false, message: 'Halaman tidak ditemukan (404)' });
        }
    });
});

app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Sumber daya tidak ditemukan (404)' });
});

app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) {
        writeLog('ERROR', `Unhandled server error on ${req.method} ${req.url}: ${err.message}`);
        return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server.' });
    }
    res.status(status).json({ success: false, message: 'Permintaan tidak valid.' });
});

const cleanupTimer = setInterval(async () => {
    const now = Date.now();
    for (const [ip, data] of loginAttempts.entries()) {
        if (!data.lockedUntil || now > data.lockedUntil + LOCKOUT_DURATION_MS) {
            loginAttempts.delete(ip);
        }
    }
    for (const [jti, pending] of pendingTotpSecrets.entries()) {
        if (!pending || now > pending.expiresAt) {
            pendingTotpSecrets.delete(jti);
        }
    }
    if (isDbInitialized) {
        try {
            await pool.query('DELETE FROM admin_sessions WHERE expires_at < $1 OR revoked = 1', [now - 24 * 60 * 60 * 1000]);
            await pool.query('DELETE FROM security_kv WHERE expires_at IS NOT NULL AND expires_at < $1', [now]);
        } catch (e) {
            writeLog('WARN', `Session cleanup error: ${e.message}`);
        }
    }
}, 30 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

process.on('SIGINT', async () => {
    await pool.end();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await pool.end();
    process.exit(0);
});

const HOST = process.env.HOST || (IS_PROD ? '127.0.0.1' : '0.0.0.0');
if (!IS_VERCEL) {
    app.listen(PORT, HOST, () => {
        writeLog('SYSTEM', `WBS Inspektorat Padang server listening on ${HOST}:${PORT} (${pool.isPostgres ? 'PostgreSQL' : 'SQLite'})`);
    });
}

module.exports = app;
