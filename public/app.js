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
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

let state = { plans: [], standaloneTasks: [], steps: {}, suggestions: [], backlog: [], account: {}, reminders: [], users: [], requests: [], resetRequests: [] };
let caps = { requests: false, admin: false, logs: false, resetReq: false };
let currentTaskId = null;
let summaryCache = {};
let authMode = 'login';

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
async function api(path, method = 'GET', body, timeoutMs = 15000) {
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
      throw new Error(data.error || '请求失败');
    }
    if (method !== 'GET') scheduleLogRefresh();
    return data;
  } finally {
    apiPending--;
    if (method !== 'GET') hideMask();
    if (apiPending === 0) clearBusy();
  }
}
// 20 分钟无任何操作：主动退出并回到登录页，与服务端会话空闲上限一致
const IDLE_LIMIT_MS = 20 * 60 * 1000;
let lastActiveAt = Date.now();
['pointerdown', 'keydown', 'input', 'scroll', 'wheel'].forEach((ev) =>
  document.addEventListener(ev, () => { lastActiveAt = Date.now(); }, { passive: true }));
setInterval(() => {
  if ($('appMain').hidden || Date.now() - lastActiveAt < IDLE_LIMIT_MS) return;
  lastActiveAt = Date.now();
  api('/api/auth/logout', 'POST', {}).catch(() => {});
  showAuth('已 20 分钟未操作，请重新登录');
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
// 默认「最新时间」；「自定义顺序」保留移动排序的结果，「按优先级」按优先级分组
const sortByChoice = (arr, choice) => choice === 'priority'
  ? [...arr].sort((a, b) => (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1))
  : choice === 'custom' ? arr : byRecent(arr);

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
  const info = pageState[key + ':info'] || { page: 1, pages: 1, total: 0 };
  if (info.pages <= 1) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  const p = info.page, last = info.pages;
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
    b.onclick = () => { pageState[key] = Number(b.dataset.pg); rerender(); };
  });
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
// 数据来自后端计算层 state.todayCards：昨日漏打卡自动置顶，黄卡解释休息日、红卡解释滚入今日，
// 逾期显示天数并给「立即完成 / 调整计划」两个出口；补记最近 6 天带「补」标、按真实日期参与推算。
function renderToday() {
  const tc = state.todayCards || { cards: [], streak: 0, missedThisWeek: 0, restAvailable: true, yesterdayMissed: false };
  const cards = tc.cards || [];
  const overdueN = cards.filter((c) => c.overdue > 0).length;
  $('todayCount').textContent = `${cards.length} 件待处理${overdueN ? ` · ${overdueN} 件逾期` : ''}`;
  $('todayCount').classList.toggle('has-overdue', overdueN > 0);
  const note = $('todayCardsNote');
  if (tc.yesterdayMissed) {
    note.hidden = false;
    note.className = 'today-note ' + (tc.restAvailable ? 'rest' : 'roll');
    note.textContent = tc.restAvailable
      ? `昨天没有打卡，已自动使用本周 1 个休息日，连续 ${tc.streak} 天不中断。`
      : `本周休息日已用过，昨天的目标滚入今日，连续天数重新计算。`;
  } else { note.hidden = true; note.textContent = ''; }
  const maxDay = localDay();
  const minDay = new Date(Date.parse(maxDay + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0, 10);
  // 今日清单保留后端业务顺序（昨日漏打卡置顶、逾期靠前），同样按 10 条分页
  const pg = pageSlice('today', cards);
  $('todayList').innerHTML = pg.items.length ? pg.items.map((c, i) => {
    const tone = c.tone === 'rest' ? 'rest' : c.tone === 'roll' ? 'roll' : c.overdue > 0 ? 'overdue' : 'today';
    const dday = c.overdue > 0 ? `逾期 ${c.overdue} 天` : c.due === maxDay ? '今天截止' : `还有 ${Math.round((Date.parse(c.due + 'T00:00:00Z') - Date.parse(maxDay + 'T00:00:00Z')) / 86400000)} 天`;
    return `<div class="today-row ${tone} ${c.pinned ? 'pinned' : ''}" data-task="${esc(c.taskId)}">
      <span class="today-no">${String((pg.page - 1) * PAGE_SIZE + i + 1).padStart(2, '0')}</span>
      <div class="today-main">
        <div class="today-title"><span class="color-dot c-${esc(c.color)}"></span>${priorityTag(c.priority)}<span>${esc(c.title)}</span>${c.pinned ? '<span class="pin-tag">已置顶</span>' : ''}</div>
        <div class="today-meta">
          <span>${esc(c.planTitle)}</span><span>截止 ${esc(c.due)}</span><span class="dday">${esc(dday)}</span>
          <span>连续 ${c.streak} 天</span>
          ${c.restUsed ? '<span class="rest-tip">温和黄卡：本周休息日已自动使用</span>' : ''}
          ${c.tone === 'roll' ? '<span class="roll-tip">红卡：昨日漏打卡已滚入今日</span>' : ''}
        </div>
      </div>
      <div class="today-acts">
        <button type="button" data-today-go="${esc(c.taskId)}">去执行</button>
        <button type="button" data-today-done="${esc(c.taskId)}">立即完成</button>
        <button type="button" data-today-adjust="${esc(c.taskId)}">调整计划</button>
        <button type="button" data-today-makeup="${esc(c.taskId)}">补记</button>
      </div>
      <div class="makeup-box" hidden>
        <label>日期 <input type="date" class="mk-day" min="${minDay}" max="${maxDay}" value="${maxDay}" /></label>
        <label>分钟 <input type="number" class="mk-min" min="1" max="1440" value="25" /></label>
        <button type="button" data-makeup-ok="${esc(c.taskId)}">确认补记</button>
      </div>
    </div>`;
  }).join('') : '<div class="today-empty">今天没有待处理的事。可以先去「目标」里定一件小事，或者给自己留一点休息。</div>';
  const root = $('todayList');
  root.querySelectorAll('button[data-today-go]').forEach((btn) => {
    btn.onclick = () => {
      currentTaskId = btn.dataset.todayGo;
      renderExecution(); renderExecTaskList();
      $('execSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('execSection').classList.add('exec-flash');
      setTimeout(() => $('execSection').classList.remove('exec-flash'), 1200);
    };
  });
  root.querySelectorAll('button[data-today-done]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/tasks/${btn.dataset.todayDone}/start`, 'POST', {}).catch(() => {}); await api(`/api/tasks/${btn.dataset.todayDone}/complete`, 'POST', {}); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  root.querySelectorAll('button[data-today-adjust]').forEach((btn) => {
    btn.onclick = async () => {
      const next = new Date(Date.parse(maxDay + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
      const v = await uiPrompt('把截止日调整到', next, dateInputOpt('调整截止日'));
      if (!v) return;
      try { await api(`/api/tasks/${btn.dataset.todayAdjust}/adjust`, 'POST', { dueDate: v }); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  root.querySelectorAll('button[data-today-makeup]').forEach((btn) => {
    btn.onclick = () => { const box = btn.closest('.today-row').querySelector('.makeup-box'); box.hidden = !box.hidden; };
  });
  root.querySelectorAll('button[data-makeup-ok]').forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest('.today-row');
      try {
        await api('/api/checkins', 'POST', { taskId: btn.dataset.makeupOk,
          day: row.querySelector('.mk-day').value, minutes: Number(row.querySelector('.mk-min').value) || 0 });
        await load();
      } catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('today', root, renderToday, '件待处理');
}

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

function itemActions(id, kind, voided, extra = '') {
  if (voided) return '';
  const mv = `<button class="mv-btn" data-move="up" data-kind="${kind}" data-id="${esc(id)}" title="上移">↑</button><button class="mv-btn" data-move="down" data-kind="${kind}" data-id="${esc(id)}" title="下移">↓</button>`;
  return `<div class="item-actions">${mv}${extra}</div>`;
}

function renderPlans() {
  const bm = backlogMap();
  const list = sortByChoice(state.plans, $('planSort').value);
  const pg = pageSlice('plans', list);
  $('planList').innerHTML = pg.items.map((p) => {
    const done = (p.tasks || []).filter((t) => t.status === 'done').length;
    const voided = p.status === 'voided';
    const source = p.source_backlog_id && bm[p.source_backlog_id] ? ` · 来自预备：${esc(bm[p.source_backlog_id])}` : '';
    const due = dateOnly(p.target_date);
    const dueText = due ? ` · 截止 ${esc(due)}` : '';
    const acts = voided ? '' : `<button data-plan-act="void" data-id="${esc(p.id)}">作废</button><button data-plan-act="delete" data-id="${esc(p.id)}">删除</button>`;
    return `<div class="item ${voided ? 'voided' : ''}" data-id="${esc(p.id)}">
      <div class="item-title"><span class="color-dot c-${esc(p.color || 'teal')}"></span>${priorityTag(p.priority)}<span>${esc(p.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="item-meta"><span>${esc(p.start_at ? String(p.start_at).slice(0, 10) : '未设开始日')} → ${esc(due || '未设截止日')}</span><span><b>${done}/${(p.tasks || []).length}</b> 完成</span>${source ? `<span>${source}</span>` : ''}</div>
      ${itemActions(p.id, 'plans', voided, acts)}
    </div>`;
  }).join('') || '<div class="muted">还没有计划，先加一个</div>';
  bindMoves($('planList'));
  $('planList').querySelectorAll('button[data-plan-act]').forEach((btn) => {
    btn.onclick = async () => {
      const isDel = btn.dataset.planAct === 'delete';
      if (!await uiConfirm(isDel ? '确定删除这个计划？未执行的计划可删除，删除后不可恢复。' : '确定作废这个计划？作废后记录仍会保留。', { danger: isDel, title: isDel ? '删除计划' : '作废计划' })) return;
      try { await api(`/api/plans/${btn.dataset.id}/${isDel ? 'delete' : 'void'}`, 'POST', {}); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  const options = state.plans.filter((p) => p.status !== 'voided').map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('');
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
function renderExecTaskList() {
  const tasks = allTasks().filter((t) => {
    if (['voided', 'done', 'skipped'].includes(t.status)) return false;
    const plan = planOf(t.plan_id);
    return !plan || plan.status !== 'voided';
  });
  tasks.sort((a, b) => (a.status === 'doing' ? -1 : 0) - (b.status === 'doing' ? -1 : 0));
  if (currentTaskId && tasks.some((t) => t.id === currentTaskId)) { /* 保留当前选择 */ }
  else currentTaskId = tasks.length ? tasks[0].id : null;
  const pg = pageSlice('exec', tasks);
  $('execTaskList').innerHTML = pg.items.length ? pg.items.map((t) => {
    const running = t.status === 'doing' && !!t.run_active_since;
    const plan = planOf(t.plan_id);
    return `<button type="button" class="exec-task ${t.id === currentTaskId ? 'active' : ''} ${running ? 'running' : ''}" data-exec-task="${esc(t.id)}">
      <span class="color-dot c-${esc(t.color || 'teal')}"></span>
      <span class="exec-task-title">${esc(t.title)}</span>
      <span class="exec-task-meta">${esc(plan ? plan.title : '独立任务')} · ${esc(statusName[t.status] || t.status)}${t.due_at ? ` · 截止 ${esc(dateOnly(t.due_at))}` : ''}</span>
    </button>`;
  }).join('') : '<div class="muted">还没有可执行的任务，去「目标」里新建一个吧</div>';
  $('execTaskList').querySelectorAll('button[data-exec-task]').forEach((btn) => {
    btn.onclick = () => { currentTaskId = btn.dataset.execTask; renderExecution(); renderExecTaskList(); };
  });
  pagerUI('exec', $('execTaskList'), renderExecTaskList, '个任务');
}

function renderTaskList() {
  const bm = backlogMap();
  const list = sortByChoice(allTasks(), $('taskSort').value);
  const pg = pageSlice('tasks', list);
  $('taskList').innerHTML = pg.items.map((t) => {
    const voided = t.status === 'voided';
    const plan = planOf(t.plan_id);
    const planInfo = plan ? `所属计划：<b>${esc(plan.title)}</b>` : '独立任务（无所属计划）';
    const source = t.source_backlog_id && bm[t.source_backlog_id] ? ` · 预备：${esc(bm[t.source_backlog_id])}` : '';
    const steps = state.steps?.[t.id] || [];
    const canDelete = t.status === 'todo' && !t.run_started_at;
    // 任务列表直接控制开始，不再需要先「选中」再到执行台操作
    const startAct = t.status === 'todo' ? `<button data-task-act="start" data-id="${esc(t.id)}" class="primary">开始</button>`
      : t.status === 'doing' ? `<button data-task-act="focus" data-id="${esc(t.id)}">去执行台</button>` : '';
    const acts = voided ? '' : `${startAct}<button data-task-act="void" data-id="${esc(t.id)}">作废</button>${canDelete ? `<button data-task-act="delete" data-id="${esc(t.id)}">删除</button>` : ''}`;
    return `<div class="item ${voided ? 'voided' : ''} ${t.status === 'done' ? 'done' : ''}" data-id="${esc(t.id)}">
      <div class="item-title">${priorityTag(t.priority)}<span>${esc(t.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="item-meta"><span>${statusName[t.status] || t.status}</span><span>${planInfo}</span><span>预估 <b>${t.estimate_minutes}</b> 分钟</span>${t.status === 'done' ? `<span>专注 ${fmtDur(t.actual_focus_sec || 0)}</span>` : ''}${source ? `<span>${source}</span>` : ''}</div>
      ${steps.length ? `<div class="item-meta"><span>步骤：${steps.map((s) => esc(s.content)).join(' → ')}</span></div>` : t.first_step ? `<div class="item-meta"><span>第一步：${esc(t.first_step)}</span></div>` : ''}
      ${itemActions(t.id, 'tasks', voided, acts)}
    </div>`;
  }).join('') || '<div class="muted">还没有任务</div>';
  bindMoves($('taskList'));
  $('taskList').querySelectorAll('button[data-task-act]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const act = btn.dataset.taskAct, id = btn.dataset.id;
      if (act === 'start' || act === 'focus') {
        try {
          if (act === 'start') await api(`/api/tasks/${id}/start`, 'POST', {});
          currentTaskId = id;
          await load();
          applyMenu('desk');
          $('execSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (err) { uiAlert(err.message); }
        return;
      }
      const isDel = act === 'delete';
      if (!await uiConfirm(isDel ? '确定删除这个任务？未执行的任务可删除，删除后不可恢复。' : '确定作废这个任务？作废后记录仍会保留。', { danger: isDel, title: isDel ? '删除任务' : '作废任务' })) return;
      try {
        await api(`/api/tasks/${id}/${isDel ? 'delete' : 'void'}`, 'POST', {});
        if (currentTaskId === id) currentTaskId = null;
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
    ['原计划时长', `${fmtDur(total)}（${t.estimate_minutes} 分钟）`],
    ['调整后目标', fmtDur((t.delay_count || 0) * 600 + total)],
    ['实际专注', fmtDur(t.actual_focus_sec || 0)],
    ['暂停', `${t.pause_count || 0} 次 / ${fmtDur(t.paused_sec || 0)}`],
    ['延期', `${t.delay_count || 0} 次`],
    ['实际完成', t.completed_at ? clockOf(t.completed_at) : '进行中']
  ];
  $('summaryRows').innerHTML = rows.map(([k, v]) => `<div>${k}　<b>${esc(v)}</b></div>`).join('');
  $('summaryText').textContent = summaryCache[t.id] || (t.status === 'done' ? gentleSummaryLocal(t) : null) || '完成任务后自动生成汇总描述。';
}

// 预备池：状态筛选 + 结构化卡片（收集信息 → 分析结果 → 明确去向）
let poolFilter = 'all';
const POOL_STATUS = { idea: '待分析', analyzed: '已分析', promoted: '已转正', dropped: '已放弃' };
const POOL_URGENCY = { urgent_important: '紧急且重要', urgent_not_important: '紧急不重要', not_urgent_important: '重要不紧急', not_urgent_not_important: '不紧急不重要' };
function renderBacklog() {
  const items = state.backlog || [];
  const n = (s) => items.filter((b) => b.status === s).length;
  $('backlogStats').innerHTML = `共 <b>${items.length}</b> 条　·　待分析 <b>${n('idea')}</b>　·　已分析 <b>${n('analyzed')}</b>　·　已转正 <b>${n('promoted')}</b>`;
  const shown = poolFilter === 'all' ? items : items.filter((b) => b.status === poolFilter);
  const pg = pageSlice('backlog', byRecent(shown));
  $('backlogList').innerHTML = pg.items.map((b) => {
    const a = b.analysis;
    const canUse = b.status !== 'promoted' && b.status !== 'dropped';
    const steps = a?.decomposition || [];
    const skills = a?.skills || [];
    const minutes = steps.reduce((s, x) => s + (Number(x.minutes) || 0), 0);
    const analysis = a ? `<div class="pool-analysis">
      <div class="pool-analysis-head"><span class="pool-kicker">分析结果</span><span class="muted">${esc(providerLabel(a.provider))}</span></div>
      <p class="pool-summary">${esc(a.summary || '—')}</p>
      <div class="pool-analysis-grid">
        <div class="pool-block">
          <span class="pool-kicker">拆解步骤 · ${steps.length} 步 / 约 ${minutes} 分钟</span>
          ${steps.length ? `<ol class="pool-steps">${steps.map((s, i) => `<li><b>${i + 1}.</b><span>${esc(s.step)}</span><em>${Number(s.minutes) || 0} 分</em><small>${esc(s.reason || '')}</small></li>`).join('')}</ol>` : '<p class="muted">暂无拆解</p>'}
        </div>
        <div class="pool-block">
          <span class="pool-kicker">预计周期</span>
          <p class="pool-cycle">${esc(a.cycle?.label || '—')}</p>
          <p class="muted">${esc(a.cycle?.reason || '')}</p>
        </div>
      </div>
      ${skills.length ? `<div class="pool-block"><span class="pool-kicker">技能补齐</span><ul class="pool-skills">${skills.map((s) => `<li><b>${esc(s.name)}</b><em>${esc(s.level)} · ${Number(s.minutes) || 0} 分</em><span>${esc(s.suggestion)}｜${esc(s.reason)}</span></li>`).join('')}</ul></div>` : ''}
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
        <button data-act="to-task" data-id="${esc(b.id)}" class="${a ? 'primary' : ''}">转为独立任务</button>
        ${a ? `<button data-act="promote" data-id="${esc(b.id)}">转为计划</button>` : ''}` : ''}
      </div>
      <div class="pool-actions pool-minor">
        ${canUse && a ? `<button data-act="delete-analysis" data-id="${esc(b.id)}">删除分析</button>` : ''}
        ${canUse ? `<button data-act="drop" data-id="${esc(b.id)}">放弃</button>` : ''}
        <button data-act="delete" data-id="${esc(b.id)}">删除记录</button>
      </div>
    </article>`;
  }).join('') || '<div class="muted pool-none">这里还没有记录，先用上面的表单随手加一件想做的事</div>';
  $('backlogList').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.act;
      if (act === 'delete' && !await uiConfirm('确定删除这条预备计划记录？', { danger: true, title: '删除记录' })) return;
      if (act === 'delete-analysis' && !await uiConfirm('删除这份分析结果？删除后可重新分析。', { danger: true, title: '删除分析' })) return;
      if (act === 'promote' && !await uiConfirm('将按分析结果生成正式计划与任务，确定转为计划？')) return;
      try {
        const r = await api(`/api/backlog/${btn.dataset.id}/${act}`, 'POST', {});
        if (act === 'promote') uiAlert(`已转为执行计划，生成 ${r.tasks} 个任务`);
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
      <div class="title">${esc(s.content)}</div><div class="reason">为什么：${esc(s.reason)}</div>
      <div class="actions"><button data-id="${esc(s.id)}">采纳</button></div></div>`).join('') || '<div class="muted">暂无建议，添加几个任务后点「重新计算」</div>';
  $('suggestionList').querySelectorAll('button[data-id]').forEach((b) => {
    b.onclick = async () => { try { await api(`/api/suggestions/${b.dataset.id}/accept`, 'POST', {}); await load(); } catch (e) { uiAlert(e.message); } };
  });
  pagerUI('suggestions', $('suggestionList'), renderSuggestions, '条建议');
}

// ---------- 分组菜单：同类模块收进同一菜单，PC 侧栏 / 窄屏底部 Tab ----------
const MENU_GROUPS = [
  { key: 'desk', label: '工作台', sub: '今天要处理 · 执行台' },
  { key: 'goal', label: '目标', sub: '目标看板 · 计划 · 任务' },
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
  $('profileSection').hidden = true;
  $('profileOpen').textContent = '个人中心';
  document.querySelectorAll('[data-menu]').forEach((b) => b.classList.toggle('active', b.dataset.menu === activeMenu));
  revealSections();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function loadUsers() {
  if (!caps.admin) return;
  try {
    state.users = await api('/api/admin/users');
    const pg = pageSlice('users', byRecent(state.users));
    $('userTable').innerHTML = pg.items.map((u) => `<tr>
      <td class="no">${u.no}</td><td class="mono">${esc(u.username)}</td><td>${esc(u.nickname)}</td>
      <td class="mono">${esc(fmtTime(u.lastLoginAt))}</td>
      <td><span class="badge ${u.role === 'admin' ? 'badge-admin' : 'badge-user'}">${u.role === 'admin' ? '管理员' : '普通用户'}</span></td>
      <td>${u.isSuper ? '<span class="muted">超级账号</span>' : `<button data-role="${esc(u.userId)}" data-cur="${esc(u.role)}">${u.role === 'admin' ? '取消管理员' : '设为管理员'}</button>`}<button data-reset="${esc(u.userId)}">重置密码</button>${u.canDelete ? `<button class="danger-ghost" data-del-user="${esc(u.userId)}" data-name="${esc(u.username)}">删除账号</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无用户</td></tr>';
    $('userTable').querySelectorAll('button[data-role]').forEach((b) => {
      b.onclick = async () => {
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
    // 删除账号：仅超级账号可见，删除后该账号凭证、会话与业务数据一并清除
    $('userTable').querySelectorAll('button[data-del-user]').forEach((b) => {
      b.onclick = async () => {
        if (!await uiConfirm(`确定删除账号「${b.dataset.name}」？删除后该账号无法再登录，其数据将一并清除。`, { danger: true, title: '删除账号' })) return;
        try { await api(`/api/admin/users/${b.dataset.delUser}/delete`, 'POST', {}); uiAlert('账号已删除'); await loadUsers(); await loadResetRequests(); }
        catch (e) { uiAlert(e.message); }
      };
    });
    pagerUI('users', $('userTable').closest('.table-wrap'), loadUsers, '个账号');
  } catch (e) { $('userTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
}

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
async function loadResetRequests() {
  if (!caps.resetReq) return;
  try {
    state.resetRequests = await api('/api/admin/reset-requests');
    renderResetReqNotice();
    const pg = pageSlice('resetReq', byRecent(state.resetRequests));
    $('resetReqTable').innerHTML = pg.items.map((r) => `<tr>
      <td class="no">${r.no}</td><td class="mono">${esc(r.username)}</td><td>${esc(r.nickname)}</td>
      <td class="mono">${esc(fmtTime(r.createdAt))}</td>
      <td><span class="badge ${r.status === 'handled' ? 'badge-resolved' : 'badge-open'}">${r.status === 'handled' ? '已处理' : '待处理'}</span></td>
      <td>${r.status === 'pending' ? `<button data-handle="${esc(r.id)}">标记已处理</button><button data-goto-user="${esc(r.userId)}">去重置密码</button>` : `<span class="muted">${esc(r.handledBy || '')}</span>`}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无重置密码请求</td></tr>';
    $('resetReqTable').querySelectorAll('button[data-handle]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`/api/admin/reset-requests/${b.dataset.handle}/handle`, 'POST', {}); await loadResetRequests(); }
        catch (e) { uiAlert(e.message); }
      };
    });
    $('resetReqTable').querySelectorAll('button[data-goto-user]').forEach((b) => {
      b.onclick = () => {
        $('userTable').scrollIntoView({ behavior: 'smooth', block: 'center' });
        const row = [...$('userTable').querySelectorAll('button[data-reset]')].find((x) => x.dataset.reset === b.dataset.gotoUser);
        if (row) {
          row.focus(); row.classList.add('focus-flash');
          setTimeout(() => row.classList.remove('focus-flash'), 1200);
        }
      };
    });
    pagerUI('resetReq', $('resetReqTable').closest('.table-wrap'), loadResetRequests, '条请求');
  } catch (e) { $('resetReqHint').textContent = '请求列表加载失败，点击重试'; $('resetReqTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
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

async function loadRequests() {
  if (!caps.requests) return;
  try {
    state.requests = await api('/api/requests');
    const pg = pageSlice('requests', byRecent(state.requests));
    $('requestTable').innerHTML = pg.items.map((r) => `<tr>
      <td class="no">${r.no}</td><td>${esc(r.author)}${r.mine ? ' <span class="muted">(我)</span>' : ''}</td>
      <td class="cell-long">${longCell(r.description)}</td><td class="cell-long">${longCell(r.expected || '—')}</td>
      <td><span class="badge ${r.status === 'resolved' ? 'badge-resolved' : 'badge-open'}">${r.status === 'resolved' ? '已解决' : '待处理'}</span></td>
      <td>${r.canResolve ? `<button data-resolve="${esc(r.id)}">已解决</button>` : ''}${r.canActivate ? `<button data-activate="${esc(r.id)}">激活</button>` : ''}${r.canEdit ? `<button data-edit="${esc(r.id)}">编辑</button><button data-del-req="${esc(r.id)}">删除</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">还没有改进建议，欢迎提交第一条</td></tr>';
    bindLongToggles($('requestTable'));
    $('requestTable').querySelectorAll('button[data-resolve]').forEach((b) => {
      b.onclick = async () => { try { await api(`/api/requests/${b.dataset.resolve}/resolve`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); } };
    });
    // 激活：验证已解决的建议未实际解决时，退回未解决态，按钮与状态恢复一致
    $('requestTable').querySelectorAll('button[data-activate]').forEach((b) => {
      b.onclick = async () => { try { await api(`/api/requests/${b.dataset.activate}/activate`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); } };
    });
    $('requestTable').querySelectorAll('button[data-edit]').forEach((b) => {
      b.onclick = () => enterReqEdit(b.dataset.edit);
    });
    $('requestTable').querySelectorAll('button[data-del-req]').forEach((b) => {
      b.onclick = async () => {
        if (!await uiConfirm('确定删除这条建议？', { danger: true, title: '删除建议' })) return;
        try { await api(`/api/requests/${b.dataset.delReq}/delete`, 'POST', {}); await loadRequests(); } catch (e) { uiAlert(e.message); }
      };
    });
    pagerUI('requests', $('requestTable').closest('.table-wrap'), loadRequests, '条建议');
  } catch (e) { $('requestTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
}

// ---------- 目标看板：完成率 / 连续打卡 / 预计完成日 / 提前或拖后 / 配色 / 移动顺序 ----------
function renderGoalBoard() {
  // 目标看板按计划创建时间倒序；关联计划里的 created_at 作为排序依据
  const goals = byRecent((state.goals || []).map((g) => ({ ...g, createdAt: planOf(g.planId)?.created_at })));
  const pg = pageSlice('goals', goals);
  $('goalBoard').innerHTML = pg.items.length ? pg.items.map((g, i) => {
    const finish = g.finishDelta == null ? '' : g.finishDelta > 0
      ? `<span class="goal-finish ahead">提前 ${g.finishDelta} 天完成</span>`
      : g.finishDelta < 0 ? `<span class="goal-finish late">拖后 ${-g.finishDelta} 天完成</span>`
        : '<span class="goal-finish ontime">按截止日完成</span>';
    const total = g.goalTotal ? `${g.done}/${g.goalTotal} ${esc(g.goalUnit || '')}` : `${g.done}/${g.total}`;
    return `<div class="goal-card c-${esc(g.color)}" data-goal="${esc(g.planId)}">
      <div class="goal-top"><span class="goal-no">${String((pg.page - 1) * PAGE_SIZE + i + 1).padStart(2, '0')}</span>
        <div class="goal-name"><b>${esc(g.title)}</b>${priorityTag(g.priority)}</div>
        <div class="goal-mv"><button data-goal-move="up" data-goal-id="${esc(g.planId)}" title="上移">↑</button><button data-goal-move="down" data-goal-id="${esc(g.planId)}" title="下移">↓</button></div>
      </div>
      <div class="goal-rate"><div class="goal-rate-num">${g.rate}<small>%</small></div>
        <div class="goal-bar"><i data-goal-w="${Math.min(100, Math.round(g.rate / 5) * 5)}"></i></div>
      </div>
      <div class="goal-metrics">
        <span>完成 <b>${esc(total)}</b></span><span>连续打卡 <b>${g.streak}</b> 天</span>
        <span>预计完成 <b>${esc(g.eta || '待积累节奏')}</b></span><span>打卡 <b>${g.checkinCount}</b> 次 / <b>${g.minutes}</b> 分钟</span>
      </div>
      <div class="goal-foot"><span>${esc(g.startDate || '未设开始日')} → ${esc(g.dueDate || '未设截止日')}</span>${finish}
        <button data-goal-adjust="${esc(g.planId)}">调整计划</button></div>
    </div>`;
  }).join('') : '<div class="muted">还没有目标。在「计划」里新建一个有开始日与截止日的目标，进度会出现在这里。</div>';
  $('goalBoard').querySelectorAll('button[data-goal-move]').forEach((b) => {
    b.onclick = async () => {
      try { await api(`/api/plans/${b.dataset.goalId}/move`, 'POST', { direction: b.dataset.goalMove }); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  $('goalBoard').querySelectorAll('button[data-goal-adjust]').forEach((b) => {
    b.onclick = async () => {
      const g = (state.goals || []).find((x) => x.planId === b.dataset.goalAdjust);
      if (!g) return;
      const v = await uiPrompt('新的截止日', g.dueDate || localDay(), dateInputOpt('调整截止日'));
      if (!v) return;
      try { await api(`/api/plans/${b.dataset.goalAdjust}/meta`, 'POST', { targetDate: `${v}T18:00` }); await load(); }
      catch (e) { uiAlert(e.message); }
    };
  });
  pagerUI('goals', $('goalBoard'), renderGoalBoard, '个目标');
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
    renderToday(); renderBacklog(); renderSuggestions(); renderExecution();
    renderGoalBoard(); renderWeekly();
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
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { username: $('authUser').value.trim(), password: $('authPass').value, captchaId: $('captchaImg').dataset.id, captchaText: $('authCaptcha').value };
  $('authErr').textContent = '';
  if (!USER_RE.test(body.username)) { $('authErr').textContent = '账号需为 2–40 位中文、字母、数字或下划线'; return; }
  try { await api('/api/auth/login', 'POST', body); await enterApp(); }
  catch (err) { $('authErr').textContent = err.message; refreshCaptcha('auth'); }
});
$('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    username: $('regUser').value.trim(), nickname: $('regNickname').value.trim(),
    password: $('regPass').value, confirmPassword: $('regConfirm').value,
    captchaId: $('regCaptchaImg').dataset.id, captchaText: $('regCaptcha').value
  };
  $('regErr').textContent = '';
  if (!USER_RE.test(body.username)) { $('regErr').textContent = '账号需为 2–40 位中文、字母、数字或下划线'; return; }
  if (body.nickname.length < 1 || body.nickname.length > 24 || /[<>"'&\r\n]/.test(body.nickname)) { $('regErr').textContent = '昵称需为 1–24 个字符，且不能包含特殊符号'; return; }
  const pe = pwdErr(body.password);
  if (pe) { $('regErr').textContent = pe; return; }
  if (body.password !== body.confirmPassword) { $('regErr').textContent = '两次输入的密码不一致'; return; }
  try { await api('/api/auth/register', 'POST', body); await enterApp(); }
  catch (err) { $('regErr').textContent = err.message; refreshCaptcha('reg'); }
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
  try {
    const r = await api('/api/account/nickname', 'POST', { nickname: $('profileNickname').value.trim() });
    state.account.nickname = r.nickname;
    $('profileErr').textContent = '';
    uiAlert('昵称已更新');
  } catch (e) { $('profileErr').textContent = e.message; }
};
$('openPwdBtn').onclick = () => { $('pwdBox').hidden = false; refreshCaptcha('profile'); };
$('changePwdBtn').onclick = async () => {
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
$('addPlanBtn').onclick = () => toggleForm($('planForm'), $('addPlanBtn'), '+ 新建计划', '收起表单');
$('addTaskBtn').onclick = () => toggleForm($('taskForm'), $('addTaskBtn'), '+ 新建任务', '收起表单');
document.querySelectorAll('[data-close-form]').forEach((btn) => {
  btn.onclick = () => {
    const form = $(btn.dataset.closeForm);
    form.hidden = true;
    if (form === $('planForm')) $('addPlanBtn').textContent = '+ 新建计划';
    if (form === $('taskForm')) $('addTaskBtn').textContent = '+ 新建任务';
  };
});
function addStepInput(value = '') {
  const box = $('stepsInputs');
  const row = document.createElement('div');
  row.className = 'step-input';
  row.innerHTML = `<span>${box.children.length + 1}.</span><input placeholder="第 ${box.children.length + 1} 步做什么，例如：读完第 1 节并记下要点" value="${esc(value)}" /><button type="button">移除</button>`;
  row.querySelector('button').onclick = () => { row.remove(); renumberSteps(); };
  box.appendChild(row);
}
function renumberSteps() {
  [...$('stepsInputs').children].forEach((row, i) => {
    row.querySelector('span').textContent = `${i + 1}.`;
    row.querySelector('input').placeholder = `第 ${i + 1} 步做什么，例如：读完第 1 节并记下要点`;
  });
}
// 分步完成：默认隐藏输入框，点「分步完成」才展开；截止日大于当天时才出现该入口，且始终非必填
$('toggleSteps').onclick = () => {
  const open = $('stepsBox').hidden;
  $('stepsBox').hidden = !open;
  $('toggleSteps').setAttribute('aria-expanded', String(open));
  $('toggleSteps').textContent = open ? '收起分步' : '分步完成';
  if (open && !$('stepsInputs').children.length) addStepInput();
};
$('addStepBtn').onclick = () => addStepInput();
// 截止日决定显示哪一组可选字段：当天 → 预估时长（关联执行台倒计时与今日清单）；
// 未来 → 分步完成入口；过去 → 两者都不显示。切换日期时同步折叠分步框，避免残留隐藏输入。
function syncTaskFields() {
  const day = $('taskDue').value || localDay();
  const today = localDay();
  const isToday = day === today;
  const isFuture = day > today;
  $('estimateField').hidden = !isToday;
  $('stepsField').hidden = !isFuture;
  if (!isFuture) {
    $('stepsBox').hidden = true;
    $('toggleSteps').setAttribute('aria-expanded', 'false');
    $('toggleSteps').textContent = '分步完成';
  }
}
$('taskDue').onchange = syncTaskFields;

// ---------- 主流程事件 ----------
// 日期（YYYY-MM-DD）→ 北京时间当天 18:00 截止的 ISO，后端按真实日期参与连续天数与推算
const dueIsoFromDay = (day) => `${day}T10:00:00.000Z`;
$('planForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const startDay = $('planStart').value, endDay = $('planEnd').value;
  if (startDay && endDay && endDay < startDay) { uiAlert('截止日不能早于开始日'); return; }
  try {
    await api('/api/plans', 'POST', {
      title: $('planTitle').value, priority: $('planPriority').value, color: $('planColor').value,
      startDate: startDay ? `${startDay}T09:00` : null,
      targetDate: endDay ? `${endDay}T18:00` : localDay(),
      goalTotal: Number($('planGoalTotal').value) || 0, goalUnit: $('planGoalUnit').value.trim()
    });
    $('planTitle').value = ''; $('planGoalTotal').value = ''; $('planGoalUnit').value = '';
    toggleForm($('planForm'), $('addPlanBtn'), '+ 新建计划', '收起表单');
    await load();
  } catch (err) { uiAlert(err.message); }
});
$('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const steps = [...$('stepsInputs').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
  const day = $('taskDue').value || localDay();
  try {
    const r = await api('/api/tasks', 'POST', {
      planId: $('taskPlan').value, title: $('taskTitle').value, steps,
      estimateMinutes: day === localDay() ? (Number($('taskEstimate').value) || 25) : 25,
      priority: $('taskPriority').value, color: $('taskColor').value,
      dueAt: dueIsoFromDay(day)
    });
    $('taskTitle').value = ''; $('taskDue').value = localDay();
    $('stepsInputs').innerHTML = ''; $('stepsBox').hidden = true; $('toggleSteps').textContent = '分步完成';
    syncTaskFields();
    toggleForm($('taskForm'), $('addTaskBtn'), '+ 新建任务', '收起表单');
    currentTaskId = r.id;
    await load();
  } catch (err) { uiAlert(err.message); }
});
document.querySelectorAll('.controls button').forEach((b) => {
  b.onclick = async () => {
    const id = currentTaskId;
    if (!id) { uiAlert('请先从上方任务列表选择任务'); return; }
    try {
      const result = await api(`/api/tasks/${id}/${b.dataset.act}`, 'POST', {});
      if (b.dataset.act === 'complete') summaryCache[id] = result.summary;
      if (b.dataset.act === 'void') currentTaskId = null;
      await load();
    } catch (err) { uiAlert(err.message); }
  };
});
$('backlogForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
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
$('refreshUsers').onclick = loadUsers;
$('refreshResetReq').onclick = loadResetRequests;
$('refreshSuggestions').onclick = async () => { try { await api('/api/suggestions/refresh', 'POST', {}); await load(); } catch (e) { uiAlert(e.message); } };
$('planSort').onchange = renderPlans;
$('taskSort').onchange = renderTaskList;
// 周报：历史周切换、四栏保存、一键生成含环比与四栏的周报文本
$('refreshGoals').onclick = () => load();
$('weekSelect').onchange = () => { weeklyWeek = $('weekSelect').value; loadWeekly(weeklyWeek); };
$('saveWeekly').onclick = async () => {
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
  syncTaskFields();
})();
(function () { const d = new Date(); $('todayDate').textContent = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${['日','一','二','三','四','五','六'][d.getDay()]}`; })();
setInterval(() => { if (!$('appMain').hidden && currentTaskId) renderExecution(); }, 500);

// ---------- 备份 / 引擎状态 ----------
async function loadBackups() {
  try {
    const list = await api('/api/backups');
    const pg = pageSlice('backups', byRecent(list));
    $('backupList').innerHTML = pg.items.map((b) => `<div class="item"><div>${esc(fmtTime(b.createdAt))} <span class="muted">· ${(b.size / 1024).toFixed(1)} KB</span></div><div class="item-actions"><button data-restore="${esc(b.name)}">恢复到此备份</button></div></div>`).join('') || '<div class="muted">暂无备份</div>';
    $('backupList').querySelectorAll('button[data-restore]').forEach((btn) => {
      btn.onclick = async () => {
        if (!await uiConfirm('恢复后当前数据会被该备份覆盖（恢复前会先自动备份当前状态）。确定恢复？', { title: '恢复备份' })) return;
        try { await api('/api/restore', 'POST', { name: btn.dataset.restore }); await enterApp(); uiAlert('已恢复'); } catch (e) { uiAlert(e.message); }
      };
    });
    pagerUI('backups', $('backupList'), loadBackups, '份备份');
  } catch { /* guarded */ }
}
$('exportBtn').onclick = async () => {
  const pwd = $('exportPwd').value;
  if (pwd.length < 6) { uiAlert('备份密码至少 6 位'); return; }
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
  try {
    const r = await api('/api/import', 'POST', { blob: JSON.parse(await file.text()), password: $('importPwd').value, mode: $('importMode').value });
    await enterApp(); uiAlert(`导入完成：${Object.entries(r.counts).map(([k, v]) => `${k} ${v} 条`).join('，')}`);
  } catch (e) { uiAlert(e.message); }
};
$('backupNow').onclick = async () => { try { await api('/api/backup', 'POST', {}); await loadBackups(); uiAlert('已生成备份'); } catch (e) { uiAlert(e.message); } };

// ---------- 登录日志 / 操作日志（仅管理员） ----------
const EVENT_NAMES = {
  REGISTER: '注册账号', LOGIN_OK: '登录成功', LOGIN_FAIL: '登录失败',
  LOCKED: '账号临时锁定', LOGOUT: '退出登录', PASSWORD_CHANGE: '修改密码',
  ADMIN_RESET_PWD: '重置密码', ADMIN_ROLE: '调整管理员权限', RESTORE: '恢复备份',
  RESET_REQUEST: '申请重置密码', ADMIN_HANDLE_RESET_REQ: '处理重置密码请求',
  ADMIN_DELETE_USER: '删除账号'
};
let logCategory = 'login';
async function loadLogs() {
  if (!caps.logs) return;
  const all = $('logAll').checked ? '&scope=all' : '';
  try {
    const r = await api(`/api/logs/events?category=${logCategory}${all}`);
    const pg = pageSlice('logs', byRecent(r.items));
    $('logTable').innerHTML = pg.items.length
      ? pg.items.map((x) => `<tr><td class="mono">${esc(fmtTime(x.createdAt))}</td><td>${esc(x.username || '—')}</td><td>${esc(EVENT_NAMES[x.event] || x.event)}</td><td class="muted">${esc(x.detail || '')}</td><td class="mono">${esc(x.ip || '')}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
    pagerUI('logs', $('logTable').closest('.table-wrap'), loadLogs, '条记录');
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
    resetReq: !!state.account?.isAdmin && hasResetReq
  };
  $('requestSection').hidden = !caps.requests;
  $('adminSection').hidden = !caps.admin;
  $('logSection').hidden = !caps.logs;
  $('logAllWrap').hidden = !caps.logs;
  $('resetReqBox').hidden = !caps.resetReq;
  toggleResetReqPanel(false);
  // 管理员默认查看全部账号的操作记录，避免只看到自己而误以为日志没有更新
  if (caps.logs) $('logAll').checked = true;
  renderHeaderNav();
  applyMenu('desk');
  try { const s = await api('/api/status'); $('securityStatus').textContent = s.locked ? '已锁定' : s.hasPassword ? '已加密' : '未加密'; } catch { $('securityStatus').textContent = '状态未知'; }
  await load();
  await loadBackups(); await loadAiStatus();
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
