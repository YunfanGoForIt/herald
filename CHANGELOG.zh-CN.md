# 更新日志

[English](CHANGELOG.md) | **简体中文**

本文件记录 Herald 的所有重要变更，译自[英文版](CHANGELOG.md)；两者不一致时以英文版为准。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。1.0 之前，次版本之间可能有不兼容的变更。

## [未发布]

## [0.2.3] - 2026-12-31

- SDK 可查询数据库、备份和组件清单各自的格式版本，保留原有备份文件头。
- 看板批量刷新前重新验证权限，按工作空间限制文档读取量。空闲发送队列在下次到期时唤醒。
- 可按需选择渠道、扩展与执行器，关闭看板或命令行入口，并在同机多个实例间共享启动额度。
- 支持在宿主源码目录外开发与测试扩展。版本化客户端接口提供授权范围内的任务、审批及事件查询。
- 按签发方和回执关闭已确认的私聊卡片。队列含长提示词时，任务选择占用更少内存。
- 访客工作区上限调整为 10 GiB，原文件仍可下载及删除。

## [0.2.2] - 2026-12-31

### 新增

- **中英文看板。** 登录页可切换简体中文和英文。登录后优先使用当前账号的语言偏好。同一浏览器上的多个账号可以各自选择语言。
- **回复语言。** 账号可单独选择智能体的回复语言。管理员可为工作空间设置默认值，对话管理者可按会话指定回复语言。
- **扩展翻译。** 服务端和看板 SDK 新增 `i18n` 能力。扩展可声明双语文案，复用带参数的消息，并按当前账号或任务选择语言。
- **扩展工具。** 支持对话侧栏、限定范围的本人决策和接收端专属工具。宿主按任务筛选可用工具，等待扩展就绪后再接收事件。
- **会话与卡片。** 批量刷新会话，合并短时间内的连续追问，停用已被替代的交互卡片。转交候选列表会将多行标题压缩为单行。
- **命令行。** 通过 `--lang` 或 `HERALD_LANG` 选择英文或简体中文。

### 配置

- 使用 Node.js 26.15.1 或更高版本及 pnpm 12.31.0。重启前重新安装依赖并构建看板。

- Herald 的 `defaultLocale` 默认值为 `en`。需要简体中文界面时可在 `config/profile.json` 中设置 `"defaultLocale": "zh-CN"`。`language` 继续控制智能体默认的回复语言。

## [0.2.1] - 2026-12-30

### 新增

- **共享对话**。支持邀请成员、把渠道身份绑定到工作空间账号，以及置顶对话。每轮发言使用独立执行会话，仅引用有限的已发布消息。个人技能限私人会话使用。
- **模型路由与用量**。可按工作空间和角色分配执行档案。扩展能从允许的档案中选择，观察用量、费用和缓存命中情况，调整缓存有效期。OpenCode 和 Pi 支持执行档案，自定义执行器也可以使用 Gemini 中转。
- **授权与渠道**。扩展可暂停任务以等待外部授权，核验后继续原任务。渠道支持接入向导、卡片能力声明和表单处理。飞书新增文档评论、时间轴、选择字段与卡片提交重试。
- **SDK 工具**。运行 `node scripts/sdk.mjs features` 查询宿主能力。用 `requiresSdk` 声明必需接口，用 `check-channel` 检查独立渠道，通过 `HERALD_CHANNELS` 加载。SDK 新增任务与对话接口、按权限挂载的技能目录和可选示例。

### 变更

- 团队群聊沿用所在工作空间的权限。涉及所有者身份、私人会话或主管机器人的连接，需要具备全部空间写权限的所有者管理。
- 部署方可为指定扩展放宽 Webhook 请求体大小和频率限制。默认限制保持不变。

### 修复

- **命令行**。`herald status <编号> --json -t <秒数>` 等待超时时，即使先前已收到进度，也会在最后一份状态快照中标明 `timedOut: true`。客户端以退出码 124 结束，任务继续运行。
- 请求排队后和重试前重新检查权限。渠道账号换绑后，旧表单提交失效。
- 单次请求格式错误不会再使其他用户的模型档案暂停。流式响应分帧更新用量时保留已报告的思考 token。

## [0.2.0] - 2026-12-30

### 新增

- **独立扩展开发**。运行 `node scripts/sdk.mjs init ../team-portal` 生成带本地类型包的服务端和看板示例。通过 `@herald/sdk` 和 `@herald/sdk/web` 使用宿主能力，支持版本化服务、任务事件、身份绑定和卸载清理。
- **MCP 管理**。所有者可以导入、停用和测试服务，查看执行器支持的协议。导入时默认跳过重名配置，停用托管项会同时屏蔽同名的低优先级定义。
- **任务与对话**。支持按用户权限分页查询历史，按编号或标题查找任务，保留分会话草稿和附件，并在对话中回答待办问题。
- **模块化微内核与领域 SDK（`core/sdk/`、`#herald/sdk`、`@herald/web-sdk`）**：将超大模块按职责拆分为 `core/db/`、`core/api/chat/`、`core/knowledge/kb/`、`core/knowledge/memory/`、`core/broker/self-code/`、`core/conversation/inbound/`、`core/tasks/retention.ts`；新增基于 `zod` 的 `parseBody()`、事务化 `plugin_migrations`、`users.meta`、可插拔 `AuthProvider`、`inbound` 钩子与指令、`outboundChecks`、`routeTask`/`selectHarness`、`schedules`、`runtimeFacts`、`onEvent`/`emitCoreEvent`，以及前端页面/导航/设置标签/侧栏组件/引导步骤/认证/主题/插槽与 `HERALD_EXTENSIONS` 外部插件加载。
- **通用模型中转引擎与新一代执行器（`core/protocols/`、`harnesses/{opencode,pi,acp}/`）**：统一覆盖 OpenAI `/v1/responses`、`/v1/chat/completions`、Anthropic `/v1/messages` 与 Gemini 流式协议，内置多 Key 冷却轮换、并发信号量、429 退避与快速切换、原子预算预留及 SSRF 校验；新增原生 OpenCode（`run` JSON 与 `acp`）、Pi（`rpc` 严格 LF JSONL 与 `json`）以及通用 ACP stdio 执行器。
- **团队模式 RBAC、Web Chat 与多实例隔离**：新增 `mode: 'personal' | 'team'`、`users`/`user_identities`/`space_members`/`web_threads`（幂等迁移旧 `admin` 表）、核心 API 角色与空间鉴权、带在线感知与三层连发合并的 Web Chat、并行会话分叉（`~p<hex>`），以及 `INSTANCE_TAG` / `instanceShmDir()` 多实例部署隔离。
- **暖纸 6 主题前端设计系统**：拆分模块化 `web/styles/`，内置 6 套配色主题（暖纸、森林鼠尾草、板岩靛蓝、杏色黄昏、极简墨灰、炭黑深色），新增零依赖 `<Markdown>` 渲染器、CJK 输入法防误触、可搜索 `SettingsShell`，全面升级 `Sidebar`、`Chat`、`Login`、`Models`、`Overview`、`Usage` 与 `Users` 页面。
- **前后端严格类型检查与完整 CI**：根目录 `tsconfig.json` 与 `tsconfig.web.json` 全面启用 `strict: true`，新增 `core/profile.d.mts`，修复 `scripts/check` 中 `grep` 吞掉非零退出码的问题，新增 `deploy/egress/test_policy.py` 与依赖漏洞审计任务。
- **团队门户示例扩展**：新增 `extensions/example-team-portal/`，演示零修改内核完成团队门户定制。

### 变更

- **性能与可靠性**：调优 SQLite WAL PRAGMA 并补齐高频表索引；上线夜间留存清理（`checkpoints`、`events`、`outbox`、`archive/*.jsonl`、备份与依赖缓存）；异步化 `kbSyncAsync`、`scrypt` 与维护扫描；`operations.ts` 改用 `AsyncLocalStorage`；限制内存 `Map` 规模，清理重复索引与遗留文件，完善 `SIGTERM`/`SIGINT` 优雅停机。
- **渠道与提示词缓存**：新增 `resolveReplyTarget()` 反解已知 `omt_` 话题 ID，飞书多附件回复先文后图锚定同一话题，补充 `missing_scope` 6 小时退避与 `HERALD_FEISHU_POLL` 开关；固定 Claude Code `--tools` 集合并减少热续接轮次重复上下文。
- **CLI 性能、体验与全英文提示**：小文件（≤8 MB）上传跳过预检并单遍流式计算 SHA-256，支持多文件并发上传（`put -j/--jobs`、`ask -f`），`follow()` 改为自适应退避轮询，增加请求超时与 `429`/`504` 重试，并行加载扩展与 `whoami` 项，为 `status` 与 `files` 增加 `--json`，服务端增加单块内存 SHA-256 与目录配额短缓存，补齐登录轮询 `pollSecret`，并将 CLI 帮助与说明全部统一为英文。
- **防循环、降错与降噪**：在 `mcp/server.mjs` 内置全执行器通用防循环与重复报错熔断器（`createToolGuard`）；附件校验统一附带 `400`/`403`/`404` 状态码避免误报 500；Antigravity 遇到失效模型名自动降级至默认模型并过滤空参数内部 checkpoint 噪音；`ownerApproved` 工作任务不再注入误导静默的 `siblings`/`warm` 提示；增强 DeepSeek 400 `thinking` 块自动清理重试。

### 安全

- 临时下载链接改为拷贝已校验普通文件至 root 所有的 `control/downloads/` 并以 `O_NOFOLLOW` FD 流式输出，消除符号链接 TOCTOU。
- CLI 上传/下载增加逐级 `lstatSync` 防符号链接逃逸、`O_NOFOLLOW` 以及按文件异步互斥锁。
- `self_code` 与 `secret op=remove` 收紧为仅本人发起任务可改（本人批准的任务可执行 `secret` 的 `define`/`list`/`save`，覆盖已有非空字段仍需本人直接批准），补全敏感路径清单，禁止 `op=check` 在宿主机直接运行暂存测试文件，watchdog 回滚改为 JSON 计划消除 shell 拼接；加固 GitLab 归档解压与 GitHub/GitLab 编码路径穿越校验。
- 修复出口代理 DNS rebinding TOCTOU（`server_connect`）与 DNS 异常 Fail-Open，收紧 `/git-upload-pack` 校验；加固 Antigravity `/gemini/*` 中继与 `/dev/shm` 令牌锁；微信/QQ 附件下载增加逐跳重定向 SSRF 校验；飞书 OAuth 补充 `oauth_state` Cookie 防 CSRF；`ops` SQL 强制 `LIMIT` 并屏蔽 `temp_downloads`。

### 升级提示

- 升级前备份数据库和资料目录。新增表和索引会在启动时自动迁移。使用 OpenCode 或 Pi 前重建或更新 worker 镜像。
- 内置执行角色调整为 `work`、`listen`、`light`、`cli`。人类成员直接发起的日常工作默认委托执行，旧的 `memberWork` 开关已移除。旁听转交保留只读权限，回答问题与审批独立处理。
- 使用扩展白名单并需要内网监控的部署，请将 `intranet` 加入清单。团队用户登录需要显式绑定本地账号。

## [0.1.8] - 2026-12-29

### 新增

- **CLI `--sha256` 校验输出**：`herald get --sha256` 下载完成后直接输出 SHA-256 摘要，并向 CLI 扩展上下文暴露 `sha256Of`（`channels/cli/herald.mjs`），便于扩展下载命令在本地直接校验。
- **从文件保存凭据**：`secret` `op=save` 支持 `file`（含 `jsonKey`/`jsonMap`/`keepFile`）、`values`/`value` 与 `match`，封装写入后自动清理临时源文件。
- **Antigravity 远程 HTTP MCP 支持**：将 `task.mcpServers` 中的远程 HTTP 服务（`url`）透传进 `harnesses/antigravity/driver.mjs`。

### 变更

- **统一本人控制与已批准工作任务权限**：`core/broker/desk.ts` 中的本人控制支持在群聊触发（`self_code.deploy` 仍禁止任务自批）；同步对齐 `ownerApproved` 工作任务在 `core/sdk.ts`、`core/access/disclosure.ts`、`core/access/policy.ts`、`core/tools/github.ts`、`core/tools/gitremote.ts`、`core/broker/self-code.ts` 与 `channels/feishu/` 中的放行逻辑。

### 修复

- **减少外发误拦截**：收紧 `core/conversation/sent-checks.ts` 中的 `ELSEWHERE` 与放行断言检测，并优化 `core/conversation/outbound.ts` 的兄弟任务回声判定（3 分钟窗口、0.88 bigram 重合度）。

## [0.1.7] - 2026-12-28

### 新增

- **敏感 `owner_config` 写入仅限私聊**：新增 `ownerPrivateSeat()`，对 `secret`、`grant`、`friend` 审批/吊销/角色/签发/绑定、全局执行器顺序与路由、扩展生命周期、`ownerAliases` 与 `ownerDirectGithub` 仅放行主人私聊写入，`memberWork` 仍默认关闭。
- **看板类型检查与错误边界**：`tsconfig.web.json`（`npm run typecheck`）接入 `npm run build`，并在 `web/App.tsx` 根节点加入 `PageErrorBoundary`。
- **用量归因与标准缓存命中率**：新增 `core/usage-model.ts` 统一供应商与成本归因，改用标准 Prompt Cache Hit Rate（`cacheRead / (input + cacheWrite + cacheRead)`），并将系统状态中的 Harness 与 `lark-cli` 版本查询改为异步。
- **`self_code` 部署韧性升级**：同步备份与恢复 `dist/`，重启后同时校验 `systemctl is-active` 与本机 HTTP 健康检查（`/api/auth/status`，最多 5 次重试），并把完成或自动回滚通知发回 `sourceOrigin`。

### 变更

- **静态优先提示词与缓存稳定性**：将 `prompts/system.mjs` 中的动态空间与会话行移到末尾，`claude-code` 中 `notes()` 置于 `memory` 之前，通过 `manifestVisible` 保持 `owner`/`member` 的 `toolManifest` 一致（权限仍由 `extensionCall` 运行时严格校验）。
- **Antigravity 宿主机驱动加固**：改用确定性防碰撞 `runHome`（`control/agy-homes/<space>-<prefix>-<hash12>`），校验 `conversations` 软链并在 `finally` 清理凭据文件，夜间 `sweepAgyHomes(14)` 清理过期目录，加入 `AGY_CLI_AUTO_COMPACT_OVERRIDE=512K`、`orchestrator` 跳过 effort、token 原子回写、代理环境变量透传，以及精确增量用量与单步峰值 `contextTokens`。

### 修复

- **飞书/Lark OAuth 与卡片**：新增递归 `deepString`/`deepArray` 解析（修复 `userScopes` 数组）、严格 `extractLarkUserIdentity`（不再回退读取机器人 `openId`）、后台 OAuth `startAutoPoll()`，以及 `cardOf()` 剔除不安全按钮时的显式警告。
- **会话路由与连接器凭据新鲜度**：`connectors.ts` 改为实时读取 `credential(space, kind)`；收紧 `woke()` 判定（要求 `\n\n【唤醒】` 与结果检查点）；拆分 `explicitAddressed` 与 `implicitThread`（未显式点名的话题允许 `[静默]`）；新增 `shouldBypassTrivialAck()`（旁路卡片点击、引用机器人回复、私聊/显式 `@` 问候、近期机器人追问确认以及 `handled='reacted'` 后的重复消息）。

## [0.1.6] - 2026-12-26

### 新增

- **共享容器缓存**：扩展持久化依赖与工具缓存目录（`XDG_CACHE_HOME`、`UV_PYTHON_INSTALL_DIR`、`UV_TOOL_DIR`、`PNPM_STORE_DIR`、`YARN_CACHE_FOLDER`、`BUN_INSTALL_CACHE_DIR`、`CARGO_HOME`、`RUSTUP_HOME`、`R_LIBS_USER`），共享只读 `/opt/tools/ms-playwright`，并将 Codex `.tmp` 软链到临时目录在结束时清理。
- **受控 `self_code` 自部署**：新增 `owner_config action=self_code`（`status|check|deploy|rollback|restart`），支持分阶段语法/类型/测试校验、版本备份、重启失败自动回滚，并对核心敏感路径保留逐次审批。
- **`ownerDirectGithub` 策略**：允许本人发起的工作任务直接执行常规 GitHub PR/提交操作并私信留痕，`invite` 与 `public` 仍需审批。

### 修复

- **快照空间统计与归档瘦身**：修复重复扣减已排除 guest 工作区字节的问题，改为保留 1 份完整日归档并在替换成功后清理旧包，同时排除 `.elan` 与 `codex/.tmp`。
- **群聊汇报被吞与跨发送人误合并**：剥离驱动与外发检查中的前导静默标记确保唤醒群交付正常送达；活跃任务合并要求同发送人或显式引用回复；`chatSiblings()` 排除已转交任务。
- **减少误拦截与误污染**：同会话历史、`peerSpaces` 及只读文档/帮助查询不再触发污染；跨公司检查尊重 `peerSpaces`，反引号内的静默标记不再误拦。

## [0.1.5] - 2026-12-25

### 新增

- **`/api/cli/client` 条件缓存（`ETag` / `304`）**：每次请求先完成鉴权再校验 `If-None-Match`，客户端按 token 的 SHA-256 缓存在本地（权限 `0600`），登出或吊销时立即清理。
- **`ask --timeout` 与 `-c <任务号>`**：`ask`（及 `status <id>`）支持 `-t`/`--timeout <秒>`（超时返回退出码 `124`，服务端任务继续运行），`-c` 支持显式指定要续接的历史任务 ID。

### 变更

- **严格的 CLI 参数解析**：`parse()` 支持 `--`、`--flag=value` 与可选值参数；在 `ask`、`status`、`files`、`put`、`get`、`rm` 中遇到未知选项直接报错（退出码 `2`），不再误拼进正文。

## [0.1.4] - 2026-12-25

### 新增

- **Antigravity 宿主机驱动**（`harnesses/antigravity/driver.mjs`）：使用 Google OAuth 运行 `agy`，每轮隔离临时 `HOME`（随 token 一并拷贝 `.gemini/antigravity-unified-session` 与配置），启用 `--no-server --sandbox`，按会话持久化对话并在旧会话失效时自动重开，补齐 `authFailed`/`limitReset` 故障转移、`SIGTERM` 中断标记、容器清理，以及 `driver.mjs` / `run.mjs` 的 `modelHasEffort` 防护。
- **可配置的跨空间只读上下文共享**（`profile.sharedContext` + `peerSpaces`）：允许指定空间共享只读知识、任务、文档和 `recall` 记忆；写入仍隔离在各自空间，跨公司外发检查（`taint` + `companyMarkers`）保持生效。
- **仅本人可改的 `ownerAliases` 设置**：允许主人显式指定在群聊中按本人放行个人资料查询的发送者，排除在成员可调数值之外。
- **跨会话同步与新群直发**：私聊或其他会话向群发送消息后，自动向该群活跃任务写入仅含公开正文的 `task_notices`；已收到消息的新群在列表同步前也可直接发送。

### 变更

- **30 秒前置回执与预估耗时**：私聊和群聊首个回执提醒均降至 30 秒，要求明确写出预估分钟数；被 `alreadySent` 拦截的群自述回执改为私信主人；旁听轮明确提示已发 `send_message` 后结束只写 `NO_REPLY`；failover 重试保留 ETA 提醒。
- **认证失效冷却与静默切换**：`AUTH_PAUSE_MS` 调至 24 小时并新增 `clearLimited()`；仅在没有备用执行器可接手时私信主人。
- **归档瘦身**：夜间归档改为整个排除 `spaces/guest/workspace`。
- **QQ 附件预下载优化**：预下载所有非语音文件（含 `type='file'`），保留原文件名，支持 24 小时回溯（最多 20 个 / 60 MB），下载前校验 `content-length` 并收紧触发关键词。

### 修复

- **在途消息去重与自述拦截**：`sent-checks.ts`、`messages.ts`、`outbound.ts` 统一补齐 `'sending'` 状态；`TOLD_REPLY` 补拦单字 `回`、`我在群里…`、`已在话题补上` 和 `已完成并发送到群里`，同时避免误杀 `已回滚`、`已通知产品组：` 等真实答复。
- **减少外发误拦**：不再误拦自我介绍中的 `分身` 以及普通的提示词写法或开源技术栈讨论。
- **问题卡片续跑权限边界**：主人回复问题卡片时保留原发起人范围并加 `ownerApproved: true`，不再将不可信请求提权为 `isOwner: true`。
- **定时任务漏排告警范围**：仅检查标题与 `【唤醒】` 段落，避免一次性任务因提及每日限额触发误报。
- **飞书直发回退 4xx 处理**：`createDirect` 回退路径统一包装为 `refused(...)`。

## [0.1.3] - 2026-12-21

### 新增

- **共享工具链缓存**（`core/tasks/dep-cache.ts`）：按信任池挂到 `/cache`，复用 Go、npm/pnpm、Corepack、pip、uv、Playwright、Lean（`ELAN_HOME`）、PyTorch Hub（`TORCH_HOME`）、matplotlib（`MPLCONFIGDIR`）和 Hugging Face Hub（`HF_HUB_CACHE`）缓存。
- **定时任务漏排告警**：已经历过定时唤醒的任务如果结束时未安排下次唤醒且未说明停止，立即记告警并私信主人。
- **对话签发 CLI 新密钥**（`owner_config friend op=issue`）：支持为新账号或已有活跃账号签发密钥，仅直接私信发给主人，不进入模型上下文或日志。
- **执行器按角色排除**（`denyRoles`）：可禁止指定执行器自动接单或 failover 接手特定角色（如 `cli`）。
- **Antigravity 看板登录卡片**：支持 `agy login --no-browser` 交互式登录，带 10 分钟超时与临时目录清理。

### 变更

- **归档瘦身**：`ARCHIVE_EXCLUDES` 新增排除 `.lake`、`pydeps-build`、`.venv`、`venv`、`venv_*`。
- **SQLite 复合与热路径索引**：修复重复索引名（新增 `tasks_status_space`、`outbox_status_created`），并补齐 `tasks_scheduled_wake`、`tasks_origin_chat`、`outbox_origin_chat`、`events_task_created`。
- **轨迹导出缓存**：`claude-code` 按 `(size, mtimeMs)` 跳过未变化的 `.jsonl` 主会话与 subagent 轨迹重读。
- **Antigravity 版本缓存**：`agy --version` 按二进制 `mtimeMs` 缓存，避免每次状态轮询同步 spawn。

### 修复

- **飞书/Lark 回复回退**：不对 `omt_` 话题 ID 调 `reply`，目标消息失效/撤回时（覆盖 HTTP 拒绝与非 0 API 返回码）自动降级为直接发送到聊天。
- **闲时压缩饿死**：单个 `distill` 排队或运行不再阻塞其他闲置会话在热缓存窗口内触发压缩。
- **`friend op=issue` 重名保护**：按 `name` 查到多个账号时返回 `409`，要求传 `id`。
- **`mainHarness(role)` 兜底**：兜底链优先保留 `allowsRole(id, role)`。
- **Antigravity 就绪判定**：在订阅运行时接通前，`ready()` 仅以 `apiKey` 为准，避免误报就绪后 409。

## [0.1.1] - 2026-12-17

### 新增

- **按受众分开的智能体笔记**：每类受众（主人、每个群、其他每个人、每个 CLI 用户）在 `<data>/spaces/<space>/agent-memory/` 下有自己的笔记文件夹；Claude Code 把它当作原生 auto-memory，其他执行器在对话开头拿到 `MEMORY.md`。旁听轮次和已被标记（读过不该给当前受众的内容）的轮次不写笔记，轮次结束时被标记的会还原本轮改动。知识整理（distill）只对没有原生记忆的执行器运行。
- **`transfer` 工具**：消息可以转给同一聊天里还热着的另一个会话，不必开新会话。
- **卡片**：`send_message card` 支持一句大字结论、大号关键数字、链接按钮和最多六个回复按钮（按钮文字不能是审批决定或命令）；通道可以原地重绘已发消息（`Channel.redraw`，飞书/Lark 已实现）。
- **CLI 与聊天身份互认**：`owner_config friend op=link` 把一个人的聊天身份和 CLI 账号认作同一人，`op=rename` 改名。
- **`write:web` 授权**：在授权覆盖的工作里打开出站写代理，每次启动记一次授权用量。
- **合并规则**：`owner_config rule_add replaces=[编号]` 合并规则并沿用原范围；规则已满时明确拒绝，不再悄悄删最旧的。
- **巡检**：运行中的任务会被检查是否卡住、是否超时，有限次数地重新排队。

### 变更

- **重启不再等运行中的任务**：容器执行器脱离服务进程运行，由下一个服务进程接管。
- **会话**只在提示缓存已冷且上下文较大时轮换；话题线程轮换为 `<key>-rN`。
- **发送前的群聊纪律**：每轮对一个群的消息数有上限；与刚发过的内容近似时退回给模型（`repeat=true` 可覆盖）；最终答复如果只是重复兄弟任务的消息、只是汇报本任务已经发过的内容、在主群里只是接口原始 JSON、或声称做了并未做的授权，都不发出。
- **审批和等待中的请求**两天后静默过期；拒绝时不在群里发任何消息。
- **连发合并**：同一人 5 秒内的连续消息合成一条（最多等 30 秒）。`unsend` 不限时间和条数；`send_message at` 最多提前 14 天。
- **默认值**：给其他 agent 的回复每小时最多 20 条，输出上限 16,000 tokens，主人规则最多 120 条并每天整理。
- **代码结构**：大模块拆分（`core/conversation/{outbound,sent-checks,chats,owner-commands,chat-state}.ts`、调度器、执行器注册、扩展加载器和 CLI 服务端），旧文件转为再导出。
- **执行镜像**升级到 Node 26.15。

### 修复

- 任务输入文件改为先删后写，工作区里留下的符号链接不能再把它们引到别处。
- 识别 Claude Code 的周额度提示，能够切换执行器。
- 只含表情标签的 QQ 消息按问候处理（回一个表情，不回复文字）。

## [0.1.0] - 2026-12-06

首个公开版本。

### 新增

- **内核**（`core/`）：控制服务，带加密的 SQLite 存储；调度器为每个任务启动独立容器；任务生命周期（`awaiting_approval`、`queued`、`scheduled`、`running`、`complete`、`blocked`、`paused`、`cancelled`），服务重启后接着跑未完成的任务。
- **场景**（space）：每个场景有自己的凭据、知识库、会话和工作目录；来源标记阻止内容在场景之间泄漏。
- **Broker**：任务容器对外的每个动作（发消息、知识库、Git、扩展工具）都经过控制服务，按身份、场景和授权检查；容器里没有凭据，只能经只读的出口代理读网页。
- **审批与访问**：有风险或不可撤销的操作要主人审批；主人、成员、访客三种角色；授权在看板和聊天里管理。
- **执行器**（harness）：Claude Code、Codex 和 Antigravity 按顺序排列、可以互换；一个额度用完或出错时，由下一个接手（带着对话和产出）。
- **聊天渠道**：飞书/Lark、QQ、微信连接器，以及 `herald` 命令行（单文件客户端，可自更新，附公开帮助页）。
- **看板**（`web/`）：React 看板；首个管理员用一次性令牌创建，登录用密码 + TOTP，附恢复码；连接执行器和聊天渠道；任务、审批、用量和设置。
- **扩展**：SDK（`core/sdk.ts`、`web/sdk.ts`）可以添加工具、HTTP 路由、看板卡片、命令行命令、提示词钩子和后台任务；加载时检查版本范围；`extensions/example` 是起点。
- **知识与记忆**：每个场景一个资料库、对话回忆、按需读取的技能（skill）、来自 `config/mcp.json` 的 MCP 服务器，以及所有执行器共用的 MCP 工具服务（`mcp/server.mjs`）。
- **配置**：部署设置在 `config/profile.json`（智能体名字、主人、时区、语言、公网地址、启用的扩展）；人设和指南在 `config/`；默认提示词是中性的英文。
- **运维**：worker 镜像（`image/`）、systemd 单元、Caddy 与 HTTPS 设置、出口代理、Git 辅助容器、安装脚本、加密备份和安全重启（`deploy/`）。
- **工具**：`scripts/check`（类型检查、只能经 SDK 引用内核的规则、`.mjs` 语法）、拉取第三方技能的 `scripts/fetch-skills`，以及 `node --test` 测试集。

### 已知限制

- 看板和服务端消息目前是中文，界面文字还没有抽出来做翻译。

[未发布]: https://github.com/jgwy/herald/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/jgwy/herald/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/jgwy/herald/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/jgwy/herald/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/jgwy/herald/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/jgwy/herald/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/jgwy/herald/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/jgwy/herald/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/jgwy/herald/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/jgwy/herald/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/jgwy/herald/compare/v0.1.1...v0.1.3
[0.1.1]: https://github.com/jgwy/herald/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jgwy/herald/releases/tag/v0.1.0
