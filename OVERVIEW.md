# Experiments

Experiments tracks experiment trees, immutable snapshots, and local or remote runs (Slurm, SSH, Ray, Kubernetes, Hugging Face, Modal, Tinker, Vercel, and OpenResearch Cloud) inside Paseo. It updates inline cards in the agent timeline and wakes agents when runs finish or raise flags.

## How it works

The plugin bridges the local `orx` engine API v2. Experiment attribution, project activation mode (`auto` / `on` / `off`), and an idempotent wakeup outbox live in a local SQLite database at `~/.paseo/plugin-data/paseo-experiments/state.db`, so runs stay decoupled from Paseo daemon or plugin reloads.

## Requirements

- Paseo `>=0.17.3`.
- Node with the built-in `node:sqlite` module.
- The `orx` CLI installed on the daemon host. If it is not on `PATH`, set its binary path in Settings.

## What you get

The Workspace Experiments panel lists experiments in Agent, Workspace, and Project scopes. It shows the experiment lineage tree, compares metrics across runs, streams run logs live, and lets you switch each repository's experiment mode (`Auto` / `On` / `Off`).

Elsewhere in Paseo:

- Timeline cards show run phase, duration, exit code, metrics, and open flags inside the agent conversation.
- Composer pills appear when an agent has active or flagged runs and open the panel.
- The `/exp` slash command opens the panel, toggles project mode (`/exp on|off|auto`), reports status, cancels a run, or opens the Compute screen.
- The `@run` attachment source finds runs by run ID, experiment title, or status.
- The global Compute screen configures SSH hosts, Slurm/cloud backends, and the default compute target in `orx`, and monitors engine health and active runs.
- Injected `exp_*` agent tools (`exp_create`, `exp_run`, `exp_status`, `exp_logs`, `exp_cancel`, `exp_flag`, `exp_wake`, `exp_guide`) let agents run and manage experiments asynchronously.

## Settings

Settings control the `orx` binary path and data directory (hot-applied), whether `exp_*` agent tools are injected, and whether finished or flagged runs wake the launching agent. Compute backends and defaults are configured in the Compute screen.
