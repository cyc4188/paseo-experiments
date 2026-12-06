import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  ActiveCounts,
  ExperimentRecord,
  ExperimentScope,
  ExperimentsOverview,
  FlagSummary,
  MetricPoint,
  OutboxNoticeKind,
  OutboxStatus,
  OverviewActiveRun,
  ProjectExperimentMode,
  ProjectOverviewSummary,
  RunContact,
  RunPhase,
  RunRecord,
} from '../shared/types';
import type { BackendRunSnapshot } from './backend';

const TERMINAL_PHASES: ReadonlySet<RunPhase> = new Set(['done', 'failed', 'cancelled', 'lost']);

export function isTerminalPhase(phase: RunPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

type SqlParam = string | number | null;

function now(): number {
  return Date.now();
}

function randomId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function toBool(value: unknown): boolean {
  return value === 1 || value === true;
}

function nullable<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

function generateSlug(title: string): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'experiment';
  return `${base}-${randomUUID().replace(/-/g, '').slice(0, 6)}`;
}

/**
 * Resolve the plugin-owned SQLite database path.
 *
 * `PASEO_EXPERIMENTS_DB_PATH` may be set to `:memory:` for tests.
 */
export function resolveDefaultDbPath(): string {
  return (
    process.env.PASEO_EXPERIMENTS_DB_PATH ??
    path.join(os.homedir(), '.paseo', 'plugin-data', 'paseo-experiments', 'state.db')
  );
}

export interface ProjectRow {
  project_root: string;
  orx_project_id: string | null;
  experiment_mode: string | null;
  created_at: number;
  updated_at: number;
}

export interface ProjectRecord {
  projectRoot: string;
  orxProjectId: string | null;
  experimentMode: ProjectExperimentMode;
  createdAt: number;
  updatedAt: number;
}

export interface ExperimentRow {
  id: string;
  orx_experiment_id: string | null;
  orx_project_id: string | null;
  project_root: string;
  workspace_id: string | null;
  parent_experiment_id: string | null;
  slug: string;
  title: string;
  description: string | null;
  run_command: string;
  branch_name: string | null;
  git_ref: string | null;
  created_by_agent_id: string | null;
  archived: number;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  orx_run_id: string | null;
  experiment_id: string;
  project_root: string;
  workspace_id: string | null;
  launched_by_agent_id: string | null;
  phase: string;
  contact_json: string;
  backend_kind: string;
  backend_label: string;
  host: string | null;
  command: string;
  commit_sha: string | null;
  snapshot_path: string | null;
  snapshot_sha256: string | null;
  exit_code: number | null;
  cancelling: number;
  cancel_reason: string | null;
  waiting_reason: string | null;
  cancel_error: string | null;
  lost_reason: string | null;
  result_markdown: string | null;
  metrics_json: string;
  flags_json: string;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  ended_at: number | null;
}

export interface RunSubscriptionRow {
  run_id: string;
  agent_id: string;
  created_at: number;
  read_terminal_at: number | null;
}

export interface OutboxRow {
  id: number;
  run_id: string;
  agent_id: string;
  dedupe_key: string;
  kind: string;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
}

export interface AgentStateRow {
  agent_id: string;
  workspace_id: string | null;
  busy: number;
  archived: number;
  stopped_by_user: number;
  updated_at: number;
}

export interface OutboxRecord {
  id: number;
  runId: string;
  agentId: string;
  dedupeKey: string;
  kind: OutboxNoticeKind;
  payload: unknown;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
}

export interface AgentStateRecord {
  agentId: string;
  workspaceId: string | null;
  busy: boolean;
  archived: boolean;
  stoppedByUser: boolean;
  updatedAt: number;
}

export interface CreateExperimentInput {
  id?: string;
  orxExperimentId?: string | null;
  orxProjectId?: string | null;
  projectRoot: string;
  workspaceId?: string | null;
  parentExperimentId?: string | null;
  slug?: string;
  title: string;
  description?: string | null;
  runCommand: string;
  branchName?: string | null;
  gitRef?: string | null;
  createdByAgentId?: string | null;
  archived?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateExperimentPatch {
  orxExperimentId?: string | null;
  orxProjectId?: string | null;
  projectRoot?: string;
  workspaceId?: string | null;
  parentExperimentId?: string | null;
  slug?: string;
  title?: string;
  description?: string | null;
  runCommand?: string;
  branchName?: string | null;
  gitRef?: string | null;
  createdByAgentId?: string | null;
  archived?: boolean;
  updatedAt?: number;
}

export interface UpsertBackendExperimentInput {
  orxExperimentId: string;
  orxProjectId: string;
  projectRoot: string;
  parentExperimentId?: string | null;
  slug: string;
  title: string;
  description?: string | null;
  runCommand: string;
  branchName?: string | null;
  archived?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export interface CreateRunInput {
  id?: string;
  orxRunId?: string | null;
  experimentId: string;
  projectRoot: string;
  workspaceId?: string | null;
  launchedByAgentId?: string | null;
  phase?: RunPhase;
  contact?: RunContact;
  backendKind?: string;
  backendLabel?: string;
  host?: string | null;
  command: string;
  commitSha?: string | null;
  snapshotPath?: string | null;
  snapshotSha256?: string | null;
  exitCode?: number | null;
  cancelling?: boolean;
  cancelReason?: string | null;
  waitingReason?: string | null;
  cancelError?: string | null;
  lostReason?: string | null;
  resultMarkdown?: string | null;
  metrics?: MetricPoint[];
  flags?: FlagSummary[];
  createdAt?: number;
  startedAt?: number | null;
  updatedAt?: number;
  endedAt?: number | null;
}

export interface UpsertRunExtras {
  id?: string;
  experimentId?: string;
  projectRoot?: string;
  workspaceId?: string | null;
  launchedByAgentId?: string | null;
  snapshotPath?: string | null;
  snapshotSha256?: string | null;
}

export interface EnqueueNoticeInput {
  runId: string;
  agentId: string;
  dedupeKey: string;
  kind: OutboxNoticeKind;
  payload: unknown;
}

export interface ListByScopeInput {
  scope: ExperimentScope;
  agentId?: string;
  workspaceId?: string;
  projectRoot?: string;
  includeArchived?: boolean;
}

export interface AgentSummary {
  counts: ActiveCounts;
  latestRun: RunRecord | null;
}

export interface WorkspaceSummary {
  counts: ActiveCounts;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  project_root TEXT PRIMARY KEY,
  orx_project_id TEXT UNIQUE,
  experiment_mode TEXT NOT NULL DEFAULT 'auto',
  created_at INTEGER,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,
  orx_experiment_id TEXT UNIQUE,
  orx_project_id TEXT,
  project_root TEXT NOT NULL,
  workspace_id TEXT,
  parent_experiment_id TEXT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  run_command TEXT NOT NULL,
  branch_name TEXT,
  git_ref TEXT,
  created_by_agent_id TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  orx_run_id TEXT UNIQUE,
  experiment_id TEXT NOT NULL,
  project_root TEXT NOT NULL,
  workspace_id TEXT,
  launched_by_agent_id TEXT,
  phase TEXT NOT NULL,
  contact_json TEXT NOT NULL,
  backend_kind TEXT NOT NULL,
  backend_label TEXT NOT NULL,
  host TEXT,
  command TEXT NOT NULL,
  commit_sha TEXT,
  snapshot_path TEXT,
  snapshot_sha256 TEXT,
  exit_code INTEGER,
  cancelling INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  waiting_reason TEXT,
  cancel_error TEXT,
  lost_reason TEXT,
  result_markdown TEXT,
  metrics_json TEXT NOT NULL DEFAULT '[]',
  flags_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE TABLE IF NOT EXISTS run_subscriptions (
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_terminal_at INTEGER,
  PRIMARY KEY (run_id, agent_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE(run_id, agent_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS agent_state (
  agent_id TEXT PRIMARY KEY,
  workspace_id TEXT,
  busy INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  stopped_by_user INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experiments_project_root ON experiments(project_root);
CREATE INDEX IF NOT EXISTS idx_experiments_workspace_id ON experiments(workspace_id);
CREATE INDEX IF NOT EXISTS idx_experiments_orx_project_id ON experiments(orx_project_id);
CREATE INDEX IF NOT EXISTS idx_experiments_parent ON experiments(parent_experiment_id);
CREATE INDEX IF NOT EXISTS idx_experiments_created_by ON experiments(created_by_agent_id);
CREATE INDEX IF NOT EXISTS idx_runs_experiment_id ON runs(experiment_id);
CREATE INDEX IF NOT EXISTS idx_runs_project_root ON runs(project_root);
CREATE INDEX IF NOT EXISTS idx_runs_workspace_id ON runs(workspace_id);
CREATE INDEX IF NOT EXISTS idx_runs_launched_by ON runs(launched_by_agent_id);
CREATE INDEX IF NOT EXISTS idx_runs_phase ON runs(phase);
CREATE INDEX IF NOT EXISTS idx_run_subscriptions_agent ON run_subscriptions(agent_id);
CREATE INDEX IF NOT EXISTS idx_outbox_agent_status ON outbox(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_state_workspace ON agent_state(workspace_id);
`;

function normalizeProjectMode(value: unknown): ProjectExperimentMode {
  return value === 'on' || value === 'off' ? value : 'auto';
}

function mapProject(row: ProjectRow): ProjectRecord {
  return {
    projectRoot: row.project_root,
    orxProjectId: row.orx_project_id,
    experimentMode: normalizeProjectMode(row.experiment_mode),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapExperiment(row: ExperimentRow): ExperimentRecord {
  return {
    id: row.id,
    orxExperimentId: row.orx_experiment_id,
    orxProjectId: row.orx_project_id,
    projectRoot: row.project_root,
    workspaceId: row.workspace_id,
    parentExperimentId: row.parent_experiment_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    runCommand: row.run_command,
    branchName: row.branch_name,
    gitRef: row.git_ref,
    createdByAgentId: row.created_by_agent_id,
    archived: toBool(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    orxRunId: row.orx_run_id,
    experimentId: row.experiment_id,
    projectRoot: row.project_root,
    workspaceId: row.workspace_id,
    launchedByAgentId: row.launched_by_agent_id,
    phase: row.phase as RunPhase,
    contact: parseJson<RunContact>(row.contact_json),
    backendKind: row.backend_kind,
    backendLabel: row.backend_label,
    host: row.host,
    command: row.command,
    commitSha: row.commit_sha,
    snapshotPath: row.snapshot_path,
    snapshotSha256: row.snapshot_sha256,
    exitCode: row.exit_code,
    cancelling: toBool(row.cancelling),
    cancelReason: row.cancel_reason,
    waitingReason: row.waiting_reason,
    cancelError: row.cancel_error,
    lostReason: row.lost_reason,
    resultMarkdown: row.result_markdown,
    metrics: parseJson<MetricPoint[]>(row.metrics_json),
    flags: parseJson<FlagSummary[]>(row.flags_json),
    createdAt: row.created_at,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  };
}

function mapOutbox(row: OutboxRow): OutboxRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    dedupeKey: row.dedupe_key,
    kind: row.kind as OutboxNoticeKind,
    payload: parseJson<unknown>(row.payload_json),
    status: row.status as OutboxStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}

function mapAgentState(row: AgentStateRow): AgentStateRecord {
  return {
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    busy: toBool(row.busy),
    archived: toBool(row.archived),
    stoppedByUser: toBool(row.stopped_by_user),
    updatedAt: row.updated_at,
  };
}

function emptyScopeResult(): {
  experiments: ExperimentRecord[];
  runs: RunRecord[];
  activeCounts: ActiveCounts;
} {
  return {
    experiments: [],
    runs: [],
    activeCounts: { running: 0, flagged: 0, total: 0 },
  };
}

export class ExperimentStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string = resolveDefaultDbPath()) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // In-memory databases and some filesystems do not support WAL; fall back silently.
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrateSchema();
  }

  private migrateSchema(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(projects)')
      .all() as unknown as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'experiment_mode')) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN experiment_mode TEXT NOT NULL DEFAULT 'auto';",
      );
    }
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  upsertProject(projectRoot: string, orxProjectId: string | null = null): ProjectRecord {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO projects (project_root, orx_project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_root) DO UPDATE SET
           orx_project_id = COALESCE(excluded.orx_project_id, projects.orx_project_id),
           updated_at = excluded.updated_at`,
      )
      .run(projectRoot, orxProjectId, ts, ts);
    return this.getProjectByRoot(projectRoot)!;
  }

  getProjectByRoot(projectRoot: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE project_root = ?')
      .get(projectRoot) as unknown as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  getProjectByOrxId(orxProjectId: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE orx_project_id = ?')
      .get(orxProjectId) as unknown as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  getProjectMode(projectRoot: string): ProjectExperimentMode {
    return this.getProjectByRoot(projectRoot)?.experimentMode ?? 'auto';
  }

  setProjectMode(projectRoot: string, mode: ProjectExperimentMode): ProjectRecord {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO projects (project_root, orx_project_id, experiment_mode, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?)
         ON CONFLICT(project_root) DO UPDATE SET
           experiment_mode = excluded.experiment_mode,
           updated_at = excluded.updated_at`,
      )
      .run(projectRoot, mode, ts, ts);
    return this.getProjectByRoot(projectRoot)!;
  }

  hasExperimentsForProject(projectRoot: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM experiments WHERE project_root = ? LIMIT 1')
      .get(projectRoot) as unknown as { found?: number } | undefined;
    return row?.found === 1;
  }

  // ---------------------------------------------------------------------------
  // Experiments
  // ---------------------------------------------------------------------------

  createExperiment(input: CreateExperimentInput): ExperimentRecord {
    const ts = now();
    const id = input.id ?? randomId('exp');
    const slug = input.slug ?? generateSlug(input.title);
    this.db
      .prepare(
        `INSERT INTO experiments (
           id, orx_experiment_id, orx_project_id, project_root, workspace_id,
           parent_experiment_id, slug, title, description, run_command,
           branch_name, git_ref, created_by_agent_id, archived, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        nullable(input.orxExperimentId),
        nullable(input.orxProjectId),
        input.projectRoot,
        nullable(input.workspaceId),
        nullable(input.parentExperimentId),
        slug,
        input.title,
        nullable(input.description),
        input.runCommand,
        nullable(input.branchName),
        nullable(input.gitRef),
        nullable(input.createdByAgentId),
        input.archived ? 1 : 0,
        input.createdAt ?? ts,
        input.updatedAt ?? ts,
      );
    return this.getExperiment(id)!;
  }

  getExperiment(id: string): ExperimentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM experiments WHERE id = ?')
      .get(id) as unknown as ExperimentRow | undefined;
    return row ? mapExperiment(row) : null;
  }

  getExperimentByOrxId(orxExperimentId: string): ExperimentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM experiments WHERE orx_experiment_id = ?')
      .get(orxExperimentId) as unknown as ExperimentRow | undefined;
    return row ? mapExperiment(row) : null;
  }

  updateExperiment(id: string, patch: UpdateExperimentPatch): ExperimentRecord | null {
    const sets: string[] = [];
    const params: SqlParam[] = [];
    const add = (column: string, value: SqlParam): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };

    if (patch.orxExperimentId !== undefined) add('orx_experiment_id', patch.orxExperimentId);
    if (patch.orxProjectId !== undefined) add('orx_project_id', patch.orxProjectId);
    if (patch.projectRoot !== undefined) add('project_root', patch.projectRoot);
    if (patch.workspaceId !== undefined) add('workspace_id', patch.workspaceId);
    if (patch.parentExperimentId !== undefined) add('parent_experiment_id', patch.parentExperimentId);
    if (patch.slug !== undefined) add('slug', patch.slug);
    if (patch.title !== undefined) add('title', patch.title);
    if (patch.description !== undefined) add('description', patch.description);
    if (patch.runCommand !== undefined) add('run_command', patch.runCommand);
    if (patch.branchName !== undefined) add('branch_name', patch.branchName);
    if (patch.gitRef !== undefined) add('git_ref', patch.gitRef);
    if (patch.createdByAgentId !== undefined) add('created_by_agent_id', patch.createdByAgentId);
    if (patch.archived !== undefined) add('archived', patch.archived ? 1 : 0);
    add('updated_at', patch.updatedAt ?? now());
    params.push(id);

    this.db.prepare(`UPDATE experiments SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getExperiment(id);
  }

  setExperimentArchived(id: string, archived: boolean): ExperimentRecord | null {
    return this.updateExperiment(id, { archived, updatedAt: now() });
  }

  /**
   * Idempotently import or refresh an experiment discovered in OpenResearch
   * while preserving Paseo-owned attribution (`workspaceId`, `createdByAgentId`,
   * `gitRef`).
   */
  upsertExperimentFromBackend(input: UpsertBackendExperimentInput): ExperimentRecord {
    return this.tx(() => {
      const existing = this.getExperimentByOrxId(input.orxExperimentId);
      if (existing) {
        return (
          this.updateExperiment(existing.id, {
            orxProjectId: input.orxProjectId,
            projectRoot: existing.projectRoot || input.projectRoot,
            parentExperimentId: input.parentExperimentId ?? existing.parentExperimentId,
            slug: input.slug || existing.slug,
            title: input.title || existing.title,
            description: input.description ?? existing.description,
            runCommand: input.runCommand || existing.runCommand,
            branchName: input.branchName ?? existing.branchName,
            archived: input.archived ?? existing.archived,
            updatedAt: Math.max(existing.updatedAt, input.updatedAt ?? now()),
          }) ?? existing
        );
      }
      return this.createExperiment({
        orxExperimentId: input.orxExperimentId,
        orxProjectId: input.orxProjectId,
        projectRoot: input.projectRoot,
        workspaceId: null,
        parentExperimentId: input.parentExperimentId ?? null,
        slug: input.slug,
        title: input.title,
        description: input.description ?? null,
        runCommand: input.runCommand,
        branchName: input.branchName ?? null,
        gitRef: null,
        createdByAgentId: null,
        archived: input.archived ?? false,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Runs
  // ---------------------------------------------------------------------------

  private insertSubscription(runId: string, agentId: string, createdAt: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO run_subscriptions (run_id, agent_id, created_at, read_terminal_at)
         VALUES (?, ?, ?, NULL)`,
      )
      .run(runId, agentId, createdAt);
  }

  private phaseRank(phase: RunPhase): number {
    switch (phase) {
      case 'submitting':
        return 0;
      case 'starting':
        return 1;
      case 'running':
        return 2;
      default:
        return 3;
    }
  }

  createRun(input: CreateRunInput): RunRecord {
    const ts = now();
    const id = input.id ?? randomId('run');
    const createdAt = input.createdAt ?? ts;
    const updatedAt = input.updatedAt ?? ts;
    const contact = input.contact ?? { type: 'live' as const };
    const backendKind = input.backendKind ?? 'local';
    const backendLabel = input.backendLabel ?? backendKind;
    const incomingPhase: RunPhase = input.phase ?? 'submitting';

    return this.tx(() => {
      const existing = input.orxRunId ? this.getRunByOrxId(input.orxRunId) : null;
      if (existing) {
        const keepExistingRuntime =
          this.phaseRank(existing.phase) > this.phaseRank(incomingPhase) ||
          (this.phaseRank(existing.phase) === this.phaseRank(incomingPhase) &&
            existing.updatedAt >= updatedAt);
        const workspaceId = input.workspaceId ?? existing.workspaceId ?? null;
        const launchedByAgentId = input.launchedByAgentId ?? existing.launchedByAgentId ?? null;
        const commitSha = input.commitSha ?? existing.commitSha ?? null;
        const snapshotPath = input.snapshotPath ?? existing.snapshotPath ?? null;
        const snapshotSha256 = input.snapshotSha256 ?? existing.snapshotSha256 ?? null;
        const host = existing.host ?? nullable(input.host);
        const command = existing.command || input.command;

        this.db
          .prepare(
            `UPDATE runs SET
               experiment_id = ?, project_root = ?, workspace_id = ?, launched_by_agent_id = ?,
               phase = ?, contact_json = ?, backend_kind = ?, backend_label = ?, host = ?,
               command = ?, commit_sha = ?, snapshot_path = ?, snapshot_sha256 = ?,
               exit_code = ?, cancelling = ?, cancel_reason = ?, waiting_reason = ?,
               cancel_error = ?, lost_reason = ?, result_markdown = ?, metrics_json = ?,
               flags_json = ?, created_at = ?, started_at = ?, updated_at = ?, ended_at = ?
             WHERE id = ?`,
          )
          .run(
            input.experimentId || existing.experimentId,
            input.projectRoot || existing.projectRoot,
            workspaceId,
            launchedByAgentId,
            keepExistingRuntime ? existing.phase : incomingPhase,
            JSON.stringify(keepExistingRuntime ? existing.contact : contact),
            keepExistingRuntime ? existing.backendKind : backendKind,
            keepExistingRuntime ? existing.backendLabel : backendLabel,
            host,
            command,
            commitSha,
            snapshotPath,
            snapshotSha256,
            keepExistingRuntime ? nullable(existing.exitCode) : nullable(input.exitCode),
            (keepExistingRuntime ? existing.cancelling : Boolean(input.cancelling)) ? 1 : 0,
            keepExistingRuntime ? nullable(existing.cancelReason) : nullable(input.cancelReason),
            keepExistingRuntime ? nullable(existing.waitingReason) : nullable(input.waitingReason),
            keepExistingRuntime ? nullable(existing.cancelError) : nullable(input.cancelError),
            keepExistingRuntime ? nullable(existing.lostReason) : nullable(input.lostReason),
            keepExistingRuntime ? nullable(existing.resultMarkdown) : nullable(input.resultMarkdown),
            JSON.stringify(keepExistingRuntime ? existing.metrics : (input.metrics ?? [])),
            JSON.stringify(keepExistingRuntime ? existing.flags : (input.flags ?? [])),
            Math.min(existing.createdAt, createdAt),
            keepExistingRuntime ? nullable(existing.startedAt) : nullable(input.startedAt),
            Math.max(existing.updatedAt, updatedAt),
            keepExistingRuntime ? nullable(existing.endedAt) : nullable(input.endedAt),
            existing.id,
          );
        if (launchedByAgentId) {
          this.insertSubscription(existing.id, launchedByAgentId, existing.createdAt);
        }
        return this.getRun(existing.id)!;
      }

      this.db
        .prepare(
          `INSERT INTO runs (
             id, orx_run_id, experiment_id, project_root, workspace_id, launched_by_agent_id,
             phase, contact_json, backend_kind, backend_label, host, command, commit_sha,
             snapshot_path, snapshot_sha256, exit_code, cancelling, cancel_reason,
             waiting_reason, cancel_error, lost_reason, result_markdown, metrics_json,
             flags_json, created_at, started_at, updated_at, ended_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          nullable(input.orxRunId),
          input.experimentId,
          input.projectRoot,
          nullable(input.workspaceId),
          nullable(input.launchedByAgentId),
          incomingPhase,
          JSON.stringify(contact),
          backendKind,
          backendLabel,
          nullable(input.host),
          input.command,
          nullable(input.commitSha),
          nullable(input.snapshotPath),
          nullable(input.snapshotSha256),
          nullable(input.exitCode),
          input.cancelling ? 1 : 0,
          nullable(input.cancelReason),
          nullable(input.waitingReason),
          nullable(input.cancelError),
          nullable(input.lostReason),
          nullable(input.resultMarkdown),
          JSON.stringify(input.metrics ?? []),
          JSON.stringify(input.flags ?? []),
          createdAt,
          nullable(input.startedAt),
          updatedAt,
          nullable(input.endedAt),
        );
      if (input.launchedByAgentId) {
        this.insertSubscription(id, input.launchedByAgentId, createdAt);
      }
      return this.getRun(id)!;
    });
  }

  upsertRunFromBackend(snapshot: BackendRunSnapshot, extras: UpsertRunExtras = {}): RunRecord {
    const existing = this.getRunByOrxId(snapshot.orxRunId);
    if (existing) {
      const existingRank = this.phaseRank(existing.phase);
      const incomingRank = this.phaseRank(snapshot.phase);
      const isStalePhaseRegression =
        incomingRank < existingRank && snapshot.updatedAt <= existing.updatedAt;
      const isStaleSamePhase =
        incomingRank === existingRank && snapshot.updatedAt < existing.updatedAt;
      if (isStalePhaseRegression || isStaleSamePhase) {
        return existing;
      }
      const experimentId = extras.experimentId ?? existing.experimentId;
      const projectRoot = extras.projectRoot ?? existing.projectRoot;
      const workspaceId = extras.workspaceId !== undefined ? extras.workspaceId : (existing.workspaceId ?? null);
      const launchedByAgentId =
        extras.launchedByAgentId !== undefined ? extras.launchedByAgentId : (existing.launchedByAgentId ?? null);
      const snapshotPath = extras.snapshotPath !== undefined ? extras.snapshotPath : (existing.snapshotPath ?? null);
      const snapshotSha256 =
        extras.snapshotSha256 !== undefined ? extras.snapshotSha256 : (existing.snapshotSha256 ?? null);
      const commitSha = snapshot.commitSha ?? existing.commitSha ?? null;

      return this.tx(() => {
        this.db
          .prepare(
            `UPDATE runs SET
               orx_run_id = ?, experiment_id = ?, project_root = ?, workspace_id = ?,
               launched_by_agent_id = ?, phase = ?, contact_json = ?, backend_kind = ?,
               backend_label = ?, host = ?, command = ?, commit_sha = ?, snapshot_path = ?,
               snapshot_sha256 = ?, exit_code = ?, cancelling = ?, cancel_reason = ?,
               waiting_reason = ?, cancel_error = ?, lost_reason = ?, result_markdown = ?,
               metrics_json = ?, flags_json = ?, created_at = ?, started_at = ?,
               updated_at = ?, ended_at = ?
             WHERE id = ?`,
          )
          .run(
            snapshot.orxRunId,
            experimentId,
            projectRoot,
            workspaceId,
            launchedByAgentId,
            snapshot.phase,
            JSON.stringify(snapshot.contact),
            snapshot.backendKind,
            snapshot.backendLabel,
            snapshot.host,
            snapshot.command,
            commitSha,
            snapshotPath,
            snapshotSha256,
            snapshot.exitCode,
            snapshot.cancelling ? 1 : 0,
            snapshot.cancelReason,
            snapshot.waitingReason,
            snapshot.cancelError,
            snapshot.lostReason,
            snapshot.resultMarkdown,
            JSON.stringify(snapshot.metrics ?? []),
            JSON.stringify(snapshot.flags ?? []),
            snapshot.createdAt,
            snapshot.startedAt,
            snapshot.updatedAt,
            snapshot.endedAt,
            existing.id,
          );
        if (launchedByAgentId) {
          this.insertSubscription(existing.id, launchedByAgentId, existing.createdAt);
        }
        return this.getRun(existing.id)!;
      });
    }

    const experiment = extras.experimentId
      ? this.getExperiment(extras.experimentId)
      : this.getExperimentByOrxId(snapshot.orxExperimentId);
    if (!experiment) {
      throw new Error(`Cannot upsert run ${snapshot.orxRunId}: unknown experiment ${snapshot.orxExperimentId}`);
    }

    return this.createRun({
      id: extras.id,
      orxRunId: snapshot.orxRunId,
      experimentId: experiment.id,
      projectRoot: extras.projectRoot ?? experiment.projectRoot,
      workspaceId: extras.workspaceId !== undefined ? extras.workspaceId : (experiment.workspaceId ?? null),
      launchedByAgentId: extras.launchedByAgentId ?? null,
      phase: snapshot.phase,
      contact: snapshot.contact,
      backendKind: snapshot.backendKind,
      backendLabel: snapshot.backendLabel,
      host: snapshot.host,
      command: snapshot.command,
      commitSha: snapshot.commitSha,
      snapshotPath: extras.snapshotPath ?? null,
      snapshotSha256: extras.snapshotSha256 ?? null,
      exitCode: snapshot.exitCode,
      cancelling: snapshot.cancelling,
      cancelReason: snapshot.cancelReason,
      waitingReason: snapshot.waitingReason,
      cancelError: snapshot.cancelError,
      lostReason: snapshot.lostReason,
      resultMarkdown: snapshot.resultMarkdown,
      metrics: snapshot.metrics,
      flags: snapshot.flags,
      createdAt: snapshot.createdAt,
      startedAt: snapshot.startedAt,
      updatedAt: snapshot.updatedAt,
      endedAt: snapshot.endedAt,
    });
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  getRunByOrxId(orxRunId: string): RunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE orx_run_id = ?')
      .get(orxRunId) as unknown as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listActiveRuns(): RunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE phase NOT IN ('done', 'failed', 'cancelled', 'lost')
         ORDER BY updated_at DESC`,
      )
      .all() as unknown as RunRow[];
    return rows.map(mapRun);
  }

  /**
   * Find subscribed runs that have already reached a terminal phase without either
   * being read by the subscriber or having any terminal notice recorded in the outbox.
   * Used to recover from crashes, reloads, or legacy sync paths that updated `runs`
   * before enqueueing the wakeup notice.
   */
  listUnnotifiedTerminalSubscriptions(): Array<{ run: RunRecord; agentId: string }> {
    const rows = this.db
      .prepare(
        `SELECT r.*, s.agent_id AS subscriber_agent_id
         FROM run_subscriptions s
         JOIN runs r ON r.id = s.run_id
         LEFT JOIN agent_state a ON a.agent_id = s.agent_id
         WHERE r.phase IN ('done', 'failed', 'cancelled', 'lost')
           AND s.read_terminal_at IS NULL
           AND COALESCE(a.archived, 0) = 0
           AND COALESCE(a.stopped_by_user, 0) = 0
           AND NOT EXISTS (
             SELECT 1 FROM outbox o
             WHERE o.run_id = s.run_id
               AND o.agent_id = s.agent_id
               AND o.kind = 'terminal'
           )
         ORDER BY COALESCE(r.ended_at, r.updated_at) ASC, s.created_at ASC, s.agent_id ASC`,
      )
      .all() as unknown as Array<RunRow & { subscriber_agent_id: string }>;
    return rows.map((row) => ({
      run: mapRun(row),
      agentId: row.subscriber_agent_id,
    }));
  }

  subscribeAgentToRun(runId: string, agentId: string): void {
    this.insertSubscription(runId, agentId, now());
  }

  getRunSubscribers(runId: string): string[] {
    const rows = this.db
      .prepare('SELECT agent_id FROM run_subscriptions WHERE run_id = ? ORDER BY created_at ASC, agent_id ASC')
      .all(runId) as unknown as Array<{ agent_id: string }>;
    return rows.map((row) => row.agent_id);
  }

  markRunReadByAgent(runId: string, agentId: string): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO run_subscriptions (run_id, agent_id, created_at, read_terminal_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, agent_id) DO UPDATE SET read_terminal_at = excluded.read_terminal_at`,
      )
      .run(runId, agentId, ts, ts);

    const run = this.getRun(runId);
    if (run && isTerminalPhase(run.phase)) {
      this.retireTerminalForRunAndAgent(runId, agentId);
    }
  }

  // ---------------------------------------------------------------------------
  // Scope queries, summaries, search
  // ---------------------------------------------------------------------------

  listByScope(input: ListByScopeInput): {
    experiments: ExperimentRecord[];
    runs: RunRecord[];
    activeCounts: ActiveCounts;
  } {
    const includeArchived = input.includeArchived ?? false;
    let experimentRows: ExperimentRow[] = [];
    let runRows: RunRow[] = [];

    if (input.scope === 'agent') {
      const agentId = input.agentId;
      if (!agentId) return emptyScopeResult();

      experimentRows = this.db
        .prepare(
          `SELECT DISTINCT e.*
           FROM experiments e
           LEFT JOIN runs r ON r.experiment_id = e.id
           LEFT JOIN run_subscriptions s ON s.run_id = r.id
           WHERE (e.created_by_agent_id = ? OR r.launched_by_agent_id = ? OR s.agent_id = ?)
           ${includeArchived ? '' : 'AND e.archived = 0'}
           ORDER BY e.updated_at DESC`,
        )
        .all(agentId, agentId, agentId) as unknown as ExperimentRow[];

      const experimentIds = experimentRows.map((row) => row.id);
      const placeholders = experimentIds.map(() => '?').join(', ');
      runRows = this.db
        .prepare(
          `SELECT DISTINCT r.*
           FROM runs r
           WHERE (${experimentIds.length > 0 ? `r.experiment_id IN (${placeholders})` : '0'}
                  OR r.launched_by_agent_id = ?)
           ORDER BY r.updated_at DESC`,
        )
        .all(...experimentIds, agentId) as unknown as RunRow[];
    } else if (input.scope === 'workspace') {
      const workspaceId = input.workspaceId;
      if (!workspaceId) return emptyScopeResult();
      const projectRoot = input.projectRoot;

      if (projectRoot) {
        experimentRows = this.db
          .prepare(
            `SELECT * FROM experiments
             WHERE (workspace_id = ? OR (workspace_id IS NULL AND project_root = ?))
               ${includeArchived ? '' : 'AND archived = 0'}
             ORDER BY updated_at DESC`,
          )
          .all(workspaceId, projectRoot) as unknown as ExperimentRow[];

        const experimentIds = experimentRows.map((row) => row.id);
        const placeholders = experimentIds.map(() => '?').join(', ');
        runRows = this.db
          .prepare(
            `SELECT DISTINCT * FROM runs
             WHERE (${experimentIds.length > 0 ? `experiment_id IN (${placeholders})` : '0'}
                    OR workspace_id = ?
                    OR (workspace_id IS NULL AND project_root = ?))
             ORDER BY updated_at DESC`,
          )
          .all(...experimentIds, workspaceId, projectRoot) as unknown as RunRow[];
      } else {
        experimentRows = this.db
          .prepare(
            `SELECT * FROM experiments
             WHERE workspace_id = ? ${includeArchived ? '' : 'AND archived = 0'}
             ORDER BY updated_at DESC`,
          )
          .all(workspaceId) as unknown as ExperimentRow[];

        const experimentIds = experimentRows.map((row) => row.id);
        const placeholders = experimentIds.map(() => '?').join(', ');
        runRows = this.db
          .prepare(
            `SELECT DISTINCT * FROM runs
             WHERE (${experimentIds.length > 0 ? `experiment_id IN (${placeholders})` : '0'}
                    OR workspace_id = ?)
             ORDER BY updated_at DESC`,
          )
          .all(...experimentIds, workspaceId) as unknown as RunRow[];
      }
    } else {
      const projectRoot = input.projectRoot;
      if (!projectRoot) return emptyScopeResult();

      experimentRows = this.db
        .prepare(
          `SELECT * FROM experiments
           WHERE project_root = ? ${includeArchived ? '' : 'AND archived = 0'}
           ORDER BY updated_at DESC`,
        )
        .all(projectRoot) as unknown as ExperimentRow[];

      const experimentIds = experimentRows.map((row) => row.id);
      const placeholders = experimentIds.map(() => '?').join(', ');
      runRows = this.db
        .prepare(
          `SELECT DISTINCT * FROM runs
           WHERE (${experimentIds.length > 0 ? `experiment_id IN (${placeholders})` : '0'}
                  OR project_root = ?)
           ORDER BY updated_at DESC`,
        )
        .all(...experimentIds, projectRoot) as unknown as RunRow[];
    }

    let experiments = experimentRows.map(mapExperiment);
    let runs = runRows.map(mapRun);

    if (!includeArchived) {
      const archivedRows = this.db
        .prepare('SELECT id FROM experiments WHERE archived = 1')
        .all() as unknown as Array<{ id: string }>;
      const archivedIds = new Set(archivedRows.map((row) => row.id));
      experiments = experiments.filter((experiment) => !experiment.archived);
      runs = runs.filter((run) => !archivedIds.has(run.experimentId));
    }

    const activeExperimentIds = new Set(
      runs.filter((run) => !isTerminalPhase(run.phase)).map((run) => run.experimentId),
    );

    experiments.sort((a, b) => {
      const aActive = activeExperimentIds.has(a.id) ? 1 : 0;
      const bActive = activeExperimentIds.has(b.id) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt - a.updatedAt;
    });

    runs.sort((a, b) => {
      const aActive = isTerminalPhase(a.phase) ? 0 : 1;
      const bActive = isTerminalPhase(b.phase) ? 0 : 1;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt - a.updatedAt;
    });

    const activeCounts: ActiveCounts = {
      running: runs.filter((run) => !isTerminalPhase(run.phase)).length,
      flagged: runs.filter((run) => run.flags.some((flag) => !flag.settled)).length,
      total: runs.length,
    };

    return { experiments, runs, activeCounts };
  }

  getAgentSummary(agentId: string): AgentSummary {
    const result = this.listByScope({ scope: 'agent', agentId, includeArchived: false });
    let latestRun: RunRecord | null = null;
    for (const run of result.runs) {
      if (!latestRun || run.updatedAt > latestRun.updatedAt) latestRun = run;
    }
    return { counts: result.activeCounts, latestRun };
  }

  getWorkspaceSummary(workspaceId: string, projectRoot?: string): WorkspaceSummary {
    const result = this.listByScope({
      scope: projectRoot ? 'project' : 'workspace',
      workspaceId,
      projectRoot,
      includeArchived: false,
    });
    const counts: ActiveCounts = projectRoot
      ? {
          running: result.runs.filter(
            (run) =>
              (run.workspaceId === workspaceId || run.workspaceId === null) &&
              !isTerminalPhase(run.phase),
          ).length,
          flagged: result.runs.filter(
            (run) =>
              (run.workspaceId === workspaceId || run.workspaceId === null) &&
              run.flags.some((flag) => !flag.settled),
          ).length,
          total: result.runs.filter(
            (run) => run.workspaceId === workspaceId || run.workspaceId === null,
          ).length,
        }
      : result.activeCounts;
    return { counts };
  }

  getExperimentsOverview(): ExperimentsOverview {
    const projectRows = this.db
      .prepare('SELECT * FROM projects')
      .all() as unknown as ProjectRow[];
    const experimentRows = this.db
      .prepare('SELECT * FROM experiments WHERE archived = 0 ORDER BY updated_at DESC')
      .all() as unknown as ExperimentRow[];
    const runRows = this.db
      .prepare('SELECT * FROM runs ORDER BY updated_at DESC')
      .all() as unknown as RunRow[];

    const projectsByRoot = new Map<string, ProjectRecord>();
    for (const row of projectRows) {
      const record = mapProject(row);
      projectsByRoot.set(record.projectRoot, record);
    }

    const experiments = experimentRows.map(mapExperiment);
    const experimentById = new Map<string, ExperimentRecord>();
    const experimentsByRoot = new Map<string, ExperimentRecord[]>();
    for (const experiment of experiments) {
      experimentById.set(experiment.id, experiment);
      const bucket = experimentsByRoot.get(experiment.projectRoot);
      if (bucket) bucket.push(experiment);
      else experimentsByRoot.set(experiment.projectRoot, [experiment]);
    }

    const runs = runRows.map(mapRun);
    const runsByRoot = new Map<string, RunRecord[]>();
    const activeRuns: OverviewActiveRun[] = [];
    for (const run of runs) {
      const exp = experimentById.get(run.experimentId);
      const root = exp?.projectRoot ?? run.projectRoot;
      const bucket = runsByRoot.get(root);
      if (bucket) bucket.push(run);
      else runsByRoot.set(root, [run]);

      const isActive = !isTerminalPhase(run.phase);
      const hasOpenFlag = run.flags.some((flag) => !flag.settled);
      if (isActive || hasOpenFlag) {
        activeRuns.push({
          run,
          experimentTitle: exp?.title ?? run.experimentId,
          projectName: path.basename(root) || root,
        });
      }
    }

    activeRuns.sort((left, right) => {
      const leftRunning = isTerminalPhase(left.run.phase) ? 0 : 1;
      const rightRunning = isTerminalPhase(right.run.phase) ? 0 : 1;
      if (leftRunning !== rightRunning) return rightRunning - leftRunning;
      return right.run.updatedAt - left.run.updatedAt;
    });

    const roots = new Set<string>([
      ...projectsByRoot.keys(),
      ...experimentsByRoot.keys(),
      ...runsByRoot.keys(),
    ]);

    const projects: ProjectOverviewSummary[] = [];
    for (const projectRoot of roots) {
      const meta = projectsByRoot.get(projectRoot);
      const mode: ProjectExperimentMode = meta?.experimentMode ?? 'auto';
      const projectExps = experimentsByRoot.get(projectRoot) ?? [];
      const projectRuns = runsByRoot.get(projectRoot) ?? [];
      const orxProjectId = meta?.orxProjectId ?? null;

      // Skip quiet everyday repositories that have no experiment signals.
      if (projectExps.length === 0 && projectRuns.length === 0 && mode !== 'on' && !orxProjectId) {
        continue;
      }

      const workspaceIdSet = new Set<string>();
      for (const exp of projectExps) {
        if (exp.workspaceId) workspaceIdSet.add(exp.workspaceId);
      }
      for (const run of projectRuns) {
        if (run.workspaceId) workspaceIdSet.add(run.workspaceId);
      }

      const runningCount = projectRuns.filter((run) => !isTerminalPhase(run.phase)).length;
      const flaggedCount = projectRuns.filter((run) =>
        run.flags.some((flag) => !flag.settled),
      ).length;
      const latestRun = projectRuns[0] ?? null;
      const latestExperiment =
        (latestRun ? experimentById.get(latestRun.experimentId) : null) ?? projectExps[0] ?? null;
      const lastActivityAt = Math.max(
        latestRun?.updatedAt ?? 0,
        projectExps[0]?.updatedAt ?? 0,
        meta?.updatedAt ?? 0,
      );

      projects.push({
        projectRoot,
        name: path.basename(projectRoot) || projectRoot,
        mode,
        orxProjectId,
        experimentCount: projectExps.length,
        runningCount,
        flaggedCount,
        totalRuns: projectRuns.length,
        latestRun,
        latestExperimentTitle: latestExperiment?.title ?? null,
        lastActivityAt,
        workspaceIds: [...workspaceIdSet],
      });
    }

    projects.sort((left, right) => {
      const leftHot = left.runningCount + left.flaggedCount > 0 ? 1 : 0;
      const rightHot = right.runningCount + right.flaggedCount > 0 ? 1 : 0;
      if (leftHot !== rightHot) return rightHot - leftHot;
      if (left.runningCount !== right.runningCount) return right.runningCount - left.runningCount;
      const leftHasWork = left.experimentCount + left.totalRuns > 0 ? 1 : 0;
      const rightHasWork = right.experimentCount + right.totalRuns > 0 ? 1 : 0;
      if (leftHasWork !== rightHasWork) return rightHasWork - leftHasWork;
      return right.lastActivityAt - left.lastActivityAt;
    });

    return { activeRuns, projects };
  }

  searchRuns(query: string, limit = 20): RunRecord[] {
    const needle = `%${query.toLowerCase()}%`;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
    const rows = this.db
      .prepare(
        `SELECT r.*
         FROM runs r
         JOIN experiments e ON e.id = r.experiment_id
         WHERE lower(r.id) LIKE ?
            OR lower(e.title) LIKE ?
            OR lower(r.phase) LIKE ?
            OR lower(COALESCE(r.host, '')) LIKE ?
            OR lower(r.command) LIKE ?
         ORDER BY r.updated_at DESC
         LIMIT ?`,
      )
      .all(needle, needle, needle, needle, needle, safeLimit) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  // ---------------------------------------------------------------------------
  // Transactional outbox
  // ---------------------------------------------------------------------------

  enqueueNotice(input: EnqueueNoticeInput): { inserted: boolean; id?: number } {
    const state = this.getAgentState(input.agentId);
    if (state?.archived) {
      return { inserted: false };
    }

    if (input.kind === 'terminal') {
      const run = this.getRun(input.runId);
      const subscription = this.db
        .prepare('SELECT read_terminal_at FROM run_subscriptions WHERE run_id = ? AND agent_id = ?')
        .get(input.runId, input.agentId) as unknown as { read_terminal_at: number | null } | undefined;
      if (
        run &&
        isTerminalPhase(run.phase) &&
        subscription &&
        subscription.read_terminal_at !== null &&
        subscription.read_terminal_at !== undefined
      ) {
        this.retireTerminalForRunAndAgent(input.runId, input.agentId);
        return { inserted: false };
      }
    }

    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox (
           run_id, agent_id, dedupe_key, kind, payload_json, status, attempts, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(
        input.runId,
        input.agentId,
        input.dedupeKey,
        input.kind,
        JSON.stringify(input.payload ?? null),
        now(),
      );

    const changes = Number(result.changes);
    if (changes === 0) {
      const existing = this.db
        .prepare('SELECT id FROM outbox WHERE run_id = ? AND agent_id = ? AND dedupe_key = ?')
        .get(input.runId, input.agentId, input.dedupeKey) as unknown as { id: number } | undefined;
      return { inserted: false, id: existing?.id };
    }
    return { inserted: true, id: Number(result.lastInsertRowid) };
  }

  listPendingOutboxForAgent(agentId: string): OutboxRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE agent_id = ? AND status = 'pending'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(agentId) as unknown as OutboxRow[];
    return rows.map(mapOutbox);
  }

  listAgentsWithPendingOutbox(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT agent_id FROM outbox WHERE status = 'pending' ORDER BY agent_id ASC`)
      .all() as unknown as Array<{ agent_id: string }>;
    return rows.map((row) => row.agent_id);
  }

  listRunIdsWithPendingOutbox(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT run_id FROM outbox WHERE status = 'pending' ORDER BY run_id ASC`)
      .all() as unknown as Array<{ run_id: string }>;
    return rows.map((row) => row.run_id);
  }

  markOutboxSent(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .prepare(
        `UPDATE outbox
         SET status = 'sent', attempts = attempts + 1, last_error = NULL, sent_at = ?
         WHERE id IN (${placeholders})`,
      )
      .run(now(), ...ids);
  }

  markOutboxRetired(ids: number[], reason?: string): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .prepare(`UPDATE outbox SET status = 'retired', last_error = ? WHERE id IN (${placeholders})`)
      .run(reason ?? null, ...ids);
  }

  markOutboxFailed(id: number, error: string): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?`)
      .run(error, id);
  }

  retirePendingForAgent(agentId: string, reason: string): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'retired', last_error = ? WHERE agent_id = ? AND status = 'pending'`)
      .run(reason, agentId);
  }

  retireTerminalForRunAndAgent(runId: string, agentId: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET status = 'retired', last_error = COALESCE(last_error, 'agent read terminal run')
         WHERE run_id = ? AND agent_id = ? AND kind = 'terminal' AND status = 'pending'`,
      )
      .run(runId, agentId);
  }

  // ---------------------------------------------------------------------------
  // Agent busy / liveness state
  // ---------------------------------------------------------------------------

  setAgentBusy(agentId: string, busy: boolean, workspaceId?: string): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO agent_state (agent_id, workspace_id, busy, archived, stopped_by_user, updated_at)
         VALUES (?, ?, ?, 0, 0, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           busy = excluded.busy,
           archived = CASE WHEN excluded.busy = 1 THEN 0 ELSE agent_state.archived END,
           workspace_id = COALESCE(excluded.workspace_id, agent_state.workspace_id),
           updated_at = excluded.updated_at`,
      )
      .run(agentId, nullable(workspaceId), busy ? 1 : 0, ts);
  }

  /**
   * Clear stale `busy = 1` flags left over in SQLite from a previous plugin
   * process lifetime (e.g. a reload/crash that missed `agent.turn.after`),
   * preserving any agents already observed as busy in the current process.
   */
  resetAgentBusyExcept(keepBusyAgentIds: readonly string[] = []): void {
    const ts = now();
    if (keepBusyAgentIds.length === 0) {
      this.db
        .prepare('UPDATE agent_state SET busy = 0, updated_at = ? WHERE busy = 1')
        .run(ts);
      return;
    }
    const placeholders = keepBusyAgentIds.map(() => '?').join(', ');
    this.db
      .prepare(
        `UPDATE agent_state
         SET busy = 0, updated_at = ?
         WHERE busy = 1 AND agent_id NOT IN (${placeholders})`,
      )
      .run(ts, ...keepBusyAgentIds);
  }

  /**
   * Clear any stale `archived` / `stopped_by_user` flags when a previously
   * closed/suspended agent is resumed, opens a new session, or launches/watches a run.
   */
  markAgentActive(agentId: string, workspaceId?: string): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO agent_state (agent_id, workspace_id, busy, archived, stopped_by_user, updated_at)
         VALUES (?, ?, 0, 0, 0, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           archived = 0,
           stopped_by_user = 0,
           workspace_id = COALESCE(excluded.workspace_id, agent_state.workspace_id),
           updated_at = excluded.updated_at`,
      )
      .run(agentId, nullable(workspaceId), ts);
  }

  markAgentArchived(agentId: string): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO agent_state (agent_id, workspace_id, busy, archived, stopped_by_user, updated_at)
         VALUES (?, NULL, 0, 1, 0, ?)
         ON CONFLICT(agent_id) DO UPDATE SET archived = 1, updated_at = excluded.updated_at`,
      )
      .run(agentId, ts);
    this.retirePendingForAgent(agentId, 'agent archived');
  }

  markAgentStoppedByUser(agentId: string, stopped: boolean): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO agent_state (agent_id, workspace_id, busy, archived, stopped_by_user, updated_at)
         VALUES (?, NULL, 0, 0, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           stopped_by_user = excluded.stopped_by_user,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, stopped ? 1 : 0, ts);
    if (stopped) {
      this.retirePendingForAgent(agentId, 'agent stopped by user');
    }
  }

  getAgentState(agentId: string): AgentStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_state WHERE agent_id = ?')
      .get(agentId) as unknown as AgentStateRow | undefined;
    return row ? mapAgentState(row) : null;
  }
}
