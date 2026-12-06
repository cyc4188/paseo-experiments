import assert from 'node:assert/strict';
import test from 'node:test';

import type { PaseoApi } from '@getpaseo/client';

// @ts-ignore Node requires the explicit .ts extension for native type stripping.
import { OutboxDispatcher, buildTimelineCardData, formatWakeupMessage } from '../outbox.ts';
// @ts-ignore Node requires the explicit .ts extension for native type stripping.
import { ExperimentStore } from '../store.ts';
// @ts-ignore Node requires the explicit .ts extension for native type stripping.
import { RUN_TIMELINE_KIND, RUN_TIMELINE_VERSION } from '../../shared/types.ts';
import type { ExperimentRecord, FlagSummary, RunRecord } from '../../shared/types.ts';
import type { ExperimentsSettings } from '../../shared/settings.ts';

function memoryStore(t: { after(fn: () => void): void }): ExperimentStore {
  const store = new ExperimentStore(':memory:');
  t.after(() => store.close());
  return store;
}

function settings(overrides: Partial<ExperimentsSettings> = {}): ExperimentsSettings {
  return {
    orxBinaryPath: '',
    orxDataDir: '',
    autoWakeup: true,
    injectAgentTools: true,
    ...overrides,
  };
}

function makeExperiment(store: ExperimentStore, title = 'Baseline'): ExperimentRecord {
  return store.createExperiment({
    projectRoot: '/repo',
    workspaceId: 'ws_1',
    title,
    runCommand: 'python train.py',
    createdByAgentId: 'agent_1',
  });
}

function makeRun(
  store: ExperimentStore,
  experiment: ExperimentRecord,
  agentId: string,
  overrides: Partial<Parameters<ExperimentStore['createRun']>[0]> = {},
): RunRecord {
  return store.createRun({
    experimentId: experiment.id,
    projectRoot: experiment.projectRoot,
    workspaceId: experiment.workspaceId ?? null,
    launchedByAgentId: agentId,
    command: 'python train.py',
    phase: 'running',
    createdAt: 1_000,
    updatedAt: 1_100,
    ...overrides,
  });
}

function withRun(run: RunRecord, overrides: Partial<RunRecord>): RunRecord {
  return { ...run, ...overrides };
}

type FakeAppend = {
  type: string;
  id: string;
  kind: string;
  version: number;
  data: Record<string, unknown> & { phase?: string };
};

type FakeSend = { text: string; options?: { messageId?: string } };

interface FakeAgentState {
  status: string;
  archivedAt: string | null;
  refreshNull: boolean;
  refreshError: Error | null;
  appendError: Error | null;
  sends: FakeSend[];
  appends: FakeAppend[];
}

class FakePaseo {
  readonly states = new Map<string, FakeAgentState>();

  state(agentId: string): FakeAgentState {
    let state = this.states.get(agentId);
    if (!state) {
      state = {
        status: 'idle',
        archivedAt: null,
        refreshNull: false,
        refreshError: null,
        appendError: null,
        sends: [],
        appends: [],
      };
      this.states.set(agentId, state);
    }
    return state;
  }

  seed(agentId: string, overrides: Partial<FakeAgentState> = {}): FakeAgentState {
    return Object.assign(this.state(agentId), overrides);
  }

  sends(agentId: string): FakeSend[] {
    return this.state(agentId).sends;
  }

  appends(agentId: string): FakeAppend[] {
    return this.state(agentId).appends;
  }

  readonly agents = {
    ref: (agentId: string) => {
      const state = this.state(agentId);
      return {
        refresh: async () => {
          if (state.refreshError) throw state.refreshError;
          if (state.refreshNull) return null;
          return { agent: { status: state.status, archivedAt: state.archivedAt } };
        },
        send: async (text: string, options?: { messageId?: string }) => {
          state.sends.push({ text, options });
        },
        timeline: {
          append: async (item: FakeAppend) => {
            if (state.appendError) throw state.appendError;
            state.appends.push(item);
            return { seq: state.appends.length, epoch: 'epoch_1' };
          },
        },
      };
    },
  };

  asApi(): PaseoApi {
    return this as unknown as PaseoApi;
  }
}

function makeDispatcher(
  store: ExperimentStore,
  fake: FakePaseo | null,
  overrides: {
    getSettings?: () => ExperimentsSettings;
    retryIntervalMs?: number;
  } = {},
): OutboxDispatcher {
  const dispatcher = new OutboxDispatcher({
    store,
    getSettings: overrides.getSettings ?? (() => settings()),
    retryIntervalMs: overrides.retryIntervalMs ?? 0,
  });
  if (fake) dispatcher.attachPaseo(fake.asApi());
  return dispatcher;
}

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('buildTimelineCardData truncates, caps metrics, counts flags and stays tiny', (t) => {
  const store = memoryStore(t);
  const experiment = makeExperiment(store, 'Baseline: BERT');

  const metrics = Array.from({ length: 10 }, (_, index) => ({
    key: `metric_${index}`,
    value: index / 10,
    step: index,
    unit: 'loss',
  }));
  const flags: FlagSummary[] = [
    { id: 'f1', severity: 'high', title: 'Diverged', summary: 'loss exploded', settled: false },
    { id: 'f2', severity: 'low', title: 'Note', summary: 'just a note', settled: true },
    { id: 'f3', severity: 'medium', title: 'Slow', summary: 'throughput dropped', settled: false },
  ];

  const run = makeRun(store, experiment, 'agent_1', {
    phase: 'done',
    command: 'x'.repeat(2_000),
    exitCode: 0,
    resultMarkdown: `${'A'.repeat(2_000)}\n\nSecond paragraph is ignored.`,
    metrics,
    flags,
    createdAt: 1_000,
    startedAt: 1_200,
    endedAt: 6_200,
    updatedAt: 6_300,
  });

  const card = buildTimelineCardData(run, experiment, 9_000);

  assert.equal(card.command.length, 240);
  assert.equal(card.summary?.length, 400);
  assert.equal(card.metrics.length, 6);
  assert.deepEqual(
    card.metrics.map((metric) => metric.key),
    ['metric_0', 'metric_1', 'metric_2', 'metric_3', 'metric_4', 'metric_5'],
  );
  assert.equal(card.openFlagsCount, 2);
  assert.equal(card.durationSecs, 5);
  assert.equal(card.experimentTitle, 'Baseline: BERT');
  assert.equal(card.exitCode, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') < 64 * 1024);
});

test('buildTimelineCardData falls back to lost/cancel reasons and clamps negative durations', (t) => {
  const store = memoryStore(t);
  const experiment = makeExperiment(store, 'Fallback');

  const lost = makeRun(store, experiment, 'agent_1', {
    phase: 'lost',
    lostReason: 'connection reset\n\nmore detail',
    createdAt: 5_000,
    startedAt: 4_000,
    endedAt: 3_000,
    updatedAt: 5_000,
  });

  const card = buildTimelineCardData(lost, null, 10_000);
  assert.equal(card.summary, 'connection reset');
  assert.equal(card.durationSecs, 0);
  assert.equal(card.experimentTitle, experiment.id);

  const cancelled = makeRun(store, experiment, 'agent_1', {
    phase: 'cancelled',
    cancelReason: 'stopped by user',
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: 2_500,
    updatedAt: 2_500,
  });
  assert.equal(buildTimelineCardData(cancelled, experiment, 3_000).summary, 'stopped by user');
});

test('formatWakeupMessage renders one rich notice and merges multiple runs', (t) => {
  const store = memoryStore(t);
  const first = makeExperiment(store, 'First experiment');
  const second = makeExperiment(store, 'Second experiment');

  const firstRun = makeRun(store, first, 'agent_1', {
    phase: 'done',
    exitCode: 0,
    backendKind: 'slurm',
    backendLabel: 'Slurm',
    host: 'gpu-01',
    metrics: [{ key: 'accuracy', value: 0.91, unit: 'ratio' }],
    flags: [
      { id: 'flag_1', severity: 'high', title: 'NaN loss', summary: 'loss became NaN', settled: false },
    ],
    endedAt: 2_000,
    updatedAt: 2_000,
  });
  const secondRun = makeRun(store, second, 'agent_1', {
    phase: 'failed',
    exitCode: 1,
    endedAt: 2_500,
    updatedAt: 2_500,
  });

  const firstNotice = store.enqueueNotice({
    runId: firstRun.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal:done',
    kind: 'terminal',
    payload: { phase: 'done', exitCode: 0 },
  });
  assert.equal(firstNotice.inserted, true);

  const single = formatWakeupMessage(store.listPendingOutboxForAgent('agent_1'), store);
  assert.match(single, /First experiment/);
  assert.match(single, new RegExp(firstRun.id));
  assert.match(single, /Phase: done \(exitCode: 0\)/);
  assert.match(single, /Slurm \(slurm\) on gpu-01/);
  assert.match(single, /accuracy=0\.91 ratio/);
  assert.match(single, /Unresolved flags: \[high\] NaN loss/);
  assert.match(single, /exp_logs/);
  assert.match(single, /exp_flag/);

  store.enqueueNotice({
    runId: secondRun.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal:failed',
    kind: 'terminal',
    payload: { phase: 'failed', exitCode: 1 },
  });

  const merged = formatWakeupMessage(store.listPendingOutboxForAgent('agent_1'), store);
  assert.match(merged, /2 experiment run updates arrived/);
  assert.match(merged, /First experiment/);
  assert.match(merged, /Second experiment/);
  assert.match(merged, new RegExp(firstRun.id));
  assert.match(merged, new RegExp(secondRun.id));
  assert.match(merged, /Phase: failed \(exitCode: 1\)/);
});

test('projectRunToTimelines refreshes the same entry in place and skips archived agents', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  fake.seed('agent_2');
  fake.seed('agent_3');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'running' });
  store.subscribeAgentToRun(run.id, 'agent_2');
  store.subscribeAgentToRun(run.id, 'agent_3');

  return (async () => {
    await dispatcher.projectRunToTimelines(run, experiment);
    for (const agentId of ['agent_1', 'agent_2', 'agent_3']) {
      const appends = fake.appends(agentId);
      assert.equal(appends.length, 1);
      assert.equal(appends[0]?.id, `exp-run-${run.id}`);
      assert.equal(appends[0]?.kind, RUN_TIMELINE_KIND);
      assert.equal(appends[0]?.version, RUN_TIMELINE_VERSION);
      assert.equal(appends[0]?.type, 'plugin');
      assert.equal(appends[0]?.data.phase, 'running');
    }

    const done = withRun(run, { phase: 'done', endedAt: 5_000, updatedAt: 5_000 });
    await dispatcher.projectRunToTimelines(done, experiment);
    for (const agentId of ['agent_1', 'agent_2', 'agent_3']) {
      const appends = fake.appends(agentId);
      assert.equal(appends.length, 2);
      assert.equal(appends[1]?.id, `exp-run-${run.id}`);
      assert.equal(appends[1]?.data.phase, 'done');
    }

    store.markAgentArchived('agent_2');
    await dispatcher.projectRunToTimelines(withRun(run, { phase: 'failed' }), experiment);
    assert.equal(fake.appends('agent_1').length, 3);
    assert.equal(fake.appends('agent_2').length, 2);
    assert.equal(fake.appends('agent_3').length, 3);

    fake.seed('agent_3', { appendError: new Error('timeline unavailable') });
    await dispatcher.projectRunToTimelines(withRun(run, { phase: 'lost' }), experiment);
    assert.equal(fake.appends('agent_1').length, 4);
    assert.equal(fake.appends('agent_3').length, 3);
  })();
});

test('busy agents keep notices pending until the turn completes', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', {
    phase: 'done',
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
  });

  return (async () => {
    dispatcher.onTurnBefore('agent_1', 'ws_1');
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();

    assert.equal(fake.sends('agent_1').length, 0);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);
    assert.equal(store.getAgentState('agent_1')?.busy, true);

    await dispatcher.onTurnAfter('agent_1', { kind: 'completed' });

    assert.equal(fake.sends('agent_1').length, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
    assert.equal(store.getAgentState('agent_1')?.busy, false);
    const message = fake.sends('agent_1')[0];
    assert.match(message?.text ?? '', new RegExp(run.id));
    assert.match(message?.options?.messageId ?? '', new RegExp(`^exp-wakeup-agent_1-`));
  })();
});

test('refresh reconciliation never interrupts a running turn', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1', { status: 'running' });
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });

  return (async () => {
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();

    assert.equal(fake.sends('agent_1').length, 0);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);
    assert.equal(store.getAgentState('agent_1')?.busy, true);
  })();
});

test('multiple runs finishing while busy produce exactly one merged wakeup', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const runs: RunRecord[] = [];
  const experiments: ExperimentRecord[] = [];
  for (let index = 0; index < 3; index += 1) {
    const experiment = makeExperiment(store, `Sweep ${index + 1}`);
    experiments.push(experiment);
    runs.push(
      makeRun(store, experiment, 'agent_1', {
        phase: 'done',
        exitCode: 0,
        endedAt: 2_000 + index,
        updatedAt: 2_000 + index,
      }),
    );
  }

  return (async () => {
    dispatcher.onTurnBefore('agent_1', 'ws_1');
    for (let index = 0; index < runs.length; index += 1) {
      await dispatcher.handleRunUpdate(null, runs[index]!, experiments[index]!);
    }
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 3);
    assert.equal(fake.sends('agent_1').length, 0);

    await dispatcher.onTurnAfter('agent_1', { kind: 'completed' });

    assert.equal(fake.sends('agent_1').length, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
    const text = fake.sends('agent_1')[0]?.text ?? '';
    for (let index = 0; index < runs.length; index += 1) {
      assert.match(text, new RegExp(runs[index]!.id));
      assert.match(text, new RegExp(experiments[index]!.title));
    }
    assert.match(text, /3 experiment run updates arrived/);
  })();
});

test('a canceled turn retires pending notices and never revives the agent', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });

  return (async () => {
    dispatcher.onTurnBefore('agent_1', 'ws_1');
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);

    await dispatcher.onTurnAfter('agent_1', { kind: 'canceled', reason: 'user' });

    assert.equal(fake.sends('agent_1').length, 0);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
    assert.equal(store.getAgentState('agent_1')?.stoppedByUser, true);
  })();
});

test('archiving an agent retires pending notices while idle-closing allows persistence wakeup', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  fake.seed('agent_2', { status: 'closed', archivedAt: null });
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const archivedRun = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });
  const closedRun = makeRun(store, experiment, 'agent_2', { phase: 'failed', updatedAt: 2_000 });

  return (async () => {
    dispatcher.onTurnBefore('agent_1');
    dispatcher.onTurnBefore('agent_2');
    await dispatcher.handleRunUpdate(null, archivedRun, experiment);
    await dispatcher.handleRunUpdate(null, closedRun, experiment);
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_2').length, 1);

    dispatcher.onAgentArchived('agent_1');
    dispatcher.onAgentClosed('agent_2');

    // Archived agent has its notices retired and is never woken.
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
    assert.equal(store.getAgentState('agent_1')?.archived, true);
    assert.equal(fake.sends('agent_1').length, 0);

    // Idle-closed agent (archivedAt == null) stays unarchived and can be woken via send().
    assert.equal(store.getAgentState('agent_2')?.archived, false);
    assert.equal(store.getAgentState('agent_2')?.busy, false);
    assert.equal(await dispatcher.flushAgent('agent_2'), true);
    assert.equal(fake.sends('agent_2').length, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_2').length, 0);
  })();
});

test('reading a terminal run before flush suppresses the wakeup', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });

  return (async () => {
    dispatcher.onTurnBefore('agent_1', 'ws_1');
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);

    store.markRunReadByAgent(run.id, 'agent_1');
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);

    await dispatcher.onTurnAfter('agent_1', { kind: 'completed' });
    assert.equal(fake.sends('agent_1').length, 0);
  })();
});

test('attachPaseo recovers notices queued during a cold start', (t) => {
  const store = memoryStore(t);
  const dispatcher = makeDispatcher(store, null);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });

  return (async () => {
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);

    const fake = new FakePaseo();
    fake.seed('agent_1');
    dispatcher.attachPaseo(fake.asApi());

    await waitFor(() => fake.sends('agent_1').length === 1, 'cold-start wakeup');
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
  })();
});

test('autoWakeup false suppresses sends until re-enabled', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  let current = settings({ autoWakeup: false });
  const dispatcher = makeDispatcher(store, fake, { getSettings: () => current });

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'done', updatedAt: 2_000 });

  return (async () => {
    await dispatcher.handleRunUpdate(null, run, experiment);
    await settle();
    assert.equal(fake.sends('agent_1').length, 0);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);

    current = settings({ autoWakeup: true });
    assert.equal(await dispatcher.flushAgent('agent_1'), true);
    assert.equal(fake.sends('agent_1').length, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
  })();
});

test('new unsettled flags are enqueued once and deduped across updates', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const flag: FlagSummary = {
    id: 'flag_nan',
    severity: 'high',
    title: 'NaN loss',
    summary: 'loss became NaN',
    settled: false,
  };
  const previous = makeRun(store, experiment, 'agent_1', { phase: 'running', updatedAt: 2_000 });
  const next = withRun(previous, { flags: [flag], updatedAt: 2_500 });

  return (async () => {
    await dispatcher.handleRunUpdate(previous, next, experiment);
    await settle();
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
    assert.equal(fake.sends('agent_1').length, 1);
    assert.match(fake.sends('agent_1')[0]?.text ?? '', /NaN loss/);

    await dispatcher.handleRunUpdate(next, withRun(next, { updatedAt: 3_000 }), experiment);
    await settle();
    assert.equal(fake.sends('agent_1').length, 1);
  })();
});

test('resuming a previously archived agent clears archived state so cards and wakeups deliver', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const dispatcher = makeDispatcher(store, fake);

  const experiment = makeExperiment(store);
  const run = makeRun(store, experiment, 'agent_1', { phase: 'running', updatedAt: 1_000 });

  return (async () => {
    // Archiving marks an agent archived in local state.
    dispatcher.onAgentArchived('agent_1');
    assert.equal(store.getAgentState('agent_1')?.archived, true);

    // Resuming the persisted agent via open or a new turn must clear archived.
    dispatcher.onAgentOpened('agent_1', 'wks_1');
    assert.equal(store.getAgentState('agent_1')?.archived, false);

    // Starting a new turn must also clear any stale archived flag.
    dispatcher.onAgentArchived('agent_1');
    dispatcher.onTurnBefore('agent_1', 'wks_1');
    assert.equal(store.getAgentState('agent_1')?.archived, false);
    assert.equal(store.getAgentState('agent_1')?.busy, true);

    const finished = withRun(run, { phase: 'done', exitCode: 0, endedAt: 2_000, updatedAt: 2_000 });
    await dispatcher.handleRunUpdate(run, finished, experiment);
    assert.equal(fake.appends('agent_1').length, 1, 'timeline card must be projected');
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1, 'wakeup must be enqueued');

    await dispatcher.onTurnAfter('agent_1', { kind: 'completed' });
    assert.equal(fake.sends('agent_1').length, 1, 'wakeup must be delivered when turn finishes');
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);
  })();
});

test('recoverMissedTerminalNotices enqueues missed runs, defers cards until attachPaseo, and is idempotent', (t) => {
  const store = memoryStore(t);
  const dispatcher = makeDispatcher(store, null);

  const experiment = makeExperiment(store, 'SuperMimic H100');
  const run = makeRun(store, experiment, 'agent_1', {
    phase: 'done',
    exitCode: 0,
    metrics: [{ key: 'wm_loss', value: 0.0275, step: 600, unit: null }],
    endedAt: 3_000,
    updatedAt: 3_000,
  });

  return (async () => {
    const recovered = await dispatcher.recoverMissedTerminalNotices();
    assert.equal(recovered, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);

    // Repeating recovery must not enqueue duplicates.
    const secondPass = await dispatcher.recoverMissedTerminalNotices();
    assert.equal(secondPass, 0);

    const fake = new FakePaseo();
    fake.seed('agent_1');
    dispatcher.attachPaseo(fake.asApi());

    await waitFor(
      () => fake.sends('agent_1').length === 1 && fake.appends('agent_1').length === 1,
      'recovered wakeup and deferred timeline card',
    );
    assert.equal(fake.appends('agent_1')[0]?.data.phase, 'done');
    assert.match(fake.sends('agent_1')[0]?.text ?? '', new RegExp(run.id));
    assert.match(fake.sends('agent_1')[0]?.text ?? '', /wm_loss=0\.0275/);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 0);

    // After delivery, recovery remains a no-op.
    assert.equal(await dispatcher.recoverMissedTerminalNotices(), 0);
  })();
});

test('repeated attachPaseo calls do not bypass retry backoff or exhaust send attempts', (t) => {
  const store = memoryStore(t);
  let sendCalls = 0;
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const originalRef = fake.agents.ref.bind(fake.agents);
  const failingPaseo = {
    agents: {
      ref: (agentId: string) => {
        const handle = originalRef(agentId);
        return {
          ...handle,
          send: async () => {
            sendCalls += 1;
            throw new Error('temporary transport error');
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const dispatcher = new OutboxDispatcher({
    store,
    getSettings: () => settings(),
    retryIntervalMs: 60_000,
  });
  t.after(() => dispatcher.dispose());

  const experiment = makeExperiment(store, 'Retry backoff');
  const run = makeRun(store, experiment, 'agent_1', {
    phase: 'done',
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
  });

  return (async () => {
    await dispatcher.handleRunUpdate(null, run, experiment);
    // First attach triggers one send attempt; repeated RPC attachPaseo calls must not spam retries.
    for (let i = 0; i < 6; i += 1) {
      dispatcher.attachPaseo(failingPaseo);
    }
    await settle(10);

    assert.equal(sendCalls, 1);
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 1);
  })();
});

test('first attachPaseo projects timeline cards for pre-existing pending outbox runs after double reload', (t) => {
  const store = memoryStore(t);
  const experiment = makeExperiment(store, 'Double reload');
  const run = makeRun(store, experiment, 'agent_1', {
    phase: 'done',
    exitCode: 0,
    endedAt: 3_000,
    updatedAt: 3_000,
  });

  // Simulate a prior plugin instance that already enqueued the pending outbox row
  // before reloading again prior to any attachPaseo.
  store.enqueueNotice({
    runId: run.id,
    agentId: 'agent_1',
    dedupeKey: 'terminal:done',
    kind: 'terminal',
    payload: { phase: 'done', exitCode: 0 },
  });

  const dispatcher = makeDispatcher(store, null);
  const order: string[] = [];
  const fake = new FakePaseo();
  fake.seed('agent_1');
  const originalRef = fake.agents.ref.bind(fake.agents);
  const trackingPaseo = {
    agents: {
      ref: (agentId: string) => {
        const handle = originalRef(agentId);
        return {
          refresh: handle.refresh,
          send: async (text: string, options?: { messageId?: string }) => {
            order.push('send');
            await handle.send(text, options);
          },
          timeline: {
            append: async (item: FakeAppend) => {
              order.push('append');
              return handle.timeline.append(item);
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  return (async () => {
    dispatcher.attachPaseo(trackingPaseo);
    await waitFor(
      () => fake.appends('agent_1').length === 1 && fake.sends('agent_1').length === 1,
      'card projection before wakeup on first attach',
    );
    assert.deepEqual(order, ['append', 'send']);
    assert.equal(fake.appends('agent_1')[0]?.data.phase, 'done');
  })();
});

test('handleRunUpdate persists terminal and flag notices before timeline RPC so concurrent recovery cannot duplicate wakeups', (t) => {
  const store = memoryStore(t);
  const fake = new FakePaseo();
  fake.seed('agent_1');
  let releaseAppend!: () => void;
  const appendEntered = new Promise<void>((resolve) => {
    const originalRef = fake.agents.ref.bind(fake.agents);
    fake.agents.ref = (agentId: string) => {
      const handle = originalRef(agentId);
      return {
        ...handle,
        timeline: {
          append: async (item: FakeAppend) => {
            resolve();
            await new Promise<void>((done) => {
              releaseAppend = done;
            });
            return handle.timeline.append(item);
          },
        },
      };
    };
  });

  const dispatcher = makeDispatcher(store, fake);
  const experiment = makeExperiment(store, 'Atomic outbox');
  const running = makeRun(store, experiment, 'agent_1', {
    orxRunId: 'orx_atomic',
    phase: 'running',
    updatedAt: 1_000,
  });
  const finished = withRun(running, {
    phase: 'done',
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
    flags: [
      { id: 'f_1', severity: 'info', title: 'Stall', summary: 'stalled', settled: false },
    ],
  });

  return (async () => {
    // Update DB to done to mirror applyRunSnapshot calling handleRunUpdate right after upsert.
    store.createRun({
      id: running.id,
      orxRunId: 'orx_atomic',
      experimentId: experiment.id,
      projectRoot: experiment.projectRoot,
      launchedByAgentId: 'agent_1',
      command: running.command,
      phase: 'done',
      exitCode: 0,
      endedAt: 2_000,
      updatedAt: 2_000,
      flags: finished.flags,
    });
    const updatePromise = dispatcher.handleRunUpdate(running, finished, experiment);
    await appendEntered;

    // While timeline.append is suspended, outbox must already hold both terminal and flag notices,
    // and concurrent recovery must find zero unnotified subscriptions.
    assert.equal(store.listPendingOutboxForAgent('agent_1').length, 2);
    assert.equal(await dispatcher.recoverMissedTerminalNotices(), 0);

    releaseAppend();
    await updatePromise;
    await waitFor(() => fake.sends('agent_1').length === 1, 'single merged wakeup');
    await settle();
    assert.equal(fake.sends('agent_1').length, 1);
  })();
});
