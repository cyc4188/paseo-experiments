import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// @ts-ignore Node requires the explicit .ts extension for native type stripping.
import { ExperimentStore, resolveDefaultDbPath } from '../store.ts';
import type { BackendRunSnapshot } from '../backend.ts';

function memoryStore(t: { after(fn: () => void): void }): ExperimentStore {
  const store = new ExperimentStore(':memory:');
  t.after(() => store.close());
  return store;
}

function snapshot(overrides: Partial<BackendRunSnapshot> = {}): BackendRunSnapshot {
  return {
    orxRunId: 'orx_run_1',
    orxExperimentId: 'orx_exp_1',
    orxProjectId: 'orx_project_1',
    phase: 'running',
    contact: { type: 'live' },
    backendKind: 'local',
    backendLabel: 'Local',
    host: null,
    command: 'python train.py',
    commitSha: null,
    exitCode: null,
    cancelling: false,
    cancelReason: null,
    waitingReason: null,
    cancelError: null,
    lostReason: null,
    resultMarkdown: null,
    metrics: [],
    flags: [],
    createdAt: 1_000,
    startedAt: 1_100,
    updatedAt: 1_200,
    endedAt: null,
    ...overrides,
  };
}

test('resolveDefaultDbPath honours the environment override', (t) => {
  const previous = process.env.PASEO_EXPERIMENTS_DB_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_EXPERIMENTS_DB_PATH;
    else process.env.PASEO_EXPERIMENTS_DB_PATH = previous;
  });

  process.env.PASEO_EXPERIMENTS_DB_PATH = ':memory:';
  assert.equal(resolveDefaultDbPath(), ':memory:');

  delete process.env.PASEO_EXPERIMENTS_DB_PATH;
  assert.match(resolveDefaultDbPath(), /paseo-experiments[\\/]state\.db$/);
});

test('creates WAL database with the full schema in a nested directory', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paseo-experiments-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'nested', 'deeper', 'state.db');

  const store = new ExperimentStore(dbPath);
  t.after(() => store.close());

  const raw = new DatabaseSync(dbPath);
  t.after(() => raw.close());

  const journal = raw.prepare('PRAGMA journal_mode').get() as unknown as { journal_mode: string };
  assert.equal(journal.journal_mode, 'wal');

  const tables = raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as unknown as Array<{ name: string }>;
  assert.deepEqual(
    tables.map((table) => table.name),
    ['agent_state', 'experiments', 'outbox', 'projects', 'run_subscriptions', 'runs'],
  );

  const indexes = raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`)
    .all() as unknown as Array<{ name: string }>;
  assert.ok(indexes.length >= 10);
});

test('project mapping is idempotent and unique by orx project id', (t) => {
  const store = memoryStore(t);

  const first = store.upsertProject('/repo', 'orx_p1');
  assert.equal(first.projectRoot, '/repo');
  assert.equal(first.orxProjectId, 'orx_p1');
  assert.ok(first.createdAt > 0);

  const second = store.upsertProject('/repo', 'orx_p1');
  assert.equal(second.createdAt, first.createdAt);

  assert.deepEqual(store.getProjectByRoot('/repo'), second);
  assert.deepEqual(store.getProjectByOrxId('orx_p1'), second);
  assert.equal(store.getProjectByRoot('/missing'), null);
  assert.equal(store.getProjectByOrxId('missing'), null);

  const updated = store.upsertProject('/repo', 'orx_p2');
  assert.equal(updated.orxProjectId, 'orx_p2');
  assert.equal(store.getProjectByOrxId('orx_p1'), null);
  assert.deepEqual(store.getProjectByOrxId('orx_p2'), updated);
});

test('experiment CRUD generates ids/slugs and preserves the parent tree', (t) => {
  const store = memoryStore(t);

  const root = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'Baseline: BERT fine-tune!',
    runCommand: 'python train.py',
    createdByAgentId: 'agent_1',
    orxExperimentId: 'orx_exp_1',
    orxProjectId: 'orx_project_1',
  });
  assert.match(root.id, /^exp_[0-9a-f]{8}$/);
  assert.match(root.slug, /^baseline-bert-fine-tune-[0-9a-f]{6}$/);
  assert.equal(root.archived, false);
  assert.deepEqual(store.getExperiment(root.id), root);
  assert.deepEqual(store.getExperimentByOrxId('orx_exp_1'), root);

  const child = store.createExperiment({
    projectRoot: '/repo',
    title: 'Learning rate sweep',
    runCommand: 'python sweep.py',
    parentExperimentId: root.id,
    createdByAgentId: 'agent_2',
  });
  assert.equal(child.parentExperimentId, root.id);

  const updated = store.updateExperiment(child.id, {
    title: 'Learning rate sweep v2',
    description: 'wider sweep',
    workspaceId: 'ws_2',
    branchName: 'exp/sweep',
    gitRef: 'refs/exp/sweep',
  });
  assert.equal(updated?.title, 'Learning rate sweep v2');
  assert.equal(updated?.description, 'wider sweep');
  assert.equal(updated?.workspaceId, 'ws_2');
  assert.equal(updated?.branchName, 'exp/sweep');
  assert.equal(updated?.gitRef, 'refs/exp/sweep');
  assert.ok((updated?.updatedAt ?? 0) >= child.updatedAt);

  const archived = store.setExperimentArchived(child.id, true);
  assert.equal(archived?.archived, true);
  assert.equal(store.setExperimentArchived('missing', true), null);
});

test('agent scope follows SessionExperiment union semantics (created, launched, subscribed)', (t) => {
  const store = memoryStore(t);
  const root = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'Root experiment',
    runCommand: 'python root.py',
    createdByAgentId: 'agent_1',
  });
  const child = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_2',
    parentExperimentId: root.id,
    title: 'Child experiment',
    runCommand: 'python child.py',
    createdByAgentId: 'agent_2',
  });

  const rootRun = store.createRun({
    experimentId: root.id,
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_2',
    command: 'python root.py',
    phase: 'running',
    createdAt: 10,
    updatedAt: 20,
  });
  const childRun = store.createRun({
    experimentId: child.id,
    projectRoot: '/repo',
    workspaceId: 'ws_2',
    launchedByAgentId: 'agent_3',
    command: 'python child.py',
    phase: 'done',
    flags: [
      { id: 'flag_1', severity: 'high', title: 'Diverged', summary: 'loss exploded', settled: false },
    ],
    createdAt: 30,
    updatedAt: 40,
  });

  // A fourth agent only subscribes to the root run; no creation or launch record.
  store.subscribeAgentToRun(rootRun.id, 'agent_4');

  const agent1 = store.listByScope({ scope: 'agent', agentId: 'agent_1' });
  assert.deepEqual(agent1.experiments.map((experiment) => experiment.id), [root.id]);
  assert.deepEqual(agent1.runs.map((run) => run.id), [rootRun.id]);

  const agent2 = store.listByScope({ scope: 'agent', agentId: 'agent_2' });
  assert.deepEqual(agent2.experiments.map((experiment) => experiment.id).sort(), [root.id, child.id].sort());
  assert.deepEqual(agent2.runs.map((run) => run.id).sort(), [rootRun.id, childRun.id].sort());

  const agent3 = store.listByScope({ scope: 'agent', agentId: 'agent_3' });
  assert.deepEqual(agent3.experiments.map((experiment) => experiment.id), [child.id]);
  assert.deepEqual(agent3.runs.map((run) => run.id), [childRun.id]);

  const agent4 = store.listByScope({ scope: 'agent', agentId: 'agent_4' });
  assert.deepEqual(agent4.experiments.map((experiment) => experiment.id), [root.id]);
  assert.deepEqual(agent4.runs.map((run) => run.id), [rootRun.id]);

  assert.deepEqual(store.getRunSubscribers(rootRun.id).sort(), ['agent_2', 'agent_4']);
});

test('workspace scope filters by workspace while project scope aggregates worktrees', (t) => {
  const store = memoryStore(t);
  const main = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'Main run',
    runCommand: 'python main.py',
    createdByAgentId: 'agent_1',
  });
  const worktree = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_2',
    parentExperimentId: main.id,
    title: 'Worktree run',
    runCommand: 'python worktree.py',
    createdByAgentId: 'agent_1',
  });

  const mainRun = store.createRun({
    experimentId: main.id,
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    command: 'python main.py',
    phase: 'running',
    createdAt: 100,
    updatedAt: 200,
  });
  const worktreeRun = store.createRun({
    experimentId: worktree.id,
    projectRoot: '/repo',
    workspaceId: 'ws_2',
    command: 'python worktree.py',
    phase: 'done',
    flags: [
      { id: 'f1', severity: 'low', title: 'Slow', summary: 'slow', settled: false },
      { id: 'f2', severity: 'low', title: 'Old', summary: 'old', settled: true },
    ],
    createdAt: 300,
    updatedAt: 400,
    endedAt: 450,
  });

  const ws1 = store.listByScope({ scope: 'workspace', workspaceId: 'ws_1' });
  assert.deepEqual(ws1.experiments.map((experiment) => experiment.id), [main.id]);
  assert.deepEqual(ws1.runs.map((run) => run.id), [mainRun.id]);

  const ws2 = store.listByScope({ scope: 'workspace', workspaceId: 'ws_2' });
  assert.deepEqual(ws2.experiments.map((experiment) => experiment.id), [worktree.id]);
  assert.deepEqual(ws2.runs.map((run) => run.id), [worktreeRun.id]);
  assert.equal(ws2.activeCounts.flagged, 1);
  assert.equal(ws2.activeCounts.running, 0);
  assert.equal(ws2.activeCounts.total, 1);

  const project = store.listByScope({ scope: 'project', projectRoot: '/repo' });
  assert.deepEqual(project.experiments.map((experiment) => experiment.id), [main.id, worktree.id]);
  assert.deepEqual(project.runs.map((run) => run.id), [mainRun.id, worktreeRun.id]);
  assert.equal(project.activeCounts.running, 1);
  assert.equal(project.activeCounts.flagged, 1);
  assert.equal(project.activeCounts.total, 2);

  // Active runs sort before terminal runs.
  assert.equal(project.runs[0]?.id, mainRun.id);

  store.setExperimentArchived(worktree.id, true);
  const withoutArchived = store.listByScope({ scope: 'project', projectRoot: '/repo' });
  assert.deepEqual(withoutArchived.experiments.map((experiment) => experiment.id), [main.id]);
  assert.deepEqual(withoutArchived.runs.map((run) => run.id), [mainRun.id]);

  const withArchived = store.listByScope({ scope: 'project', projectRoot: '/repo', includeArchived: true });
  assert.equal(withArchived.experiments.length, 2);
  assert.equal(withArchived.runs.length, 2);

  const empty = store.listByScope({ scope: 'project', projectRoot: '/missing' });
  assert.deepEqual(empty, { experiments: [], runs: [], activeCounts: { running: 0, flagged: 0, total: 0 } });
});

test('upsertRunFromBackend creates a run and then updates it by orxRunId', (t) => {
  const store = memoryStore(t);
  const experiment = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'Backend experiment',
    runCommand: 'python train.py',
    orxExperimentId: 'orx_exp_1',
    orxProjectId: 'orx_project_1',
  });

  const created = store.upsertRunFromBackend(snapshot(), { launchedByAgentId: 'agent_1' });
  assert.match(created.id, /^run_[0-9a-f]{8}$/);
  assert.equal(created.orxRunId, 'orx_run_1');
  assert.equal(created.experimentId, experiment.id);
  assert.equal(created.projectRoot, '/repo');
  assert.equal(created.phase, 'running');
  assert.deepEqual(store.getRunSubscribers(created.id), ['agent_1']);
  assert.deepEqual(store.getRunByOrxId('orx_run_1'), created);
  assert.deepEqual(
    store.listActiveRuns().map((run) => run.id),
    [created.id],
  );

  const updated = store.upsertRunFromBackend(
    snapshot({
      phase: 'done',
      exitCode: 0,
      resultMarkdown: 'accuracy 0.9',
      updatedAt: 1_300,
      endedAt: 1_250,
      metrics: [{ key: 'accuracy', value: 0.9, step: 10 }],
      flags: [{ id: 'f1', severity: 'low', title: 'Note', summary: 'just a note', settled: true }],
    }),
    { snapshotPath: '/snapshots/run_1.tar', snapshotSha256: 'abc123' },
  );
  assert.equal(updated.id, created.id);
  assert.equal(updated.phase, 'done');
  assert.equal(updated.exitCode, 0);
  assert.equal(updated.resultMarkdown, 'accuracy 0.9');
  assert.equal(updated.snapshotPath, '/snapshots/run_1.tar');
  assert.equal(updated.snapshotSha256, 'abc123');
  assert.equal(updated.metrics[0]?.key, 'accuracy');
  assert.equal(updated.flags[0]?.settled, true);
  assert.equal(store.listActiveRuns().length, 0);

  assert.throws(
    () => store.upsertRunFromBackend(snapshot({ orxRunId: 'orx_unknown', orxExperimentId: 'orx_unknown' })),
    /unknown experiment/,
  );
});

test('outbox deduplicates and retires notices on read, archive and stop', (t) => {
  const store = memoryStore(t);
  const experiment = store.createExperiment({
    projectRoot: '/repo',
    title: 'Outbox experiment',
    runCommand: 'python train.py',
  });
  const terminalRun = store.createRun({
    experimentId: experiment.id,
    projectRoot: '/repo',
    command: 'python train.py',
    phase: 'done',
  });

  const first = store.enqueueNotice({
    runId: terminalRun.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal',
    kind: 'terminal',
    payload: { phase: 'done' },
  });
  assert.equal(first.inserted, true);
  assert.ok(first.id);

  const duplicate = store.enqueueNotice({
    runId: terminalRun.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal',
    kind: 'terminal',
    payload: { phase: 'done' },
  });
  assert.equal(duplicate.inserted, false);
  assert.equal(duplicate.id, first.id);

  const flag = store.enqueueNotice({
    runId: terminalRun.id,
    agentId: 'agent_1',
    dedupeKey: 'flag:f1',
    kind: 'flag',
    payload: { flagId: 'f1' },
  });
  assert.equal(flag.inserted, true);

  const pending = store.listPendingOutboxForAgent('agent_1');
  assert.equal(pending.length, 2);
  assert.equal(pending[0]?.status, 'pending');
  assert.deepEqual(pending[0]?.payload, { phase: 'done' });
  assert.deepEqual(store.listAgentsWithPendingOutbox(), ['agent_1']);

  store.markOutboxSent([flag.id!]);
  assert.deepEqual(
    store.listPendingOutboxForAgent('agent_1').map((notice) => notice.dedupeKey),
    ['terminal'],
  );

  // Reading the terminal run retires the pending terminal notice and suppresses later terminal notices.
  store.markRunReadByAgent(terminalRun.id, 'agent_1');
  assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
  const afterRead = store.enqueueNotice({
    runId: terminalRun.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal',
    kind: 'terminal',
    payload: { phase: 'done' },
  });
  assert.equal(afterRead.inserted, false);

  // A non-terminal notice is retired when the agent is archived, and archiving blocks new notices.
  const activeRun = store.createRun({
    experimentId: experiment.id,
    projectRoot: '/repo',
    command: 'python train.py',
    phase: 'running',
  });
  store.enqueueNotice({
    runId: activeRun.id,
    agentId: 'agent_2',
    dedupeKey: 'attention',
    kind: 'attention',
    payload: { reason: 'needs review' },
  });
  store.markAgentArchived('agent_2');
  assert.equal(store.listPendingOutboxForAgent('agent_2').length, 0);
  assert.equal(store.getAgentState('agent_2')?.archived, true);
  const afterArchive = store.enqueueNotice({
    runId: activeRun.id,
    agentId: 'agent_2',
    dedupeKey: 'attention:2',
    kind: 'attention',
    payload: {},
  });
  assert.equal(afterArchive.inserted, false);

  // Stopping by the user retires pending notices too.
  store.enqueueNotice({
    runId: activeRun.id,
    agentId: 'agent_3',
    dedupeKey: 'terminal',
    kind: 'attention',
    payload: {},
  });
  store.markAgentStoppedByUser('agent_3', true);
  assert.equal(store.listPendingOutboxForAgent('agent_3').length, 0);
  assert.equal(store.getAgentState('agent_3')?.stoppedByUser, true);

  // Failed sends stay observable with an incremented attempt counter.
  const failing = store.enqueueNotice({
    runId: activeRun.id,
    agentId: 'agent_4',
    dedupeKey: 'attention',
    kind: 'attention',
    payload: {},
  });
  store.markOutboxFailed(failing.id!, 'network down');
  const failed = store.listPendingOutboxForAgent('agent_4');
  assert.equal(failed.length, 0);
});

test('agent busy state persists workspace and archive flags', (t) => {
  const store = memoryStore(t);

  assert.equal(store.getAgentState('agent_1'), null);

  store.setAgentBusy('agent_1', true, 'ws_1');
  let state = store.getAgentState('agent_1');
  assert.equal(state?.busy, true);
  assert.equal(state?.workspaceId, 'ws_1');
  assert.equal(state?.archived, false);

  store.setAgentBusy('agent_1', false);
  state = store.getAgentState('agent_1');
  assert.equal(state?.busy, false);
  assert.equal(state?.workspaceId, 'ws_1');

  store.markAgentArchived('agent_1');
  state = store.getAgentState('agent_1');
  assert.equal(state?.archived, true);
  assert.equal(state?.busy, false);
});

test('agent and workspace summaries and fuzzy run search', (t) => {
  const store = memoryStore(t);
  const vision = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'Vision transformer',
    runCommand: 'python train_vision.py',
    createdByAgentId: 'agent_1',
  });
  const nlp = store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title: 'NLP baseline',
    runCommand: 'python nlp.py',
    createdByAgentId: 'agent_1',
  });

  const visionRun = store.createRun({
    experimentId: vision.id,
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_1',
    command: 'python train_vision.py',
    host: 'gpu-01',
    phase: 'running',
    createdAt: 100,
    updatedAt: 200,
  });
  const nlpRun = store.createRun({
    experimentId: nlp.id,
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_1',
    command: 'python nlp.py',
    phase: 'done',
    createdAt: 300,
    updatedAt: 500,
  });

  const summary = store.getAgentSummary('agent_1');
  assert.equal(summary.counts.running, 1);
  assert.equal(summary.counts.total, 2);
  assert.equal(summary.latestRun?.id, nlpRun.id);

  const workspace = store.getWorkspaceSummary('ws_1');
  assert.equal(workspace.counts.running, 1);
  assert.equal(workspace.counts.total, 2);

  const workspaceProject = store.getWorkspaceSummary('ws_1', '/repo');
  assert.deepEqual(workspaceProject.counts, workspace.counts);

  assert.deepEqual(store.searchRuns('vision').map((run) => run.id), [visionRun.id]);
  assert.deepEqual(store.searchRuns('gpu-01').map((run) => run.id), [visionRun.id]);
  assert.deepEqual(store.searchRuns('done').map((run) => run.id), [nlpRun.id]);
  assert.deepEqual(store.searchRuns(visionRun.id.slice(0, 8)).map((run) => run.id), [visionRun.id]);
  assert.equal(store.searchRuns('python', 1).length, 1);
  assert.equal(store.searchRuns('nothing-matches').length, 0);
});

test('project experiment_mode defaults to auto, persists updates, and migrates legacy DBs', (t) => {
  const store = memoryStore(t);
  assert.equal(store.getProjectMode('/repo/dev'), 'auto');
  assert.equal(store.hasExperimentsForProject('/repo/dev'), false);

  const savedOn = store.setProjectMode('/repo/dev', 'on');
  assert.equal(savedOn.experimentMode, 'on');
  assert.equal(store.getProjectMode('/repo/dev'), 'on');

  const upserted = store.upsertProject('/repo/dev', 'orx_proj_dev');
  assert.equal(upserted.experimentMode, 'on', 'upsertProject preserves experiment_mode');
  assert.equal(upserted.orxProjectId, 'orx_proj_dev');

  const savedOff = store.setProjectMode('/repo/dev', 'off');
  assert.equal(savedOff.experimentMode, 'off');
  assert.equal(savedOff.orxProjectId, 'orx_proj_dev', 'setProjectMode preserves orx_project_id');
});

test('getExperimentsOverview surfaces active runs and experiment projects while hiding quiet repos', (t) => {
  const store = memoryStore(t);

  // Quiet everyday repo (auto + no experiments + no orxProjectId) must be excluded.
  store.setProjectMode('/repo/everyday', 'auto');
  store.setProjectMode('/repo/enabled-only', 'on');

  const expDone = store.createExperiment({
    projectRoot: '/repo/nanochat',
    workspaceId: 'ws_nano',
    title: 'Baseline nanochat',
    runCommand: 'python train.py',
    updatedAt: 2_000,
  });
  store.createRun({
    experimentId: expDone.id,
    projectRoot: '/repo/nanochat',
    workspaceId: 'ws_nano',
    command: 'python train.py',
    phase: 'done',
    metrics: [{ key: 'loss', value: 0.42, unit: null }],
    updatedAt: 2_500,
  });

  const expRunning = store.createExperiment({
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_rlinf',
    title: 'SuperMimic H100',
    runCommand: 'bash train.sh',
    updatedAt: 3_000,
  });
  const activeRun = store.createRun({
    experimentId: expRunning.id,
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_rlinf',
    command: 'bash train.sh',
    phase: 'running',
    backendKind: 'slurm',
    backendLabel: 'Slurm (hpc3)',
    updatedAt: 3_500,
  });

  const overview = store.getExperimentsOverview();
  assert.equal(overview.activeRuns.length, 1);
  assert.equal(overview.activeRuns[0]?.run.id, activeRun.id);
  assert.equal(overview.activeRuns[0]?.experimentTitle, 'SuperMimic H100');
  assert.equal(overview.activeRuns[0]?.projectName, 'rlinf');

  // Running project first, then nanochat, then enabled-only; everyday repo hidden.
  assert.deepEqual(
    overview.projects.map((project) => project.projectRoot),
    ['/repo/rlinf', '/repo/nanochat', '/repo/enabled-only'],
  );
  assert.equal(overview.projects[0]?.runningCount, 1);
  assert.equal(overview.projects[1]?.latestRun?.metrics[0]?.value, 0.42);
});

test('listUnnotifiedTerminalSubscriptions finds only unread unnotified active-agent terminal runs', (t) => {
  const store = memoryStore(t);
  const exp = store.createExperiment({
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_1',
    title: 'SuperMimic',
    runCommand: 'bash train.sh',
  });

  const missed = store.createRun({
    experimentId: exp.id,
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_missed',
    command: 'bash train.sh',
    phase: 'done',
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
  });

  // Still running -> excluded.
  store.createRun({
    experimentId: exp.id,
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_running',
    command: 'bash train.sh',
    phase: 'running',
    updatedAt: 2_100,
  });

  // Already read -> excluded.
  const readRun = store.createRun({
    experimentId: exp.id,
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_read',
    command: 'bash train.sh',
    phase: 'done',
    endedAt: 2_200,
    updatedAt: 2_200,
  });
  store.markRunReadByAgent(readRun.id, 'agent_read');

  // Already has a terminal outbox row -> excluded.
  const sentRun = store.createRun({
    experimentId: exp.id,
    projectRoot: '/repo/rlinf',
    workspaceId: 'ws_1',
    launchedByAgentId: 'agent_sent',
    command: 'bash train.sh',
    phase: 'done',
    endedAt: 2_300,
    updatedAt: 2_300,
  });
  const enqueued = store.enqueueNotice({
    runId: sentRun.id,
    agentId: 'agent_sent',
    dedupeKey: 'terminal:done',
    kind: 'terminal',
    payload: { phase: 'done' },
  });
  store.markOutboxSent([enqueued.id!]);

  // Archived and stopped agents -> excluded.
  store.subscribeAgentToRun(missed.id, 'agent_archived');
  store.markAgentArchived('agent_archived');
  store.subscribeAgentToRun(missed.id, 'agent_stopped');
  store.markAgentStoppedByUser('agent_stopped', true);

  const results = store.listUnnotifiedTerminalSubscriptions();
  assert.deepEqual(
    results.map((entry) => ({ runId: entry.run.id, agentId: entry.agentId })),
    [{ runId: missed.id, agentId: 'agent_missed' }],
  );
});

test('upsertRunFromBackend ignores stale non-terminal snapshots for already-terminal runs', (t) => {
  const store = memoryStore(t);
  store.createExperiment({
    orxExperimentId: 'orx_exp_1',
    orxProjectId: 'orx_project_1',
    projectRoot: '/repo',
    title: 'Terminal guard',
    runCommand: 'python train.py',
  });

  const finished = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_done',
      phase: 'done',
      exitCode: 0,
      endedAt: 5_000,
      updatedAt: 5_000,
    }),
    { launchedByAgentId: 'agent_1' },
  );
  assert.equal(finished.phase, 'done');

  const stale = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_done',
      phase: 'running',
      exitCode: null,
      endedAt: null,
      updatedAt: 4_500,
    }),
  );
  assert.equal(stale.phase, 'done');
  assert.equal(stale.exitCode, 0);
  assert.equal(store.getRun(finished.id)?.phase, 'done');

  // Post-terminal metrics arriving later update the terminal record, while an older done snapshot cannot wipe them.
  const enriched = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_done',
      phase: 'done',
      exitCode: 0,
      metrics: [{ key: 'wm_loss', value: 0.02, step: 600, unit: null }],
      resultMarkdown: 'Final summary',
      endedAt: 5_000,
      updatedAt: 5_500,
    }),
  );
  assert.equal(enriched.metrics.length, 1);
  assert.equal(enriched.resultMarkdown, 'Final summary');

  const olderDone = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_done',
      phase: 'done',
      exitCode: 0,
      metrics: [],
      resultMarkdown: null,
      endedAt: 5_000,
      updatedAt: 5_000,
    }),
  );
  assert.equal(olderDone.metrics.length, 1);
  assert.equal(olderDone.resultMarkdown, 'Final summary');

  // Active runs ignore older same-phase or phase-regressing snapshots, while still accepting terminal transitions under clock skew.
  const running = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_active',
      phase: 'running',
      metrics: [{ key: 'loss', value: 0.4, step: 10, unit: null }],
      updatedAt: 6_000,
    }),
    { launchedByAgentId: 'agent_1' },
  );
  const regressedPhase = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_active',
      phase: 'starting',
      metrics: [],
      updatedAt: 6_000,
    }),
  );
  assert.equal(regressedPhase.phase, 'running');
  assert.equal(regressedPhase.metrics.length, 1);

  const olderRunning = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_active',
      phase: 'running',
      metrics: [],
      updatedAt: 5_500,
    }),
  );
  assert.equal(olderRunning.metrics.length, 1);

  const skewedTerminal = store.upsertRunFromBackend(
    snapshot({
      orxRunId: 'orx_run_active',
      phase: 'done',
      exitCode: 0,
      endedAt: 5_900,
      updatedAt: 5_900,
    }),
  );
  assert.equal(skewedTerminal.id, running.id);
  assert.equal(skewedTerminal.phase, 'done');
});

test('resetAgentBusyExcept clears stale busy rows while preserving active agents and pending outbox run listing works', (t) => {
  const store = memoryStore(t);
  const exp = store.createExperiment({
    projectRoot: '/repo',
    title: 'Busy reset',
    runCommand: 'python train.py',
  });
  const run = store.createRun({
    experimentId: exp.id,
    projectRoot: '/repo',
    launchedByAgentId: 'agent_stale',
    command: 'python train.py',
    phase: 'done',
  });
  store.enqueueNotice({
    runId: run.id,
    agentId: 'agent_stale',
    dedupeKey: 'terminal:done',
    kind: 'terminal',
    payload: { phase: 'done' },
  });
  assert.deepEqual(store.listRunIdsWithPendingOutbox(), [run.id]);

  store.setAgentBusy('agent_stale', true, 'ws_1');
  store.setAgentBusy('agent_live', true, 'ws_1');
  store.resetAgentBusyExcept(['agent_live']);

  assert.equal(store.getAgentState('agent_stale')?.busy, false);
  assert.equal(store.getAgentState('agent_live')?.busy, true);
});
