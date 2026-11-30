# paseo-experiments

A [Paseo](https://getpaseo.com) plugin that integrates [OpenResearch (`orx`)](https://openresearch.sh) for ML/research experiment tracking, remote compute orchestration (Slurm, SSH, Ray, Kubernetes, Hugging Face, Modal, Tinker, Vercel, OpenResearch Cloud, and Local), immutable Git snapshots, and reliable asynchronous agent wakeup.

## Features

- **Experiment Lineage Tree & Metrics**: Track parent/child experiments across **Agent**, **Workspace**, and **Project** scopes (worktrees in the same Git repo share one experiment tree), inspect scalar metrics (`::orx::` protocol), and stream live logs.
- **Everyday Dev vs. Experiment Isolation**: Per-project experiment mode (`Auto` / `On` / `Off`) keeps everyday coding repositories completely untouched—no experiment tools or prompts are injected until a project opts in (or already has experiments / `.orx/`).
- **Unified Compute Management**: Configure SSH hosts, Slurm clusters (with partition auto-discovery), Ray, Kubernetes, Hugging Face, Modal, Tinker, Vercel, OpenResearch Cloud, and Local directly from Paseo's **Compute** screen. Default backend/flavor settings live directly in `orx` as the single source of truth (`project default → machine default → local`, fail-closed on remote failures).
- **Immutable Reproducibility**: Every run captures an immutable Git ref (`refs/exp/<slug>`) plus a SHA-256 tarball snapshot and aligns unchecked-out `orx/*` experiment branches before submission.
- **Reliable Asynchronous Agent Wakeup**: Runs execute asynchronously under detached `orx up` supervision—surviving Paseo daemon or plugin reloads—and wake the launching (or subscribed) agent via a SQLite-backed idempotent Outbox when a run finishes or raises a flag, without ever interrupting an active turn.
- **Native Cross-Platform Paseo Surfaces**:
  - **Experiments Panel** (workspace / explorer panel)
  - **Compute Screen** (sidebar footer & Command Center)
  - **Inline Timeline Cards** (live phase, duration, metrics, exit code, and flag badges in chat)
  - **Composer Pill** (visible when an agent has running or flagged runs) & **Workspace Row Badge**
  - **Slash Command** (`/exp`) & **`@run` Attachment Source**
  - **8 Injected Agent Tools** (`exp_create`, `exp_run`, `exp_status`, `exp_logs`, `exp_cancel`, `exp_flag`, `exp_wake`, `exp_guide`)

## Requirements

- **Paseo** `>= 0.17.3`
- **Node.js** with built-in `node:sqlite` support
- **OpenResearch (`orx`)** CLI installed on the Paseo daemon host:

```bash
curl -fsSL https://openresearch.sh/install.sh | sh
```

If `orx` is installed outside `PATH`, configure **orx binary path** in **Settings → Experiments** (changes hot-apply without reloading the plugin).

## Installation

Install from a local clone into Paseo:

```bash
git clone https://github.com/cyc4188/paseo-experiments.git
cd paseo-experiments
npm install
paseo plugin install .
```

To reload after local edits:

```bash
paseo plugin reload paseo-experiments
```

## Usage

### 1. Project Mode (`Auto` / `On` / `Off`)

Control whether a repository activates experiment tools for interactive agents:

- **`Auto` (default)**: Silent on normal software repositories; automatically activates when the repo has experiments, is linked to an `orx` project, or contains `.orx/`.
- **`On`**: Always inject `exp_*` tools and workflow guidance for this repository.
- **`Off`**: Explicitly disable experiment tool injection for this repository.

Toggle from the **Experiments** workspace panel header or via `/exp on`, `/exp off`, `/exp auto`.

### 2. Configuring Compute

Open the **Compute** screen from the sidebar footer (**CPU** icon), Command Center (`Cmd+K` → `Open experiment compute`), or `/exp compute`:

- Add/test SSH hosts and configure Slurm login nodes, partitions, CPU/memory/timeout defaults, or cloud backends.
- Choose a **Default** compute backend (stored in `orx`). When `exp_run` omits `backend`, `orx` resolves `project default → machine default → local` and fails closed if the target backend is unreachable—it never silently falls back to `local`.

### 3. Slash Commands & Shortcuts

| Entry | Description |
|---|---|
| `/exp` or `/exp open` | Open the Experiments panel |
| `/exp on \| off \| auto` | Set project experiment mode |
| `/exp status` | Refresh active run summary and open the panel |
| `/exp cancel <runId> [reason]` | Cancel a running job |
| `/exp compute` | Open the Compute screen |
| `Cmd+K` → `Open experiments panel` | Jump to Experiments panel |
| `Cmd+K` → `Open experiment compute` | Jump to Compute screen |
| `Cmd+K` → `Experiments settings` | Open plugin Settings |
| `@` attachment picker | Attach recent runs to an agent prompt |

### 4. Injected Agent Tools

When enabled for a project, interactive agents receive:

| Tool | Purpose |
|---|---|
| `exp_create` | Create a root or child (`parentExperimentId`) experiment node |
| `exp_run` | Capture an immutable snapshot and launch an async run |
| `exp_status` | Inspect the experiment tree, runs, and metrics |
| `exp_logs` | Read tail or byte-range logs (auto-suppresses duplicate terminal wakeups) |
| `exp_cancel` | Cancel an active run |
| `exp_flag` | Resolve an anomaly flag (`keep`, `stop`, `dismiss`) |
| `exp_wake` | Subscribe the current agent to another agent's run |
| `exp_guide` | On-demand workflow reference (`metrics`, `tree`, `compute`, `all`) |

## Settings

Open **Settings → Experiments** (or `Cmd+K` → `Experiments settings`):

- **orx binary path** / **orx data directory**: Override auto-detected `orx` binary or data location (hot-reloaded).
- **Inject experiment tools**: Toggle `exp_*` tool and prompt injection on interactive agent startup.
- **Auto wake agents**: Toggle Outbox wakeup delivery when runs finish or raise flags.

Compute backend defaults and credentials are managed in the **Compute** screen.

## Architecture

```mermaid
flowchart TD
    subgraph Client["Paseo Client Surfaces (React Native, cross-platform)"]
        PANEL["ExperimentsPanel"]
        COMPUTE["ComputeScreen & ComputeTargetDetail"]
        CARD["RunTimelineCard"]
        PILL["ComposerPill & WorkspaceBadge"]
        SETTINGS["SettingsScreen"]
    end

    subgraph Server["Plugin Server (index.server.ts)"]
        SVC["ExperimentsService\n(server/service.ts)"]
        TOOLS["exp_* Agent Tools\n(server/tools.ts)"]
        OUTBOX["OutboxDispatcher\n(server/outbox.ts)"]
        SNAP["Git Snapshotter\n(server/snapshot.ts)"]
        STORE["ExperimentStore\n(SQLite WAL)"]
        ORX["OrxBackend\n(REST + SSE + CLI)"]
    end

    ENGINE["Detached orx up\n(Local / Slurm / SSH / Ray / K8s / Cloud)"]

    Client -- "RPC & Subscriptions" --> SVC
    TOOLS --> SVC
    SVC --> STORE
    SVC --> SNAP
    SVC --> OUTBOX
    SVC --> ORX
    ORX <-- "REST / SSE" --> ENGINE
    OUTBOX -- "Timeline cards & idle wakeup" --> Client
```

### Directory Layout

```text
├── index.client.tsx          # Client surface, slash command & Command Center registration
├── index.server.ts           # Server RPC, subscription, settings & lifecycle hook wiring
├── shared/
│   ├── contracts.ts          # Typed RPC, subscription & attachment contracts
│   ├── settings.ts           # Host-scoped plugin settings schema
│   └── types.ts              # Shared domain schemas (experiments, runs, compute, flags)
├── server/
│   ├── service.ts            # Central orchestrator, SSE loop, log streaming & project gating
│   ├── orx-backend.ts        # OpenResearch v2 REST/SSE/CLI adapter & compute settings proxy
│   ├── backend.ts            # Thin RunBackend protocol interface
│   ├── store.ts              # SQLite WAL store (projects, experiments, runs, outbox)
│   ├── outbox.ts             # Idempotent agent wakeup & live timeline card projector
│   ├── snapshot.ts           # Immutable Git ref + tar snapshots & orx/* branch sync
│   ├── tools.ts              # 8 exp_* agent tools & on-demand guides
│   └── __tests__/            # Node native test suite
└── client/
    ├── ExperimentsPanel.tsx  # Scoped lineage tree, comparison table & live log drawer
    ├── ComputeScreen.tsx     # Workflow-first compute overview & active runs
    ├── ComputeTargetDetail.tsx # Per-backend & SSH host configuration forms
    ├── RunTimelineCard.tsx   # Inline conversation run status card
    ├── ComposerPill.ts       # Per-agent active/flagged run pill
    ├── WorkspaceBadge.tsx    # Workspace row active count badge
    ├── SettingsScreen.tsx    # Engine paths & agent integration settings
    └── format.ts             # Pure formatting helpers
```

Local plugin state is stored at `~/.paseo/plugin-data/paseo-experiments/state.db` (overridable via `PASEO_EXPERIMENTS_DB_PATH`).

## Development

```bash
npm run typecheck   # TypeScript check (tsc --noEmit)
npm test            # Run unit & integration tests (node --test)
```

> **Cross-platform rule**: Files under `client/` and `index.client.tsx` run across Paseo's web, desktop, and mobile surfaces—do not import `node:*` modules or use DOM globals (`window`, `document`, HTML tags).
