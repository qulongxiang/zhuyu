// 【模块：前端主逻辑】启动态 / 认证三视图（登录·注册·忘记密码）、个人中心内嵌视图、
// 今天要处理置顶区 / 目标进度看板 / 近 7 天打卡矩阵、计划与任务排序移动多步、执行台计时、
// 提醒、预备池转正、用户管理、功能改进、日志、备份。
// 架构遵循单向调用链：数据层（api/bootstrap）→ 计算层（todayBuckets 等）→ 渲染层，
// 所有渲染函数互不调用，统一由 load() 按固定顺序调度，避免循环递归。
// 所有数据经同源 /api/* 读取；能力探测让同一套前端也能运行在精简版本地服务上。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (v) => String(v).padStart(2, '0');
const fmtDur = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
};
const clockOf = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
// 时间统一按北京时间（Asia/Shanghai）展示：后端存 UTC（ISO 带 Z，或 SQLite datetime('now') 无时区），
// 前端一律换算，避免日志 / 登录时间与实际北京时间差 8 小时。
const CN_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
});
const fmtTime = (iso) => {
  if (!iso) return '—';
  let s = String(iso).trim();
  // 无时区标记来自 SQLite datetime('now')，基准为 UTC，补 Z 后交由 Intl 换算北京时间
  if (!/([Zz]|[+-]\d{2}:?\d{2})$/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 16);
  const parts = {};
  for (const x of CN_FMT.formatToParts(d)) parts[x.type] = x.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
};
// 计划时间段用 datetime-local 存储；列表只需要「截止日期」，取日期部分即可（兼容旧数据 YYYY-MM-DD）。
const dateOnly = (v) => String(v ?? '').slice(0, 10);
// v23：空值或未知色 = 无配色；色块只在已选配色时出现
const COLOR_KEYS = new Set(['teal', 'blue', 'amber', 'rose', 'violet', 'slate']);
const toneClass = (v) => COLOR_KEYS.has(v) ? `tone-${v}` : '';
const colorDot = (v) => COLOR_KEYS.has(v) ? `<span class="color-dot c-${esc(v)}"></span>` : '';
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

let state = { plans: [], standaloneTasks: [], suggestions: [], backlog: [], account: {}, reminders: [], users: [], requests: [], resetRequests: [], access: null };
let caps = { requests: false, admin: false, logs: false, resetReq: false, super: false };
let currentTaskId = null;
let summaryCache = {};
let authMode = 'login';
let editingPlanId = null, editingTaskId = null;

// 点击即时反馈：capture 阶段先给按钮处理态，请求返回或 1.2 秒兜底后恢复
let apiPending = 0;
function clearBusy() {
  document.querySelectorAll('button.is-busy').forEach((b) => { clearTimeout(b._busyTimer); b.classList.remove('is-busy'); });
}
document.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  const b = e.target.closest('button');
  if (!b || b.disabled || b.classList.contains('is-busy') || b.classList.contains('collapse-toggle')) return;
  b.classList.add('is-busy');
  clearTimeout(b._busyTimer);
  b._busyTimer = setTimeout(() => b.classList.remove('is-busy'), 1200);
}, true);
// 写操作成功后自动刷新日志，合并 120ms 内的多次触发，避免日志列表"操作了却不更新"
let logRefreshTimer = null;
function scheduleLogRefresh() {
  if (!caps.logs) return;
  clearTimeout(logRefreshTimer);
  logRefreshTimer = setTimeout(() => loadLogs(), 120);
}
// 全局遮罩：所有写操作 / 提交期间显示，返回即隐藏；并发请求按计数收敛。
let maskCount = 0;
function showMask(text = '处理中…') {
  maskCount++;
  const m = $('globalMask');
  if (m) { $('maskText').textContent = text; m.hidden = false; }
}
function hideMask() { maskCount = Math.max(0, maskCount - 1); if (!maskCount) { const m = $('globalMask'); if (m) m.hidden = true; } }
// 统一请求：超时保护 + 401 自动回到登录态，避免请求挂起时界面"卡住没反应"
async function api(path, method = 'GET', body, timeoutMs = 30000) {
  apiPending++;
  if (method !== 'GET') showMask('处理中…');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    try {
      res = await fetch(path, {
        method, headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal
      });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '请求超时，请稍后重试' : '网络连接失败，请稍后重试');
    } finally { clearTimeout(timer); }
    let data;
    try { data = await res.json(); } catch { data = { error: res.statusText }; }
    if (!res.ok) {
      if ((res.status === 401 || res.status === 423) && data.needLogin) showAuth('登录已失效，请重新登录');
      const err = new Error(data.error || '请求失败');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    if (method !== 'GET') scheduleLogRefresh();
    return data;
  } finally {
    apiPending--;
    if (method !== 'GET') hideMask();
    if (apiPending === 0) clearBusy();
  }
}
// 5 小时无任何操作：主动退出并回到登录页，与服务端会话空闲上限一致
const IDLE_LIMIT_MS = 5 * 60 * 60 * 1000;
let lastActiveAt = Date.now();
['pointerdown', 'keydown', 'input', 'scroll', 'wheel'].forEach((ev) =>
  document.addEventListener(ev, () => { lastActiveAt = Date.now(); }, { passive: true }));
setInterval(() => {
  if ($('appMain').hidden || Date.now() - lastActiveAt < IDLE_LIMIT_MS) return;
  lastActiveAt = Date.now();
  api('/api/auth/logout', 'POST', {}).catch(() => {});
  showAuth('已 5 小时未操作，请重新登录');
}, 15000);
// 写操作按钮：立即禁用并显示进行中，杜绝等待期重复点击造成重复提交
async function withLoading(btn, label, fn) {
  const original = btn.textContent;
  btn.disabled = true; btn.textContent = label;
  try { return await fn(); }
  finally { btn.disabled = false; btn.textContent = original; }
}
// 只探测接口是否存在（404/405 视为精简版不支持），不把 401/403 当成能力缺失
async function probe(path) {
  try { const r = await fetch(path); return r.status !== 404 && r.status !== 405; }
  catch { return false; }
}

const allTasks = () => [...state.plans.flatMap((p) => p.tasks || []), ...(state.standaloneTasks || [])];
const taskById = (id) => allTasks().find((t) => t.id === id);
const planOf = (id) => state.plans.find((p) => p.id === id);
const typeName = { day: '每日', week: '每周', month: '每月' };
const statusName = { todo: '待开始', doing: '执行中', done: '已完成', skipped: '未完成', voided: '已作废' };
const priorityName = { high: '高', normal: '普通', low: '低' };
const priorityRank = { high: 0, normal: 1, low: 2 };
const backlogMap = () => Object.fromEntries((state.backlog || []).map((b) => [b.id, b.title]));
// 默认「按优先级」；同优先级内按截止时间由近到远，未设截止日排最后
// 按截止时间：越接近当前时间（含已逾期）越排在上面；无截止日的排最后，避免抖动用 id 兜底。
const byDueDate = (arr) => [...arr].sort((a, b) => {
  const da = dateOnly(a.target_date || a.due_at || a.adjusted_due_at || '');
  const db = dateOnly(b.target_date || b.due_at || b.adjusted_due_at || '');
  const na = da ? Date.parse(da + 'T00:00:00Z') : Infinity;
  const nb = db ? Date.parse(db + 'T00:00:00Z') : Infinity;
  return (na - nb) || (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1) || String(a.id).localeCompare(String(b.id));
});
const sortByChoice = (arr, choice) => choice === 'priority'
  ? byDueDate(arr).sort((a, b) => (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1))
  : choice === 'due' ? byDueDate(arr) : byRecent(arr);

function focusSec(t) {
  let s = t.actual_focus_sec || 0;
  if (t.run_active_since) s += Math.max(0, (Date.now() - Date.parse(t.run_active_since)) / 1000);
  return Math.floor(s);
}
function gentleSummaryLocal(t) {
  const planned = t.estimate_minutes * 60;
  const focus = t.actual_focus_sec || 0;
  const due = t.due_at ? Date.parse(t.due_at) : Date.parse(t.run_started_at) + planned * 1000;
  const finish = t.completed_at ? Date.parse(t.completed_at) : Date.now();
  const diffMin = Math.round((finish - due) / 60000);
  const parts = [`「${t.title}」原计划 ${fmtDur(planned)}，你专注了 ${fmtDur(focus)}`];
  if (t.pause_count > 0) parts.push(`，中间暂停了 ${t.pause_count} 次（约 ${fmtDur(t.paused_sec || 0)}）`);
  if (t.delay_count > 0) parts.push(`，把计划往后挪了 ${t.delay_count} 次`);
  parts.push(`。${clockOf(t.completed_at || new Date().toISOString())} 完成`);
  if (diffMin <= 0) parts.push('，和最初的安排刚刚好。');
  else if (diffMin <= 10) parts.push(`，比原计划多花了 ${diffMin} 分钟——中途有事很正常，能回来接着做完就很好。`);
  else if (t.pause_count >= 3 || t.delay_count >= 2) parts.push(`，比原计划多花了 ${diffMin} 分钟。看来原来的安排有点紧，下次我们可以把它拆成两个更小的步骤。`);
  else parts.push(`，比原计划多花了 ${diffMin} 分钟。每一步都有记录，下次预估会更准。`);
  return parts.join('');
}
function priorityTag(p) {
  const v = p || 'normal';
  return `<span class="pri ${v === 'high' ? 'pri-high' : v === 'low' ? 'pri-low' : 'pri-normal'}">${priorityName[v] || '普通'}</span>`;
}
function providerLabel(p) {
  return { openai: '大模型建议', local: '本地规则建议', 'local-rules': '本地规则建议', 'local-fallback': '模型输出不完整，已按本地规则补齐' }[p] || String(p || '本地规则建议');
}
// 长文本单元格：超过 160 字先折叠，点击展开；折行不撑破表格，Markdown 符号原样保留
function longCell(text) {
  const s = String(text ?? '');
  if (!s) return '<span class="muted">—</span>';
  if (s.length <= 160) return `<span class="long-text">${esc(s)}</span>`;
  const short = s.slice(0, 160);
  return `<span class="long-text" data-long-short>${esc(short)}…</span><span class="long-text" data-long-full hidden>${esc(s)}</span><button class="long-toggle" data-long-toggle>展开全文（${s.length} 字）</button>`;
}
function bindLongToggles(root) {
  root.querySelectorAll('button[data-long-toggle]').forEach((btn) => {
    btn.onclick = () => {
      const td = btn.closest('td');
      const short = td.querySelector('[data-long-short]');
      const full = td.querySelector('[data-long-full]');
      const open = full.hidden;
      full.hidden = !open; short.hidden = open;
      btn.textContent = open ? '收起' : `展开全文（${full.textContent.length} 字）`;
    };
  });
}

// ---------- 统一居中询问 / 提示弹窗（替代原生 confirm / alert / prompt） ----------
let uiModalResolve = null;
function closeUiModal(value) {
  const m = $('uiModal');
  if (m) m.hidden = true;
  document.removeEventListener('keydown', uiModalKey);
  if (uiModalResolve) { const r = uiModalResolve; uiModalResolve = null; r(value); }
}
function uiModalKey(e) {
  if (e.key === 'Escape') { closeUiModal(null); return; }
  if (e.key === 'Enter' && !$('uiModalInput').hidden) { e.preventDefault(); $('uiModalOk').click(); }
}
function openUiModal(opt) {
  return new Promise((resolve) => {
    if (uiModalResolve) closeUiModal(null);
    uiModalResolve = resolve;
    $('uiModalTitle').textContent = opt.title;
    $('uiModalText').textContent = opt.text;
    $('uiModalIco').textContent = opt.ico || (opt.input ? '✎' : '?');
    $('uiModalIco').className = 'modal-ico' + (opt.danger ? ' danger' : '');
    const inp = $('uiModalInput');
    inp.hidden = !opt.input;
    inp.type = opt.input?.type === 'date' ? 'date' : 'text';
    inp.value = opt.input?.value != null ? String(opt.input.value) : '';
    inp.placeholder = opt.input?.placeholder || '';
    $('uiModalErr').hidden = true;
    $('uiModalCancel').hidden = opt.cancelText === '';
    $('uiModalCancel').textContent = opt.cancelText || '取消';
    $('uiModalOk').textContent = opt.okText || '确定';
    $('uiModalOk').className = opt.danger ? 'danger' : 'primary';
    $('uiModal').hidden = false;
    document.addEventListener('keydown', uiModalKey);
    $('uiModalOk').onclick = () => {
      if (opt.input) {
        const v = inp.value.trim();
        if (opt.input.validate && !opt.input.validate(v)) {
          $('uiModalErr').textContent = opt.input.error || '输入格式不正确';
          $('uiModalErr').hidden = false;
          return;
        }
        closeUiModal(v || null);
      } else closeUiModal(true);
    };
    $('uiModalCancel').onclick = () => closeUiModal(opt.input ? null : false);
    $('uiModal').onclick = (e) => { if (e.target === $('uiModal')) closeUiModal(opt.input ? null : false); };
    setTimeout(() => { try { (opt.input ? inp : $('uiModalOk')).focus(); } catch { /* 忽略焦点异常 */ } }, 30);
  });
}
const uiConfirm = (text, opt = {}) => openUiModal({
  title: opt.title || '确认操作', text, okText: opt.okText || '确定', danger: opt.danger, ico: opt.ico
});
const uiAlert = (text, opt = {}) => openUiModal({
  title: opt.title || '提示', text, okText: opt.okText || '知道了', cancelText: '', ico: opt.ico || '✓'
});
const uiPrompt = (text, value, opt = {}) => openUiModal({
  title: opt.title || '请输入', text,
  input: { value, type: opt.type, placeholder: opt.placeholder, validate: opt.validate, error: opt.error },
  okText: opt.okText || '确定'
});

// ---------- 列表通用规则：默认 10 条分页 + 默认按最新时间排序 ----------
const PAGE_SIZE = 10;
const pageState = Object.create(null);
// 后端字段兼有 camelCase 与 snake_case；无时区的时间按 UTC 处理，只用于排序不改变展示口径。
const TIME_KEYS = ['created_at', 'createdAt', 'updated_at', 'updatedAt', 'occurred_at', 'occurredAt',
  'lastLoginAt', 'completed_at', 'completedAt', 'target_date', 'due_at', 'start_at', 'week_start', 'handledAt'];
function timeOf(x) {
  for (const k of TIME_KEYS) {
    const v = x?.[k];
    if (!v) continue;
    let s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T00:00:00Z');
    if (!/([Zz]|[+-]\d{2}:?\d{2})$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const n = Date.parse(s);
    if (!Number.isNaN(n)) return n;
  }
  return 0;
}
// 稳定倒序：时间相同保持原顺序，避免排序抖动
function byRecent(arr) {
  return (arr || []).map((x, i) => ({ x, i, t: timeOf(x) }))
    .sort((a, b) => (b.t - a.t) || (a.i - b.i)).map((o) => o.x);
}
function pageSlice(key, arr) {
  const pages = Math.max(1, Math.ceil(arr.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, pageState[key] || 1), pages);
  pageState[key] = page;
  const info = { page, pages, total: arr.length };
  pageState[key + ':info'] = info;
  return { ...info, items: arr.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) };
}
// anchor 为分页条插入位置（表格传 .table-wrap，普通列表传容器本身）
function pagerUI(key, anchor, rerender, noun = '条') {
  if (!anchor) return;
  let el = $('pager-' + key);
  if (!el) {
    el = document.createElement('div');
    el.className = 'pager'; el.id = 'pager-' + key;
    anchor.after(el);
  }
  // 执行台：翻页信息放在虚线之上（虚线改为分页条下边框）
  el.classList.toggle('pager-above', key === 'exec');
  const info = pageState[key + ':info'] || { page: 1, pages: 1, total: 0 };
  el.hidden = false;
  const p = info.page, last = Math.max(1, info.pages);
  const nums = [];
  const from = Math.max(1, Math.min(p - 2, last - 4));
  for (let i = from; i < Math.min(last, from + 4) + 1; i++) nums.push(i);
  el.innerHTML = `<span class="pager-info">共 ${info.total} ${noun} · 每页 ${PAGE_SIZE} ${noun} · 第 ${p}/${last} 页</span>
    <span class="pager-btns">
      <button type="button" data-pg="1" ${p === 1 ? 'disabled' : ''}>首页</button>
      <button type="button" data-pg="${p - 1}" ${p === 1 ? 'disabled' : ''}>上一页</button>
      ${nums.map((n) => `<button type="button" data-pg="${n}" class="${n === p ? 'cur' : ''}">${n}</button>`).join('')}
      <button type="button" data-pg="${p + 1}" ${p === last ? 'disabled' : ''}>下一页</button>
      <button type="button" data-pg="${last}" ${p === last ? 'disabled' : ''}>末页</button>
    </span>`;
  el.querySelectorAll('button[data-pg]').forEach((b) => {
    // 翻页只重排内存数据并渲染，绝不重新发起网络请求：避免网络抖动时误报「网络连接失败」
    b.onclick = () => { pageState[key] = Number(b.dataset.pg); rerender(); };
  });
}
// ---------- 模块内状态菜单：同类数据按待完成/已完成/已作废等分组，默认展示待完成 ----------
const tabState = { exec: 'active', plans: 'todo', tasks: 'todo', backlog: 'pending', requests: 'open', security: 'export' };
const TAB_RENDER = {
  exec: () => renderExecTaskList(), plans: () => renderPlans(), tasks: () => renderTaskList(),
  backlog: () => renderBacklog(), requests: () => renderRequests(), security: () => applySecurityTab(true)
};
function bindSubTabs() {
  document.querySelectorAll('button[data-subtab]').forEach((b) => {
    b.onclick = () => {
      const key = b.dataset.subtab;
      tabState[key] = b.dataset.val;
      document.querySelectorAll(`button[data-subtab="${key}"]`).forEach((x) => x.classList.toggle('active', x === b));
      const fn = TAB_RENDER[key];
      if (fn) fn();
    };
  });
}
function refreshTabCounts(counts) {
  for (const [id, n] of Object.entries(counts)) { const el = $(id); if (el) el.textContent = String(n); }
}
function applySecurityTab(withLoad) {
  document.querySelectorAll('.sec-pane').forEach((el) => { el.hidden = el.dataset.sec !== tabState.security; });
  if (withLoad && tabState.security === 'access' && caps.super) loadAccess();
  if (withLoad && tabState.security === 'auto' && caps.super) loadBackups();
}
const dateInputOpt = (label) => ({
  title: label, type: 'date', okText: '保存',
  validate: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v), error: '日期格式应为 YYYY-MM-DD'
});

// ---------- 计算层：今天要处理 / 截止倒计时 / 近 7 天打卡 ----------
// 无时区的 datetime-local 按浏览器本地时间解析；带 Z 或 ±HH:MM 的按绝对时刻解析。
function parseLocalIso(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const norm = s.includes(' ') ? s.replace(' ', 'T') : s;
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? ms : null;
}
function dayStartMs(offset = 0) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  return d.getTime() + offset * 86400000;
}
// 按日历日算差值：昨天 = -1、今天 = 0、后天 = 2，避免按 24 小时向上取整把逾期算成今天
function calendarDayDiff(ms) {
  const d = new Date(ms); d.setHours(0, 0, 0, 0);
  return Math.round((d.getTime() - dayStartMs(0)) / 86400000);
}
// 逾期的不丢弃、自动顺延到今天；今天 / 未来 3 天内 / 未设时间分层聚合。
function todayBuckets() {
  const start = dayStartMs(0), todayEnd = dayStartMs(1), soonEnd = dayStartMs(4);
  const overdue = [], today = [], soon = [], anytime = [];
  for (const t of allTasks()) {
    if (['voided', 'done', 'skipped'].includes(t.status)) continue;
    const due = parseLocalIso(t.adjusted_due_at || t.due_at || t.scheduled_at);
    if (due == null) { anytime.push({ t, kind: 'anytime', due: null }); continue; }
    if (due < start) overdue.push({ t, kind: 'overdue', due });
    else if (due < todayEnd) today.push({ t, kind: 'today', due });
    else if (due < soonEnd) soon.push({ t, kind: 'soon', due });
  }
  const byDue = (a, b) => (a.due ?? Infinity) - (b.due ?? Infinity);
  return { overdue: overdue.sort(byDue), today: today.sort(byDue), soon: soon.sort(byDue), anytime };
}

// ---------- 渲染：闭环「今天要处理」行动区 ----------
// 数据来自后端计算层 state.todayCards：按逾期优先 → 截止日最近 → 优先级排序，昨日漏打卡以黄卡解释休息日、红卡解释滚入今日，
// 逾期显示天数并给「立即完成 / 调整计划」两个出口；补记最近 6 天带「补」标、按真实日期参与推算。
// ---------- 渲染：闭环「今天要处理」行动区 ----------
// 只显示逾期未处理与今天截止的任务；临近任务（截止日距今 <=2 天）收进隐藏菜单。
// 逾期项提供「补卡」：填写完成日期与用时，确认后与正常完成一致，但打卡写「补」标。
function todayRowHtml(c, i, pg, maxDay, minDay) {
  const tone = c.tone === 'rest' ? 'rest' : c.tone === 'roll' ? 'roll' : c.overdue > 0 ? 'overdue' : 'today';
  const gap = Math.round((Date.parse(c.due + 'T00:00:00Z') - Date.parse(maxDay + 'T00:00:00Z')) / 86400000);
  const dday = c.overdue > 0 ? `逾期 ${c.overdue} 天` : gap === 0 ? '今天截止' : `还有 ${gap} 天`;
  const unit = c.goalUnit || '件';
  return `<div class="today-row ${tone} ${toneClass(c.color)} ${c.pinned ? 'pinned' : ''}" data-task="${esc(c.taskId)}">
      <span class="today-no">${String((pg.page - 1) * PAGE_SIZE + i + 1).padStart(2, '0')}</span>
      <div class="today-main">
        <div class="today-title">${colorDot(c.color)}${priorityTag(c.priority)}<span>${esc(c.title)}</span>${c.pinned ? `<span class="pin-tag">${c.tone === 'rest' ? '昨日漏打卡' : '滚入今日'}</span>` : ''}</div>
        <div class="today-meta">
          <span>${esc(c.planTitle)}</span><span>截止 ${esc(c.due)}</span><span class="dday">${esc(dday)}</span>
          <span>连续 ${c.streak} 天</span>
          ${c.restUsed ? '<span class="rest-tip">本周休息日已自动使用，连续天数不中断</span>' : ''}
        </div>
      </div>
      <div class="today-acts">
        <button type="button" data-today-go="${esc(c.taskId)}">去执行</button>
        <button type="button" data-today-done="${esc(c.taskId)}">立即完成</button>
        ${c.overdue > 0 ? `<button type="button" data-today-makeup="${esc(c.taskId)}">补卡</button>` : ''}
      </div>
      <div class="go-box" hidden>
        <div class="go-title">本次完成（<span class="go-unit">${esc(unit)}</span>）</div>
        <div class="go-fields">
          <label>完成量 <input type="number" class="go-amount" min="1" max="9999" value="1" /></label>
          <label>用时（分钟）<input type="number" class="go-min" min="5" max="480" value="${Number(c.estimateMinutes) || 25}" /></label>
          <label>日期 <input type="date" class="go-day" value="${maxDay}" /></label>
          <button type="button" data-go-start="${esc(c.taskId)}">开始执行</button>
        </div>
        <p class="go-hint muted">开始执行后会跳转到执行台，倒计时按这里填写的用时计算。</p>
      </div>
      ${c.overdue > 0 ? `<div class="makeup-box" hidden>
        <div class="mk-title">补卡 · 填写实际完成日期与用时</div>
        <div class="mk-fields">
          <label>完成日期 <input type="date" class="mk-day" min="${minDay}" max="${maxDay}" value="${maxDay}" /></label>
          <label>用时（分钟）<input type="number" class="mk-min" min="1" max="1440" value="25" /></label>
          <button type="button" data-makeup-ok="${esc(c.taskId)}">确认补卡</button>
        </div>
      </div>` : ''}
    </div>`;
}
// 行内按钮统一绑定：两个列表复用，渲染函数之间互不调用
function bindTodayRows(root) {
  root.querySelectorAll('button[data-today-go]').forEach((btn) => {
    btn.onclick = () => {
      const box = btn.closest('.today-row').querySelector('.go-box');
      box.hidden = !box.hidden;
    };
  });
  root.querySelectorAll('button[data-go-start]').forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest('.today-row');
      const minutes = Number(row.querySelector('.go-min').value) || 25;
      const day = row.querySelector('.go-day').value || localDay();
      if (!await uiConfirm(`确定开始执行？执行台倒计时将按 ${minutes} 分钟计算。`, { title: '开始执行' })) return;
      try {
        await api(`/api/tasks/${btn.dataset.goStart}/start`, 'POST', { estimateMinutes: minutes, day });
        currentTaskId = btn.dataset.goStart;
        await load();
        applyMenu('desk');
        $('execSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (e) { uiAlert(e.message); }
    };
  });
  root.querySelectorAll('button[data-today-done]').forEach((btn) => {
    btn.onclick = async () => {
      if (!await uiConfirm('确定立即完成这个任务？完成后会自动记录一次打卡。', { title: '立即完成' })) return;
      // 单次请求完成，不再先 start 再 complete，避免串行请求在网络抖动时报「网络连接失败」
      try { await api(`/api/tasks/${btn.dataset.todayDone}/complete`, 'POST', {}); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  root.querySelectorAll('button[data-today-makeup]').forEach((btn) => {
    btn.onclick = () => { const box = btn.closest('.today-row').querySelector('.makeup-box'); box.hidden = !box.hidden; };
  });
  root.querySelectorAll('button[data-makeup-ok]').forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest('.today-row');
      const day = row.querySelector('.mk-day').value;
      const minutes = Number(row.querySelector('.mk-min').value) || 25;
      if (!await uiConfirm(`确定按 ${day} 补卡完成？任务会标记完成，打卡记录带「补」标。`, { title: '确认补卡' })) return;
      try {
        await api(`/api/tasks/${btn.dataset.makeupOk}/complete`, 'POST', { makeup: true, day, minutes });
        await load();
      } catch (e) { uiAlert(e.message); }
    };
  });
}
function renderToday() {
  const tc = state.todayCards || { cards: [], streak: 0, missedThisWeek: 0, restAvailable: true, yesterdayMissed: false };
  const cards = tc.cards || [];
  const soon = state.soonCards || [];
  const overdueN = cards.filter((c) => c.overdue > 0).length;
  $('todayCount').textContent = `${cards.length} 件待处理${overdueN ? ` · ${overdueN} 件逾期` : ''}`;
  $('todayCount').classList.toggle('has-overdue', overdueN > 0);
  const soonBtn = $('soonToggle');
  soonBtn.textContent = `${soon.length} 件临近`;
  soonBtn.hidden = soon.length === 0;
  const note = $('todayCardsNote');
  if (tc.yesterdayMissed) {
    note.hidden = false;
    note.className = 'today-note ' + (tc.restAvailable ? 'rest' : 'roll');
    note.textContent = tc.restAvailable
      ? `昨天没有打卡，已自动使用本周 1 个休息日，连续 ${tc.streak} 天不中断。`
      : '昨天的目标已排到今天，先从最小的一步开始。';
  } else { note.hidden = true; note.textContent = ''; }
  const maxDay = localDay();
  const minDay = new Date(Date.parse(maxDay + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0, 10);
  const pg = pageSlice('today', cards);
  $('todayList').innerHTML = pg.items.length
    ? pg.items.map((c, i) => todayRowHtml(c, i, pg, maxDay, minDay)).join('')
    : '<div class="today-empty">今天没有待处理的事。可以先去「目标」里定一件小事，或者给自己留一点休息。</div>';
  bindTodayRows($('todayList'));
  pagerUI('today', $('todayList'), renderToday, '件待处理');
}
// 临近任务：隐藏菜单，点「几件临近」才出现，按截止日由近到远
function renderSoon() {
  const soon = state.soonCards || [];
  const maxDay = localDay();
  const minDay = new Date(Date.parse(maxDay + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0, 10);
  const pg = pageSlice('soon', soon);
  $('soonList').innerHTML = pg.items.length
    ? pg.items.map((c, i) => todayRowHtml(c, i, pg, maxDay, minDay)).join('')
    : '<div class="today-empty">近 2 天内没有临近截止的任务。</div>';
  bindTodayRows($('soonList'));
  pagerUI('soon', $('soonList'), renderSoon, '件临近');
}
$('soonToggle').onclick = () => {
  const panel = $('soonPanel');
  panel.hidden = !panel.hidden;
  $('soonToggle').setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) renderSoon();
};

// 最近一个未完成计划的截止倒计时（D-day），只做展示不改数据
function renderDueCountdown() {
  const chip = $('dueCountdown');
  const list = (state.plans || []).filter((p) => p.status !== 'voided')
    .map((p) => ({ p, ms: parseLocalIso(p.target_date) })).filter((x) => x.ms != null)
    .sort((a, b) => a.ms - b.ms);
  if (!list.length) { chip.textContent = '暂无临近截止'; chip.className = 'due-chip'; return; }
  const { p, ms } = list[0];
  const days = calendarDayDiff(ms);
  chip.textContent = days < 0 ? `「${p.title}」已逾期 ${-days} 天` : days === 0 ? `「${p.title}」今天截止` : `「${p.title}」还有 ${days} 天`;
  chip.className = 'due-chip' + (days < 0 ? ' late' : days <= 1 ? ' near' : '');
}

// 近 7 天完成矩阵：内联 SVG 手写，按每日完成任务数分 4 级着色，兼看连续天数
function renderWeekStrip() {
  const counts = new Array(7).fill(0);
  const start = dayStartMs(0);
  for (const t of allTasks()) {
    if (t.status !== 'done' || !t.completed_at) continue;
    const ms = parseLocalIso(t.completed_at);
    if (ms == null) continue;
    const idx = Math.floor((ms - start) / 86400000) + 6;
    if (idx >= 0 && idx < 7) counts[idx]++;
  }
  const max = Math.max(1, ...counts);
  let streak = 0;
  for (let i = 6; i >= 0; i--) { if (counts[i] > 0) streak++; else break; }
  $('weekStreak').textContent = streak ? `连续 ${streak} 天有完成` : '还没有连续记录';
  const labels = ['日', '一', '二', '三', '四', '五', '六'];
  const cells = counts.map((n, i) => {
    const d = new Date(start - (6 - i) * 86400000);
    const level = n === 0 ? 0 : Math.min(4, Math.ceil(n / max * 4));
    return `<g><rect x="${i * 46 + 4}" y="4" width="38" height="38" rx="7" class="wk-cell lv-${level}"></rect>
      <text x="${i * 46 + 23}" y="29" text-anchor="middle" class="wk-num">${n || ''}</text>
      <text x="${i * 46 + 23}" y="58" text-anchor="middle" class="wk-day">周${labels[d.getDay()]}</text></g>`;
  }).join('');
  $('weekStrip').innerHTML = `<svg viewBox="0 0 322 64" role="img" aria-label="近 7 天完成任务数">${cells}</svg>`;
}

// ---------- 渲染 ----------
function renderOverview() {
  const all = allTasks().filter((t) => t.status !== 'voided');
  const doing = all.filter((t) => t.status === 'doing').length;
  const done = all.filter((t) => t.status === 'done').length;
  const todo = all.filter((t) => t.status === 'todo').length;
  const rate = all.length ? Math.round(done / all.length * 100) : 0;
  $('statDoing').textContent = doing;
  $('statTodo').textContent = todo;
  $('statDone').textContent = done;
  $('statRate').textContent = rate + '%';
  $('focusRateBig').textContent = rate + '%';
  // 用 data 属性 + CSS 分档变量驱动，避免写内联 style 触发 CSP style-src 'self' 告警
  $('focusRing').dataset.p = String(Math.min(100, Math.round(rate / 5) * 5));
  $('focusRingText').textContent = rate + '%';
  $('focusHeadline').textContent = doing ? '正在执行中，保持节奏' : todo ? '今天还有任务等着你' : done ? '今天的任务都完成了' : '先从最小的一步开始';
  $('focusSub').textContent = doing ? '先专注眼前的这一步，其他的事按顺序来。'
    : todo ? `还有 ${todo} 件待执行，挑最重要的一件开始就好。`
    : done ? '做得很好，记得给自己留一点休息。' : '把今天要做的事排好顺序，剩下的交给节奏。';
  const d = new Date();
  $('overviewDate').textContent = `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${['日','一','二','三','四','五','六'][d.getDay()]}`;
  $('overviewGreeting').textContent = doing ? '正在执行中，保持节奏，先专注眼前的这一步。'
    : todo ? '今天还有任务等着你，挑一件最重要的开始吧。'
    : done ? '今天的任务都完成了，做得很好。' : '还没有任务，先新建一个计划开始吧。';
}

// 列表操作区：不再提供上下箭头自定义顺序，只保留明确的动作按钮
function itemActions(id, kind, voided, extra = '') {
  if (voided) return '';
  return `<div class="item-actions">${extra}</div>`;
}
// 状态分组：计划与任务的「待完成 / 已完成 / 已作废」共用确定性规则
const planGroup = (p) => p.status === 'voided' ? 'voided'
  : (p.completed_at || ((p.tasks || []).length > 0 && (p.tasks || []).every((t) => t.status === 'done' || t.status === 'voided'))) ? 'done' : 'todo';
const taskGroup = (t) => t.status === 'voided' ? 'voided' : ['done', 'skipped'].includes(t.status) ? 'done' : 'todo';
// 补卡完成的任务在列表里显示「补」标，依据打卡流水的 is_makeup 标记
const makeupTasks = () => new Set((state.checkins || []).filter((r) => r.is_makeup).map((r) => r.task_id));
const makeupTag = (id, set) => set.has(id) ? '<span class="makeup-tag" title="含补卡完成记录">补</span>' : '';

function renderPlans() {
  const bm = backlogMap();
  const all = state.plans || [];
  const tab = tabState.plans;
  const list = sortByChoice(all.filter((p) => planGroup(p) === tab), $('planSort').value);
  refreshTabCounts({
    'cnt-plan-todo': all.filter((p) => planGroup(p) === 'todo').length,
    'cnt-plan-done': all.filter((p) => planGroup(p) === 'done').length,
    'cnt-plan-voided': all.filter((p) => planGroup(p) === 'voided').length
  });
  const pg = pageSlice('plans', list);
  $('planList').innerHTML = pg.items.map((p) => {
    const done = (p.tasks || []).filter((t) => t.status === 'done').length;
    const voided = p.status === 'voided';
    const source = p.source_backlog_id && bm[p.source_backlog_id] ? ` · 来自预备：${esc(bm[p.source_backlog_id])}` : '';
    const due = dateOnly(p.target_date);
    const hasTasks = (p.tasks || []).length > 0;
    const acts = voided ? ''
      : `<button data-plan-act="edit" data-id="${esc(p.id)}">编辑</button>`
        + (planGroup(p) === 'done' ? `<button data-plan-act="activate" data-id="${esc(p.id)}">激活继续完成</button>` : `<button data-plan-act="complete" data-id="${esc(p.id)}">立即完成</button>`)
        + (hasTasks ? `<button data-plan-act="void" data-id="${esc(p.id)}">作废</button>` : `<button data-plan-act="delete" data-id="${esc(p.id)}">删除</button>`);
    const finish = p.completed_at ? `<span>实际完成 ${esc(dateOnly(p.completed_at))}</span>` : '';
    // v25：进度看板融合进计划列表 —— 每条计划直接显示完成率 / 连续打卡 / 预计完成 / 打卡次数与时长
    const g = (state.goals || []).find((x) => x.planId === p.id);
    const total = g ? (g.goalTotal ? `${g.done}/${g.goalTotal} ${esc(g.goalUnit || '')}` : `${g.done}/${g.total}`) : '';
    const finishDelta = g && g.finishDelta != null
      ? (g.finishDelta > 0 ? `<span class="goal-finish ahead">提前 ${g.finishDelta} 天完成</span>`
        : g.finishDelta < 0 ? `<span class="goal-finish late">拖后 ${-g.finishDelta} 天完成</span>` : '<span class="goal-finish ontime">按截止日完成</span>') : '';
    const goalBox = g ? `<div class="plan-goal">
        <div class="plan-goal-rate"><b>${g.rate}<small>%</small></b><div class="goal-bar"><i data-goal-w="${Math.min(100, Math.round(g.rate / 5) * 5)}"></i></div></div>
        <div class="plan-goal-metrics"><span>完成 <b>${total}</b></span><span>连续打卡 <b>${g.streak}</b> 天</span>
          <span>预计完成 <b>${esc(g.eta || '待积累节奏')}</b></span><span>打卡 <b>${g.checkinCount}</b> 次 / <b>${g.minutes}</b> 分钟</span></div>
        ${finishDelta}
      </div>` : '';
    return `<div class="item ${voided ? 'voided' : ''} ${toneClass(p.color)}" data-id="${esc(p.id)}">
      <div class="item-title">${colorDot(p.color)}${priorityTag(p.priority)}<span>${esc(p.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}${planGroup(p) === 'done' && !voided ? '<span class="done-tag">已完成</span>' : ''}</div>
      <div class="item-meta"><span>${esc(p.start_at ? String(p.start_at).slice(0, 10) : '未设开始日')} → ${esc(due || '未设截止日')}</span><span><b>${done}/${(p.tasks || []).length}</b> 完成</span>${finish}${source ? `<span>${source}</span>` : ''}</div>
      ${goalBox}
      ${itemActions(p.id, 'plans', voided, acts + (g ? `<button data-plan-act="adjust" data-id="${esc(p.id)}">调整截止日</button>` : ''))}
    </div>`;
  }).join('') || `<div class="muted">${tab === 'voided' ? '还没有已作废的计划' : tab === 'done' ? '还没有已完成的计划' : '还没有计划，先加一个'}</div>`;
  $('planList').querySelectorAll('button[data-plan-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.planAct, id = btn.dataset.id;
      if (act === 'edit') { enterPlanEdit(id); return; }
      // v25：进度看板已融合进计划列表，原「调整计划」改为列表内直接调整截止日
      if (act === 'adjust') {
        const g = (state.goals || []).find((x) => x.planId === id);
        const v = await uiPrompt('新的截止日', g?.dueDate || localDay(), dateInputOpt('调整截止日'));
        if (!v) return;
        if (!await uiConfirm(`确定把截止日调整到 ${v}？`, { title: '调整截止日' })) return;
        try { await api(`/api/plans/${id}/meta`, 'POST', { targetDate: `${v}T18:00` }); await load(); }
        catch (e) { uiAlert(e.message); }
        return;
      }
      const names = { complete: '立即完成', void: '作废', delete: '删除', activate: '激活继续完成' };
      const texts = {
        complete: '确定立即完成这个计划？其下未完成任务会一并完成并记录打卡。',
        void: '确定作废这个计划？有关联的任务也会同时标记作废，记录仍会保留。',
        delete: '确定删除这个计划？删除后不可恢复。',
        activate: '确定激活这个计划继续完成？计划下已完成的任务会恢复为待完成，并撤销自动生成的打卡记录。'
      };
      if (!await uiConfirm(texts[act], { danger: act === 'delete' || act === 'void', title: names[act] + '计划' })) return;
      try {
        const r = await api(`/api/plans/${id}/${act}`, 'POST', {});
        await load();
        if (act === 'activate') uiAlert(`计划已激活，恢复 ${r.reactivated || 0} 个任务继续完成`);
      } catch (e) { uiAlert(e.message); }
    };
  });
  const options = all.filter((p) => p.status !== 'voided').map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('');
  $('taskPlan').innerHTML = '<option value="">独立任务</option>' + options;
  pagerUI('plans', $('planList'), renderPlans, '个计划');
}

function bindMoves(root) {
  root.querySelectorAll('button[data-move]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/${btn.dataset.kind}/${btn.dataset.id}/move`, 'POST', { direction: btn.dataset.move });
        await load();
      } catch (e) { uiAlert(e.message); }
    };
  });
}

// 执行台直接列出正在执行 / 待执行的任务，点击一次即可切换计时对象，不用下拉逐个找
// v25：未执行页显示倒计时 + 执行汇总；已执行页切换为横向列表并隐藏计时区
function applyExecTab() {
  const done = tabState.exec === 'done';
  const grid = document.querySelector('#execSection .exec-grid');
  if (grid) grid.hidden = done;
  const list = $('execTaskList');
  if (list) list.classList.toggle('done-view', done);
}
// 执行台：未执行菜单只列正在执行 / 暂停 / 延期的任务，不显示未开始的 todo；已执行菜单列已完成的任务
function renderExecTaskList() {
  const tab = tabState.exec;
  const valid = allTasks().filter((t) => {
    if (t.status === 'voided' || t.status === 'skipped') return false;
    const plan = planOf(t.plan_id);
    return !plan || plan.status !== 'voided';
  });
  const active = valid.filter((t) => t.status === 'doing' || (t.run_started_at && t.status !== 'done'));
  const done = valid.filter((t) => t.status === 'done');
  refreshTabCounts({ 'cnt-exec-active': active.length, 'cnt-exec-done': done.length });
  const tasks = tab === 'done' ? done : active;
  tasks.sort((a, b) => (a.status === 'doing' ? -1 : 0) - (b.status === 'doing' ? -1 : 0));
  if (currentTaskId && tasks.some((t) => t.id === currentTaskId)) { /* 保留当前选择 */ }
  else currentTaskId = tab === 'active' && tasks.length ? tasks[0].id : null;
  const pg = pageSlice('exec', tasks);
  // v25：默认「未执行」页显示倒计时与执行汇总；切到「已执行」只保留横向列表，不显示计时区
  applyExecTab();
  $('execTaskList').innerHTML = tab === 'done'
    ? (pg.items.length ? pg.items.map((t) => {
        const plan = planOf(t.plan_id);
        return `<div class="exec-done-row ${toneClass(t.color)}">
          <span class="exec-done-title">${colorDot(t.color)}${esc(t.title)}</span>
          <span class="exec-done-plan">${esc(plan ? plan.title : '独立任务')}</span>
          <span class="exec-done-meta">预估 ${Number(t.estimate_minutes) || 25} 分钟<span class="dot-sep">·</span>专注 ${fmtDur(t.actual_focus_sec || 0)}</span>
          <span class="exec-done-tag">已完成</span>
          <div class="exec-done-summary">自动汇总：${esc(t.summary || gentleSummaryLocal(t))}${t.completed_at ? `（完成于 ${esc(clockOf(t.completed_at))}）` : ''}</div>
        </div>`;
      }).join('') : '<div class="muted">还没有已执行完成的任务</div>')
    : (pg.items.length ? pg.items.map((t) => {
        const running = t.status === 'doing' && !!t.run_active_since;
        const plan = planOf(t.plan_id);
        return `<button type="button" class="exec-task ${t.id === currentTaskId ? 'active' : ''} ${running ? 'running' : ''} ${toneClass(t.color)}" data-exec-task="${esc(t.id)}">
          ${colorDot(t.color)}
          <span class="exec-task-title">${esc(t.title)}</span>
          <span class="exec-task-meta">${esc(plan ? plan.title : '独立任务')} · ${esc(statusName[t.status] || t.status)}${t.due_at ? ` · 截止 ${esc(dateOnly(t.due_at))}` : ''}</span>
        </button>`;
      }).join('') : '<div class="muted">当前没有正在执行或暂停中的任务；从今天要处理里点「去执行」开始</div>');
  $('execTaskList').querySelectorAll('button[data-exec-task]').forEach((btn) => {
    btn.onclick = () => {
      currentTaskId = btn.dataset.execTask;
      $('execTaskList').querySelectorAll('.exec-task').forEach((x) => x.classList.toggle('active', x === btn));
      renderExecution();
    };
  });
  pagerUI('exec', $('execTaskList'), renderExecTaskList, '个任务');
}

function renderTaskList() {
  const bm = backlogMap();
  const mk = makeupTasks();
  const all = allTasks();
  const tab = tabState.tasks;
  const list = sortByChoice(all.filter((t) => taskGroup(t) === tab), $('taskSort').value);
  refreshTabCounts({
    'cnt-task-todo': all.filter((t) => taskGroup(t) === 'todo').length,
    'cnt-task-done': all.filter((t) => taskGroup(t) === 'done').length,
    'cnt-task-voided': all.filter((t) => taskGroup(t) === 'voided').length
  });
  const pg = pageSlice('tasks', list);
  $('taskList').innerHTML = pg.items.map((t) => {
    const voided = t.status === 'voided';
    const plan = planOf(t.plan_id);
    const planInfo = plan ? `所属计划：<b>${esc(plan.title)}</b>` : '独立任务（无所属计划）';
    const source = t.source_backlog_id && bm[t.source_backlog_id] ? ` · 预备：${esc(bm[t.source_backlog_id])}` : '';
    const canDelete = t.status === 'todo' && !t.run_started_at;
    const canFinish = !voided && t.status !== 'done' && t.status !== 'skipped';
    const canActivate = t.status === 'done' || t.status === 'skipped';
    const acts = voided ? ''
      : `<button data-task-act="edit" data-id="${esc(t.id)}">编辑</button>`
        + (canActivate ? `<button data-task-act="activate" data-id="${esc(t.id)}">激活继续完成</button>` : '')
        + (canFinish ? `<button data-task-act="complete" data-id="${esc(t.id)}">立即完成</button>` : '')
        + (canDelete ? `<button data-task-act="delete" data-id="${esc(t.id)}">删除</button>` : `<button data-task-act="void" data-id="${esc(t.id)}">作废</button>`);
    return `<div class="item ${voided ? 'voided' : ''} ${t.status === 'done' ? 'done' : ''} ${toneClass(t.color)}" data-id="${esc(t.id)}">
      <div class="item-title">${colorDot(t.color)}${priorityTag(t.priority)}<span>${esc(t.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}${makeupTag(t.id, mk)}</div>
      <div class="item-meta"><span>${statusName[t.status] || t.status}</span><span>${planInfo}</span><span>预估 <b>${t.estimate_minutes}</b> 分钟</span>${t.due_at ? `<span>截止 ${esc(dateOnly(t.due_at))}</span>` : ''}${t.status === 'done' ? `<span>专注 ${fmtDur(t.actual_focus_sec || 0)}</span>` : ''}${source ? `<span>${source}</span>` : ''}</div>
      ${itemActions(t.id, 'tasks', voided, acts)}
    </div>`;
  }).join('') || `<div class="muted">${tab === 'voided' ? '还没有已作废的任务' : tab === 'done' ? '还没有已完成的任务' : '还没有任务'}</div>`;
  $('taskList').querySelectorAll('button[data-task-act]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const act = btn.dataset.taskAct, id = btn.dataset.id;
      if (act === 'edit') { enterTaskEdit(id); return; }
      const texts = {
        complete: '确定立即完成这个任务？完成后会自动记录一次打卡。',
        void: '确定作废这个任务？记录仍会保留。',
        delete: '确定删除这个任务？删除后不可恢复。',
        activate: '确定激活这个任务继续完成？任务会恢复为待完成，并撤销自动生成的打卡记录；已有专注时长会保留。'
      };
      if (!await uiConfirm(texts[act], { danger: act === 'delete', title: act === 'complete' ? '立即完成任务' : act === 'delete' ? '删除任务' : act === 'activate' ? '激活任务继续完成' : '作废任务' })) return;
      try {
        await api(`/api/tasks/${id}/${act}`, 'POST', {});
        if (currentTaskId === id && act !== 'complete') currentTaskId = null;
        await load();
      } catch (err) { uiAlert(err.message); }
    };
  });
  pagerUI('tasks', $('taskList'), renderTaskList, '个任务');
}

function renderExecution() {
  const t = taskById(currentTaskId);
  const badge = $('execBadge');
  if (!t) {
    badge.textContent = '待选择'; badge.className = 'status-chip';
    $('timer').textContent = '--:--';
    $('timerLabel').textContent = '选择任务后点开始';
    $('summaryRows').innerHTML = '';
    $('summaryText').textContent = '完成任务后自动生成汇总描述。';
    $('runState').textContent = '';
    return;
  }
  const map = { done: ['已完成', 'chip-done'], doing: (t.run_active_since ? ['专注中', 'chip-doing'] : ['已暂停', 'chip-paused']), todo: ['待执行', 'chip-todo'], voided: ['已作废', 'chip-void'] };
  const info = map[t.status] || ['待执行', 'chip-todo'];
  badge.textContent = info[0]; badge.className = 'status-chip ' + info[1];
  const used = focusSec(t), total = t.estimate_minutes * 60, remain = total - used;
  $('timer').textContent = remain >= 0 ? fmtDur(remain) : `+${fmtDur(-remain)}`;
  $('timerLabel').textContent = t.status === 'done' ? '已完成' : t.run_active_since ? '剩余专注时间' : t.status === 'doing' ? '已暂停 · 计时冻结' : '尚未开始';
  $('progressBar').dataset.w = String(Math.min(100, Math.max(0, Math.round(used / total * 100 / 5) * 5)));
  $('runState').textContent = `已专注 ${fmtDur(used)} · 暂停 ${t.pause_count || 0} 次 · 延期 ${t.delay_count || 0} 次`;
  const rows = [
    ['预计总时长', `${fmtDur(total)}（${t.estimate_minutes} 分钟，可点「修改总时长」调整）`],
    ['调整后目标', fmtDur((t.delay_count || 0) * 600 + total)],
    ['实际专注', fmtDur(t.actual_focus_sec || 0)],
    ['暂停', `${t.pause_count || 0} 次 / ${fmtDur(t.paused_sec || 0)}`],
    ['延期', `${t.delay_count || 0} 次`],
    ['实际完成', t.completed_at ? clockOf(t.completed_at) : '进行中']
  ];
  $('summaryRows').innerHTML = rows.map(([k, v]) => `<div>${k}　<b>${esc(v)}</b></div>`).join('');
  $('summaryText').textContent = t.status === 'done'
    ? (t.summary || summaryCache[t.id] || gentleSummaryLocal(t))
    : (summaryCache[t.id] || '完成任务后自动生成汇总描述。');
}

// 预备池：状态筛选 + 结构化卡片（收集信息 → 分析结果 → 明确去向）
let poolFilter = 'all';
const POOL_STATUS = { idea: '待分析', analyzed: '已分析', promoted: '已转正', dropped: '已放弃' };
const POOL_URGENCY = { urgent_important: '紧急且重要', urgent_not_important: '紧急不重要', not_urgent_important: '重要不紧急', not_urgent_not_important: '不紧急不重要' };
function renderBacklog() {
  const items = state.backlog || [];
  const tab = tabState.backlog;
  const n = (v) => items.filter((b) => b.status === v).length;
  $('backlogStats').innerHTML = `共 <b>${items.length}</b> 条　·　待分析 <b>${n('idea')}</b>　·　已分析 <b>${n('analyzed')}</b>　·　已转正 <b>${n('promoted')}</b>`;
  refreshTabCounts({ 'cnt-backlog-pending': items.filter((b) => b.status !== 'promoted').length, 'cnt-backlog-promoted': n('promoted') });
  const byTab = tab === 'promoted' ? items.filter((b) => b.status === 'promoted') : items.filter((b) => b.status !== 'promoted');
  const shown = poolFilter === 'all' ? byTab : byTab.filter((b) => b.status === poolFilter);
  const pg = pageSlice('backlog', byRecent(shown));
  $('backlogList').innerHTML = pg.items.map((b) => {
    const a = b.analysis;
    const canUse = b.status !== 'promoted' && b.status !== 'dropped';
    const steps = a?.decomposition || [];
    const skills = a?.skills || [];
    const minutes = steps.reduce((v, x) => v + (Number(x.minutes) || 0), 0);
    const analysis = a ? `<div class="pool-analysis">
      <div class="pool-analysis-head"><span class="pool-kicker">分析结果</span><span class="muted">${esc(providerLabel(a.provider))}</span></div>
      <p class="pool-summary">${esc(a.summary || '—')}</p>
      ${(a.dimensions || []).length ? `<div class="pool-dimensions">${a.dimensions.map((d) => `<div class="pool-dim">
        <span class="pool-kicker">${esc(d.angle)}</span>
        <p class="pool-dim-conclusion">${esc(d.conclusion)}</p>
        <p class="pool-dim-evidence">依据：${esc(d.evidence)}</p>
        <p class="pool-dim-action">下一步：${esc(d.action)}</p>
      </div>`).join('')}</div>` : ''}
      <div class="pool-analysis-grid">
        <div class="pool-block">
          <span class="pool-kicker">拆解步骤 · ${steps.length} 步 / 约 ${minutes} 分钟</span>
          ${steps.length ? `<ol class="pool-steps">${steps.map((x, i) => `<li><b>${i + 1}.</b><span>${esc(x.step)}</span><em>${Number(x.minutes) || 0} 分</em><small>${esc(x.reason || '')}</small></li>`).join('')}</ol>` : '<p class="muted">暂无拆解</p>'}
        </div>
        <div class="pool-block">
          <span class="pool-kicker">预计周期</span>
          <p class="pool-cycle">${esc(a.cycle?.label || '—')}</p>
          <p class="muted">${esc(a.cycle?.reason || '')}</p>
        </div>
      </div>
      ${skills.length ? `<div class="pool-block"><span class="pool-kicker">技能补齐</span><ul class="pool-skills">${skills.map((x) => `<li><b>${esc(x.name)}</b><em>${esc(x.level)} · ${Number(x.minutes) || 0} 分</em><span>${esc(x.suggestion)}｜${esc(x.reason)}</span></li>`).join('')}</ul></div>` : ''}
    </div>` : '<div class="pool-empty muted">还没有分析。点「分析建议」得到拆解步骤、预计周期和技能补齐路径。</div>';
    const facts = [
      b.notes ? ['背景 / 约束', b.notes] : null,
      b.desired_outcome ? ['完成标准', b.desired_outcome] : null
    ].filter(Boolean);
    return `<article class="pool-card ${esc(b.status)}">
      <div class="pool-top"><h3 class="pool-title">${esc(b.title)}</h3><span class="pool-status ${esc(b.status)}">${esc(POOL_STATUS[b.status] || b.status)}</span></div>
      <div class="pool-tags"><span class="pool-tag">${esc(POOL_URGENCY[b.urgency] || b.urgency)}</span>${priorityTag(b.priority)}</div>
      ${facts.length ? `<dl class="pool-facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : ''}
      ${analysis}
      <div class="pool-actions">
        ${canUse ? `<button data-act="analyze" data-id="${esc(b.id)}" class="${a ? '' : 'primary'}">${a ? '重新分析' : '分析建议'}</button>
        <button data-act="to-task" data-id="${esc(b.id)}" class="${a ? 'primary' : ''}">转正任务</button>
        ${a ? `<button data-act="promote" data-id="${esc(b.id)}">转正计划</button>` : ''}` : ''}
      </div>
      <div class="pool-actions pool-minor">
        ${canUse && a ? `<button data-act="delete-analysis" data-id="${esc(b.id)}">删除分析</button>` : ''}
        ${canUse ? `<button data-act="drop" data-id="${esc(b.id)}">放弃</button>` : ''}
        <button data-act="delete" data-id="${esc(b.id)}">删除记录</button>
      </div>
    </article>`;
  }).join('') || `<div class="muted pool-none">${tab === 'promoted' ? '还没有已转正的记录' : '这里还没有记录，先用上面的表单随手加一件想做的事'}</div>`;
  $('backlogList').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.act;
      const asks = {
        analyze: '确定分析这条预备计划？会结合你近期的真实执行情况，生成多角度分析、拆解步骤与预计周期。',
        'delete-analysis': '删除这份分析结果？删除后可重新分析。',
        promote: '确定转正计划？将按分析结果生成正式计划与任务。',
        'to-task': '确定转正任务？会生成一个独立任务，功能与正常新建的任务一致。',
        drop: '确定放弃这条预备计划？',
        delete: '确定删除这条预备计划记录？'
      };
      if (!await uiConfirm(asks[act] || '确定执行此操作？', { danger: ['delete', 'delete-analysis', 'drop'].includes(act), title: '预备计划池操作' })) return;
      try {
        const r = await api(`/api/backlog/${btn.dataset.id}/${act}`, 'POST', {});
        if (act === 'promote') uiAlert(`已转为正式计划，生成 ${r.tasks} 个任务`);
        if (act === 'to-task') uiAlert(`已转为独立任务：${r.title}`);
        await load();
      } catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('backlog', $('backlogList'), renderBacklog, '条记录');
}

function renderSuggestions() {
  const pg = pageSlice('suggestions', byRecent(state.suggestions));
  $('suggestionList').innerHTML = pg.items.map((s) => `
    <div class="card"><div class="tag">${esc(s.kind)} · 置信度 ${Number(s.confidence).toFixed(2)}</div>
      <div class="title">${esc(s.content)}</div>
      ${String(s.reason || '').split('｜').map((part) => `<div class="reason">${esc(part)}</div>`).join('') || '<div class="reason">为什么：暂无依据</div>'}
      <div class="actions"><button data-id="${esc(s.id)}">采纳</button></div></div>`).join('') || '<div class="muted">暂无建议，添加几个任务后点「重新计算」</div>';
  $('suggestionList').querySelectorAll('button[data-id]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定采纳这条规划建议？', { title: '采纳建议' })) return;
      try { await api(`/api/suggestions/${b.dataset.id}/accept`, 'POST', {}); await load(); } catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('suggestions', $('suggestionList'), renderSuggestions, '条建议');
}

// ---------- 分组菜单：同类模块收进同一菜单，PC 侧栏 / 窄屏底部 Tab ----------
const MENU_GROUPS = [
  { key: 'desk', label: '工作台', sub: '今天要处理 · 执行台' },
  { key: 'goal', label: '目标', sub: '计划（含进度）· 任务' },
  { key: 'collect', label: '收集', sub: '预备池 · 规划建议' },
  { key: 'review', label: '复盘', sub: '周报 · 功能改进' },
  { key: 'manage', label: '管理', sub: '个人中心 · 用户 · 日志 · 数据安全' }
];
const MENU_ICON = {
  desk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 13h8"/></svg>',
  goal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4"/></svg>',
  collect: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/><path d="m17 17 2 2 3-4"/></svg>',
  review: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 19V5M4 19h16"/><path d="M8 15v-4M12 15V8M16 15v-6"/></svg>',
  manage: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="8" r="3.4"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/></svg>'
};
let activeMenu = 'desk';
function renderHeaderNav() {
  const nav = $('sideNav'), tabs = $('mobileTabs');
  if (!nav || !tabs) return;
  const items = MENU_GROUPS.map((g) => `<button type="button" data-menu="${g.key}" class="menu-btn" title="${esc(g.sub)}">
    <span class="menu-ico">${MENU_ICON[g.key]}</span><span class="menu-label">${esc(g.label)}</span></button>`).join('');
  nav.innerHTML = `<div class="side-brand"><span class="side-brand-mark">序</span><div class="side-brand-text"><b>明序计划台</b><small>把想做的事，排成能做完的顺序</small></div></div><div class="side-items">${items}</div>`;
  tabs.innerHTML = MENU_GROUPS.map((g) => `<button type="button" data-menu="${g.key}" class="tab-btn"><span class="menu-ico">${MENU_ICON[g.key]}</span><span>${esc(g.label)}</span></button>`).join('');
  [...nav.querySelectorAll('[data-menu]'), ...tabs.querySelectorAll('[data-menu]')].forEach((b) => {
    b.onclick = () => applyMenu(b.dataset.menu);
  });
}
// 统一视图调度：菜单切换只改可见性，不改数据；渲染函数之间互不调用。
function applyMenu(key) {
  if (key) activeMenu = key;
  document.querySelectorAll('main > section[data-group]').forEach((s) => { s.hidden = s.dataset.group !== activeMenu; });
  if (activeMenu === 'manage') {
    $('adminSection').hidden = !caps.admin;
    $('logSection').hidden = !caps.logs;
    $('requestSection').hidden = true;
  } else if (activeMenu === 'review') {
    $('requestSection').hidden = !caps.requests;
    $('adminSection').hidden = true;
    $('logSection').hidden = true;
  } else {
    $('adminSection').hidden = true;
    $('logSection').hidden = true;
    $('requestSection').hidden = true;
  }
  // v25 数据安全（含访问权限）仅超级账号可见，管理员/普通账号即使进管理菜单也不展示
  $('securitySection').hidden = activeMenu !== 'manage' || !caps.super;
  $('profileSection').hidden = true;
  $('profileOpen').textContent = '个人中心';
  document.querySelectorAll('[data-menu]').forEach((b) => b.classList.toggle('active', b.dataset.menu === activeMenu));
  revealSections();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderUsers() {
  const pg = pageSlice('users', byRecent(state.users || []));
  $('userTable').innerHTML = pg.items.map((u) => `<tr>
      <td>${u.canDelete ? `<input type="checkbox" class="user-check" value="${esc(u.userId)}" aria-label="选择 ${esc(u.username)}" />` : '<span class="muted">—</span>'}</td>
      <td class="no">${u.no}</td><td class="mono">${esc(u.username)}</td><td>${esc(u.nickname)}</td>
      <td class="mono">${esc(fmtTime(u.lastLoginAt))}</td>
      <td><span class="badge ${u.role === 'admin' ? 'badge-admin' : 'badge-user'}">${u.role === 'admin' ? '管理员' : '普通用户'}</span></td>
      <td>${u.isSuper ? '<span class="muted">超级账号</span>' : `<button data-role="${esc(u.userId)}" data-cur="${esc(u.role)}">${u.role === 'admin' ? '取消管理员' : '设为管理员'}</button>`}<button data-reset="${esc(u.userId)}">重置密码</button>${u.canDelete ? `<button class="danger-ghost" data-del-user="${esc(u.userId)}" data-name="${esc(u.username)}">删除账号</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="muted">暂无用户</td></tr>';
  $('userTable').querySelectorAll('button[data-role]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定调整该账号的管理员权限？', { title: '调整权限' })) return;
      try { await api(`/api/admin/users/${b.dataset.role}/role`, 'POST', { role: b.dataset.cur === 'admin' ? 'user' : 'admin' }); await loadUsers(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  $('userTable').querySelectorAll('button[data-reset]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定重置该用户密码？重置后原会话会全部失效。', { title: '重置密码' })) return;
      try { await api(`/api/admin/users/${b.dataset.reset}/reset-password`, 'POST', {}); uiAlert('密码已重置'); await loadUsers(); await loadResetRequests(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  $('userTable').querySelectorAll('button[data-del-user]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm(`确定删除账号「${b.dataset.name}」？删除后该账号无法再登录，其数据将一并清除。`, { danger: true, title: '删除账号' })) return;
      try { await api(`/api/admin/users/${b.dataset.delUser}/delete`, 'POST', {}); uiAlert('账号已删除'); await loadUsers(); await loadResetRequests(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  $('userCheckAll').checked = false;
  pagerUI('users', $('userTable').closest('.table-wrap'), renderUsers, '个账号');
}
async function loadUsers() {
  if (!caps.admin) return;
  try { state.users = await api('/api/admin/users'); renderUsers(); }
  catch (e) { $('userTable').innerHTML = `<tr><td colspan="7" class="err">${esc(e.message)}</td></tr>`; }
}
$('userCheckAll').onchange = () => {
  $('userTable').querySelectorAll('.user-check').forEach((c) => { c.checked = $('userCheckAll').checked; });
};
// 批量删除账号：用于一次性清掉测试留下的账号，走与单个删除相同的级联规则
$('batchDelUsers').onclick = async () => {
  const ids = [...$('userTable').querySelectorAll('.user-check:checked')].map((c) => c.value);
  if (!ids.length) { uiAlert('请先勾选要删除的账号'); return; }
  if (!await uiConfirm(`确定删除选中的 ${ids.length} 个账号？删除后这些账号的凭证、会话与业务数据将一并清除，不可恢复。`, { danger: true, title: '批量删除账号' })) return;
  try {
    const r = await api('/api/admin/users/batch-delete', 'POST', { ids });
    uiAlert(`已删除 ${r.deleted.length} 个账号${r.skipped.length ? `，跳过 ${r.skipped.length} 个（超级账号或自己）` : ''}`);
    await loadUsers(); await loadResetRequests();
  } catch (e) { uiAlert(e.message); }
};

// 管理员：重置密码请求默认收起为隐藏菜单，有待处理请求时在菜单上显示数量通知，点击后展开列表
function toggleResetReqPanel(force) {
  const panel = $('resetReqPanel');
  const btn = $('resetReqToggle');
  const open = typeof force === 'boolean' ? force : panel.hidden;
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) loadResetRequests();
}
$('resetReqToggle').onclick = () => toggleResetReqPanel();
function renderResetReqNotice() {
  const pending = (state.resetRequests || []).filter((r) => r.status === 'pending').length;
  const badge = $('resetReqBadge');
  badge.hidden = pending === 0;
  badge.textContent = String(pending);
  $('resetReqToggle').classList.toggle('has-notify', pending > 0);
  $('resetReqHint').textContent = pending > 0 ? `有 ${pending} 条待处理请求，点击展开` : '暂无待处理请求';
}
function renderResetRequests() {
  const pg = pageSlice('resetReq', byRecent(state.resetRequests || []));
  $('resetReqTable').innerHTML = pg.items.map((r) => `<tr>
      <td class="no">${r.no}</td><td class="mono">${esc(r.username)}</td><td>${esc(r.nickname)}</td>
      <td class="mono">${esc(fmtTime(r.createdAt))}</td>
      <td><span class="badge ${r.status === 'handled' ? 'badge-resolved' : 'badge-open'}">${r.status === 'handled' ? '已处理' : '待处理'}</span></td>
      <td>${r.status === 'pending' ? `<button data-handle="${esc(r.id)}">标记已处理</button><button data-goto-user="${esc(r.userId)}">去重置密码</button>` : `<span class="muted">${esc(r.handledBy || '')}</span>`}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无重置密码请求</td></tr>';
  $('resetReqTable').querySelectorAll('button[data-handle]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定把这条重置密码请求标记为已处理？', { title: '标记已处理' })) return;
      try { await api(`/api/admin/reset-requests/${b.dataset.handle}/handle`, 'POST', {}); await loadResetRequests(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  $('resetReqTable').querySelectorAll('button[data-goto-user]').forEach((b) => {
    b.onclick = () => {
      $('userTable').scrollIntoView({ behavior: 'smooth', block: 'center' });
      const row = [...$('userTable').querySelectorAll('button[data-reset]')].find((x) => x.dataset.reset === b.dataset.gotoUser);
      if (row) { row.focus(); row.classList.add('focus-flash'); setTimeout(() => row.classList.remove('focus-flash'), 1200); }
    };
  });
  pagerUI('resetReq', $('resetReqTable').closest('.table-wrap'), renderResetRequests, '条请求');
}
async function loadResetRequests() {
  if (!caps.resetReq) return;
  try { state.resetRequests = await api('/api/admin/reset-requests'); renderResetReqNotice(); renderResetRequests(); }
  catch (e) { $('resetReqHint').textContent = '请求列表加载失败，点击重试'; $('resetReqTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
}

// 功能改进编辑：复用上方表单，问题描述与期望结果都可修改，不再用弹窗只改一项
let editingReqId = null;
function exitReqEdit() {
  editingReqId = null;
  $('reqDescription').value = ''; $('reqExpected').value = '';
  $('reqSubmit').textContent = '提交建议';
  $('cancelEditReq').hidden = true;
}
function enterReqEdit(id) {
  const cur = state.requests.find((x) => x.id === id);
  if (!cur) return;
  editingReqId = id;
  $('reqDescription').value = cur.description || '';
  $('reqExpected').value = cur.expected || '';
  $('reqSubmit').textContent = '保存修改';
  $('cancelEditReq').hidden = false;
  $('requestForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('reqDescription').focus();
}

function renderRequests() {
  const all = state.requests || [];
  const tab = tabState.requests;
  const shown = all.filter((r) => tab === 'resolved' ? r.status === 'resolved' : r.status !== 'resolved');
  refreshTabCounts({ 'cnt-req-open': all.filter((r) => r.status !== 'resolved').length, 'cnt-req-resolved': all.filter((r) => r.status === 'resolved').length });
  const pg = pageSlice('requests', byRecent(shown));
  $('requestTable').innerHTML = pg.items.map((r) => `<tr>
      <td class="no">${r.no}</td><td>${esc(r.author)}${r.mine ? ' <span class="muted">(我)</span>' : ''}</td>
      <td class="cell-long">${longCell(r.description)}</td><td class="cell-long">${longCell(r.expected || '—')}</td>
      <td><span class="badge ${r.status === 'resolved' ? 'badge-resolved' : 'badge-open'}">${r.status === 'resolved' ? '已解决' : '待处理'}</span></td>
      <td>${r.canResolve ? `<button data-resolve="${esc(r.id)}">已解决</button>` : ''}${r.canActivate ? `<button data-activate="${esc(r.id)}">激活</button>` : ''}${r.canEdit ? `<button data-edit="${esc(r.id)}">编辑</button><button data-del-req="${esc(r.id)}">删除</button>` : ''}</td>
    </tr>`).join('') || `<tr><td colspan="6" class="muted">${tab === 'resolved' ? '还没有已解决的建议' : '还没有改进建议，欢迎提交第一条'}</td></tr>`;
  bindLongToggles($('requestTable'));
  $('requestTable').querySelectorAll('button[data-resolve]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定把这条建议标记为已解决？', { title: '标记已解决' })) return;
      try { await api(`/api/requests/${b.dataset.resolve}/resolve`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); }
    };
  });
  $('requestTable').querySelectorAll('button[data-activate]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定激活这条建议，退回待解决状态？', { title: '激活建议' })) return;
      try { await api(`/api/requests/${b.dataset.activate}/activate`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); }
    };
  });
  $('requestTable').querySelectorAll('button[data-edit]').forEach((b) => { b.onclick = () => enterReqEdit(b.dataset.edit); });
  $('requestTable').querySelectorAll('button[data-del-req]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定删除这条建议？', { danger: true, title: '删除建议' })) return;
      try { await api(`/api/requests/${b.dataset.delReq}/delete`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('requests', $('requestTable').closest('.table-wrap'), renderRequests, '条建议');
}
async function loadRequests() {
  if (!caps.requests) return;
  try { state.requests = await api('/api/requests'); renderRequests(); }
  catch (e) { $('requestTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
}

// ---------- 周报：周一到周日汇总 + 上周同口径环比 + 历史周 + 四栏 + 一键生成文本 ----------
const pctText = (v) => v > 0 ? `+${v}%` : `${v}%`;
let weeklyWeek = null; // null = 跟随当前周；切换历史周后，load() 仍保持用户所选周
function renderWeekly() {
  const w = state.weekly;
  if (!w) return;
  const cur = w.current, prev = w.previous, d = w.delta;
  $('weeklyStats').innerHTML = [
    ['投入量', cur.entries, prev.entries, d.entries, '次'],
    ['打卡天数', cur.days, prev.days, d.days, '天'],
    ['专注分钟', cur.minutes, prev.minutes, d.minutes, '分钟']
  ].map(([name, c, p, delta, unit]) => `<div class="wk-stat"><span>${name}</span><b>${c}<small>${unit}</small></b>
    <span class="wk-prev">上周 ${p} ${unit}</span><span class="wk-delta ${delta >= 0 ? 'up' : 'down'}">环比 ${pctText(delta)}</span></div>`).join('');
  $('weekKeep').value = w.columns.keep || '';
  $('weekProblem').value = w.columns.problem || '';
  $('weekTry').value = w.columns.try || '';
  $('weekNext').value = w.columns.next || '';
  const weeks = new Set([w.weekStart, ...(w.history || [])]);
  for (let i = 1; i <= 8; i++) weeks.add(new Date(Date.parse(w.weekStart + 'T00:00:00Z') - i * 7 * 86400000).toISOString().slice(0, 10));
  $('weekSelect').innerHTML = [...weeks].sort().reverse().map((x) => `<option value="${x}">${x} ~ ${new Date(Date.parse(x + 'T00:00:00Z') + 6 * 86400000).toISOString().slice(0, 10)}</option>`).join('');
  $('weekSelect').value = w.weekStart;
  $('weeklyText').textContent = w.text || '';
}
async function loadWeekly(week) {
  try {
    state.weekly = await api(`/api/weekly?week=${encodeURIComponent(week)}`);
    $('weeklyText').hidden = true;
    renderWeekly();
  } catch (e) { uiAlert(e.message); }
}

async function load() {
  try {
    state = { ...state, ...(await api('/api/bootstrap')) };
    // 统一刷新入口：所有渲染函数互不调用，按固定顺序读取最新 state 后各自渲染（单向调用链）
    renderOverview(); renderDueCountdown(); renderWeekStrip();
    renderPlans(); renderExecTaskList(); renderTaskList();
    renderToday(); renderSoon(); renderBacklog(); renderSuggestions(); renderExecution();
    renderWeekly();
    // 操作后数据刷新仍停留在用户正在查看的历史周，不跳回本周
    if (weeklyWeek && state.weekly && state.weekly.weekStart !== weeklyWeek) await loadWeekly(weeklyWeek);
  } catch (e) { uiAlert(e.message); }
}

// ---------- 认证：启动态 → 登录 / 注册 / 忘记密码三视图 ----------
const CAPTCHA_FAILED_IMG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="132" height="44"><rect width="132" height="44" fill="#eef6f2"/><text x="66" y="27" text-anchor="middle" fill="#0b7260" font-size="12" font-family="sans-serif">加载失败，点击重试</text></svg>');
function hideBoot() { window.__PT_BOOT_OK__ = true; $('bootScreen').hidden = true; }
function showAuth(msg = '') {
  hideBoot();
  $('authScreen').hidden = false;
  $('appMain').hidden = true;
  document.querySelector('.app-header').hidden = true;
  $('profileSection').hidden = true;
  // 长时间不操作被踢回登录页时，主界面的侧栏 / 底部 Tab 必须一并隐藏
  $('sideNav').hidden = true;
  $('mobileTabs').hidden = true;
  $('authErr').textContent = msg || '';
  switchAuth('login');
}
function switchAuth(mode) {
  authMode = mode;
  $('loginForm').hidden = mode !== 'login';
  $('registerForm').hidden = mode !== 'register';
  $('forgotView').hidden = mode !== 'forgot';
  $('authTabs').hidden = mode === 'forgot';
  $('authHint').hidden = mode !== 'login';
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabRegister').classList.toggle('active', mode === 'register');
  $('authErr').textContent = ''; $('regErr').textContent = ''; $('forgotErr').textContent = '';
  // 验证码一律手输：切换视图时清空旧输入并换一张新图，浏览器保存的账号密码无法自动完成登录
  $('authCaptcha').value = ''; $('regCaptcha').value = ''; $('forgotCaptcha').value = '';
  refreshCaptcha(mode === 'login' ? 'auth' : mode === 'register' ? 'reg' : 'forgot');
}
async function refreshCaptcha(which) {
  const img = which === 'auth' ? $('captchaImg') : which === 'reg' ? $('regCaptchaImg') : which === 'forgot' ? $('forgotCaptchaImg') : $('profileCaptchaImg');
  try {
    const c = await api('/api/captcha');
    img.src = c.image; img.dataset.id = c.id; img.alt = '点击更换验证码'; img.title = '点击更换';
  } catch (e) {
    img.dataset.id = ''; img.src = CAPTCHA_FAILED_IMG; img.title = '点击重试';
    const err = which === 'auth' ? $('authErr') : which === 'reg' ? $('regErr') : which === 'forgot' ? $('forgotErr') : $('profileErr');
    if (!err.textContent) err.textContent = e?.message || '验证码加载失败，请点击图片重试';
  }
}
$('captchaImg').onclick = () => refreshCaptcha('auth');
$('regCaptchaImg').onclick = () => refreshCaptcha('reg');
$('forgotCaptchaImg').onclick = () => refreshCaptcha('forgot');
$('profileCaptchaImg').onclick = () => refreshCaptcha('profile');
$('tabLogin').onclick = () => switchAuth('login');
$('tabRegister').onclick = () => switchAuth('register');
$('backToLogin').onclick = () => switchAuth('login');
$('forgotBtn').onclick = () => switchAuth('forgot');
$('forgotCancel').onclick = () => switchAuth('login');
$('forgotSubmit').onclick = async () => {
  const username = $('forgotUser').value.trim();
  $('forgotErr').textContent = '';
  const miss = [];
  if (!username) miss.push('账号');
  if (!$('forgotCaptcha').value.trim()) miss.push('验证码');
  if (miss.length) { $('forgotErr').textContent = `请填写${miss.join('、')}`; return; }
  if (!USER_RE.test(username)) { $('forgotErr').textContent = '请输入有效的账号名（2–40 位）'; return; }
  await withLoading($('forgotSubmit'), '提交中…', async () => {
    try {
      const r = await api('/api/auth/reset-request', 'POST', {
        username, captchaId: $('forgotCaptchaImg').dataset.id, captchaText: $('forgotCaptcha').value
      });
      $('forgotCaptcha').value = '';
      uiAlert(r.message || '重置密码请求已推送给管理员，请等待处理。');
      switchAuth('login');
    } catch (e) {
      $('forgotErr').textContent = /not found|404/i.test(e.message)
        ? '当前服务不支持在线提交，请直接联系管理员重置密码。' : e.message;
      refreshCaptcha('forgot');
    }
  });
};

// 前端格式校验与后端一致，避免明显错误还要走一趟网络
const USER_RE = /^[\u4e00-\u9fa5A-Za-z0-9_]{2,40}$/;
const pwdErr = (p) => p.length < 8 || p.length > 128 || /\s/.test(p) ? '密码需为 8–128 位且不含空格'
  : !/[A-Za-z]/.test(p) || !/[0-9]/.test(p) ? '密码需同时包含字母和数字' : '';
// 设备标签：同一设备同一浏览器保持稳定，供后端按设备去重，避免列表重复显示
const deviceLabelOf = () => {
  const ua = navigator.userAgent || '';
  const os = /Windows/i.test(ua) ? 'Windows' : /iPhone|iPad|Mac OS X/i.test(ua) ? 'Apple'
    : /Android/i.test(ua) ? 'Android' : /Linux/i.test(ua) ? 'Linux' : '设备';
  const br = /Edg\//i.test(ua) ? 'Edge' : /OPR\//i.test(ua) ? 'Opera' : /Chrome\//i.test(ua) ? 'Chrome'
    : /Firefox\//i.test(ua) ? 'Firefox' : /MicroMessenger/i.test(ua) ? '微信' : /Safari\//i.test(ua) ? 'Safari' : '浏览器';
  return `${os} · ${br}`;
};
// v24：新设备 + 陌生网络登录时展示一次性设备授权码输入框
function revealDeviceCode(which) {
  const wrap = $(which === 'auth' ? 'authDeviceWrap' : 'regDeviceWrap');
  if (wrap && wrap.hidden) { wrap.hidden = false; ($(which === 'auth' ? 'authDeviceCode' : 'regDeviceCode') || {}).focus?.(); }
}
$('authDeviceHelp')?.addEventListener('click', () => revealDeviceCode('auth'));
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { username: $('authUser').value.trim(), password: $('authPass').value, captchaId: $('captchaImg').dataset.id, captchaText: $('authCaptcha').value, deviceLabel: deviceLabelOf() };
  const dc = $('authDeviceCode').value.trim();
  if (dc) body.deviceCode = dc;
  $('authErr').textContent = '';
  const miss = [];
  if (!body.username) miss.push('账号');
  if (!body.password) miss.push('密码');
  if (!body.captchaText.trim()) miss.push('验证码');
  if (miss.length) { $('authErr').textContent = `请填写${miss.join('、')}`; return; }
  if (!USER_RE.test(body.username)) { $('authErr').textContent = '账号需为 2–40 位中文、字母、数字或下划线'; return; }
  try { await api('/api/auth/login', 'POST', body); await enterApp(); }
  catch (err) { $('authErr').textContent = err.message; if (err.data?.needDeviceCode) revealDeviceCode('auth'); refreshCaptcha('auth'); }
});
$('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    username: $('regUser').value.trim(), nickname: $('regNickname').value.trim(),
    password: $('regPass').value, confirmPassword: $('regConfirm').value,
    captchaId: $('regCaptchaImg').dataset.id, captchaText: $('regCaptcha').value,
    deviceLabel: deviceLabelOf()
  };
  const dc = $('regDeviceCode').value.trim();
  if (dc) body.deviceCode = dc;
  $('regErr').textContent = '';
  const miss = [];
  if (!body.username) miss.push('账号');
  if (!body.nickname) miss.push('昵称');
  if (!body.password) miss.push('密码');
  if (!body.confirmPassword) miss.push('确认密码');
  if (!body.captchaText.trim()) miss.push('验证码');
  if (miss.length) { $('regErr').textContent = `请填写${miss.join('、')}`; return; }
  if (!USER_RE.test(body.username)) { $('regErr').textContent = '账号需为 2–40 位中文、字母、数字或下划线'; return; }
  if (body.nickname.length < 1 || body.nickname.length > 24 || /[<>"'&\r\n]/.test(body.nickname)) { $('regErr').textContent = '昵称需为 1–24 个字符，且不能包含特殊符号'; return; }
  const pe = pwdErr(body.password);
  if (pe) { $('regErr').textContent = pe; return; }
  if (body.password !== body.confirmPassword) { $('regErr').textContent = '两次输入的密码不一致'; return; }
  try { await api('/api/auth/register', 'POST', body); await enterApp(); }
  catch (err) { $('regErr').textContent = err.message; if (err.data?.needDeviceCode) revealDeviceCode('reg'); refreshCaptcha('reg'); }
});

// ---------- 个人中心：主界面内的独立视图，不使用灰色遮罩弹窗 ----------
function showProfileView() {
  [...document.querySelectorAll('main > section')].forEach((s) => { if (s.id !== 'profileSection') s.hidden = true; });
  $('profileSection').hidden = false;
  $('profileOpen').textContent = '返回首页';
  $('profileName').textContent = state.account?.username || '我';
  $('profileNickname').value = state.account?.nickname || '';
  $('profileRole').textContent = state.account?.isSuper ? '超级账号（管理员）' : state.account?.isAdmin ? '管理员' : '普通用户';
  $('profileLast').textContent = fmtTime(state.account?.lastLoginAt);
  $('pwdBox').hidden = true;
  $('profileErr').textContent = '';
  refreshCaptcha('profile');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function closeProfileView() { applyMenu(); }
$('profileOpen').onclick = () => $('profileSection').hidden ? showProfileView() : closeProfileView();
$('profileClose').onclick = closeProfileView;
$('saveNicknameBtn').onclick = async () => {
  if (!await uiConfirm('确定保存新昵称？', { title: '保存昵称' })) return;
  try {
    const r = await api('/api/account/nickname', 'POST', { nickname: $('profileNickname').value.trim() });
    state.account.nickname = r.nickname;
    $('profileErr').textContent = '';
    uiAlert('昵称已更新');
  } catch (e) { $('profileErr').textContent = e.message; }
};
$('openPwdBtn').onclick = () => { $('pwdBox').hidden = false; refreshCaptcha('profile'); };
$('changePwdBtn').onclick = async () => {
  if (!await uiConfirm('确定修改密码？修改后下次登录需使用新密码。', { title: '修改密码' })) return;
  const newPassword = $('profileNewPwd').value;
  const pe = pwdErr(newPassword);
  if (pe) { $('profileErr').textContent = pe; return; }
  if (newPassword !== $('profileConfirmPwd').value) { $('profileErr').textContent = '两次输入的密码不一致'; return; }
  const body = { newPassword, confirmPassword: $('profileConfirmPwd').value, captchaId: $('profileCaptchaImg').dataset.id, captchaText: $('profileCaptcha').value };
  try {
    await api('/api/account/password', 'POST', body);
    $('profileNewPwd').value = ''; $('profileConfirmPwd').value = ''; $('profileCaptcha').value = '';
    $('profileErr').textContent = ''; $('pwdBox').hidden = true;
    closeProfileView();
    uiAlert('密码已修改，下次登录请用新密码');
  } catch (e) { $('profileErr').textContent = e.message; refreshCaptcha('profile'); }
};
$('logoutBtn').onclick = async () => {
  if (!await uiConfirm('确定退出登录？', { title: '退出登录' })) return;
  try { await api('/api/auth/logout', 'POST', {}); } catch { /* ignore */ }
  $('authUser').value = ''; $('authPass').value = '';
  showAuth();
};

// ---------- 表单展开 / 多步 ----------
function toggleForm(form, btn, openLabel, closeLabel) {
  const willOpen = form.hidden;
  form.hidden = !willOpen;
  btn.textContent = willOpen ? closeLabel : openLabel;
  btn.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) { const first = form.querySelector('input:not([type=hidden]), select, textarea'); if (first) first.focus(); }
}
$('addPlanBtn').onclick = () => { if (editingPlanId) { exitPlanEdit(); return; } toggleForm($('planForm'), $('addPlanBtn'), '+ 新建计划', '收起表单'); };
$('addTaskBtn').onclick = () => { if (editingTaskId) { exitTaskEdit(); return; } toggleForm($('taskForm'), $('addTaskBtn'), '+ 新建任务', '收起表单'); };
document.querySelectorAll('[data-close-form]').forEach((btn) => {
  btn.onclick = () => {
    const form = $(btn.dataset.closeForm);
    form.hidden = true;
    if (form === $('planForm')) { $('addPlanBtn').textContent = '+ 新建计划'; exitPlanEdit(); }
    if (form === $('taskForm')) { $('addTaskBtn').textContent = '+ 新建任务'; exitTaskEdit(); }
  };
});
// ---------- 编辑：复用新建表单，提交走 meta 接口做增量更新 ----------
function exitPlanEdit() {
  editingPlanId = null;
  $('planForm').querySelector('button[type=submit]').textContent = '保存计划';
  $('addPlanBtn').textContent = '+ 新建计划';
  $('planTitle').value = ''; $('planGoalTotal').value = ''; $('planGoalUnit').value = '';
}
function enterPlanEdit(id) {
  const p = planOf(id); if (!p) return;
  editingPlanId = id;
  $('planTitle').value = p.title || '';
  $('planPriority').value = p.priority || 'normal';
  setColorValue('plan', p.color);
  $('planStart').value = dateOnly(p.start_at) || '';
  $('planEnd').value = dateOnly(p.target_date) || '';
  $('planGoalTotal').value = p.goal_total || '';
  $('planGoalUnit').value = p.goal_unit || '';
  $('planForm').hidden = false;
  $('planForm').querySelector('button[type=submit]').textContent = '保存修改';
  $('addPlanBtn').textContent = '取消编辑';
  $('planForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('planTitle').focus();
}
function exitTaskEdit() {
  editingTaskId = null;
  $('taskForm').querySelector('button[type=submit]').textContent = '保存任务';
  $('addTaskBtn').textContent = '+ 新建任务';
  $('taskTitle').value = ''; $('taskDue').value = localDay();
}
function enterTaskEdit(id) {
  const t = taskById(id); if (!t) return;
  editingTaskId = id;
  $('taskPlan').value = t.plan_id && !String(t.plan_id).startsWith('inbox-') ? t.plan_id : '';
  $('taskTitle').value = t.title || '';
  $('taskPriority').value = t.priority || 'normal';
  setColorValue('task', t.color);
  $('taskDue').value = dateOnly(t.due_at) || localDay();
  $('taskForm').hidden = false;
  $('taskForm').querySelector('button[type=submit]').textContent = '保存修改';
  $('addTaskBtn').textContent = '取消编辑';
  $('taskForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('taskTitle').focus();
}

// ---------- 主流程事件 ----------
// 日期（YYYY-MM-DD）→ 北京时间当天 18:00 截止的 ISO，后端按真实日期参与连续天数与推算
const dueIsoFromDay = (day) => `${day}T01:00:00.000Z`;
$('planForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const startDay = $('planStart').value, endDay = $('planEnd').value;
  if (!startDay || !endDay) { uiAlert('请填写开始日与截止日'); return; }
  if (endDay < startDay) { uiAlert('截止日不能早于开始日'); return; }
  if (!await uiConfirm(editingPlanId ? '确定保存计划修改？' : '确定新建这个计划？', { title: editingPlanId ? '保存修改' : '新建计划' })) return;
  const payload = {
    title: $('planTitle').value, priority: $('planPriority').value, color: $('planColor').value,
    startDate: `${startDay}T09:00`, targetDate: `${endDay}T18:00`,
    goalTotal: Number($('planGoalTotal').value) || 0, goalUnit: $('planGoalUnit').value.trim()
  };
  try {
    if (editingPlanId) await api(`/api/plans/${editingPlanId}/meta`, 'POST', payload);
    else await api('/api/plans', 'POST', payload);
    const wasEdit = editingPlanId;
    exitPlanEdit();
    $('planForm').hidden = true;
    $('addPlanBtn').textContent = '+ 新建计划';
    await load();
    if (!wasEdit) uiAlert('计划已创建');
  } catch (err) { uiAlert(err.message); }
});
$('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const day = $('taskDue').value || localDay();
  if (!$('taskTitle').value.trim()) { uiAlert('请填写任务名称'); return; }
  const titleSubmit = $('taskTitle').value.trim();
  const editedId = editingTaskId;
  if (!await uiConfirm(editedId ? '确定保存任务修改？' : '确定新建这个任务？', { title: editedId ? '保存修改' : '新建任务' })) return;
  try {
    let newId = null;
    if (editedId) {
      await api(`/api/tasks/${editedId}/meta`, 'POST', {
        title: titleSubmit, priority: $('taskPriority').value, color: $('taskColor').value,
        dueDate: day, planId: $('taskPlan').value
      });
    } else {
      const r = await api('/api/tasks', 'POST', {
        planId: $('taskPlan').value, title: titleSubmit,
        estimateMinutes: 25, priority: $('taskPriority').value, color: $('taskColor').value,
        dueAt: dueIsoFromDay(day)
      });
      newId = r.id;
    }
    $('taskForm').hidden = true;
    $('addTaskBtn').textContent = '+ 新建任务';
    if (newId) currentTaskId = newId;
    await load();
    exitTaskEdit();
    if (editedId) {
      const saved = taskById(editedId);
      uiAlert(saved && saved.title === titleSubmit ? '任务修改已保存' : '任务修改未生效，请重试');
    }
  } catch (err) { uiAlert(err.message); }
});
document.querySelectorAll('.controls button').forEach((b) => {
  b.onclick = async () => {
    const id = currentTaskId;
    if (!id) { uiAlert('请先从上方任务列表选择任务'); return; }
    const act = b.dataset.act;
    if (act === 'estimate') {
      const t = taskById(id);
      const v = await uiPrompt('预计总完成时间（分钟，5–1440）', String(t?.estimate_minutes || 25), {
        title: '修改预计总时长', type: 'number',
        validate: (x) => { const n = Number(x); return Number.isInteger(n) && n >= 5 && n <= 1440; },
        error: '请输入 5–1440 之间的整数分钟'
      });
      if (!v) return;
      try {
        await api(`/api/tasks/${id}/estimate`, 'POST', { estimateMinutes: Number(v) });
        await load();
        uiAlert(`预计总时长已更新为 ${v} 分钟，倒计时与汇总已同步调整`);
      } catch (err) { uiAlert(err.message); }
      return;
    }
    const actNames = { start: '开始', pause: '暂停', resume: '继续', delay: '延期 10 分钟', complete: '完成', void: '作废' };
    if (!await uiConfirm(`确定「${actNames[act] || act}」当前任务？`, { title: '执行台操作', danger: act === 'void' })) return;
    try {
      const result = await api(`/api/tasks/${id}/${act}`, 'POST', {});
      if (act === 'complete') summaryCache[id] = result.summary;
      if (act === 'void') currentTaskId = null;
      await load();
    } catch (err) { uiAlert(err.message); }
  };
});
$('backlogForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    if (!await uiConfirm('确定把这件事加入预备池？', { title: '加入预备池' })) return;
    await api('/api/backlog', 'POST', { title: $('backlogTitle').value, urgency: $('backlogUrgency').value, priority: $('backlogPriority').value, notes: $('backlogNotes').value, desiredOutcome: $('backlogOutcome').value });
    $('backlogTitle').value = ''; $('backlogNotes').value = ''; $('backlogOutcome').value = '';
    await load();
  } catch (err) { uiAlert(err.message); }
});
// 提交 / 保存建议：按钮立即进入"提交中…"并禁用，配合后端 60 秒幂等，杜绝卡顿时多点产生两条数据
$('requestForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const description = $('reqDescription').value.trim();
  const expected = $('reqExpected').value.trim();
  if (description.length < 4 || description.length > 2000) { uiAlert('问题描述需为 4–2000 字'); return; }
  if (expected.length > 2000) { uiAlert('期望结果不能超过 2000 字'); return; }
  if (!await uiConfirm(editingReqId ? '确定保存建议修改？' : '确定提交这条建议？', { title: editingReqId ? '保存修改' : '提交建议' })) return;
  try {
    await withLoading($('reqSubmit'), editingReqId ? '保存中…' : '提交中…', () => editingReqId
      ? api(`/api/requests/${editingReqId}/update`, 'POST', { description, expected })
      : api('/api/requests', 'POST', { description, expected }));
    exitReqEdit();
    await loadRequests();
  } catch (err) { uiAlert(err.message); }
});
$('cancelEditReq').onclick = exitReqEdit;
$('refreshRequests').onclick = () => loadRequests();
$('poolFilters').querySelectorAll('button[data-pool-filter]').forEach((btn) => {
  btn.onclick = () => {
    poolFilter = btn.dataset.poolFilter;
    $('poolFilters').querySelectorAll('button[data-pool-filter]').forEach((x) => x.classList.toggle('active', x === btn));
    renderBacklog();
  };
});
$('refreshUsers').onclick = () => loadUsers();
$('refreshResetReq').onclick = loadResetRequests;
$('refreshSuggestions').onclick = async () => {
  if (!await uiConfirm('确定重新计算规划建议？', { title: '重新计算' })) return;
  try { await api('/api/suggestions/refresh', 'POST', {}); await load(); } catch (e) { uiAlert(e.message); }
};
$('planSort').onchange = renderPlans;
$('taskSort').onchange = renderTaskList;
// 周报：历史周切换、四栏保存、一键生成含环比与四栏的周报文本
$('weekSelect').onchange = () => { weeklyWeek = $('weekSelect').value; loadWeekly(weeklyWeek); };
$('saveWeekly').onclick = async () => {
  if (!await uiConfirm('确定保存本周周报四栏内容？', { title: '保存周报' })) return;
  const week = state.weekly?.weekStart || localDay();
  try {
    state.weekly = await api('/api/weekly', 'POST', {
      week, keep: $('weekKeep').value, problem: $('weekProblem').value,
      try: $('weekTry').value, next: $('weekNext').value
    });
    renderWeekly();
    uiAlert('周报已保存');
  } catch (e) { uiAlert(e.message); }
};
$('genWeeklyText').onclick = async () => {
  if (!await uiConfirm('确定保存四栏内容并生成周报文本？', { title: '生成周报文本' })) return;
  const week = state.weekly?.weekStart || localDay();
  try {
    state.weekly = await api('/api/weekly', 'POST', {
      week, keep: $('weekKeep').value, problem: $('weekProblem').value,
      try: $('weekTry').value, next: $('weekNext').value
    });
    $('weeklyText').textContent = state.weekly.text || '';
    $('weeklyText').hidden = false;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(state.weekly.text || '').catch(() => {});
    $('weeklyText').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) { uiAlert(e.message); }
};
(function () {
  const day = localDay();
  // 日期输入使用 YYYY-MM-DD，不再写 datetime-local 值
  $('planStart').value = day;
  $('planEnd').value = day;
  $('taskDue').value = day;
  // 时间段联动：截止不早于开始，开始不晚于截止
  const syncRange = () => {
    $('planEnd').min = $('planStart').value || '';
    $('planStart').max = $('planEnd').value || '';
  };
  $('planStart').onchange = syncRange;
  $('planEnd').onchange = syncRange;
  syncRange();
})();
(function () { const d = new Date(); $('todayDate').textContent = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${['日','一','二','三','四','五','六'][d.getDay()]}`; })();
setInterval(() => { if (!$('appMain').hidden && currentTaskId) renderExecution(); }, 500);

// ---------- 备份 / 引擎状态 ----------
function renderBackups() {
  const pg = pageSlice('backups', byRecent(state.backups || []));
  $('backupList').innerHTML = pg.items.map((b) => `<div class="item"><div>${esc(fmtTime(b.createdAt))} <span class="muted">· ${(b.size / 1024).toFixed(1)} KB</span></div><div class="item-actions"><button data-restore="${esc(b.name)}">恢复到此备份</button></div></div>`).join('') || '<div class="muted">暂无备份</div>';
  $('backupList').querySelectorAll('button[data-restore]').forEach((btn) => {
    btn.onclick = async () => {
      if (!await uiConfirm('恢复后当前数据会被该备份覆盖（恢复前会先自动备份当前状态）。确定恢复？', { title: '恢复备份' })) return;
      try { await api('/api/restore', 'POST', { name: btn.dataset.restore }); await enterApp(); uiAlert('已恢复'); } catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('backups', $('backupList'), renderBackups, '份备份');
}
async function loadBackups() {
  try { state.backups = await api('/api/backups'); renderBackups(); }
  catch { /* guarded */ }
  if (!caps.super) return;
  try {
    const c = await api('/api/backup-config');
    $('backupConfig').innerHTML = `计划：<b>${esc(c.schedule)}</b> · R2 存储桶：<b>${esc(c.bucket)}</b> · 保留最新 <b>${c.keep}</b> 次`
      + `<br>R2 绑定：${c.r2 ? '已启用' : '未启用'} · 上次周备份：${esc(c.lastWeeklyBackup || '尚未执行')} · 已留存 ${c.kept} 份`;
  } catch { /* guarded */ }
}
$('backupWeeklyNow').onclick = async () => {
  if (!await uiConfirm('立即执行一次周备份？会写入 R2 对象存储 zzy 并清理超过 10 次的旧备份。', { title: '立即执行周备份' })) return;
  try {
    const r = await api('/api/backup/weekly', 'POST', {});
    uiAlert(r.r2 ? `周备份完成：${r.users} 个账号，R2 已留存 ${r.kept} 份` : '本地周快照完成，R2 未绑定');
    await loadBackups();
  } catch (e) { uiAlert(e.message); }
};
$('exportBtn').onclick = async () => {
  const pwd = $('exportPwd').value;
  if (pwd.length < 6) { uiAlert('备份密码至少 6 位'); return; }
  if (!await uiConfirm('确定导出当前账号的加密备份？', { title: '导出加密备份' })) return;
  try {
    const r = await api('/api/export', 'POST', { password: pwd });
    const blob = new Blob([JSON.stringify(r.blob)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `plan-timer-backup-${r.exportedAt.slice(0, 10)}.json`; a.click(); URL.revokeObjectURL(a.href);
    uiAlert('已导出加密备份，请妥善保存文件和密码');
  } catch (e) { uiAlert(e.message); }
};
$('importBtn').onclick = async () => {
  const file = $('importFile').files[0];
  if (!file) { uiAlert('请先选择备份文件'); return; }
  if (!await uiConfirm(`确定以「${$('importMode').value === 'replace' ? '替换（清空）' : '合并'}」方式导入备份？`, { title: '导入备份' })) return;
  try {
    const r = await api('/api/import', 'POST', { blob: JSON.parse(await file.text()), password: $('importPwd').value, mode: $('importMode').value });
    await enterApp(); uiAlert(`导入完成：${Object.entries(r.counts).map(([k, v]) => `${k} ${v} 条`).join('，')}`);
  } catch (e) { uiAlert(e.message); }
};
$('backupNow').onclick = async () => {
  if (!await uiConfirm('确定立即生成一份自动备份？', { title: '立即备份' })) return;
  try { await api('/api/backup', 'POST', {}); await loadBackups(); uiAlert('已生成备份'); } catch (e) { uiAlert(e.message); }
};

// ---------- 登录日志 / 操作日志（仅管理员） ----------
const EVENT_NAMES = {
  REGISTER: '注册账号', LOGIN_OK: '登录成功', LOGIN_FAIL: '登录失败',
  LOCKED: '账号临时锁定', LOGOUT: '退出登录', PASSWORD_CHANGE: '修改密码',
  ADMIN_RESET_PWD: '重置密码', ADMIN_ROLE: '调整管理员权限', RESTORE: '恢复备份',
  RESET_REQUEST: '申请重置密码', ADMIN_HANDLE_RESET_REQ: '处理重置密码请求',
  ADMIN_DELETE_USER: '删除账号'
};
let logCategory = 'login';
function renderLogs() {
  const pg = pageSlice('logs', byRecent(state.logItems || []));
  $('logTable').innerHTML = pg.items.length
    ? pg.items.map((x) => `<tr><td class="mono">${esc(fmtTime(x.createdAt))}</td><td>${esc(x.username || '—')}</td><td>${esc(EVENT_NAMES[x.event] || x.event)}</td><td class="muted">${esc(x.detail || '')}</td><td class="mono">${esc(x.ip || '')}</td></tr>`).join('')
    : '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
  pagerUI('logs', $('logTable').closest('.table-wrap'), renderLogs, '条记录');
}
async function loadLogs() {
  if (!caps.logs) return;
  const all = $('logAll').checked ? '&scope=all' : '';
  try {
    const r = await api(`/api/logs/events?category=${logCategory}${all}`);
    state.logItems = r.items || [];
    renderLogs();
  } catch (e) { $('logTable').innerHTML = `<tr><td colspan="5" class="err">${esc(e.message)}</td></tr>`; }
}
function switchLogTab(cat) {
  logCategory = cat;
  pageState.logs = 1;
  $('logTabLogin').classList.toggle('active', cat === 'login');
  $('logTabOperation').classList.toggle('active', cat === 'operation');
  loadLogs();
}
$('logTabLogin').onclick = () => switchLogTab('login');
$('logTabOperation').onclick = () => switchLogTab('operation');
$('logRefresh').onclick = () => loadLogs();
$('logAll').onchange = () => loadLogs();

async function loadAiStatus() {
  try {
    const s = await api('/api/ai/status');
    $('aiEngine').textContent = s.enabled ? `大模型 · ${s.model}` : '本地规则分析';
    $('aiEngine').className = `status-chip ${s.enabled ? 'chip-doing' : ''}`;
    $('aiNotice').textContent = s.notice;
  } catch { $('aiEngine').textContent = '本地规则分析'; $('aiNotice').textContent = '当前为本地规则分析，你的内容不会发送到任何外部服务。'; }
}
function revealSections() {
  const list = [...document.querySelectorAll('main > section')].filter((el) => !el.hidden);
  // 入场错峰用预置档位 class，不写内联 style（CSP style-src 'self'）
  list.forEach((el, i) => el.classList.add('reveal', `rd${Math.min(i, 5)}`));
  requestAnimationFrame(() => list.forEach((el) => el.classList.add('in')));
}
async function enterApp() {
  $('authScreen').hidden = true;
  hideBoot();
  document.querySelector('.app-header').hidden = false;
  $('appMain').hidden = false;
  $('sideNav').hidden = false;
  $('mobileTabs').hidden = false;
  // 从个人中心视图退出或重新登录时，先恢复全部主界面区块，再按菜单组与权限收敛隐藏
  [...document.querySelectorAll('main > section')].forEach((s) => { if (s.id !== 'profileSection') s.hidden = false; });
  $('profileSection').hidden = true;
  $('profileOpen').textContent = '个人中心';
  try { state.account = { ...state.account, ...(await api('/api/account')) }; } catch { /* 保持 auth/state 的信息 */ }
  // 能力探测：精简版本地服务没有改进 / 管理员接口时，隐藏对应模块而不是报错
  // 管理员接口只由管理员探测，避免普通用户产生无谓的 403 控制台噪音
  const [hasRequests, hasResetReq] = await Promise.all([
    probe('/api/requests'),
    state.account?.isAdmin ? probe('/api/admin/reset-requests') : Promise.resolve(false)
  ]);
  caps = {
    requests: hasRequests,
    admin: !!state.account?.isAdmin,
    logs: !!state.account?.isAdmin,
    super: !!state.account?.isSuper,
    resetReq: !!state.account?.isAdmin && hasResetReq
  };
  $('requestSection').hidden = !caps.requests;
  $('adminSection').hidden = !caps.admin;
  $('logSection').hidden = !caps.logs;
  $('securitySection').hidden = !caps.super;
  $('logAllWrap').hidden = !caps.logs;
  $('resetReqBox').hidden = !caps.resetReq;
  toggleResetReqPanel(false);
  // 管理员默认查看全部账号的操作记录，避免只看到自己而误以为日志没有更新
  if (caps.logs) $('logAll').checked = true;
  renderHeaderNav();
  bindSubTabs();
  bindColorPickers();
  bindAccessActions();
  applySecurityTab();
  applyMenu('desk');
  if (caps.super) {
    try { const s = await api('/api/status'); $('securityStatus').textContent = s.locked ? '已锁定' : s.hasPassword ? '已加密' : '未加密'; } catch { $('securityStatus').textContent = '状态未知'; }
  }
  await load();
  if (caps.super) await loadBackups();
  await loadAiStatus();
  if (caps.admin) await loadUsers();
  if (caps.resetReq) await loadResetRequests();
  if (caps.requests) await loadRequests();
  if (caps.logs) await loadLogs();
  revealSections();
}

// 启动：先显示品牌启动态，确认会话后再切到对应界面，已登录刷新不会闪出登录页
(async () => {
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      // 首次冷启动可能要完成 D1 建表 / 补列 / 双向回补，给会话探测更长的等待窗口；
      // 手机端边缘网络抖动时再自动重试，不把一次超时直接变成「加载失败」。
      const s = await api('/api/auth/state', 'GET', null, 30000);
      if (!s.authenticated || s.locked) { showAuth(); return; }
      state.account = { ...s };
      await enterApp();
      return;
    } catch (e) {
      lastErr = e;
      if (i < 2) await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  showAuth(lastErr?.message || '');
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (!e.data || e.data.type !== 'SW_UPDATED') return;
    // 首次安装不刷新：页面本身就是最新网络资源，手机端额外 reload 会和冷启动叠加，
    // 造成反复出现「重新加载 / 清缓存」提示。仅版本升级且已有控制器时刷新一次。
    if (!navigator.serviceWorker.controller) return;
    if (sessionStorage.getItem('pt_sw_reloaded') === e.data.version) return;
    sessionStorage.setItem('pt_sw_reloaded', e.data.version);
    location.reload();
  });
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').then((reg) => reg.update()).catch(() => {}); });
}


// ---------- v23：可见配色选择（空值 = 无配色） ----------
function setColorValue(kind, value) {
  const v = COLOR_KEYS.has(value) ? value : '';
  const input = $(kind + 'Color');
  if (input) input.value = v;
  document.querySelectorAll('#' + kind + 'ColorPicker .swatch')
    .forEach((b) => b.classList.toggle('active', b.dataset.color === v));
}
function bindColorPickers() {
  for (const kind of ['plan', 'task']) {
    const box = $(kind + 'ColorPicker');
    if (!box) continue;
    box.querySelectorAll('.swatch').forEach((b) => { b.onclick = () => setColorValue(kind, b.dataset.color); });
    setColorValue(kind, '');
  }
}

// ---------- v24：访问权限（分层控制 / IP 规则 / 可信设备 / 一次性授权码） ----------
async function loadAccess() {
  try { state.access = await api('/api/access'); renderAccess(); }
  catch (e) { const c = $('accessStateChip'); if (c) c.textContent = '读取失败'; uiAlert(e.message); }
}
function renderAccess() {
  const a = state.access || { whitelist: [], blacklist: [], currentIp: '', devices: [], enabled: false, strict: false };
  $('accessCurrentIp').textContent = a.currentIp || '—';
  $('accessStateChip').textContent = a.strict ? '严格模式（仅白名单 IP）' : '分层防护（身份 + 可信设备）';
  ['accessRememberNetwork', 'accessDeviceCodeBtn', 'allowAdd', 'denyAdd', 'accessAddCurrent'].forEach((id) => {
    const el = $(id); if (el) el.hidden = !caps.super;
  });
  const draw = (id, list, kind, countId) => {
    $(countId).textContent = list.length + ' 条';
    $(id).innerHTML = list.length
      ? list.map((r) => `<div class="access-item"><code>${esc(r.ip)}</code><span class="muted">${esc(r.note || '')}</span>${caps.super ? `<button type="button" data-access-del="${esc(r.ip)}" data-access-kind="${kind}">移除</button>` : ''}</div>`).join('')
      : '<div class="muted">暂无记录</div>';
    $(id).querySelectorAll('button[data-access-del]').forEach((b) => {
      b.onclick = async () => {
        if (!await uiConfirm('确定从' + (kind === 'whitelist' ? '可信网络（白名单）' : '拒绝访问（黑名单）') + '移除 ' + b.dataset.accessDel + '？', { title: '移除访问规则', danger: true })) return;
        try { await api('/api/access/remove', 'POST', { kind: b.dataset.accessKind, ip: b.dataset.accessDel }); await loadAccess(); }
        catch (e) { uiAlert(e.message); }
      };
    });
  };
  draw('allowList', a.whitelist || [], 'whitelist', 'allowCount');
  draw('denyList', a.blacklist || [], 'blacklist', 'denyCount');
  const seenDev = new Set();
  const devices = (a.devices || []).filter((d) => {
    const k = [d.username || '', d.label || '', d.lastIp || ''].join('|');
    if (seenDev.has(k)) return false;
    seenDev.add(k); return true;
  });
  $('deviceCount').textContent = devices.length + ' 台';
  $('deviceList').innerHTML = devices.length
    ? devices.map((d) => `<div class="access-item"><code>${esc(d.label || d.username || '设备')}</code><span class="muted">${esc(d.lastIp || '')}${d.current ? ' · 当前设备' : ''} · ${esc(d.lastSeenAt || '')}</span>${caps.super ? `<button type="button" data-device-del="${esc(d.id)}">移除</button>` : ''}</div>`).join('')
    : '<div class="muted">暂无已信任设备（在可信网络或输入授权码登录后自动登记）</div>';
  $('deviceList').querySelectorAll('button[data-device-del]').forEach((b) => {
    b.onclick = async () => {
      if (!await uiConfirm('确定取消这台设备的信任？取消后该设备在新网络登录需要重新授权。', { title: '移除可信设备', danger: true })) return;
      try { await api('/api/access/device/remove', 'POST', { id: b.dataset.deviceDel }); await loadAccess(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  if (a.strict) {
    const box = $('accessGrantBox');
    if (box) { box.hidden = false; box.innerHTML = '<span>严格模式已开启：仅白名单 IP 可访问；可在 Cloudflare 后台移除 IP_STRICT 环境变量恢复分层防护。</span>'; }
  }
}
function bindAccessActions() {
  const tab = $('accessTabBtn');
  if (tab) tab.hidden = !caps.super;
  const add = async (kind, ip) => {
    if (!ip) { uiAlert('请填写 IP 地址'); return; }
    if (!await uiConfirm('确定把 ' + ip + ' 加入' + (kind === 'whitelist' ? '可信网络（白名单）' : '拒绝访问（黑名单）') + '？', { title: '添加访问规则', danger: kind === 'whitelist' })) return;
    try { await api('/api/access/add', 'POST', { kind, ip }); await loadAccess(); }
    catch (e) { uiAlert(e.message); }
  };
  $('allowAdd').onclick = () => add('whitelist', $('allowIp').value.trim());
  $('denyAdd').onclick = () => add('blacklist', $('denyIp').value.trim());
  $('accessAddCurrent').onclick = () => add('whitelist', String(state.access?.currentIp || '').trim());
  $('accessRememberNetwork').onclick = async () => {
    if (!await uiConfirm('把当前网络（/24 网段）加入可信网络？该网段登录时可自动信任设备，无需逐 IP 添加。', { title: '记住当前网络' })) return;
    try {
      const r = await api('/api/access/remember-network', 'POST', {});
      uiAlert(r.existed ? `当前网络 ${r.ip} 已在可信网络中` : `已记住当前网络 ${r.ip}`);
      await loadAccess();
    } catch (e) { uiAlert(e.message); }
  };
  $('accessDeviceCodeBtn').onclick = async () => {
    if (!await uiConfirm('生成一次性设备授权码？5 分钟内有效、使用一次后失效，请仅告知本人。', { title: '生成设备授权码' })) return;
    try {
      const r = await api('/api/access/device-code', 'POST', {});
      const box = $('accessGrantBox');
      if (box) { box.hidden = false; box.innerHTML = `<span>设备授权码：<b>${esc(r.code)}</b></span><span class="muted">5 分钟内有效，仅可使用一次</span>`; }
    } catch (e) { uiAlert(e.message); }
  };
}
