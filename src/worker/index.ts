// 【模块：Worker 入口】Hono 把所有 /api/* 请求转发给唯一的 PlanStore Durable Object，
// 并把可信的 Host / Origin / 客户端 IP 写入内部头，供后端做安全校验。
// cron（每周日 15:00 UTC = 北京 23:00）直接调用 DO 的 weeklyBackup() 写入 R2 zzy。
import { Hono } from "hono";

type PlanEnv = { PLAN_DO: DurableObjectNamespace };
type WeeklyBackupStub = { weeklyBackup(): Promise<unknown> };

const app = new Hono<{ Bindings: PlanEnv }>();

// 所有数据接口交给唯一的 PlanStore Durable Object：SQLite 存储由 DO 提供，
// 转发时写入可信的 host/origin/ip 头（覆盖客户端可能伪造的同名头）。
app.all("/api/*", (c) => {
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-pt-host", c.req.header("host") || "");
	headers.set("x-pt-origin", c.req.header("origin") || "");
	headers.set("x-pt-ip", c.req.header("cf-connecting-ip") ||
		c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
		c.req.header("cf-ray") || "");
	const stub = c.env.PLAN_DO.get(c.env.PLAN_DO.idFromName("plan-store"));
	return stub.fetch(new Request(c.req.raw, { headers }));
});

export { PlanStore } from "./store.js";
export default {
	fetch: (request: Request, env: PlanEnv, ctx: ExecutionContext) => app.fetch(request, env, ctx),
	async scheduled(_controller: ScheduledController, env: PlanEnv, _ctx: ExecutionContext) {
		const stub = env.PLAN_DO.get(env.PLAN_DO.idFromName("plan-store")) as unknown as WeeklyBackupStub;
		await stub.weeklyBackup();
	}
};
