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
// 统一请求：超时保护 + 401 自动回到登录态，避免请求挂起时界面"卡住没反应"
async function api(path, method = 'GET', body) {
  apiPending++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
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
const sortByChoice = (arr, choice) => choice === 'priority'
  ? [...arr].sort((a, b) => (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1))
  : arr;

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

// ---------- 渲染：首屏「今天要处理」行动区（借鉴学习目标管理台） ----------
const TODAY_KIND = { overdue: '逾期', today: '今天', soon: '临近', anytime: '随时' };
function renderToday() {
  const { overdue, today, soon, anytime } = todayBuckets();
  const rows = [...overdue, ...today, ...soon, ...anytime.slice(0, 3)];
  const count = $('todayCount');
  count.textContent = `${rows.length} 件待处理${overdue.length ? ` · ${overdue.length} 件逾期` : ''}`;
  count.classList.toggle('has-overdue', overdue.length > 0);
  $('todayList').innerHTML = rows.length ? rows.map(({ t, kind, due }, i) => {
    const plan = planOf(t.plan_id);
    const when = due ? `${kind === 'overdue' ? '截止' : '计划'} ${fmtTime(new Date(due).toISOString())}` : '未设完成时间';
    const dday = due == null ? null : calendarDayDiff(due);
    const ddayText = dday == null ? '' : dday < 0 ? `逾期 ${-dday} 天` : dday === 0 ? '今天截止' : `还有 ${dday} 天`;
    return `<div class="today-row ${kind}">
      <span class="today-no">${String(i + 1).padStart(2, '0')}</span>
      <div class="today-main">
        <div class="today-title">${priorityTag(t.priority)}<span>${esc(t.title)}</span></div>
        <div class="today-meta"><span>${TODAY_KIND[kind]}</span><span>${esc(when)}</span><span>${plan ? esc(plan.title) : '独立任务'}</span>${t.first_step ? `<span>第一步：${esc(t.first_step)}</span>` : ''}</div>
      </div>
      ${ddayText ? `<span class="today-dday">${esc(ddayText)}</span>` : ''}
      <button type="button" class="today-go" data-today-go="${esc(t.id)}">去执行</button>
    </div>`;
  }).join('') : '<div class="today-empty">今天没有待处理的事。可以先去「计划」里定一件小事，或者给自己留一点休息。</div>';
  // 一键处理：选中该任务并滚到执行台，不做隐式写操作，避免误触改变数据
  $('todayList').querySelectorAll('button[data-today-go]').forEach((btn) => {
    btn.onclick = () => {
      currentTaskId = btn.dataset.todayGo;
      $('activeTask').value = currentTaskId;
      renderExecution();
      $('execSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('execSection').classList.add('exec-flash');
      setTimeout(() => $('execSection').classList.remove('exec-flash'), 1200);
    };
  });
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
  $('planList').innerHTML = list.map((p) => {
    const done = (p.tasks || []).filter((t) => t.status === 'done').length;
    const voided = p.status === 'voided';
    const source = p.source_backlog_id && bm[p.source_backlog_id] ? ` · 来自预备：${esc(bm[p.source_backlog_id])}` : '';
    const due = dateOnly(p.target_date);
    const dueText = due ? ` · 截止 ${esc(due)}` : '';
    const acts = voided ? '' : `<button data-plan-act="void" data-id="${esc(p.id)}">作废</button><button data-plan-act="delete" data-id="${esc(p.id)}">删除</button>`;
    return `<div class="item ${voided ? 'voided' : ''}" data-id="${esc(p.id)}">
      <div class="item-title">${priorityTag(p.priority)}<span>${esc(p.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="item-meta"><span>${typeName[p.type] || p.type}${dueText}</span><span><b>${done}/${(p.tasks || []).length}</b> 完成</span>${source ? `<span>${source}</span>` : ''}</div>
      ${itemActions(p.id, 'plans', voided, acts)}
    </div>`;
  }).join('') || '<div class="muted">还没有计划，先加一个</div>';
  bindMoves($('planList'));
  $('planList').querySelectorAll('button[data-plan-act]').forEach((btn) => {
    btn.onclick = async () => {
      const isDel = btn.dataset.planAct === 'delete';
      if (!confirm(isDel ? '确定删除这个计划？未执行的计划可删除，删除后不可恢复。' : '确定作废这个计划？作废后记录仍会保留。')) return;
      try { await api(`/api/plans/${btn.dataset.id}/${isDel ? 'delete' : 'void'}`, 'POST', {}); await load(); }
      catch (e) { alert(e.message); }
    };
  });
  const options = state.plans.filter((p) => p.status !== 'voided').map((p) => `<option value="${esc(p.id)}">${esc(p.title)}（${typeName[p.type] || p.type}）</option>`).join('');
  $('taskPlan').innerHTML = '<option value="">无（独立任务）</option>' + options;
}

function bindMoves(root) {
  root.querySelectorAll('button[data-move]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/${btn.dataset.kind}/${btn.dataset.id}/move`, 'POST', { direction: btn.dataset.move });
        await load();
      } catch (e) { alert(e.message); }
    };
  });
}

function renderTaskSelect() {
  const tasks = allTasks().filter((t) => {
    if (t.status === 'voided') return false;
    const plan = planOf(t.plan_id);
    return !plan || plan.status !== 'voided';
  });
  $('activeTask').innerHTML = tasks.map((t) => `<option value="${esc(t.id)}">${esc(t.title)} · ${statusName[t.status] || t.status}</option>`).join('') || '<option value="">还没有任务</option>';
  if (currentTaskId && tasks.some((t) => t.id === currentTaskId)) $('activeTask').value = currentTaskId;
  else if (tasks.length) { currentTaskId = tasks[0].id; $('activeTask').value = currentTaskId; }
  else currentTaskId = null;
}

function renderTaskList() {
  const bm = backlogMap();
  const list = sortByChoice(allTasks(), $('taskSort').value);
  $('taskList').innerHTML = list.map((t) => {
    const voided = t.status === 'voided';
    const plan = planOf(t.plan_id);
    const planInfo = plan ? `所属计划：<b>${esc(plan.title)}</b>` : '独立任务（无所属计划）';
    const source = t.source_backlog_id && bm[t.source_backlog_id] ? ` · 预备：${esc(bm[t.source_backlog_id])}` : '';
    const steps = state.steps?.[t.id] || [];
    const canDelete = t.status === 'todo' && !t.run_started_at;
    const acts = voided ? '' : `<button data-pick="${esc(t.id)}">选中</button><button data-task-act="void" data-id="${esc(t.id)}">作废</button>${canDelete ? `<button data-task-act="delete" data-id="${esc(t.id)}">删除</button>` : ''}`;
    return `<div class="item ${voided ? 'voided' : ''} ${t.status === 'done' ? 'done' : ''}" data-id="${esc(t.id)}">
      <div class="item-title">${priorityTag(t.priority)}<span>${esc(t.title)}</span>${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="item-meta"><span>${statusName[t.status] || t.status}</span><span>${planInfo}</span><span>预估 <b>${t.estimate_minutes}</b> 分钟</span>${t.status === 'done' ? `<span>专注 ${fmtDur(t.actual_focus_sec || 0)}</span>` : ''}${source ? `<span>${source}</span>` : ''}</div>
      ${steps.length ? `<div class="item-meta"><span>步骤：${steps.map((s) => esc(s.content)).join(' → ')}</span></div>` : t.first_step ? `<div class="item-meta"><span>第一步：${esc(t.first_step)}</span></div>` : ''}
      ${itemActions(t.id, 'tasks', voided, acts)}
    </div>`;
  }).join('') || '<div class="muted">还没有任务</div>';
  bindMoves($('taskList'));
  $('taskList').querySelectorAll('button[data-pick]').forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); currentTaskId = el.dataset.pick; $('activeTask').value = currentTaskId; renderExecution(); };
  });
  $('taskList').querySelectorAll('button[data-task-act]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const isDel = btn.dataset.taskAct === 'delete';
      if (!confirm(isDel ? '确定删除这个任务？未执行的任务可删除，删除后不可恢复。' : '确定作废这个任务？作废后记录仍会保留。')) return;
      try {
        await api(`/api/tasks/${btn.dataset.id}/${isDel ? 'delete' : 'void'}`, 'POST', {});
        if (currentTaskId === btn.dataset.id) currentTaskId = null;
        await load();
      } catch (err) { alert(err.message); }
    };
  });
}

function renderExecution() {
  const t = taskById($('activeTask').value);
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
  $('backlogList').innerHTML = shown.map((b) => {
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
      if (act === 'delete' && !confirm('确定删除这条预备计划记录？')) return;
      if (act === 'delete-analysis' && !confirm('删除这份分析结果？删除后可重新分析。')) return;
      if (act === 'promote' && !confirm('将按分析结果生成正式计划与任务，确定转为计划？')) return;
      try {
        const r = await api(`/api/backlog/${btn.dataset.id}/${act}`, 'POST', {});
        if (act === 'promote') alert(`已转为执行计划，生成 ${r.tasks} 个任务`);
        if (act === 'to-task') alert(`已转为独立任务：${r.title}`);
        await load();
      } catch (e) { alert(e.message); }
    };
  });
}

function renderSuggestions() {
  $('suggestionList').innerHTML = state.suggestions.map((s) => `
    <div class="card"><div class="tag">${esc(s.kind)} · 置信度 ${Number(s.confidence).toFixed(2)}</div>
      <div class="title">${esc(s.content)}</div><div class="reason">为什么：${esc(s.reason)}</div>
      <div class="actions"><button data-id="${esc(s.id)}">采纳</button></div></div>`).join('') || '<div class="muted">暂无建议，添加几个任务后点「重新计算」</div>';
  $('suggestionList').querySelectorAll('button[data-id]').forEach((b) => {
    b.onclick = async () => { try { await api(`/api/suggestions/${b.dataset.id}/accept`, 'POST', {}); await load(); } catch (e) { alert(e.message); } };
  });
}

async function loadReminders() {
  try {
    const list = await api('/api/reminders');
    $('reminderList').innerHTML = list.map((r) => `
      <div class="reminder-row">
        <div class="reminder-stage">${esc(r.stage)}${r.trigger_at ? `<br><span class="muted">${esc(fmtTime(r.trigger_at))}</span>` : ''}</div>
        <div class="reminder-main"><b>${esc(r.copy.title)}</b><span>${esc(r.copy.body)}</span></div>
        <div class="reminder-actions">${r.copy.actions.map((a) => `<button${r.stage === '追踪' && r.task ? ` data-reason="${esc(a)}" data-task="${esc(r.task.id)}"` : ''}>${esc(a)}</button>`).join('')}</div>
      </div>`).join('') || '<div class="muted">暂无提醒</div>';
    $('reminderList').querySelectorAll('button[data-reason]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`/api/tasks/${b.dataset.task}/reason`, 'POST', { reason: b.dataset.reason }); alert(`已记录：${b.dataset.reason}`); await load(); }
        catch (e) { alert(e.message); }
      };
    });
  } catch (e) { /* 提醒加载失败不阻断主流程 */ }
}

function renderHeaderNav() {
  const nav = $('headerNav');
  nav.innerHTML = '';
  // 与「核心工作区 / 辅助与管理」两段分区一致，导航按组收敛，重点落在首屏四组功能
  const group = (label) => {
    const s = document.createElement('span');
    s.className = 'nav-group'; s.textContent = label; nav.appendChild(s);
  };
  const add = (text, target) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.onclick = () => { target.hidden = false; target.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    nav.appendChild(b);
  };
  group('核心');
  add('今日概览', $('overviewSection'));
  add('提醒', $('reminderSection'));
  add('计划与任务', $('planSection'));
  add('执行台', $('execSection'));
  group('辅助');
  add('预备池', $('backlogSection'));
  add('建议', $('suggestionSection'));
  if (caps.admin) add('用户管理', $('adminSection'));
  if (caps.logs) add('日志', $('logSection'));
  if (caps.requests) add('功能改进', $('requestSection'));
  add('数据安全', $('securitySection'));
}

async function loadUsers() {
  if (!caps.admin) return;
  try {
    state.users = await api('/api/admin/users');
    $('userTable').innerHTML = state.users.map((u) => `<tr>
      <td class="no">${u.no}</td><td class="mono">${esc(u.username)}</td><td>${esc(u.nickname)}</td>
      <td class="mono">${esc(fmtTime(u.lastLoginAt))}</td>
      <td><span class="badge ${u.role === 'admin' ? 'badge-admin' : 'badge-user'}">${u.role === 'admin' ? '管理员' : '普通用户'}</span></td>
      <td>${u.isSuper ? '<span class="muted">超级账号</span>' : `<button data-role="${esc(u.userId)}" data-cur="${esc(u.role)}">${u.role === 'admin' ? '取消管理员' : '设为管理员'}</button>`}<button data-reset="${esc(u.userId)}">重置密码</button>${u.canDelete ? `<button class="danger-ghost" data-del-user="${esc(u.userId)}" data-name="${esc(u.username)}">删除账号</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无用户</td></tr>';
    $('userTable').querySelectorAll('button[data-role]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`/api/admin/users/${b.dataset.role}/role`, 'POST', { role: b.dataset.cur === 'admin' ? 'user' : 'admin' }); await loadUsers(); }
        catch (e) { alert(e.message); }
      };
    });
    $('userTable').querySelectorAll('button[data-reset]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('确定重置该用户密码？重置后原会话会全部失效。')) return;
        try { await api(`/api/admin/users/${b.dataset.reset}/reset-password`, 'POST', {}); alert('密码已重置'); await loadUsers(); await loadResetRequests(); }
        catch (e) { alert(e.message); }
      };
    });
    // 删除账号：仅超级账号可见，删除后该账号凭证、会话与业务数据一并清除
    $('userTable').querySelectorAll('button[data-del-user]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm(`确定删除账号「${b.dataset.name}」？删除后该账号无法再登录，其数据将一并清除。`)) return;
        try { await api(`/api/admin/users/${b.dataset.delUser}/delete`, 'POST', {}); alert('账号已删除'); await loadUsers(); await loadResetRequests(); }
        catch (e) { alert(e.message); }
      };
    });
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
    $('resetReqTable').innerHTML = state.resetRequests.map((r) => `<tr>
      <td class="no">${r.no}</td><td class="mono">${esc(r.username)}</td><td>${esc(r.nickname)}</td>
      <td class="mono">${esc(fmtTime(r.createdAt))}</td>
      <td><span class="badge ${r.status === 'handled' ? 'badge-resolved' : 'badge-open'}">${r.status === 'handled' ? '已处理' : '待处理'}</span></td>
      <td>${r.status === 'pending' ? `<button data-handle="${esc(r.id)}">标记已处理</button><button data-goto-user="${esc(r.userId)}">去重置密码</button>` : `<span class="muted">${esc(r.handledBy || '')}</span>`}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无重置密码请求</td></tr>';
    $('resetReqTable').querySelectorAll('button[data-handle]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`/api/admin/reset-requests/${b.dataset.handle}/handle`, 'POST', {}); await loadResetRequests(); }
        catch (e) { alert(e.message); }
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
    $('requestTable').innerHTML = state.requests.map((r) => `<tr>
      <td class="no">${r.no}</td><td>${esc(r.author)}${r.mine ? ' <span class="muted">(我)</span>' : ''}</td>
      <td class="cell-long">${longCell(r.description)}</td><td class="cell-long">${longCell(r.expected || '—')}</td>
      <td><span class="badge ${r.status === 'resolved' ? 'badge-resolved' : 'badge-open'}">${r.status === 'resolved' ? '已解决' : '待处理'}</span></td>
      <td>${r.canResolve ? `<button data-resolve="${esc(r.id)}">已解决</button>` : ''}${r.canActivate ? `<button data-activate="${esc(r.id)}">激活</button>` : ''}${r.canEdit ? `<button data-edit="${esc(r.id)}">编辑</button><button data-del-req="${esc(r.id)}">删除</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">还没有改进建议，欢迎提交第一条</td></tr>';
    bindLongToggles($('requestTable'));
    $('requestTable').querySelectorAll('button[data-resolve]').forEach((b) => {
      b.onclick = async () => { try { await api(`/api/requests/${b.dataset.resolve}/resolve`, 'POST', {}); await loadRequests(); } catch (e) { alert(e.message); } };
    });
    // 激活：验证已解决的建议未实际解决时，退回未解决态，按钮与状态恢复一致
    $('requestTable').querySelectorAll('button[data-activate]').forEach((b) => {
      b.onclick = async () => { try { await api(`/api/requests/${b.dataset.activate}/activate`, 'POST', {}); await loadRequests(); } catch (e) { alert(e.message); } };
    });
    $('requestTable').querySelectorAll('button[data-edit]').forEach((b) => {
      b.onclick = () => enterReqEdit(b.dataset.edit);
    });
    $('requestTable').querySelectorAll('button[data-del-req]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('确定删除这条建议？')) return;
        try { await api(`/api/requests/${b.dataset.delReq}/delete`, 'POST', {}); await loadRequests(); } catch (e) { alert(e.message); }
      };
    });
  } catch (e) { $('requestTable').innerHTML = `<tr><td colspan="6" class="err">${esc(e.message)}</td></tr>`; }
}

async function load() {
  try {
    state = { ...state, ...(await api('/api/bootstrap')) };
    // 统一刷新入口：所有渲染函数互不调用，按固定顺序读取最新 state 后各自渲染（单向调用链）
    renderOverview(); renderDueCountdown(); renderWeekStrip();
    renderPlans(); renderTaskSelect(); renderTaskList();
    renderToday(); renderBacklog(); renderSuggestions(); renderExecution();
  } catch (e) { alert(e.message); }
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
      alert(r.message || '重置密码请求已推送给管理员，请等待处理。');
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
function closeProfileView() {
  $('profileSection').hidden = true;
  [...document.querySelectorAll('main > section')].forEach((s) => {
    if (s.id === 'profileSection') return;
    if (s.id === 'adminSection') { s.hidden = !caps.admin; return; }
    if (s.id === 'logSection') { s.hidden = !caps.logs; return; }
    if (s.id === 'requestSection') { s.hidden = !caps.requests; return; }
    s.hidden = false;
  });
  $('profileOpen').textContent = '个人中心';
  revealSections();
}
$('profileOpen').onclick = () => $('profileSection').hidden ? showProfileView() : closeProfileView();
$('profileClose').onclick = closeProfileView;
$('saveNicknameBtn').onclick = async () => {
  try {
    const r = await api('/api/account/nickname', 'POST', { nickname: $('profileNickname').value.trim() });
    state.account.nickname = r.nickname;
    $('profileErr').textContent = '';
    alert('昵称已更新');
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
    alert('密码已修改，下次登录请用新密码');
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
  row.innerHTML = `<span>${box.children.length + 1}.</span><input placeholder="第 ${box.children.length + 1} 步要做什么" value="${esc(value)}" /><button type="button">移除</button>`;
  row.querySelector('button').onclick = () => { row.remove(); renumberSteps(); };
  box.appendChild(row);
}
function renumberSteps() {
  [...$('stepsInputs').children].forEach((row, i) => {
    row.querySelector('span').textContent = `${i + 1}.`;
    row.querySelector('input').placeholder = `第 ${i + 1} 步要做什么`;
  });
}
$('toggleSteps').onclick = () => {
  const open = $('stepsBox').hidden;
  $('stepsBox').hidden = !open;
  $('toggleSteps').setAttribute('aria-expanded', String(open));
  $('toggleSteps').textContent = open ? '收起多步' : '+ 添加更多步骤';
  if (open && !$('stepsInputs').children.length) addStepInput();
};
$('addStepBtn').onclick = () => addStepInput();

// ---------- 主流程事件 ----------
$('planForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const startAt = $('planStart').value;
  const endAt = $('planEnd').value;
  if (startAt && endAt && endAt < startAt) { alert('截止时间不能早于开始时间，请调整时间段'); return; }
  if (endAt && !startAt) { alert('请同时填写开始时间'); return; }
  try {
    await api('/api/plans', 'POST', {
      type: $('planType').value, title: $('planTitle').value,
      startDate: startAt || null,
      targetDate: endAt || localDay(),
      priority: $('planPriority').value
    });
    $('planTitle').value = ''; toggleForm($('planForm'), $('addPlanBtn'), '+ 新建计划', '收起表单');
    await load();
  } catch (err) { alert(err.message); }
});
$('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const steps = [$('taskFirstStep').value.trim(), ...[...$('stepsInputs').querySelectorAll('input')].map((i) => i.value.trim())].filter(Boolean);
  try {
    const r = await api('/api/tasks', 'POST', {
      planId: $('taskPlan').value, title: $('taskTitle').value, steps,
      estimateMinutes: Number($('taskEstimate').value) || 25,
      priority: $('taskPriority').value,
      dueAt: $('taskDue').value ? new Date($('taskDue').value).toISOString() : null
    });
    $('taskTitle').value = ''; $('taskFirstStep').value = ''; $('taskDue').value = '';
    $('stepsInputs').innerHTML = ''; $('stepsBox').hidden = true; $('toggleSteps').textContent = '+ 添加更多步骤';
    toggleForm($('taskForm'), $('addTaskBtn'), '+ 新建任务', '收起表单');
    currentTaskId = r.id;
    await load(); await loadReminders();
  } catch (err) { alert(err.message); }
});
document.querySelectorAll('.controls button').forEach((b) => {
  b.onclick = async () => {
    const id = $('activeTask').value;
    if (!id) { alert('请先选择任务'); return; }
    currentTaskId = id;
    try {
      const result = await api(`/api/tasks/${id}/${b.dataset.act}`, 'POST', {});
      if (b.dataset.act === 'complete') summaryCache[id] = result.summary;
      if (b.dataset.act === 'void') currentTaskId = null;
      await load();
    } catch (err) { alert(err.message); }
  };
});
$('backlogForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/backlog', 'POST', { title: $('backlogTitle').value, urgency: $('backlogUrgency').value, priority: $('backlogPriority').value, notes: $('backlogNotes').value, desiredOutcome: $('backlogOutcome').value });
    $('backlogTitle').value = ''; $('backlogNotes').value = ''; $('backlogOutcome').value = '';
    await load();
  } catch (err) { alert(err.message); }
});
// 提交 / 保存建议：按钮立即进入"提交中…"并禁用，配合后端 60 秒幂等，杜绝卡顿时多点产生两条数据
$('requestForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const description = $('reqDescription').value.trim();
  const expected = $('reqExpected').value.trim();
  if (description.length < 4 || description.length > 2000) { alert('问题描述需为 4–2000 字'); return; }
  if (expected.length > 2000) { alert('期望结果不能超过 2000 字'); return; }
  try {
    await withLoading($('reqSubmit'), editingReqId ? '保存中…' : '提交中…', () => editingReqId
      ? api(`/api/requests/${editingReqId}/update`, 'POST', { description, expected })
      : api('/api/requests', 'POST', { description, expected }));
    exitReqEdit();
    await loadRequests();
  } catch (err) { alert(err.message); }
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
$('refreshReminders').onclick = loadReminders;
$('refreshUsers').onclick = loadUsers;
$('refreshResetReq').onclick = loadResetRequests;
$('refreshSuggestions').onclick = async () => { try { await api('/api/suggestions/refresh', 'POST', {}); await load(); } catch (e) { alert(e.message); } };
$('planSort').onchange = renderPlans;
$('taskSort').onchange = renderTaskList;
(function () {
  const day = localDay();
  $('planStart').value = `${day}T09:00`;
  $('planEnd').value = `${day}T18:00`;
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
setInterval(() => { if ($('activeTask').value) renderExecution(); }, 500);

// ---------- 备份 / 引擎状态 ----------
async function loadBackups() {
  try {
    const list = await api('/api/backups');
    $('backupList').innerHTML = list.map((b) => `<div class="item"><div>${esc(fmtTime(b.createdAt))} <span class="muted">· ${(b.size / 1024).toFixed(1)} KB</span></div><div class="item-actions"><button data-restore="${esc(b.name)}">恢复到此备份</button></div></div>`).join('') || '<div class="muted">暂无备份</div>';
    $('backupList').querySelectorAll('button[data-restore]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('恢复后当前数据会被该备份覆盖（恢复前会先自动备份当前状态）。确定恢复？')) return;
        try { await api('/api/restore', 'POST', { name: btn.dataset.restore }); await enterApp(); alert('已恢复'); } catch (e) { alert(e.message); }
      };
    });
  } catch { /* guarded */ }
}
$('exportBtn').onclick = async () => {
  const pwd = $('exportPwd').value;
  if (pwd.length < 6) { alert('备份密码至少 6 位'); return; }
  try {
    const r = await api('/api/export', 'POST', { password: pwd });
    const blob = new Blob([JSON.stringify(r.blob)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `plan-timer-backup-${r.exportedAt.slice(0, 10)}.json`; a.click(); URL.revokeObjectURL(a.href);
    alert('已导出加密备份，请妥善保存文件和密码');
  } catch (e) { alert(e.message); }
};
$('importBtn').onclick = async () => {
  const file = $('importFile').files[0];
  if (!file) { alert('请先选择备份文件'); return; }
  try {
    const r = await api('/api/import', 'POST', { blob: JSON.parse(await file.text()), password: $('importPwd').value, mode: $('importMode').value });
    await enterApp(); alert(`导入完成：${Object.entries(r.counts).map(([k, v]) => `${k} ${v} 条`).join('，')}`);
  } catch (e) { alert(e.message); }
};
$('backupNow').onclick = async () => { try { await api('/api/backup', 'POST', {}); await loadBackups(); alert('已生成备份'); } catch (e) { alert(e.message); } };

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
    $('logTable').innerHTML = r.items.length
      ? r.items.map((x) => `<tr><td class="mono">${esc(fmtTime(x.createdAt))}</td><td>${esc(x.username || '—')}</td><td>${esc(EVENT_NAMES[x.event] || x.event)}</td><td class="muted">${esc(x.detail || '')}</td><td class="mono">${esc(x.ip || '')}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
  } catch (e) { $('logTable').innerHTML = `<tr><td colspan="5" class="err">${esc(e.message)}</td></tr>`; }
}
function switchLogTab(cat) {
  logCategory = cat;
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
  // 从个人中心视图退出或重新登录时，先恢复全部主界面区块，再按权限收敛隐藏
  [...document.querySelectorAll('main > section')].forEach((s) => { if (s.id !== 'profileSection') s.hidden = false; });
  $('profileSection').hidden = true;
  $('profileOpen').textContent = '个人中心';
  try { state.account = { ...state.account, ...(await api('/api/account')) }; } catch { /* 保持 auth/state 的信息 */ }
  // 能力探测：精简版本地服务没有改进 / 管理员接口时，隐藏对应模块而不是报错
  const [hasRequests, hasResetReq] = await Promise.all([probe('/api/requests'), probe('/api/admin/reset-requests')]);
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
  try { const s = await api('/api/status'); $('securityStatus').textContent = s.locked ? '已锁定' : s.hasPassword ? '已加密' : '未加密'; } catch { $('securityStatus').textContent = '状态未知'; }
  await load();
  await loadReminders(); await loadBackups(); await loadAiStatus();
  if (caps.admin) await loadUsers();
  if (caps.resetReq) await loadResetRequests();
  if (caps.requests) await loadRequests();
  if (caps.logs) await loadLogs();
  revealSections();
}

// 启动：先显示品牌启动态，确认会话后再切到对应界面，已登录刷新不会闪出登录页
(async () => {
  try {
    const s = await api('/api/auth/state');
    if (!s.authenticated || s.locked) { showAuth(); return; }
    state.account = { ...s };
    await enterApp();
  } catch (e) { showAuth(e.message); }
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SW_UPDATED' && !sessionStorage.getItem('pt_sw_reloaded')) {
      sessionStorage.setItem('pt_sw_reloaded', '1'); location.reload();
    }
  });
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').then((reg) => reg.update()).catch(() => {}); });
}
