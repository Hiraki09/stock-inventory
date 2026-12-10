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

    // ปิดการลบ active_sessions อัตโนมัติ เพื่อไม่ให้สถานะหลุดเวลาเซิร์ฟเวอร์รีสตาร์ท
    // await pool.query('DELETE FROM active_sessions');
    
    console.log('[DB] ตาราง users, active_sessions, inventory, history, deleted_items พร้อมใช้งาน');
}

// ==========================================
// MIDDLEWARE
// ==========================================
app.use(cors());
app.use(express.json());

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
// เบิกไปใช้ / คืนของ
// ============================================================

// ข้อผิดพลาดที่แสดงให้ผู้ใช้เห็นได้
class StockError extends Error {
    constructor(status, message, quantity) {
        super(message);
        this.status = status;
        this.quantity = quantity;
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
        return res.status(err.status).json({ success: false, message: err.message, quantity: err.quantity });
    }
    console.error(err);
    res.status(500).json({ success: false, message: 'บันทึกไม่สำเร็จ จำนวนเดิมไม่เปลี่ยน' });
}

function readAmount(value) {
    if (!Number.isInteger(value) || value < 1 || value > 1000000000) {
        throw new StockError(400, 'จำนวนต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
    }
    return value;
}

// ล็อกแถวสินค้า แล้วเปลี่ยนจำนวนพร้อมบันทึกยอดก่อน/หลัง (change ติดลบ = เบิกออก)
async function moveStock(client, productId, change, action, user, note) {
    const found = await client.query('SELECT quantity FROM inventory WHERE product_id = $1 FOR UPDATE', [productId]);
    if (found.rows.length === 0) throw new StockError(404, 'ไม่พบสินค้านี้ อาจถูกลบหรือเปลี่ยนรหัสแล้ว');

    const before = found.rows[0].quantity;
    const after = before + change;
    if (after < 0) throw new StockError(409, `ของไม่พอ เหลือ ${before} ชิ้น`, before);

    const time = getCurrentDateTime();
    await client.query('UPDATE inventory SET quantity = $1, updated_at = $2 WHERE product_id = $3', [after, time, productId]);
    await client.query(
        `INSERT INTO stock_movements (product_id, action, quantity_before, quantity_after, "user", note, time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [productId, action, before, after, user, note || null, time]
    );
    return after;
}

app.post('/api/withdraw', requireLogin, async (req, res) => {
    try {
        const productId = String(req.body.id || '');
        const amount = readAmount(req.body.quantity);
        const note = String(req.body.note || '').trim().slice(0, 200);
        const quantity = await withTransaction(client => moveStock(client, productId, -amount, 'OUT', req.user.id, note));

        await addHistory('OUT', productId, req.user.id);
        res.json({ success: true, quantity, message: `เบิก ${amount} ชิ้นแล้ว คงเหลือ ${quantity}` });
    } catch (err) {
        sendStockError(res, err);
    }
});

// แอดมินเห็นทุกคน ผู้ใช้ทั่วไปเห็นเฉพาะของตัวเอง
async function readWithdrawals(user, limit) {
    const result = await pool.query(
        `SELECT id, product_id, quantity_before, quantity_after, returned, "user", note, time
         FROM stock_movements WHERE action = 'OUT' AND ($1 OR "user" = $2) ORDER BY id DESC LIMIT $3`,
        [isAdminEmail(user.email), user.id, limit]
    );
    return result.rows;
}

app.get('/api/withdrawals', requireLogin, async (req, res) => {
    try {
        res.json({ success: true, all: isAdminEmail(req.user.email), data: await readWithdrawals(req.user, 500) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'อ่านรายการเบิกไม่ได้' });
    }
});

// คืนของ: เจ้าของรายการหรือแอดมิน และคืนได้ไม่เกินที่เบิกไป
app.post('/api/withdrawals/:id/return', requireLogin, async (req, res) => {
    try {
        const amount = readAmount(req.body.quantity);
        if (!/^\d{1,9}$/.test(req.params.id)) throw new StockError(404, 'ไม่พบรายการเบิกนี้');

        const result = await withTransaction(async client => {
            const found = await client.query(
                `SELECT * FROM stock_movements WHERE id = $1 AND action = 'OUT' FOR UPDATE`, [req.params.id]
            );
            const row = found.rows[0];
            if (!row || (row.user !== req.user.id && !isAdminEmail(req.user.email))) {
                throw new StockError(404, 'ไม่พบรายการเบิกนี้');
            }
            const left = row.quantity_before - row.quantity_after - row.returned;
            if (amount > left) throw new StockError(409, `คืนได้อีกไม่เกิน ${left} ชิ้น`);

            await client.query('UPDATE stock_movements SET returned = returned + $1 WHERE id = $2', [amount, row.id]);
            const quantity = await moveStock(client, row.product_id, amount, 'RETURN', req.user.id, row.note);
            return { productId: row.product_id, quantity };
        });

        await addHistory('RETURN', result.productId, req.user.id);
        res.json({ success: true, message: `คืน ${result.productId} ${amount} ชิ้นแล้ว คงเหลือ ${result.quantity}` });
    } catch (err) {
        sendStockError(res, err);
    }
});

app.get('/api/export/withdrawals', requireLogin, async (req, res) => {
    try {
        const rows = await readWithdrawals(req.user, null);
        await sendExcel(res, 'withdrawals', [
            ['Date', 'time', 21],
            ['Product ID', 'product_id', 30],
            ['Taken', 'taken', 10],
            ['Returned', 'returned', 10],
            ['Stock Before', 'quantity_before', 13],
            ['Stock After', 'quantity_after', 13],
            ['User', 'user', 18],
            ['Purpose', 'note', 36]
        ], rows.map(row => ({ ...row, taken: row.quantity_before - row.quantity_after })));
    } catch (err) {
        console.error(err);
        res.status(500).send('ส่งออก Excel ไม่สำเร็จ กรุณาลองใหม่');
    }
});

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