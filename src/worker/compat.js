// 【模块：运行时兼容层】把原本地 Node 版（node:sqlite / fs / http）替换为
// Durable Object SQLite + Web 标准 Request/Response，让业务代码保持同步风格。
// 内含：SqlDb（SQL 兼容 + 写语句记录）、ResAdapter、字段级 AES-GCM 加密 Vault、
//       安全头 / Host / Origin / 限流 / 审计、建表语句、D1 同步用的表清单与 upsert 工具。
import {
	randomBytes, randomUUID, randomInt, scryptSync, timingSafeEqual,
	createCipheriv, createDecipheriv, createHash
} from 'node:crypto';
import { Buffer } from 'node:buffer';

export { randomBytes, randomUUID, randomInt, scryptSync, timingSafeEqual, createCipheriv, createDecipheriv, createHash, Buffer };

// ---------- 数据库兼容层 ----------
// 让原 node:sqlite 代码（db.prepare().get/all/run、db.exec）原样运行在同步 SQLite 上。
// pendingWrites 记录所有写语句，请求结束时由 D1 镜像层重放到 D1 数据库（权威持久层）。
export class SqlDb {
	constructor(sql) { this.sql = sql; this.pendingWrites = []; }
	record(query, args = []) { this.pendingWrites.push({ query, args }); }
	takeWrites() { const w = this.pendingWrites; this.pendingWrites = []; return w; }
	clearWrites() { this.pendingWrites = []; }
	prepare(query) {
		const sql = this.sql;
		const self = this;
		const clean = (args) => args.map((a) => (a === undefined ? null : a));
		return {
			get: (...args) => sql.exec(query, ...clean(args)).toArray()[0],
			all: (...args) => sql.exec(query, ...clean(args)).toArray(),
			run: (...args) => {
				const a = clean(args);
				sql.exec(query, ...a).toArray();
				self.record(query, a);
				return { changes: 1 };
			}
		};
	}
	exec(query) {
		// DO SQLite 自带事务：显式 BEGIN/COMMIT/ROLLBACK 会与隐式事务冲突，直接忽略。
		for (const raw of String(query).split(';')) {
			const s = raw.trim();
			if (!s) continue;
			if (/^(begin|commit|rollback|pragma\s+foreign_keys|pragma\s+wal_checkpoint|vacuum)/i.test(s)) continue;
			this.sql.exec(s).toArray();
			this.record(s, []);
		}
	}
}

// D1 镜像时需要同步的全部表（顺序按外键依赖：先 accounts/users，再业务表）。
export const DB_TABLES = [
	'kv', 'accounts', 'users', 'sessions', 'user_profiles', 'feature_requests',
	'backlog_items', 'ai_analyses', 'plans', 'tasks', 'task_steps',
	'reminders', 'logs', 'suggestions', 'snapshots', 'captchas', 'event_logs', 'password_reset_requests',
	'task_checkins', 'weekly_reports', 'access_rules', 'trusted_devices'
];

// 已存在的 D1 库不会因 CREATE TABLE IF NOT EXISTS 补出新列，需显式幂等补齐后再同步数据。
export const D1_ENSURE_COLUMNS = [
	['plans', 'sort_order', 'INTEGER NOT NULL DEFAULT 0'],
	['plans', 'start_at', 'TEXT'],
	['plans', 'color', "TEXT NOT NULL DEFAULT 'teal'"],
	['plans', 'goal_total', 'INTEGER NOT NULL DEFAULT 0'],
	['plans', 'goal_unit', 'TEXT'],
	['plans', 'completed_at', 'TEXT'],
	['tasks', 'user_id', 'TEXT'],
	['tasks', 'color', "TEXT NOT NULL DEFAULT 'teal'"],
	['sessions', 'last_seen_at', 'TEXT']
];

// 把一行数据转成 INSERT OR REPLACE 语句，用于 D1 <-> DO 双向首同步。
export function upsertSql(table, row) {
	const cols = Object.keys(row);
	return {
		query: `INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
		args: cols.map((c) => (row[c] === undefined ? null : row[c]))
	};
}

// 双向回补专用：只补对方缺少的行，绝不覆盖任何一侧已有行（旧数据保留的硬保证）。
export function insertIgnoreSql(table, row) {
	const cols = Object.keys(row);
	return {
		query: `INSERT OR IGNORE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
		args: cols.map((c) => (row[c] === undefined ? null : row[c]))
	};
}

// ---------- 响应适配器 ----------
// 原 send(res, status, body, type) 依赖 writeHead/setHeader/end，这里用同签名适配器桥接。
export class ResAdapter {
	constructor() { this.statusCode = 200; this.headers = new Headers(); this.body = null; }
	writeHead(status, headers = {}) {
		this.statusCode = status;
		for (const [k, v] of Object.entries(headers)) this.headers.set(k, v);
	}
	setHeader(k, v) { this.headers.set(k, v); }
	getHeader(k) { return this.headers.get(k); }
	appendHeader(k, v) { this.headers.append(k, v); }
	removeHeader(k) { this.headers.delete(k); }
	end(data) { this.body = data ?? ''; }
	get headersSent() { return this.body !== null; }
	toResponse() { return new Response(this.body, { status: this.statusCode, headers: this.headers }); }
}

// ---------- 加密（与本地版同格式，主密钥存 DO 内 kv 表） ----------
const PREFIX = 'enc:v1:';
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url');
// Workers 单次请求 CPU 时间有限：N=1024 约 3ms，配合随机盐、密码长度策略、
// 登录失败锁定与限流，足以覆盖本地/个人应用场景。
const KDF_COST = { N: 1024, r: 8, p: 1 };
const derive = (password, s) => scryptSync(String(password), s, 32, KDF_COST);

export function createVault(db) {
	db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
	let row = db.prepare("SELECT v FROM kv WHERE k = 'master'").get();
	let masterKey;
	if (row?.v) masterKey = unb64(row.v);
	else {
		masterKey = randomBytes(32);
		db.prepare("INSERT INTO kv (k, v) VALUES ('master', ?)").run(b64(masterKey));
	}
	function enc(value) {
		if (value === null || value === undefined || value === '') return value;
		const s = String(value);
		if (s.startsWith(PREFIX)) return s;
		const iv = randomBytes(12);
		const c = createCipheriv('aes-256-gcm', masterKey, iv);
		const out = Buffer.concat([c.update(s, 'utf8'), c.final()]);
		return `${PREFIX}${b64(iv)}.${b64(c.getAuthTag())}.${b64(out)}`;
	}
	function dec(value) {
		if (value === null || value === undefined) return value;
		const s = String(value);
		if (!s.startsWith(PREFIX)) return s;
		try {
			const [iv, tag, out] = s.slice(PREFIX.length).split('.');
			const d = createDecipheriv('aes-256-gcm', masterKey, unb64(iv));
			d.setAuthTag(unb64(tag));
			return Buffer.concat([d.update(unb64(out)), d.final()]).toString('utf8');
		} catch { return '[无法解密，请在正确解锁后查看]'; }
	}
	function encryptBlob(plaintext, password) {
		if (!password || String(password).length < 6) throw new Error('备份密码至少 6 位');
		const s = randomBytes(16);
		const key = derive(password, s);
		const iv = randomBytes(12);
		const c = createCipheriv('aes-256-gcm', key, iv);
		const cipher = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
		return { magic: 'PLANTIMER1', version: 1, salt: b64(s), iv: b64(iv), tag: b64(c.getAuthTag()), cipher: b64(cipher) };
	}
	function decryptBlob(blob, password) {
		if (!blob || blob.magic !== 'PLANTIMER1') throw new Error('不是有效的计划台备份文件');
		if (!password) throw new Error('请输入备份密码');
		try {
			const key = derive(password, unb64(blob.salt));
			const d = createDecipheriv('aes-256-gcm', key, unb64(blob.iv));
			d.setAuthTag(unb64(blob.tag));
			return Buffer.concat([d.update(unb64(blob.cipher)), d.final()]).toString('utf8');
		} catch { throw new Error('备份密码不正确或文件已损坏'); }
	}
	return { enc, dec, encryptBlob, decryptBlob, status: () => ({ mode: 'plain', locked: false, hasPassword: true }) };
}

// ---------- 安全头 / Host / Origin / 限流 / 审计 ----------
export function normalizeIp(addr = '') { return String(addr || '').replace(/^::ffff:/, '').toLowerCase(); }
export function isLoopback(ip) { return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost'; }

export function applySecurityHeaders(res, api = false) {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=(), usb=()');
	res.setHeader('Content-Security-Policy', [
		"default-src 'self'", "script-src 'self' 'sha256-FaPU9WoUXHuc1BTsFExa32ArKYKBwMRerUYans74iq4=' 'sha256-YTiD/EWQRvvAY1bfADbNDVYCAxMU3lzajSOVs8d3b4I='", "style-src 'self'", "img-src 'self' data:",
		"connect-src 'self'", "font-src 'self' data:", "object-src 'none'", "base-uri 'self'",
		"form-action 'self'", "frame-ancestors 'none'"
	].join('; '));
	if (api) res.setHeader('Cache-Control', 'no-store');
	res.removeHeader?.('X-Powered-By');
}

const bareHost = (h) => {
	const v = String(h || '').toLowerCase().trim();
	if (v.startsWith('[')) return v.slice(0, v.indexOf(']') + 1);
	return v.split(':')[0];
};

// 云端版主机策略：Cloudflare 边缘只会把「已绑定到该 Worker」的域名路由进来，
// 因此默认信任请求 Host（自定义域名即可直接使用，不再需要额外配置）；
// 显式设置 ALLOWED_HOSTS 时切换为严格白名单模式。两种模式都拒绝畸形 Host。
export function createHostGate(env) {
	const allowed = new Set(['localhost', '127.0.0.1', '::1']);
	const explicit = String(env?.ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
	for (const h of explicit) allowed.add(h);
	const strict = explicit.length > 0;
	const validHost = (h) => /^[a-z0-9.:\[\]-]+$/i.test(h) && h.length <= 253 && !h.includes('..') && !/\s/.test(h);
	return {
		allowed,
		strict,
		hostOk(header) {
			const h = bareHost(header);
			if (!h || !validHost(h)) return false;
			return strict ? (allowed.has(h) || h.endsWith('.workers.dev')) : true;
		},
		originOk(origin, hostHeader) {
			if (!origin) return true; // 无 Origin 的非浏览器客户端放行
			try {
				const u = new URL(String(origin));
				const host = u.hostname.toLowerCase();
				const reqHost = bareHost(hostHeader);
				// 同源优先；显式配置的域名也允许
				return host === reqHost || (allowed.has(host) && host !== 'localhost' && host !== '127.0.0.1');
			} catch { return false; }
		}
	};
}

export function createLimiter({ windowMs, max, label }) {
	const hits = new Map();
	let lastSweep = 0;
	function sweep(now) {
		if (now - lastSweep < 30000) return;
		lastSweep = now;
		for (const [k, arr] of hits) {
			const fresh = arr.filter((t) => now - t < windowMs);
			if (fresh.length) hits.set(k, fresh); else hits.delete(k);
		}
	}
	return {
		label,
		check(key, n = 1) {
			const now = Date.now();
			sweep(now);
			const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
			if (arr.length + n > max) {
				hits.set(key, arr);
				return { ok: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
			}
			for (let i = 0; i < n; i++) arr.push(now);
			hits.set(key, arr);
			return { ok: true, remaining: max - arr.length };
		},
		clear(key) { hits.delete(key); },
		count(key) { return (hits.get(key) || []).filter((t) => Date.now() - t < windowMs).length; }
	};
}

// 审计同时写入 Workers 日志与 event_logs 表；查询接口只暴露本账号（管理员可选全部）。
// 高频安全噪音只进日志不落库，避免限流触发时把日志表刷爆并放大 D1 写入量。
const LOGIN_EVENTS = new Set(['REGISTER', 'LOGIN_OK', 'LOGIN_FAIL', 'LOCKED', 'LOGOUT', 'PASSWORD_CHANGE', 'ADMIN_RESET_PWD', 'RESET_REQUEST']);
const SKIP_PERSIST = new Set(['RATE_LIMIT', 'BAD_HOST', 'BAD_ORIGIN', 'OVERSIZE_BODY', 'FORBIDDEN_OPS']);
export function createAudit(db) {
	const noisy = new Set(['LOGIN_FAIL', 'RATE_LIMIT', 'BAD_HOST', 'BAD_ORIGIN', 'LOCKED', 'OVERSIZE_BODY']);
	let context = { userId: null, username: null };
	let writeCount = 0;
	function setAuditContext(c) { context = c || { userId: null, username: null }; }
	function audit(event, ip, detail = '') {
		const line = `${new Date().toISOString()} [${event}] ip=${String(ip || '').slice(0, 64)} ${String(detail).slice(0, 240)}`;
		if (noisy.has(event)) console.warn('[安全]', line);
		else console.log('[审计]', line);
		if (SKIP_PERSIST.has(event)) return;
		try {
			db.prepare('INSERT INTO event_logs (id, user_id, username, category, event, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
				.run(randomUUID(), context.userId, context.username,
					LOGIN_EVENTS.has(event) ? 'login' : 'operation',
					String(event).slice(0, 64), String(detail).slice(0, 240), String(ip || '').slice(0, 64));
			// 每 200 条清理一次 90 天前的记录，避免日志表无限增长拖慢查询与 D1 同步。
			if (++writeCount % 200 === 0) {
				db.prepare("DELETE FROM event_logs WHERE created_at < datetime('now', '-90 day')").run();
			}
		} catch (e) { /* 日志写入失败不影响主流程 */ }
	}
	return { audit, setAuditContext };
}

export function publicError(err, fallback) {
	console.error('[内部错误]', err?.stack || err?.message || String(err));
	return fallback;
}

// ---------- 建表语句（Workers 不能读本地文件） ----------
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT,
  user_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT, name TEXT NOT NULL DEFAULT '我',
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
  quiet_hours_end TEXT NOT NULL DEFAULT '08:00', max_daily_focus INTEGER NOT NULL DEFAULT 3,
  default_estimate INTEGER NOT NULL DEFAULT 25, energy_peaks TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at TEXT NOT NULL,
  last_seen_at TEXT
);
-- 账号扩展属性：昵称、角色（管理员权限）、最近登录时间。与 accounts 解耦，避免改动凭证表结构。
CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY, nickname TEXT, role TEXT NOT NULL DEFAULT 'user',
  last_login_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 功能改进 / bug 建议：所有人可见，提交人可编辑，超级账号可标记已解决。
CREATE TABLE IF NOT EXISTS feature_requests (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, author TEXT NOT NULL,
  description TEXT NOT NULL, expected TEXT, status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), resolved_at TEXT, resolved_by TEXT
);
CREATE TABLE IF NOT EXISTS backlog_items (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
  urgency TEXT NOT NULL DEFAULT 'not_urgent_important'
    CHECK (urgency IN ('urgent_important', 'urgent_not_important', 'not_urgent_important', 'not_urgent_not_important')),
  priority TEXT NOT NULL DEFAULT 'normal', notes TEXT, desired_outcome TEXT,
  status TEXT NOT NULL DEFAULT 'idea' CHECK (status IN ('idea', 'analyzed', 'promoted', 'dropped')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ai_analyses (
  id TEXT PRIMARY KEY, backlog_id TEXT NOT NULL REFERENCES backlog_items(id),
  provider TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('day', 'week', 'month')), title TEXT NOT NULL,
  target_date TEXT NOT NULL, start_at TEXT, parent_id TEXT REFERENCES plans(id),
  source_backlog_id TEXT REFERENCES backlog_items(id), priority TEXT NOT NULL DEFAULT 'normal',
  sort_order INTEGER NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT 'teal', goal_total INTEGER NOT NULL DEFAULT 0, goal_unit TEXT,
  completed_at TEXT,
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), user_id TEXT,
  parent_task_id TEXT REFERENCES tasks(id), source_backlog_id TEXT REFERENCES backlog_items(id),
  title TEXT NOT NULL, first_step TEXT, priority TEXT NOT NULL DEFAULT 'normal',
  estimate_minutes INTEGER NOT NULL DEFAULT 25, scheduled_at TEXT, due_at TEXT, adjusted_due_at TEXT,
  status TEXT NOT NULL DEFAULT 'todo', actual_focus_sec INTEGER NOT NULL DEFAULT 0,
  run_started_at TEXT, run_active_since TEXT, paused_sec INTEGER NOT NULL DEFAULT 0,
  pause_count INTEGER NOT NULL DEFAULT 0, delay_count INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), completed_at TEXT,
  color TEXT NOT NULL DEFAULT 'teal'
);
-- 任务多步拆解：默认只填第一步，展开后可添加更多步骤。
CREATE TABLE IF NOT EXISTS task_steps (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_no INTEGER NOT NULL, content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), stage TEXT NOT NULL,
  offset_minutes INTEGER NOT NULL, trigger_at TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'in_app',
  status TEXT NOT NULL DEFAULT 'scheduled', snooze_count INTEGER NOT NULL DEFAULT 0, sent_at TEXT
);
CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), event_type TEXT NOT NULL,
  reason TEXT, payload TEXT, occurred_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS suggestions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT REFERENCES tasks(id),
  kind TEXT NOT NULL, content TEXT NOT NULL, reason TEXT NOT NULL,
  estimated_minutes INTEGER, confidence REAL NOT NULL DEFAULT 0.8,
  accepted INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS snapshots (
  name TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS captchas (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0
);
-- 账号维度审计日志：登录日志（login）与操作日志（operation），与任务事件表 logs 分开。
CREATE TABLE IF NOT EXISTS event_logs (
  id TEXT PRIMARY KEY, user_id TEXT, username TEXT,
  category TEXT NOT NULL CHECK (category IN ('login', 'operation')),
  event TEXT NOT NULL, detail TEXT, ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 忘记密码：未登录用户提交重置请求，管理员在用户管理模块查看后再执行重置。
CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, username TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'handled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  handled_at TEXT, handled_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_reset_req_status ON password_reset_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_event_logs_user ON event_logs(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_event_logs_cat ON event_logs(category, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_plan ON tasks(plan_id, status);
-- 闭环目标打卡流水：一天可记录多次，支持补记最近 6 天；day 是真实发生日期（北京时间），
-- 补记带 is_makeup 标记，并按真实日期参与连续天数与完成日推算。
CREATE TABLE IF NOT EXISTS task_checkins (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT NOT NULL,
  day TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 0,
  is_makeup INTEGER NOT NULL DEFAULT 0, note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_checkins_user_day ON task_checkins(user_id, day);
-- 周报四栏：按周一日期存，一人一周一条，可查看与回写历史周。
CREATE TABLE IF NOT EXISTS weekly_reports (
  user_id TEXT NOT NULL, week_start TEXT NOT NULL,
  keep_text TEXT, problem_text TEXT, try_text TEXT, next_text TEXT,
  updated_at TEXT, PRIMARY KEY (user_id, week_start)
);
-- v23 访问权限：全局 IP 白名单 / 黑名单规则（不按账号隔离，随 D1 双向回补）。
CREATE TABLE IF NOT EXISTS access_rules (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ip TEXT NOT NULL, note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_rules_unique ON access_rules(kind, ip);
-- v24 可信设备：长期设备令牌只存 SHA-256 指纹，支持动态公网 IP 下免重复授权访问。
CREATE TABLE IF NOT EXISTS trusted_devices (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  label TEXT, last_ip TEXT, last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_scheduled ON tasks(scheduled_at);
CREATE INDEX IF NOT EXISTS idx_reminders_trigger ON reminders(trigger_at, status);
CREATE INDEX IF NOT EXISTS idx_logs_task ON logs(task_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_plans_user ON plans(user_id, status);
CREATE INDEX IF NOT EXISTS idx_backlog_user ON backlog_items(user_id, status);
CREATE INDEX IF NOT EXISTS idx_snapshots_user ON snapshots(user_id, created_at);
-- v24.1 写语句日志：持久化 DO 的 INSERT/UPDATE/DELETE，冷启动与周期回补前按序重放到 D1，
-- 确保删除操作不会被 INSERT OR IGNORE 的双向补齐复活（白名单移除、测试账号清理的根因修复）。
CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '[]',
  applied INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sync_log_pending ON sync_log(applied, id);
`;
