// 【模块：端到端自检】27 项：安全头 / Host / CSRF / 限流 / 多账号隔离 /
// 完整执行链路 / 五级提醒 / 预备池分析 / 快照恢复 / 导出导入 / 改密踢会话 / 错误脱敏。
// 用法：启动 npm run dev 后执行 node scripts/verify-cloud.mjs
import http from 'node:http';

const BASE = process.env.BASE || 'http://localhost:5173';
const results = [];
const ok = (name, pass, detail = '') => {
	results.push({ name, pass });
	console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

function raw(headers, path = '/api/auth/state', method = 'GET', body) {
	return new Promise((resolve) => {
		const u = new URL(BASE);
		const r = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
			let t = ''; res.on('data', (d) => t += d); res.on('end', () => resolve({ status: res.statusCode, data: t, headers: res.headers }));
		});
		r.on('error', () => resolve({ status: 0, data: '' }));
		if (body) r.write(body);
		r.end();
	});
}

function client() {
	let cookie = '';
	return async function req(path, method = 'GET', body, headers = {}) {
		const h = { ...headers };
		if (body !== undefined) h['Content-Type'] = 'application/json';
		if (cookie) h.Cookie = cookie;
		const r = await fetch(BASE + path, {
			method, headers: h,
			body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
		});
		const sc = r.headers.get('set-cookie');
		if (sc) cookie = sc.split(';')[0];
		const text = await r.text();
		let data; try { data = JSON.parse(text); } catch { data = text; }
		return { status: r.status, data, headers: r.headers };
	};
}
const answerOf = (image) => {
	const svg = Buffer.from(String(image).split(',')[1], 'base64').toString('utf8');
	return [...svg.matchAll(/>([A-Z2-9])</g)].map((m) => m[1]).join('');
};
async function captcha(c) { const r = await c('/api/captcha'); return { id: r.data.id, text: answerOf(r.data.image) }; }
async function register(c, username, password) {
	const k = await captcha(c);
	return c('/api/auth/register', 'POST', { username, password, captchaId: k.id, captchaText: k.text });
}
async function login(c, username, password) {
	const k = await captcha(c);
	return c('/api/auth/login', 'POST', { username, password, captchaId: k.id, captchaText: k.text });
}

const tag = `vc${Date.now().toString(36)}`;
const pw = 'CloudTest1!';
const A = client(), B = client(), C = client();

async function main() {
	// 1. 静态资源与安全头
	const home = await fetch(BASE + '/');
	ok('静态首页与前端资源', home.status === 200 && (await home.text()).includes('明序'),
		`home=${home.status} app.js=${(await fetch(BASE + '/app.js')).status}`);
	const state = await fetch(BASE + '/api/auth/state');
	ok('API 安全响应头', state.headers.get('x-content-type-options') === 'nosniff' &&
		!!state.headers.get('content-security-policy') && state.headers.get('x-frame-options') === 'DENY');
	ok('未登录数据接口 401', (await A('/api/bootstrap')).status === 401);
	const badHost = await raw({ Host: 'evil..example.com' });
	ok('畸形 Host 被拒绝', badHost.status === 403, `bad=${badHost.status}`);
	const customHost = await raw({ Host: 'plan.example.com' }, '/api/captcha');
	ok('自定义域名可获取验证码', customHost.status === 200 && String(customHost.data).includes('data:image/svg+xml'), `status=${customHost.status}`);
	const badOrigin = await raw({ Host: 'localhost:5173', Origin: 'https://evil.example.com', 'Content-Type': 'application/json' }, '/api/auth/register', 'POST', '{}');
	ok('跨站 Origin 被拒绝', badOrigin.status === 403, `status=${badOrigin.status}`);
	const oversize = await raw({ Host: 'localhost:5173', 'Content-Type': 'application/json', 'Content-Length': 5 * 1024 * 1024 }, '/api/auth/login', 'POST', 'x'.repeat(5 * 1024 * 1024));
	ok('超大请求体被拒绝', oversize.status === 413, `status=${oversize.status}`);

	// 2. 多账号与隔离
	const rA = await register(A, `${tag}a`, pw);
	const rB = await register(B, `${tag}b`, pw);
	ok('多账号注册', rA.status === 200 && rB.status === 200, `${rA.status}/${rB.status}`);
	const pA = await A('/api/plans', 'POST', { type: 'day', title: '甲的计划', priority: 'high' });
	ok('新建计划', pA.status === 201, `id=${pA.data.id}`);
	const bootA = await A('/api/bootstrap');
	const bootB = await B('/api/bootstrap');
	const iso = JSON.stringify(bootA.data).includes('甲的计划') && !JSON.stringify(bootB.data).includes('甲的计划');
	ok('账号数据互相隔离', iso);
	const cross = await B(`/api/plans/${pA.data.id}/void`, 'POST', {});
	ok('跨账号操作被拦截', cross.status === 404, `status=${cross.status}`);

	// 3. 完整执行链路
	const t = await A('/api/tasks', 'POST', {
		planId: pA.data.id, title: '写一份报告', firstStep: '打开文档', estimateMinutes: 25,
		dueAt: new Date(Date.now() + 3600000).toISOString(), priority: 'high'
	});
	ok('新建任务（含提醒）', t.status === 201);
	const id = t.data.id;
	const start = await A(`/api/tasks/${id}/start`, 'POST', {});
	const pause = await A(`/api/tasks/${id}/pause`, 'POST', {});
	const resume = await A(`/api/tasks/${id}/resume`, 'POST', {});
	const delay = await A(`/api/tasks/${id}/delay`, 'POST', {});
	const done = await A(`/api/tasks/${id}/complete`, 'POST', {});
	ok('开始/暂停/继续/延期/完成', [start, pause, resume, delay, done].every((r) => r.status === 200),
		[start, pause, resume, delay, done].map((r) => r.status).join('/'));
	ok('温柔汇总文案', typeof done.data.summary === 'string' && done.data.summary.includes('专注'),
		String(done.data.summary || '').slice(0, 40));
	const logs = await A(`/api/tasks/${id}/logs`);
	ok('执行日志可查', logs.status === 200 && Array.isArray(logs.data) && logs.data.length >= 5, `n=${logs.data?.length}`);

	// 4. 五级提醒 + 日终
	const reminders = await A('/api/reminders');
	const stages = (reminders.data || []).map((r) => r.stage);
	ok('五级提醒文案', reminders.status === 200 && ['预告', '启动', '到期', '追踪', '日终'].every((s) => stages.includes(s)),
		stages.join(','));

	// 5. 预备计划池与本地规则分析
	const b = await A('/api/backlog', 'POST', { title: '数据分析看板', urgency: 'not_urgent_important', notes: 'SQL 进阶' });
	const an = await A(`/api/backlog/${b.data.id}/analyze`, 'POST', {});
	const payload = an.data?.payload;
	ok('预备池分析（拆解/周期/技能/理由）', an.status === 200 && payload?.decomposition?.length > 0 &&
		payload.decomposition.every((s) => s.reason) && !!payload.cycle?.reason,
		`provider=${an.data?.provider} steps=${payload?.decomposition?.length}`);
	const promote = await A(`/api/backlog/${b.data.id}/promote`, 'POST', {});
	ok('分析步骤转为正式计划', promote.status === 201 && promote.data.tasks > 0, `tasks=${promote.data.tasks}`);

	// 6. 建议引擎
	const sug = await A('/api/suggestions/refresh', 'POST', {});
	ok('规则建议可刷新', sug.status === 200 && Array.isArray(sug.data));

	// 7. 备份 / 恢复 / 导出导入（按账号）
	const backup = await A('/api/backup', 'POST', {});
	ok('生成账号快照', backup.status === 200 && !!backup.data.name, `name=${backup.data.name}`);
	const backups = await A('/api/backups');
	ok('快照列表按账号隔离', backups.status === 200 && backups.data.some((x) => x.name === backup.data.name) &&
		!(await B('/api/backups')).data.some((x) => x.name === backup.data.name));
	const before = await A('/api/bootstrap');
	await A('/api/plans', 'POST', { type: 'day', title: '快照后新增' });
	const restore = await A('/api/restore', 'POST', { name: backup.data.name });
	const after = await A('/api/bootstrap');
	const bootB2 = await B('/api/bootstrap');
	ok('恢复仅作用于当前账号', restore.status === 200 && restore.data.scope === 'current-account' &&
		!JSON.stringify(after.data).includes('快照后新增') &&
		!JSON.stringify(bootB2.data).includes('快照后新增'),
		`restore=${restore.status}`);
	const exp = await A('/api/export', 'POST', { password: 'Export1!pass' });
	ok('加密导出', exp.status === 200 && exp.data.blob?.magic === 'PLANTIMER1');
	const imp = await B('/api/import', 'POST', { blob: exp.data.blob, password: 'Export1!pass', mode: 'merge' });
	ok('导入并归属当前账号', imp.status === 200 && !!imp.data.counts, `counts=${JSON.stringify(imp.data.counts).slice(0, 60)}`);
	const badImp = await B('/api/import', 'POST', { blob: exp.data.blob, password: 'WrongPass1!', mode: 'merge' });
	ok('错误备份密码被拒绝', badImp.status === 400);

	// 8. 改密踢会话
	const rC = await register(C, `${tag}c`, pw);
	const c2 = client();
	await login(c2, `${tag}c`, pw);
	const k = await captcha(C);
	const chg = await C('/api/account/password', 'POST', {
		oldPassword: pw, newPassword: 'Changed1!pass', captchaId: k.id, captchaText: k.text
	});
	const oldSession = await c2('/api/bootstrap');
	ok('改密后旧会话失效', rC.status === 200 && chg.status === 200 && oldSession.status === 401,
		`chg=${chg.status} old=${oldSession.status}`);

	// 9. 错误脱敏
	const nf = await A('/api/definitely-not-exist');
	ok('错误不含内部细节', nf.status === 404 && !/at |sqlite|Error:|\.js:/i.test(JSON.stringify(nf.data)),
		JSON.stringify(nf.data));

	const failed = results.filter((r) => !r.pass);
	console.log(`\n结果：${results.length - failed.length}/${results.length} 项通过`);
	if (failed.length) { console.log('未通过：' + failed.map((f) => f.name).join('、')); process.exit(1); }
	console.log('自检产生的账号为临时数据；dev 状态存于 .wrangler/state，删除该目录即清空。');
}
main().catch((e) => { console.error('验证脚本异常：', e); process.exit(1); });
