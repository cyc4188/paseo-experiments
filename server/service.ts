import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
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
  ExperimentsOverview,
  FlagChoice,
  ProjectExperimentMode,
  ProjectModeInfo,
  RunRecord,
} from "../shared/types";
import { RUN_TIMELINE_KIND, isTerminalPhase } from "../shared/types.ts";
import { EXPERIMENT_SYSTEM_PROMPT } from "./tools.ts";
import type {
  BackendEvent,
  BackendExperimentSummary,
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

function normalizeRootPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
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

function hasRunMaterialChange(previous: RunRecord, next: RunRecord): boolean {
  return (
    previous.phase !== next.phase ||
    previous.exitCode !== next.exitCode ||
    previous.cancelling !== next.cancelling ||
    previous.cancelReason !== next.cancelReason ||
    previous.waitingReason !== next.waitingReason ||
    previous.cancelError !== next.cancelError ||
    previous.lostReason !== next.lostReason ||
    previous.resultMarkdown !== next.resultMarkdown ||
    previous.startedAt !== next.startedAt ||
    previous.endedAt !== next.endedAt ||
    previous.updatedAt !== next.updatedAt ||
    previous.host !== next.host ||
    previous.command !== next.command ||
    previous.commitSha !== next.commitSha ||
    previous.backendKind !== next.backendKind ||
    previous.backendLabel !== next.backendLabel ||
    JSON.stringify(previous.contact) !== JSON.stringify(next.contact) ||
    JSON.stringify(previous.metrics) !== JSON.stringify(next.metrics) ||
    JSON.stringify(previous.flags) !== JSON.stringify(next.flags)
  );
}

/**
 * Order remote OpenResearch experiments so parents are upserted before children,
 * breaking cycles or missing parents deterministically by creation timestamp.
 */
function sortExperimentsParentsFirst(
  experiments: readonly BackendExperimentSummary[],
): BackendExperimentSummary[] {
  const byId = new Map(experiments.map((experiment) => [experiment.orxExperimentId, experiment]));
  const ordered: BackendExperimentSummary[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const sorted = [...experiments].sort((left, right) => left.createdAt - right.createdAt);
  const visit = (experiment: BackendExperimentSummary): void => {
    if (visited.has(experiment.orxExperimentId) || visiting.has(experiment.orxExperimentId)) return;
    visiting.add(experiment.orxExperimentId);
    if (experiment.parentOrxExperimentId) {
      const parent = byId.get(experiment.parentOrxExperimentId);
      if (parent) visit(parent);
    }
    visiting.delete(experiment.orxExperimentId);
    visited.add(experiment.orxExperimentId);
    ordered.push(experiment);
  };

  for (const experiment of sorted) visit(experiment);
  return ordered;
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
  private reconcileInFlight: Promise<void> | null = null;
  private reconcileQueued = false;
  private readonly projectSyncInFlight = new Map<string, Promise<void>>();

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

  attachPaseo(paseo: PaseoApi): void {
    this.outbox.attachPaseo(paseo);
  }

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
      await this.outbox.recoverMissedTerminalNotices();
      const hasActiveRuns = this.store.listActiveRuns().length > 0;
      if (health.serverRunning || hasActiveRuns) {
        this.startEventLoop();
      }
      if (health.serverRunning && hasActiveRuns) {
        void this.reconcileActiveRuns().catch((error) => {
          this.logger?.warn?.("paseo-experiments: active run reconciliation failed", error);
        });
      }
      const result: BootstrapResult = {
        ...health,
        ok: health.orxAvailable && health.serverRunning,
        dbPath: this.store.dbPath,
      };
      return result;
    })();
  }

  /**
   * Resume tracking after plugin startup or hot-reload: clear stale busy flags
   * from a prior process, recover any terminal notices missed while down, and
   * restart the SSE loop + active-run check whenever non-terminal runs exist.
   */
  resumeBackgroundTracking(): void {
    if (this.disposed) return;
    this.outbox.clearStaleBusyAgents();
    void this.outbox.recoverMissedTerminalNotices().catch((error) => {
      this.logger?.warn?.("paseo-experiments: missed terminal recovery failed", error);
    });
    if (this.store.listActiveRuns().length > 0) {
      this.startEventLoop();
      void this.reconcileActiveRuns().catch((error) => {
        this.logger?.warn?.("paseo-experiments: active run reconciliation failed", error);
      });
    }
  }

  /**
   * Poll OpenResearch directly for every run still marked non-terminal locally
   * so completions or flags occurring during a plugin reload or SSE drop are
   * never missed.
   */
  async reconcileActiveRuns(): Promise<void> {
    if (this.disposed) return;
    if (this.reconcileInFlight) {
      this.reconcileQueued = true;
      await this.reconcileInFlight;
      return;
    }

    let finished = false;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        do {
          this.reconcileQueued = false;
          if (this.disposed) return;
          const activeRuns = this.store.listActiveRuns().filter((run) => Boolean(run.orxRunId));
          for (const active of activeRuns) {
            if (this.disposed) return;
            try {
              const snapshot = await this.backend.getRun(active.orxRunId!);
              if (!snapshot) continue;
              await this.applyRunSnapshot(snapshot, { skipUnchanged: true });
            } catch (error) {
              this.logger?.warn?.(
                "paseo-experiments: active run reconciliation failed",
                { runId: active.id, orxRunId: active.orxRunId },
                error,
              );
            }
          }
        } while (this.reconcileQueued && !this.disposed);
      } finally {
        finished = true;
        if (this.reconcileInFlight === task) {
          this.reconcileInFlight = null;
        }
      }
    })();

    if (!finished) {
      this.reconcileInFlight = task;
    }
    await task;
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
            void this.handleBackendEvent(event).catch((error) => {
              if (!this.disposed) {
                this.logger?.warn?.("paseo-experiments: backend event handling failed", error);
              }
            });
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
    if (!this.disposed && (this.listeners.size > 0 || this.store.listActiveRuns().length > 0)) {
      this.startEventLoop();
    }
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
        void this.reconcileActiveRuns().catch((error) => {
          this.logger?.warn?.("paseo-experiments: active run reconciliation failed", error);
        });
      }
      return;
    }

    if (!event.snapshot) return;
    await this.applyRunSnapshot(event.snapshot, {
      ensureExperiment: true,
      skipUnchanged: true,
    });
  }

  private enqueueSnapshotTask<T>(work: () => Promise<T>): Promise<T> {
    const task = this.eventQueue.then(work);
    this.eventQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async applyRunSnapshot(
    snapshot: BackendRunSnapshot,
    options: { ensureExperiment?: boolean; skipUnchanged?: boolean; readerAgentId?: string } = {},
  ): Promise<RunRecord | null> {
    return this.enqueueSnapshotTask(async () => {
      if (this.disposed) return null;
      if (options.ensureExperiment && !this.store.getExperimentByOrxId(snapshot.orxExperimentId)) {
        await this.syncExperimentForSnapshot(snapshot);
      }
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
        return null;
      }
      if (options.readerAgentId && isTerminalPhase(next.phase)) {
        this.store.markRunReadByAgent(next.id, options.readerAgentId);
      }
      if (options.skipUnchanged && previous !== null && !hasRunMaterialChange(previous, next)) {
        return next;
      }
      const experiment = this.store.getExperiment(next.experimentId);
      await this.outbox.handleRunUpdate(previous, next, experiment);
      this.broadcast({ kind: "run_updated", run: next });
      return next;
    });
  }

  private async syncExperimentForSnapshot(snapshot: BackendRunSnapshot): Promise<void> {
    if (!snapshot.orxProjectId || !this.backend.listExperiments) return;
    try {
      let projectRoot = this.store.getProjectByOrxId(snapshot.orxProjectId)?.projectRoot ?? null;
      if (!projectRoot && this.backend.listProjects) {
        const projects = await this.backend.listProjects();
        const match = projects.find((project) => project.orxProjectId === snapshot.orxProjectId);
        if (match) {
          projectRoot = await resolveGitProjectRoot(match.projectRoot);
        }
      }
      if (!projectRoot) return;
      await this.syncProjectByOrxId(snapshot.orxProjectId, projectRoot, false);
    } catch (error) {
      this.logger?.warn?.(
        "paseo-experiments: could not import unknown experiment from OpenResearch",
        { orxProjectId: snapshot.orxProjectId, orxExperimentId: snapshot.orxExperimentId },
        error,
      );
    }
  }

  /**
   * Synchronize experiments and runs created outside Paseo (e.g. via `orx` CLI
   * or `orx up` dashboard) for `projectRoot` into the local SQLite store.
   * Read-only with respect to project creation: never registers an unregistered
   * everyday dev repository in `orx`.
   */
  async syncProjectFromBackend(projectRoot: string): Promise<void> {
    if (this.disposed || !this.backend.listExperiments) return;
    const normalizedRoot = await resolveGitProjectRoot(projectRoot);
    const existing = this.projectSyncInFlight.get(normalizedRoot);
    if (existing) {
      await existing;
      return;
    }

    const task = (async () => {
      try {
        const project = this.store.getProjectByRoot(normalizedRoot);
        let orxProjectId = project?.orxProjectId ?? null;
        if (!orxProjectId) {
          if (!this.backend.findProject) return;
          const health = await this.backend.getHealth().catch(() => emptyHealth());
          if (!health.serverRunning) return;
          const found = await this.backend.findProject(normalizedRoot);
          if (!found) return;
          orxProjectId = found.orxProjectId;
        }
        await this.syncProjectByOrxId(orxProjectId, normalizedRoot, true);
      } catch (error) {
        this.logger?.warn?.(
          "paseo-experiments: could not sync project from OpenResearch; using cached state",
          { projectRoot: normalizedRoot },
          error,
        );
      }
    })();

    this.projectSyncInFlight.set(normalizedRoot, task);
    try {
      await task;
    } finally {
      this.projectSyncInFlight.delete(normalizedRoot);
    }
  }

  private async syncProjectByOrxId(
    orxProjectId: string,
    projectRoot: string,
    includeRuns: boolean,
  ): Promise<void> {
    if (this.disposed || !this.backend.listExperiments) return;
    this.store.upsertProject(projectRoot, orxProjectId);
    const remoteExperiments = await this.backend.listExperiments(orxProjectId);
    if (this.disposed) return;
    const ordered = sortExperimentsParentsFirst(remoteExperiments);
    const localIdByOrxId = new Map<string, string>();

    for (const remote of ordered) {
      if (this.disposed) return;
      const parentLocalId = remote.parentOrxExperimentId
        ? localIdByOrxId.get(remote.parentOrxExperimentId) ??
          this.store.getExperimentByOrxId(remote.parentOrxExperimentId)?.id ??
          null
        : null;
      const saved = this.store.upsertExperimentFromBackend({
        orxExperimentId: remote.orxExperimentId,
        orxProjectId: remote.orxProjectId || orxProjectId,
        projectRoot,
        parentExperimentId: parentLocalId,
        slug: remote.slug,
        title: remote.title,
        description: remote.description,
        runCommand: remote.runCommand,
        branchName: remote.branchName,
        archived: remote.archived,
        createdAt: remote.createdAt,
        updatedAt: remote.updatedAt,
      });
      localIdByOrxId.set(remote.orxExperimentId, saved.id);
    }

    if (!includeRuns || this.disposed) return;
    const remoteRuns = await this.backend.listRuns({ orxProjectId });
    for (const remoteRun of remoteRuns) {
      if (this.disposed) return;
      if (!this.store.getExperimentByOrxId(remoteRun.orxExperimentId)) continue;
      await this.applyRunSnapshot(remoteRun, { skipUnchanged: true });
    }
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
      if (!root || normalizeRootPath(root) !== normalizeRootPath(filter.projectRoot)) return false;
    }
    if (filter.workspaceId) {
      const workspaceId = experiment?.workspaceId ?? run?.workspaceId;
      const root = experiment?.projectRoot ?? run?.projectRoot;
      const importedForProject =
        workspaceId === null &&
        Boolean(filter.projectRoot) &&
        Boolean(root) &&
        normalizeRootPath(root!) === normalizeRootPath(filter.projectRoot!);
      if (workspaceId !== filter.workspaceId && !importedForProject) return false;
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
      await this.syncProjectFromBackend(projectRoot);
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

  async getExperimentsOverview(): Promise<ExperimentsOverview> {
    this.startEventLoop();
    if (this.backend.listProjects && this.backend.listExperiments) {
      try {
        const health = await this.backend.getHealth().catch(() => emptyHealth());
        if (health.serverRunning) {
          const remoteProjects = await this.backend.listProjects();
          for (const remote of remoteProjects) {
            const root = await resolveGitProjectRoot(remote.projectRoot);
            await this.syncProjectByOrxId(remote.orxProjectId, root, true);
          }
        }
      } catch (error) {
        this.logger?.warn?.(
          "paseo-experiments: could not refresh projects for overview; using cached state",
          error,
        );
      }
    }
    return this.store.getExperimentsOverview();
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

    // Leave `backend` undefined when omitted so OpenResearch resolves its own
    // project -> machine -> local default and fails closed if that target is down.
    const backendKind = input.backend?.trim() || undefined;
    const flavor = input.flavor;
    const host = input.host;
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
      flavor,
      command,
      partition: input.partition,
      qos: input.qos,
      cpus: input.cpus,
      mem: input.mem,
      timeout: input.timeout,
      force: input.force,
    });

    const run = await this.enqueueSnapshotTask(async () => {
      if (input.agentId) {
        this.store.markAgentActive(
          input.agentId,
          input.workspaceId ?? experiment.workspaceId ?? undefined,
        );
      }

      const created = this.store.createRun({
        orxRunId: submitted.orxRunId || null,
        experimentId: experiment.id,
        projectRoot: experiment.projectRoot,
        workspaceId: input.workspaceId ?? experiment.workspaceId ?? null,
        launchedByAgentId: input.agentId ?? null,
        phase: submitted.phase,
        contact: submitted.contact,
        backendKind: submitted.backendKind || backendKind || "local",
        backendLabel: submitted.backendLabel || backendKind || "local",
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

      if (isTerminalPhase(created.phase) || created.flags.some((flag) => !flag.settled)) {
        await this.outbox.handleRunUpdate(null, created, experiment);
      } else {
        await this.outbox.projectRunToTimelines(created, experiment);
      }
      this.startEventLoop();
      this.broadcast({ kind: "run_updated", run: created });
      return created;
    });
    return run;
  }

  async cancelRun(input: CancelRunServiceInput): Promise<RunRecord> {
    const current = this.store.getRun(input.runId);
    if (!current) throw new Error(`Run ${input.runId} was not found.`);
    if (!current.orxRunId) throw new Error(`Run ${input.runId} has no OpenResearch run ID.`);

    const submitted = await this.backend.cancelRun(current.orxRunId, input.reason);
    const next = await this.applyRunSnapshot(submitted, { skipUnchanged: false });
    return next ?? this.store.getRun(input.runId) ?? current;
  }

  async getRun(runId: string, readerAgentId?: string): Promise<GetRunResult> {
    let run = this.store.getRun(runId);
    if (!run) throw new Error(`Run ${runId} was not found.`);

    if (!isTerminalPhase(run.phase) && run.orxRunId) {
      try {
        const snapshot = await this.backend.getRun(run.orxRunId);
        if (snapshot) {
          const updated = await this.applyRunSnapshot(snapshot, {
            skipUnchanged: true,
            readerAgentId,
          });
          if (updated) run = updated;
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

    const latest = this.store.getRun(run.id) ?? run;
    if (readerAgentId && isTerminalPhase(latest.phase)) {
      this.store.markRunReadByAgent(latest.id, readerAgentId);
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
    const next = await this.applyRunSnapshot(submitted, { skipUnchanged: false });
    return next ?? this.store.getRun(input.runId) ?? current;
  }

  async subscribeRunToAgent(runId: string, agentId: string): Promise<RunRecord> {
    return this.enqueueSnapshotTask(async () => {
      const run = this.store.getRun(runId);
      if (!run) throw new Error(`Run ${runId} was not found.`);
      this.store.markAgentActive(agentId, run.workspaceId ?? undefined);
      this.store.subscribeAgentToRun(runId, agentId);
      if (isTerminalPhase(run.phase)) {
        this.store.markRunReadByAgent(runId, agentId);
      }
      await this.outbox.projectRunToTimelines(run, this.store.getExperiment(run.experimentId));
      this.startEventLoop();
      return run;
    });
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

  /**
   * Ensure `cwd`'s Git repository is registered as an OpenResearch project and
   * linked in SQLite, then import any existing experiments/runs from `orx`.
   * Best-effort: returns the `orxProjectId` or `null` if `orx` is unavailable
   * or the folder is not a valid Git repository yet.
   */
  async ensureProjectRegistered(cwd: string): Promise<string | null> {
    const projectRoot = await resolveGitProjectRoot(cwd);
    const existing = this.store.getProjectByRoot(projectRoot);
    if (existing?.orxProjectId) {
      await this.syncProjectFromBackend(projectRoot);
      return existing.orxProjectId;
    }
    try {
      const health = await this.backend.ensureReady();
      if (!health.orxAvailable || !health.serverRunning) return null;
      const { orxProjectId } = await this.backend.ensureProject(projectRoot);
      this.store.upsertProject(projectRoot, orxProjectId);
      await this.syncProjectFromBackend(projectRoot);
      return orxProjectId;
    } catch (error) {
      this.logger?.warn?.(
        "paseo-experiments: could not register repository with OpenResearch",
        { projectRoot },
        error,
      );
      return null;
    }
  }

  async setProjectMode(cwd: string, mode: ProjectExperimentMode): Promise<ProjectModeInfo> {
    const projectRoot = await resolveGitProjectRoot(cwd);
    this.store.setProjectMode(projectRoot, mode);
    if (mode === "on") {
      await this.ensureProjectRegistered(projectRoot);
    }
    return this.resolveProjectExperimentActivation(projectRoot);
  }

  async buildAgentSystemPrompt(): Promise<string> {
    const computeLine = await this.describeConfiguredComputeLine();
    if (!computeLine) return EXPERIMENT_SYSTEM_PROMPT;
    return `${EXPERIMENT_SYSTEM_PROMPT}\n\n${computeLine}`;
  }

  private async describeConfiguredComputeLine(): Promise<string | null> {
    if (!this.backend.getComputeOverview) return null;
    try {
      const overview = await Promise.race([
        this.backend.getComputeOverview(),
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 1_500);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
      if (!overview) return null;
      const defaultTarget = overview.targets.find((t) => t.id === overview.defaultBackend);
      const readyIds = overview.targets.filter((t) => t.configured).map((t) => t.id);
      const defaultSummary = defaultTarget?.summary ? ` (${defaultTarget.summary})` : "";
      const readyPart = readyIds.length > 0 ? `; ready backends: ${readyIds.join(", ")}` : "";
      return `Configured compute: default=${overview.defaultBackend}${defaultSummary}${readyPart}.`;
    } catch {
      // Best-effort: never delay or fail interactive agent launch if orx is offline.
      return null;
    }
  }

  async getComputeOverview(): Promise<ComputeOverview> {
    await this.backend.ensureReady();
    if (!this.backend.getComputeOverview) {
      return {
        defaultBackend: "local",
        defaultFlavor: null,
        configuredDefaultBackend: "local",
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
