const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const writeExcelFile = require('write-excel-file/node');

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// บัญชีแอดมิน: เห็นหน้า History ได้เฉพาะอีเมลในรายการนี้
// เพิ่ม/ลบแอดมินที่นี่ที่เดียว (ใช้รหัสผ่าน Login ปกติในตาราง users)
// ==========================================
const ADMIN_EMAILS = ['admin@cbv.com', 'faa@cbv.com'];
const isAdminEmail = email => ADMIN_EMAILS.includes(String(email).toLowerCase());

const SESSION_COOKIE = 'stock_session';
const SESSION_DAYS = 30;

// ==========================================
// DATABASE (PostgreSQL / Supabase)
// ==========================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

async function initDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            id    TEXT PRIMARY KEY,
            email    TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL
        );
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS active_sessions (
            email TEXT PRIMARY KEY,
            login_time TEXT
        );
    `);

    // ใช้ยืนยันว่าใคร Login อยู่จริง (เก็บเฉพาะ hash ของ token)
    await pool.query(`
        CREATE TABLE IF NOT EXISTS login_sessions (
            token_hash TEXT PRIMARY KEY,
            email      TEXT NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL
        );
    `);
    await pool.query('DELETE FROM login_sessions WHERE expires_at < NOW()');

    await pool.query(`
        CREATE TABLE IF NOT EXISTS inventory (
            product_id  TEXT PRIMARY KEY,
            type        TEXT,
            footprint   TEXT,
            device_type TEXT,
            cost        TEXT,
            durability  TEXT,
            quantity    INTEGER NOT NULL DEFAULT 0,
            location    TEXT DEFAULT 'R11',
            updated_at  TEXT
        );
    `);

    await pool.query(`
        DO $$ 
        BEGIN 
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='inventory' AND column_name='location') THEN
                ALTER TABLE inventory ADD COLUMN location TEXT DEFAULT 'R11';
            END IF;
        END $$;
    `);

    // รูปสินค้า: เปลี่ยนรหัสสินค้ารูปตามไปด้วย ลบสินค้ารูปถูกลบด้วย
    await pool.query(`
        CREATE TABLE IF NOT EXISTS product_images (
            product_id TEXT PRIMARY KEY REFERENCES inventory(product_id) ON UPDATE CASCADE ON DELETE CASCADE,
            mime       TEXT NOT NULL,
            data       BYTEA NOT NULL
        );
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS history (
            id          SERIAL PRIMARY KEY,
            action      TEXT,
            product_id  TEXT,
            time        TEXT,
            "user"      TEXT
        );
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS deleted_items (
            id                   SERIAL PRIMARY KEY,
            timestamp            TEXT,
            "user"               TEXT,
            deleted_line         TEXT
        );
    `);

    // การเบิกและคืนของ พร้อมยอดก่อน/หลัง (returned = คืนแล้วกี่ชิ้น ของรายการเบิกนั้น)
    await pool.query(`
        CREATE TABLE IF NOT EXISTS stock_movements (
            id              SERIAL PRIMARY KEY,
            product_id      TEXT NOT NULL,
            action          TEXT NOT NULL,
            quantity_before INTEGER NOT NULL,
            quantity_after  INTEGER NOT NULL,
            "user"          TEXT,
            note            TEXT,
            time            TEXT NOT NULL
        );
    `);
    await pool.query('ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS returned INTEGER NOT NULL DEFAULT 0');

    // โปรเจกต์: การเบิกทุกครั้งอยู่ในโปรเจกต์ (owner = id ของผู้สร้าง)
    await pool.query(`
        CREATE TABLE IF NOT EXISTS projects (
            id          SERIAL PRIMARY KEY,
            name        TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            owner       TEXT NOT NULL,
            created_at  TEXT NOT NULL
        );
    `);
    await pool.query('ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL');
    await moveOldWithdrawalsToProjects();

    // ปิดการลบ active_sessions อัตโนมัติ เพื่อไม่ให้สถานะหลุดเวลาเซิร์ฟเวอร์รีสตาร์ท
    // await pool.query('DELETE FROM active_sessions');
    
    console.log('[DB] ตาราง users, active_sessions, inventory, history, deleted_items พร้อมใช้งาน');
}

// ==========================================
// MIDDLEWARE
// ==========================================
app.use(cors());
app.use(express.json());

// รายการเบิกก่อนมีระบบโปรเจกต์ ที่ยังคืนไม่ครบ: ย้ายไปโปรเจกต์ "เบิกก่อนหน้านี้" ของแต่ละคน
const OLD_PROJECT_NAME = 'เบิกก่อนหน้านี้';

async function moveOldWithdrawalsToProjects() {
    const pending = `action = 'OUT' AND project_id IS NULL AND returned < quantity_before - quantity_after`;
    await withTransaction(async client => {
        await client.query('LOCK TABLE projects IN SHARE ROW EXCLUSIVE MODE');
        await client.query(
            `INSERT INTO projects (name, owner, created_at)
             SELECT $1, COALESCE("user", 'Unknown'), MIN(time) FROM stock_movements m
             WHERE ${pending} AND NOT EXISTS (
                 SELECT 1 FROM projects p WHERE p.name = $1 AND p.owner = COALESCE(m."user", 'Unknown')
             ) GROUP BY COALESCE("user", 'Unknown')`,
            [OLD_PROJECT_NAME]
        );
        await client.query(
            `UPDATE stock_movements m SET project_id = p.id FROM
             (SELECT MIN(id) AS id, owner FROM projects WHERE name = $1 GROUP BY owner) p
             WHERE ${pending} AND p.owner = COALESCE(m."user", 'Unknown')`,
            [OLD_PROJECT_NAME]
        );
    });
}

// ==========================================
// LOGIN SESSION: server เป็นคนตรวจว่าใคร Login อยู่ ไม่เชื่อค่าจากหน้าเว็บ
// ==========================================
const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

function readSessionToken(req) {
    const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})(?:;|$)`));
    return match ? match[1] : null;
}

function cookieOptions(req) {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    return { httpOnly: true, sameSite: 'lax', secure, path: '/' };
}

async function startSession(req, res, email) {
    const token = crypto.randomBytes(32).toString('hex');
    await pool.query(
        `INSERT INTO login_sessions (token_hash, email, expires_at) VALUES ($1, $2, NOW() + INTERVAL '${SESSION_DAYS} days')`,
        [hashToken(token), email]
    );
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000 });
}

async function requireLogin(req, res, next) {
    try {
        const token = readSessionToken(req);
        const result = token && await pool.query(
            `SELECT u.id, u.email, u.password FROM login_sessions s
             JOIN users u ON LOWER(u.email) = LOWER(s.email)
             WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
            [hashToken(token)]
        );
        if (!result || result.rows.length === 0) {
            return res.status(401).json({ success: false, message: 'กรุณา Login ใหม่' });
        }
        req.user = result.rows[0];
        next();
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ตรวจสอบสิทธิ์ไม่สำเร็จ' });
    }
}

function requireAdmin(req, res, next) {
    requireLogin(req, res, () => {
        if (!isAdminEmail(req.user.email)) {
            return res.status(403).json({ success: false, message: 'สำหรับผู้ดูแลระบบ (Admin) เท่านั้น!' });
        }
        next();
    });
}

// ==========================================
// FUNCTION: วันที่และเวลา
// ==========================================
function getCurrentDateTime() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

// ==========================================
// FUNCTION: บันทึกประวัติลงตาราง history
// ==========================================
async function addHistory(action, productId, user = 'Unknown') {
    const time = getCurrentDateTime();
    try {
        await pool.query(
            'INSERT INTO history (action, product_id, time, "user") VALUES ($1, $2, $3, $4)',
            [action, productId, time, user]
        );
        console.log(`[HISTORY] ${action} | ${productId} | ${user}`);
    } catch (err) {
        console.error('ไม่สามารถบันทึกประวัติ:', err.message);
    }
}

function formatInventoryLine(row) {
    return `${row.product_id} | ${row.type} | ${row.footprint} | ${row.device_type} | ${row.cost} | ${row.durability} | ${row.quantity} | ${row.updated_at} | ${row.location || 'R11'}`;
}

function formatHistoryLine(row) {
    return `${row.action} | ${row.product_id} | ${row.time} |${row.user}|`;
}

// ==========================================
// MIGRATE: นำเข้าข้อมูลจากไฟล์ .txt เดิม
// ==========================================
async function migrateLegacyFilesIfNeeded() {
    const invCountResult = await pool.query('SELECT COUNT(*) AS c FROM inventory');
    const invCount = parseInt(invCountResult.rows[0].c);

    if (invCount === 0) {
        const legacyPath = path.join(__dirname, 'inventory.txt');
        if (fs.existsSync(legacyPath)) {
            const lines = fs.readFileSync(legacyPath, 'utf8')
                .split(/\r?\n/)
                .filter(l => l.trim());

            let n = 0;
            for (const line of lines) {
                const c = line.split('|').map(s => s.trim());
                if (c.length < 8 || !c[0]) continue;

                await pool.query(`
                    INSERT INTO inventory
                    (product_id, type, footprint, device_type, cost, durability, quantity, location, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    ON CONFLICT (product_id) DO NOTHING
                `, [c[0], c[1] || '-', c[2] || '-', c[3] || '-', c[4] || '-', c[5] || '-', parseInt(c[6]) || 0, c[8] || 'R11', c[7] || getCurrentDateTime()]);
                n++;
            }
            console.log(`[MIGRATE] นำเข้า ${n} รายการจาก inventory.txt`);
        }
    }

    const histCountResult = await pool.query('SELECT COUNT(*) AS c FROM history');
    const histCount = parseInt(histCountResult.rows[0].c);

    if (histCount === 0) {
        const legacyPath = path.join(__dirname, 'history.txt');
        if (fs.existsSync(legacyPath)) {
            const lines = fs.readFileSync(legacyPath, 'utf8')
                .split(/\r?\n/)
                .filter(l => l.trim());

            let n = 0;
            for (const line of lines) {
                const m = line.match(/^(.*?)\|(.*?)\|(.*?)\|(.*?)\|$/);
                if (m) {
                    await pool.query(
                        'INSERT INTO history (action, product_id, time, "user") VALUES ($1, $2, $3, $4)',
                        [m[1].trim(), m[2].trim(), m[3].trim(), m[4].trim()]
                    );
                    n++;
                }
            }
            console.log(`[MIGRATE] นำเข้า ${n} รายการจาก history.txt`);
        }
    }
}

// ==========================================
// VIRTUAL TEXT & JSON ROUTES
// ==========================================
app.get('/inventory.txt', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM inventory ORDER BY product_id ASC');
        const text = result.rows.map(formatInventoryLine).join('\n') + (result.rows.length ? '\n' : '');
        res.type('text/plain').send(text);
    } catch (err) {
        console.error(err);
        res.status(500).send('');
    }
});

app.get('/api/inventory', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM inventory ORDER BY product_id ASC');
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Failed to load data from database' });
    }
});

app.get('/history.txt', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM history ORDER BY id ASC');
        const text = result.rows.map(formatHistoryLine).join('\n') + (result.rows.length ? '\n' : '');
        res.type('text/plain').send(text);
    } catch (err) {
        console.error(err);
        res.status(500).send('');
    }
});

// ==========================================
// EXPORT EXCEL (ส่งออกอย่างเดียว ไม่แก้ข้อมูล)
// columns = [หัวตาราง, ชื่อคอลัมน์ในฐานข้อมูล, ความกว้าง]
// ==========================================
async function sendExcel(res, name, columns, rows) {
    const header = columns.map(([title]) => ({ value: title, fontWeight: 'bold' }));
    const data = rows.map(row => columns.map(([, key]) => typeof row[key] === 'number'
        ? { value: row[key], type: Number }
        : { value: String(row[key] || '-'), type: String, format: '@' }));  // @ = ข้อความ กัน Excel แปลงค่าเอง

    const file = await writeExcelFile([header, ...data], {
        sheet: name,
        columns: columns.map(([, , width]) => ({ width })),
        stickyRowsCount: 1
    }).toBuffer();

    res.set('Content-Disposition', `attachment; filename="${name}-${getCurrentDateTime().slice(0, 10)}.xlsx"`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(file);
}

app.get('/api/export/inventory', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM inventory ORDER BY product_id ASC');
        await sendExcel(res, 'inventory', [
            ['Product ID', 'product_id', 30],
            ['Type', 'type', 13],
            ['Footprint', 'footprint', 20],
            ['Device Type', 'device_type', 28],
            ['Equipment Cost', 'cost', 20],
            ['Durability', 'durability', 18],
            ['Quantity', 'quantity', 11],
            ['Location', 'location', 11],
            ['Date', 'updated_at', 21]
        ], result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).send('ส่งออก Excel ไม่สำเร็จ กรุณาลองใหม่');
    }
});

app.get('/api/export/history', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM history ORDER BY id DESC');
        await sendExcel(res, 'history', [
            ['Action', 'action', 18],
            ['Product ID', 'product_id', 30],
            ['Date', 'time', 21],
            ['User', 'user', 20]
        ], result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).send('ส่งออก Excel ไม่สำเร็จ กรุณาลองใหม่');
    }
});

// ==========================================
// ROUTE: หน้า HTML ต่างๆ
// ==========================================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'Login.HTML'));
});

app.get(['/login.html', '/Login.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'Login.HTML'));
});

app.get(['/main.html', '/Main.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'main.HTML'));
});

app.get(['/inventory.html', '/Inventory.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'Inventory.HTML'));
});

app.get(['/add.html', '/Add.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'ADD.HTML'));
});

app.get(['/location.html', '/Location.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'location.html'));
});

app.get(['/history.html', '/History.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'history.HTML'));
});

app.get(['/setting.html', '/Setting.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'setting.html'));
});

// ==========================================
// STATIC FILES
// ==========================================
app.use(express.static(__dirname));

// ============================================================
// API LOGIN (เพิ่มการบันทึก active_sessions และประวัติ LOGIN)
// ============================================================
app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        return res.status(400).json({ success: false, message: 'กรุณากรอกอีเมลและรหัสผ่าน' });
    }

    try {
        const cleanEmail = email.trim().toLowerCase();
        const result = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [cleanEmail]);

        if (result.rows.length === 0) {
            return res.json({ success: false, message: 'Invalid E-mail or Password' });
        }

        const user = result.rows[0];

        if (user.password !== password) {
            return res.json({ success: false, message: 'Invalid E-mail or Password' });
        }

        // บันทึกเซสชันลงตาราง active_sessions
        const loginTime = getCurrentDateTime();
        await pool.query(`
            INSERT INTO active_sessions (email, login_time)
            VALUES ($1, $2)
            ON CONFLICT (email) DO UPDATE SET login_time = $2
        `, [user.email, loginTime]);

        await startSession(req, res, user.email);

        // บันทึกประวัติลง history
        await addHistory('LOGIN', '-', user.id);

        res.json({
            success: true,
            user: {
                id: user.id,
                email: user.email,
                isAdmin: isAdminEmail(user.email)
            }
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
    }
});

// ใคร Login อยู่ และเป็นแอดมินไหม
app.get('/api/me', requireLogin, (req, res) => {
    res.json({ success: true, user: { id: req.user.id, email: req.user.email, isAdmin: isAdminEmail(req.user.email) } });
});

// ยืนยันรหัสผ่านอีกครั้งก่อนเปิดหน้า History
app.post('/api/admin/verify', requireAdmin, (req, res) => {
    if (req.body.password !== req.user.password) {
        return res.status(403).json({ success: false, message: 'รหัสผ่าน Admin ไม่ถูกต้อง!' });
    }
    res.json({ success: true });
});

// ============================================================
// API ACTIVE USERS & KICK (เพิ่มใหม่เพื่อให้หน้า History ควบคุมได้)
// ============================================================
app.get('/api/active-users', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT email, login_time FROM active_sessions ORDER BY login_time DESC');
        res.json({ success: true, users: result.rows });
    } catch (err) {
        console.error('Error fetching active users:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch active users' });
    }
});

app.post('/api/kick-user', requireAdmin, async (req, res) => {
    const { email } = req.body;
    if (!email) {
        return res.status(400).json({ success: false, message: 'ไม่พบอีเมลผู้ใช้' });
    }
    try {
        await pool.query('DELETE FROM active_sessions WHERE LOWER(email) = LOWER($1)', [email]);
        await pool.query('DELETE FROM login_sessions WHERE LOWER(email) = LOWER($1)', [email]);
        await addHistory('KICK', '-', req.user.id);
        res.json({ success: true, message: `เตะผู้ใช้ ${email} สำเร็จ` });
    } catch (err) {
        console.error('Error kicking user:', err);
        res.status(500).json({ success: false, message: 'ไม่สามารถเตะผู้ใช้ได้' });
    }
});

app.post('/api/kick-all', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM active_sessions WHERE LOWER(email) != LOWER($1)', [req.user.email]);
        await pool.query('DELETE FROM login_sessions WHERE LOWER(email) != LOWER($1)', [req.user.email]);
        await addHistory('KICK_ALL', '-', req.user.id);
        res.json({ success: true, message: 'เตะผู้ใช้อื่นทั้งหมดสำเร็จ' });
    } catch (err) {
        console.error('Error kicking all users:', err);
        res.status(500).json({ success: false, message: 'ไม่สามารถเตะผู้ใช้ทั้งหมดได้' });
    }
});

// ============================================================
// รูปสินค้า (เก็บในฐานข้อมูล เพราะไฟล์บน Render หายเมื่อ deploy ใหม่)
// ดูได้ทุกคนที่ Login / เพิ่ม เปลี่ยน ลบ ได้เฉพาะแอดมิน
// ============================================================
function detectImageType(data) {
    if (!Buffer.isBuffer(data)) return null;
    if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
    if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
    return null;
}

app.get('/api/product-image', requireLogin, async (req, res) => {
    try {
        const result = await pool.query('SELECT mime, data FROM product_images WHERE product_id = $1', [String(req.query.id || '')]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'ยังไม่มีรูป' });
        res.set({ 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.type(result.rows[0].mime).send(result.rows[0].data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'โหลดรูปไม่สำเร็จ' });
    }
});

app.put('/api/product-image', requireAdmin, express.raw({ type: 'image/*', limit: '2mb' }), async (req, res) => {
    const productId = String(req.query.id || '');
    const mime = detectImageType(req.body);
    if (!mime) return res.status(400).json({ success: false, message: 'ใช้ได้เฉพาะรูป JPG หรือ PNG' });

    try {
        await pool.query(
            `INSERT INTO product_images (product_id, mime, data) VALUES ($1, $2, $3)
             ON CONFLICT (product_id) DO UPDATE SET mime = $2, data = $3`,
            [productId, mime, req.body]
        );
        await addHistory('EDIT', productId, req.user.id);
        res.json({ success: true });
    } catch (err) {
        if (err.code === '23503') return res.status(404).json({ success: false, message: 'ไม่พบสินค้านี้ กรุณารีเฟรชหน้า' });
        console.error(err);
        res.status(500).json({ success: false, message: 'บันทึกรูปไม่สำเร็จ' });
    }
});

app.delete('/api/product-image', requireAdmin, async (req, res) => {
    const productId = String(req.query.id || '');
    try {
        const result = await pool.query('DELETE FROM product_images WHERE product_id = $1', [productId]);
        if (result.rowCount > 0) await addHistory('EDIT', productId, req.user.id);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ลบรูปไม่สำเร็จ' });
    }
});

// ============================================================
// โปรเจกต์: เบิกและคืนอุปกรณ์แยกตามงาน
// ทุกคนที่ Login ดูได้ / แก้ เบิก คืน ได้เฉพาะเจ้าของโปรเจกต์และแอดมิน
// ============================================================

// ข้อผิดพลาดที่แสดงให้ผู้ใช้เห็นได้
class StockError extends Error {
    constructor(status, message, extra) {
        super(message);
        this.status = status;
        this.extra = extra;
    }
}

// สำเร็จทั้งหมด หรือไม่เปลี่ยนอะไรเลย
async function withTransaction(work) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

function sendStockError(res, err) {
    if (err instanceof StockError) {
        return res.status(err.status).json({ success: false, message: err.message, ...err.extra });
    }
    console.error(err);
    res.status(500).json({ success: false, message: 'ทำรายการไม่สำเร็จ ข้อมูลเดิมไม่เปลี่ยน' });
}

function readAmount(value) {
    if (!Number.isInteger(value) || value < 1 || value > 1000000000) {
        throw new StockError(400, 'จำนวนต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
    }
    return value;
}

function readProjectText(body) {
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    if (!name) throw new StockError(400, 'กรุณาใส่ชื่อโปรเจกต์');
    if (name.length > 100 || description.length > 500) throw new StockError(400, 'ชื่อหรือรายละเอียดยาวเกินไป');
    return { name, description };
}

const canEditProject = (user, project) => project.owner === user.id || isAdminEmail(user.email);

// client = pool ตอนอ่านอย่างเดียว, lock = กันโปรเจกต์ถูกลบระหว่างทำรายการ
async function findProject(client, id, lock = '') {
    const result = /^\d{1,9}$/.test(id)
        ? await client.query(`SELECT * FROM projects WHERE id = $1 ${lock}`, [id])
        : { rows: [] };
    if (result.rows.length === 0) throw new StockError(404, 'ไม่พบโปรเจกต์นี้ อาจถูกลบไปแล้ว');
    return result.rows[0];
}

async function findEditableProject(client, req, lock) {
    const project = await findProject(client, req.params.id, lock);
    if (!canEditProject(req.user, project)) {
        throw new StockError(403, 'แก้ได้เฉพาะเจ้าของโปรเจกต์หรือแอดมิน');
    }
    return project;
}

// เปลี่ยนจำนวนในคลังพร้อมบันทึกยอดก่อน/หลัง (change ติดลบ = เบิกออก) ต้องล็อกแถวสินค้าไว้ก่อน
async function moveStock(client, projectId, productId, change, action, user) {
    const time = getCurrentDateTime();
    const updated = await client.query(
        'UPDATE inventory SET quantity = quantity + $1, updated_at = $2 WHERE product_id = $3 RETURNING quantity',
        [change, time, productId]
    );
    const after = updated.rows[0].quantity;
    await client.query(
        `INSERT INTO stock_movements (project_id, product_id, action, quantity_before, quantity_after, "user", time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [projectId, productId, action, after - change, after, user, time]
    );
    return after;
}

// อุปกรณ์ในโปรเจกต์ รวมเป็นรหัสละแถว: using = ใช้อยู่, returned = คืนแล้ว
async function readProjectItems(projectId) {
    const result = await pool.query(
        `SELECT m.product_id, m.using, m.returned, m.notes,
                i.product_id IS NOT NULL AS in_stock_list, i.type, i.footprint, i.device_type, i.cost, i.durability,
                i.location, i.quantity AS stock, p.product_id IS NOT NULL AS has_image
         FROM (
             SELECT product_id, SUM(quantity_before - quantity_after - returned)::int AS using, SUM(returned)::int AS returned,
                    STRING_AGG(DISTINCT NULLIF(note, ''), ', ') AS notes, MIN(id) AS first_id
             FROM stock_movements WHERE project_id = $1 AND action = 'OUT' GROUP BY product_id
         ) m
         LEFT JOIN inventory i ON i.product_id = m.product_id
         LEFT JOIN product_images p ON p.product_id = m.product_id
         ORDER BY (m.using = 0), m.first_id`,
        [projectId]
    );
    return result.rows;
}

const projectRoute = handler => async (req, res) => {
    try {
        await handler(req, res);
    } catch (err) {
        sendStockError(res, err);
    }
};

app.get('/api/projects', requireLogin, projectRoute(async (req, res) => {
    const projects = await pool.query('SELECT * FROM projects ORDER BY id DESC');
    const items = await pool.query(
        `SELECT m.project_id, m.product_id, SUM(m.quantity_before - m.quantity_after - m.returned)::int AS using,
                MAX(i.type) AS type, MAX(i.footprint) AS footprint, MAX(i.device_type) AS device_type,
                MAX(i.cost) AS cost, MAX(i.durability) AS durability, BOOL_OR(p.product_id IS NOT NULL) AS has_image
         FROM stock_movements m
         LEFT JOIN inventory i ON i.product_id = m.product_id
         LEFT JOIN product_images p ON p.product_id = m.product_id
         WHERE m.action = 'OUT' AND m.project_id IS NOT NULL
         GROUP BY m.project_id, m.product_id
         HAVING SUM(m.quantity_before - m.quantity_after - m.returned) > 0
         ORDER BY MIN(m.id)`
    );
    res.json({
        success: true,
        data: projects.rows.map(project => ({
            ...project,
            canEdit: canEditProject(req.user, project),
            items: items.rows.filter(item => item.project_id === project.id)
        }))
    });
}));

app.post('/api/projects', requireLogin, projectRoute(async (req, res) => {
    const { name, description } = readProjectText(req.body);
    const result = await pool.query(
        'INSERT INTO projects (name, description, owner, created_at) VALUES ($1, $2, $3, $4) RETURNING id',
        [name, description, req.user.id, getCurrentDateTime()]
    );
    res.json({ success: true, id: result.rows[0].id });
}));

// อุปกรณ์ทั้งหมดในคลัง สำหรับหน้าเลือกของ
app.get('/api/project-catalog', requireLogin, projectRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT i.product_id, i.type, i.footprint, i.device_type, i.cost, i.durability, i.location,
                i.quantity AS stock, p.product_id IS NOT NULL AS has_image
         FROM inventory i LEFT JOIN product_images p ON p.product_id = i.product_id ORDER BY i.product_id`
    );
    res.json({ success: true, data: result.rows });
}));

app.get('/api/projects/:id', requireLogin, projectRoute(async (req, res) => {
    const project = await findProject(pool, req.params.id);
    res.json({
        success: true,
        project: { ...project, canEdit: canEditProject(req.user, project) },
        items: await readProjectItems(project.id)
    });
}));

app.put('/api/projects/:id', requireLogin, projectRoute(async (req, res) => {
    const { name, description } = readProjectText(req.body);
    const project = await findEditableProject(pool, req);
    await pool.query('UPDATE projects SET name = $1, description = $2 WHERE id = $3', [name, description, project.id]);
    res.json({ success: true });
}));

// ลบได้เมื่อคืนของครบแล้ว ไม่อย่างนั้นจะไม่รู้ว่าของอยู่ที่ไหน
app.delete('/api/projects/:id', requireLogin, projectRoute(async (req, res) => {
    await withTransaction(async client => {
        const project = await findEditableProject(client, req, 'FOR UPDATE');
        const using = await client.query(
            `SELECT 1 FROM stock_movements
             WHERE project_id = $1 AND action = 'OUT' AND returned < quantity_before - quantity_after LIMIT 1`,
            [project.id]
        );
        if (using.rows.length > 0) throw new StockError(409, 'ยังมีอุปกรณ์ในโปรเจกต์นี้ คืนของให้ครบก่อนลบ');
        await client.query('DELETE FROM projects WHERE id = $1', [project.id]);
    });
    res.json({ success: true });
}));

// เบิกหลายตัวพร้อมกัน: ตัวใดตัวหนึ่งไม่พอ = ไม่ตัดยอดเลยสักตัว
app.post('/api/projects/:id/withdraw', requireLogin, projectRoute(async (req, res) => {
    const list = Array.isArray(req.body.items) ? req.body.items : [];
    if (list.length < 1 || list.length > 200) throw new StockError(400, 'กรุณาเลือกอุปกรณ์ 1-200 รายการ');

    const wanted = new Map();
    list.forEach(item => {
        const id = String((item && item.id) || '');
        wanted.set(id, (wanted.get(id) || 0) + readAmount(item && item.quantity));
    });
    const ids = [...wanted.keys()].sort();

    const stock = await withTransaction(async client => {
        const project = await findEditableProject(client, req, 'FOR SHARE');
        const found = await client.query(
            'SELECT product_id, quantity FROM inventory WHERE product_id = ANY($1) ORDER BY product_id FOR UPDATE', [ids]
        );
        const left = new Map(found.rows.map(row => [row.product_id, row.quantity]));
        const shortages = ids.filter(id => !left.has(id) || left.get(id) < wanted.get(id))
            .map(id => ({ id, stock: left.has(id) ? left.get(id) : null }));
        if (shortages.length > 0) {
            const text = shortages.map(s => s.stock === null ? `${s.id} ไม่มีในคลังแล้ว` : `${s.id} เหลือ ${s.stock}`).join(', ');
            throw new StockError(409, `ของไม่พอ ยังไม่ได้ตัดยอด: ${text}`, { shortages });
        }

        const after = {};
        for (const id of ids) after[id] = await moveStock(client, project.id, id, -wanted.get(id), 'OUT', req.user.id);
        return after;
    });

    for (const id of ids) await addHistory('OUT', id, req.user.id);
    const total = [...wanted.values()].reduce((sum, amount) => sum + amount, 0);
    res.json({ success: true, stock, message: `เบิก ${ids.length} รายการ ${total} ชิ้นแล้ว` });
}));

// คืนของ: ไม่เกินจำนวนที่ใช้อยู่ในโปรเจกต์
app.post('/api/projects/:id/return', requireLogin, projectRoute(async (req, res) => {
    const productId = String(req.body.id || '');
    const amount = readAmount(req.body.quantity);

    const stock = await withTransaction(async client => {
        const project = await findEditableProject(client, req, 'FOR SHARE');
        const found = await client.query('SELECT 1 FROM inventory WHERE product_id = $1 FOR UPDATE', [productId]);
        if (found.rows.length === 0) throw new StockError(404, 'สินค้านี้ถูกลบจากคลังแล้ว จึงคืนไม่ได้');

        const taken = await client.query(
            `SELECT id, quantity_before - quantity_after - returned AS using FROM stock_movements
             WHERE project_id = $1 AND product_id = $2 AND action = 'OUT' ORDER BY id DESC FOR UPDATE`,
            [project.id, productId]
        );
        const using = taken.rows.reduce((sum, row) => sum + row.using, 0);
        if (amount > using) throw new StockError(409, `คืนได้ไม่เกิน ${using} ชิ้น`);

        let left = amount;
        for (const row of taken.rows) {
            const part = Math.min(left, row.using);
            if (part > 0) await client.query('UPDATE stock_movements SET returned = returned + $1 WHERE id = $2', [part, row.id]);
            left -= part;
        }
        return moveStock(client, project.id, productId, amount, 'RETURN', req.user.id);
    });

    await addHistory('RETURN', productId, req.user.id);
    res.json({ success: true, message: `คืน ${productId} ${amount} ชิ้นแล้ว ในคลังมี ${stock}` });
}));

app.get('/api/projects/:id/export', requireLogin, projectRoute(async (req, res) => {
    const project = await findProject(pool, req.params.id);
    await sendExcel(res, `project-${project.id}`, [
        ['Project', 'project', 28],
        ['Product ID', 'product_id', 30],
        ['Type', 'type', 13],
        ['Device Type', 'device_type', 26],
        ['Equipment Cost', 'cost', 20],
        ['Durability', 'durability', 18],
        ['In Use', 'using', 10],
        ['Returned', 'returned', 10],
        ['Location', 'location', 11]
    ], (await readProjectItems(project.id)).map(item => ({ ...item, project: project.name })));
}));

// หน้ารายการเบิกเดิม
app.get('/withdraw.html', (req, res) => res.redirect('/projects.html'));

// ============================================================
// 1. ADD PRODUCT
// ============================================================
app.post('/save', async (req, res) => {
    const data = req.body;

    if (!data || !data.line) {
        return res.status(400).json({ success: false, error: 'No data found to be saved.' });
    }

    const newParts = data.line.trim().split('|').map(p => p.trim());
    const productId = newParts[0];
    const newQuantity = parseInt(newParts[6]) || 0;
    const location = newParts[8] || data.location || 'R11';
    const currentDateTime = getCurrentDateTime();
    const username = data.user || 'Unknown';

    if (!productId) {
        return res.status(400).json({ success: false, error: 'ไม่พบ Product ID' });
    }

    try {
        const existingResult = await pool.query(
            'SELECT product_id, cost, durability, quantity, location FROM inventory WHERE product_id = $1',
            [productId]
        );

        if (existingResult.rows.length > 0) {
            // รหัสซ้ำ: ยังไม่รวมยอดจนกว่าผู้ใช้จะกดยืนยัน
            if (data.confirmMerge !== true) {
                return res.status(409).json({
                    success: false,
                    error: `รหัส ${productId} มีอยู่แล้ว ระบบยังไม่ได้บันทึก`,
                    existing: existingResult.rows[0]
                });
            }

            // บวกจากยอดล่าสุดในฐานข้อมูล และคงตำแหน่งเดิมไว้ (ใช้ตำแหน่งใหม่เฉพาะเมื่อเดิมเป็น "-")
            await pool.query(
                `UPDATE inventory SET quantity = quantity + $1,
                 location = CASE WHEN COALESCE(location, '-') = '-' THEN $2 ELSE location END,
                 updated_at = $3 WHERE product_id = $4`,
                [newQuantity, location, currentDateTime, productId]
            );

            await addHistory('EDIT', productId, username);
            res.json({ success: true, message: `อัปเดตจำนวนสินค้า ${productId} สำเร็จ (รวมยอดเดิม)` });
        } else {
            await pool.query(`
                INSERT INTO inventory
                (product_id, type, footprint, device_type, cost, durability, quantity, location, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            `, [productId, newParts[1] || '-', newParts[2] || '-', newParts[3] || '-', newParts[4] || '-', newParts[5] || '-', newQuantity, location, currentDateTime]);

            await addHistory('ADD', productId, username);
            res.json({ success: true, message: `เพิ่มสินค้า ${productId} สำเร็จ` });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================
// 2. DELETE PRODUCT
// ============================================================
app.post('/api/delete-item', async (req, res) => {
    const targetId = req.body.id;
    const username = req.body.user || 'Unknown';

    if (!targetId) {
        return res.status(400).json({ success: false, message: 'ไม่พบ Product ID' });
    }

    try {
        const rowResult = await pool.query('SELECT * FROM inventory WHERE product_id = $1', [targetId]);

        if (rowResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: `ไม่พบ Product ID: ${targetId}` });
        }

        const row = rowResult.rows[0];

        await pool.query('DELETE FROM inventory WHERE product_id = $1', [targetId]);

        const deleteLog = `[${getCurrentDateTime()}] | User: ${username} | ${formatInventoryLine(row)}`;
        await pool.query(
            'INSERT INTO deleted_items (timestamp, "user", deleted_line) VALUES ($1, $2, $3)',
            [getCurrentDateTime(), username, deleteLog]
        );

        await addHistory('DELETE', targetId, username);
        res.json({ success: true, message: `ลบสินค้า ${targetId} สำเร็จ` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ลบสินค้าไม่สำเร็จ' });
    }
});

// ============================================================
// 3. EDIT PRODUCT
// ============================================================
app.post('/api/edit-item', async (req, res) => {
    const oldId = req.body.oldId;
    const newLine = req.body.line;
    const username = req.body.user || 'Unknown';

    if (!oldId || !newLine) {
        return res.status(400).json({ success: false, message: 'ข้อมูล EDIT ไม่ครบ' });
    }

    const newParts = newLine.split('|').map(c => c.trim());
    const newId = newParts[0];
    const type = newParts[1] || '-';
    const footprint = newParts[2] || '-';
    const deviceType = newParts[3] || '-';
    const cost = newParts[4] || '-';
    const durability = newParts[5] || '-';
    const editingQuantity = parseInt(newParts[6]) || 0;
    const location = newParts[8] || 'R11';
    const currentDateTime = getCurrentDateTime();

    if (!newId) {
        return res.status(400).json({ success: false, message: 'ไม่พบ Product ID ใหม่' });
    }

    // จำนวนที่เห็นตอนเปิดหน้าต่างแก้ไข (ไม่ได้แก้จำนวน = ใช้ยอดล่าสุด ไม่ทับยอดที่คนอื่นเพิ่งเบิก)
    const openedQuantity = Number.isInteger(req.body.openedQuantity) ? req.body.openedQuantity : null;

    try {
        await withTransaction(async client => {
            const oldRowResult = await client.query('SELECT quantity FROM inventory WHERE product_id = $1 FOR UPDATE', [oldId]);

            if (oldRowResult.rows.length === 0) {
                throw new StockError(404, `ไม่พบ Product ID เดิม: ${oldId}`);
            }

            const latestQuantity = oldRowResult.rows[0].quantity;
            const quantityEdited = openedQuantity === null || editingQuantity !== openedQuantity;

            if (quantityEdited && openedQuantity !== null && latestQuantity !== openedQuantity) {
                throw new StockError(409, `จำนวนเพิ่งเปลี่ยนจาก ${openedQuantity} เป็น ${latestQuantity} กรุณารีเฟรชแล้วแก้ใหม่`);
            }

            // รหัสใหม่ซ้ำกับสินค้าตัวอื่น = ไม่บันทึก และไม่รวมยอดให้เอง
            if (newId !== oldId) {
                const conflictResult = await client.query('SELECT * FROM inventory WHERE product_id = $1', [newId]);

                if (conflictResult.rows.length > 0) {
                    const other = conflictResult.rows[0];
                    throw new StockError(409, `รหัส ${newId} มีอยู่แล้ว (คงเหลือ ${other.quantity} ที่ ${other.location}) ระบบยังไม่ได้บันทึก`);
                }
            }

            // แก้ในแถวเดิม ไม่ลบแล้วเพิ่มใหม่ ถ้าบันทึกไม่สำเร็จข้อมูลเดิมจึงยังอยู่
            await client.query(
                'UPDATE inventory SET product_id = $1, type = $2, footprint = $3, device_type = $4, cost = $5, durability = $6, quantity = $7, location = $8, updated_at = $9 WHERE product_id = $10',
                [newId, type, footprint, deviceType, cost, durability, quantityEdited ? editingQuantity : latestQuantity, location, currentDateTime, oldId]
            );

            // เปลี่ยนรหัส = รายการเบิกเดิมตามไปด้วย จะได้คืนของได้
            if (newId !== oldId) {
                await client.query('UPDATE stock_movements SET product_id = $1 WHERE product_id = $2', [newId, oldId]);
            }
        });

        await addHistory('EDIT', newId, username);
        res.json({ success: true, message: `แก้ไขสินค้า ${newId} สำเร็จ` });
    } catch (err) {
        sendStockError(res, err);
    }
});

// ============================================================
// 4. API อ่าน HISTORY
// ============================================================
app.get('/api/history', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM history ORDER BY id ASC');
        const logs = result.rows.map(formatHistoryLine);
        res.json({ success: true, logs: logs });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'อ่านประวัติไม่ได้' });
    }
});

// Dashboard ของทุกคน: บันทึกล่าสุด 5 รายการ และความเคลื่อนไหวล่าสุดของสินค้าแต่ละตัว
app.get('/api/recent-activity', requireLogin, async (req, res) => {
    try {
        const latest = await pool.query('SELECT * FROM history ORDER BY id DESC LIMIT 5');
        const perItem = await pool.query(
            `SELECT DISTINCT ON (product_id) product_id, action, time FROM history
             WHERE product_id <> '-' ORDER BY product_id, id DESC`
        );
        res.json({ success: true, latest: latest.rows, perItem: perItem.rows });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'อ่านประวัติไม่ได้' });
    }
});

app.post('/api/clear-history', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM history');
        res.json({ success: true, message: 'ล้างประวัติสำเร็จ' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ล้างประวัติไม่สำเร็จ' });
    }
});

app.post('/api/history/reset', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM history');
        res.json({ success: true, message: 'ล้างประวัติสำเร็จ' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ล้างประวัติไม่สำเร็จ' });
    }
});

app.post('/api/inventory/reset', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM inventory');
        await addHistory('RESET_INVENTORY', '-', req.user.id);
        res.json({ success: true, message: 'ลบข้อมูล Inventory ทั้งหมดสำเร็จ' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'ลบข้อมูลไม่สำเร็จ' });
    }
});

// ============================================================
// 5. บันทึกประวัติ LOGIN / LOGOUT (จัดการลบออกจาก active_sessions เมื่อ LOGOUT)
// ============================================================
app.post('/api/history/add', async (req, res) => {
    const { user, email, action } = req.body;
    const username = user || 'Unknown';
    const actionType = action || 'LOGIN';

    try {
        await addHistory(actionType, '-', username);

        if (actionType === 'LOGOUT' && email) {
            await pool.query('DELETE FROM active_sessions WHERE LOWER(email) = LOWER($1)', [email]);
        }

        if (actionType === 'LOGOUT') {
            const token = readSessionToken(req);
            if (token) await pool.query('DELETE FROM login_sessions WHERE token_hash = $1', [hashToken(token)]);
            res.clearCookie(SESSION_COOKIE, cookieOptions(req));
        }

        res.json({ success: true, message: 'บันทึกประวัติเซสชันสำเร็จ' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'บันทึกประวัติไม่สำเร็จ' });
    }
});

// ==========================================
// START SERVER
// ==========================================
// ไฟล์ใหญ่เกินกำหนด
app.use((err, req, res, next) => {
    if (err.type !== 'entity.too.large') return next(err);
    res.status(413).json({ success: false, message: 'ไฟล์ใหญ่เกินไป' });
});

async function startServer() {
    try {
        await initDatabase();
        await migrateLegacyFilesIfNeeded();

        app.listen(PORT, () => {
            console.log('==========================================');
            console.log('Component Inventory Server (PostgreSQL)');
            console.log('==========================================');
            console.log(`Server:    http://localhost:${PORT}`);
            console.log(`Login:     http://localhost:${PORT}/Login.HTML`);
            console.log(`Dashboard: http://localhost:${PORT}/main.HTML`);
            console.log('==========================================');
        });
    } catch (err) {
        console.error('ไม่สามารถเริ่ม server ได้:', err.message);
        process.exit(1);
    }
}

startServer();