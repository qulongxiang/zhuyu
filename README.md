# 明序 · 计划台（Cloudflare 版）

面向拖延症人群的反拖延计划工具，现已完整迁移到 **Cloudflare Workers**：一个账号一个数据空间、多设备通过浏览器访问、可安装为 PWA。

由本地 Node + SQLite 版迁移而来，API 与交互保持一致；原模板的 React + Vite 工程链路保留，前端使用已验证的原生界面资源，后端用 Hono 把请求交给 Durable Object。

## 功能

- 日 / 周 / 月计划 + 详细任务子清单，优先级、删除、作废
- 五级提醒文案（预告 / 启动 / 到期 / 追踪 / 日终）与倒计时
- 执行台：开始 / 暂停 / 继续 / 延期 / 完成，记录专注时长与暂停、延期次数，给出温柔的完成汇总
- 预备计划池：四象限紧急度、AI 或本地规则拆解、完成周期、基础补充与深入学习路径、转正式计划 / 加入已有计划
- 规则建议引擎（每日重点上限、超时预估、缺少第一步）与「无理由不推荐」约束
- 账号体系：注册 / 登录 / 验证码 / 改密、会话隔离、失败锁定、按 `user_id` 数据隔离
- 字段级 AES-256-GCM 加密、scrypt 密码哈希、加密导出 / 导入、自动快照、按账号恢复
- 大模型建议通道（OpenAI 兼容接口），缺理由或不可用时自动回落本地规则并标注
- PWA（manifest + Service Worker）、响应式界面、今日概览、折叠式新建表单
- 安全加固：CSP / nosniff / frame / referrer、Host 与 Origin 白名单、分层限流、审计日志、错误脱敏、超大请求体拦截

## 架构

| 层 | 实现 |
| --- | --- |
| 静态前端 | Vite 构建 + Workers Static Assets（`public/` 下 app.js / styles.css / PWA 资源），`_headers` 提供安全头 |
| API | `src/worker/index.ts`：Hono 把 `/api/*` 转发给唯一的 `PLAN_DO` |
| 存储 | `src/worker/store.js`：`PlanStore` Durable Object + SQLite-backed storage（`ctx.storage.sql`），随部署自动创建，无需预先建 D1 数据库 |
| 兼容层 | `src/worker/compat.js`：SQL 兼容层、响应适配器、Web 标准 `node:crypto` 同步加密、安全工具、建表语句 |

业务代码与本地版基本同构：`db.prepare().get/all/run`、`send(res, ...)` 等调用通过兼容层桥接到 DO SQLite 与 `Response`，因此提醒策略、建议引擎、汇总文案、导出导入语义都保持原样。

## 本地开发

```bash
npm install
npm run dev        # http://localhost:5173
npm run check      # tsc + vite build + wrangler deploy --dry-run
node scripts/verify-cloud.mjs   # 27 项端到端自检（需 dev 已启动）
```

`.dev.vars` 可放本地环境变量（已被 gitignore 排除）。

## 自动发布到 Cloudflare

仓库已接入 Cloudflare Workers 的 Git 集成，推送到 `main` 后自动构建发布。构建命令 `npm run build`，部署用 `wrangler deploy`；`wrangler.json` 已声明 `PLAN_DO` 绑定与 `new_sqlite_classes` 迁移，首次部署会自动创建 Durable Object 命名空间，无需手动创建任何数据库。

发布后访问 `https://zhuyu.<你的子域>.workers.dev`。

### 配置大模型（可选）

在 Cloudflare Dashboard → Workers → 设置 → 变量与机密，或 `npx wrangler secret put AI_API_KEY` 配置：

- `AI_API_KEY`：模型服务密钥（Secret，不会进入代码、响应或日志）
- `AI_BASE_URL`：OpenAI 兼容基址，默认 `https://api.openai.com/v1`
- `AI_MODEL`：默认 `gpt-4o-mini`

未配置时使用纯本地规则分析，界面会明确标注引擎来源与隐私告知；启用后只有预备计划的标题 / 备注 / 期望标准会外发，且逐项截断。模型输出缺理由会自动回落本地规则。

### 自定义域名

绑定自定义域名后**无需额外配置**即可访问：Cloudflare 边缘只会把已绑定到该 Worker 的域名路由进来，因此 Host 校验默认信任请求域名，仅拒绝畸形 Host。若需要更严格的白名单，设置变量 `ALLOWED_HOSTS=你的域名`（多个用逗号分隔），此时只接受该列表、`*.workers.dev` 与本机开发地址。跨站 Origin 校验始终开启。

### 验证码

验证码为服务端生成的 SVG（data URI），状态存放在 DO SQLite 中，重新部署或 DO 重启后已显示的验证码仍然有效；单图最多尝试 3 次、3 分钟过期。获取额度为每 IP 每分钟 90 次，接口失败时前端会显示「加载失败，点击重试」占位图并提示原因，不会再出现无提示的空白验证码。

## 安全与数据边界

- 每个账号独立 `user_id`，所有查询按账号过滤；导出 / 导入 / 快照 / 恢复都只作用于当前账号。
- 敏感字段落库为 `enc:v1:` 密文，主密钥保存在 DO 内部；密码用 scrypt + 随机盐；会话 token 256 位随机、7 天有效、HttpOnly + SameSite=Strict。
- 数据存放在 Cloudflare 的 Durable Object 中（单实例全局存储），不再是本地文件；跨设备通过同一账号登录即可看到自己的数据。
- 备份语义：云端「快照」按账号生成并加密存放于 DO 内，保留最近 10 份；恢复只替换当前账号数据。
- 本地 `scripts/verify-cloud.mjs` 的自检会在 dev 环境创建临时账号，重启 dev 即清空；生产首次部署为空库。
