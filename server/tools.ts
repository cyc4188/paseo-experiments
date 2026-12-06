import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
  type AgentToolResult,
} from "@getpaseo/plugin/server";
import { z } from "zod";

import type { RunRecord } from "../shared/types";
import { isTerminalPhase } from "../shared/types.ts";
import { resolveGitProjectRoot } from "./snapshot.ts";
import type { ExperimentsService } from "./service";

export const EXPERIMENT_SYSTEM_PROMPT = `Experiments are enabled for this project through the exp_* tools (backed by OpenResearch / orx).

CRITICAL RULE — ALWAYS use exp_* tools instead of the \`orx\` CLI:
- NEVER run \`orx\` CLI commands directly in shell (\`orx create-experiment\`, \`orx exp run\`, \`orx exp status\`, \`orx logs\`, \`orx exp cancel\`, \`orx up\`, etc.) — even if the user says "use orx".
- Always use \`exp_create\`, \`exp_run\`, \`exp_status\`, \`exp_logs\`, \`exp_cancel\`, \`exp_flag\`, \`exp_wake\`, and \`exp_guide\`. They ARE backed by \`orx\` and automatically register the Git repository in \`orx\`, capture immutable snapshots, render live cards in Paseo, and wake you automatically via Outbox (no manual sleep or timer polling).

When to use normal shell vs exp_* tools:
- Normal shell: unit tests, typecheck, lint, formatting, quick (<30s) syntax/smoke checks, and everyday git/code edits.
- exp_create + exp_run: model training, fine-tuning, full benchmark evaluation, hyperparameter sweeps/ablations, and any GPU, Slurm, SSH, or long-running (>1m) job. Do NOT run these blocking in shell or hand-write sbatch scripts.

Workflow rules:
- Commit code changes before calling exp_run so the immutable snapshot and experiment branch capture your exact code.
- Omit \`backend\` in exp_run to use the configured default compute target. Switch backends only when the user explicitly names one; NEVER silently fall back to \`backend="local"\` or local shell when remote compute fails or is unreachable.
- exp_run is asynchronous: it returns immediately with a run ID and renders a live card in this conversation. Do NOT poll, sleep, or set timers; end your turn or continue unrelated work. You will be woken automatically when the run finishes or raises a flag.
- Use exp_status to inspect the experiment tree, exp_logs to read output, exp_flag to resolve anomalous flags, exp_cancel to stop a run, and exp_wake to subscribe to another agent's run.
- Call exp_guide(topic="metrics"|"tree"|"compute") on demand when you need live metric reporting (::orx:: / orx_run.py), multi-round experiment tree conventions, or Slurm/SSH compute guidance.`;

export const EXPERIMENT_GUIDES: Record<"metrics" | "tree" | "compute", string> = {
  metrics: `# Live Progress & Metric Reporting (::orx:: protocol)

Print single-line JSON markers prefixed with \`::orx:: \` to stdout so OpenResearch and Paseo timeline cards / comparison tables automatically display live stages, progress bars, and scalar metrics:

\`\`\`text
::orx:: {"phase":"download","step":3,"of":9,"unit":"shards"}
::orx:: {"phase":"train","step":120,"of":500,"t":42.5,"m":{"loss":2.31,"val_loss":2.48}}
::orx:: {"row":"tasks","m":{"task":"arc_easy","accuracy":0.62}}
\`\`\`

Rules:
- Keys inside \`"m"\` must be finite numbers (skip NaN/Inf or flush immediately on divergence; avoid booleans/lists/slashes in metric names).
- In distributed / multi-GPU jobs, emit \`::orx::\` lines only on rank 0 (\`SLURM_PROCID == "0"\` or \`RANK == "0"\`).
- Alternatively, vendor OpenResearch's stdlib-only helper via \`orx skill compute/assets/orx_run.py > orx_run.py\` and call \`run = orx_run.progress(total=500, unit="steps", phase="train"); run.step(step, loss=loss, val_loss=val_loss)\`.`,

  tree: `# Experiment Tree Conventions

1. **Freeze answered nodes**: Once a run answers a baseline or hypothesis (even with a disappointing result), treat that experiment node as frozen. To test a new idea, create a child experiment with \`exp_create(..., parentExperimentId="<parentId>")\`.
2. **Repair provisional nodes in place**: If a run failed due to a typo, missing import, or infra error without answering the hypothesis, fix the code, commit, and re-run on the same experiment node.
3. **Vary committed code/config, not ad-hoc shell commands**: Keep the run command stable across sibling/child experiments and encode hyperparameter changes in committed code/config files so every run is cleanly reproducible from its git commit + immutable tar snapshot.
4. **Grow downward onto winners**: Fan out a small round of variants under a parent, evaluate results via \`exp_logs\`, then branch the next round beneath the best child rather than piling dozens of flat children on the root.`,

  compute: `# Compute & Slurm / SSH Guidance

- Omit \`backend\` in \`exp_run\` so OpenResearch resolves the project/machine default compute target. Use another backend (\`"local" | "slurm" | "ssh" | "ray" | "k8s" | "hf" | "modal" | "tinker"\`) only when the user explicitly names one.
- Never silently fall back to \`backend: "local"\` or local shell when a remote backend (Slurm/SSH/Cloud) fails, is unreachable, or needs auth; surface the error and let the user decide.
- For Slurm runs, you can pass \`host\`, \`partition\`, \`flavor\` (e.g. \`"gpu"\`), \`cpus\`, \`mem\` (e.g. \`"16G"\`), \`qos\`, and \`timeout\` (duration format like \`"20m"\`, \`"4h"\`, \`"1d"\` — NOT \`HH:MM:SS\`).
- Commit all code changes before \`exp_run\`: the plugin snapshots your current worktree \`HEAD\` and automatically aligns the experiment's \`orx/*\` branch ref before submitting to remote compute.
- If a host enters \`needs_auth\` or \`backoff\`, direct the user to Paseo's **Compute** screen to test/retry the host or add SSH/Slurm configuration.
- Never sleep or poll in a loop after \`exp_run\`; stop your turn and let Paseo's Outbox wake you automatically on completion or anomaly flags.`,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatRunLine(run: RunRecord): string {
  const host = run.host ? ` on ${run.host}` : "";
  const exitCode = run.exitCode == null ? "" : ` exit=${run.exitCode}`;
  return `${run.id} · ${run.phase} · ${run.backendLabel} (${run.backendKind})${host}${exitCode} · ${run.command}`;
}

function formatRunReport(run: RunRecord, title?: string | null): string {
  const lines = [
    title ? `Experiment: ${title}` : `Experiment: ${run.experimentId}`,
    `Run: ${run.id}`,
    `Phase: ${run.phase}`,
    `Backend: ${run.backendLabel} (${run.backendKind})${run.host ? ` on ${run.host}` : ""}`,
    `Command: ${run.command}`,
  ];
  if (run.snapshotSha256) lines.push(`Snapshot: ${run.snapshotSha256}`);
  if (run.snapshotPath) lines.push(`Snapshot path: ${run.snapshotPath}`);
  if (run.commitSha) lines.push(`Commit: ${run.commitSha}`);
  if (run.exitCode != null) lines.push(`Exit code: ${run.exitCode}`);
  if (run.metrics.length > 0) {
    lines.push(
      `Metrics: ${run.metrics
        .slice(0, 6)
        .map((metric) => `${metric.key}=${metric.value}${metric.unit ? ` ${metric.unit}` : ""}`)
        .join(", ")}`,
    );
  }
  const openFlags = run.flags.filter((flag) => !flag.settled);
  if (openFlags.length > 0) {
    lines.push(
      `Open flags: ${openFlags.map((flag) => `[${flag.severity}] ${flag.title} (${flag.id})`).join("; ")}`,
    );
  }
  return lines.join("\n");
}

async function guarded(
  fn: () => Promise<AgentToolResult>,
): Promise<AgentToolResult> {
  try {
    return await fn();
  } catch (error) {
    return { isError: true, text: errorText(error) };
  }
}

export function createExperimentTools(service: ExperimentsService): AgentToolDefinition[] {
  const runGuarded = (
    context: AgentToolContext | undefined,
    fn: () => Promise<AgentToolResult>,
  ): Promise<AgentToolResult> => {
    if (context?.paseo) service.attachPaseo(context.paseo);
    return guarded(fn);
  };

  const expCreate = defineAgentTool({
    name: "exp_create",
    title: "Create experiment",
    description:
      "Create an experiment node in OpenResearch (orx) for the current project/workspace, automatically registering the Git repository if needed. Always use this instead of running `orx create-experiment` or `orx up` in shell.",
    input: z.object({
      title: z.string().min(1),
      runCommand: z.string().min(1),
      description: z.string().optional(),
      parentExperimentId: z.string().optional(),
      baseline: z.boolean().optional(),
      projectRoot: z.string().optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const projectRoot = await resolveGitProjectRoot(
          input.projectRoot ?? context.agent.cwd,
        );
        const experiment = await service.createExperiment({
          projectRoot,
          workspaceId: context.agent.workspaceId ?? undefined,
          agentId: context.agent.id,
          title: input.title,
          description: input.description,
          runCommand: input.runCommand,
          parentExperimentId: input.parentExperimentId,
          baseline: input.baseline,
        });
        return {
          text: [
            `Created experiment ${experiment.id} ("${experiment.title}").`,
            `Project: ${experiment.projectRoot}`,
            experiment.orxExperimentId ? `orx experiment: ${experiment.orxExperimentId}` : null,
            experiment.gitRef ? `Snapshot ref: ${experiment.gitRef}` : null,
            `Run command: ${experiment.runCommand}`,
            `Next: call exp_run with experimentId="${experiment.id}".`,
          ]
            .filter(Boolean)
            .join("\n"),
          structuredContent: { experiment },
        };
      }),
  });

  const expRun = defineAgentTool({
    name: "exp_run",
    title: "Launch experiment run",
    description:
      "Submit an asynchronous experiment run through OpenResearch (orx) on the configured default compute target (or an explicitly named backend). Always use this instead of running `orx exp run` in shell; renders a live Paseo card and wakes you automatically on completion.",
    input: z.object({
      experimentId: z.string().min(1),
      backend: z
        .enum([
          "local",
          "slurm",
          "ssh",
          "ray",
          "k8s",
          "hf",
          "modal",
          "tinker",
          "vercel",
          "openresearch",
        ])
        .optional(),
      host: z.string().optional(),
      flavor: z.string().optional(),
      command: z.string().optional(),
      partition: z.string().optional(),
      qos: z.string().optional(),
      cpus: z.number().int().positive().optional(),
      mem: z.string().optional(),
      timeout: z.string().optional(),
      force: z.boolean().optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const run = await service.launchRun({
          ...input,
          workspaceId: context.agent.workspaceId ?? undefined,
          agentId: context.agent.id,
          cwd: context.agent.cwd,
        });
        const experiment = await service.getRun(run.id);
        return {
          text: [
            `Launched run ${run.id}.`,
            formatRunReport(run, experiment.experiment?.title),
            "The run is asynchronous. You will be woken automatically when it finishes or raises a flag; no polling is needed.",
          ].join("\n"),
          structuredContent: { run, experiment: experiment.experiment },
        };
      }),
  });

  const expStatus = defineAgentTool({
    name: "exp_status",
    title: "Experiment status",
    description:
      "Show the status of a run, an experiment, or all experiments and runs in the current project (synced with OpenResearch / orx). Use this instead of running `orx exp status` in shell.",
    input: z.object({
      runId: z.string().optional(),
      experimentId: z.string().optional(),
      scope: z.enum(["agent", "workspace", "project"]).optional(),
      includeArchived: z.boolean().optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        if (input.runId) {
          const result = await service.getRun(input.runId, context.agent.id);
          return {
            text: formatRunReport(result.run, result.experiment?.title),
            structuredContent: result,
          };
        }

        const projectRoot = await resolveGitProjectRoot(context.agent.cwd);
        const scope = input.scope ?? "project";
        const listed = await service.listExperiments({
          scope,
          agentId: context.agent.id,
          workspaceId: context.agent.workspaceId ?? undefined,
          projectRoot,
          includeArchived: input.includeArchived ?? false,
        });
        const experiments = input.experimentId
          ? listed.experiments.filter((experiment) => experiment.id === input.experimentId)
          : listed.experiments;
        const experimentIds = new Set(experiments.map((experiment) => experiment.id));
        const runs = listed.runs.filter((run) => experimentIds.has(run.experimentId));

        // Reading a terminal run through the tool marks it as read and suppresses
        // a duplicate terminal wakeup for this agent.
        const refreshed: RunRecord[] = [];
        for (const run of runs) {
          if (isTerminalPhase(run.phase)) {
            refreshed.push((await service.getRun(run.id, context.agent.id)).run);
          } else {
            refreshed.push(run);
          }
        }

        if (experiments.length === 0) {
          return {
            text: "No experiments found for this agent.",
            structuredContent: { experiments: [], runs: [], activeCounts: listed.activeCounts },
          };
        }

        const lines = [
          `${experiments.length} experiment(s), ${refreshed.length} run(s).`,
          `Active: ${listed.activeCounts.running} running, ${listed.activeCounts.flagged} flagged.`,
        ];
        for (const experiment of experiments) {
          lines.push("", `${experiment.id} · ${experiment.title} (${experiment.runCommand})`);
          const experimentRuns = refreshed.filter((run) => run.experimentId === experiment.id);
          if (experimentRuns.length === 0) {
            lines.push("  (no runs yet)");
          } else {
            for (const run of experimentRuns) lines.push(`  - ${formatRunLine(run)}`);
          }
        }

        return {
          text: lines.join("\n"),
          structuredContent: {
            experiments,
            runs: refreshed,
            activeCounts: listed.activeCounts,
          },
        };
      }),
  });

  const expLogs = defineAgentTool({
    name: "exp_logs",
    title: "Read run logs",
    description:
      "Read logs for an experiment run (use this instead of `orx logs` in shell). Supports tailBytes or a byte range. Reading a finished run marks it as read.",
    input: z.object({
      runId: z.string().min(1),
      start: z.number().int().nonnegative().optional(),
      end: z.number().int().nonnegative().optional(),
      tailBytes: z.number().int().positive().max(1024 * 1024).optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const result = await service.readLogs(input, context.agent.id);
        const header = `Logs for ${input.runId} (bytes ${result.start}-${result.end}${
          result.totalBytes == null ? "" : ` of ${result.totalBytes}`
        }${result.truncated ? ", truncated" : ""}).`;
        return {
          text: result.text.length > 0 ? `${header}\n\n${result.text}` : `${header}\n\n(no log output yet)`,
          structuredContent: result,
        };
      }),
  });

  const expCancel = defineAgentTool({
    name: "exp_cancel",
    title: "Cancel experiment run",
    description: "Cancel a running experiment run (use this instead of `orx exp cancel` in shell).",
    input: z.object({
      runId: z.string().min(1),
      reason: z.string().optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const run = await service.cancelRun({
          runId: input.runId,
          reason: input.reason,
          agentId: context.agent.id,
        });
        return {
          text: `Cancellation requested for ${run.id}. Current phase: ${run.phase}.`,
          structuredContent: { run },
        };
      }),
  });

  const expFlag = defineAgentTool({
    name: "exp_flag",
    title: "Resolve run flag",
    description:
      "Decide what to do with an anomalous run flag: keep it, stop the run, or ask the user. Omit flagId to resolve every open flag on the run.",
    input: z.object({
      runId: z.string().min(1),
      flagId: z.string().optional(),
      choice: z.enum(["keep", "stop", "ask"]),
      reason: z.string().optional(),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const current = await service.getRun(input.runId, context.agent.id);
        const targets = input.flagId
          ? current.run.flags.filter((flag) => flag.id === input.flagId)
          : current.run.flags.filter((flag) => !flag.settled);
        if (targets.length === 0) {
          return {
            isError: true,
            text: input.flagId
              ? `Flag ${input.flagId} was not found on run ${input.runId}.`
              : `Run ${input.runId} has no open flags to resolve.`,
          };
        }

        let latest = current.run;
        for (const flag of targets) {
          latest = await service.chooseFlag({
            runId: input.runId,
            flagId: flag.id,
            choice: input.choice,
            reason: input.reason,
            agentId: context.agent.id,
          });
        }
        return {
          text: `Recorded "${input.choice}" for ${targets.length} flag(s) on run ${latest.id}. Current phase: ${latest.phase}.`,
          structuredContent: { run: latest },
        };
      }),
  });

  const expWake = defineAgentTool({
    name: "exp_wake",
    title: "Subscribe to a run",
    description:
      "Subscribe this agent to a run launched by another agent so it is also projected and woken when the run finishes.",
    input: z.object({
      runId: z.string().min(1),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const run = await service.subscribeRunToAgent(input.runId, context.agent.id);
        return {
          text: `This agent is now subscribed to run ${run.id}. It will receive the timeline card now and a wakeup when the run reaches a terminal phase.`,
          structuredContent: { run },
        };
      }),
  });

  const expGuide = defineAgentTool({
    name: "exp_guide",
    title: "Read experiment workflow guide",
    description:
      "Load concise on-demand guidance for experiment metrics reporting (::orx:: / orx_run.py), multi-round experiment tree conventions, or Slurm/SSH compute tips.",
    input: z.object({
      topic: z.enum(["metrics", "tree", "compute", "all"]),
    }),
    execute: (input, context) =>
      runGuarded(context, async () => {
        const text =
          input.topic === "all"
            ? [
                EXPERIMENT_GUIDES.metrics,
                EXPERIMENT_GUIDES.tree,
                EXPERIMENT_GUIDES.compute,
              ].join("\n\n---\n\n")
            : EXPERIMENT_GUIDES[input.topic];
        return {
          text,
          structuredContent: { topic: input.topic },
        };
      }),
  });

  // The six core tools plus exp_wake and on-demand exp_guide.
  return [expCreate, expRun, expStatus, expLogs, expCancel, expFlag, expWake, expGuide];
}

/** Convenience for tests: index tools by their public name. */
export function indexExperimentTools(
  tools: AgentToolDefinition[],
): Map<string, AgentToolDefinition> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

export type { AgentToolContext };
