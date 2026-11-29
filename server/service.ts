import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import type { PaseoApi } from "@getpaseo/client";
import type { PluginAttachmentSearchPayload } from "@getpaseo/plugin";

import type { ExperimentsSettings } from "../shared/settings";
import type {
  ActiveCounts,
  ComputeHost,
  ComputeOverview,
  ComputeTargetId,
  ComputeTestResult,
  ExperimentRecord,
  ExperimentScope,
  FlagChoice,
  ProjectExperimentMode,
  ProjectModeInfo,
  RunRecord,
} from "../shared/types";
import { RUN_TIMELINE_KIND, isTerminalPhase } from "../shared/types.ts";
import { EXPERIMENT_SYSTEM_PROMPT } from "./tools.ts";
import type {
  BackendEvent,
  BackendHealth,
  BackendRunSnapshot,
  LogReadResult,
  RunBackend,
} from "./backend";
import type { ExperimentStore, ListByScopeInput } from "./store";
import type { OutboxDispatcher } from "./outbox";
import {
  captureImmutableSnapshot,
  resolveGitProjectRoot,
  syncOrxExperimentBranch,
} from "./snapshot.ts";

export interface ExperimentsServiceLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface ExperimentsServiceOptions {
  store: ExperimentStore;
  backend: RunBackend;
  outbox: OutboxDispatcher;
  getSettings: () => ExperimentsSettings;
  logger?: ExperimentsServiceLogger;
  /** Override the snapshot directory (tests use a temporary directory). */
  snapshotDir?: string;
  /** Base delay before retrying a failed background event subscription. */
  eventRetryMs?: number;
}

export interface RunsEventsFilter {
  workspaceId?: string;
  projectRoot?: string;
  agentId?: string;
}

export interface RunsEvent {
  kind: "snapshot" | "run_updated" | "experiment_updated";
  run?: RunRecord;
  experiment?: ExperimentRecord;
  activeCounts?: ActiveCounts;
}

export type RunsEventListener = (event: RunsEvent) => void;

export interface ListExperimentsInput {
  scope?: ExperimentScope;
  agentId?: string;
  workspaceId?: string;
  projectRoot?: string;
  includeArchived?: boolean;
}

export interface CreateExperimentServiceInput {
  projectRoot: string;
  workspaceId?: string;
  agentId?: string;
  title: string;
  description?: string;
  runCommand: string;
  parentExperimentId?: string;
  baseline?: boolean;
}

export interface LaunchRunServiceInput {
  experimentId: string;
  workspaceId?: string;
  agentId?: string;
  backend?: string;
  host?: string;
  flavor?: string;
  command?: string;
  partition?: string;
  qos?: string;
  cpus?: number;
  mem?: string;
  timeout?: string;
  force?: boolean;
  /** Directory whose commit is snapshotted. Defaults to the experiment project root. */
  cwd?: string;
}

export interface CancelRunServiceInput {
  runId: string;
  reason?: string;
  agentId?: string;
}

export interface ReadLogsServiceInput {
  runId: string;
  start?: number;
  end?: number;
  tailBytes?: number;
}

export interface ChooseFlagServiceInput {
  runId: string;
  flagId: string;
  choice: FlagChoice;
  reason?: string;
  agentId?: string;
}

export interface GetRunResult {
  run: RunRecord;
  experiment: ExperimentRecord | null;
  subscriberAgentIds: string[];
}

export interface BootstrapResult extends BackendHealth {
  ok: boolean;
  dbPath: string;
}

export interface ComputeStatusResult extends BackendHealth {
  hosts: ComputeHost[];
  activeRuns: RunRecord[];
}

export type LogStreamEvent = {
  kind: "chunk" | "status" | "reset" | "eof" | "error";
  text?: string;
  offset?: number;
  phase?: RunRecord["phase"];
  contact?: RunRecord["contact"];
  message?: string;
};

interface ListenerEntry {
  filter: RunsEventsFilter;
  listener: RunsEventListener;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function emptyHealth(): BackendHealth {
  return {
    orxAvailable: false,
    orxVersion: null,
    orxBinaryPath: null,
    serverRunning: false,
    serverPort: null,
  };
}

function firstParagraph(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const [paragraph] = trimmed.split(/\r?\n\s*\r?\n/);
  const first = paragraph?.trim() ?? "";
  return first.length > 0 ? first : null;
}

function formatMetrics(run: RunRecord): string {
  return run.metrics
    .slice(0, 6)
    .map((metric) => {
      const unit = metric.unit ? ` ${metric.unit}` : "";
      const step = metric.step == null ? "" : ` @${metric.step}`;
      return `${metric.key}=${metric.value}${unit}${step}`;
    })
    .join(", ");
}

function preserveLocalCommitSha(
  snapshot: BackendRunSnapshot,
  previous: RunRecord | null,
): BackendRunSnapshot {
  if (previous?.commitSha && !snapshot.commitSha) {
    return { ...snapshot, commitSha: previous.commitSha };
  }
  return snapshot;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Server-side orchestrator shared by the RPC surface and the injected agent tools.
 *
 * The service owns the background OpenResearch event subscription, keeps the plugin
 * SQLite store as the single source of truth and fans state changes out to both the
 * outbox (timeline cards + agent wakeups) and any live `experiments.events` subscriber.
 */
export class ExperimentsService {
  private readonly store: ExperimentStore;
  private readonly backend: RunBackend;
  private readonly outbox: OutboxDispatcher;
  private readonly getSettings: () => ExperimentsSettings;
  private readonly logger?: ExperimentsServiceLogger;
  private readonly snapshotDir?: string;
  private readonly eventRetryMs: number;

  private readonly listeners = new Set<ListenerEntry>();
  private disposed = false;
  private eventLoopStarted = false;
  private eventAbort: AbortController | null = null;
  private eventQueue: Promise<void> = Promise.resolve();

  constructor(options: ExperimentsServiceOptions) {
    this.store = options.store;
    this.backend = options.backend;
    this.outbox = options.outbox;
    this.getSettings = options.getSettings;
    this.logger = options.logger;
    this.snapshotDir = options.snapshotDir;
    this.eventRetryMs = options.eventRetryMs ?? 1_000;
  }

  // -------------------------------------------------------------------------
  // Lifecycle & event fan-out
  // -------------------------------------------------------------------------

  bootstrap(paseo?: PaseoApi): Promise<BootstrapResult> {
    if (paseo) this.outbox.attachPaseo(paseo);
    return (async () => {
      let health: BackendHealth;
      try {
        health = await this.backend.ensureReady();
      } catch (error) {
        this.logger?.warn?.("paseo-experiments: engine bootstrap failed", error);
        health = await this.backend.getHealth().catch(() => emptyHealth());
      }
      const result: BootstrapResult = {
        ...health,
        ok: health.orxAvailable && health.serverRunning,
        dbPath: this.store.dbPath,
      };
      return result;
    })();
  }

  addRunsListener(filter: RunsEventsFilter, listener: RunsEventListener): () => void {
    const entry: ListenerEntry = { filter, listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * Lazy-start the background SSE loop. A missing `orx` binary or a down engine
   * must never crash plugin startup, so failures are logged and retried with
   * exponential backoff.
   */
  startEventLoop(): void {
    if (this.disposed || this.eventLoopStarted) return;
    this.eventLoopStarted = true;
    void this.runEventLoop();
  }

  private async runEventLoop(): Promise<void> {
    let backoff = this.eventRetryMs;
    while (!this.disposed) {
      const controller = new AbortController();
      this.eventAbort = controller;
      try {
        await this.backend.subscribeEvents(
          (event) => {
            void this.handleBackendEvent(event);
          },
          controller.signal,
        );
      } catch (error) {
        if (!this.disposed && !controller.signal.aborted) {
          this.logger?.warn?.(
            "paseo-experiments: backend event subscription failed; will retry",
            error,
          );
        }
      }
      if (this.disposed || controller.signal.aborted) break;
      await delay(Math.max(1, backoff), controller.signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
    this.eventAbort = null;
    this.eventLoopStarted = false;
    // If a request restarted us while this loop was winding down, restart explicitly.
    if (!this.disposed && this.listeners.size > 0) this.startEventLoop();
  }

  /**
   * Apply one backend event. Exposed (rather than private) so tests and other
   * in-process callers can drive the exact same pipeline without a live `orx`.
   */
  async handleBackendEvent(event: BackendEvent): Promise<void> {
    if (
      event.type !== "run_changed" &&
      event.type !== "flag_changed" &&
      event.type !== "log_grew"
    ) {
      if (event.type === "disconnected") {
        this.logger?.warn?.("paseo-experiments: backend disconnected", event.error);
      } else if (event.type === "reconnected") {
        this.logger?.info?.("paseo-experiments: backend reconnected");
      }
      return;
    }

    if (!event.snapshot) return;
    const task = this.eventQueue.then(() => this.processRunSnapshot(event.snapshot!));
    this.eventQueue = task.catch(() => undefined);
    await task;
  }

  private async processRunSnapshot(snapshot: BackendRunSnapshot): Promise<void> {
    if (this.disposed) return;
    const previous = this.store.getRunByOrxId(snapshot.orxRunId) ?? null;
    let next: RunRecord;
    try {
      next = this.store.upsertRunFromBackend(
        preserveLocalCommitSha(snapshot, previous),
      );
    } catch (error) {
      this.logger?.warn?.(
        "paseo-experiments: ignoring run update for an unknown experiment",
        { orxRunId: snapshot.orxRunId },
        error,
      );
      return;
    }
    const experiment = this.store.getExperiment(next.experimentId);
    await this.outbox.handleRunUpdate(previous, next, experiment);
    this.broadcast({ kind: "run_updated", run: next });
  }

  private broadcast(event: RunsEvent): void {
    if (this.listeners.size === 0) return;
    for (const entry of [...this.listeners]) {
      try {
        if (this.matches(entry.filter, event)) entry.listener(event);
      } catch (error) {
        this.logger?.warn?.("paseo-experiments: runs-event listener failed", error);
      }
    }
  }

  private matches(filter: RunsEventsFilter, event: RunsEvent): boolean {
    const run = event.run;
    const experiment =
      event.experiment ??
      (run ? this.store.getExperiment(run.experimentId) : null);

    if (filter.projectRoot) {
      const root = experiment?.projectRoot ?? run?.projectRoot;
      if (root !== filter.projectRoot) return false;
    }
    if (filter.workspaceId) {
      const workspaceId = experiment?.workspaceId ?? run?.workspaceId;
      if (workspaceId !== filter.workspaceId) return false;
    }
    if (filter.agentId) {
      const agentId = filter.agentId;
      let matched =
        experiment?.createdByAgentId === agentId ||
        run?.launchedByAgentId === agentId;
      if (!matched && run) {
        matched = this.store.getRunSubscribers(run.id).includes(agentId);
      }
      if (!matched) return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Experiments
  // -------------------------------------------------------------------------

  async listExperiments(input: ListExperimentsInput = {}): Promise<{
    experiments: ExperimentRecord[];
    runs: RunRecord[];
    activeCounts: ActiveCounts;
  }> {
    this.startEventLoop();
    let projectRoot = input.projectRoot;
    if (projectRoot) {
      projectRoot = await resolveGitProjectRoot(projectRoot);
    }
    const scope = input.scope ?? "workspace";
    const query: ListByScopeInput = {
      scope,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      projectRoot,
      includeArchived: input.includeArchived ?? false,
    };
    return this.store.listByScope(query);
  }

  async createExperiment(input: CreateExperimentServiceInput): Promise<ExperimentRecord> {
    const originalRoot = input.projectRoot;
    const projectRoot = await resolveGitProjectRoot(originalRoot);

    const health = await this.backend.ensureReady();
    if (!health.orxAvailable || !health.serverRunning) {
      throw new Error(
        "OpenResearch is not available. Install `orx` or set its binary path in the Experiments settings before creating an experiment.",
      );
    }

    let parent = null as ExperimentRecord | null;
    if (input.parentExperimentId) {
      parent = this.store.getExperiment(input.parentExperimentId);
      if (!parent) {
        throw new Error(`Parent experiment ${input.parentExperimentId} was not found.`);
      }
    }

    const created = await this.backend.createExperiment({
      projectRoot,
      title: input.title,
      description: input.description,
      runCommand: input.runCommand,
      parentOrxExperimentId: parent?.orxExperimentId ?? undefined,
      baseline: input.baseline,
    });

    let snapshot = {
      projectRoot,
      commitSha: null as string | null,
      branchName: null as string | null,
      gitRef: null as string | null,
      snapshotPath: null as string | null,
      snapshotSha256: null as string | null,
    };
    try {
      snapshot = await captureImmutableSnapshot(
        originalRoot,
        created.slug || `exp-${randomUUID().slice(0, 8)}`,
        this.snapshotDir,
      );
    } catch (error) {
      this.logger?.warn?.(
        "paseo-experiments: could not capture experiment snapshot; continuing with metadata only",
        error,
      );
    }

    const experiment = this.store.createExperiment({
      orxExperimentId: created.orxExperimentId,
      orxProjectId: created.orxProjectId,
      projectRoot,
      workspaceId: input.workspaceId ?? null,
      parentExperimentId: input.parentExperimentId ?? null,
      slug: created.slug || undefined,
      title: input.title,
      description: input.description ?? null,
      runCommand: input.runCommand,
      branchName: created.branchName ?? snapshot.branchName,
      gitRef: snapshot.gitRef,
      createdByAgentId: input.agentId ?? null,
    });

    if (created.branchName && snapshot.commitSha) {
      await syncOrxExperimentBranch(originalRoot, created.branchName, snapshot.commitSha);
    }

    this.store.upsertProject(projectRoot, created.orxProjectId);
    this.broadcast({ kind: "experiment_updated", experiment });
    return experiment;
  }

  async launchRun(input: LaunchRunServiceInput): Promise<RunRecord> {
    let experiment = this.store.getExperiment(input.experimentId);
    if (!experiment) {
      throw new Error(`Experiment ${input.experimentId} was not found.`);
    }

    const cwd = input.cwd ?? experiment.projectRoot;
    const snapshot = await captureImmutableSnapshot(cwd, experiment.slug, this.snapshotDir);

    if (!experiment.orxProjectId || !experiment.orxExperimentId) {
      const health = await this.backend.ensureReady();
      if (!health.orxAvailable || !health.serverRunning) {
        throw new Error(
          "OpenResearch is not available, so this experiment cannot be registered before launching a run.",
        );
      }
      const created = await this.backend.createExperiment({
        projectRoot: experiment.projectRoot,
        title: experiment.title,
        description: experiment.description ?? undefined,
        runCommand: experiment.runCommand,
      });
      experiment =
        this.store.updateExperiment(experiment.id, {
          orxProjectId: created.orxProjectId,
          orxExperimentId: created.orxExperimentId,
          branchName: created.branchName ?? experiment.branchName,
        }) ?? experiment;
      this.broadcast({ kind: "experiment_updated", experiment });
    }

    const settings = this.getSettings();
    const backendKind = input.backend ?? settings.defaultBackend;
    const host =
      input.host ??
      (backendKind === "slurm" && settings.defaultSlurmHost.trim()
        ? settings.defaultSlurmHost.trim()
        : undefined);
    const command = input.command ?? experiment.runCommand;

    if (experiment.branchName && snapshot.commitSha) {
      await syncOrxExperimentBranch(cwd, experiment.branchName, snapshot.commitSha);
    }

    const submitted = await this.backend.submitRun({
      orxProjectId: experiment.orxProjectId!,
      orxExperimentId: experiment.orxExperimentId!,
      projectRoot: experiment.projectRoot,
      backend: backendKind,
      host,
      flavor: input.flavor,
      command,
      partition: input.partition,
      qos: input.qos,
      cpus: input.cpus,
      mem: input.mem,
      timeout: input.timeout,
      force: input.force,
    });

    const run = this.store.createRun({
      orxRunId: submitted.orxRunId || null,
      experimentId: experiment.id,
      projectRoot: experiment.projectRoot,
      workspaceId: input.workspaceId ?? experiment.workspaceId ?? null,
      launchedByAgentId: input.agentId ?? null,
      phase: submitted.phase,
      contact: submitted.contact,
      backendKind: submitted.backendKind || backendKind,
      backendLabel: submitted.backendLabel || backendKind,
      host: submitted.host ?? host ?? null,
      command: submitted.command || command,
      commitSha: snapshot.commitSha ?? submitted.commitSha,
      snapshotPath: snapshot.snapshotPath,
      snapshotSha256: snapshot.snapshotSha256,
      exitCode: submitted.exitCode,
      cancelling: submitted.cancelling,
      cancelReason: submitted.cancelReason,
      waitingReason: submitted.waitingReason,
      cancelError: submitted.cancelError,
      lostReason: submitted.lostReason,
      resultMarkdown: submitted.resultMarkdown,
      metrics: submitted.metrics,
      flags: submitted.flags,
      createdAt: submitted.createdAt,
      startedAt: submitted.startedAt,
      updatedAt: submitted.updatedAt,
      endedAt: submitted.endedAt,
    });

    await this.outbox.projectRunToTimelines(run, experiment);
    if (
      isTerminalPhase(run.phase) ||
      run.flags.some((flag) => !flag.settled)
    ) {
      await this.outbox.handleRunUpdate(null, run, experiment);
    }
    this.startEventLoop();
    this.broadcast({ kind: "run_updated", run });
    return run;
  }

  async cancelRun(input: CancelRunServiceInput): Promise<RunRecord> {
    const current = this.store.getRun(input.runId);
    if (!current) throw new Error(`Run ${input.runId} was not found.`);
    if (!current.orxRunId) throw new Error(`Run ${input.runId} has no OpenResearch run ID.`);

    const submitted = await this.backend.cancelRun(current.orxRunId, input.reason);
    const next = this.store.upsertRunFromBackend(
      preserveLocalCommitSha(submitted, current),
    );
    const experiment = this.store.getExperiment(next.experimentId);
    await this.outbox.handleRunUpdate(current, next, experiment);
    this.broadcast({ kind: "run_updated", run: next });
    return next;
  }

  async getRun(runId: string, readerAgentId?: string): Promise<GetRunResult> {
    let run = this.store.getRun(runId);
    if (!run) throw new Error(`Run ${runId} was not found.`);

    if (!isTerminalPhase(run.phase) && run.orxRunId) {
      try {
        const snapshot = await this.backend.getRun(run.orxRunId);
        if (snapshot) {
          const previous = run;
          run = this.store.upsertRunFromBackend(
            preserveLocalCommitSha(snapshot, previous),
          );
          const experiment = this.store.getExperiment(run.experimentId);
          await this.outbox.handleRunUpdate(previous, run, experiment);
          this.broadcast({ kind: "run_updated", run });
        }
      } catch (error) {
        this.logger?.warn?.(
          "paseo-experiments: live run refresh failed; using local state",
          { runId },
          error,
        );
      }
    }

    if (readerAgentId && isTerminalPhase(run.phase)) {
      this.store.markRunReadByAgent(run.id, readerAgentId);
    }

    return {
      run,
      experiment: this.store.getExperiment(run.experimentId),
      subscriberAgentIds: this.store.getRunSubscribers(run.id),
    };
  }

  async readLogs(
    input: ReadLogsServiceInput,
    readerAgentId?: string,
  ): Promise<LogReadResult> {
    const run = this.store.getRun(input.runId);
    if (!run) throw new Error(`Run ${input.runId} was not found.`);
    if (!run.orxRunId) throw new Error(`Run ${input.runId} has no OpenResearch run ID.`);

    const result = await this.backend.readLogs(run.orxRunId, {
      start: input.start,
      end: input.end,
      tailBytes: input.tailBytes,
    });

    if (readerAgentId && isTerminalPhase(run.phase)) {
      this.store.markRunReadByAgent(run.id, readerAgentId);
    }
    return result;
  }

  async chooseFlag(input: ChooseFlagServiceInput): Promise<RunRecord> {
    const current = this.store.getRun(input.runId);
    if (!current) throw new Error(`Run ${input.runId} was not found.`);
    if (!current.orxRunId) throw new Error(`Run ${input.runId} has no OpenResearch run ID.`);

    const submitted = await this.backend.chooseFlag(
      current.orxRunId,
      input.flagId,
      input.choice,
      input.reason,
    );
    const next = this.store.upsertRunFromBackend(
      preserveLocalCommitSha(submitted, current),
    );
    const experiment = this.store.getExperiment(next.experimentId);
    await this.outbox.handleRunUpdate(current, next, experiment);
    this.broadcast({ kind: "run_updated", run: next });
    return next;
  }

  async subscribeRunToAgent(runId: string, agentId: string): Promise<RunRecord> {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Run ${runId} was not found.`);
    this.store.subscribeAgentToRun(runId, agentId);
    await this.outbox.projectRunToTimelines(run, this.store.getExperiment(run.experimentId));
    this.startEventLoop();
    return run;
  }

  // -------------------------------------------------------------------------
  // Attachments, compute & logs
  // -------------------------------------------------------------------------

  searchAttachments(query: string): PluginAttachmentSearchPayload {
    const runs = this.store.searchRuns(query, 20);
    return {
      items: runs.map((run) => {
        const experiment = this.store.getExperiment(run.experimentId);
        const summary =
          firstParagraph(run.resultMarkdown) ??
          firstParagraph(run.lostReason) ??
          firstParagraph(run.cancelReason);
        const metrics = formatMetrics(run);
        const exitCode = run.exitCode == null ? "n/a" : String(run.exitCode);
        const host = run.host ? ` on ${run.host}` : "";
        const lines = [
          `Experiment: ${experiment?.title ?? run.experimentId}`,
          `Run: ${run.id}`,
          `Phase: ${run.phase} (exitCode: ${exitCode})`,
          `Backend: ${run.backendLabel} (${run.backendKind})${host}`,
          `Command: ${run.command}`,
        ];
        if (metrics) lines.push(`Metrics: ${metrics}`);
        if (summary) lines.push(`Summary: ${summary}`);
        if (run.flags.length > 0) {
          lines.push(
            `Flags: ${run.flags
              .map((flag) => `${flag.settled ? "[settled]" : `[${flag.severity}]`} ${flag.title}`)
              .join("; ")}`,
          );
        }

        return {
          id: run.id,
          identifier: run.id,
          title: experiment?.title ?? run.id,
          subtitle: `${run.id} · ${run.phase}`,
          url: `orx://run/${run.id}`,
          text: lines.join("\n"),
          resourceType: RUN_TIMELINE_KIND,
        };
      }),
    };
  }

  async getComputeStatus(): Promise<ComputeStatusResult> {
    this.startEventLoop();
    const health = await this.backend.getHealth().catch(() => emptyHealth());
    let hosts: ComputeHost[] = [];
    try {
      hosts = await this.backend.listComputeHosts();
    } catch (error) {
      this.logger?.warn?.(
        "paseo-experiments: compute host listing unavailable; degrading",
        error,
      );
    }
    return {
      ...health,
      hosts,
      activeRuns: this.store.listActiveRuns(),
    };
  }

  async retryHost(alias: string): Promise<ComputeHost> {
    return this.backend.retryComputeHost(alias);
  }

  async resolveProjectExperimentActivation(cwd: string): Promise<ProjectModeInfo> {
    const projectRoot = await resolveGitProjectRoot(cwd);
    const project = this.store.getProjectByRoot(projectRoot);
    const mode: ProjectExperimentMode = project?.experimentMode ?? "auto";

    if (mode === "on") {
      return { projectRoot, mode, active: true, reason: "enabled_by_project" };
    }
    if (mode === "off") {
      return { projectRoot, mode, active: false, reason: "disabled_by_project" };
    }
    if (this.store.hasExperimentsForProject(projectRoot)) {
      return { projectRoot, mode, active: true, reason: "has_experiments" };
    }
    if (project?.orxProjectId) {
      return { projectRoot, mode, active: true, reason: "linked_orx_project" };
    }
    if (existsSync(path.join(projectRoot, ".orx"))) {
      return { projectRoot, mode, active: true, reason: "has_orx_marker" };
    }
    return { projectRoot, mode, active: false, reason: "no_experiment_signals" };
  }

  async setProjectMode(cwd: string, mode: ProjectExperimentMode): Promise<ProjectModeInfo> {
    const projectRoot = await resolveGitProjectRoot(cwd);
    this.store.setProjectMode(projectRoot, mode);
    return this.resolveProjectExperimentActivation(projectRoot);
  }

  async buildAgentSystemPrompt(): Promise<string> {
    const computeLine = await this.describeConfiguredComputeLine();
    if (!computeLine) return EXPERIMENT_SYSTEM_PROMPT;
    return `${EXPERIMENT_SYSTEM_PROMPT}\n\n${computeLine}`;
  }

  private async describeConfiguredComputeLine(): Promise<string | null> {
    const settings = this.getSettings();
    if (this.backend.getComputeOverview) {
      try {
        const overview = await Promise.race([
          this.backend.getComputeOverview(),
          new Promise<null>((resolve) => {
            const timer = setTimeout(() => resolve(null), 1_500);
            (timer as { unref?: () => void }).unref?.();
          }),
        ]);
        if (overview) {
          const defaultTarget = overview.targets.find((t) => t.id === overview.defaultBackend);
          const readyIds = overview.targets.filter((t) => t.configured).map((t) => t.id);
          const defaultSummary = defaultTarget?.summary ? ` (${defaultTarget.summary})` : "";
          const readyPart = readyIds.length > 0 ? `; ready backends: ${readyIds.join(", ")}` : "";
          return `Configured compute: default=${overview.defaultBackend}${defaultSummary}${readyPart}.`;
        }
      } catch {
        // Best-effort: never delay or fail interactive agent launch if orx is offline.
      }
    }
    const hostSuffix =
      settings.defaultBackend === "slurm" && settings.defaultSlurmHost.trim()
        ? ` (host=${settings.defaultSlurmHost.trim()})`
        : "";
    return `Configured compute: default=${settings.defaultBackend}${hostSuffix}.`;
  }

  async getComputeOverview(): Promise<ComputeOverview> {
    await this.backend.ensureReady();
    if (!this.backend.getComputeOverview) {
      return {
        defaultBackend: this.getSettings().defaultBackend,
        defaultFlavor: null,
        configuredDefaultBackend: this.getSettings().defaultBackend,
        configuredDefaultFlavor: null,
        targets: [],
        localHardware: null,
      };
    }
    return this.backend.getComputeOverview();
  }

  async setComputeDefault(
    backend: ComputeTargetId | null,
    flavor?: string | null,
  ): Promise<ComputeOverview> {
    await this.backend.ensureReady();
    if (!this.backend.setComputeDefault) {
      throw new Error("Current backend does not support setting compute defaults.");
    }
    return this.backend.setComputeDefault(backend, flavor);
  }

  async getComputeBackend(backend: ComputeTargetId): Promise<Record<string, unknown>> {
    await this.backend.ensureReady();
    if (!this.backend.getComputeBackend) {
      throw new Error("Current backend does not expose compute target settings.");
    }
    return this.backend.getComputeBackend(backend);
  }

  async configureComputeBackend(
    backend: ComputeTargetId,
    config: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.backend.ensureReady();
    if (!this.backend.configureComputeBackend) {
      throw new Error("Current backend does not support configuring compute targets.");
    }
    return this.backend.configureComputeBackend(backend, config);
  }

  async manageSshHost(
    input: { action: "add"; command: string } | { action: "remove"; host: string },
  ): Promise<{ host: string; detail: Record<string, unknown> }> {
    await this.backend.ensureReady();
    if (input.action === "add") {
      if (!this.backend.addSshHost) {
        throw new Error("Current backend does not support adding SSH hosts.");
      }
      return this.backend.addSshHost(input.command);
    }
    if (!this.backend.removeSshHost) {
      throw new Error("Current backend does not support removing SSH hosts.");
    }
    return this.backend.removeSshHost(input.host);
  }

  async testComputeBackend(
    backend: ComputeTargetId,
    options?: { host?: string; container?: string | null; address?: string | null },
  ): Promise<ComputeTestResult> {
    await this.backend.ensureReady();
    if (!this.backend.testComputeBackend) {
      throw new Error("Current backend does not support compute preflight tests.");
    }
    return this.backend.testComputeBackend(backend, options);
  }

  /**
   * Stream logs for one run: replay everything from `fromByte`, then follow backend
   * events and push only new bytes until the run reaches a terminal phase.
   */
  async streamLogs(
    runId: string,
    fromByte: number | undefined,
    push: (event: LogStreamEvent) => Promise<void> | void,
    signal: AbortSignal,
  ): Promise<void> {
    const run = this.store.getRun(runId);
    if (!run) {
      await push({ kind: "error", message: `Run ${runId} was not found.` });
      return;
    }
    if (!run.orxRunId) {
      await push({ kind: "error", message: `Run ${runId} has no OpenResearch run ID.` });
      return;
    }
    const orxRunId = run.orxRunId;
    let offset = Math.max(0, fromByte ?? 0);
    let phase = run.phase;
    let finished = false;
    let drainChain: Promise<void> = Promise.resolve();
    const controller = new AbortController();

    const drain = async (): Promise<void> => {
      if (finished || signal.aborted) return;
      try {
        const page = await this.backend.readLogs(orxRunId, { start: offset });
        if (page.start > offset) {
          offset = page.start;
          await push({ kind: "reset", offset });
        }
        if (page.text) {
          await push({ kind: "chunk", text: page.text, offset: page.end });
        }
        offset = Math.max(offset, page.end);
        const current = this.store.getRunByOrxId(orxRunId);
        if (current) phase = current.phase;
        await push({ kind: "status", phase, contact: current?.contact, offset });
        if (isTerminalPhase(phase)) {
          finished = true;
          await push({ kind: "eof", offset });
          // Wake the follow subscription immediately; otherwise it would wait
          // forever for a run that already reached a terminal phase.
          controller.abort();
        }
      } catch (error) {
        await push({ kind: "error", message: errorMessage(error) });
      }
    };

    try {
      await drain();
      if (finished || signal.aborted) return;

      const onAbort = () => controller.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await this.backend.subscribeEvents(
          (event) => {
            if (event.type === "run_changed" && event.snapshot) {
              if (event.snapshot.orxRunId === orxRunId) {
                phase = event.snapshot.phase;
              }
            }
            if (
              event.type === "log_grew" ||
              event.type === "run_changed" ||
              event.type === "reconnected"
            ) {
              drainChain = drainChain
                .then(() => drain())
                .catch(() => undefined);
            }
          },
          controller.signal,
          { orxRunId, follow: true },
        );
        await drainChain;
      } finally {
        controller.abort();
        signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      await push({ kind: "error", message: errorMessage(error) });
    }
  }

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.eventAbort?.abort();
    this.eventAbort = null;
    this.outbox.dispose();
    try {
      await this.backend.dispose();
    } catch (error) {
      this.logger?.warn?.("paseo-experiments: backend dispose failed", error);
    }
    try {
      this.store.close();
    } catch (error) {
      this.logger?.warn?.("paseo-experiments: store close failed", error);
    }
  }
}
