// 【模块：业务层】由本地反拖延计划台（Node + node:sqlite）完整迁移，API 与响应结构保持一致。
// 职责：账号/验证码/会话、日周月计划与任务、执行计时与温柔汇总、五级提醒、
//       预备池分析与转正、规则建议、加密导出导入、按账号快照、大模型通道、安全校验。
// 存储：同步 SQL 跑在 Durable Object SQLite 上，写语句每次请求结束后镜像到 D1（zzy）。
import { DurableObject } from 'cloudflare:workers';
import {
  SqlDb, ResAdapter, createVault, createHostGate, createLimiter, createAudit,
  applySecurityHeaders, normalizeIp, isLoopback, publicError, SCHEMA_SQL, DB_TABLES, upsertSql, insertIgnoreSql,
  D1_ENSURE_COLUMNS, randomUUID, randomBytes, randomInt, scryptSync, timingSafeEqual, createHash, Buffer
} from './compat.js';

export function createStore(ctx, env) {
const OWNER_ID = 'u-local';
const SESSION_COOKIE = 'pt_session';
const SESSION_DAYS = 7;
// v24 可信设备：长期设备令牌只存 SHA-256 指纹，解决动态公网 IP 下反复被白名单拦截的问题
const DEVICE_COOKIE = 'pt_device';
const DEVICE_DAYS = 365;
const DEVICE_CODE_TTL_MS = 5 * 60 * 1000;
// 会话空闲上限：5 小时无任何操作即失效，必须重新输入验证码并点击登录，不允许静默自动登录。
const SESSION_IDLE_MS = 5 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// 北京时间日期（UTC+8 固定偏移，无夏令时），用于计划截止时间的兜底值。
const cnDay = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const db = new SqlDb(ctx.storage.sql);
const vault = createVault(db);
const hostGate = createHostGate(env);
const { audit, setAuditContext } = createAudit(db);
let lastUid = null;

// ---------- D1 持久化（数据库名 zzy，binding: DB） ----------
// D1 是权威存储：DO 的同步 SQLite 负责执行业务 SQL，每次请求结束时把写语句
// 重放到 D1。首次绑定时做一次双向合并，把已有 DO 数据迁进 D1，并从 D1 恢复。
let d1Ready = null;
let lastResyncAt = 0;
const RESYNC_INTERVAL_MS = 5 * 60 * 1000;
const RESYNC_BATCH = 200;
const d1 = () => env.DB || null;

// 双向幂等回补：D1 与 DO 互为冗余，任一侧重建/丢行都能从另一侧补齐。
// 只用 INSERT OR IGNORE，绝不覆盖任何一侧已有行 —— 这是「旧数据保留」的硬保证。
// 性能要点：D1 与 DO 分属不同绑定，逐行 await 会产生上千次跨绑定往返，
// 冷启动可能拖到几十秒；因此 D1→DO 每表只查一次、DO→D1 按批 batch 提交。
async function resyncBothWays(conn) {
  // D1 → DO：20 张表一次 batch 取回，避免每张表一次跨绑定往返
  let results = [];
  try {
    results = await conn.batch(DB_TABLES.map((t) => conn.prepare(`SELECT * FROM ${t}`)));
  } catch (e) {
    console.error('[D1→DO 批量查询失败，逐表重试]', String(e));
    for (const t of DB_TABLES) {
      try { results.push(await conn.prepare(`SELECT * FROM ${t}`).all()); }
      catch (e2) { console.error('[D1→DO 回补]', t, String(e2)); results.push(null); }
    }
  }
  DB_TABLES.forEach((t, i) => {
    try {
      for (const row of results[i]?.results || []) {
        const u = insertIgnoreSql(t, row);
        db.prepare(u.query).run(...u.args);
      }
    } catch (e) { console.error('[D1→DO 回补]', t, String(e)); }
  });
  db.clearWrites(); // 回补语句本身不重复镜像
  // DO → D1：跨表合并后按 200 条一组批量提交，通常只需 1~3 次往返
  const stmts = [];
  for (const t of DB_TABLES) {
    try {
      for (const row of db.prepare(`SELECT * FROM ${t}`).all()) {
        const u = insertIgnoreSql(t, row);
        stmts.push(conn.prepare(u.query).bind(...u.args));
      }
    } catch (e) { console.error('[DO→D1 回补]', t, String(e)); }
  }
  for (let i = 0; i < stmts.length; i += RESYNC_BATCH) {
    const group = stmts.slice(i, i + RESYNC_BATCH);
    try { await conn.batch(group); }
    catch (e) {
      console.error('[DO→D1 批量失败，逐条重试]', String(e));
      for (const s of group) { try { await s.run(); } catch (e2) { console.error('[DO→D1 单条失败]', String(e2)); } }
    }
  }
  lastResyncAt = Date.now();
}

async function ensureD1() {
  const conn = d1();
  if (!conn) return false;
  if (!d1Ready) {
    d1Ready = (async () => {
      // 建表 / 建索引 30 条合并为一次批量往返（失败再逐条降级，语义不变）。
      const ddls = SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean).map((s) => conn.prepare(s));
      try { await conn.batch(ddls); }
      catch (e) {
        console.error('[D1 批量建表失败，逐条重试]', String(e));
        for (const st of ddls) { try { await st.run(); } catch (e2) { console.error('[D1 建表]', String(e2)); } }
      }
      // 已存在的 D1 库不会因 CREATE TABLE IF NOT EXISTS 补出新列，先幂等补齐再同步。
      // PRAGMA 也合并成一次批量查询，再一次性 ALTER 缺的列。
      try {
        const infos = await conn.batch(D1_ENSURE_COLUMNS.map(([table]) => conn.prepare(`PRAGMA table_info(${table})`)));
        const alters = [];
        D1_ENSURE_COLUMNS.forEach(([table, col, ddl], i) => {
          if (!(infos[i]?.results || []).some((c) => c.name === col)) {
            alters.push(conn.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`));
          }
        });
        if (alters.length) await conn.batch(alters);
      } catch (e) {
        console.error('[D1 批量补列失败，逐条重试]', String(e));
        for (const [table, col, ddl] of D1_ENSURE_COLUMNS) {
          try {
            const info = await conn.prepare(`PRAGMA table_info(${table})`).all();
            if (!(info.results || []).some((c) => c.name === col)) {
              await conn.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`).run();
            }
          } catch (e2) { console.error('[D1 列补齐]', table, col, String(e2)); }
        }
      }
      // 先重放 DO 上累积的删除/更新，再做双向补齐，避免已删除行从 D1 复活。
      await replaySyncLog(conn);
      // 冷启动必做一次双向回补（含首次握手），不再依赖一次性的 d1-synced 标记。
      await resyncBothWays(conn);
      db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('d1-synced', '1')").run();
      db.clearWrites();
      return true;
    })().catch((e) => { console.error('[D1 初始化失败]', String(e)); d1Ready = null; return false; });
  }
  const ok = await d1Ready;
  // 长时间运行的 DO 也定期回补，防止异步镜像失败造成两侧漂移。
  if (ok && Date.now() - lastResyncAt > RESYNC_INTERVAL_MS) {
    await replaySyncLog(conn);
    await resyncBothWays(conn);
  }
  return ok;
}
// 把 DO 已执行的写语句（含 DELETE / UPDATE）按原顺序持久化并可靠重放到 D1。
// 关键：冷启动与周期回补在 INSERT OR IGNORE 之前必须先跑这里，否则 D1 中已删除的行
// 会被双向补齐重新插入 DO，表现为「白名单移除失败」「测试账号/日志反复复活」。
async function replaySyncLog(conn) {
  let rows;
  try {
    rows = db.sql.exec('SELECT id, query, args FROM sync_log WHERE applied = 0 ORDER BY id').toArray();
  } catch { return; }
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += RESYNC_BATCH) {
    const group = rows.slice(i, i + RESYNC_BATCH);
    const parsed = group.map((r) => {
      try { return JSON.parse(r.args || '[]'); }
      catch { return []; }
    });
    const stmts = group.map((r, j) => conn.prepare(r.query).bind(...parsed[j]));
    const ok = new Array(group.length).fill(true);
    try { await conn.batch(stmts); }
    catch (e) {
      console.error('[sync_log 批量重放失败，逐条重试]', String(e));
      for (let j = 0; j < group.length; j++) {
        try { await stmts[j].run(); }
        catch (e2) { ok[j] = false; console.error('[sync_log 单条重放失败]', group[j].query, String(e2)); }
      }
    }
    for (let j = 0; j < group.length; j++) {
      if (ok[j]) db.sql.exec('UPDATE sync_log SET applied = 1 WHERE id = ?', group[j].id).toArray();
    }
  }
}
async function flushD1(writes) {
  const conn = d1();
  if (!conn || !writes.length) return;
  // 先写入 DO 的持久化日志（绕过 SqlDb.record，避免递归），再按序重放；
  // 即使本次批量重放中断，下一次请求或冷启动也会从未应用位置继续，不会丢删除。
  try {
    for (const w of writes) {
      if (/^alter\s+table/i.test(w.query.trim())) continue;
      db.sql.exec('INSERT INTO sync_log (query, args, applied) VALUES (?, ?, 0)',
        w.query, JSON.stringify(w.args || [])).toArray();
    }
  } catch (e) { console.error('[sync_log 记录失败]', String(e)); }
  await replaySyncLog(conn);
}

const limiters = {
  global: createLimiter({ windowMs: 60000, max: 600, label: 'global' }),
  captcha: createLimiter({ windowMs: 60000, max: 90, label: 'captcha' }),
  login: createLimiter({ windowMs: 10 * 60000, max: 12, label: 'login' }),
  register: createLimiter({ windowMs: 3600000, max: 8, label: 'register' }),
  resetReq: createLimiter({ windowMs: 600000, max: 6, label: 'resetReq' }),
  heavy: createLimiter({ windowMs: 60000, max: 20, label: 'heavy' }),
  deviceCode: createLimiter({ windowMs: 60000, max: 10, label: 'deviceCode' })
};
// 登录失败锁定：同一账号连续失败达到阈值后临时拒绝（不区分账号是否存在，避免枚举）
const LOGIN_FAIL_MAX = 6;
const LOGIN_LOCK_MS = 15 * 60000;
const loginFails = new Map();
function loginLocked(key) {
  const rec = loginFails.get(key);
  return !!rec && rec.until > Date.now();
}
function noteLoginFail(key) {
  const now = Date.now();
  const rec = loginFails.get(key);
  const count = rec && rec.until > now ? rec.count + 1 : 1;
  loginFails.set(key, { count, until: count >= LOGIN_FAIL_MAX ? now + LOGIN_LOCK_MS : now + 600000 });
  // Map 无上限会被大量伪造账号名撑大内存（DO 常驻），超过阈值时清理过期项及最早项。
  if (loginFails.size > 1000) {
    for (const [k, v] of loginFails) if (v.until <= now) loginFails.delete(k);
    while (loginFails.size > 500) loginFails.delete(loginFails.keys().next().value);
  }
  return count;
}
function clearLoginFail(key) { loginFails.delete(key); }

// 大模型配置：只从 Workers 环境变量 / secrets 读取，密钥绝不进入响应、日志或前端。
function aiConfig() {
  if (env.AI_API_KEY) {
    return {
      enabled: true, provider: 'openai',
      baseUrl: String(env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: String(env.AI_API_KEY), model: String(env.AI_MODEL || 'gpt-4o-mini'),
      source: 'env'
    };
  }
  return { enabled: false, provider: 'local', source: 'none' };
}

function initSchema() {
  db.exec(SCHEMA_SQL);
  if (!db.prepare('SELECT id FROM users WHERE id = ?').get(OWNER_ID)) {
    db.prepare('INSERT INTO users (id) VALUES (?)').run(OWNER_ID);
  }
  const ensure = (table, col, ddl) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  ensure('users', 'username', 'TEXT');
  ensure('plans', 'source_backlog_id', 'TEXT');
  ensure('plans', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  ensure('backlog_items', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  ensure('tasks', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  ensure('sessions', 'last_seen_at', 'TEXT');
  ensure('tasks', 'source_backlog_id', 'TEXT');
  ensure('accounts', 'user_id', 'TEXT');
  ensure('suggestions', 'user_id', 'TEXT');
  ensure('plans', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');
  ensure('plans', 'start_at', 'TEXT');
  ensure('tasks', 'user_id', 'TEXT');
  // v20：闭环目标字段只做加法，旧计划 / 旧任务全部保留，默认值让历史数据可直接渲染。
  ensure('plans', 'color', "TEXT NOT NULL DEFAULT 'teal'");
  ensure('plans', 'goal_total', 'INTEGER NOT NULL DEFAULT 0');
  ensure('plans', 'goal_unit', 'TEXT');
  ensure('plans', 'completed_at', 'TEXT');
  ensure('tasks', 'color', "TEXT NOT NULL DEFAULT 'teal'");
  // 旧任务的归属从关联计划补齐，之后无计划任务也直接带 user_id。
  db.prepare(`UPDATE tasks SET user_id = COALESCE((SELECT p.user_id FROM plans p WHERE p.id = tasks.plan_id), '')
    WHERE user_id IS NULL OR user_id = ''`).run();
  // 迁移：旧账号绑定到原 OWNER_ID 数据空间，保留历史数据
  db.prepare("UPDATE accounts SET user_id = ? WHERE user_id IS NULL OR user_id = ''").run(OWNER_ID);
  // 迁移：旧建议绑定到其任务所属计划的用户；无法判定的归到 OWNER_ID
  db.prepare(`UPDATE suggestions SET user_id = (
    SELECT p.user_id FROM tasks t JOIN plans p ON p.id = t.plan_id WHERE t.id = suggestions.task_id
  ) WHERE user_id IS NULL OR user_id = ''`).run();
  db.prepare("UPDATE suggestions SET user_id = ? WHERE user_id IS NULL OR user_id = ''").run(OWNER_ID);
}
initSchema();
const TABLES = ['accounts', 'users', 'backlog_items', 'plans', 'ai_analyses', 'tasks', 'reminders', 'logs', 'suggestions', 'sessions'];
const ENC_FIELDS = {
  plans: ['title'],
  tasks: ['title', 'first_step'],
  backlog_items: ['title', 'notes', 'desired_outcome'],
  ai_analyses: ['payload'],
  logs: ['payload'],
  suggestions: ['content', 'reason'],
  task_steps: ['content'],
  feature_requests: ['description', 'expected']
};
function encRow(table, row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of ENC_FIELDS[table] || []) out[f] = vault.enc(out[f]);
  return out;
}
function decRow(table, row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of ENC_FIELDS[table] || []) out[f] = vault.dec(out[f]);
  return out;
}

const nowISO = () => new Date().toISOString();
const pad = (v) => String(v).padStart(2, '0');
const diffSec = (a, b) => Math.max(0, Math.round((Date.parse(a) - Date.parse(b)) / 1000));
const addMinutes = (iso, n) => new Date(Date.parse(iso) + n * 60000).toISOString();
const clockOf = (iso) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtDur = (s) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
};
const PRIORITY_OK = ['high', 'normal', 'low'];
const PRIORITY_NAME = { high: '高', normal: '普通', low: '低' };
const priorityOf = (v) => (PRIORITY_OK.includes(v) ? v : 'normal');

// ---------- 密码与会话 ----------
function hashPassword(password) {
  const salt = randomBytes(16).toString('base64url');
  const hash = scryptSync(String(password), salt, 64).toString('base64url');
  return `${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  try {
    const [salt, hash] = String(stored).split('$');
    const a = scryptSync(String(password), salt, 64);
    const b = Buffer.from(hash, 'base64url');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}

// 验证码持久化在 DO SQLite 中：Worker 重新部署 / DO 重启后用户手上的图仍然有效。
function newCaptcha() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[randomInt(chars.length)]; // 密码学安全随机
  const id = randomUUID();
  const now = Date.now();
  db.prepare('DELETE FROM captchas WHERE expires_at < ?').run(now);
  db.prepare('INSERT INTO captchas (id, code, expires_at, tries) VALUES (?, ?, ?, 0)').run(id, code, now + 3 * 60 * 1000);
  // 数量上限，防止匿名请求塞满存储
  const over = db.prepare('SELECT id FROM captchas ORDER BY rowid DESC LIMIT -1 OFFSET 500').all();
  for (const r of over) db.prepare('DELETE FROM captchas WHERE id = ?').run(r.id);
  const glyphs = [...code].map((c, i) => {
    const rot = Math.round((Math.random() - 0.5) * 34);
    const x = 14 + i * 32;
    const y = 40 + Math.round((Math.random() - 0.5) * 8);
    const color = ['#1d4ed8', '#b91c1c', '#047857', '#7c3aed'][i % 4];
    return `<text x="${x}" y="${y}" fill="${color}" font-size="30" font-family="Georgia,serif" font-weight="bold" transform="rotate(${rot} ${x} ${y})">${c}</text>`;
  }).join('');
  const lines = Array.from({ length: 4 }, () => {
    const y = 8 + Math.floor(Math.random() * 48);
    return `<line x1="0" y1="${y}" x2="176" y2="${y + Math.round((Math.random() - 0.5) * 16)}" stroke="#94a3b8" stroke-width="1.2" opacity="0.6"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="176" height="56" viewBox="0 0 176 56"><rect width="176" height="56" fill="#f8fafc"/>${lines}${glyphs}</svg>`;
  return { id, image: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
}
function useCaptcha(id, text) {
  const key = String(id || '');
  const c = db.prepare('SELECT id, code, expires_at, tries FROM captchas WHERE id = ?').get(key);
  if (!c || Number(c.expires_at) < Date.now()) {
    db.prepare('DELETE FROM captchas WHERE id = ?').run(key);
    return false;
  }
  const tries = Number(c.tries) + 1;
  // 单个验证码最多尝试 3 次，杜绝离线爆破/OCR 反复试同一个图
  if (tries > 3) { db.prepare('DELETE FROM captchas WHERE id = ?').run(key); return false; }
  db.prepare('UPDATE captchas SET tries = ? WHERE id = ?').run(tries, key);
  const ok = String(text || '').trim().toUpperCase() === c.code;
  if (ok) db.prepare('DELETE FROM captchas WHERE id = ?').run(key);
  return ok;
}

function createSession(userId) {
  const token = randomBytes(32).toString('base64url'); // 256 bit 熵，不可预测
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at < ?').run(userId, nowISO());
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(token, userId, nowISO(), expires, nowISO());
  return token;
}
function sessionFromReq(req) {
  const cookie = req.headers.cookie || '';
  const token = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token || token.length > 128) return null;
  const row = db.prepare('SELECT user_id, expires_at, last_seen_at FROM sessions WHERE token = ?').get(token);
  if (!row || Date.parse(row.expires_at) < Date.now()) return null;
  // 空闲 5 小时即删除服务端会话：再次访问只能是登录页，且必须手输验证码 + 点击登录。
  const seen = Date.parse(row.last_seen_at || '');
  if (!Number.isFinite(seen) || Date.now() - seen > SESSION_IDLE_MS) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?').run(nowISO(), token);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  return user ? { token, userId: row.user_id, user } : null;
}
function setCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`);
}
function clearCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}
// 启动时清理过期会话与历史重复设备记录，避免列表重复显示同一设备
db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowISO());
dedupeTrustedDevices();
function accountByUsername(username) {
  return db.prepare('SELECT * FROM accounts WHERE username = ?').get(String(username || '').trim());
}
function accountById(id) {
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
}
// ---------- 账号扩展属性与权限 ----------
const OWNER_USERNAME = 'zhuzhuxia';          // 超级账号：唯一可标记建议「已解决」，天然拥有管理员权限
// 重置口令只从部署配置 vars.RESET_PASSWORD 读取，代码内不保留任何默认口令
const profileOf = (uid) => db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').get(uid) || {};
function ensureProfile(uid, username) {
  db.prepare('INSERT OR IGNORE INTO user_profiles (user_id, nickname, role) VALUES (?, ?, ?)')
    .run(uid, username, username === OWNER_USERNAME ? 'admin' : 'user');
  return profileOf(uid);
}
function usernameOf(uid) {
  if (!uid) return '';
  return db.prepare('SELECT username FROM accounts WHERE user_id = ?').get(uid)?.username
    || db.prepare('SELECT username FROM users WHERE id = ?').get(uid)?.username || '';
}
const isSuper = (uid) => !!uid && usernameOf(uid).toLowerCase() === OWNER_USERNAME;
const isAdmin = (uid) => !!uid && (isSuper(uid) || profileOf(uid).role === 'admin');

// ---------- v23：IP 访问权限（白名单 / 黑名单） ----------
// 规则存 access_rules 表，纳入 D1 双向回补；所有读取都容错，避免 DDL 尚未就绪时 500。
const DEFAULT_ALLOW = ['113.133.208.56', '113.133.208.0/24', '211.137.124.232', '211.137.124.0/24']; // 系统预置白名单（线上实测出口 IP 与所属网段），可在界面增删
const ipv4ToInt = (ip) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const n = m.slice(1).map(Number);
  if (n.some((x) => x > 255)) return null;
  return ((n[0] << 24) >>> 0) + (n[1] << 16) + (n[2] << 8) + n[3];
};
function normalizeRuleIp(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v || v.length > 64) return '';
  if (v === '*') return '*';
  if (v.includes('*')) {
    const seg = v.split('.');
    if (seg.length !== 4 || !seg.every((x) => x === '*' || /^\d{1,3}$/.test(x))) return '';
    if (seg.some((x) => x !== '*' && Number(x) > 255)) return '';
    // 通配只允许从右往左连续，避免出现 10.*.1.2 这类歧义规则
    for (let i = 1; i < 4; i++) if (seg[i - 1] === '*' && seg[i] !== '*') return '';
    return seg.join('.');
  }
  const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(v);
  if (cidr) {
    if (ipv4ToInt(cidr[1]) === null) return '';
    const bits = Number(cidr[2]);
    if (bits < 0 || bits > 32) return '';
    return `${cidr[1]}/${bits}`;
  }
  if (ipv4ToInt(v) !== null) return v;
  if (/^[0-9a-f:]+$/.test(v) && v.includes(':') && v.length <= 45) return v; // IPv6 简化校验
  return '';
}
function ipMatchesRule(ip, rule) {
  if (!rule || !ip) return false;
  if (rule === '*' || ip === rule) return true;
  if (rule.includes('*')) {
    const seg = rule.split('.'), cur = ip.split('.');
    if (seg.length !== 4 || cur.length !== 4) return false;
    return seg.every((s, i) => s === '*' || s === cur[i]);
  }
  const cidr = /^(.+)\/(\d+)$/.exec(rule);
  if (cidr) {
    const a = ipv4ToInt(ip), b = ipv4ToInt(cidr[1]);
    if (a === null || b === null) return false;
    const bits = Number(cidr[2]);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (a & mask) === (b & mask);
  }
  return false;
}
function accessRulesOf(kind) {
  try { return db.prepare('SELECT ip, note, created_at FROM access_rules WHERE kind = ? ORDER BY created_at, ip').all(kind); }
  catch { return []; }
}
function seedDefaultWhitelist() {
  try {
    const hasKv = !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'kv'").get();
    const raw = String(env.DEFAULT_IP_WHITELIST || DEFAULT_ALLOW.join(','));
    // 标记存的是「已 seed 的默认配置串」：默认值变化时自动补齐新增规则，
    // 但用户手动删除某条默认规则不会被补回（配置串没变，直接返回）。
    const mark = hasKv ? db.prepare("SELECT v FROM kv WHERE k = 'access_default_loaded'").get()?.v : null;
    if (mark === raw) return;
    for (const part of raw.split(',')) {
      const ip = normalizeRuleIp(part);
      if (ip) db.prepare('INSERT OR IGNORE INTO access_rules (id, kind, ip, note) VALUES (?, ?, ?, ?)')
        .run(randomUUID(), 'whitelist', ip, '系统默认放行');
    }
    if (hasKv) db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('access_default_loaded', ?)").run(raw);
  } catch (e) { console.error('[默认白名单初始化]', String(e)); }
}
// v24 分层访问控制：黑名单永远硬拒绝；白名单退化为「可信网络」（免设备授权、自动信任设备）；
// 非白名单 IP 仍可打开登录页，由账号密码 + 验证码 + 可信设备 / 一次性授权码决定能否进入。
// 需要临时锁死时，在 Cloudflare 后台设置 IP_STRICT=1 即恢复 v23 的硬白名单行为。
function ipAccessDecision(ip) {
  // 紧急恢复开关：Cloudflare 后台设置 IP_ACCESS_OFF=1 可临时关闭门禁，避免误配规则把自己锁在外面
  if (String(env.IP_ACCESS_OFF || '') === '1') return { ok: true, reason: 'disabled' };
  const clean = normalizeIp(ip);
  if (!clean || isLoopback(clean) || clean.startsWith('127.')) return { ok: true, reason: 'loopback' };
  const black = accessRulesOf('blacklist');
  if (black.some((r) => ipMatchesRule(clean, r.ip))) return { ok: false, reason: 'blacklist' };
  const white = accessRulesOf('whitelist');
  if (white.some((r) => ipMatchesRule(clean, r.ip))) return { ok: true, reason: 'whitelist' };
  if (String(env.IP_STRICT || '') === '1') return { ok: false, reason: 'not-in-whitelist' };
  return { ok: true, reason: 'unlisted' };
}

// ---------- v24：可信设备与一次性设备授权码 ----------
const deviceHash = (token) => createHash('sha256').update(String(token || '')).digest('hex');
function deviceTokenFromReq(req) {
  const cookie = String(req.headers.cookie || '');
  return cookie.split(';').map((s) => s.trim())
    .find((s) => s.startsWith(`${DEVICE_COOKIE}=`))?.slice(DEVICE_COOKIE.length + 1) || '';
}
function setDeviceCookie(res, token) {
  const line = `${DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_DAYS * 86400}`;
  // Workers 的 Headers.append 会生成独立的 Set-Cookie 头，避免与会话 Cookie 合并造成解析歧义
  if (typeof res.appendHeader === 'function') res.appendHeader('Set-Cookie', line);
  else {
    const cur = String(res.getHeader?.('Set-Cookie') || '');
    res.setHeader('Set-Cookie', cur ? `${cur}, ${line}` : line);
  }
}
function trustedDeviceOf(uid, token) {
  if (!uid || !token) return null;
  try { return db.prepare('SELECT * FROM trusted_devices WHERE user_id = ? AND token_hash = ?').get(uid, deviceHash(token)) || null; }
  catch { return null; }
}
function isTrustedDevice(uid, req) {
  return !!trustedDeviceOf(uid, deviceTokenFromReq(req));
}
// 同一设备只保留一条信任记录：有标签按 user + label 合并，历史无标签按 user + last_ip 合并。
// 合并时若当前设备 Cookie 落在被删行上，将其 token_hash 转移到保留行，避免误踢当前设备。
function dedupeTrustedDevices(curToken = '') {
  try {
    const rows = db.prepare('SELECT id, user_id, token_hash, label, last_ip, last_seen_at FROM trusted_devices ORDER BY last_seen_at DESC, rowid DESC').all();
    const keep = new Map(), curHash = curToken ? deviceHash(curToken) : '';
    for (const r of rows) {
      const label = String(r.label || '').trim();
      const key = `${r.user_id}|${label ? `L:${label}` : `IP:${r.last_ip || ''}`}`;
      if (!keep.has(key)) { keep.set(key, r); continue; }
      const main = keep.get(key);
      if (curHash && r.token_hash === curHash) {
        db.prepare('UPDATE trusted_devices SET token_hash = ?, last_ip = ?, last_seen_at = ? WHERE id = ?')
          .run(curHash, r.last_ip || main.last_ip, r.last_seen_at || main.last_seen_at, main.id);
      }
      db.prepare('DELETE FROM trusted_devices WHERE id = ?').run(r.id);
    }
  } catch {}
}
function trustDevice(uid, res, req, ip, label) {
  const oldToken = deviceTokenFromReq(req);
  const existing = trustedDeviceOf(uid, oldToken);
  const normIp = normalizeIp(ip);
  const cleanLabel = String(label || '').slice(0, 40) || null;
  if (existing && oldToken) {
    db.prepare('UPDATE trusted_devices SET last_ip = ?, last_seen_at = ?, label = COALESCE(?, label) WHERE id = ?')
      .run(normIp, nowISO(), cleanLabel, existing.id);
    setDeviceCookie(res, oldToken);
    return existing.id;
  }
  dedupeTrustedDevices(oldToken);
  // 同一设备重复登录（Cookie 丢失 / 换网络）只更新既有记录，不再插入新行
  const same = cleanLabel
    ? db.prepare('SELECT * FROM trusted_devices WHERE user_id = ? AND label = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT 1').get(uid, cleanLabel)
    : db.prepare("SELECT * FROM trusted_devices WHERE user_id = ? AND (label IS NULL OR label = '') AND last_ip = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT 1").get(uid, normIp);
  const token = Buffer.from(randomBytes(32)).toString('base64url');
  if (same) {
    db.prepare('UPDATE trusted_devices SET token_hash = ?, label = COALESCE(?, label), last_ip = ?, last_seen_at = ? WHERE id = ?')
      .run(deviceHash(token), cleanLabel, normIp, nowISO(), same.id);
    setDeviceCookie(res, token);
    return same.id;
  }
  const id = randomUUID();
  db.prepare('INSERT INTO trusted_devices (id, user_id, token_hash, label, last_ip, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, uid, deviceHash(token), cleanLabel, normIp, nowISO(), nowISO());
  setDeviceCookie(res, token);
  return id;
}
function newDeviceCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += String(randomInt(10));
  const expiresAt = Date.now() + DEVICE_CODE_TTL_MS;
  db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)')
    .run(`device_code:${code}`, JSON.stringify({ expiresAt }));
  try {
    for (const r of db.prepare("SELECT k, v FROM kv WHERE k LIKE 'device_code:%'").all()) {
      let exp = 0;
      try { exp = JSON.parse(r.v).expiresAt || 0; } catch {}
      if (exp < Date.now()) db.prepare('DELETE FROM kv WHERE k = ?').run(r.k);
    }
  } catch {}
  return { code, expiresAt: new Date(expiresAt).toISOString(), ttlMinutes: 5 };
}
function consumeDeviceCode(raw) {
  const code = String(raw || '').trim();
  if (!/^\d{6}$/.test(code)) return false;
  const key = `device_code:${code}`;
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(key);
  if (!row) return false;
  let data;
  try { data = JSON.parse(row.v); } catch { return false; }
  if (!data || !(data.expiresAt > Date.now())) return false;
  db.prepare('DELETE FROM kv WHERE k = ?').run(key);
  return true;
}
// 登录/注册门槛：可信网络直接放行；陌生网络下必须已有可信设备或一次性授权码。
function deviceGate(uid, req, ip, access, body) {
  if (access.reason === 'whitelist' || access.reason === 'loopback' || access.reason === 'disabled') return 'network';
  if (isTrustedDevice(uid, req)) return 'device';
  if (consumeDeviceCode(body?.deviceCode)) return 'code';
  return null;
}
function touchLogin(uid) {
  ensureProfile(uid, usernameOf(uid));
  db.prepare('UPDATE user_profiles SET last_login_at = ? WHERE user_id = ?').run(nowISO(), uid);
}
// 删除账号的级联清理：按外键依赖顺序先清子表再删凭证本体。
// 用子查询定位归属数据，避免拼接可变长 IN 列表；写语句由 SqlDb 自动镜像到 D1。
function deleteAccountCascade(targetId) {
  const owned = 'SELECT id FROM tasks WHERE plan_id IN (SELECT id FROM plans WHERE user_id = ?) OR user_id = ?';
  db.prepare(`DELETE FROM task_steps WHERE task_id IN (${owned})`).run(targetId, targetId);
  db.prepare(`DELETE FROM logs WHERE task_id IN (${owned})`).run(targetId, targetId);
  db.prepare(`DELETE FROM reminders WHERE task_id IN (${owned})`).run(targetId, targetId);
  // suggestions 关联 task_id，必须在删除任务前清理，否则触发外键约束
  db.prepare(`DELETE FROM suggestions WHERE task_id IN (${owned}) OR user_id = ?`).run(targetId, targetId, targetId);
  db.prepare('DELETE FROM tasks WHERE plan_id IN (SELECT id FROM plans WHERE user_id = ?) OR user_id = ?').run(targetId, targetId);
  db.prepare('DELETE FROM ai_analyses WHERE backlog_id IN (SELECT id FROM backlog_items WHERE user_id = ?)').run(targetId);
  db.prepare('UPDATE plans SET parent_id = NULL WHERE user_id = ?').run(targetId);
  db.prepare('DELETE FROM plans WHERE user_id = ?').run(targetId);
  db.prepare('DELETE FROM backlog_items WHERE user_id = ?').run(targetId);
  for (const table of ['snapshots', 'feature_requests', 'password_reset_requests', 'event_logs', 'sessions', 'task_checkins', 'weekly_reports', 'trusted_devices']) {
    db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(targetId);
  }
  db.prepare('DELETE FROM accounts WHERE user_id = ?').run(targetId);
  db.prepare('DELETE FROM user_profiles WHERE user_id = ?').run(targetId);
  db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
}
function authState(req) {
  const session = sessionFromReq(req);
  const anyAccount = db.prepare('SELECT count(*) AS n FROM accounts').get().n > 0;
  const uid = session?.userId || null;
  const uname = uid ? usernameOf(uid) : (session?.user?.username || session?.user?.name || null);
  const profile = uid ? profileOf(uid) : {};
  return {
    registered: anyAccount,
    authenticated: !!session,
    locked: false,
    username: uname,
    nickname: profile.nickname || uname || null,
    role: isAdmin(uid) ? 'admin' : 'user',
    isAdmin: isAdmin(uid),
    isSuper: isSuper(uid)
  };
}

// ---------- 业务辅助 ----------
const STAGES = [
  { stage: '预告', offset: -1440, channel: 'in_app' },
  { stage: '启动', offset: -30, channel: 'in_app' },
  { stage: '到期', offset: 0, channel: 'system' },
  { stage: '追踪', offset: 15, channel: 'system' }
];

function getTask(id) {
  return decRow('tasks', db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
}
// DO SQLite 默认开启外键约束，tasks.plan_id 不能为空串。
// 用一个隐藏的「收件箱」计划作锚点承载无计划任务；前端不把它当普通计划展示。
const inboxId = (uid) => `inbox-${uid}`;
function ensureInbox(uid) {
  const id = inboxId(uid);
  if (!db.prepare('SELECT 1 FROM plans WHERE id = ? AND user_id = ?').get(id, uid)) {
    db.prepare("INSERT OR IGNORE INTO plans (id, user_id, type, title, target_date, status, sort_order) VALUES (?, ?, 'day', ?, ?, 'inbox', -1)")
      .run(id, uid, vault.enc('未归类任务'), cnDay());
  }
  return id;
}
// 校验任务是否属于当前用户，防止跨账号访问；无计划任务直接以 user_id 归属。
function taskOwnedBy(id, uid) {
  return !!db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND ${TASK_OWNER_SQL}`).get(id, uid);
}
function logEvent(taskId, eventType, reason, payload) {
  const encoded = payload ? vault.enc(JSON.stringify(payload)) : null;
  db.prepare('INSERT INTO logs (id, task_id, event_type, reason, payload, occurred_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), taskId, eventType, reason ?? null, encoded, nowISO());
}
function createReminders(task) {
  if (!task.due_at) return;
  const stmt = db.prepare('INSERT INTO reminders (id, task_id, stage, offset_minutes, trigger_at, channel) VALUES (?, ?, ?, ?, ?, ?)');
  for (const s of STAGES) {
    stmt.run(randomUUID(), task.id, s.stage, s.offset, addMinutes(task.due_at, s.offset), s.channel);
  }
}
function reminderCopy(stage, task) {
  const title = task.title;
  const minutes = task.estimate_minutes;
  if (stage === '预告') return { title: `明天 ${clockOf(task.due_at)} 有安排`, body: `「${title}」预计 ${minutes} 分钟。现在看一眼，明天不慌。`, actions: ['查看计划', '调整时间'] };
  if (stage === '启动') return { title: '还有 30 分钟开始', body: `「${title}」第一步：${task.first_step || '先打开任务，写下第一行'}。只要 2 分钟。`, actions: ['开始 2 分钟', '推迟 10 分'] };
  if (stage === '到期') return { title: `现在开始「${title}」？`, body: `预计 ${minutes} 分钟。做完就能划掉今天的一件事。`, actions: ['开始', '拆分', '不做'] };
  if (stage === '追踪') return { title: `「${title}」卡住了吗？`, body: '选一个原因就好，我们帮你把计划改到能开始。', actions: ['太难', '没头绪', '不重要', '被打断'] };
  return { title: '今天 3 件事完成 1 件', body: '剩下的要顺延到明天吗？一键重排，不用自己想。', actions: ['一键顺延', '看看明细'] };
}
function gentleSummary(t) {
  const planned = t.estimate_minutes * 60;
  const focus = t.actual_focus_sec;
  const paused = t.paused_sec;
  const due = t.due_at ? Date.parse(t.due_at) : Date.parse(t.run_started_at) + planned * 1000;
  const finish = t.completed_at ? Date.parse(t.completed_at) : Date.now();
  const diffMin = Math.round((finish - due) / 60000);
  const parts = [`「${t.title}」原计划 ${fmtDur(planned)}，你专注了 ${fmtDur(focus)}`];
  if (t.pause_count > 0) parts.push(`，中间暂停了 ${t.pause_count} 次（约 ${fmtDur(paused)}）`);
  if (t.delay_count > 0) parts.push(`，把计划往后挪了 ${t.delay_count} 次`);
  parts.push(`。${clockOf(t.completed_at || nowISO())} 完成`);
  if (diffMin <= 0) parts.push('，和最初的安排刚刚好。');
  else if (diffMin <= 10) parts.push(`，比原计划多花了 ${diffMin} 分钟——中途有事很正常，能回来接着做完就很好。`);
  else if (t.pause_count >= 3 || t.delay_count >= 2) parts.push(`，比原计划多花了 ${diffMin} 分钟。看来原来的安排有点紧，下次我们可以把它拆成两个更小的步骤。`);
  else parts.push(`，比原计划多花了 ${diffMin} 分钟。每一步都有记录，下次预估会更准。`);
  return parts.join('');
}

function taskStarted(t) {
  return !!t.run_started_at || ['doing', 'done', 'skipped'].includes(t.status);
}
// 激活继续完成：把已完成 / 已跳过任务恢复为待完成，撤销由完成动作自动产生的打卡流水，保留真实专注时长。
// 同时清空所属计划的完成标记，避免计划列表仍按「所有任务完成」判定为已完成。
function restoreTaskActivation(id, uid) {
  for (const r of db.prepare('SELECT id, note FROM task_checkins WHERE task_id = ? AND user_id = ?').all(id, uid)) {
    const note = r.note ? vault.dec(r.note) : '';
    if (!note || note === '补卡完成') db.prepare('DELETE FROM task_checkins WHERE id = ?').run(r.id);
  }
  db.prepare("UPDATE tasks SET status = 'todo', completed_at = NULL, run_active_since = NULL WHERE id = ? AND status IN ('done','skipped')").run(id);
  db.prepare("UPDATE plans SET completed_at = NULL, status = 'active' WHERE id = (SELECT plan_id FROM tasks WHERE id = ?) AND id NOT LIKE 'inbox-%'").run(id);
  logEvent(id, 'activated', null, null);
}
function deleteTaskCascade(id) {
  db.prepare('DELETE FROM reminders WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM suggestions WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}
function deletePlanCascade(id) {
  const tasks = db.prepare('SELECT id FROM tasks WHERE plan_id = ?').all(id);
  tasks.forEach((t) => deleteTaskCascade(t.id));
  db.prepare('DELETE FROM plans WHERE id = ?').run(id);
}

const URGENCY_NAME = {
  urgent_important: '紧急且重要', urgent_not_important: '紧急不重要',
  not_urgent_important: '重要不紧急', not_urgent_not_important: '不紧急不重要'
};
const SKILL_RULES = [
  { keys: ['数据', '分析', '报表', 'excel', 'sql', '统计'], foundation: '数据分析基础', foundationMin: 120, advanced: 'SQL 与可视化进阶', advancedMin: 300, reason: '任务描述包含数据类关键词，基础不牢会让每一步都返工。' },
  { keys: ['写作', '报告', '复盘', '文档', '文章', '文案'], foundation: '结构化表达', foundationMin: 90, advanced: '长文写作与论证', advancedMin: 240, reason: '表达类任务最常见的卡点是不知道先写什么，结构化模板能直接降低启动难度。' },
  { keys: ['编程', '开发', '代码', '网站', '小程序', '程序', '系统'], foundation: '版本管理与调试基础', foundationMin: 120, advanced: '工程化与自动化测试', advancedMin: 300, reason: '开发类任务如果不先会调试和版本管理，很容易卡在环境问题而不是任务本身。' },
  { keys: ['英语', '口语', '听力', '单词', '外语'], foundation: '高频词汇与每日听力', foundationMin: 120, advanced: '场景口语训练', advancedMin: 240, reason: '语言类任务靠集中突击效果差，先建立每日固定输入更容易坚持。' },
  { keys: ['设计', 'ui', '界面', '画图', '海报', '视觉'], foundation: '设计四原则', foundationMin: 90, advanced: '组件规范与一致性', advancedMin: 240, reason: '设计类任务先补基础原则，能减少反复改稿。' },
  { keys: ['考试', '备考', '证书', '复习', '刷题'], foundation: '知识框架梳理', foundationMin: 120, advanced: '真题与错题复盘', advancedMin: 300, reason: '备考类任务先有框架再刷题，否则错题无法归因。' },
  { keys: ['健身', '运动', '跑步', '减脂', '体能'], foundation: '基础体能与热身', foundationMin: 90, advanced: '训练周期与饮食配合', advancedMin: 240, reason: '运动类任务跳过基础热身最容易中断或受伤。' },
  { keys: ['演讲', '汇报', '答辩', '表达', '分享'], foundation: '结构化表达', foundationMin: 90, advanced: '演练与反馈闭环', advancedMin: 240, reason: '表达类任务的核心差距在演练次数，不在讲稿字数。' }
];
function localAnalyze(item, uid) {
  const r = userReality(uid);
  const text = `${item.title} ${item.notes || ''} ${item.desired_outcome || ''}`.toLowerCase();
  const matched = SKILL_RULES.filter((rule) => rule.keys.some((k) => text.includes(k)));
  const deep = text.includes('深入') || text.includes('进阶') || text.includes('系统') || text.includes('精通') || item.urgency === 'not_urgent_important';
  const skills = (matched.length ? matched : [{
    foundation: '任务拆解与复盘方法', foundationMin: 60, advanced: '领域专项方法', advancedMin: 120,
    reason: '没有识别到明确领域，先补通用的拆解与复盘方法，比直接上手更稳。'
  }]).flatMap((rule) => {
    const list = [{ name: rule.foundation, level: '基础补充', minutes: rule.foundationMin, suggestion: `先用 ${rule.foundationMin} 分钟掌握够用的基础，够用就停，不追求系统学完。`, reason: rule.reason }];
    if (deep) list.push({ name: rule.advanced, level: '深入学习', minutes: rule.advancedMin, suggestion: `完成第一版产出后再投入 ${rule.advancedMin} 分钟深入，避免学完才动手。`, reason: '你已经标了深入/长期，或这件事重要不紧急，适合在第一版之后做系统提升。' });
    return list;
  });
  const slot = Math.max(15, Math.min(60, Math.round(r.defaultEstimate * r.overrunRatio / 5) * 5));
  const big = Math.min(90, slot * 2);
  const decomposition = [
    { step: `明确「${item.title}」的验收标准与任务边界`, minutes: slot, reason: `先定做到什么算完成；按你单步偏好 ${r.defaultEstimate} 分钟、近 30 天预估偏差 ${r.overrunRatio} 倍折算为 ${slot} 分钟。` },
    { step: '列出需要的资料、工具与最小可交付版本', minutes: slot, reason: '资料缺失与范围过大是最常见的启动卡点，先备齐并圈定最小版本。' },
    { step: `完成一次「${skills[0].name}」基础练习`, minutes: slot, reason: '把技能补齐做成一个可完成的小块，而不是模糊地「抽空学」。' },
    { step: '完成第一版核心产出并自检', minutes: big, reason: `单次专注控制在 ${big} 分钟内，超过再拆一层；完成后按验收标准逐条核对。` },
    { step: '交付、记录实际用时与卡点', minutes: slot, reason: '记下真实用时与卡点，用于校准下次预估和规划建议。' }
  ];
  const workMinutes = decomposition.reduce((s, x) => s + x.minutes, 0);
  const learnMinutes = skills.reduce((s, x) => s + x.minutes, 0);
  const total = workMinutes + learnMinutes;
  // 容量以近 14 天真实日均专注为准；没有打卡历史时才退回到用户设置的每日重点数
  const capacity = r.avgDailyMin > 0 ? r.avgDailyMin : r.defaultEstimate * r.maxDailyFocus;
  const capacitySource = r.avgDailyMin > 0
    ? `近 14 天打卡 ${r.days14} 天共 ${r.minutes14} 分钟，真实日均 ${r.avgDailyMin} 分钟`
    : `暂无近 14 天打卡记录，按单步 ${r.defaultEstimate} 分钟 × 每天 ${r.maxDailyFocus} 个重点估算`;
  const workingDays = Math.max(1, Math.ceil(total / Math.max(15, capacity)));
  const biasBuffer = r.overrunRatio > 1.25 ? 1 : 0;
  const quadBuffer = item.urgency === 'urgent_important' ? 1 : item.urgency === 'not_urgent_important' ? 2 : 1;
  const buffer = quadBuffer + biasBuffer;
  const days = workingDays + buffer;
  const cycle = {
    days, label: days <= 7 ? `${days} 天` : `${Math.ceil(days / 7)} 周左右`,
    reason: `${capacitySource}；执行 ${workMinutes} 分钟 + 技能补齐 ${learnMinutes} 分钟 = ${total} 分钟，需 ${workingDays} 天，加 ${quadBuffer} 天四象限缓冲${biasBuffer ? `与 ${biasBuffer} 天预估偏差缓冲` : ''}。当前还有 ${r.openTasks} 件未完成任务（其中逾期 ${r.overdueTasks} 件），如继续加码需同步调整既有排期。`
  };
  const hardCnt = r.reasons['太难'] || 0, interruptCnt = r.reasons['被打断'] || 0;
  const loadVerdict = r.overdueTasks > 0 ? '当前已有逾期任务，先清逾期再启动这条，否则会继续拉长战线'
    : r.todayLoad >= r.maxDailyFocus ? `今天已排 ${r.todayLoad} 件到期/逾期任务，达到每日 ${r.maxDailyFocus} 个重点上限，建议排期而非立刻加码`
      : r.avgDailyMin > 0 ? `按真实日均 ${r.avgDailyMin} 分钟，可以在 ${days <= 7 ? '本周' : '未来几周'}稳定安排 ${r.defaultEstimate} 分钟时段`
        : '缺少历史节奏数据，建议先用 1 个 25 分钟时段试跑后再估算';
  const priorityVerdict = {
    urgent_important: '紧急且重要：建议今天先完成第一步，不等待状态',
    urgent_not_important: '紧急不重要：只做到够用，能转交就转交',
    not_urgent_important: '重要不紧急：固定每周时段投入，避免拖成紧急',
    not_urgent_not_important: '不紧急不重要：可暂缓或放弃，放下也是计划的一部分'
  }[item.urgency] || '按普通优先级排期';
  const dimensions = [
    {
      angle: '容量可行性',
      conclusion: loadVerdict,
      evidence: `${capacitySource}；当前未完成 ${r.openTasks} 件、逾期 ${r.overdueTasks} 件、临近 ${r.soonTasks} 件。`,
      action: r.overdueTasks > 0 ? `先把 ${r.overdueList[0] ? `「${r.overdueList[0].title}」等逾期任务` : '逾期任务'}处理掉，再给这条预留 ${slot} 分钟。` : `先安排 1 个 ${slot} 分钟时段，观察真实用时后再决定是否加时段。`
    },
    {
      angle: '优先级与取舍',
      conclusion: priorityVerdict,
      evidence: `标记「${URGENCY_NAME[item.urgency] || item.urgency}」、优先级「${PRIORITY_NAME[item.priority] || '普通'}」；历史标记「不重要」${r.reasons['不重要'] || 0} 次。`,
      action: item.urgency === 'not_urgent_not_important' ? '先放入预备池不转正，等确认确实需要再启动。' : `按「${URGENCY_NAME[item.urgency] || item.urgency}」排入对应日程，避免与逾期任务抢时段。`
    },
    {
      angle: '拆解与里程碑',
      conclusion: `拆成 ${decomposition.length} 步，总投入约 ${workMinutes} 分钟执行 + ${learnMinutes} 分钟技能补齐，预计 ${cycle.label}完成。`,
      evidence: `近 30 天已完成 ${r.done30} 件，实际专注 / 预估平均 ${r.overrunRatio} 倍；单步按 ${slot} 分钟、核心产出按 ${big} 分钟设定。`,
      action: `第一个里程碑只做「${decomposition[0].step}」，用 ${slot} 分钟产出明确的完成标准。`
    },
    {
      angle: '技能与卡点',
      conclusion: matched.length ? `识别到需补齐「${skills[0].name}」${deep ? `并深入「${skills[1]?.name || skills[0].name}」` : ''}。` : '未识别到特定领域技能，主要风险在启动与拆解而非专业能力。',
      evidence: `累计暂停 ${r.pauseCount} 次、延期 ${r.delayCount} 次；「太难」${hardCnt} 次、「被打断」${interruptCnt} 次。`,
      action: hardCnt > 0 ? '把第一步缩到 15–25 分钟并写出具体动作，降低「太难」触发概率。' : interruptCnt > 0 || r.pauseCount >= 3 ? '固定一段不被打断的专注时段，先把手机等干扰移开。' : `按技能补齐路径先练 ${skills[0].minutes} 分钟基础，够用就停。`
    },
    {
      angle: '风险与缓冲',
      conclusion: `预估偏差 ${r.overrunRatio} 倍、缓冲 ${buffer} 天，风险主要在范围扩张与既有任务挤压。`,
      evidence: `${capacitySource}；无截止日任务 ${r.noDueTasks} 件、超过 7 天未动任务 ${r.staleTasks} 件、空计划 ${r.emptyPlans} 个。`,
      action: `先交付最小可交付版本并记录真实用时，${item.desired_outcome ? '对照你写的完成标准验收' : '补上完成标准后再验收'}，再决定是否投入深入部分。`
    }
  ];
  const warnings = {
    urgent_important: ['紧急且重要，建议今天就启动第一步，不要等状态好。'],
    urgent_not_important: ['紧急但不重要，建议只做到够用，或直接转交给别人。'],
    not_urgent_important: ['重要但不紧急，建议固定每周投入，否则容易拖成紧急。'],
    not_urgent_not_important: ['不紧急也不重要，建议先放着，或者干脆放弃——放下也是计划的一部分。']
  }[item.urgency] || [];
  if (r.overdueTasks > 0) warnings.push(`当前有 ${r.overdueTasks} 件逾期任务未完成，新增事项前请先处理逾期。`);
  if (r.overrunRatio > 1.25) warnings.push(`近 30 天实际用时约为预估的 ${r.overrunRatio} 倍，排期已按此放大单步时长并增加缓冲。`);
  const questions = [];
  if (!item.desired_outcome) questions.push('你希望最终的交付物长什么样，做到什么算完成？');
  if (!item.notes) questions.push('有哪些背景、约束或已有资料需要提前准备？');
  questions.push('每周大概能稳定为这件事投入几个 25 分钟时段？');
  return {
    provider: 'local',
    payload: {
      summary: `「${item.title}」从容量、优先级、拆解、技能卡点与风险五个角度看，预计 ${cycle.label}完成；${loadVerdict}。`,
      urgency_name: URGENCY_NAME[item.urgency] || item.urgency,
      priority_name: PRIORITY_NAME[item.priority] || '普通',
      dimensions, decomposition, cycle, skills, warnings, questions
    }
  };
}
// 模型输出必须带理由，否则不展示（延续最初「无理由不推荐」的设计约束）
function validateAnalysis(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!Array.isArray(payload.decomposition) || !payload.decomposition.length) return false;
  if (!payload.decomposition.every((s) => s && s.step && s.reason)) return false;
  if (Array.isArray(payload.skills) && payload.skills.some((s) => !s || !s.name || !s.reason)) return false;
  if (payload.cycle && !payload.cycle.reason) return false;
  if (!Array.isArray(payload.dimensions) || payload.dimensions.length < 3) return false;
  if (!payload.dimensions.every((d) => d && d.angle && d.conclusion && d.evidence && d.action)) return false;
  return true;
}
const cut = (v, n = 800) => String(v ?? '').slice(0, n);
async function llmAnalyze(item, cfg, uid) {
  // 只发送预备计划字段与脱敏后的真实执行统计，且逐项截断，避免超长内容外发或拖垮请求
  const r = userReality(uid);
  const input = {
    title: cut(item.title, 200), urgency: item.urgency, priority: item.priority,
    notes: cut(item.notes, 800), desired_outcome: cut(item.desired_outcome, 400),
    userContext: {
      last14DaysCheckinDays: r.days14, last14DaysMinutes: r.minutes14, avgDailyMinutes: r.avgDailyMin,
      defaultEstimateMinutes: r.defaultEstimate, maxDailyFocus: r.maxDailyFocus,
      openTasks: r.openTasks, overdueTasks: r.overdueTasks, soonTasks: r.soonTasks,
      doneLast30Days: r.done30, overrunRatio: r.overrunRatio, reasons: r.reasons,
      pauseCount: r.pauseCount, delayCount: r.delayCount, noDueTasks: r.noDueTasks,
      staleTasks: r.staleTasks, emptyPlans: r.emptyPlans, streak: r.streak
    }
  };
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是务实的计划分析助手。只输出 JSON，字段为 summary/dimensions/decomposition/cycle/skills/warnings/questions。dimensions 至少含 4 个角度（容量可行性、优先级与取舍、拆解与里程碑、技能与卡点、风险与缓冲），每项含 angle/conclusion/evidence/action；evidence 必须引用 userContext 中的真实数字，action 必须可执行。decomposition 每项含 step/minutes/reason，skills 每项含 name/level/minutes/suggestion/reason，cycle 含 days/label/reason。禁止泛泛而谈或脱离用户实际数据，任何结论都要有依据与下一步动作。' },
        { role: 'user', content: JSON.stringify(input) }
      ]
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`模型服务返回 ${res.status}`);
  const json = await res.json();
  const payload = JSON.parse(json.choices[0].message.content);
  if (!validateAnalysis(payload)) throw new Error('模型输出缺少必要字段或理由');
  return {
    provider: 'openai', model: cfg.model,
    payload: {
      ...payload,
      urgency_name: URGENCY_NAME[item.urgency] || item.urgency,
      priority_name: PRIORITY_NAME[item.priority] || '普通',
      summary: payload.summary || `「${item.title}」的拆解建议`,
      warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
      questions: Array.isArray(payload.questions) ? payload.questions : []
    }
  };
}
async function analyzeBacklog(rawItem, uid) {
  const item = decRow('backlog_items', rawItem);
  const cfg = aiConfig();
  let result;
  if (cfg.enabled) {
    try { result = await llmAnalyze(item, cfg, uid); }
    catch (err) {
      // 失败或输出不符合多维实际口径时回落本地规则，并在卡片里标注，绝不伪装成模型输出
      result = localAnalyze(item, uid);
      result.provider = 'local-fallback';
      result.fallbackReason = publicError(err, '模型暂不可用');
      result.payload.warnings.push('这次由本地规则给出多维分析：模型暂不可用或输出未达要求，内容仍然可用。');
    }
  } else result = localAnalyze(item, uid);
  // 重新分析覆盖旧结果：只保留最新一份，避免卡片里出现多份互相矛盾的建议。
  db.prepare('DELETE FROM ai_analyses WHERE backlog_id = ?').run(item.id);
  db.prepare('INSERT INTO ai_analyses (id, backlog_id, provider, payload) VALUES (?, ?, ?, ?)')
    .run(randomUUID(), item.id, result.provider, vault.enc(JSON.stringify(result.payload)));
  db.prepare("UPDATE backlog_items SET status = 'analyzed' WHERE id = ?").run(item.id);
  return result;
}
function listBacklog(uid) {
  return db.prepare('SELECT * FROM backlog_items WHERE user_id = ? ORDER BY created_at DESC').all(uid).map((raw) => {
    const b = decRow('backlog_items', raw);
    const a = db.prepare('SELECT provider, payload FROM ai_analyses WHERE backlog_id = ? ORDER BY created_at DESC LIMIT 1').get(b.id);
    return { ...b, analysis: a ? { provider: a.provider, ...JSON.parse(vault.dec(a.payload)) } : null };
  });
}
function suggestionsFor(uid) {
  return db.prepare('SELECT * FROM suggestions WHERE user_id = ? ORDER BY created_at DESC').all(uid).map((s) => decRow('suggestions', s));
}
function refreshSuggestions(uid) {
  const r = userReality(uid);
  // 重新计算先清掉未采纳的旧建议，只保留已采纳记录，避免新旧口径混杂
  db.prepare('DELETE FROM suggestions WHERE user_id = ? AND accepted IS NULL').run(uid);
  const add = (taskId, kind, content, reason, minutes, confidence = 0.8) => {
    const exists = db.prepare('SELECT id FROM suggestions WHERE user_id = ? AND task_id IS ? AND kind = ? AND accepted IS NULL').get(uid, taskId ?? null, kind);
    if (exists) return;
    db.prepare('INSERT INTO suggestions (id, user_id, task_id, kind, content, reason, estimated_minutes, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), uid, taskId ?? null, kind, vault.enc(content), vault.enc(reason), minutes ?? null, confidence);
  };
  const slot = r.defaultEstimate;
  const evidence = (detail) => `依据：${detail}`;
  // 维度一：负荷节奏与预估校准
  if (r.todayLoad > r.maxDailyFocus) {
    add(null, '负荷节奏 · 限额聚焦', `今天只保留 ${r.maxDailyFocus} 件必做，其余顺延或移入预备池`,
      `${evidence(`今天到期 / 逾期共 ${r.todayLoad} 件，超过你设定的每日 ${r.maxDailyFocus} 个重点上限；当前未完成 ${r.openTasks} 件。`)}｜下一步：先按「逾期优先 → 截止最近 → 优先级」选出 ${r.maxDailyFocus} 件，其余点「调整截止日」改期。`, null, 0.92);
  }
  if (r.avgDailyMin > 0 && r.overrunRatio > 1.25) {
    const factor = Math.min(2, Math.round(r.overrunRatio * 10) / 10);
    add(null, '负荷节奏 · 预估校准', `同类任务的预计时长按 ${factor} 倍上调，并优先拆小`,
      `${evidence(`近 30 天完成 ${r.done30} 件，实际专注 / 预估平均为 ${r.overrunRatio} 倍；单步偏好 ${slot} 分钟，近 14 天真实日均 ${r.avgDailyMin} 分钟。`)}｜下一步：新建任务时把预估从 ${slot} 分钟提高到 ${Math.round(slot * factor)} 分钟，或直接拆成两个 ${slot} 分钟小块。`, Math.round(slot * factor), 0.9);
  }
  if (r.avgDailyMin === 0) {
    add(null, '负荷节奏 · 启动第一拍', `今天先完成 1 个 ${slot} 分钟的最小任务，建立打卡节奏`,
      `${evidence('近 14 天还没有打卡记录，缺少可用于估算的节奏数据。')}｜下一步：从「今天要处理」里选一件最短的事，用执行台开始 ${slot} 分钟计时。`, slot, 0.85);
  }
  // 维度二：逾期与截止风险
  if (r.overdueList.length) {
    const first = r.overdueList[0];
    const oldest = Math.max(...r.overdueList.map((t) => Math.max(0, -dayDiff(dayOfIso(t.due_at || t.adjusted_due_at) || r.today, r.today))));
    add(first.id, '截止风险 · 优先清逾期', `先处理「${first.title}」，再安排新的计划`,
      `${evidence(`当前 ${r.overdueTasks} 件逾期，最长逾期 ${oldest} 天；按「逾期优先 → 截止最近 → 优先级」这件排在最前。`)}｜下一步：今天用 ${slot} 分钟启动它，若确实做不完就用「调整截止日」明确改期。`, slot, 0.95);
  }
  if (r.soonList.length && !r.overdueList.length) {
    const next = r.soonList[0];
    add(next.id, '截止风险 · 临近准备', `提前为「${next.title}」准备资料与第一步`,
      `${evidence(`未来 2 天内有 ${r.soonTasks} 件即将截止，最近一件是「${next.title}」；当前连续打卡 ${r.streak} 天。`)}｜下一步：先花 ${slot} 分钟备齐资料并写出第一步，避免到期当天赶工。`, slot, 0.82);
  }
  // 维度三：任务拆解与第一步
  for (const t of r.openList.slice(0, 30)) {
    if (t.estimate_minutes > 60) {
      add(t.id, '拆解执行 · 缩小单块', `把「${t.title}」拆成 2 个 ${slot} 分钟以内的小步骤`,
        `${evidence(`单个任务预估 ${t.estimate_minutes} 分钟，超过单步偏好 ${slot} 分钟；历史实际 / 预估 ${r.overrunRatio} 倍。`)}｜下一步：先定第一个 ${slot} 分钟能交付的具体产出，再排第二块。`, slot, 0.88);
    }
    const hard = db.prepare("SELECT count(*) AS n FROM logs WHERE task_id = ? AND reason = '太难'").get(t.id).n;
    if (hard > 0) {
      add(t.id, '拆解执行 · 补齐第一步', `给「${t.title}」写一个不需要思考就能开始的第一步`,
        `${evidence(`这个任务被标记为「太难」${hard} 次；累计「太难」${r.reasons['太难'] || 0} 次，通常卡在启动而非能力。`)}｜下一步：把第一步写成具体动作（如「打开文件并写 3 行提纲」），限时 ${slot} 分钟。`, slot, 0.9);
    }
  }
  // 维度四：执行阻力与取舍
  const interrupt = r.reasons['被打断'] || 0, unimportant = r.reasons['不重要'] || 0;
  if (interrupt > 0 || r.pauseCount >= 3) {
    add(null, '执行阻力 · 固定专注时段', `为高优先级任务固定一段不被打断的 ${slot} 分钟`,
      `${evidence(`历史「被打断」${interrupt} 次，累计暂停 ${r.pauseCount} 次；近 14 天打卡 ${r.days14} 天。`)}｜下一步：每天固定同一时段，开始前把消息提醒静音，只做一件事。`, slot, 0.86);
  }
  if (r.delayCount >= 2) {
    add(null, '执行阻力 · 减量代替延期', `连续延期时先减量或拆小，而不是继续往后挪`,
      `${evidence(`累计延期 ${r.delayCount} 次，近 30 天实际用时约为预估的 ${r.overrunRatio} 倍。`)}｜下一步：把下一次执行缩到 ${slot} 分钟，只完成核心部分，剩下的另起一件。`, slot, 0.84);
  }
  if (unimportant > 0) {
    add(null, '取舍聚焦 · 及时放下', `被标记为「不重要」的事项直接作废或移出计划`,
      `${evidence(`历史「不重要」${unimportant} 次；当前未完成 ${r.openTasks} 件。`)}｜下一步：在任务列表里对确认不重要的条目点「作废」，把注意力还给真正要做的事。`, null, 0.8);
  }
  // 维度五：计划结构与数据完整性
  if (r.noDueTasks > 0) {
    add(null, '计划结构 · 补齐截止日', `给 ${r.noDueTasks} 件没有截止日的任务补上日期或移入预备池`,
      `${evidence(`当前有 ${r.noDueTasks} 件未完成任务没有截止日，无法进入「今天要处理」排序，也容易长期悬着。`)}｜下一步：确定要做就设截止日，暂时不做就转入预备池或作废。`, null, 0.8);
  }
  if (r.emptyPlans > 0) {
    add(null, '计划结构 · 清理空计划', `为 ${r.emptyPlans} 个没有任务的计划补任务或作废`,
      `${evidence(`当前有 ${r.emptyPlans} 个有效计划下没有任何未作废任务，会占用计划列表与完成率视野。`)}｜下一步：把相关任务归入该计划，或确认不需要后点「作废」。`, null, 0.78);
  }
  if (r.staleTasks > 0) {
    add(null, '计划结构 · 清理停滞任务', `对 ${r.staleTasks} 件超过 7 天未动的任务做一次「做 / 改期 / 放弃」`,
      `${evidence(`有 ${r.staleTasks} 件待办创建超过 7 天仍未开始，累计未完成 ${r.openTasks} 件。`)}｜下一步：按截止日排序逐条决定，别让旧任务一直占着心理负担。`, null, 0.83);
  }
  // 维度六：节奏保护与正向反馈
  if (r.streak >= 3) {
    add(null, '节奏保护 · 保持可持续量', `保持连续 ${r.streak} 天的节奏，今天不额外加码`,
      `${evidence(`当前连续打卡 ${r.streak} 天，近 14 天真实日均 ${r.avgDailyMin} 分钟；今天到期 / 逾期 ${r.todayLoad} 件。`)}｜下一步：按既定重点完成即可，留出余量比一次排满更能持续。`, slot, 0.8);
  } else if (r.avgDailyMin > 0 && r.avgDailyMin < 30) {
    add(null, '节奏保护 · 稳步加量', `以 ${slot} 分钟为起点，稳定 3 天后再考虑加一段`,
      `${evidence(`近 14 天真实日均 ${r.avgDailyMin} 分钟，低于一个完整专注段 ${slot} 分钟。`)}｜下一步：连续 3 天各完成 1 个 ${slot} 分钟时段，再决定是否加量。`, slot, 0.8);
  }
  return suggestionsFor(uid);
}
// ---------- v20 闭环目标计算层：全部为纯函数，只读数据、不写库、不互相调用渲染 ----------
// 日历日统一用 UTC 锚点做加减，避免夏令时与本地时区把「一天」算歪；显示口径恒为北京时间。
const DAY_MS = 86400000;
const dayMs = (d) => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`);
const dayAdd = (d, n) => new Date(dayMs(d) + n * DAY_MS).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((dayMs(a) - dayMs(b)) / DAY_MS);
const weekStartOf = (d) => { const w = new Date(dayMs(d)).getUTCDay(); return dayAdd(d, -((w + 6) % 7)); }; // 周一为一周起点
const dayOfIso = (iso) => {
  if (!iso) return null;
  const v = String(iso);
  // 无时区标记的 datetime-local（计划时间段）本身就是本地日历日，不能再加 8 小时跨日
  if (!/([Zz]|[+-]\d{2}:?\d{2})$/.test(v)) return v.slice(0, 10);
  return new Date(Date.parse(v) + 8 * 3600 * 1000).toISOString().slice(0, 10);
};

// 连续打卡：每周（周一起）自动允许 1 个休息日；本周第一次漏打卡不中断，第二次才断。
// 今天尚未打卡不计为漏（当天还没结束），从今天/昨天往前回退。
function streakWithRest(daySet, today) {
  let cursor = daySet.has(today) ? today : dayAdd(today, -1);
  let streak = 0;
  const restUsed = new Map();
  for (let guard = 0; guard < 400; guard++) {
    if (daySet.has(cursor)) { streak++; cursor = dayAdd(cursor, -1); continue; }
    const wk = weekStartOf(cursor);
    if (!restUsed.get(wk)) { restUsed.set(wk, true); cursor = dayAdd(cursor, -1); continue; }
    break;
  }
  return streak;
}
// 本周（周一到昨天）漏打卡的日期，用于判断休息日是否已用与红卡解释。
function missedDaysThisWeek(daySet, today) {
  const ws = weekStartOf(today);
  const out = [];
  for (let d = ws, n = 0; n < 7 && dayDiff(d, today) < 0; d = dayAdd(d, 1), n++) {
    if (!daySet.has(d)) out.push(d);
  }
  return out;
}
function checkinRows(uid, fromDay) {
  return db.prepare('SELECT * FROM task_checkins WHERE user_id = ? AND day >= ? ORDER BY day, created_at').all(uid, fromDay || '0000-01-01');
}
function daySetOf(rows) { return new Set(rows.map((r) => r.day)); }
// 计划完成率 / 预计完成日 / 提前或拖后：以打卡流水与任务完成时间为依据，不依赖运行时推断。
function planGoalStats(plan, tasks, rows, today) {
  const taskIds = new Set(tasks.map((t) => t.id));
  const mine = rows.filter((r) => taskIds.has(r.task_id));
  const days = daySetOf(mine);
  const done = tasks.filter((t) => t.status === 'done').length;
  const total = Number(plan.goal_total) > 0 ? Number(plan.goal_total) : tasks.length;
  const rate = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
  const streak = streakWithRest(days, today);
  // 预计完成日：按最近 14 天平均完成速率推算剩余量；速率为 0 时不给虚假预测。
  const recentFrom = dayAdd(today, -13);
  const recentDone = tasks.filter((t) => t.status === 'done' && dayOfIso(t.completed_at) >= recentFrom).length;
  const perDay = recentDone / 14;
  const remaining = Math.max(0, total - done);
  const eta = perDay > 0 && remaining > 0 ? dayAdd(today, Math.ceil(remaining / perDay)) : (remaining === 0 ? dayOfIso(plan.completed_at) || today : null);
  // 已完成计划：实际完成日与截止日比较，正数提前、负数拖后
  let finishDelta = null;
  const actual = plan.completed_at ? dayOfIso(plan.completed_at) : (tasks.length && tasks.every((t) => t.status === 'done')
    ? tasks.map((t) => dayOfIso(t.completed_at)).filter(Boolean).sort().pop() : null);
  const deadline = String(plan.target_date || '').slice(0, 10);
  if (actual && deadline && dayMs(deadline) > 0) finishDelta = dayDiff(deadline, actual);
  return {
    planId: plan.id, title: plan.title, priority: plan.priority, color: plan.color || 'teal',
    startDate: String(plan.start_at || '').slice(0, 10), dueDate: deadline,
    goalTotal: Number(plan.goal_total) || 0, goalUnit: plan.goal_unit || '',
    status: plan.status, done, total, rate, streak, eta, finishDelta,
    actualDate: actual || null, checkinCount: mine.length, minutes: mine.reduce((s, r) => s + (Number(r.minutes) || 0), 0),
    sortOrder: Number(plan.sort_order) || 0
  };
}
// 今日清单卡片：按「逾期优先 → 截止日最近 → 优先级高到低」排序；昨日漏打卡以黄卡解释休息日、红卡解释滚入今日，逾期显示天数与两个出口。
function todayCardsFor(uid, plans, tasks, rows, today) {
  const daySet = daySetOf(rows);
  const missed = missedDaysThisWeek(daySet, today);
  const yesterday = dayAdd(today, -1);
  const restAvailable = missed.length <= 1; // 本周第一次漏打卡用休息日，第二次才断
  const yesterdayMissed = missed.includes(yesterday);
  const cards = [], soon = [];
  for (const t of tasks) {
    if (t.status === 'done' || t.status === 'voided' || t.status === 'skipped') continue;
    const due = dayOfIso(t.due_at || t.adjusted_due_at);
    if (!due) continue;
    const gap = dayDiff(due, today);
    // 今天要处理只放逾期与今天截止的任务；未来 1~2 天归入「临近」隐藏菜单
    if (gap > 2) continue;
    const overdue = Math.max(0, -gap);
    const plan = plans.find((p) => p.id === t.plan_id);
    const card = {
      taskId: t.id, title: t.title, due, overdue, priority: t.priority, color: t.color || '',
      planId: t.plan_id || '', planTitle: plan ? plan.title : '独立任务',
      pinned: yesterdayMissed,
      tone: yesterdayMissed ? (restAvailable ? 'rest' : 'roll') : (overdue > 0 ? 'overdue' : 'normal'),
      restUsed: yesterdayMissed && restAvailable,
      streak: streakWithRest(daySet, today),
      goalUnit: plan && plan.goal_unit ? plan.goal_unit : '',
      estimateMinutes: Number(t.estimate_minutes) || 25
    };
    if (gap > 0) { card.dday = gap; soon.push(card); } else cards.push(card);
  }
  // 今日待办排序：逾期任务优先 → 截止日由近到远 → 优先级高到低（高 / 普通 / 低）
  const priorityRank = { high: 0, normal: 1, low: 2 };
  const byTodayOrder = (a, b) =>
    ((b.overdue > 0 ? 1 : 0) - (a.overdue > 0 ? 1 : 0)) ||
    String(a.due).localeCompare(String(b.due)) ||
    (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1) ||
    String(a.taskId).localeCompare(String(b.taskId));
  cards.sort(byTodayOrder);
  soon.sort(byTodayOrder);
  return { cards, soon, yesterdayMissed, restAvailable, missedThisWeek: missed.length, streak: streakWithRest(daySet, today) };
}
// 用户真实执行情况画像：预备池分析与规划建议共用同一口径，所有结论必须引用这里的实际数字。
function userReality(uid) {
  const today = cnDay();
  const from14 = dayAdd(today, -13);
  const rows = checkinRows(uid, from14);
  const minutes14 = rows.reduce((s, r) => s + (Number(r.minutes) || 0), 0);
  const days14 = new Set(rows.map((r) => r.day)).size;
  const avgDailyMin = Math.round(minutes14 / 14);
  const prof = profileOf(uid);
  const defaultEstimate = Number(prof.default_estimate) || 25;
  const maxDailyFocus = Number(prof.max_daily_focus) || 3;
  const tasks = db.prepare('SELECT * FROM tasks WHERE user_id = ? OR plan_id IN (SELECT id FROM plans WHERE user_id = ?)').all(uid, uid).map((r) => decRow('tasks', r));
  const open = tasks.filter((t) => t.status === 'todo' || t.status === 'doing');
  const dueOf = (t) => dayOfIso(t.due_at || t.adjusted_due_at);
  const gapOf = (t) => { const d = dueOf(t); return d ? dayDiff(d, today) : null; };
  const overdue = open.filter((t) => { const g = gapOf(t); return g !== null && g < 0; });
  const soon = open.filter((t) => { const g = gapOf(t); return g !== null && g >= 0 && g <= 2; });
  const noDue = open.filter((t) => gapOf(t) === null).length;
  const stale = open.filter((t) => t.created_at && dayDiff(dayOfIso(t.created_at) || today, today) <= -7).length;
  const done30 = tasks.filter((t) => t.status === 'done' && t.completed_at && dayDiff(dayOfIso(t.completed_at), today) >= -29);
  const measured = done30.filter((t) => t.estimate_minutes > 0 && t.actual_focus_sec > 0);
  const overrunRatio = measured.length
    ? Math.round(measured.reduce((s, t) => s + (t.actual_focus_sec / 60) / t.estimate_minutes, 0) / measured.length * 100) / 100 : 1;
  const logRows = db.prepare(`SELECT l.reason FROM logs l JOIN tasks t ON t.id = l.task_id
    WHERE COALESCE(NULLIF(t.user_id,''), (SELECT p.user_id FROM plans p WHERE p.id = t.plan_id)) = ?`).all(uid);
  const reasons = {};
  for (const l of logRows) if (l.reason) reasons[l.reason] = (reasons[l.reason] || 0) + 1;
  const plans = db.prepare("SELECT id FROM plans WHERE user_id = ? AND status = 'active'").all(uid);
  const emptyPlans = plans.filter((p) => !tasks.some((t) => t.plan_id === p.id && t.status !== 'voided')).length;
  return {
    today, avgDailyMin, minutes14, days14, defaultEstimate, maxDailyFocus,
    todayLoad: open.filter((t) => { const g = gapOf(t); return g !== null && g <= 0; }).length,
    openTasks: open.length, overdueTasks: overdue.length, soonTasks: soon.length,
    noDueTasks: noDue, staleTasks: stale, done30: done30.length,
    overrunRatio, reasons, pauseCount: tasks.reduce((s, t) => s + (Number(t.pause_count) || 0), 0),
    delayCount: tasks.reduce((s, t) => s + (Number(t.delay_count) || 0), 0),
    emptyPlans, streak: streakWithRest(new Set(rows.map((r) => r.day)), today),
    overdueList: overdue, soonList: soon, openList: open, doneList: done30
  };
}
// 周报汇总：周一到周日的投入量、打卡天数、分钟数 + 上周同口径环比
function weekAgg(rows, weekStart) {
  const end = dayAdd(weekStart, 6);
  const inRange = rows.filter((r) => r.day >= weekStart && r.day <= end);
  return {
    entries: inRange.length,
    days: new Set(inRange.map((r) => r.day)).size,
    minutes: inRange.reduce((s, r) => s + (Number(r.minutes) || 0), 0)
  };
}
const pct = (cur, prev) => prev > 0 ? Math.round((cur - prev) / prev * 100) : (cur > 0 ? 100 : 0);
function weeklyData(uid, weekInput, rows) {
  const weekStart = weekStartOf(weekInput && /^\d{4}-\d{2}-\d{2}$/.test(weekInput) ? weekInput : cnDay());
  const weekEnd = dayAdd(weekStart, 6);
  const all = rows || checkinRows(uid, dayAdd(weekStart, -14));
  const current = weekAgg(all, weekStart);
  const previous = weekAgg(all, dayAdd(weekStart, -7));
  const delta = { entries: pct(current.entries, previous.entries), days: pct(current.days, previous.days), minutes: pct(current.minutes, previous.minutes) };
  const saved = db.prepare('SELECT * FROM weekly_reports WHERE user_id = ? AND week_start = ?').get(uid, weekStart) || {};
  const cols = { keep: saved.keep_text || '', problem: saved.problem_text || '', try: saved.try_text || '', next: saved.next_text || '' };
  const history = db.prepare('SELECT week_start FROM weekly_reports WHERE user_id = ? ORDER BY week_start DESC LIMIT 24').all(uid).map((r) => r.week_start);
  const sign = (v) => v > 0 ? `+${v}%` : `${v}%`;
  const text = [
    `【明序 · 周报】${weekStart} ~ ${weekEnd}`,
    `投入量 ${current.entries} 次（环比 ${sign(delta.entries)}），打卡 ${current.days} 天（环比 ${sign(delta.days)}），专注 ${current.minutes} 分钟（环比 ${sign(delta.minutes)}）。`,
    `上周同口径：投入 ${previous.entries} 次 / ${previous.days} 天 / ${previous.minutes} 分钟。`,
    `保持：${cols.keep || '（未填写）'}`,
    `问题：${cols.problem || '（未填写）'}`,
    `尝试：${cols.try || '（未填写）'}`,
    `下周预案：${cols.next || '（未填写）'}`
  ].join('\n');
  return { weekStart, weekEnd, current, previous, delta, columns: cols, text, history };
}

function bootstrap(uid) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  const allPlanRows = db.prepare('SELECT * FROM plans WHERE user_id = ? ORDER BY sort_order, created_at DESC').all(uid);
  const plans = allPlanRows.filter((r) => !String(r.id).startsWith('inbox-'));
  const withTasks = plans.map((raw) => {
    const p = decRow('plans', raw);
    return {
      ...p,
      tasks: db.prepare('SELECT * FROM tasks WHERE plan_id = ? ORDER BY sort_order, created_at').all(p.id).map((t) => decRow('tasks', t))
    };
  });
  const standaloneTasks = db.prepare("SELECT * FROM tasks WHERE user_id = ? AND (plan_id IS NULL OR plan_id = '' OR plan_id LIKE 'inbox-%') ORDER BY sort_order, created_at")
    .all(uid).map((t) => decRow('tasks', t));
  const uname = usernameOf(uid);
  const prof = profileOf(uid);
  // v20 闭环：打卡流水、目标看板、今日清单、周报，统一在 bootstrap 一次算好，前端只做渲染。
  const today = cnDay();
  const rows = checkinRows(uid, dayAdd(today, -400));
  const allTasks = [...withTasks.flatMap((p) => p.tasks || []), ...standaloneTasks];
  // 执行台已执行任务自动生成汇总描述（不依赖前端内存缓存，刷新或换设备都能看到）
  for (const t of allTasks) if (t.status === 'done') t.summary = gentleSummary(t);
  const goals = withTasks.map((p) => planGoalStats(p, p.tasks || [], rows, today));
  const todayCards = todayCardsFor(uid, withTasks, allTasks, rows, today);
  return {
    user, plans: withTasks, standaloneTasks,
    goals, todayCards, soonCards: todayCards.soon || [], checkins: rows.filter((r) => r.day >= dayAdd(today, -60)),
    weekly: weeklyData(uid, today, rows), today,
    suggestions: suggestionsFor(uid), backlog: listBacklog(uid),
    account: {
      username: uname, nickname: prof.nickname || uname,
      role: isAdmin(uid) ? 'admin' : 'user', isAdmin: isAdmin(uid), isSuper: isSuper(uid),
      lastLoginAt: prof.last_login_at || null
    }
  };
}
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  if (Buffer.isBuffer(body)) return res.end(body);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function readBody(req) {
  const raw = req._text || '';
  if (raw.length > MAX_BODY_BYTES) throw new Error('OVERSIZE_BODY');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
const KEEP_BACKUPS = 10;
const BACKUP_RE = /^plan-\d{8}-\d{6}(?:-\d+)?\.db$/;
let dirty = false;
// 云端版备份：快照存 DO 内 snapshots 表，按账号隔离；内容用主密钥整体加密。
function snapshotTables(uid) {
  const tables = {};
  for (const t of DATA_TABLES) tables[t] = db.prepare(EXPORT_SCOPES[t]).all(uid);
  return tables;
}
function runBackup(uid) {
  let name = `plan-${stamp()}.db`;
  let seq = 1;
  while (db.prepare('SELECT 1 FROM snapshots WHERE name = ?').get(name)) name = `plan-${stamp()}-${seq++}.db`;
  const payload = vault.enc(JSON.stringify(snapshotTables(uid)));
  db.prepare('INSERT INTO snapshots (name, user_id, created_at, payload) VALUES (?, ?, ?, ?)').run(name, uid, nowISO(), payload);
  const all = db.prepare('SELECT name FROM snapshots WHERE user_id = ? ORDER BY created_at, name').all(uid);
  while (all.length > KEEP_BACKUPS) {
    const old = all.shift();
    db.prepare('DELETE FROM snapshots WHERE name = ?').run(old.name);
  }
  dirty = false;
  return name;
}
function listBackups(uid) {
  return db.prepare('SELECT name, created_at, payload FROM snapshots WHERE user_id = ? ORDER BY created_at DESC, name DESC').all(uid)
    .map((r) => ({ name: r.name, size: String(r.payload || '').length, createdAt: r.created_at }));
}
// v25 每周自动备份：由 Worker cron（北京时间每周日 23:00）直接调用 DO 方法触发，
// 全量快照写入 R2 对象存储 zzy 的 weekly/ 前缀，只保留最新 10 次；本地 snapshots 仍按账号保留 10 份。
async function weeklyBackup() {
  await ensureD1();
  const users = db.prepare('SELECT id, username FROM users').all();
  const all = {};
  for (const u of users) {
    try { runBackup(u.id); } catch (e) { console.error('[周备份本地快照失败]', String(e)); }
    try { all[String(u.username || u.id)] = snapshotTables(u.id); } catch (e) { console.error('[周备份取数失败]', String(e)); }
  }
  let r2Ok = false, kept = 0, removed = 0;
  try {
    const r2 = env.BACKUP_R2 || null;
    if (r2) {
      await r2.put(`weekly/weekly-${stamp()}.db`, vault.enc(JSON.stringify(all)),
        { customMetadata: { createdAt: nowISO(), kind: 'weekly' } });
      const list = await r2.list({ prefix: 'weekly/' });
      const objs = (list.objects || []).slice().sort((a, b) => String(b.key).localeCompare(String(a.key)));
      for (const o of objs.slice(KEEP_BACKUPS)) { await r2.delete(o.key); removed++; }
      kept = Math.min(objs.length, KEEP_BACKUPS);
      r2Ok = true;
    }
  } catch (e) { console.error('[R2 周备份失败]', String(e)); }
  db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('last_weekly_backup', ?)").run(nowISO());
  db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_r2', ?)").run(r2Ok ? '1' : '0');
  db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_r2_kept', ?)").run(String(kept));
  db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_r2_removed', ?)").run(String(removed));
  if (d1()) await flushD1(db.takeWrites()); else db.clearWrites();
  return { ok: true, users: users.length, r2: r2Ok, kept, removed };
}
function backupConfig() {
  const kvget = (k) => db.prepare('SELECT v FROM kv WHERE k = ?').get(k)?.v || '';
  return {
    schedule: '每周日 23:00（北京时间）', bucket: 'zzy', keep: KEEP_BACKUPS,
    r2: !!env.BACKUP_R2, lastWeeklyBackup: kvget('last_weekly_backup') || null,
    weeklyR2: kvget('weekly_r2') === '1', kept: Number(kvget('weekly_r2_kept')) || 0
  };
}
function scheduleBackup() { dirty = true; }
// 写操作后自动快照：距上次快照满 60 秒才真正落一份，避免每次写都全量序列化。
function maybeAutoBackup(uid) {
  if (!dirty || !uid) return;
  const last = db.prepare('SELECT created_at FROM snapshots WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(uid);
  if (last && Date.now() - Date.parse(last.created_at) < 60000) return;
  try { runBackup(uid); } catch (err) { console.error('自动快照失败：', err.message); }
}

// 导出/导入只覆盖当前账号的数据空间，绝不携带账号凭证，避免跨账号泄露
const DATA_TABLES = ['backlog_items', 'plans', 'ai_analyses', 'tasks', 'task_steps', 'reminders', 'logs', 'suggestions', 'task_checkins', 'weekly_reports'];
// 任务归属：优先 tasks.user_id，兼容旧数据从关联计划推断；无计划任务也归当前账号。
const TASK_OWNER_SQL = "COALESCE(NULLIF(user_id,''), (SELECT p.user_id FROM plans p WHERE p.id = tasks.plan_id)) = ?";
const TASK_IDS_SQL = `SELECT id FROM tasks WHERE ${TASK_OWNER_SQL}`;
// 每张表的「属于某个账号」的查询，导出与按账号恢复共用，确保永不跨账号取数
const EXPORT_SCOPES = {
  plans: 'SELECT * FROM plans WHERE user_id = ?',
  backlog_items: 'SELECT * FROM backlog_items WHERE user_id = ?',
  suggestions: 'SELECT * FROM suggestions WHERE user_id = ?',
  ai_analyses: 'SELECT a.* FROM ai_analyses a JOIN backlog_items b ON b.id = a.backlog_id WHERE b.user_id = ?',
  tasks: `SELECT * FROM tasks WHERE ${TASK_OWNER_SQL}`,
  task_steps: `SELECT * FROM task_steps WHERE task_id IN (${TASK_IDS_SQL})`,
  reminders: `SELECT * FROM reminders WHERE task_id IN (${TASK_IDS_SQL})`,
  logs: `SELECT * FROM logs WHERE task_id IN (${TASK_IDS_SQL})`,
  task_checkins: 'SELECT * FROM task_checkins WHERE user_id = ?',
  weekly_reports: 'SELECT * FROM weekly_reports WHERE user_id = ?'
};
function exportBundle(password, uid) {
  const payload = { app: 'plan-timer', version: 2, exportedAt: nowISO(), tables: {} };
  for (const t of DATA_TABLES) payload.tables[t] = db.prepare(EXPORT_SCOPES[t]).all(uid).map((row) => decRow(t, row));
  return { blob: vault.encryptBlob(JSON.stringify(payload), password), exportedAt: payload.exportedAt };
}
// 只写入当前账号的数据空间：顶层表强制绑定 uid，关联表靠外键 ID 归属
function applyTables(tables, uid, mode) {
  const replace = mode === 'replace';
  const counts = {};
  db.exec('BEGIN');
  try {
    if (replace) {
      db.prepare('DELETE FROM suggestions WHERE user_id = ?').run(uid);
      db.prepare(`DELETE FROM task_steps WHERE task_id IN (${TASK_IDS_SQL})`).run(uid);
      db.prepare(`DELETE FROM logs WHERE task_id IN (${TASK_IDS_SQL})`).run(uid);
      db.prepare(`DELETE FROM reminders WHERE task_id IN (${TASK_IDS_SQL})`).run(uid);
      db.prepare(`DELETE FROM tasks WHERE ${TASK_OWNER_SQL}`).run(uid);
      db.prepare('DELETE FROM ai_analyses WHERE backlog_id IN (SELECT id FROM backlog_items WHERE user_id=?)').run(uid);
      db.prepare('DELETE FROM plans WHERE user_id = ?').run(uid);
      db.prepare('DELETE FROM backlog_items WHERE user_id = ?').run(uid);
      db.prepare('DELETE FROM task_checkins WHERE user_id = ?').run(uid);
      db.prepare('DELETE FROM weekly_reports WHERE user_id = ?').run(uid);
    }
    for (const t of DATA_TABLES) {
      const rows = Array.isArray(tables?.[t]) ? tables[t] : [];
      counts[t] = rows.length;
      if (!rows.length) continue;
      const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      const use = cols.filter((c) => rows.some((r) => Object.prototype.hasOwnProperty.call(r, c)));
      const forceUser = cols.includes('user_id');
      const useWithUser = forceUser && !use.includes('user_id') ? [...use, 'user_id'] : use;
      if (!useWithUser.length) continue;
      const stmt = db.prepare(`INSERT ${replace ? '' : 'OR REPLACE '}INTO ${t} (${useWithUser.join(',')}) VALUES (${useWithUser.map(() => '?').join(',')})`);
      for (const row of rows) {
        const safe = encRow(t, row);
        stmt.run(...useWithUser.map((c) => (c === 'user_id' ? uid : (safe[c] ?? null))));
      }
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return counts;
}
function importBundle(blob, password, mode, uid) {
  if (!blob || typeof blob !== 'object') throw new Error('备份内容不是本应用的数据');
  const data = JSON.parse(vault.decryptBlob(blob, password));
  if (data.app !== 'plan-timer' || !data.tables) throw new Error('备份内容不是本应用的数据');
  const counts = applyTables(data.tables, uid, mode);
  scheduleBackup('import');
  return counts;
}
// 恢复只作用于当前账号：从该账号自己的快照取数据再替换，绝不触碰其他账号。
function restoreBackupFile(name, uid) {
  if (!BACKUP_RE.test(String(name || ''))) throw new Error('备份文件名不合法');
  const snap = db.prepare('SELECT payload FROM snapshots WHERE name = ? AND user_id = ?').get(name, uid);
  if (!snap) throw new Error('该备份不存在');
  const tables = JSON.parse(vault.dec(snap.payload));
  runBackup(uid); // 恢复前先留一份当前状态
  applyTables(tables, uid, 'replace');
  return { ok: true, restored: name, scope: 'current-account' };
}

// 运维清理接口由部署密钥强鉴权，不依赖登录会话（避免为清理测试数据反而创建测试账号）。
const PUBLIC_API = new Set(['/api/auth/state', '/api/captcha', '/api/auth/register', '/api/auth/login', '/api/auth/reset-request', '/api/admin/cleanup-test-accounts']);
const SECURITY_API = /^\/api\/(?:status|backups|backup(?:\/weekly)?|backup-config|restore|export|import|access(?:\/|$)|d1\/status)/;

async function handle(req, res) {
  const ip = normalizeIp(req.socket?.remoteAddress);
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { return send(res, 400, { error: '请求无效' }); }
  const p = url.pathname;
  const method = req.method;
  applySecurityHeaders(res, p.startsWith('/api/'));
  setAuditContext(null);

  // 1) 主机头白名单：阻断 DNS rebinding / 任意 Host 探测
  if (!hostGate.hostOk(req.headers.host)) {
    audit('BAD_HOST', ip, `host=${String(req.headers.host || '').slice(0, 80)}`);
    return send(res, 403, { error: '不允许的访问地址' });
  }
  // 1.5) IP 访问权限：黑名单硬拒绝；严格模式下非白名单 IP 硬拒绝；
  //      正常模式下白名单仅作为「可信网络」，非白名单 IP 由登录环节的设备信任层把关。
  const access = ipAccessDecision(ip);
  if (!access.ok) {
    audit('IP_BLOCKED', ip, `reason=${access.reason}`);
    // 回传请求方自己的 IP，便于联系管理员时直接提供、也便于运维核对边缘网络出口
    return send(res, 403, { error: access.reason === 'blacklist' ? '当前 IP 已被列入黑名单，禁止访问' : '严格模式已开启，当前 IP 不在白名单内，请联系管理员', ip: normalizeIp(ip), reason: access.reason });
  }
  // 2) 同源校验：配合 SameSite=Strict 阻断 CSRF
  if (method !== 'GET' && method !== 'HEAD' && !hostGate.originOk(req.headers.origin, req.headers.host)) {
    audit('BAD_ORIGIN', ip);
    return send(res, 403, { error: '跨站请求被拒绝' });
  }
  // 3) 全局限流兜底
  const g = limiters.global.check(ip);
  if (!g.ok) {
    audit('RATE_LIMIT', ip, 'global');
    return send(res, 429, { error: '请求过于频繁，请稍后再试', retryAfter: g.retryAfter });
  }

  // 公开接口
  if (method === 'GET' && p === '/api/auth/state') return send(res, 200, authState(req));
  // D1 启用状态（只读、不含业务数据）：未绑定时自动回落 DO SQLite。
  if (method === 'GET' && p === '/api/d1/status') {
    return send(res, 200, { enabled: !!d1(), database: 'zzy',
      note: d1() ? '数据持久化在 D1 数据库 zzy' : '未绑定 D1，当前使用 Durable Object SQLite' });
  }
  if (method === 'GET' && p === '/api/captcha') {
    const c = limiters.captcha.check(ip);
    if (!c.ok) { audit('RATE_LIMIT', ip, 'captcha'); return send(res, 429, { error: '验证码获取太频繁，请稍后再试' }); }
    return send(res, 200, newCaptcha());
  }
  if (method === 'GET' && p === '/api/ai/status') {
    const cfg = aiConfig();
    return send(res, 200, {
      enabled: cfg.enabled, provider: cfg.enabled ? 'openai' : 'local',
      model: cfg.enabled ? cfg.model : null, configuredBy: cfg.source,
      notice: cfg.enabled
        ? '已启用大模型分析：点击「分析建议」时，该预备计划的标题与备注会发送给你配置的模型服务。'
        : '当前为本地规则分析，你的内容不会发送到任何外部服务。'
    });
  }

  if (method === 'POST' && p === '/api/auth/register') {
    const r = limiters.register.check(ip);
    if (!r.ok) { audit('RATE_LIMIT', ip, 'register'); return send(res, 429, { error: '注册太频繁，请稍后再试' }); }
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const nickname = String(b.nickname || '').trim() || username;
    const password = String(b.password || '');
    // 兼容未带确认密码的旧客户端；前端注册页始终会传这两个字段。
    const confirm = b.confirmPassword ? String(b.confirmPassword) : password;
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{2,40}$/.test(username)) {
      return send(res, 400, { error: '账号需为 2–40 位中文、字母、数字或下划线' });
    }
    if (nickname.length < 1 || nickname.length > 24 || /[<>"'&\r\n]/.test(nickname)) {
      return send(res, 400, { error: '昵称需为 1–24 个字符，且不能包含特殊符号' });
    }
    if (password.length < 8 || password.length > 128 || /\s/.test(password)) return send(res, 400, { error: '密码需为 8–128 位且不含空格' });
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return send(res, 400, { error: '密码需同时包含字母和数字' });
    if (password !== confirm) return send(res, 400, { error: '两次输入的密码不一致' });
    if (!useCaptcha(b.captchaId, b.captchaText)) return send(res, 400, { error: '验证码不正确或已过期' });
    if (accountByUsername(username)) return send(res, 409, { error: '这个账号名已被使用，请换一个或直接登录' });
    // v24：陌生网络 + 陌生设备注册新账号需管理员一次性设备授权码
    const regGate = deviceGate(null, req, ip, access, b);
    if (!regGate) {
      audit('DEVICE_BLOCKED', ip, `register=${username}`);
      return send(res, 403, { error: '当前网络不在可信列表，注册新账号需填写管理员提供的一次性设备授权码', ip: normalizeIp(ip), needDeviceCode: true });
    }
    // 每个账号创建独立的数据空间（user），彼此隔离
    const userId = randomUUID();
    db.prepare('INSERT INTO users (id, username, name) VALUES (?, ?, ?)').run(userId, username, nickname);
    db.prepare('INSERT INTO accounts (id, username, password_hash, user_id) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), username, hashPassword(password), userId);
    ensureProfile(userId, username);
    db.prepare('UPDATE user_profiles SET nickname = ?, last_login_at = ? WHERE user_id = ?').run(nickname, nowISO(), userId);
    const token = createSession(userId);
    setCookie(res, token);
    trustDevice(userId, res, req, ip, b.deviceLabel);
    setAuditContext({ userId, username });
    audit('REGISTER', ip, `user=${username} gate=${regGate}`);
    scheduleBackup('register');
    return send(res, 200, { ok: true, username, nickname, userId });
  }

  if (method === 'POST' && p === '/api/auth/login') {
    const l = limiters.login.check(ip);
    if (!l.ok) { audit('RATE_LIMIT', ip, 'login'); return send(res, 429, { error: '尝试次数过多，请稍后再试' }); }
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    setAuditContext({ userId: null, username });
    const failKey = `u:${username.toLowerCase()}`;
    if (loginLocked(failKey)) {
      audit('LOCKED', ip, `user=${username}`);
      return send(res, 429, { error: '尝试次数过多，账号已临时锁定，请 15 分钟后再试' });
    }
    if (!useCaptcha(b.captchaId, b.captchaText)) return send(res, 400, { error: '验证码不正确或已过期' });
    const acc = accountByUsername(username);
    const pwd = String(b.password || '');
    // 统一文案 + 一致的校验路径，避免通过响应差异枚举账号名；超长输入直接拒绝，防止 scrypt 被用作 CPU 耗尽攻击
    const ok = pwd.length <= 128 && acc?.password_hash && verifyPassword(pwd, acc.password_hash);
    if (!ok) {
      const n = noteLoginFail(failKey);
      audit('LOGIN_FAIL', ip, `user=${username} count=${n}`);
      return send(res, 401, { error: '账号或密码不正确' });
    }
    clearLoginFail(failKey);
    // v24：可信网络 / 已信任设备 / 一次性授权码三者满足其一即可登录并信任当前设备
    const gate = deviceGate(acc.user_id, req, ip, access, b);
    if (!gate) {
      audit('DEVICE_BLOCKED', ip, `user=${username} reason=untrusted-device`);
      return send(res, 403, { error: '当前网络不在可信列表，且此设备尚未授权。请让管理员在「数据安全 → 访问权限」生成一次性设备授权码后重试。', ip: normalizeIp(ip), needDeviceCode: true });
    }
    const token = createSession(acc.user_id);
    touchLogin(acc.user_id);
    setCookie(res, token);
    trustDevice(acc.user_id, res, req, ip, b.deviceLabel);
    setAuditContext({ userId: acc.user_id, username: acc.username });
    audit('LOGIN_OK', ip, `user=${username} gate=${gate}`);
    return send(res, 200, { ok: true, username: acc.username, trusted: true });
  }

  // ---------- 忘记密码：推送重置请求给管理员（未登录可用） ----------
  // 账号不存在时返回同样的成功文案，避免借此枚举账号；同账号已有待处理请求时只更新时间，不刷屏。
  if (method === 'POST' && p === '/api/auth/reset-request') {
    const r = limiters.resetReq.check(ip);
    if (!r.ok) { audit('RATE_LIMIT', ip, 'reset-request'); return send(res, 429, { error: '提交太频繁，请稍后再试' }); }
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    setAuditContext({ userId: null, username });
    if (!useCaptcha(b.captchaId, b.captchaText)) return send(res, 400, { error: '验证码不正确或已过期' });
    const acc = accountByUsername(username);
    if (acc) {
      const pending = db.prepare("SELECT id FROM password_reset_requests WHERE user_id = ? AND status = 'pending'").get(acc.user_id);
      if (pending) db.prepare("UPDATE password_reset_requests SET created_at = datetime('now') WHERE id = ?").run(pending.id);
      else db.prepare('INSERT INTO password_reset_requests (id, user_id, username, status) VALUES (?, ?, ?, ?)')
        .run(randomUUID(), acc.user_id, acc.username, 'pending');
      setAuditContext({ userId: acc.user_id, username: acc.username });
      audit('RESET_REQUEST', ip, `user=${acc.username}`);
    }
    return send(res, 200, { ok: true, message: '重置密码请求已推送给管理员，请等待管理员处理。' });
  }

  // 以下接口需要登录
  const session = sessionFromReq(req);
  // 会话解析成功后立刻补齐审计上下文，保证所有写操作（含账号设置）归属到真实用户。
  if (session) setAuditContext({ userId: session.userId, username: usernameOf(session.userId) });
  if (p.startsWith('/api/') && !PUBLIC_API.has(p)) {
    if (!session) return send(res, 401, { error: '请先登录', needLogin: true });
  }
  // v25 数据安全：整个模块（含访问权限、备份、导出导入、R2 周备份）仅超级账号可查看/编辑，
  // 管理员与普通账号一律 403，避免只靠前端隐藏被接口绕过。
  if (p.startsWith('/api/') && SECURITY_API.test(p) && !isSuper(session?.userId)) {
    return send(res, 403, { error: '只有超级账号可以使用数据安全功能' });
  }

  if (method === 'POST' && p === '/api/auth/logout') {
    if (session) db.prepare('DELETE FROM sessions WHERE token = ?').run(session.token);
    if (session) setAuditContext({ userId: session.userId, username: usernameOf(session.userId) });
    audit('LOGOUT', ip, session ? `user=${usernameOf(session.userId)}` : '');
    clearCookie(res);
    return send(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/account') {
    const uname = usernameOf(session.userId);
    const prof = profileOf(session.userId);
    return send(res, 200, {
      username: uname, nickname: prof.nickname || uname,
      role: isAdmin(session.userId) ? 'admin' : 'user',
      isAdmin: isAdmin(session.userId), isSuper: isSuper(session.userId),
      lastLoginAt: prof.last_login_at || null, hasPassword: true
    });
  }
  if (method === 'POST' && p === '/api/account/nickname') {
    const b = await readBody(req);
    const nickname = String(b.nickname || '').trim();
    if (nickname.length < 1 || nickname.length > 24 || /[<>"'&\r\n]/.test(nickname)) {
      return send(res, 400, { error: '昵称需为 1–24 个字符，且不能包含特殊符号' });
    }
    ensureProfile(session.userId, usernameOf(session.userId));
    db.prepare('UPDATE user_profiles SET nickname = ? WHERE user_id = ?').run(nickname, session.userId);
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(nickname, session.userId);
    scheduleBackup('nickname');
    return send(res, 200, { ok: true, nickname });
  }
  if (method === 'POST' && p === '/api/account/password') {
    const b = await readBody(req);
    const acc = db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(session.userId);
    if (!acc) return send(res, 400, { error: '账号不存在' });
    const oldPwd = String(b.oldPassword || '');
    const newPwd = String(b.newPassword || '');
    const confirm = b.confirmPassword ? String(b.confirmPassword) : newPwd;
    if (newPwd.length < 8 || newPwd.length > 128 || /\s/.test(newPwd)) return send(res, 400, { error: '新密码需为 8–128 位且不含空格' });
    if (!/[A-Za-z]/.test(newPwd) || !/[0-9]/.test(newPwd)) return send(res, 400, { error: '新密码需同时包含字母和数字' });
    if (newPwd !== confirm) return send(res, 400, { error: '两次输入的密码不一致' });
    if (!useCaptcha(b.captchaId, b.captchaText)) return send(res, 400, { error: '验证码不正确或已过期' });
    // 传了当前密码就一并校验（兼容旧客户端）；新修改密码页凭会话 + 验证码即可
    if (oldPwd && (oldPwd.length > 128 || !verifyPassword(oldPwd, acc.password_hash))) return send(res, 400, { error: '当前密码不正确' });
    db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(hashPassword(newPwd), acc.id);
    // 改密后让该账号的其他设备会话全部失效，只保留当前这一台
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(session.userId, session.token);
    clearLoginFail(`u:${String(acc.username).toLowerCase()}`);
    audit('PASSWORD_CHANGE', ip, `user=${acc.username}`);
    scheduleBackup('password');
    return send(res, 200, { ok: true });
  }

  // 需要登录的接口已在上方拦截；此处 session 必然存在，用可选链兜底防止异常请求导致进程崩溃
  const uid = session?.userId || null;
  lastUid = uid;
  setAuditContext(uid ? { userId: uid, username: usernameOf(uid) } : null);
  // 云端快照按账号隔离，不再区分本机/局域网
  const HEAVY_API = new Set(['/api/backup', '/api/restore', '/api/export', '/api/import', '/api/suggestions/refresh']);
  if (HEAVY_API.has(p)) {
    const h = limiters.heavy.check(ip);
    if (!h.ok) { audit('RATE_LIMIT', ip, 'heavy'); return send(res, 429, { error: '操作太频繁，请稍后再试' }); }
  }
  if (method === 'GET' && p === '/api/status') return send(res, 200, { locked: false, hasPassword: true });
  if (method === 'GET' && p === '/api/bootstrap') return send(res, 200, bootstrap(uid));

  // ---------- v20 闭环目标：打卡 / 补记 / 周报 / 计划与任务调整 ----------
  const COLORS = new Set(['teal', 'blue', 'amber', 'rose', 'violet', 'slate']);
  // v23：空字符串表示「无配色」；计划单位只能从固定下拉选项中选，杜绝任意文本
  const GOAL_UNITS = new Set(['个', '页', '节', '小时', '章', '题', '篇']);
  const colorOf = (v, fallback = '') => (v === '' || v === null ? '' : COLORS.has(v) ? v : fallback);
  const unitOf = (v, fallback = null) => (v === '' || v === null ? '' : GOAL_UNITS.has(String(v)) ? String(v) : fallback);
  // UTC 01:00 = 北京 09:00，经 dayOfIso(+8h) 换算后仍落在同一日历日，不产生跨日偏移
  const dueIsoOf = (day) => `${String(day).slice(0, 10)}T01:00:00.000Z`;
  if (method === 'GET' && p === '/api/weekly') {
    return send(res, 200, weeklyData(uid, url.searchParams.get('week'), checkinRows(uid, dayAdd(cnDay(), -400))));
  }
  if (method === 'POST' && p === '/api/weekly') {
    const b = await readBody(req);
    const ws = weekStartOf(String(b.week || cnDay()).slice(0, 10));
    const clean = (v) => String(v ?? '').slice(0, 2000);
    db.prepare(`INSERT INTO weekly_reports (user_id, week_start, keep_text, problem_text, try_text, next_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, week_start) DO UPDATE SET
        keep_text = excluded.keep_text, problem_text = excluded.problem_text,
        try_text = excluded.try_text, next_text = excluded.next_text, updated_at = excluded.updated_at`)
      .run(uid, ws, clean(b.keep), clean(b.problem), clean(b.try), clean(b.next), nowISO());
    scheduleBackup('weekly');
    return send(res, 200, weeklyData(uid, ws, checkinRows(uid, dayAdd(cnDay(), -400))));
  }
  if (method === 'POST' && p === '/api/checkins') {
    const b = await readBody(req);
    const taskId = String(b.taskId || '').trim();
    if (!taskId || !taskOwnedBy(taskId, uid)) return send(res, 400, { error: '任务不存在' });
    const today = cnDay();
    const day = String(b.day || today).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: '日期格式不正确' });
    const back = dayDiff(today, day);
    if (back < 0 || back > 6) return send(res, 400, { error: '只能补记最近 6 天' });
    const minutes = Math.max(0, Math.min(1440, Number(b.minutes) || 0));
    const makeup = back > 0 ? 1 : 0;
    const id = randomUUID();
    db.prepare('INSERT INTO task_checkins (id, user_id, task_id, day, minutes, is_makeup, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, uid, taskId, day, minutes, makeup, String(b.note || '').slice(0, 200) ? vault.enc(String(b.note).slice(0, 200)) : null, nowISO());
    scheduleBackup('checkin');
    return send(res, 201, { id, day, isMakeup: !!makeup, minutes });
  }
  const planMetaMatch = p.match(/^\/api\/plans\/([^/]+)\/meta$/);
  if (method === 'POST' && planMetaMatch) {
    const id = planMetaMatch[1];
    const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND user_id = ?').get(id, uid);
    if (!plan) return send(res, 404, { error: '计划不存在' });
    const b = await readBody(req);
    const date = (v, fallback) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(v || '')) ? String(v).slice(0, 16) : fallback;
    const newTitle = String(b.title ?? '').trim();
    db.prepare('UPDATE plans SET title = ?, color = ?, priority = ?, start_at = ?, target_date = ?, goal_total = ?, goal_unit = ? WHERE id = ?')
      .run(newTitle ? vault.enc(newTitle.slice(0, 120)) : plan.title,
        b.color === undefined ? (plan.color || '') : colorOf(b.color, plan.color || ''),
        ['high', 'normal', 'low'].includes(b.priority) ? b.priority : plan.priority,
        date(b.startDate, plan.start_at), date(b.targetDate, plan.target_date),
        // 未提供总量时保留原值：只改名称不应把有终点的目标总量清零
        (b.goalTotal === undefined || b.goalTotal === null || b.goalTotal === '')
          ? plan.goal_total : Math.max(0, Math.min(9999, Number(b.goalTotal) || 0)),
        b.goalUnit === undefined ? (plan.goal_unit || '') : (unitOf(b.goalUnit, plan.goal_unit || '') || null), id);
    scheduleBackup('plan-meta');
    return send(res, 200, { ok: true });
  }
  const adjustMatch = p.match(/^\/api\/tasks\/([^/]+)\/adjust$/);
  if (method === 'POST' && adjustMatch) {
    const id = adjustMatch[1];
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    const b = await readBody(req);
    const target = /^\d{4}-\d{2}-\d{2}$/.test(String(b.dueDate || '')) ? String(b.dueDate).slice(0, 10) : cnDay();
    const due = dueIsoOf(target);
    db.prepare('UPDATE tasks SET due_at = ?, adjusted_due_at = ? WHERE id = ?').run(due, due, id);
    scheduleBackup('task-adjust');
    return send(res, 200, getTask(id));
  }
  // 编辑任务：名称 / 优先级 / 配色 / 截止日 / 所属计划 / 预估时长，均为可选增量更新
  const taskMetaMatch = p.match(/^\/api\/tasks\/([^/]+)\/meta$/);
  if (method === 'POST' && taskMetaMatch) {
    const id = taskMetaMatch[1];
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    const t = getTask(id);
    const b = await readBody(req);
    const title = String(b.title ?? '').trim();
    const dueDay = /^\d{4}-\d{2}-\d{2}$/.test(String(b.dueDate || '')) ? String(b.dueDate).slice(0, 10) : '';
    const minutes = Number(b.estimateMinutes);
    let nextPlanId = t.plan_id;
    if (b.planId !== undefined) {
      const targetPlan = String(b.planId || '').trim();
      if (targetPlan) {
        const owned = db.prepare('SELECT id FROM plans WHERE id = ? AND user_id = ?').get(targetPlan, uid);
        if (!owned) return send(res, 400, { error: '所属计划不存在' });
        nextPlanId = targetPlan;
      } else nextPlanId = ensureInbox(uid);
    }
    db.prepare(`UPDATE tasks SET title = ?, priority = ?, color = ?, due_at = ?, adjusted_due_at = ?, estimate_minutes = ?, plan_id = ? WHERE id = ?`)
      .run(title ? vault.enc(title.slice(0, 200)) : t.title,
        ['high', 'normal', 'low'].includes(b.priority) ? b.priority : t.priority,
        b.color === undefined ? (t.color || '') : colorOf(b.color, t.color || ''),
        dueDay ? dueIsoOf(dueDay) : (t.due_at || null),
        dueDay ? dueIsoOf(dueDay) : (t.adjusted_due_at || t.due_at || null),
        Number.isFinite(minutes) && minutes >= 5 && minutes <= 1440 ? Math.round(minutes) : t.estimate_minutes,
        nextPlanId, id);
    scheduleBackup('task-meta');
    return send(res, 200, { ok: true });
  }
  // 执行台：正在执行的任务可随时修改预计总时长，倒计时与执行汇总按新总时长重新计算
  const estimateMatch = p.match(/^\/api\/tasks\/([^/]+)\/estimate$/);
  if (method === 'POST' && estimateMatch) {
    const id = estimateMatch[1];
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    const t = getTask(id);
    const b = await readBody(req);
    const minutes = Number(b.estimateMinutes);
    if (!Number.isFinite(minutes) || minutes < 5 || minutes > 1440) return send(res, 400, { error: '预计总时长需为 5–1440 分钟' });
    const next = Math.round(minutes);
    db.prepare('UPDATE tasks SET estimate_minutes = ? WHERE id = ?').run(next, id);
    logEvent(id, 'estimate-updated', null, { from: t.estimate_minutes, to: next });
    scheduleBackup('task-estimate');
    return send(res, 200, getTask(id));
  }
  // 立即完成计划：完成其下全部未完成任务并记正常打卡，写入实际完成日期供提前/拖后比较
  const planCompleteMatch = p.match(/^\/api\/plans\/([^/]+)\/complete$/);
  if (method === 'POST' && planCompleteMatch) {
    const id = planCompleteMatch[1];
    const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND user_id = ?').get(id, uid);
    if (!plan) return send(res, 404, { error: '计划不存在' });
    if (plan.status === 'voided') return send(res, 400, { error: '已作废的计划不能完成' });
    const ts = nowISO();
    const pending = db.prepare("SELECT * FROM tasks WHERE plan_id = ? AND status NOT IN ('done','voided')").all(id).map((r) => decRow('tasks', r));
    for (const t of pending) {
      db.prepare("UPDATE tasks SET status = 'done', run_active_since = NULL, completed_at = ? WHERE id = ?").run(ts, t.id);
      db.prepare('INSERT INTO task_checkins (id, user_id, task_id, day, minutes, is_makeup, note, created_at) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)')
        .run(randomUUID(), uid, t.id, cnDay(), Math.max(1, Number(t.estimate_minutes) || 25), ts);
      logEvent(t.id, 'completed', null, { source: 'plan-complete' });
    }
    db.prepare('UPDATE plans SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(ts, id);
    scheduleBackup('plan-complete');
    return send(res, 200, { ok: true, completed: pending.length });
  }
  // 批量删除账号（仅超级账号）：用于清理测试账号，逐个走与单个删除相同的级联规则
  if (method === 'POST' && p === '/api/admin/users/batch-delete') {
    if (!isSuper(uid)) return send(res, 403, { error: '只有超级账号可以删除账号' });
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 50) : [];
    const deleted = [], skipped = [];
    for (const targetId of ids) {
      const target = db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(targetId);
      if (!target || isSuper(targetId) || targetId === uid) { skipped.push(targetId); continue; }
      deleteAccountCascade(targetId);
      clearLoginFail(`u:${String(target.username).toLowerCase()}`);
      deleted.push(target.username);
    }
    if (deleted.length) { audit('ADMIN_DELETE_USER', ip, `batch=${deleted.join(',')}`); scheduleBackup('admin-delete-user'); }
    return send(res, 200, { ok: true, deleted, skipped });
  }

  // 账号自助删除：验收脚本结束后调用，保证每次系统测试不留下测试账号与其日志
  if (method === 'POST' && p === '/api/account/delete-self') {
    if (isSuper(uid)) return send(res, 400, { error: '超级账号不能自助删除' });
    const b = await readBody(req);
    const acc = db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(uid);
    if (!acc) return send(res, 404, { error: '账号不存在' });
    const pwd = String(b.password || '');
    if (pwd.length > 128 || !verifyPassword(pwd, acc.password_hash)) return send(res, 403, { error: '密码不正确' });
    const uname = usernameOf(uid);
    deleteAccountCascade(uid);
    clearLoginFail(`u:${uname.toLowerCase()}`);
    return send(res, 200, { ok: true, username: uname });
  }
  // 运维清理：仅部署密钥可用，覆盖测试账号及其在用户管理 / 日志 / 白名单 / 信任设备中的全部产物。
  // 支持 dryRun=true 先核对清单；严格按测试前缀与测试网段匹配，避免误删真实账号与管理员规则。
  if (method === 'POST' && p === '/api/admin/cleanup-test-accounts') {
    const b = await readBody(req);
    const secret = String(env.RESET_PASSWORD || '');
    if (!secret || String(b.key || '') !== secret) return send(res, 403, { error: '无权执行清理' });
    // 运维自检：在 kv 表插入一条瞬时键并删除，随后强制走 D1 双向回补，
    // 验证「删除已同步到 D1，且不会被 INSERT OR IGNORE 复活」。自检不留任何数据。
    if (b.selfCheck && d1()) {
      const keyName = 'sync-check-' + randomUUID().slice(0, 8);
      db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(keyName, '1');
      await flushD1(db.takeWrites());
      db.prepare('DELETE FROM kv WHERE k = ?').run(keyName);
      await flushD1(db.takeWrites());
      await resyncBothWays(d1());
      const inDo = !!db.prepare('SELECT k FROM kv WHERE k = ?').get(keyName);
      const inD1 = !!(await d1().prepare('SELECT k FROM kv WHERE k = ?').bind(keyName).first());
      return send(res, 200, { ok: !inDo && !inD1, inDo, inD1, note: '删除后经 D1 双向回补仍不复活' });
    }
    const TEST_RE = /^(?:v1[6-9]b?|v2\d(?:ui|p|l|a|b)?|live2\d|cdp|diag|zyclean|test)\d+$/i;
    const TEST_IP_RE = /^(?:10\.0\.34\.|10\.99\.|192\.0\.2\.|192\.168\.192\.|198\.51\.100\.|203\.0\.113\.|172\.16\.99\.)/;
    const accounts = db.prepare('SELECT id, user_id, username FROM accounts').all()
      .filter((r) => TEST_RE.test(String(r.username)) && !isSuper(r.user_id));
    const testUserIds = new Set(accounts.map((r) => r.user_id));
    const testNames = new Set(accounts.map((r) => String(r.username).toLowerCase()));
    const rules = db.prepare('SELECT id, kind, ip, note FROM access_rules').all()
      .filter((r) => TEST_IP_RE.test(String(r.ip)) || /验收|测试/.test(String(r.note || '')));
    const allUserIds = new Set(db.prepare('SELECT id FROM users').all().map((r) => r.id));
    const logs = db.prepare('SELECT id, user_id, username, detail FROM event_logs').all()
      .filter((r) => {
        if (testUserIds.has(r.user_id) || TEST_RE.test(String(r.username || ''))) return true;
        const d = String(r.detail || '');
        const ip = d.match(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d+|\.\*)?\b/)?.[0] || '';
        return TEST_IP_RE.test(ip) || /user=(?:v1[6-9]b?|v2\d(?:ui|p|l|a|b)?|live2\d|cdp|diag|zyclean|test)\d+/i.test(d)
          || [...testNames].some((n) => n.length >= 6 && d.toLowerCase().includes(n));
      });
    const devices = db.prepare('SELECT id, user_id, label, last_ip FROM trusted_devices').all()
      .filter((r) => testUserIds.has(r.user_id) || !allUserIds.has(r.user_id)
        || /验收|测试/.test(String(r.label || '')) || TEST_IP_RE.test(String(r.last_ip || '')));
    const report = {
      accounts: accounts.map((r) => r.username),
      eventLogs: logs.length,
      accessRules: rules.map((r) => `${r.kind}:${r.ip}`),
      devices: devices.length
    };
    if (b.dryRun) {
      const allRules = db.prepare('SELECT kind, ip, note FROM access_rules ORDER BY kind, ip').all();
      return send(res, 200, { ok: true, dryRun: true, ...report, allRules });
    }
    for (const a of accounts) {
      deleteAccountCascade(a.user_id);
      clearLoginFail(`u:${String(a.username).toLowerCase()}`);
    }
    for (const l of logs) db.prepare('DELETE FROM event_logs WHERE id = ?').run(l.id);
    for (const r of rules) db.prepare('DELETE FROM access_rules WHERE id = ?').run(r.id);
    for (const d of devices) db.prepare('DELETE FROM trusted_devices WHERE id = ?').run(d.id);
    if (report.accounts.length + report.eventLogs + report.accessRules.length + report.devices.length) {
      scheduleBackup('cleanup-test-accounts');
    }
    return send(res, 200, { ok: true, dryRun: false, ...report });
  }

  // ---------- v24 访问权限：分层控制、IP 规则、可信设备与一次性授权码 ----------
  if (method === 'GET' && p === '/api/access') {
    const map = (rows) => rows.map((r) => ({ ip: r.ip, note: r.note || '', createdAt: r.created_at }));
    const whitelist = map(accessRulesOf('whitelist'));
    const blacklist = map(accessRulesOf('blacklist'));
    const strict = String(env.IP_STRICT || '') === '1';
    const cur = deviceTokenFromReq(req);
    let devices = [];
    if (isAdmin(uid)) {
      try {
        dedupeTrustedDevices(cur);
        devices = db.prepare('SELECT d.*, u.username FROM trusted_devices d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.last_seen_at DESC, d.rowid DESC').all()
          .map((r) => ({ id: r.id, label: r.label || '', username: r.username || '', lastIp: r.last_ip || '', lastSeenAt: r.last_seen_at, createdAt: r.created_at, current: !!cur && r.token_hash === deviceHash(cur) }));
      } catch {}
    }
    const m = /^(\d{1,3}\.(\d{1,3})\.(\d{1,3}))\.\d{1,3}$/.exec(normalizeIp(ip));
    return send(res, 200, {
      enabled: whitelist.length > 0, strict, mode: strict ? 'strict' : 'trusted-device',
      whitelist, blacklist, currentIp: ip,
      currentNetwork: m ? `${m[1]}.0/24` : '',
      devices, currentTrusted: isTrustedDevice(uid, req)
    });
  }
  if (method === 'POST' && p === '/api/access/add') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const b = await readBody(req);
    const kind = b.kind === 'blacklist' ? 'blacklist' : 'whitelist';
    const rule = normalizeRuleIp(b.ip);
    if (!rule) return send(res, 400, { error: 'IP 格式不正确，支持精确 IP、CIDR 或通配（如 10.0.34.*）' });
    if (accessRulesOf(kind).some((r) => r.ip === rule)) return send(res, 409, { error: '这条规则已存在' });
    if (kind === 'blacklist' && ipMatchesRule(normalizeIp(ip), rule)) {
      return send(res, 400, { error: '不能把当前访问 IP 加入黑名单' });
    }
    db.prepare('INSERT INTO access_rules (id, kind, ip, note, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), kind, rule, String(b.note || '').slice(0, 60) || null, nowISO());
    audit('ACCESS_ADD', ip, `kind=${kind} rule=${rule}`);
    scheduleBackup('access-add');
    return send(res, 201, { ok: true, ip: rule });
  }
  if (method === 'POST' && p === '/api/access/remove') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const b = await readBody(req);
    const kind = b.kind === 'blacklist' ? 'blacklist' : 'whitelist';
    const rule = String(b.ip || '').trim().toLowerCase();
    db.prepare('DELETE FROM access_rules WHERE kind = ? AND ip = ?').run(kind, rule);
    audit('ACCESS_REMOVE', ip, `kind=${kind} rule=${rule}`);
    scheduleBackup('access-remove');
    return send(res, 200, { ok: true });
  }
  // 管理员生成一次性 6 位设备授权码（5 分钟内有效，用后即焚），用于新设备首次接入陌生网络
  if (method === 'POST' && p === '/api/access/device-code') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const l = limiters.deviceCode.check(ip);
    if (!l.ok) return send(res, 429, { error: '授权码生成过于频繁，请稍后再试' });
    const grant = newDeviceCode();
    audit('DEVICE_CODE', ip, `code=${grant.code}`);
    return send(res, 201, { ok: true, ...grant });
  }
  // 移除可信设备；管理员可移除任意设备，普通用户仅可移除自己的设备
  if (method === 'POST' && p === '/api/access/device/remove') {
    const b = await readBody(req);
    const id = String(b.id || '').trim();
    if (!id) return send(res, 400, { error: '请选择要移除的设备' });
    const row = db.prepare('SELECT * FROM trusted_devices WHERE id = ?').get(id);
    if (!row) return send(res, 404, { error: '设备不存在' });
    if (row.user_id !== uid && !isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    db.prepare('DELETE FROM trusted_devices WHERE id = ?').run(id);
    const cur = deviceTokenFromReq(req);
    if (cur && row.token_hash === deviceHash(cur)) {
      res.setHeader('Set-Cookie', `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    }
    audit('DEVICE_REVOKE', ip, `device=${id} user=${usernameOf(row.user_id)}`);
    return send(res, 200, { ok: true });
  }
  // 一键把当前网络（/24 网段）加入可信网络，减少频繁逐 IP 添加
  if (method === 'POST' && p === '/api/access/remember-network') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const b = await readBody(req);
    const net = b.scope === 'ip' ? normalizeRuleIp(ip) : (/^(\d{1,3}\.(\d{1,3})\.(\d{1,3}))\.\d{1,3}$/.exec(normalizeIp(ip)) || [])[0]
      ? `${/^(\d{1,3}\.(\d{1,3})\.(\d{1,3}))\.\d{1,3}$/.exec(normalizeIp(ip))[1]}.0/24` : normalizeRuleIp(ip);
    if (!net) return send(res, 400, { error: '无法识别当前网络，请手动添加规则' });
    const exists = accessRulesOf('whitelist').some((r) => r.ip === net);
    if (!exists) {
      db.prepare('INSERT INTO access_rules (id, kind, ip, note, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), 'whitelist', net, '记住当前网络', nowISO());
      audit('ACCESS_ADD', ip, `kind=whitelist rule=${net}`);
      scheduleBackup('remember-network');
    }
    return send(res, 200, { ok: true, ip: net, existed: exists });
  }

  // ---------- 登录日志 / 操作日志 ----------
  // 普通用户只能看自己的记录；管理员可用 scope=all 看全部。limit 上限 200 防止大响应。
  if (method === 'GET' && p === '/api/logs/events') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const category = url.searchParams.get('category') === 'login' ? 'login' : 'operation';
    const all = url.searchParams.get('scope') === 'all' && isAdmin(uid);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    const rows = all
      ? db.prepare('SELECT * FROM event_logs WHERE category = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(category, limit)
      : db.prepare('SELECT * FROM event_logs WHERE category = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(category, uid, limit);
    return send(res, 200, {
      scope: all ? 'all' : 'self', category,
      items: rows.map((r) => ({ id: r.id, username: r.username, event: r.event,
        detail: r.detail, ip: r.ip, createdAt: r.created_at }))
    });
  }

  // ---------- 维护模块：用户列表 / 管理员权限 / 重置密码（仅管理员） ----------
  if (method === 'GET' && p === '/api/admin/users') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const rows = db.prepare(`SELECT a.user_id, a.username, a.created_at, COALESCE(NULLIF(pr.nickname,''), a.username) AS nickname,
      COALESCE(pr.role,'user') AS role, pr.last_login_at
      FROM accounts a LEFT JOIN user_profiles pr ON pr.user_id = a.user_id ORDER BY a.created_at DESC`).all();
    return send(res, 200, rows.map((r, i) => ({
      no: i + 1, userId: r.user_id, username: r.username, nickname: r.nickname,
      role: isSuper(r.user_id) ? 'admin' : r.role,
      createdAt: r.created_at || null, lastLoginAt: r.last_login_at || null, isSuper: isSuper(r.user_id),
      // 删除权限仅超级账号拥有，且不可删除自己或另一个超级账号
      canDelete: isSuper(uid) && !isSuper(r.user_id) && r.user_id !== uid
    })));
  }
  const adminMatch = p.match(/^\/api\/admin\/users\/([^/]+)\/(role|reset-password)$/);
  if (method === 'POST' && adminMatch) {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const [, targetId, action] = adminMatch;
    const target = db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(targetId);
    if (!target) return send(res, 404, { error: '用户不存在' });
    if (action === 'role') {
      if (isSuper(targetId)) return send(res, 400, { error: '超级账号权限不可修改' });
      const b = await readBody(req);
      const role = b.role === 'admin' ? 'admin' : 'user';
      ensureProfile(targetId, target.username);
      db.prepare('UPDATE user_profiles SET role = ? WHERE user_id = ?').run(role, targetId);
      audit('ADMIN_ROLE', ip, `target=${target.username} role=${role}`);
      return send(res, 200, { ok: true, role });
    }
    const def = String(env.RESET_PASSWORD || '');
    if (def.length < 8) return send(res, 500, { error: '未配置默认重置密码' });
    db.prepare('UPDATE accounts SET password_hash = ? WHERE user_id = ?').run(hashPassword(def), targetId);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
    // 管理员在列表中看到请求并去用户管理重置后，该请求自动归档，避免列表残留。
    db.prepare("UPDATE password_reset_requests SET status = 'handled', handled_at = ?, handled_by = ? WHERE user_id = ? AND status = 'pending'")
      .run(nowISO(), usernameOf(uid), targetId);
    audit('ADMIN_RESET_PWD', ip, `target=${target.username}`);
    scheduleBackup('admin-reset');
    return send(res, 200, { ok: true });
  }
  // 删除账号（仅超级账号）：凭证、会话与该账号业务数据一并清除，删除后系统内不再有此账号，无法登录
  const delUserMatch = p.match(/^\/api\/admin\/users\/([^/]+)\/delete$/);
  if (method === 'POST' && delUserMatch) {
    if (!isSuper(uid)) return send(res, 403, { error: '只有超级账号可以删除账号' });
    const targetId = delUserMatch[1];
    const target = db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(targetId);
    if (!target) return send(res, 404, { error: '用户不存在' });
    if (isSuper(targetId) || targetId === uid) return send(res, 400, { error: '超级账号不可删除' });
    deleteAccountCascade(targetId);
    clearLoginFail(`u:${String(target.username).toLowerCase()}`);
    audit('ADMIN_DELETE_USER', ip, `target=${target.username}`);
    scheduleBackup('admin-delete-user');
    return send(res, 200, { ok: true });
  }

  // ---------- 重置密码请求列表（仅管理员）：查看后到用户管理执行重置 ----------
  if (method === 'GET' && p === '/api/admin/reset-requests') {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const rows = db.prepare(`SELECT r.*, COALESCE(NULLIF(pr.nickname,''), r.username) AS nickname
      FROM password_reset_requests r LEFT JOIN user_profiles pr ON pr.user_id = r.user_id
      ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 200`).all();
    return send(res, 200, rows.map((r, i) => ({
      no: i + 1, id: r.id, userId: r.user_id, username: r.username, nickname: r.nickname,
      status: r.status, createdAt: r.created_at, handledAt: r.handled_at, handledBy: r.handled_by
    })));
  }
  const resetReqMatch = p.match(/^\/api\/admin\/reset-requests\/([^/]+)\/handle$/);
  if (method === 'POST' && resetReqMatch) {
    if (!isAdmin(uid)) return send(res, 403, { error: '需要管理员权限' });
    const row = db.prepare('SELECT * FROM password_reset_requests WHERE id = ?').get(resetReqMatch[1]);
    if (!row) return send(res, 404, { error: '请求不存在' });
    db.prepare("UPDATE password_reset_requests SET status = 'handled', handled_at = ?, handled_by = ? WHERE id = ?")
      .run(nowISO(), usernameOf(uid), row.id);
    audit('ADMIN_HANDLE_RESET_REQ', ip, `target=${row.username}`);
    return send(res, 200, { ok: true, status: 'handled' });
  }

  // ---------- 功能改进模块：所有人可见，提交人可改，超级账号可标记已解决 ----------
  if (method === 'GET' && p === '/api/requests') {
    const rows = db.prepare('SELECT * FROM feature_requests ORDER BY created_at DESC').all();
    return send(res, 200, rows.map((r, i) => ({
      no: i + 1, id: r.id, author: r.author,
      description: vault.dec(r.description), expected: vault.dec(r.expected),
      status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
      mine: r.user_id === uid, canResolve: isSuper(uid) && r.status !== 'resolved',
      canActivate: isSuper(uid) && r.status === 'resolved',
      canEdit: (r.user_id === uid || isAdmin(uid)) && r.status !== 'resolved'
    })));
  }
  if (method === 'POST' && p === '/api/requests') {
    const b = await readBody(req);
    const description = String(b.description || '').trim();
    const expected = String(b.expected || '').trim();
    if (description.length < 4 || description.length > 2000) return send(res, 400, { error: '问题描述需为 4–2000 字' });
    if (expected.length > 2000) return send(res, 400, { error: '期望结果不能超过 2000 字' });
    // 幂等：网络慢时用户重复点击，60 秒内同账号同内容只保留一条，直接返回已有记录。
    const dup = db.prepare("SELECT id, description, expected FROM feature_requests WHERE user_id = ? AND created_at > datetime('now', '-60 second') ORDER BY created_at DESC LIMIT 5").all(uid)
      .find((r) => vault.dec(r.description) === description && (vault.dec(r.expected) || '') === expected);
    if (dup) return send(res, 200, { id: dup.id, duplicate: true });
    const id = randomUUID();
    db.prepare('INSERT INTO feature_requests (id, user_id, author, description, expected, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, uid, usernameOf(uid) || '我', vault.enc(description), expected ? vault.enc(expected) : null, 'open');
    return send(res, 201, { id });
  }
  const reqMatch = p.match(/^\/api\/requests\/([^/]+)\/(update|delete|resolve|activate)$/);
  if (method === 'POST' && reqMatch) {
    const [, id, action] = reqMatch;
    const row = db.prepare('SELECT * FROM feature_requests WHERE id = ?').get(id);
    if (!row) return send(res, 404, { error: '建议不存在' });
    if (action === 'resolve') {
      if (!isSuper(uid)) return send(res, 403, { error: '只有超级账号可以标记已解决' });
      db.prepare("UPDATE feature_requests SET status = 'resolved', resolved_at = ?, resolved_by = ? WHERE id = ?")
        .run(nowISO(), usernameOf(uid), id);
      return send(res, 200, { ok: true, status: 'resolved' });
    }
    // 激活：验证已解决的建议未真正解决时退回未解决态，状态、可编辑性与按钮同步恢复
    if (action === 'activate') {
      if (!isSuper(uid)) return send(res, 403, { error: '只有超级账号可以激活建议' });
      if (row.status !== 'resolved') return send(res, 400, { error: '该建议不是已解决状态' });
      db.prepare("UPDATE feature_requests SET status = 'open', resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(id);
      return send(res, 200, { ok: true, status: 'open' });
    }
    if (row.user_id !== uid && !isAdmin(uid)) return send(res, 403, { error: '只有提交人可以修改这条建议' });
    if (row.status === 'resolved') return send(res, 400, { error: '已解决的建议不能修改' });
    if (action === 'delete') {
      db.prepare('DELETE FROM feature_requests WHERE id = ?').run(id);
      return send(res, 200, { ok: true });
    }
    const b = await readBody(req);
    const description = String(b.description || '').trim();
    const expected = String(b.expected || '').trim();
    if (description.length < 4 || description.length > 2000) return send(res, 400, { error: '问题描述需为 4–2000 字' });
    if (expected.length > 2000) return send(res, 400, { error: '期望结果不能超过 2000 字' });
    db.prepare('UPDATE feature_requests SET description = ?, expected = ? WHERE id = ?')
      .run(vault.enc(description), expected ? vault.enc(expected) : null, id);
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && p === '/api/plans') {
    const b = await readBody(req);
    // 计划用时间段：start_at = 开始时间，target_date = 截止时间（兼容旧数据里的 YYYY-MM-DD 日期）。
    const startAt = typeof b.startDate === 'string' ? b.startDate.slice(0, 16) : '';
    const endAt = typeof b.targetDate === 'string' ? b.targetDate.slice(0, 16) : '';
    if (startAt && endAt && endAt < startAt) return send(res, 400, { error: '截止时间不能早于开始时间' });
    const id = randomUUID();
    const nextOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM plans WHERE user_id = ?').get(uid).m) + 1;
    db.prepare('INSERT INTO plans (id, user_id, type, title, target_date, start_at, parent_id, source_backlog_id, priority, sort_order, color, goal_total, goal_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, uid, b.type || 'day', vault.enc(b.title || '未命名计划'), endAt || cnDay(), startAt || null, b.parentId || null, b.sourceBacklogId || null, priorityOf(b.priority), nextOrder,
        colorOf(b.color, ''), Math.max(0, Math.min(9999, Number(b.goalTotal) || 0)), unitOf(b.goalUnit, null) || null);
    scheduleBackup('plan');
    return send(res, 201, { id });
  }

  const planAction = p.match(/^\/api\/plans\/([^/]+)\/(void|delete|activate)$/);
  if (method === 'POST' && planAction) {
    const [, id, action] = planAction;
    const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND user_id = ?').get(id, uid);
    if (!plan) return send(res, 404, { error: '计划不存在' });
    if (action === 'activate') {
      if (plan.status === 'voided') return send(res, 400, { error: '已作废的计划不能激活' });
      const doneTasks = db.prepare("SELECT id FROM tasks WHERE plan_id = ? AND status IN ('done','skipped')").all(id);
      for (const t of doneTasks) restoreTaskActivation(t.id, uid);
      db.prepare("UPDATE plans SET completed_at = NULL, status = 'active' WHERE id = ?").run(id);
      scheduleBackup('plan-activate');
      return send(res, 200, { ok: true, reactivated: doneTasks.length });
    }
    // 关联任务未完成时不允许删除或作废：先完成任务，再处理计划
    const pending = db.prepare("SELECT count(*) AS n FROM tasks WHERE plan_id = ? AND status NOT IN ('done','voided')").get(id).n;
    if (pending > 0) return send(res, 400, { error: '有未完成的任务，请完成任务后删除计划' });
    if (action === 'delete') {
      const executed = db.prepare("SELECT count(*) AS n FROM tasks WHERE plan_id = ? AND (run_started_at IS NOT NULL OR status IN ('doing','done','skipped'))").get(id).n;
      if (executed > 0) return send(res, 400, { error: '这个计划已经有执行记录，不能删除；请用「作废」保留记录' });
      deletePlanCascade(id);
      scheduleBackup('plan-delete');
      return send(res, 200, { ok: true });
    }
    db.prepare("UPDATE plans SET status = 'voided' WHERE id = ?").run(id);
    db.prepare("UPDATE tasks SET status = 'voided', run_active_since = NULL WHERE plan_id = ? AND status NOT IN ('done')").run(id);
    db.prepare("UPDATE reminders SET status = 'cancelled' WHERE task_id IN (SELECT id FROM tasks WHERE plan_id = ?) AND status = 'scheduled'").run(id);
    scheduleBackup('plan-void');
    return send(res, 200, { ok: true });
  }

  if (method === 'POST' && p === '/api/tasks') {
    const b = await readBody(req);
    const planId = String(b.planId || '').trim();
    if (planId) {
      const plan = db.prepare('SELECT id FROM plans WHERE id = ? AND user_id = ?').get(planId, uid);
      if (!plan) return send(res, 400, { error: '所属计划不存在' });
    }
    const storedPlanId = planId || ensureInbox(uid);
    const id = randomUUID();
    const due = b.dueAt ? new Date(b.dueAt).toISOString() : null;
    const scheduled = b.scheduledAt ? new Date(b.scheduledAt).toISOString() : due;
    const estimate = Number(b.estimateMinutes) || 25;
    const nextOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tasks WHERE user_id = ?').get(uid).m) + 1;
    db.prepare('INSERT INTO tasks (id, plan_id, user_id, parent_task_id, source_backlog_id, title, first_step, priority, estimate_minutes, scheduled_at, due_at, adjusted_due_at, sort_order, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, storedPlanId, uid, b.parentTaskId || null, b.sourceBacklogId || null, vault.enc(b.title || '未命名任务'), null, priorityOf(b.priority), estimate, scheduled, due, due, nextOrder,
        colorOf(b.color, ''));
    createReminders({ id, due_at: due });
    logEvent(id, 'created', null, { estimate_minutes: estimate });
    scheduleBackup('task');
    return send(res, 201, { id });
  }

  // 优先级顺序可上下移动：与相邻项交换 sort_order，两个列表各自独立。
  const moveMatch = p.match(/^\/api\/(plans|tasks)\/([^/]+)\/move$/);
  if (method === 'POST' && moveMatch) {
    const [, kind, id] = moveMatch;
    const b = await readBody(req);
    const dir = b.direction === 'up' ? 'up' : 'down';
    const table = kind === 'plans' ? 'plans' : 'tasks';
    const scope = kind === 'plans'
      ? db.prepare('SELECT id, sort_order FROM plans WHERE id = ? AND user_id = ?').get(id, uid)
      : db.prepare(`SELECT id, sort_order FROM tasks WHERE id = ? AND ${TASK_OWNER_SQL}`).get(id, uid);
    if (!scope) return send(res, 404, { error: '条目不存在' });
    const ordered = kind === 'plans'
      ? db.prepare("SELECT id, sort_order FROM plans WHERE user_id = ? AND id NOT LIKE 'inbox-%' ORDER BY sort_order, created_at").all(uid)
      : db.prepare(`SELECT id, sort_order FROM tasks WHERE ${TASK_OWNER_SQL} ORDER BY sort_order, created_at`).all(uid);
    const idx = ordered.findIndex((r) => r.id === id);
    const swap = ordered[idx + (dir === 'up' ? -1 : 1)];
    if (!swap) return send(res, 200, { ok: true, moved: false });
    const a = Number(ordered[idx].sort_order) || 0;
    const c = Number(swap.sort_order) || 0;
    const stmt = db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
    if (a === c) {
      // sort_order 相同时用 id 稳定排序，交换成可区分的值
      stmt.run(c + 1, id);
      stmt.run(c, swap.id);
    } else {
      stmt.run(c, id);
      stmt.run(a, swap.id);
    }
    scheduleBackup('move');
    return send(res, 200, { ok: true, moved: true, direction: dir });
  }

  const taskAction = p.match(/^\/api\/tasks\/([^/]+)\/(start|pause|resume|delay|complete|void|delete|activate)$/);
  if (method === 'POST' && taskAction) {
    const [, id, action] = taskAction;
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    const t = getTask(id);
    if (!t) return send(res, 404, { error: 'task not found' });
    if (action === 'delete') {
      if (taskStarted(t)) return send(res, 400, { error: '任务已有执行记录，不能删除；请用「作废」保留记录' });
      deleteTaskCascade(id);
      scheduleBackup('task-delete');
      return send(res, 200, { ok: true });
    }
    if (action === 'void') {
      db.prepare("UPDATE tasks SET status = 'voided', run_active_since = NULL WHERE id = ?").run(id);
      db.prepare("UPDATE reminders SET status = 'cancelled' WHERE task_id = ? AND status = 'scheduled'").run(id);
      logEvent(id, 'voided', null, null);
      scheduleBackup('task-void');
      return send(res, 200, { ok: true });
    }
    if (action === 'activate') {
      if (t.status !== 'done' && t.status !== 'skipped') return send(res, 400, { error: '只有已完成或未完成跳过的任务可以激活继续完成' });
      restoreTaskActivation(id, uid);
      scheduleBackup('task-activate');
      return send(res, 200, getTask(id));
    }
    const ts = nowISO();
    if (action === 'start') {
      if (t.status !== 'todo') return send(res, 400, { error: 'task already started' });
      let b = {};
      try { b = await readBody(req); } catch { /* 无请求体时按默认时长 */ }
      const minutes = Number(b.estimateMinutes);
      const setupMinutes = Number.isFinite(minutes) && minutes >= 5 && minutes <= 1440 ? Math.round(minutes) : null;
      const setupDay = /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || '')) ? String(b.day).slice(0, 10) : '';
      if (setupMinutes) db.prepare('UPDATE tasks SET estimate_minutes = ? WHERE id = ?').run(setupMinutes, id);
      if (setupDay) { const due = dueIsoOf(setupDay); db.prepare('UPDATE tasks SET due_at = ?, adjusted_due_at = ? WHERE id = ?').run(due, due, id); }
      db.prepare("UPDATE tasks SET status = 'doing', run_started_at = ?, run_active_since = ? WHERE id = ?").run(ts, ts, id);
      logEvent(id, 'started', null, setupMinutes ? { estimate_minutes: setupMinutes } : null);
      scheduleBackup('task-action');
      return send(res, 200, getTask(id));
    }
    if (action === 'pause') {
      if (t.status !== 'doing' || !t.run_active_since) return send(res, 400, { error: 'task is not running' });
      const delta = diffSec(ts, t.run_active_since);
      db.prepare('UPDATE tasks SET actual_focus_sec = actual_focus_sec + ?, run_active_since = NULL, pause_count = pause_count + 1 WHERE id = ?').run(delta, id);
      logEvent(id, 'paused', null, { seconds: delta });
      scheduleBackup('task-action');
      return send(res, 200, getTask(id));
    }
    if (action === 'resume') {
      if (t.status !== 'doing' || t.run_active_since) return send(res, 400, { error: 'task is not paused' });
      db.prepare('UPDATE tasks SET run_active_since = ? WHERE id = ?').run(ts, id);
      logEvent(id, 'resumed', null, null);
      scheduleBackup('task-action');
      return send(res, 200, getTask(id));
    }
    if (action === 'delay') {
      if (t.status === 'todo' || t.status === 'done') return send(res, 400, { error: 'task cannot be delayed' });
      const base = t.adjusted_due_at || t.due_at || ts;
      const next = addMinutes(base, 10);
      db.prepare('UPDATE tasks SET adjusted_due_at = ?, delay_count = delay_count + 1 WHERE id = ?').run(next, id);
      logEvent(id, 'delayed', null, { minutes: 10, adjusted_due_at: next });
      scheduleBackup('task-action');
      return send(res, 200, getTask(id));
    }
    if (action === 'complete') {
      if (t.status === 'done') return send(res, 400, { error: 'task already completed' });
      let focus = t.actual_focus_sec;
      if (t.run_active_since) focus += diffSec(ts, t.run_active_since);
      const wall = t.run_started_at ? diffSec(ts, t.run_started_at) : 0;
      const paused = Math.max(0, wall - focus);
      db.prepare("UPDATE tasks SET status = 'done', actual_focus_sec = ?, paused_sec = ?, run_active_since = NULL, completed_at = ? WHERE id = ?").run(focus, paused, ts, id);
      logEvent(id, 'completed', null, { focus_sec: focus, paused_sec: paused });
      // 闭环：任务完成自动落一条真实日期的打卡流水（分钟按实际专注向上取整，一天可多条）；
      // 计划内全部任务完成时记下实际完成日期，用于与截止日比较提前 / 拖后。
      let b = {};
      try { b = await readBody(req); } catch { /* 默认正常完成 */ }
      const back = dayDiff(cnDay(), String(b.day || cnDay()).slice(0, 10));
      const makeup = !!b.makeup && /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || '')) && back >= 0 && back <= 6;
      const checkDay = makeup ? String(b.day).slice(0, 10) : cnDay();
      const checkMinutes = makeup ? Math.max(1, Math.min(1440, Number(b.minutes) || 1)) : Math.max(1, Math.ceil(focus / 60));
      db.prepare('INSERT INTO task_checkins (id, user_id, task_id, day, minutes, is_makeup, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), uid, id, checkDay, checkMinutes, (makeup && back > 0) ? 1 : 0,
          makeup ? vault.enc('补卡完成') : null, ts);
      const siblings = db.prepare("SELECT status FROM tasks WHERE plan_id = ? AND id != ? AND status != 'voided'").all(t.plan_id, id);
      if (t.plan_id && !String(t.plan_id).startsWith('inbox-') && siblings.every((s) => s.status === 'done')) {
        db.prepare("UPDATE plans SET completed_at = ? WHERE id = ? AND completed_at IS NULL").run(ts, t.plan_id);
      }
      const done = getTask(id);
      scheduleBackup('task-complete');
      return send(res, 200, { task: done, summary: gentleSummary(done), makeup: !!(makeup && back > 0) });
    }
  }

  if (method === 'POST' && p.startsWith('/api/tasks/') && p.endsWith('/reason')) {
    const id = p.split('/')[3];
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    const b = await readBody(req);
    const t = getTask(id);
    if (!t) return send(res, 404, { error: 'task not found' });
    const reason = ['太难', '没头绪', '不重要', '被打断'].includes(b.reason) ? b.reason : '被打断';
    logEvent(id, 'reason', reason, null);
    if (reason === '不重要') {
      db.prepare("UPDATE tasks SET status = 'skipped' WHERE id = ?").run(id);
      db.prepare("UPDATE reminders SET status = 'cancelled' WHERE task_id = ? AND status = 'scheduled'").run(id);
    }
    return send(res, 200, { ok: true, reason, status: getTask(id).status });
  }

  if (method === 'GET' && p.startsWith('/api/tasks/') && p.endsWith('/logs')) {
    const id = p.split('/')[3];
    if (!taskOwnedBy(id, uid)) return send(res, 404, { error: 'task not found' });
    return send(res, 200, db.prepare('SELECT * FROM logs WHERE task_id = ? ORDER BY occurred_at').all(id).map((l) => decRow('logs', l)));
  }

  if (method === 'GET' && p === '/api/reminders') {
    const rows = db.prepare(`SELECT r.* FROM reminders r JOIN tasks t ON t.id = r.task_id
      WHERE COALESCE(NULLIF(t.user_id,''), (SELECT p.user_id FROM plans p WHERE p.id = t.plan_id)) = ?
      ORDER BY r.trigger_at`).all(uid);
    const list = rows.map((r) => {
      const t = getTask(r.task_id);
      return { ...r, task: t ? { id: t.id, title: t.title } : null, copy: t ? reminderCopy(r.stage, t) : null };
    });
    const done = db.prepare(`SELECT count(*) AS n FROM tasks t
      WHERE COALESCE(NULLIF(t.user_id,''), (SELECT p.user_id FROM plans p WHERE p.id = t.plan_id)) = ? AND t.status = 'done'`).get(uid).n;
    list.push({ stage: '日终', offset: null, trigger_at: null, channel: 'in_app', copy: reminderCopy('日终', {}), done });
    return send(res, 200, list);
  }

  if (method === 'GET' && p === '/api/backlog') return send(res, 200, listBacklog(uid));

  if (method === 'POST' && p === '/api/backlog') {
    const b = await readBody(req);
    const id = randomUUID();
    const allowed = ['urgent_important', 'urgent_not_important', 'not_urgent_important', 'not_urgent_not_important'];
    db.prepare('INSERT INTO backlog_items (id, user_id, title, urgency, priority, notes, desired_outcome) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, uid, vault.enc(b.title || '未命名预备计划'), allowed.includes(b.urgency) ? b.urgency : 'not_urgent_important', priorityOf(b.priority), b.notes ? vault.enc(b.notes) : null, b.desiredOutcome ? vault.enc(b.desiredOutcome) : null);
    scheduleBackup('backlog');
    return send(res, 201, { id });
  }

  const backlogMatch = p.match(/^\/api\/backlog\/([^/]+)\/(analyze|delete-analysis|promote|drop|delete|to-task)$/);
  if (method === 'POST' && backlogMatch) {
    const [, id, action] = backlogMatch;
    const item = db.prepare('SELECT * FROM backlog_items WHERE id = ? AND user_id = ?').get(id, uid);
    if (!item) return send(res, 404, { error: 'backlog item not found' });

    if (action === 'delete') {
      db.prepare('DELETE FROM ai_analyses WHERE backlog_id = ?').run(id);
      db.prepare('DELETE FROM backlog_items WHERE id = ?').run(id);
      scheduleBackup('backlog-delete');
      return send(res, 200, { ok: true });
    }
    if (action === 'drop') {
      db.prepare("UPDATE backlog_items SET status = 'dropped' WHERE id = ?").run(id);
      scheduleBackup('backlog-drop');
      return send(res, 200, { ok: true });
    }
    if (action === 'delete-analysis') {
      if (item.status === 'promoted' || item.status === 'dropped') return send(res, 400, { error: '已转正或已放弃的记录不能删除分析' });
      db.prepare('DELETE FROM ai_analyses WHERE backlog_id = ?').run(id);
      db.prepare("UPDATE backlog_items SET status = 'idea' WHERE id = ?").run(id);
      scheduleBackup('backlog-delete-analysis');
      return send(res, 200, { ok: true });
    }
    if (action === 'analyze') {
      const h = limiters.heavy.check(ip);
      if (!h.ok) { audit('RATE_LIMIT', ip, 'analyze'); return send(res, 429, { error: '分析太频繁，请稍后再试' }); }
      try { return send(res, 200, await analyzeBacklog(item, uid)); }
      catch (err) { return send(res, 500, { error: publicError(err, '分析失败，请稍后重试') }); }
    }
    if (action === 'to-task') {
      // v22「转正任务」：等价于正常新建一个「独立任务」（落在隐藏 inbox 计划下）。
      // 字段与 /api/tasks 完全一致，保证后续编辑 / 作废 / 立即完成 / 排序 / 提醒能力一致。
      const taskId = randomUUID();
      const title = vault.dec(item.title);
      const nextOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tasks WHERE user_id = ?').get(uid).m) + 1;
      db.prepare('INSERT INTO tasks (id, plan_id, user_id, parent_task_id, source_backlog_id, title, first_step, priority, estimate_minutes, scheduled_at, due_at, adjusted_due_at, sort_order, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(taskId, ensureInbox(uid), uid, null, id, item.title, null, item.priority, 25, null, null, null, nextOrder, '');
      logEvent(taskId, 'created', null, { source: 'backlog', title });
      db.prepare("UPDATE backlog_items SET status = 'promoted' WHERE id = ?").run(id);
      scheduleBackup('backlog-to-task');
      return send(res, 201, { taskId, title });
    }
    if (action === 'promote') {
      const a = db.prepare('SELECT payload FROM ai_analyses WHERE backlog_id = ? ORDER BY created_at DESC LIMIT 1').get(id);
      if (!a) return send(res, 400, { error: '请先分析，再转为正式计划' });
      const payload = JSON.parse(vault.dec(a.payload));
      const planId = randomUUID();
      const type = item.urgency === 'urgent_important' ? 'day' : 'week';
      // v22「转正计划」：等价于正常新建计划（开始日 - 截止日时间段），并补齐闭环目标字段；
      // 周期取 AI 分析给出的 cycle.days，让进度看板的完成率 / 预计完成日 / D-day 立即可算。
      const startDay = cnDay();
      const cycleDays = Math.max(1, Math.min(365, Number(payload?.cycle?.days) || 7));
      const endDay = dayAdd(startDay, cycleDays);
      const nextPlanOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM plans WHERE user_id = ?').get(uid).m) + 1;
      const steps = Array.isArray(payload.decomposition) ? payload.decomposition : [];
      db.prepare('INSERT INTO plans (id, user_id, type, title, target_date, start_at, parent_id, source_backlog_id, priority, sort_order, color, goal_total, goal_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(planId, uid, type, item.title, dueIsoOf(endDay), dueIsoOf(startDay), null, id, item.priority, nextPlanOrder, '', steps.length, '个');
      // 每个拆解步骤生成一个任务，字段与 /api/tasks 一致：必须写 user_id，否则归属判断会漏掉这些任务。
      const nextTaskOrder = Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tasks WHERE user_id = ?').get(uid).m) + 1;
      const stmt = db.prepare('INSERT INTO tasks (id, plan_id, user_id, parent_task_id, source_backlog_id, title, first_step, priority, estimate_minutes, scheduled_at, due_at, adjusted_due_at, sort_order, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      steps.forEach((s, i) => {
        const step = s.step || `步骤 ${i + 1}`;
        const tid = randomUUID();
        // 按 cycle 天数把步骤摊到计划周期内，使「今天要处理」「按截止时间」等能力对新任务同样生效
        const day = dayAdd(startDay, Math.min(cycleDays - 1, Math.floor(i * cycleDays / Math.max(1, steps.length))));
        const due = dueIsoOf(day);
        stmt.run(tid, planId, uid, null, id, vault.enc(step), null, item.priority, Number(s.minutes) || 25, due, due, due, nextTaskOrder + i, '');
        createReminders({ id: tid, due_at: due });
        logEvent(tid, 'created', null, { source: 'backlog', estimate_minutes: Number(s.minutes) || 25 });
      });
      db.prepare("UPDATE backlog_items SET status = 'promoted' WHERE id = ?").run(id);
      scheduleBackup('backlog-promote');
      return send(res, 201, { planId, tasks: steps.length });
    }
  }

  if (method === 'GET' && p === '/api/backups') return send(res, 200, listBackups(uid));
  if (method === 'GET' && p === '/api/backup-config') return send(res, 200, backupConfig());
  // 手动触发一次周备份（超级账号），用于验证 R2 通道与保留策略，不会打乱 cron 计划
  if (method === 'POST' && p === '/api/backup/weekly') {
    try { return send(res, 200, await weeklyBackup()); }
    catch (err) { return send(res, 500, { error: publicError(err, '周备份失败，请稍后重试') }); }
  }
  if (method === 'POST' && p === '/api/backup') {
    try { return send(res, 200, { ok: true, name: runBackup(uid) }); }
    catch (err) { return send(res, 500, { error: publicError(err, '备份失败，请稍后重试') }); }
  }
  if (method === 'POST' && p === '/api/restore') {
    const b = await readBody(req);
    try {
      const r = restoreBackupFile(b.name, uid);
      audit('RESTORE', ip, `name=${b.name}`);
      return send(res, 200, r);
    } catch (err) {
      // 文件名/存在性这类校验错误可以告知，内部异常一律脱敏
      const msg = /不合法|不存在|不包含当前账号/.test(err.message) ? err.message : publicError(err, '恢复失败，请稍后重试');
      return send(res, 400, { error: msg });
    }
  }
  if (method === 'POST' && p === '/api/export') {
    const b = await readBody(req);
    try { return send(res, 200, exportBundle(b.password, uid)); }
    catch (err) { return send(res, 400, { error: /密码/.test(err.message) ? err.message : publicError(err, '导出失败，请稍后重试') }); }
  }
  if (method === 'POST' && p === '/api/import') {
    const b = await readBody(req);
    try { return send(res, 200, { ok: true, counts: importBundle(b.blob, b.password, b.mode, uid) }); }
    catch (err) { return send(res, 400, { error: /密码|备份内容|不是有效/.test(err.message) ? err.message : publicError(err, '导入失败，请稍后重试') }); }
  }
  if (method === 'POST' && p === '/api/suggestions/refresh') return send(res, 200, refreshSuggestions(uid));
  if (method === 'POST' && p.startsWith('/api/suggestions/') && p.endsWith('/accept')) {
    const id = p.split('/')[3];
    db.prepare('UPDATE suggestions SET accepted = 1 WHERE id = ? AND user_id = ?').run(id, uid);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not found' });
}

// 写接口路径 -> 中文动作名。纯函数 + 显式规则表，便于单测与核对，不依赖运行时推断。
const ACTION_RULES = [
  [/^\/api\/plans$/, '新建计划'],
  [/^\/api\/plans\/[^/]+\/meta$/, '编辑计划'],
  [/^\/api\/plans\/[^/]+\/complete$/, '完成计划'],
  [/^\/api\/plans\/[^/]+\/activate$/, '激活计划继续完成'],
  [/^\/api\/tasks\/[^/]+\/meta$/, '编辑任务'],
  [/^\/api\/tasks\/[^/]+\/estimate$/, '修改预计总时长'],
  [/^\/api\/tasks\/[^/]+\/activate$/, '激活任务继续完成'],
  [/^\/api\/tasks\/[^/]+\/adjust$/, '调整任务截止日'],
  [/^\/api\/admin\/users\/batch-delete$/, '批量删除账号'],
  [/^\/api\/access\/add$/, '添加访问规则'],
  [/^\/api\/access\/remove$/, '移除访问规则'],
  [/^\/api\/access\/device-code$/, '生成设备授权码'],
  [/^\/api\/access\/device\/remove$/, '移除可信设备'],
  [/^\/api\/access\/remember-network$/, '记住当前网络'],
  [/^\/api\/checkins$/, '补记打卡'],
  [/^\/api\/weekly$/, '保存周报'],
  [/^\/api\/plans\/[^/]+\/void$/, '作废计划'],
  [/^\/api\/plans\/[^/]+\/delete$/, '删除计划'],
  [/^\/api\/(plans|tasks)\/[^/]+\/move$/, '调整排序'],
  [/^\/api\/tasks$/, '新建任务'],
  [/^\/api\/tasks\/[^/]+\/start$/, '开始任务'],
  [/^\/api\/tasks\/[^/]+\/pause$/, '暂停任务'],
  [/^\/api\/tasks\/[^/]+\/resume$/, '继续任务'],
  [/^\/api\/tasks\/[^/]+\/delay$/, '延期任务'],
  [/^\/api\/tasks\/[^/]+\/complete$/, '完成任务'],
  [/^\/api\/tasks\/[^/]+\/void$/, '作废任务'],
  [/^\/api\/tasks\/[^/]+\/delete$/, '删除任务'],
  [/^\/api\/tasks\/[^/]+\/reason$/, '填写未执行原因'],
  [/^\/api\/backlog$/, '新增预备计划'],
  [/^\/api\/backlog\/[^/]+\/analyze$/, '分析预备计划'],
  [/^\/api\/backlog\/[^/]+\/delete-analysis$/, '删除预备计划分析'],
  [/^\/api\/backlog\/[^/]+\/promote$/, '预备计划转计划'],
  [/^\/api\/backlog\/[^/]+\/to-task$/, '预备计划转任务'],
  [/^\/api\/backlog\/[^/]+\/drop$/, '放弃预备计划'],
  [/^\/api\/backlog\/[^/]+\/delete$/, '删除预备计划'],
  [/^\/api\/requests$/, '提交功能改进建议'],
  [/^\/api\/requests\/[^/]+\/update$/, '修改功能改进建议'],
  [/^\/api\/requests\/[^/]+\/delete$/, '删除功能改进建议'],
  [/^\/api\/requests\/[^/]+\/resolve$/, '标记建议已解决'],
  [/^\/api\/requests\/[^/]+\/activate$/, '激活功能改进建议'],
  [/^\/api\/account\/nickname$/, '修改昵称'],
  [/^\/api\/backup$/, '创建备份'],
  [/^\/api\/export$/, '导出加密备份'],
  [/^\/api\/import$/, '导入备份'],
  [/^\/api\/suggestions\/refresh$/, '刷新规划建议'],
  [/^\/api\/suggestions\/[^/]+\/accept$/, '采纳规划建议']
];
function describeAction(p) {
  for (const [re, name] of ACTION_RULES) if (re.test(p)) return name;
  return '其他操作';
}
// 这些路径已有手工审计埋点或属于只读/查询，避免重复记录。
const SKIP_AUTO_LOG = /^\/api\/(auth\/|captcha|logs\/events|ai\/status|d1\/status|admin\/|account\/delete-self|restore$)/;

  // Web 标准 Request -> 原 handle(req, res) 的适配器；统一异常兜底与安全头。
  async function handleRequest(request) {
    const res = new ResAdapter();
    const d1On = await ensureD1();
    seedDefaultWhitelist(); // 首次运行把默认白名单写入规则表，之后以界面增删为准
    let url;
    try { url = new URL(request.url); }
    catch { return new Response(JSON.stringify({ error: '请求无效' }), { status: 400, headers: { 'Content-Type': 'application/json' } }); }
    const ip = normalizeIp(request.headers.get('x-pt-ip') || '');
    const host = request.headers.get('x-pt-host') || url.host;
    // 先用 Content-Length 拒绝超大请求体，再读 text 并复核长度，避免把整个 body 读进内存后才返回 413。
    let rawBody = '';
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const declared = Number(request.headers.get('content-length') || 0);
      if (declared > MAX_BODY_BYTES) {
        audit('OVERSIZE_BODY', ip);
        applySecurityHeaders(res, true);
        send(res, 413, { error: '请求内容过大' });
        return res.toResponse();
      }
      rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        audit('OVERSIZE_BODY', ip);
        applySecurityHeaders(res, true);
        send(res, 413, { error: '请求内容过大' });
        return res.toResponse();
      }
    }
    const req = {
      url: url.pathname + url.search,
      method: request.method,
      headers: {
        host,
        origin: request.headers.get('x-pt-origin') || undefined,
        cookie: request.headers.get('cookie') || ''
      },
      socket: { remoteAddress: ip },
      _text: rawBody
    };
    try { await handle(req, res); }
    catch (err) {
      if (err?.message === 'OVERSIZE_BODY') {
        audit('OVERSIZE_BODY', ip);
        if (!res.headersSent) send(res, 413, { error: '请求内容过大' });
      } else {
        console.error('[未处理异常]', err);
        if (!res.headersSent) send(res, 500, { error: '服务器内部错误' });
      }
    }
    if (lastUid) maybeAutoBackup(lastUid);
    // 统一记录成功的写操作；认证 / 权限 / 安全事件已由 audit 单独埋点，不重复记录。
    if (['POST', 'PUT', 'DELETE'].includes(request.method)
        && res.statusCode >= 200 && res.statusCode < 300
        && url.pathname.startsWith('/api/') && !SKIP_AUTO_LOG.test(url.pathname)) {
      audit(describeAction(url.pathname), ip, `path=${url.pathname}`);
    }
    // 把本次请求的所有写语句镜像到 D1；未绑定 D1 时清空记录避免内存累积。
    if (d1On) await flushD1(db.takeWrites()); else db.clearWrites();
    if (res.headersSent && !res.headers.has('X-Content-Type-Options')) applySecurityHeaders(res, true);
    else if (res.headersSent) applySecurityHeaders(res, true);
    return res.toResponse();
  }

  return { handleRequest, weeklyBackup };
}

export class PlanStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createStore(ctx, env);
  }
  async fetch(request) { return this.store.handleRequest(request); }
  // cron 直接调 DO 方法，不经过公网 /api/*，外部无法伪造触发
  async weeklyBackup() { return this.store.weeklyBackup(); }
}
