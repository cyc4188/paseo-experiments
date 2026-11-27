# Experiments

Experiments tracks experiment trees, immutable snapshots, and local or Slurm/SSH runs inside Paseo. It updates inline cards in the agent timeline and wakes agents when runs finish or raise flags.

## How it works

The plugin bridges the local `orx` engine API v2. Experiment attribution and an idempotent wakeup outbox live in a local SQLite database at `~/.paseo/plugin-data/paseo-experiments/state.db`, so runs stay decoupled from Paseo daemon or plugin reloads.

## Requirements

- Paseo `>=0.17.3`.
- Node with the built-in `node:sqlite` module.
- The `orx` CLI installed on the daemon host. If it is not on `PATH`, set its binary path in Settings.

## What you get

The Workspace Experiments panel lists experiments in Agent, Workspace, and Project scopes. It shows the experiment lineage tree, compares metrics across runs, and streams run logs live. Each run can use the local backend, Slurm, or SSH.

Elsewhere in Paseo:

- Timeline cards show run phase, duration, exit code, metrics, and open flags inside the agent conversation.
- Composer pills show active run counts for an agent and open the panel.
- The `/exp` slash command opens the panel, reports status, cancels a run, or opens the Compute screen.
- The `@run` attachment source finds runs by run ID, experiment title, or status.
- The global Compute screen reports engine health, compute hosts, authentication state, and active runs on the host.
- Injected `exp_*` agent tools let agents create experiments, launch runs, check status, read logs, and cancel runs.

## Settings

Settings control the `orx` binary path and data directory, the default backend and default Slurm host, whether `exp_*` agent tools are injected, and whether finished or flagged runs wake the launching agent.
