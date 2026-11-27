# `paseo-experiments` 项目设计与实施计划

> **目标**：开发一个本地 Paseo 插件 `paseo-experiments`，参考 OpenResearch（`orx`，本地参考仓：`/Users/chen/Workspace/OpenSource/OpenResearch`）的实验引擎与反向注入设计，让 **Paseo** 专注 Agent 编排、工作区与跨端 UI，由插件提供**实验树、不可变快照、跨算力（Local / SSH / Slurm 等）可靠执行、实时监控与结果自动唤醒 Agent** 的完整闭环。

---

## 1. 核心架构与技术路线

插件 `server/` 运行在 Paseo daemon 的独立 Node 子进程中，通过抽象 `RunBackend` 接口（`submit / observe / cancel / logs / signals`）支持平滑演进：

- **V1（最小闭环 MVP — 优先落地）**：
  - 底层桥接本地 `orx up` API v2（`GET /api/v2/hello` HMAC 握手校验 + `Bearer` 认证、`POST /api/v2/runs`、`GET /api/v2/events` SSE、日志与信号接口；实验节点创建结合 `orx` CLI / 本地项目映射），直接复用 `orx` 已打磨成熟的 `orx-host`、Slurm/SSH 通道复用、Auth Breaker 与 `orx-signals`。
  - 插件自身专注打通四件事：
    1. `server.addHook("agent.open.before")`（过滤 `purpose === "interactive"`）注入 `defineAgentTool` 结构化实验工具、上下文环境变量与 `appendSystemPrompt` 工作流提示；
    2. 插件私有 SQLite（Node 内置 `node:sqlite`，WAL 模式，落盘至 `~/.paseo/plugin-data/paseo-experiments/state.db`）持久化 `Project(project_root) ↔ Workspace ↔ Experiment ↔ Run ↔ Agent` 多对多归属关系与 Transactional Outbox；
    3. 监听运行事件并通过 `paseo.agents.ref(agentId).timeline.append(...)` 原地刷新对话时间线实验卡片；
    4. 实验终态 / 异常 Flag 通过插件侧 Outbox 忙闲门控（监听 `agent.turn.before` / `agent.turn.after`，空闲时合并投递、不打断正在进行的 turn）幂等唤醒 Paseo Agent。
- **V2（完整跨端体验）**：
  - 补齐 `Workspace Panel`（顶部提供 **`当前 Agent / 本工作区 / 整个项目`** 三档 Scope 切换、实验谱系树、Run 列表、指标对比、基于 `defineSubscription` 的按需实时日志流、一键跳回来源 Agent）、侧边栏工作区运行徽章（`addWorkspaceRowBadgeItem`）、`Composer Pill`、`/exp` Slash Command、Command Center 入口、`@run` Attachment Source、全局 `Compute` Screen 与插件 `Settings` 页（`defineSettings` + `addSettingsScreen`）。
- **V3（可选去 `orx` 外部依赖）**：
  - 如需摆脱本地 `orx` 二进制依赖，可将 `RunBackend` 实现替换为直接驱动 `orx-host` 或原生 SSH/Slurm 脱离式 wrapper，无需改动上层 Outbox、工具和客户端 UI。

---

## 2. Paseo 插件原语映射

| 能力 | Paseo 插件注册 / API（`>=0.17.3`） | 对应 `orx` 设计 |
| --- | --- | --- |
| Agent 身份绑定与工具注入 | `server.addHook("agent.open.before")`（launch-only `env` + `defineAgentTool` + `appendSystemPrompt`） | 注入 `ORX_CHAT_SESSION_ID` 与 `orx mcp` |
| 对话内实时实验卡片 | `paseo.agents.ref(id).timeline.append({ id: "exp-run-<runId>", ... })` + `addTimelineRenderer` | 聊天内嵌实验监控卡片（同 `id` 原地刷新） |
| 终态 / Flag 反向唤醒 | 插件 SQLite Outbox + `server.addHook("agent.turn.* / agent.archive.after")` 忙闲门控 + `.send()` 合并投递 | `run_notices` 事务发件箱 + `watch_run_notices` |
| 工作区/项目实验面板 | `addWorkspacePanel("experiments")`（三档 Scope：`当前 Agent / 本工作区 / 整个项目`）+ `addWorkspaceRowBadgeItem` + `defineSubscription` 实时流 | Dashboard 实验树（`scope: agent/project`）、Run 详情与日志尾随 |
| 输入框状态药丸 | `addComposerPill`（如 `2 running · 1 flagged`，per-agent） | Composer 上方活跃 Run 提示条 |
| 快捷控制与引用 | `addSlashCommand("exp")` + `addCommandCenterItem` + `addAttachmentSource("experiment-run")` | 快捷状态/取消命令与历史 Run 上下文引用 |
| 全局算力与插件设置 | `addScreen("compute")` + `addSidebarFooterItem` + `addSettingsScreen`（`defineSettings`） | Compute Settings & 集群/熔断状态管理 |

---

## 3. 从 `orx` 继承的 5 条核心设计铁律

1. **控制面与执行进程彻底解耦**：`paseo plugin reload` 或 Paseo daemon 重启绝不能杀掉正在运行的本地/Slurm 实验；远端/本机作业必须以脱离式 wrapper 运行，依赖排他 `started` 哨兵（至多启动一次）与原子 `exit.json` 回执。
2. **`Phase` 与 `Contact` 正交分离**：`Phase`（`submitting / starting / running / done / failed / cancelled / lost`）仅凭确凿证据推进，绝不因 SSH 断联或超时误判终态；`Contact`（`live / unreachable / needs_auth / stopping`）独立展示，并保留 SSH Auth Breaker 防锁集群账号。
3. **不可变快照 + 复用 Paseo Worktree**：绝不再套第二层 Git worktree 与 Paseo 抢分支检出权；提交实验时校验/记录当前 commit，按 SHA-256 打包不可变 `.tar` 快照，并用轻量 Git ref（如 `refs/exp/<slug>`）关联实验树节点。
4. **Transactional Outbox + 幂等去重**：通知先落盘 SQLite，按 `(run_id, agent_id, dedupe_key)` 唯一去重，确保插件 reload 或重启后不重复注入；投递遵循 Paseo `queue` 语义不打断正在进行的 turn；若 Agent 已归档/被用户主动停止，则自动退役不复活；若 Agent 已提前读取该已结束实验日志，则跳过重复终态播报。
5. **插件 SQLite 为唯一事实源**：Paseo 的 `timeline.append` 仅驻留 daemon 内存（重启丢失且单条限 64 KiB），因此时间线卡片只作轻量实时投影，完整实验树、Run 状态与指标由插件私有 SQLite 持久化。

---

## 4. 目录结构规划（遵循 Paseo >=0.8.0 插件规范）

```text
paseo-experiments/
├── PLAN.md                   # 本文档
├── paseo-plugin.json         # { "id": "paseo-experiments", "requirements": { "paseo": ">=0.17.3" } }
├── OVERVIEW.md               # Paseo 插件详情页说明
├── package.json
├── tsconfig.json
├── index.server.ts           # 注册 before/on hooks、RPC、Subscription，拉起 Engine 与 Outbox
├── index.client.tsx          # 注册 Panel、TimelineRenderer、ComposerPill、SlashCommand 等
├── shared/
│   ├── contracts.ts          # defineRpc / defineSubscription / defineAttachmentSource 的 Zod 契约
│   └── types.ts              # Phase、Contact、RunSummary、TimelineData（零 Node/RN 依赖）
├── server/
│   ├── store.ts              # 插件私有 SQLite (WAL)：experiments、runs、subscriptions、outbox
│   ├── backend.ts            # RunBackend 接口定义
│   ├── orx-backend.ts        # V1 桥接本地 `orx up` API v2（descriptor 发现、HMAC 认证、SSE）
│   ├── outbox.ts             # 幂等唤醒投递器 + timeline.append 原地刷新投影
│   └── tools.ts              # `agent.session_open` 注入的 exp_* 工具定义
└── client/
    ├── ExperimentsPanel.tsx  # 实验树、Run 列表、实时日志订阅（纯 React Native 原语）
    ├── RunTimelineCard.tsx   # 对话时间线内嵌状态卡片
    ├── ComposerPill.ts       # per-agent 活跃实验药丸管理
    └── ComputeScreen.tsx     # 全局算力与集群状态页
```

> **客户端硬约束**：`client/` 仅使用 React Native 原语（`View` / `Text` / `Pressable` / `ScrollView` / `TextInput`），颜色全部取自 `theme.colors`，布局响应 `layout.compact`，不使用任何 DOM API 或 HTML 标签，确保桌面端、浏览器和移动端一致可用。

---

## 5. 实施里程碑

- **M0：插件脚手架与文档**
  - 使用 `paseo plugin init` 初始化工程结构，配置 `paseo-plugin.json`、`tsconfig.json` 与 `shared/` 契约；确认 `npm run typecheck` 通过。
- **M1：存储层与 `orx` API v2 桥接**
  - 实现 `server/store.ts`（SQLite WAL + Outbox 表）与 `server/orx-backend.ts`（发现/拉起 headless `orx up`、提交实验、取消、读取日志、消费 `/api/v2/events` SSE）。
- **M2：Agent 工具注入与反向唤醒闭环**
  - 实现 `server.before("agent.session_open")` 注入 `exp_*` 工具与环境变量；
  - 实现 `server/outbox.ts`：状态变更实时 `timeline.append`，终态/Flag 幂等唤醒 Agent；
  - 用真实本地实验验证完整闭环（Agent 调工具提交 → 卡片实时更新 → 结束后自动唤醒 Agent 分析）。
- **M3：跨端客户端 UI**
  - 实现 `RunTimelineCard`、`ExperimentsPanel`（含 `defineSubscription` 实时日志流）、`ComposerPill`、`/exp` Slash Command 与 `@run` Attachment Source；
  - 在宽屏桌面与窄屏/移动端布局及明暗主题下完成校验。
- **M4：Slurm 端到端验证与收尾**
  - 在 Slurm 后端验证提交、断联恢复、取消、信号折叠与结果回推；完善 `OVERVIEW.md` 与测试。

---

## 6. 开始编码前待与用户确认的问题

1. **V1 底层策略**：确认 V1 是否先采用「桥接本地 `orx up` API v2」（最快跑通含 Slurm 的完整能力），还是希望直接原生实现 SSH/Slurm 执行层？
2. **优先算力后端**：V1 重点验收的后端是 `Local + Slurm`，还是还需要优先覆盖其他后端（如裸 SSH / Modal / K8s）？
3. **工具注入方式**：优先通过 Paseo 的 `defineAgentTool` 直接注入结构化工具（`exp_create` / `exp_run` / `exp_status` / `exp_logs` / `exp_cancel`），还是同时保留在 shell 中调用 `orx` CLI 的兼容模式？
4. **插件启用权限**：本地开发验证阶段需要在 Paseo daemon 开启 `pluginsEnabled: true`（如尚未开启），开始安装前会向用户确认。
