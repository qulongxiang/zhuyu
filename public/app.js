// 【模块：前端主逻辑】登录/注册/改密、今日概览、计划与任务的增删改、
// 执行台计时（开始/暂停/继续/延期/完成）、提醒展示、预备计划池与分析、
// 建议采纳、导出导入与快照恢复。所有数据经同源 /api/* 读取，无第三方脚本。
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (v) => String(v).padStart(2, '0');
const fmtDur = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
};
const clockOf = (iso) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

let state = { plans: [], suggestions: [], backlog: [] };
let currentTaskId = null;
let summaryCache = {};

async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  let data;
  try { data = await res.json(); } catch { data = { error: res.statusText }; }
  if (!res.ok) {
    if ((res.status === 401 || res.status === 423) && data.needLogin) {
      showAuth('登录已失效，请重新登录');
    }
    throw new Error(data.error || '请求失败');
  }
  return data;
}

const allTasks = () => state.plans.flatMap((p) => p.tasks || []);
const taskById = (id) => allTasks().find((t) => t.id === id);
const typeName = { day: '每日', week: '每周', month: '每月' };
const statusName = { todo: '待开始', doing: '执行中', done: '已完成', skipped: '未完成', voided: '已作废' };
const priorityName = { high: '高', normal: '普通', low: '低' };
const backlogMap = () => Object.fromEntries((state.backlog || []).map((b) => [b.id, b.title]));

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
  const cls = v === 'high' ? 'pri-high' : v === 'low' ? 'pri-low' : 'pri-normal';
  return `<span class="pri ${cls}">${priorityName[v] || '普通'}</span>`;
}

function renderPlans() {
  const bm = backlogMap();
  $('planList').innerHTML = state.plans.map((p) => {
    const done = (p.tasks || []).filter((t) => t.status === 'done').length;
    const voided = p.status === 'voided';
    const source = p.source_backlog_id && bm[p.source_backlog_id] ? ` · 来自预备：${esc(bm[p.source_backlog_id])}` : '';
    return `<div class="item ${voided ? 'voided' : ''}" data-id="${esc(p.id)}">
      <div>${priorityTag(p.priority)} ${esc(p.title)} ${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="meta">${typeName[p.type] || p.type} · ${esc(p.target_date)} · ${done}/${(p.tasks || []).length} 完成${source}</div>
      <div class="actions">
        ${voided ? '' : `<button data-plan-act="void" data-id="${esc(p.id)}">作废</button><button data-plan-act="delete" data-id="${esc(p.id)}">删除</button>`}
      </div>
    </div>`;
  }).join('') || '<div class="muted">还没有计划，先加一个</div>';
  $('planList').querySelectorAll('button[data-plan-act]').forEach((btn) => {
    btn.onclick = async () => {
      const isDel = btn.dataset.planAct === 'delete';
      if (!confirm(isDel ? '确定删除这个计划？未执行的计划可删除，删除后不可恢复。' : '确定作废这个计划？作废后记录仍会保留。')) return;
      try {
        await api(`/api/plans/${btn.dataset.id}/${isDel ? 'delete' : 'void'}`, 'POST', {});
        await load();
      } catch (e) { alert(e.message); }
    };
  });
  const options = state.plans.filter((p) => p.status !== 'voided').map((p) => `<option value="${esc(p.id)}">${esc(p.title)}（${typeName[p.type] || p.type}）</option>`).join('');
  $('taskPlan').innerHTML = options || '<option value="">请先新建计划</option>';
}

function renderTaskSelect() {
  const tasks = allTasks().filter((t) => {
    const plan = state.plans.find((p) => p.id === t.plan_id);
    return plan && plan.status !== 'voided' && t.status !== 'voided';
  });
  const options = tasks.map((t) => `<option value="${esc(t.id)}">${esc(t.title)} · ${statusName[t.status] || t.status}</option>`).join('');
  $('activeTask').innerHTML = options || '<option value="">还没有任务</option>';
  // 关键修复：优先恢复当前选中的任务，避免切换/开始后跳到别的任务
  if (currentTaskId && tasks.some((t) => t.id === currentTaskId)) {
    $('activeTask').value = currentTaskId;
  } else if (tasks.length) {
    currentTaskId = tasks[0].id;
    $('activeTask').value = currentTaskId;
  } else {
    currentTaskId = null;
  }
}

function renderTaskList() {
  const bm = backlogMap();
  const tasks = allTasks();
  $('taskList').innerHTML = tasks.map((t) => {
    const voided = t.status === 'voided';
    const cls = t.status === 'done' ? 'item done' : voided ? 'item voided' : 'item';
    const source = t.source_backlog_id && bm[t.source_backlog_id] ? ` · 预备：${esc(bm[t.source_backlog_id])}` : '';
    const canDelete = t.status === 'todo' && !t.run_started_at;
    return `<div class="${cls}" data-id="${esc(t.id)}">
      <div>${priorityTag(t.priority)} ${esc(t.title)} ${voided ? '<span class="void-tag">已作废</span>' : ''}</div>
      <div class="meta">${statusName[t.status] || t.status} · 预估 ${t.estimate_minutes} 分钟${t.status === 'done' ? ` · 专注 ${fmtDur(t.actual_focus_sec || 0)}` : ''}${source}</div>
      ${t.first_step ? `<div class="meta">第一步：${esc(t.first_step)}</div>` : ''}
      <div class="actions">
        ${voided ? '' : `<button data-pick="${esc(t.id)}">选中</button><button data-task-act="void" data-id="${esc(t.id)}">作废</button>${canDelete ? `<button data-task-act="delete" data-id="${esc(t.id)}">删除</button>` : ''}`}
      </div>
    </div>`;
  }).join('') || '<div class="muted">还没有任务</div>';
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
    if (badge) { badge.textContent = '待选择'; badge.className = 'status-chip'; }
    $('timer').textContent = '--:--';
    $('timerLabel').textContent = '选择任务后点开始';
    $('summaryRows').innerHTML = '';
    $('summaryText').textContent = '完成任务后自动生成汇总描述。';
    $('runState').textContent = '';
    return;
  }
  if (badge) {
    const map = { done: ['已完成', 'chip-done'], doing: (t.run_active_since ? ['专注中', 'chip-doing'] : ['已暂停', 'chip-paused']), todo: ['待执行', 'chip-todo'], voided: ['已作废', 'chip-void'] };
    const info = map[t.status] || ['待执行', 'chip-todo'];
    badge.textContent = info[0];
    badge.className = 'status-chip ' + info[1];
  }
  const used = focusSec(t);
  const total = t.estimate_minutes * 60;
  const remain = total - used;
  $('timer').textContent = remain >= 0 ? fmtDur(remain) : `+${fmtDur(-remain)}`;
  $('timerLabel').textContent = t.status === 'done' ? '已完成' : t.run_active_since ? '剩余专注时间' : t.status === 'doing' ? '已暂停 · 计时冻结' : '尚未开始';
  $('progressBar').style.width = Math.min(100, used / total * 100) + '%';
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
  const text = summaryCache[t.id] || (t.status === 'done' ? gentleSummaryLocal(t) : null);
  $('summaryText').textContent = text || '完成任务后自动生成汇总描述。';
}

// 把内部 provider 标记翻译成用户能看懂的来源，避免直接露出 openai / local-fallback 这类原始值
function providerLabel(p) {
  return {
    openai: '大模型建议',
    local: '本地规则建议',
    'local-rules': '本地规则建议',
    'local-fallback': '模型输出不完整，已按本地规则补齐'
  }[p] || String(p || '本地规则建议');
}

function renderBacklog() {
  const items = state.backlog || [];
  const planOptions = state.plans.filter((p) => p.status !== 'voided').map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('');
  $('backlogList').innerHTML = items.map((b) => {
    const a = b.analysis;
    const urgencyLabel = {
      urgent_important: '紧急且重要', urgent_not_important: '紧急不重要',
      not_urgent_important: '重要不紧急', not_urgent_not_important: '不紧急不重要'
    }[b.urgency] || b.urgency;
    const statusLabel = { idea: '待分析', analyzed: '已分析', promoted: '已转正', dropped: '已放弃' }[b.status] || b.status;
    const canUse = b.status !== 'promoted' && b.status !== 'dropped';
    return `<div class="card ${esc(b.status)}">
      <div class="tag">${esc(urgencyLabel)} · ${priorityTag(b.priority)} · ${esc(statusLabel)}${a ? ` · ${esc(providerLabel(a.provider))}` : ''}</div>
      <div class="title">${esc(b.title)}</div>
      ${b.notes ? `<div class="body">${esc(b.notes)}</div>` : ''}
      ${a ? `
        <div class="body"><b>建议</b>：${esc(a.summary)}</div>
        <div class="reason"><b>拆解</b><br>${(a.decomposition || []).map((s, i) => `${i + 1}. ${esc(s.step)}（${s.minutes} 分）— ${esc(s.reason)}`).join('<br>')}</div>
        <div class="reason"><b>周期</b>：${esc(a.cycle?.label || '')} — ${esc(a.cycle?.reason || '')}</div>
        <div class="reason"><b>技能补齐</b><br>${(a.skills || []).map((s) => `· ${esc(s.name)}（${esc(s.level)}，${s.minutes} 分）：${esc(s.suggestion)}｜${esc(s.reason)}`).join('<br>')}</div>
        ${(a.warnings || []).length ? `<div class="reason"><b>提醒</b>：${a.warnings.map(esc).join(' ')}</div>` : ''}
        ${(a.questions || []).length ? `<div class="reason"><b>待确认</b>：${a.questions.map(esc).join(' ')}</div>` : ''}
      ` : '<div class="body">还没有分析，点下面「分析建议」看拆解、周期和技能补齐路径。</div>'}
      ${canUse && planOptions ? `<div class="to-task"><select data-ttplan="${esc(b.id)}">${planOptions}</select><button data-act="to-task" data-id="${esc(b.id)}">加入该计划为任务</button></div>` : ''}
      <div class="actions">
        ${canUse ? `<button data-act="analyze" data-id="${esc(b.id)}">${a ? '重新分析' : '分析建议'}</button>
        <button data-act="promote" data-id="${esc(b.id)}">转为完整执行计划</button>
        <button data-act="drop" data-id="${esc(b.id)}">放弃</button>` : ''}
        <button data-act="delete" data-id="${esc(b.id)}">删除记录</button>
      </div>
    </div>`;
  }).join('') || '<div class="muted">预备池是空的，先随手加一件想做的事</div>';

  $('backlogList').querySelectorAll('button[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.act;
      const body = act === 'to-task' ? { planId: btn.parentElement.querySelector(`select[data-ttplan]`)?.value } : {};
      if (act === 'delete' && !confirm('确定删除这条预备计划记录？')) return;
      try {
        const result = await api(`/api/backlog/${btn.dataset.id}/${act}`, 'POST', body);
        if (act === 'promote') alert(`已转为执行计划，生成 ${result.tasks} 个任务`);
        if (act === 'to-task') alert(`已加入计划：${result.title}`);
        await load();
      } catch (e) { alert(e.message); }
    };
  });
}

function renderSuggestions() {
  $('suggestionList').innerHTML = state.suggestions.map((s) => `
    <div class="card">
      <div class="tag">${esc(s.kind)} · 置信度 ${Number(s.confidence).toFixed(2)}</div>
      <div class="title">${esc(s.content)}</div>
      <div class="reason">为什么：${esc(s.reason)}</div>
      <div class="actions"><button data-id="${esc(s.id)}">采纳</button></div>
    </div>`).join('') || '<div class="muted">暂无建议，添加几个任务后点「重新计算」</div>';
  $('suggestionList').querySelectorAll('button[data-id]').forEach((b) => {
    b.onclick = async () => {
      try { await api(`/api/suggestions/${b.dataset.id}/accept`, 'POST', {}); await load(); }
      catch (e) { alert(e.message); }
    };
  });
}

async function loadReminders() {
  try {
    const list = await api('/api/reminders');
    $('reminderList').innerHTML = list.map((r) => `
      <div class="card">
        <div class="tag">${esc(r.stage)} · ${esc(r.channel)}${r.trigger_at ? ` · ${esc(r.trigger_at.slice(0, 16).replace('T', ' '))}` : ''}</div>
        <div class="title">${esc(r.copy.title)}</div>
        <div class="body">${esc(r.copy.body)}</div>
        <div class="actions">${r.copy.actions.map((a) => `<button${r.stage === '追踪' && r.task ? ` data-reason="${esc(a)}" data-task="${esc(r.task.id)}"` : ''}>${esc(a)}</button>`).join('')}</div>
      </div>`).join('');
    $('reminderList').querySelectorAll('button[data-reason]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/tasks/${b.dataset.task}/reason`, 'POST', { reason: b.dataset.reason });
          alert(`已记录：${b.dataset.reason}`);
          await load();
        } catch (e) { alert(e.message); }
      };
    });
  } catch (e) { alert(e.message); }
}

function renderOverview() {
  const all = [];
  for (const p of state.plans || []) for (const t of p.tasks || []) {
    if (t.status === 'voided') continue;
    all.push(t);
  }
  const doing = all.filter((t) => t.status === 'doing').length;
  const done = all.filter((t) => t.status === 'done').length;
  const todo = all.filter((t) => t.status === 'todo').length;
  const total = all.length;
  const rate = total ? Math.round(done / total * 100) : 0;
  $('statDoing').textContent = doing;
  $('statTodo').textContent = todo;
  $('statDone').textContent = done;
  $('statRate').textContent = rate + '%';
  const d = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  $('overviewDate').textContent = `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${week}`;
  const greetings = doing ? '正在执行中，保持节奏，先专注眼前的这一步。'
    : todo ? '今天还有任务等着你，挑一件最重要的开始吧。'
    : done ? '今天的任务都完成了，做得很好。'
    : '还没有任务，先新建一个计划开始吧。';
  $('overviewGreeting').textContent = greetings;
}

async function load() {
  try {
    state = await api('/api/bootstrap');
    renderOverview();
    renderPlans();
    renderTaskSelect();
    renderTaskList();
    renderBacklog();
    renderSuggestions();
    renderExecution();
  } catch (e) { alert(e.message); }
}

// ---------- 登录 / 注册 ----------
function showAuth(msg = '') {
  $('authScreen').style.display = 'flex';
  $('appMain').hidden = true;
  document.querySelector('header').hidden = true; // 未登录时隐藏顶栏，避免误入个人中心
  $('profileModal').hidden = true;                // 关闭可能残留的个人中心弹窗
  $('authErr').textContent = msg || '';
  refreshCaptcha('auth');
}
// 验证码加载失败时给出可见占位图，避免出现「空白框且没有任何提示」。
const CAPTCHA_FAILED_IMG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="176" height="56"><rect width="176" height="56" fill="#fff7ed"/><text x="88" y="34" text-anchor="middle" fill="#c2410c" font-size="14" font-family="sans-serif">加载失败，点击重试</text></svg>');
async function refreshCaptcha(which) {
  const img = which === 'auth' ? $('captchaImg') : $('profileCaptchaImg');
  try {
    const c = await api('/api/captcha');
    img.src = c.image;
    img.dataset.id = c.id;
    img.alt = '点击更换验证码';
    img.title = '点击更换';
  } catch (e) {
    img.dataset.id = '';
    img.src = CAPTCHA_FAILED_IMG;
    img.alt = '验证码加载失败，点击重试';
    img.title = '点击重试';
    if (which === 'auth' && !$('authErr').textContent) {
      $('authErr').textContent = e?.message || '验证码加载失败，请点击图片重试';
    }
  }
}
$('captchaImg').onclick = () => refreshCaptcha('auth');
$('profileCaptchaImg').onclick = () => refreshCaptcha('profile');

async function submitAuth(mode) {
  const body = {
    username: $('authUser').value.trim(),
    password: $('authPass').value,
    captchaId: $('captchaImg').dataset.id,
    captchaText: $('authCaptcha').value
  };
  $('authErr').textContent = '';
  try {
    await api(`/api/auth/${mode}`, 'POST', body);
    $('authScreen').style.display = 'none';
    $('authPass').value = ''; $('authCaptcha').value = '';
    document.querySelector('header').hidden = false;
    $('appMain').hidden = false;
    await enterApp();
  } catch (e) {
    $('authErr').textContent = e.message;
    refreshCaptcha('auth');
  }
}
$('authSubmit').onclick = () => submitAuth('login');
$('authRegister').onclick = () => submitAuth('register');
[$('authPass'), $('authCaptcha')].forEach((el) => {
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth('login'); });
});

// ---------- 个人中心 ----------
$('profileOpen').onclick = () => {
  $('profileModal').hidden = false;
  $('profileName').textContent = (state.user && (state.user.username || state.user.name)) || '我';
  refreshCaptcha('profile');
};
$('profileClose').onclick = () => { $('profileModal').hidden = true; };
$('changePwdBtn').onclick = async () => {
  const body = {
    oldPassword: $('oldPwd').value,
    newPassword: $('profileNewPwd').value,
    captchaId: $('profileCaptchaImg').dataset.id,
    captchaText: $('profileCaptcha').value
  };
  try {
    await api('/api/account/password', 'POST', body);
    $('oldPwd').value = ''; $('profileNewPwd').value = ''; $('profileCaptcha').value = '';
    $('profileErr').textContent = '';
    $('profileModal').hidden = true;
    alert('密码已修改，下次登录请用新密码');
  } catch (e) { $('profileErr').textContent = e.message; refreshCaptcha('profile'); }
};
$('logoutBtn').onclick = async () => {
  try { await api('/api/auth/logout', 'POST', {}); } catch { /* ignore */ }
  $('profileModal').hidden = true;
  $('authUser').value = '';
  showAuth();
};

// ---------- 新建表单展开 / 收起 ----------
function toggleForm(form, btn, openLabel, closeLabel) {
  const willOpen = form.hidden;
  form.hidden = !willOpen;
  btn.textContent = willOpen ? closeLabel : openLabel;
  btn.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) {
    const first = form.querySelector('input:not([type=hidden]), select');
    if (first) first.focus();
  }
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

// 顶部日期
(function () {
  const d = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  $('todayDate').textContent = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 周${week}`;
})();

// ---------- 主流程 ----------
$('planForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/plans', 'POST', {
      type: $('planType').value,
      title: $('planTitle').value,
      targetDate: $('planDate').value || new Date().toISOString().slice(0, 10),
      priority: $('planPriority').value
    });
    $('planTitle').value = '';
    $('planForm').hidden = true;
    $('addPlanBtn').textContent = '+ 新建计划';
    $('addPlanBtn').setAttribute('aria-expanded', 'false');
    await load();
  } catch (err) { alert(err.message); }
});

$('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const planId = $('taskPlan').value;
  if (!planId) { alert('请先新建计划'); return; }
  try {
    const r = await api('/api/tasks', 'POST', {
      planId,
      title: $('taskTitle').value,
      firstStep: $('taskFirstStep').value,
      estimateMinutes: Number($('taskEstimate').value) || 25,
      priority: $('taskPriority').value,
      dueAt: $('taskDue').value ? new Date($('taskDue').value).toISOString() : null
    });
    $('taskTitle').value = '';
    $('taskFirstStep').value = '';
    $('taskDue').value = '';
    $('taskForm').hidden = true;
    $('addTaskBtn').textContent = '+ 新建任务';
    $('addTaskBtn').setAttribute('aria-expanded', 'false');
    currentTaskId = r.id;
    await load();
    await loadReminders();
  } catch (err) { alert(err.message); }
});

document.querySelectorAll('.controls button').forEach((b) => {
  b.onclick = async () => {
    const id = $('activeTask').value;
    if (!id) { alert('请先选择任务'); return; }
    currentTaskId = id;
    try {
      const result = await api(`/api/tasks/${id}/${b.dataset.act}`, 'POST', {});
      if (b.dataset.act === 'complete') { summaryCache[id] = result.summary; }
      if (b.dataset.act === 'void') currentTaskId = null;
      await load();
    } catch (err) { alert(err.message); }
  };
});

$('backlogForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/backlog', 'POST', {
      title: $('backlogTitle').value,
      urgency: $('backlogUrgency').value,
      priority: $('backlogPriority').value,
      notes: $('backlogNotes').value,
      desiredOutcome: $('backlogOutcome').value
    });
    $('backlogTitle').value = ''; $('backlogNotes').value = ''; $('backlogOutcome').value = '';
    await load();
  } catch (err) { alert(err.message); }
});

$('refreshReminders').onclick = loadReminders;
$('refreshSuggestions').onclick = async () => {
  try { await api('/api/suggestions/refresh', 'POST', {}); await load(); }
  catch (e) { alert(e.message); }
};

$('planDate').value = new Date().toISOString().slice(0, 10);
setInterval(() => { if ($('activeTask').value) renderExecution(); }, 500);

async function loadBackups() {
  try {
    const list = await api('/api/backups');
    $('backupList').innerHTML = list.map((b) => {
      const t = b.createdAt.replace('T', ' ').slice(0, 19);
      return `<div class="item"><div>${esc(t)} <span class="muted">· ${(b.size / 1024).toFixed(1)} KB</span></div><div class="actions"><button data-restore="${esc(b.name)}">恢复到此备份</button></div></div>`;
    }).join('') || '<div class="muted">暂无备份</div>';
    $('backupList').querySelectorAll('button[data-restore]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('恢复后当前数据会被该备份覆盖（恢复前会先自动备份当前状态）。确定恢复？')) return;
        try { await api('/api/restore', 'POST', { name: btn.dataset.restore }); await enterApp(); alert('已恢复'); }
        catch (e) { alert(e.message); }
      };
    });
  } catch (e) { /* guarded */ }
}
$('exportBtn').onclick = async () => {
  const pwd = $('exportPwd').value;
  if (pwd.length < 6) { alert('备份密码至少 6 位'); return; }
  try {
    const result = await api('/api/export', 'POST', { password: pwd });
    const blob = new Blob([JSON.stringify(result.blob)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `plan-timer-backup-${result.exportedAt.slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    alert('已导出加密备份，请妥善保存文件和密码');
  } catch (e) { alert(e.message); }
};
$('importBtn').onclick = async () => {
  const file = $('importFile').files[0];
  if (!file) { alert('请先选择备份文件'); return; }
  try {
    const text = await file.text();
    const result = await api('/api/import', 'POST', {
      blob: JSON.parse(text), password: $('importPwd').value, mode: $('importMode').value
    });
    await enterApp();
    alert(`导入完成：${Object.entries(result.counts).map(([k, v]) => `${k} ${v} 条`).join('，')}`);
  } catch (e) { alert(e.message); }
};
$('backupNow').onclick = async () => {
  try { await api('/api/backup', 'POST', {}); await loadBackups(); alert('已生成备份'); }
  catch (e) { alert(e.message); }
};

// 显示当前分析引擎来源；启用大模型时明确告知数据会外发，避免用户误以为全在本地
async function loadAiStatus() {
  try {
    const s = await api('/api/ai/status');
    $('aiEngine').textContent = s.enabled ? `大模型 · ${s.model}` : '本地规则分析';
    $('aiEngine').className = `status-chip ${s.enabled ? 'chip-doing' : ''}`;
    $('aiNotice').textContent = s.notice;
  } catch {
    $('aiEngine').textContent = '本地规则分析';
    $('aiNotice').textContent = '当前为本地规则分析，你的内容不会发送到任何外部服务。';
  }
}

async function enterApp() {
  try {
    const s = await api('/api/status');
    $('securityStatus').textContent = s.locked ? '已锁定' : s.hasPassword ? '已加密' : '未加密';
  } catch { $('securityStatus').textContent = '状态未知'; }
  await load();
  await loadReminders();
  await loadBackups();
  await loadAiStatus();
}

// 兼容旧的 status 接口（服务端已并入 auth/account，这里兜底）
async function statusFallback() {
  try { return await api('/api/status'); } catch { return null; }
}

(async () => {
  try {
    const s = await api('/api/auth/state');
    // 无论是否已注册，默认都显示登录页面；未注册时提示点「注册账号」
    if (!s.registered) { showAuth('首次使用，请点下方「注册账号」创建账号。'); return; }
    if (!s.authenticated || s.locked) { showAuth(); return; }
    $('authScreen').style.display = 'none';
    document.querySelector('header').hidden = false;
    $('appMain').hidden = false;
    await enterApp();
  } catch (e) {
    showAuth(e.message);
  }
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SW_UPDATED') {
      // 新版本激活后刷新一次，确保拿到最新界面；用标记防止循环刷新
      if (!sessionStorage.getItem('pt_sw_reloaded')) {
        sessionStorage.setItem('pt_sw_reloaded', '1');
        location.reload();
      }
    }
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((reg) => reg.update()).catch(() => {});
  });
}
