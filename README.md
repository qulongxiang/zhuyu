# 明序 · 计划台（Cloudflare 版）

面向需要把计划排成可完成顺序的个人用户，现已完整迁移到 **Cloudflare Workers**：一个账号一个数据空间、多设备通过浏览器访问、可安装为 PWA。

由本地 Node + SQLite 版迁移而来，API 与交互保持一致；原模板的 React + Vite 工程链路保留，前端使用已验证的原生界面资源，后端用 Hono 把请求交给 Durable Object。

## 功能

- 日 / 周 / 月计划 + 详细任务子清单，优先级、删除、作废，名称突出显示
- 计划与任务均支持「自定义顺序 / 按优先级」排序，并可 ↑↓ 上下移动；关联计划信息在任务列表中直接展示
- 任务可不选所属计划（独立任务）；支持多步拆解，多步输入默认折叠、使用时展开
- 五级提醒文案（预告 / 启动 / 到期 / 追踪 / 日终）与倒计时，提醒预览为紧凑行式布局
- 执行台：开始 / 暂停 / 继续 / 延期 / 完成，记录专注时长与暂停、延期次数，给出温柔的完成汇总
- 预备计划池：四象限紧急度、AI 或本地规则拆解、完成周期、基础补充与深入学习路径，可**转为计划**或**转为任务**
- 规则建议引擎（每日重点上限、超时预估、缺少第一步）与「无理由不推荐」约束
- 账号体系：登录 / 注册双视图（注册页含账号、昵称、密码、确认密码、验证码与前后端格式校验，注册成功自动登录，禁止重名）、个人中心（账号 / 昵称 / 权限 / 最近登录、改昵称、改密、退出登录）；会话 7 天绝对有效但 20 分钟无操作即失效，登录表单关闭自动填充、验证码须手输并点击登录，浏览器保存的账号密码不会自动登录
- **用户管理模块**（管理员）：用户列表（账号、昵称、最近登录、权限、重置密码），可授予 / 取消管理员权限，重置密码后旧会话全部失效
- **功能改进模块**：所有人可见建议列表（序号、提出人、问题描述、期望结果、解决状态、操作），期望结果列宽为问题描述的一半、操作列完整容纳三个按钮；点「编辑」在上方表单同时修改问题描述与期望结果，「刷新列表」可重新拉取；仅提交人可更改，仅超级账号 `zhuzhuxia` 可标记「已解决」
- 字段级 AES-256-GCM 加密、scrypt 密码哈希、加密导出 / 导入、自动快照、按账号恢复
- 大模型建议通道（OpenAI 兼容接口），缺理由或不可用时自动回落本地规则并标注
- 启动态品牌屏：已登录刷新只刷新当前页，不闪登录页；个人中心为主界面内嵌视图，无灰色遮罩弹窗
- 清新极简视觉：冷白薄荷底 + 青碧强调色、中文衬线展示字与等宽数字、今日焦点条（完成率 + 进度环）、氛围层与错峰入场序列，响应式且支持 `prefers-reduced-motion`
- PWA（manifest + Service Worker）、响应式界面、今日概览、折叠式新建表单
- **日志模块**（仅管理员）：登录日志（注册 / 登录成功 / 失败 / 锁定 / 退出 / 改密 / 申请重置密码）与操作日志（计划、任务、预备池、建议、备份等写操作），普通用户不可见；写操作成功后自动刷新，管理员默认查看全部账号
- **忘记密码**：登录页「忘记密码？」→ 提示页「是否重置密码？」→ 凭账号 + 验证码推送重置请求；管理员在用户管理里查看「重置密码请求」列表后对相应账号重置，重置后请求自动归档
- **功能改进长文本**：描述支持 4–2000 字、表格折行 + 展开全文；提交按钮立即显示「提交中…」并禁用，后端 60 秒同内容幂等，避免等待期重复点击产生两条数据
- **全局点击反馈**：任意按钮点击后立刻进入处理态（强调描边 + 转环），请求返回即恢复，不出现「点了没反应」的等待空窗
- 安全加固：CSP / nosniff / frame / referrer、Host 与 Origin 校验、分层限流、审计日志（文件 + `event_logs` 表）、错误脱敏、超大请求体拦截

## 架构

| 层 | 实现 |
| --- | --- |
| 静态前端 | Vite 构建 + Workers Static Assets（`public/` 下 app.js / styles.css / PWA 资源），`_headers` 提供安全头 |
| API | `src/worker/index.ts`：Hono 把 `/api/*` 转发给唯一的 `PLAN_DO` |
| 存储 | **D1 数据库 `zzy`（权威持久层）** + `PlanStore` Durable Object 的同步 SQLite（执行引擎）：每次请求把写语句重放到 D1，首次绑定时双向合并已有数据。未绑定 D1 时自动回落纯 DO SQLite，功能不变 |
| 兼容层 | `src/worker/compat.js`：SQL 兼容层与写语句记录、响应适配器、`node:crypto` 同步加密、安全工具、建表语句、D1 同步工具 |

业务代码与本地版基本同构：`db.prepare().get/all/run`、`send(res, ...)` 等调用通过兼容层桥接到 DO SQLite 与 `Response`，因此提醒策略、建议引擎、汇总文案、导出导入语义都保持原样。

## 模块说明

| 模块 / 文件 | 功能 |
| --- | --- |
| `src/worker/index.ts` | Worker 入口：Hono 把 `/api/*` 转发给唯一 `PLAN_DO`，并注入可信的 Host / Origin / 客户端 IP |
| `src/worker/store.js` | 业务层：账号与验证码、会话空闲超时、忘记密码请求、日周月计划与任务、执行计时与温柔汇总、五级提醒、预备池分析与转正、规则建议、导入导出与按账号快照、大模型通道、用户管理与改进模块（长文本 + 幂等）、登录 / 操作日志查询、安全校验 |
| `src/worker/compat.js` | 运行时兼容层：`SqlDb`（SQL 兼容 + 写语句记录）、`ResAdapter`、AES-256-GCM Vault、安全头 / Host / Origin / 限流 / 审计（落 `event_logs` 表）、建表语句（含 `password_reset_requests`）与 D1 建表补列工具 |
| `src/worker/store.d.ts` | `store.js` 的 TypeScript 声明，供入口做类型检查 |
| `index.html` | 页面骨架：启动态 + 登录 / 注册 / 忘记密码三视图、个人中心内嵌节，主界面按「概览 → 提醒 → 计划 → 任务 → 执行台 → 预备池 → 建议 → 用户管理 → 改进 → 安全 → 日志」排列，无编号与标题备注；用户管理与日志默认仅管理员可见 |
| `public/app.js` | 前端主逻辑：启动态与认证三视图、20 分钟空闲检测、全局按钮即时反馈、能力探测、个人中心内嵌视图、各模块渲染、排序与上下移动、多步任务、用户管理与重置密码请求、改进长文本与内嵌编辑 + 刷新、日志自动刷新、所有 `/api/*` 请求（含超时保护） |
| `public/styles.css` | 视觉系统：设计令牌（冷白薄荷 / 青碧 / 中文衬线展示字 / 等宽数字）、焦点条与进度环、氛围层、栅格与长文本折行、错峰入场序列、响应式与 `prefers-reduced-motion` 降级、`[hidden]` 兜底 |
| `public/sw.js` | PWA 离线外壳：网络优先、离线回退、`/api/*` 永不缓存、版本更新通知 |
| `public/manifest.webmanifest` + 图标 | PWA 安装元数据与 192/512 图标 |
| `public/_headers` | 静态资源安全响应头（CSP、nosniff、frame、referrer 等） |
| `wrangler.json` | 部署配置：`PLAN_DO` 绑定、Durable Object 迁移、D1 `DB` 绑定、`RESET_PASSWORD` 变量、静态资源目录 |
| `wrangler.d1.example.json` | 在新账户重建 D1 `zzy` 绑定的参考配置（需填真实 `database_id`） |
| `vite.config.ts` | Vite + React + Cloudflare 插件的构建与本地 workerd 运行时配置 |
| `scripts/verify-cloud.mjs` | 27 项端到端自检（安全、隔离、执行链路、备份、错误脱敏） |
| `README.md` | 功能、架构、模块、部署、配置与安全边界说明 |

## 本地开发

```bash
npm install
npm run dev        # http://localhost:5173
npm run check      # tsc + vite build + wrangler deploy --dry-run
node scripts/verify-cloud.mjs   # 27 项端到端自检（需 dev 已启动）
```

`.dev.vars` 可放本地环境变量（已被 gitignore 排除）。

## 自动发布到 Cloudflare

仓库已接入 Cloudflare Workers 的 Git 集成，推送到 `main` 后自动构建发布。构建命令 `npm run build`，部署用 `wrangler deploy`；`wrangler.json` 已声明 `PLAN_DO` 绑定、`new_sqlite_classes` 迁移与 D1 `DB` 绑定（见下方），首次部署自动创建 Durable Object 命名空间。

### D1 数据库 zzy（已启用）

代码已完整支持 D1：绑定名为 `DB` 时，所有写操作会镜像到 D1 数据库 `zzy`，首次绑定时双向合并已有数据，DO 重启 / 迁移后可从 D1 恢复。`GET /api/d1/status` 返回当前是否启用。

`wrangler.json` 已配置 `d1_databases`：`binding: DB`、`database_name: zzy`、`database_id` 已填本账户下 `zzy` 的真实 UUID。Cloudflare 要求部署配置必须带真实 `database_id`（不能只写数据库名）；以后若更换账户或数据库，需同步更新这个 ID，否则部署会失败。推送 `main` 后 Workers Builds 自动部署，首个请求做一次双向合并，把已有 DO 数据写入 D1；空库也会由 `SCHEMA_SQL` 自动建表。

如需在别的环境重建这套配置，参考 `wrangler.d1.example.json`。

未绑定时 `GET /api/d1/status` 返回 `enabled: false`，数据仍存 DO SQLite，功能不受影响。

发布后访问 `https://jhtserver.qlxtools.asia/`（自定义域名）。

### 账号、权限与协作模块

- **注册 / 登录**：默认登录页；点「注册账号」切到注册页，此时登录按钮消失。注册需账号（2–40 位中文 / 字母 / 数字 / 下划线）、昵称（1–24 位、禁特殊符号）、密码（8–128 位、须含字母和数字、无空格）、确认密码与验证码，前后端双重格式校验，重名返回 409，成功后自动登录。
- **个人中心**：展示账号、昵称、权限、最近登录；可改昵称；点「修改密码」后展开新密码 / 确认密码 / 验证码，确认即生效；「退出登录」清除会话并回到登录页。
- **超级账号 `zhuzhuxia`**：天然拥有管理员权限，且是唯一能点「已解决」的账号。
- **管理员**：由超级账号在维护模块授予 / 取消，拥有「维护」与「功能改进」模块的查看与操作权限（可编辑任意建议，但不能标记已解决）。
- **维护模块**：`GET /api/admin/users` 用户列表；`POST /api/admin/users/:id/role` 授权；`POST /api/admin/users/:id/reset-password` 重置密码为 `wrangler.json` 中 `RESET_PASSWORD` 变量的值（默认 `jht890908`），同时清除该用户全部会话。重置后建议尽快改密。
- **功能改进模块**：`GET/POST /api/requests` 与 `/api/requests/:id/{update,delete,resolve}`，所有人可见；编辑 / 删除限提交人或管理员；`resolve` 仅 `zhuzhuxia`。
- **无计划任务**：DO SQLite 默认开启外键，故用隐藏的 `inbox-<user_id>` 计划承载独立任务，前端把它归入「独立任务」且不列入计划列表；数据仍按 `user_id` 隔离。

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
- 敏感字段落库为 `enc:v1:` 密文，主密钥保存在 DO 内部；密码用 scrypt + 随机盐；会话 token 256 位随机、7 天绝对有效且 20 分钟无操作失效（`sessions.last_seen_at`），HttpOnly + SameSite=Strict。
- 数据主存于 Cloudflare **D1 数据库 `zzy`**（启用后，写语句每次请求同步镜像）；未绑定 D1 时存 Durable Object 的 SQLite（单实例全局存储）。不再是本地文件，跨设备用同一账号登录即可看到自己的数据。
- 备份语义：云端「快照」按账号生成并加密存放，保留最近 10 份；恢复只替换当前账号数据。
- 本地 `scripts/verify-cloud.mjs` 会创建临时账号，dev 状态保存在 `.wrangler/state`，删除该目录即清空；生产数据以 D1 为准。
