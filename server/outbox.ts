import type { PaseoApi } from '@getpaseo/client';
import type { PluginTurnOutcome } from '@getpaseo/plugin/server';

import type { ExperimentsSettings } from '../shared/settings';
import {
  RUN_TIMELINE_KIND,
  RUN_TIMELINE_VERSION,
  RunTimelineCardDataSchema,
  isTerminalPhase,
} from '../shared/types.ts';
import type {
  ExperimentRecord,
  FlagSummary,
  MetricPoint,
  RunRecord,
  RunTimelineCardData,
} from '../shared/types';
import type { ExperimentStore, OutboxRecord } from './store';

const MAX_COMMAND_CHARS = 240;
const MAX_SUMMARY_CHARS = 400;
const MAX_METRICS = 6;
const MAX_TITLE_CHARS = 512;
const MAX_LABEL_CHARS = 128;
const MAX_HOST_CHARS = 256;
const MAX_WAITING_CHARS = 512;
const MAX_METRIC_TEXT_CHARS = 120;
const MAX_SEND_ATTEMPTS = 5;
const DEFAULT_RETRY_INTERVAL_MS = 30_000;

export interface OutboxLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

/**
 * Narrow structural view of the Paseo agent API used by the dispatcher. The real
 * `PaseoApi` satisfies it, and tests may pass a lightweight fake.
 */
export interface PaseoAgentHandleLike {
  refresh(): Promise<{ agent: { status?: string | null; archivedAt?: string | null } | null } | null>;
  send(text: string, options?: { messageId?: string }): Promise<void>;
  timeline: {
    append(item: {
      type: 'plugin';
      id: string;
      kind: string;
      version: number;
      data: unknown;
    }): Promise<unknown>;
  };
}

export interface PaseoAgentClient {
  agents: {
    ref(agentId: string): PaseoAgentHandleLike;
  };
}

export interface OutboxDispatcherOptions {
  store: ExperimentStore;
  getSettings: () => ExperimentsSettings;
  logger?: OutboxLogger;
  retryIntervalMs?: number;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function firstParagraph(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const [paragraph] = trimmed.split(/\r?\n\s*\r?\n/);
  const first = paragraph?.trim() ?? '';
  return first.length > 0 ? first : null;
}

function compactMetric(metric: MetricPoint): MetricPoint {
  return {
    key: truncate(metric.key, MAX_METRIC_TEXT_CHARS),
    value: metric.value,
    step: metric.step,
    unit: metric.unit == null ? metric.unit : truncate(metric.unit, MAX_METRIC_TEXT_CHARS),
  };
}

/**
 * Project a full run record into the small, daemon-memory-only timeline card.
 * The card stays far below Paseo's 64 KiB per-entry limit.
 */
export function buildTimelineCardData(
  run: RunRecord,
  experiment: ExperimentRecord | null,
  now: number = Date.now(),
): RunTimelineCardData {
  const startedAt = run.startedAt ?? run.createdAt;
  const endedAt = run.endedAt ?? now;
  const durationSecs = Math.max(0, Math.round((endedAt - startedAt) / 1000));

  const summarySource =
    firstParagraph(run.resultMarkdown) ??
    firstParagraph(run.lostReason) ??
    firstParagraph(run.cancelReason);

  const card: RunTimelineCardData = {
    runId: run.id,
    experimentId: run.experimentId,
    experimentTitle: truncate(experiment?.title ?? run.experimentId, MAX_TITLE_CHARS),
    workspaceId: run.workspaceId ?? null,
    phase: run.phase,
    contact: run.contact,
    backendKind: truncate(run.backendKind, MAX_LABEL_CHARS),
    backendLabel: truncate(run.backendLabel, MAX_LABEL_CHARS),
    host: run.host == null ? run.host : truncate(run.host, MAX_HOST_CHARS),
    command: truncate(run.command, MAX_COMMAND_CHARS),
    durationSecs,
    exitCode: run.exitCode ?? null,
    cancelling: run.cancelling,
    waitingReason:
      run.waitingReason == null ? run.waitingReason : truncate(run.waitingReason, MAX_WAITING_CHARS),
    metrics: run.metrics.slice(0, MAX_METRICS).map(compactMetric),
    openFlagsCount: run.flags.filter((flag) => !flag.settled).length,
    summary: summarySource == null ? summarySource : truncate(summarySource, MAX_SUMMARY_CHARS),
    updatedAt: run.updatedAt,
  };

  return RunTimelineCardDataSchema.parse(card);
}

function formatMetric(metric: MetricPoint): string {
  const step = metric.step == null ? '' : ` @${metric.step}`;
  const unit = metric.unit ? ` ${metric.unit}` : '';
  return `${metric.key}=${metric.value}${unit}${step}`;
}

function formatFlags(flags: FlagSummary[]): string {
  return flags
    .map((flag) => `[${flag.severity}] ${flag.title} — ${flag.summary} (${flag.id})`)
    .join('; ');
}

interface NoticeGroup {
  runId: string;
  notices: OutboxRecord[];
}

function groupNotices(notices: OutboxRecord[]): NoticeGroup[] {
  const groups = new Map<string, NoticeGroup>();
  for (const notice of notices) {
    const existing = groups.get(notice.runId);
    if (existing) {
      existing.notices.push(notice);
    } else {
      groups.set(notice.runId, { runId: notice.runId, notices: [notice] });
    }
  }
  return [...groups.values()];
}

function flagsForGroup(run: RunRecord | null, notices: OutboxRecord[]): FlagSummary[] {
  const byId = new Map<string, FlagSummary>();
  for (const flag of run?.flags ?? []) {
    if (!flag.settled) byId.set(flag.id, flag);
  }
  for (const notice of notices) {
    const payload = notice.payload as { flag?: FlagSummary } | null;
    if (payload?.flag && !payload.flag.settled) {
      byId.set(payload.flag.id, payload.flag);
    }
  }
  return [...byId.values()];
}

/**
 * Merge every pending notice for an agent into one high-signal prompt so a busy
 * agent is woken once for a whole batch of finished runs/flags.
 */
export function formatWakeupMessage(notices: OutboxRecord[], store: ExperimentStore): string {
  const groups = groupNotices(notices);
  const multi = groups.length > 1;
  const lines: string[] = [];

  if (multi) {
    lines.push(
      `${groups.length} experiment run updates arrived while you were busy. Review them together to avoid duplicate wakeups:`,
    );
  } else {
    lines.push('An experiment run needs your attention:');
  }

  groups.forEach((group, index) => {
    const run = store.getRun(group.runId);
    const experiment = run ? store.getExperiment(run.experimentId) : null;
    const flags = flagsForGroup(run, group.notices);
    const prefix = multi ? `${index + 1}. ` : '';

    if (multi) lines.push('');
    lines.push(`${prefix}Experiment: ${experiment?.title ?? run?.experimentId ?? '(unknown experiment)'}`);
    lines.push(`Run: ${group.runId}`);
    if (run) {
      const exitCode = run.exitCode == null ? 'n/a' : String(run.exitCode);
      lines.push(`Phase: ${run.phase} (exitCode: ${exitCode})`);
      const host = run.host ? ` on ${run.host}` : '';
      lines.push(`Backend: ${run.backendLabel} (${run.backendKind})${host}`);
      if (run.metrics.length > 0) {
        lines.push(`Metrics: ${run.metrics.slice(0, MAX_METRICS).map(formatMetric).join(', ')}`);
      }
      const summary =
        firstParagraph(run.resultMarkdown) ??
        firstParagraph(run.lostReason) ??
        firstParagraph(run.cancelReason);
      if (summary) lines.push(`Summary: ${truncate(summary, MAX_SUMMARY_CHARS)}`);
    } else {
      const notice = group.notices[0];
      const payload = notice?.payload as { phase?: string; exitCode?: number | null } | null;
      lines.push(`Phase: ${payload?.phase ?? notice?.kind ?? 'unknown'}`);
    }

    if (flags.length > 0) {
      lines.push(`Unresolved flags: ${formatFlags(flags)}`);
      lines.push(
        `Suggested action: call \`exp_flag\` for run ${group.runId} to keep/stop/ask on each flag, then \`exp_logs\` and \`exp_status\` to inspect the run.`,
      );
    } else {
      lines.push(
        `Suggested action: call \`exp_logs\` for run ${group.runId} to inspect output and \`exp_status\` for the full experiment tree.`,
      );
    }
  });

  return lines.join('\n');
}

function buildTerminalNoticePayload(run: RunRecord) {
  return {
    phase: run.phase,
    exitCode: run.exitCode ?? null,
    backendKind: run.backendKind,
    backendLabel: run.backendLabel,
    host: run.host ?? null,
    metrics: run.metrics.slice(0, MAX_METRICS),
    flags: run.flags.filter((flag) => !flag.settled),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * Reliability layer that projects runs into agent timelines and wakes idle
 * agents through a transactional outbox. Sends are serialized per agent and
 * never interrupt a running turn.
 */
export class OutboxDispatcher {
  private readonly store: ExperimentStore;
  private readonly getSettings: () => ExperimentsSettings;
  private readonly logger?: OutboxLogger;
  private readonly retryIntervalMs: number;
  private paseo: PaseoAgentClient | null = null;
  private disposed = false;
  private readonly agentLocks = new Map<string, Promise<void>>();
  private readonly failureAttempts = new Map<number, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deferredTimelineRunIds = new Set<string>();
  private readonly activeBusyAgents = new Set<string>();

  constructor(options: OutboxDispatcherOptions) {
    this.store = options.store;
    this.getSettings = options.getSettings;
    this.logger = options.logger;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  }

  /** Cache the process-level Paseo client and recover any pending notices. */
  attachPaseo(paseo: PaseoApi): void {
    if (this.disposed) return;
    const firstAttach = this.paseo === null;
    this.paseo = paseo as unknown as PaseoAgentClient;
    if (firstAttach) {
      for (const runId of this.store.listRunIdsWithPendingOutbox()) {
        this.deferredTimelineRunIds.add(runId);
      }
    }
    if (firstAttach || this.deferredTimelineRunIds.size > 0) {
      void this.flushDeferredTimelineProjections()
        .then(() => this.flushAllPending())
        .catch((error) => {
          this.logger?.warn?.('paseo-experiments: attachPaseo recovery flush failed', error);
        });
    }
  }

  /**
   * Clear stale `busy = 1` rows left in SQLite from a previous plugin process
   * lifetime while preserving turns already observed in this process.
   */
  clearStaleBusyAgents(): void {
    if (this.disposed) return;
    this.store.resetAgentBusyExcept([...this.activeBusyAgents]);
  }

  private async flushDeferredTimelineProjections(): Promise<void> {
    if (!this.paseo || this.disposed || this.deferredTimelineRunIds.size === 0) return;
    const runIds = [...this.deferredTimelineRunIds];
    this.deferredTimelineRunIds.clear();
    for (const runId of runIds) {
      if (this.disposed || !this.paseo) break;
      const run = this.store.getRun(runId);
      if (!run) continue;
      const experiment = this.store.getExperiment(run.experimentId);
      await this.projectRunToTimelines(run, experiment);
    }
  }

  async projectRunToTimelines(run: RunRecord, experiment: ExperimentRecord | null): Promise<void> {
    if (this.disposed) return;
    if (!this.paseo) {
      if (this.store.getRunSubscribers(run.id).length > 0) {
        this.deferredTimelineRunIds.add(run.id);
      }
      return;
    }

    this.deferredTimelineRunIds.delete(run.id);
    const data = buildTimelineCardData(run, experiment);
    for (const agentId of this.store.getRunSubscribers(run.id)) {
      if (this.store.getAgentState(agentId)?.archived === true) continue;
      try {
        await this.paseo.agents.ref(agentId).timeline.append({
          type: 'plugin',
          id: `exp-run-${run.id}`,
          kind: RUN_TIMELINE_KIND,
          version: RUN_TIMELINE_VERSION,
          data,
        });
      } catch (error) {
        this.logger?.warn?.(
          'paseo-experiments: timeline projection failed',
          { runId: run.id, agentId },
          error,
        );
      }
    }
  }

  async handleRunUpdate(
    previous: RunRecord | null,
    next: RunRecord,
    experiment: ExperimentRecord | null,
  ): Promise<void> {
    if (this.disposed) return;

    const subscribers = this.store.getRunSubscribers(next.id);
    const agentsToFlush = new Set<string>();

    // Persist outbox notices synchronously BEFORE awaiting external timeline RPCs
    // so crashes/reloads or concurrent recovery passes never observe a terminal run
    // without its corresponding outbox rows or split terminal+flag wakeups.
    const terminalTransition =
      isTerminalPhase(next.phase) && (!previous || !isTerminalPhase(previous.phase));
    if (terminalTransition) {
      const payload = buildTerminalNoticePayload(next);
      for (const agentId of subscribers) {
        const result = this.store.enqueueNotice({
          runId: next.id,
          agentId,
          dedupeKey: `terminal:${next.phase}`,
          kind: 'terminal',
          payload,
        });
        if (result.inserted) agentsToFlush.add(agentId);
      }
    }

    const previousFlagIds = new Set((previous?.flags ?? []).map((flag) => flag.id));
    for (const flag of next.flags) {
      if (flag.settled || previousFlagIds.has(flag.id)) continue;
      for (const agentId of subscribers) {
        const result = this.store.enqueueNotice({
          runId: next.id,
          agentId,
          dedupeKey: `flag:${flag.id}`,
          kind: 'flag',
          payload: {
            flag,
            phase: next.phase,
            exitCode: next.exitCode ?? null,
            backendLabel: next.backendLabel,
            host: next.host ?? null,
          },
        });
        if (result.inserted) agentsToFlush.add(agentId);
      }
    }

    await this.projectRunToTimelines(next, experiment);
    if (this.disposed || !this.paseo) return;

    for (const agentId of agentsToFlush) {
      void this.flushAgent(agentId);
    }
  }

  onAgentOpened(agentId: string, workspaceId?: string | null): void {
    this.store.markAgentActive(agentId, workspaceId ?? undefined);
  }

  onTurnBefore(agentId: string, workspaceId?: string | null): void {
    this.activeBusyAgents.add(agentId);
    this.store.markAgentActive(agentId, workspaceId ?? undefined);
    this.store.setAgentBusy(agentId, true, workspaceId ?? undefined);
  }

  async onTurnAfter(agentId: string, outcome: PluginTurnOutcome): Promise<void> {
    this.activeBusyAgents.delete(agentId);
    this.store.setAgentBusy(agentId, false);
    if (outcome.kind === 'canceled') {
      // Respect the user's stop: retire, never resurrect the agent.
      this.store.markAgentStoppedByUser(agentId, true);
      return;
    }
    await this.flushAgent(agentId);
  }

  onAgentArchived(agentId: string): void {
    this.activeBusyAgents.delete(agentId);
    this.store.markAgentArchived(agentId);
  }

  /**
   * Paseo closes idle agent runtimes (e.g. after inactivity or daemon restart)
   * while keeping their persisted sessions intact (`archivedAt == null`).
   * Clear `busy` without marking archived so long/overnight experiment completions
   * can still wake and resume the agent automatically via `handle.send()`.
   */
  onAgentClosed(agentId: string): void {
    this.activeBusyAgents.delete(agentId);
    this.store.setAgentBusy(agentId, false);
  }

  /**
   * Deliver all pending notices for one agent, serialized per agent. Returns
   * true only when a wakeup message was actually sent.
   */
  async flushAgent(agentId: string): Promise<boolean> {
    const previous = this.agentLocks.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.flushAgentLocked(agentId));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.agentLocks.set(agentId, tail);

    try {
      return await run;
    } finally {
      if (this.agentLocks.get(agentId) === tail) {
        this.agentLocks.delete(agentId);
      }
    }
  }

  private async flushAgentLocked(agentId: string): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.getSettings().autoWakeup) return false;
    if (!this.paseo) return false;

    const state = this.store.getAgentState(agentId);
    if (state?.archived || state?.stoppedByUser || state?.busy) return false;

    const pending = this.store.listPendingOutboxForAgent(agentId);
    if (pending.length === 0) return false;

    const handle = this.paseo.agents.ref(agentId);

    // Reconcile with the daemon before sending: local busy tracking can be stale.
    // Note: an idle-suspended agent reports `status === 'closed'` with `archivedAt == null`
    // and Paseo automatically resumes it from persistence on `handle.send()`.
    try {
      const snapshot = await handle.refresh();
      if (
        snapshot === null ||
        !snapshot.agent ||
        snapshot.agent.archivedAt != null
      ) {
        this.store.markAgentArchived(agentId);
        return false;
      }
      if (snapshot.agent.status === 'running') {
        // Never interrupt a turn that is already running.
        this.store.setAgentBusy(agentId, true);
        return false;
      }
    } catch (error) {
      this.logger?.warn?.('paseo-experiments: agent refresh failed; sending anyway', { agentId }, error);
    }

    const ids = pending.map((notice) => notice.id);
    const prompt = formatWakeupMessage(pending, this.store);
    const messageId = `exp-wakeup-${agentId}-${ids.join('-')}`;

    try {
      await handle.send(prompt, { messageId });
      this.store.markOutboxSent(ids);
      for (const id of ids) this.failureAttempts.delete(id);
      this.logger?.info?.('paseo-experiments: wakeup delivered', { agentId, ids });
      return true;
    } catch (error) {
      const message = errorMessage(error);
      this.logger?.error?.('paseo-experiments: wakeup send failed', { agentId, ids }, error);

      const toFail: number[] = [];
      for (const id of ids) {
        const attempts = (this.failureAttempts.get(id) ?? 0) + 1;
        this.failureAttempts.set(id, attempts);
        if (attempts >= MAX_SEND_ATTEMPTS) toFail.push(id);
      }
      for (const id of toFail) {
        this.failureAttempts.delete(id);
        this.store.markOutboxFailed(id, message);
      }

      if (toFail.length < ids.length) {
        this.scheduleRetry(agentId);
      }
      return false;
    }
  }

  private scheduleRetry(agentId: string): void {
    if (this.disposed || this.retryIntervalMs <= 0) return;
    if (this.retryTimers.has(agentId)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(agentId);
      void this.flushAgent(agentId);
    }, this.retryIntervalMs);
    // Avoid keeping the plugin process alive only because of a retry.
    (timer as { unref?: () => void }).unref?.();
    this.retryTimers.set(agentId, timer);
  }

  /**
   * Enqueue missing terminal notices for subscribed runs that are already in a
   * terminal phase in SQLite without a recorded outbox entry or read receipt.
   */
  async recoverMissedTerminalNotices(): Promise<number> {
    if (this.disposed) return 0;
    const missed = this.store.listUnnotifiedTerminalSubscriptions();
    if (missed.length === 0) return 0;

    const runsById = new Map<string, RunRecord>();
    const agentsToFlush = new Set<string>();
    let enqueued = 0;

    for (const { run, agentId } of missed) {
      runsById.set(run.id, run);
      const result = this.store.enqueueNotice({
        runId: run.id,
        agentId,
        dedupeKey: `terminal:${run.phase}`,
        kind: 'terminal',
        payload: buildTerminalNoticePayload(run),
      });
      if (result.inserted) {
        enqueued += 1;
        agentsToFlush.add(agentId);
      }
    }

    for (const run of runsById.values()) {
      const experiment = this.store.getExperiment(run.experimentId);
      await this.projectRunToTimelines(run, experiment);
    }

    if (this.disposed || !this.paseo) return enqueued;

    for (const agentId of agentsToFlush) {
      void this.flushAgent(agentId);
    }
    return enqueued;
  }

  async flushAllPending(): Promise<void> {
    if (this.disposed) return;
    const agents = this.store.listAgentsWithPendingOutbox();
    await Promise.all(
      agents
        .filter((agentId) => !this.retryTimers.has(agentId))
        .map((agentId) => this.flushAgent(agentId)),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.agentLocks.clear();
    this.failureAttempts.clear();
    this.deferredTimelineRunIds.clear();
    this.activeBusyAgents.clear();
  }
}
