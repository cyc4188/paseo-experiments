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

export const EXPERIMENT_SYSTEM_PROMPT = `Experiments are available through the exp_* tools.

- Use exp_create to register an experiment node for the current project, then exp_run to launch it on local, Slurm, or SSH compute.
- exp_run is asynchronous: it returns immediately with a run ID and renders a live card in this conversation. Do NOT poll; continue other work. When the run finishes or raises a flag, you are woken automatically with a summary.
- Use exp_status to inspect the experiment tree and run states, exp_logs to read output, exp_flag to keep/stop/ask on an anomalous flag, and exp_cancel to stop a running job.
- Use exp_wake to subscribe this agent to a run launched by another agent so you are also woken when it finishes.`;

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
  const expCreate = defineAgentTool({
    name: "exp_create",
    title: "Create experiment",
    description:
      "Create an experiment node in the current project/workspace. The project root is resolved from the agent's working directory.",
    input: z.object({
      title: z.string().min(1),
      runCommand: z.string().min(1),
      description: z.string().optional(),
      parentExperimentId: z.string().optional(),
      baseline: z.boolean().optional(),
      projectRoot: z.string().optional(),
    }),
    execute: (input, context) =>
      guarded(async () => {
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
      "Submit an experiment run on local, Slurm, or SSH compute. Returns immediately with a run ID and renders a live card in this conversation.",
    input: z.object({
      experimentId: z.string().min(1),
      backend: z.enum(["local", "slurm", "ssh"]).optional(),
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
      guarded(async () => {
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
      "Show the status of a run, an experiment, or all experiments and runs for the current agent.",
    input: z.object({
      runId: z.string().optional(),
      experimentId: z.string().optional(),
      includeArchived: z.boolean().optional(),
    }),
    execute: (input, context) =>
      guarded(async () => {
        if (input.runId) {
          const result = await service.getRun(input.runId, context.agent.id);
          return {
            text: formatRunReport(result.run, result.experiment?.title),
            structuredContent: result,
          };
        }

        const listed = await service.listExperiments({
          scope: "agent",
          agentId: context.agent.id,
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
      "Read logs for an experiment run. Supports tailBytes or a byte range. Reading a finished run marks it as read.",
    input: z.object({
      runId: z.string().min(1),
      start: z.number().int().nonnegative().optional(),
      end: z.number().int().nonnegative().optional(),
      tailBytes: z.number().int().positive().max(1024 * 1024).optional(),
    }),
    execute: (input, context) =>
      guarded(async () => {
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
    description: "Cancel a running experiment run.",
    input: z.object({
      runId: z.string().min(1),
      reason: z.string().optional(),
    }),
    execute: (input, context) =>
      guarded(async () => {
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
      guarded(async () => {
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
      guarded(async () => {
        const run = await service.subscribeRunToAgent(input.runId, context.agent.id);
        return {
          text: `This agent is now subscribed to run ${run.id}. It will receive the timeline card now and a wakeup when the run reaches a terminal phase.`,
          structuredContent: { run },
        };
      }),
  });

  // The six required tools plus the explicit exp_wake subscription helper.
  return [expCreate, expRun, expStatus, expLogs, expCancel, expFlag, expWake];
}

/** Convenience for tests: index tools by their public name. */
export function indexExperimentTools(
  tools: AgentToolDefinition[],
): Map<string, AgentToolDefinition> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

export type { AgentToolContext };
