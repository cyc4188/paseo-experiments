# `paseo-experiments` 项目设计与实施计划

> **目标**：开发一个本地 Paseo 插件 `paseo-experiments`，以 OpenResearch（`orx`，本地参考仓：`/Users/chen/Workspace/OpenSource/OpenResearch`）作为**唯一的底层算力与作业执行引擎**，让 **Paseo** 专注 Agent 编排、工作区与跨端 UI，由插件提供**实验谱系树、不可变快照、跨算力（Local / SSH / Slurm / Ray / K8s / HF / Modal / Tinker / Vercel / OpenResearch Cloud）配置与执行、实时监控与结果自动唤醒 Agent** 的完整闭环。

---

## 1. 核心架构与技术路线

插件 `server/` 运行在 Paseo daemon 的独立 Node 子进程中，采用 **“Paseo 控制面（插件） + `orx` 执行引擎（独立 detached 进程）”** 的分层解耦架构：

- **执行层（复用 `orx`，不再自研替代 runtime）**：
  - 直接复用本地 `orx up --headless` 作为唯一生产执行引擎：通过 descriptor 发现 + `GET /api/v2/hello` HMAC 校验 + `Bearer` 认证对接 `/api/v2/runs`、`/api/v2/events`（SSE）、日志分页与 Flag 决策接口，并通过 `/api/settings/*` 与 `/api/compute/*` 复用 `orx` 全部 10 类算力后端的配置、SSH 主机增删与 preflight 探测（`orx-host`、SSH 复用通道、Auth Breaker、内容寻址 `source.tar` 远端同步与 `orx_run` 监控）。
  - 保留轻量抽象接口 `RunBackend`（`server/backend.ts`）仅用于**隔离 `orx` HTTP/CLI 协议变更**以及在单元测试中注入内存 `FakeBackend`，**不规划也不另写替代 `orx` 的自定义 runtime**。
- **控制面与跨端体验（由本插件负责）**：
  1. **三层隔离与渐进式激活（兼顾日常工程开发与科研实验）**：
     - **项目级模式 `experiment_mode`（`auto / on / off`，默认 `auto`）**：持久化于 SQLite `projects` 表。纯日常开发项目在 `auto` 下无实验信号时**零注入**（不注入 `exp_*` 工具、不消耗 System Prompt token）；一旦该项目已有实验记录、已关联 `orx` 项目、存在 `.orx/` 标记或用户在面板/`/exp` 启用，即自动激活；用户也可随时手动切为 `on` 或 `off`。
     - **L0 动态分流 Prompt**：仅对已激活项目的交互式 Agent 通过 `server.addHook("agent.open.before")` 注入 `exp_*` 工具与极简分流规则（清晰区分“单元测试/typecheck/lint/短 smoke check 走普通 shell” vs “训练/微调/benchmark 评测/消融/GPU/Slurm/长任务走 `exp_create` + `exp_run`”），并附带一行当前已配置的 `orx` 默认算力摘要（对共享型 OpenCode 服务跳过自定义 `env` 注入以确保兼容）。
     - **L1 按需实验指南工具（`exp_guide`）**：0 常驻上下文成本，不污染仓库 `.claude/skills/`；仅在 Agent 需要接入 `::orx::` / `orx_run.py` 指标上报、规划多轮实验树或排查 Slurm/SSH 算力问题时按需调用 `exp_guide(topic)` 加载。
  2. 插件私有 SQLite（Node 内置 `node:sqlite`，WAL 模式，落盘至 `~/.paseo/plugin-data/paseo-experiments/state.db`）持久化 `Project(project_root) ↔ Workspace ↔ Experiment ↔ Run ↔ Agent` 多对多归属关系与 Transactional Outbox，并在远程提交慢于 SSE 时按 `orx_run_id` 事务合并；
  3. Git 工作区桥接（`server/snapshot.ts`）：多 worktree 统一归并到主仓库 `project_root`，不套第二层 worktree；提交前生成不可变 `refs/exp/<slug>` + `<sha256>.tar`，并将未检出的 `orx/*` 分支引用同步至当前工作区快照，保证 `orx` 远端执行与 Paseo 工作区提交完全一致；
  4. 实时投影与可靠唤醒（`server/outbox.ts`）：监听 SSE 状态变化通过 `paseo.agents.ref(agentId).timeline.append(...)` 原地刷新对话时间线实验卡片；终态与异常 Flag 通过 Outbox 忙闲门控（监听 `agent.turn.before` / `agent.turn.after` / `agent.archive.after` / `agent.close.after`）在 Agent 空闲时合并投递、绝不打断正在进行的 turn；
  5. 完整跨端客户端 UI：涵盖 `ExperimentsPanel`（`当前 Agent / 本工作区 / 整个项目` 三档 Scope、实验谱系树、Run 列表、指标对比、实时日志流、来源 Agent 跳转）、OpenResearch 风格的 `ComputeScreen`（默认算力切换、10 类后端配置、直接添加/测试/删除 SSH 主机、Slurm 分区自动探测、Auth Breaker 监控与全局活跃 Run）、`RunTimelineCard`、`ComposerPill`、`WorkspaceBadge`、`/exp` Slash Command、Command Center 入口、`@run` Attachment Source 与 `SettingsScreen`。

---

## 2. Paseo 插件原语映射

| 能力 | Paseo 插件注册 / API（`>=0.17.3`） | 对应 `orx` 设计 |
| --- | --- | --- |
| Agent 身份绑定与工具注入 | `server.addHook("agent.open.before")`（`defineAgentTool` + `appendSystemPrompt`，按 provider 兼容处理 `env`） | 注入 `ORX_CHAT_SESSION_ID` 与 `orx mcp` |
| 对话内实时实验卡片 | `paseo.agents.ref(id).timeline.append({ id: "exp-run-<runId>", ... })` + `addTimelineRenderer` | 聊天内嵌实验监控卡片（同 `id` 原地刷新） |
| 终态 / Flag 反向唤醒 | 插件 SQLite Outbox + `server.addHook("agent.turn.* / agent.archive.after / agent.close.after")` 忙闲门控 + `.send()` 合并投递 | `run_notices` 事务发件箱 + `watch_run_notices` |
| 工作区/项目实验面板 | `addWorkspacePanel("experiments")`（三档 Scope：`Agent / Workspace / Project`）+ `addWorkspaceRowBadgeItem` + `defineSubscription` 实时流 | Dashboard 实验树（`scope: agent/project`）、Run 详情与日志尾随 |
| 输入框状态药丸 | `addComposerPill`（如 `2 running · 1 flag`，per-agent） | Composer 上方活跃 Run 提示条 |
| 快捷控制与引用 | `addSlashCommand("exp")` + `addCommandCenterItem` + `addAttachmentSource("experiment-run")` | 快捷状态/取消命令与历史 Run 上下文引用 |
| 全局算力配置与监控 | `addScreen("compute")` + `addSidebarFooterItem` + `/api/settings/*` 代理 | OpenResearch Compute Settings（后端配置、SSH 主机管理、Slurm 分区探测、熔断重试） |
| 插件自身设置 | `defineSettings` + `addSettingsScreen` | `orx` 路径、默认后端与 Agent 集成开关 |

---

## 3. 从 `orx` 继承的 5 条核心设计铁律

1. **控制面与执行进程彻底解耦**：`paseo plugin reload` 或 Paseo daemon 重启绝不杀死正在运行的 `orx up` 及本机/远端实验；依赖 `orx` 自身的 detached 进程托管、排他哨兵与原子退出回执。
2. **`Phase` 与 `Contact` 正交分离**：`Phase`（`submitting / starting / running / done / failed / cancelled / lost`）仅凭确凿证据推进，绝不因 SSH 断联或超时误判终态；`Contact`（`live / unreachable / needs_auth / unreconciled / stopping`）独立展示，并保留 SSH Auth Breaker 防锁集群账号。
3. **不可变快照 + 复用 Paseo Worktree**：绝不再套第二层 Git worktree 与 Paseo 抢分支检出权；提交实验时按 SHA-256 打包不可变 `.tar` 快照并写入 `refs/exp/<slug>`，同时仅对未检出的 `orx/*` 分支执行 `git update-ref` 对齐当前快照，绝不触碰用户分支或工作区文件。
4. **Transactional Outbox + 幂等去重**：通知先落盘 SQLite，按 `(run_id, agent_id, dedupe_key)` 唯一去重，确保插件 reload 或重启后不重复注入；投递遵循 Paseo 闲时合并语义不打断正在进行的 turn；若 Agent 已归档/被用户主动停止，则自动退役不复活；若 Agent 已提前读取该已结束实验日志，则跳过重复终态播报。
5. **插件 SQLite 为唯一控制面事实源**：Paseo 的 `timeline.append` 仅驻留 daemon 内存（重启丢失且单条限 64 KiB），因此时间线卡片只作轻量实时投影，完整实验树、归属关系、Run 状态与指标由插件私有 SQLite 持久化。

---

## 4. 目录结构（遵循 Paseo >=0.17.3 插件规范）

```text
paseo-experiments/
├── PLAN.md                       # 本文档
├── paseo-plugin.json             # { "id": "paseo-experiments", "requirements": { "paseo": ">=0.17.3" } }
├── OVERVIEW.md                   # Paseo 插件详情页说明
├── package.json
├── tsconfig.json
├── index.server.ts               # 注册 Hooks、RPC、Subscription，拉起 Service 与 Outbox
├── index.client.tsx              # 注册 Panel、Compute Screen、TimelineRenderer、Pill、SlashCommand 等
├── shared/
│   ├── contracts.ts              # defineRpc / defineSubscription / defineAttachmentSource（全小写命名 + Zod 契约）
│   ├── settings.ts               # defineSettings 插件设置 schema
│   └── types.ts                  # Phase、Contact、Experiment/Run、ComputeOverview、TimelineData（零 Node/RN 依赖）
├── server/
│   ├── store.ts                  # 插件私有 SQLite (WAL)：projects、experiments、runs、subscriptions、outbox、agent_state
│   ├── snapshot.ts               # 多 worktree projectRoot 解析、不可变 tar/ref 快照、安全 orx/* 分支同步
│   ├── backend.ts                # 轻量 RunBackend 接口（用于隔离协议细节与测试注入）
│   ├── orx-backend.ts            # 唯一生产后端：桥接 `orx up` API v2 / settings API / SSE / CLI
│   ├── outbox.ts                 # 幂等唤醒投递器 + timeline.append 原地刷新投影
│   ├── service.ts                # ExperimentsService 业务编排与 SSE 事件分发
│   ├── tools.ts                  # `agent.open.before` 注入的 exp_* 工具定义
│   └── __tests__/                # store / orx-backend / outbox / service 单元测试
└── client/
    ├── format.ts                 # 时长、指标、Phase/Contact 展示格式化
    ├── ExperimentsPanel.tsx      # 三档 Scope、实验树、Run 列表、指标对比、实时日志流、Flag 决策
    ├── RunTimelineCard.tsx       # 对话时间线内嵌状态卡片
    ├── ComposerPill.ts           # per-agent 活跃实验药丸管理
    ├── WorkspaceBadge.tsx        # 侧边栏工作区活跃实验徽章
    ├── ComputeScreen.tsx         # OpenResearch 风格 Compute 总览、默认后端切换、Auth Breaker 与活跃 Run
    ├── ComputeTargetDetail.tsx   # SSH 主机增删测、Slurm 分区探测与参数配置、Ray/K8s/Cloud 凭据配置
    └── SettingsScreen.tsx        # 插件设置页
```

> **客户端硬约束**：`client/` 仅使用 React Native 原语（`View` / `Text` / `Pressable` / `ScrollView` / `TextInput` / `Switch`），颜色全部取自 `theme.colors`，布局响应 `layout.compact`，不使用任何 DOM API 或 HTML 标签，确保桌面端、浏览器和移动端一致可用。

---

## 5. 实施里程碑与当前进度

- **M0：插件脚手架与契约**（✅ 已完成）
  - 完成工程结构、`paseo-plugin.json`、`tsconfig.json`、`shared/types.ts`、`shared/contracts.ts`（统一全小写 RPC/Subscription 命名）与 `shared/settings.ts`。
- **M1：SQLite 存储层、不可变快照与 `orx` 桥接**（✅ 已完成）
  - 完成 `server/store.ts`（WAL + 三档 Scope + Outbox）、`server/snapshot.ts`（多 worktree 归并 + 不可变快照 + `orx/*` 分支同步）与 `server/orx-backend.ts`（descriptor 发现、HMAC 握手、detached `orx up`、API v2、SSE 与全部 `/api/settings/*` 算力配置代理）。
- **M2：Agent 工具注入与反向唤醒闭环**（✅ 已完成）
  - 完成 `server/tools.ts`、`server/outbox.ts`、`server/service.ts` 与 `index.server.ts`；修复 OpenCode 共享服务环境变量兼容、远程 Slurm 提交与 SSE 竞态合并、子实验 `orx/*` 分支滞后问题。
- **M3：跨端客户端 UI 与 Compute 资源配置**（✅ 已完成）
  - 完成 `ExperimentsPanel`、`RunTimelineCard`、`ComposerPill`、`WorkspaceBadge`、`ComputeScreen` + `ComputeTargetDetail`（对齐 OpenResearch 的算力配置与 SSH 主机直接添加）、`SettingsScreen` 与 `/exp` 命令。
- **M4：真实集群验收与发布收尾**（🚧 进行中）
  - ✅ 已在 `hpc3` Slurm 集群（`debug` 分区 NVIDIA H100 80GB HBM3）通过本地 Paseo 模拟 Agent 跑通真实 `nanochat.gpt.GPT` 端到端闭环（`exp_create` → `exp_run` → 实时卡片 → Slurm 完成 → Outbox 自动唤醒 → `exp_logs` 汇总）；
  - ✅ 单元测试 43/43 通过，`tsc --noEmit` 0 错误，跨端纯 RN 原语审计 0 违规；
  - ⬜ 剩余收尾项：
    1. 完善 [OVERVIEW.md](file:///Users/chen/Workspace/OpenSource/paseo-experiments/OVERVIEW.md)（补充 Compute 算力配置、Slurm 接入与 `orx` 安装指南）；
    2. 在 `ComputeScreen` 未安装 `orx` 状态下补充一键复制官方安装命令提示；
    3. 补充 `ExperimentsPanel` 快捷启动的更多已配置后端选项（同步 `ComputeOverview` 中已就绪的 Ray/K8s/HF/Modal 等后端）与移动端/窄屏真机视觉微调。

---

## 6. 已拍板架构决策记录（ADR）

1. **底层执行引擎决策**：**长期采用 `orx` 作为唯一底层算力与作业执行引擎，不再单独开发替代 `orx` 的自研 runtime**；`RunBackend` 仅作为协议隔离层与测试替身接口保留。
2. **算力配置入口决策**：直接参考 OpenResearch 的 Compute 页面，在插件 `Compute` Screen 中代理 `orx` 的 `/api/settings/*` 与 `/api/compute/*` 接口，支持界面内直接添加/删除/测试 SSH 主机、配置 Slurm 参数与自动发现分区、配置 Ray/K8s/云凭据与切换默认后端，保持与 `orx` CLI 配置完全同步。
3. **工具注入方式决策**：采用 Paseo `defineAgentTool` 直接注入结构化 `exp_*` 工具与系统提示词，由插件服务端统一处理快照、分支同步、归属记录与 Outbox 订阅。
4. **多 Worktree 与 Agent 归属模型决策**：以主仓库 `project_root` 聚合多个 Paseo worktree；通过 `experiments.created_by_agent_id`、`runs.launched_by_agent_id` 与 `run_subscriptions` 并集语义支撑 `Agent / Workspace / Project` 三档视图切换。
5. **日常开发与实验分流决策**：按项目维度维护 `experiment_mode`（`auto / on / off`），纯开发项目默认静默零注入；已激活项目采用“L0 极简分流规则 + 动态算力摘要 + L1 按需 `exp_guide` 工具”的分层策略，既保证实验任务自动走 `orx`，又不干扰日常编码/单测且不往用户仓库写入 skill 文件。
