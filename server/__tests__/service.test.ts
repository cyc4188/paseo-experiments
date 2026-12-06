import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { PaseoApi } from "@getpaseo/client";
import { PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginHookAgent,
} from "@getpaseo/plugin/server";

// @ts-ignore Node requires the explicit .ts extension for native type stripping.
import type {
  BackendEvent,
  BackendHealth,
  BackendRunSnapshot,
  CreateExperimentBackendInput,
  CreateExperimentBackendResult,
  LogReadResult,
  RunBackend,
  SubmitRunBackendInput,
} from "../backend.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import { ExperimentStore } from "../store.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import { OutboxDispatcher } from "../outbox.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import { ExperimentsService } from "../service.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import { createExperimentTools } from "../tools.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import type { ExperimentsSettings } from "../../shared/settings.ts";
// @ts-ignore Node's native TypeScript runner requires explicit extensions.
import { RUN_TIMELINE_KIND } from "../../shared/types.ts";

function settings(overrides: Partial<ExperimentsSettings> = {}): ExperimentsSettings {
  return {
    orxBinaryPath: "",
    orxDataDir: "",
    autoWakeup: true,
    injectAgentTools: true,
    ...overrides,
  };
}

function settle(rounds = 8): Promise<void> {
  let chain = Promise.resolve();
  for (let index = 0; index < rounds; index += 1) {
    chain = chain.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  }
  return chain;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 400; index += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function snapshot(overrides: Partial<BackendRunSnapshot> = {}): BackendRunSnapshot {
  return {
    orxRunId: "orx_run_1",
    orxExperimentId: "orx_exp_1",
    orxProjectId: "orx_project_1",
    phase: "running",
    contact: { type: "live" },
    backendKind: "local",
    backendLabel: "Local",
    host: null,
    command: "python train.py",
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

type Subscription = {
  onEvent: (event: BackendEvent) => void;
  signal: AbortSignal;
};

class FakeBackend implements RunBackend {
  readonly health: BackendHealth = {
    orxAvailable: true,
    orxVersion: "0.2.30",
    orxBinaryPath: "/fake/bin/orx",
    serverRunning: true,
    serverPort: 4567,
  };
  readonly snapshots = new Map<string, BackendRunSnapshot>();
  readonly logs = new Map<string, string>();
  readonly subscriptions = new Set<Subscription>();
  readonly submitInputs: SubmitRunBackendInput[] = [];
  readonly ensureProjectCalls: string[] = [];
  defaultBackendKind = "local";
  getComputeOverview?: RunBackend["getComputeOverview"];
  findProject?: RunBackend["findProject"];
  listProjects?: RunBackend["listProjects"];
  listExperiments?: RunBackend["listExperiments"];
  createCount = 0;
  runCount = 0;
  disposed = false;

  async getHealth(): Promise<BackendHealth> {
    return { ...this.health };
  }

  async ensureReady(): Promise<BackendHealth> {
    return { ...this.health };
  }

  async ensureProject(projectRoot: string): Promise<{ orxProjectId: string }> {
    this.ensureProjectCalls.push(projectRoot);
    return { orxProjectId: "orx_project_1" };
  }

  async createExperiment(
    input: CreateExperimentBackendInput,
  ): Promise<CreateExperimentBackendResult> {
    this.createCount += 1;
    return {
      orxProjectId: "orx_project_1",
      orxExperimentId: `orx_exp_${this.createCount}`,
      slug: `baseline-${this.createCount}`,
      branchName: "main",
    };
  }

  async submitRun(input: SubmitRunBackendInput): Promise<BackendRunSnapshot> {
    this.runCount += 1;
    this.submitInputs.push(input);
    const resolvedBackend = input.backend ?? this.defaultBackendKind;
    const value = snapshot({
      orxRunId: `orx_run_${this.runCount}`,
      orxExperimentId: input.orxExperimentId,
      orxProjectId: input.orxProjectId,
      backendKind: resolvedBackend,
      backendLabel: resolvedBackend === "slurm" ? "Slurm" : "Local",
      host: input.host ?? null,
      command: input.command ?? "python train.py",
    });
    this.snapshots.set(value.orxRunId, value);
    return value;
  }

  async getRun(orxRunId: string): Promise<BackendRunSnapshot | null> {
    return this.snapshots.get(orxRunId) ?? null;
  }

  async listRuns(): Promise<BackendRunSnapshot[]> {
    return [...this.snapshots.values()];
  }

  async cancelRun(orxRunId: string, reason?: string): Promise<BackendRunSnapshot> {
    const current = this.snapshots.get(orxRunId) ?? snapshot({ orxRunId });
    const next: BackendRunSnapshot = {
      ...current,
      phase: "cancelled",
      cancelling: false,
      cancelReason: reason ?? "cancelled",
      endedAt: current.updatedAt + 100,
      updatedAt: current.updatedAt + 100,
    };
    this.snapshots.set(orxRunId, next);
    return next;
  }

  async readLogs(
    orxRunId: string,
    options: { start?: number; end?: number; tailBytes?: number; ident?: string } = {},
  ): Promise<LogReadResult> {
    const buffer = Buffer.from(this.logs.get(orxRunId) ?? "", "utf8");
    const total = buffer.length;
    let start = options.start ?? 0;
    if (options.tailBytes !== undefined) start = Math.max(0, total - options.tailBytes);
    const end = Math.max(start, Math.min(options.end ?? total, total));
    return {
      text: buffer.subarray(start, end).toString("utf8"),
      start,
      end,
      totalBytes: total,
      eof: end >= total,
      truncated: start > 0,
      ident: "log-1",
    };
  }

  async chooseFlag(
    orxRunId: string,
    flagId: string,
    choice: "keep" | "stop" | "ask",
    reason?: string,
  ): Promise<BackendRunSnapshot> {
    const current = this.snapshots.get(orxRunId) ?? snapshot({ orxRunId });
    const next: BackendRunSnapshot = {
      ...current,
      flags: current.flags.map((flag) =>
        flag.id === flagId
          ? { ...flag, settled: true, choice, reason: reason ?? null }
          : flag,
      ),
      updatedAt: current.updatedAt + 50,
    };
    this.snapshots.set(orxRunId, next);
    return next;
  }

  async listComputeHosts() {
    return [];
  }

  async retryComputeHost(alias: string) {
    return {
      alias,
      root: "/remote",
      status: "live" as const,
      authClass: "key" as const,
      sinceMs: Date.now(),
      nextRetryMs: null,
      cause: null,
    };
  }

  async subscribeEvents(
    onEvent: (event: BackendEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal.aborted) return;
    const subscription: Subscription = { onEvent, signal };
    this.subscriptions.add(subscription);
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          this.subscriptions.delete(subscription);
          resolve();
        },
        { once: true },
      );
    });
  }

  emit(event: BackendEvent): void {
    for (const subscription of [...this.subscriptions]) {
      if (!subscription.signal.aborted) subscription.onEvent(event);
    }
  }

  updateRun(orxRunId: string, overrides: Partial<BackendRunSnapshot>): BackendRunSnapshot {
    const current = this.snapshots.get(orxRunId) ?? snapshot({ orxRunId });
    const next = { ...current, ...overrides };
    this.snapshots.set(orxRunId, next);
    this.emit({ type: "run_changed", orxRunId, snapshot: next });
    return next;
  }

  appendLog(orxRunId: string, text: string): void {
    this.logs.set(orxRunId, (this.logs.get(orxRunId) ?? "") + text);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const subscription of this.subscriptions) {
      subscription.signal.dispatchEvent(new Event("abort"));
    }
    this.subscriptions.clear();
  }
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
  sends: FakeSend[];
  appends: FakeAppend[];
}

class FakePaseo {
  readonly states = new Map<string, FakeAgentState>();

  state(agentId: string): FakeAgentState {
    let state = this.states.get(agentId);
    if (!state) {
      state = { status: "idle", archivedAt: null, sends: [], appends: [] };
      this.states.set(agentId, state);
    }
    return state;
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
        refresh: async () => ({
          agent: { status: state.status, archivedAt: state.archivedAt },
        }),
        send: async (text: string, options?: { messageId?: string }) => {
          state.sends.push({ text, options });
        },
        timeline: {
          append: async (item: FakeAppend) => {
            state.appends.push(item);
            return { seq: state.appends.length, epoch: "epoch_1" };
          },
        },
      };
    },
  };

  asApi(): PaseoApi {
    return this as unknown as PaseoApi;
  }
}

interface Harness {
  repo: string;
  store: ExperimentStore;
  backend: FakeBackend;
  paseo: FakePaseo;
  outbox: OutboxDispatcher;
  service: ExperimentsService;
  tools: Map<string, AgentToolDefinition>;
  agent(agentId: string): PluginHookAgent;
  runTool(
    name: string,
    input: unknown,
    agentId: string,
  ): Promise<{ text?: string; structuredContent?: unknown; isError?: boolean }>;
  commitSha: string;
}

function createHarness(t: { after(fn: () => void | Promise<void>): void }): Harness {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-experiments-service-"));
  const repo = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(path.join(repo, "train.py"), "print('hello')\n", "utf8");
  execFileSync("git", ["add", "train.py"], { cwd: repo });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "-m",
      "initial",
    ],
    { cwd: repo },
  );
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo })
    .toString("utf8")
    .trim();

  const current = settings();
  const store = new ExperimentStore(":memory:");
  const backend = new FakeBackend();
  const paseo = new FakePaseo();
  const outbox = new OutboxDispatcher({
    store,
    getSettings: () => current,
    retryIntervalMs: 0,
  });
  outbox.attachPaseo(paseo.asApi());
  const service = new ExperimentsService({
    store,
    backend,
    outbox,
    getSettings: () => current,
    snapshotDir: path.join(dir, "snapshots"),
    eventRetryMs: 5,
  });
  const tools = new Map(createExperimentTools(service).map((tool) => [tool.name, tool]));

  t.after(async () => {
    await service.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const agent = (agentId: string): PluginHookAgent => ({
    id: agentId,
    workspaceId: "ws_1",
    parentAgentId: null,
    provider: "test",
    cwd: repo,
    title: null,
    background: false,
    metadata: {},
  });

  const runTool = async (name: string, input: unknown, agentId: string) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} is registered`);
    const context: AgentToolContext = {
      agent: agent(agentId),
      paseo: paseo.asApi(),
      signal: new AbortController().signal,
    };
    return tool.execute(input, context);
  };

  return { repo, store, backend, paseo, outbox, service, tools, agent, runTool, commitSha };
}

async function createAndLaunch(
  harness: Harness,
  agentId = "agent_a",
  title = "Baseline",
): Promise<{ experimentId: string; runId: string; orxRunId: string }> {
  const created = await harness.runTool(
    "exp_create",
    { title, runCommand: "python train.py", description: "baseline run" },
    agentId,
  );
  assert.equal(created.isError, undefined, created.text);
  const experiment = (created.structuredContent as { experiment: { id: string } }).experiment;
  const launched = await harness.runTool("exp_run", { experimentId: experiment.id }, agentId);
  assert.equal(launched.isError, undefined, launched.text);
  const run = (launched.structuredContent as { run: { id: string; orxRunId: string } }).run;
  return { experimentId: experiment.id, runId: run.id, orxRunId: run.orxRunId };
}

test("launchRun omits backend so OpenResearch resolves project/machine default", async (t) => {
  const harness = createHarness(t);
  harness.backend.defaultBackendKind = "slurm";
  let overviewCalls = 0;
  harness.backend.getComputeOverview = async () => {
    overviewCalls += 1;
    throw new Error("should not be queried during launchRun");
  };

  const created = await harness.runTool(
    "exp_create",
    { title: "Delegated compute", runCommand: "python train.py" },
    "agent_a",
  );
  assert.equal(created.isError, undefined, created.text);
  const experimentId = (created.structuredContent as { experiment: { id: string } }).experiment.id;

  const launched = await harness.runTool("exp_run", { experimentId }, "agent_a");
  assert.equal(launched.isError, undefined, launched.text);
  const run = (launched.structuredContent as { run: { id: string } }).run;

  const submitted = harness.backend.submitInputs.at(-1);
  assert.equal(submitted?.backend, undefined);
  assert.equal(submitted?.flavor, undefined);
  assert.equal(overviewCalls, 0);
  assert.equal(harness.store.getRun(run.id)?.backendKind, "slurm");
});

test("launchRun forwards an explicit backend without rewriting it", async (t) => {
  const harness = createHarness(t);
  harness.backend.defaultBackendKind = "local";

  const created = await harness.runTool(
    "exp_create",
    { title: "Explicit compute", runCommand: "python train.py" },
    "agent_a",
  );
  assert.equal(created.isError, undefined, created.text);
  const experimentId = (created.structuredContent as { experiment: { id: string } }).experiment.id;

  const launched = await harness.runTool(
    "exp_run",
    { experimentId, backend: "slurm", flavor: "a100" },
    "agent_a",
  );
  assert.equal(launched.isError, undefined, launched.text);
  const run = (launched.structuredContent as { run: { id: string } }).run;

  const submitted = harness.backend.submitInputs.at(-1);
  assert.equal(submitted?.backend, "slurm");
  assert.equal(submitted?.flavor, "a100");
  assert.equal(harness.store.getRun(run.id)?.backendKind, "slurm");
});

test("buildAgentSystemPrompt degrades when compute overview is unavailable", async (t) => {
  const harness = createHarness(t);
  const prompt = await harness.service.buildAgentSystemPrompt();
  assert.match(prompt, /Normal shell:/);
  assert.doesNotMatch(prompt, /Configured compute:/);
});

test("closed loop: create, launch, live card refresh while busy, then wake on completion", async (t) => {
  const harness = createHarness(t);
  const { experimentId, runId, orxRunId } = await createAndLaunch(harness);

  const experiment = harness.store.getExperiment(experimentId)!;
  assert.match(experiment.gitRef ?? "", /^refs\/exp\//);
  assert.equal(experiment.orxExperimentId, "orx_exp_1");
  assert.equal(experiment.orxProjectId, "orx_project_1");

  const run = harness.store.getRun(runId)!;
  assert.deepEqual(harness.store.getRunSubscribers(runId), ["agent_a"]);
  assert.equal(run.commitSha, harness.commitSha);
  assert.match(run.snapshotPath ?? "", /\.tar$/);
  assert.match(run.snapshotSha256 ?? "", /^[0-9a-f]{64}$/);

  const initialAppends = harness.paseo.appends("agent_a");
  assert.ok(initialAppends.length >= 1);
  assert.equal(initialAppends[0]?.id, `exp-run-${runId}`);
  assert.equal(initialAppends[0]?.kind, RUN_TIMELINE_KIND);
  assert.equal(initialAppends[0]?.data.phase, "running");

  harness.outbox.onTurnBefore("agent_a", "ws_1");
  harness.backend.updateRun(orxRunId, {
    phase: "running",
    metrics: [{ key: "loss", value: 0.5, unit: "nats" }],
    updatedAt: 2_000,
  });
  await waitFor(
    () =>
      harness.paseo.appends("agent_a").length >= 2 &&
      harness.paseo.appends("agent_a").at(-1)?.data.phase === "running",
    "running card update",
  );

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    resultMarkdown: "Training finished successfully.",
    endedAt: 3_000,
    updatedAt: 3_000,
  });
  await waitFor(
    () =>
      harness.paseo.appends("agent_a").at(-1)?.data.phase === "done" &&
      harness.store.listPendingOutboxForAgent("agent_a").length === 1,
    "done card and pending wakeup",
  );
  await settle();

  const appends = harness.paseo.appends("agent_a");
  assert.ok(appends.length >= 3);
  assert.ok(appends.every((item) => item.id === `exp-run-${runId}`));
  assert.equal(harness.paseo.sends("agent_a").length, 0, "a busy agent must not be interrupted");

  await harness.outbox.onTurnAfter("agent_a", { kind: "completed" });
  await waitFor(() => harness.paseo.sends("agent_a").length === 1, "completion wakeup");
  const wake = harness.paseo.sends("agent_a")[0]!;
  assert.match(wake.text, new RegExp(runId));
  assert.match(wake.text, /Baseline/);
  assert.match(wake.text, /Phase: done/);
  assert.equal(harness.store.listPendingOutboxForAgent("agent_a").length, 0);
});

test("cross-agent subscriptions project to and wake both launcher and subscriber", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Sweep");

  assert.ok(harness.paseo.appends("agent_a").length >= 1);
  assert.equal(harness.paseo.appends("agent_b").length, 0);

  const woke = await harness.runTool("exp_wake", { runId }, "agent_b");
  assert.equal(woke.isError, undefined, woke.text);
  assert.deepEqual(harness.store.getRunSubscribers(runId), ["agent_a", "agent_b"]);
  assert.equal(harness.paseo.appends("agent_b").length, 1);

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
  });

  await waitFor(
    () =>
      harness.paseo.appends("agent_a").at(-1)?.data.phase === "done" &&
      harness.paseo.appends("agent_b").at(-1)?.data.phase === "done",
    "both timeline cards reach done",
  );
  await waitFor(
    () =>
      harness.paseo.sends("agent_a").length === 1 &&
      harness.paseo.sends("agent_b").length === 1,
    "both agents wake",
  );

  assert.match(harness.paseo.sends("agent_a")[0]!.text, new RegExp(runId));
  assert.match(harness.paseo.sends("agent_b")[0]!.text, new RegExp(runId));
});

test("searchAttachments returns valid plugin payload entries with orx URLs", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Searchable run");

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    metrics: [{ key: "accuracy", value: 0.93, unit: "ratio" }],
    resultMarkdown: "Final accuracy improved.",
    endedAt: 2_000,
    updatedAt: 2_000,
  });
  await waitFor(() => harness.store.getRun(runId)?.phase === "done", "run done");

  const payload = harness.service.searchAttachments("Searchable");
  const parsed = PluginAttachmentSearchPayloadSchema.parse(payload);
  assert.equal(parsed.items.length, 1);
  const item = parsed.items[0]!;
  assert.equal(item.identifier, runId);
  assert.equal(item.url, `orx://run/${runId}`);
  assert.equal(item.resourceType, RUN_TIMELINE_KIND);
  assert.match(item.text, /Searchable run/);
  assert.match(item.text, /Phase: done/);
  assert.match(item.text, /accuracy=0\.93 ratio/);
  assert.match(item.text, /Final accuracy improved/);
});

test("streamLogs replays, follows chunks, and ends with eof", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Streaming");

  harness.backend.appendLog(orxRunId, "epoch 1: loss=0.9\n");
  const events: Array<{ kind: string; text?: string; offset?: number }> = [];
  const controller = new AbortController();
  const streaming = harness.service.streamLogs(
    runId,
    0,
    (event) => {
      events.push(event);
    },
    controller.signal,
  );

  await waitFor(
    () => events.some((event) => event.kind === "chunk" && event.text?.includes("epoch 1")),
    "initial log chunk",
  );

  harness.backend.appendLog(orxRunId, "epoch 2: loss=0.4\n");
  harness.backend.emit({ type: "log_grew", orxRunId });
  await waitFor(
    () => events.some((event) => event.kind === "chunk" && event.text?.includes("epoch 2")),
    "followed log chunk",
  );

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    endedAt: 3_000,
    updatedAt: 3_000,
  });
  await waitFor(() => events.some((event) => event.kind === "eof"), "eof event");
  await streaming;

  const text = events
    .filter((event) => event.kind === "chunk")
    .map((event) => event.text)
    .join("");
  assert.match(text, /epoch 1/);
  assert.match(text, /epoch 2/);
  assert.equal(events.at(-1)?.kind, "eof");
});

test("exp_logs on a finished run suppresses the duplicate terminal wakeup", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Read logs");

  harness.backend.appendLog(orxRunId, "all done\n");
  harness.outbox.onTurnBefore("agent_a", "ws_1");
  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    endedAt: 2_000,
    updatedAt: 2_000,
  });
  await waitFor(
    () =>
      harness.store.getRun(runId)?.phase === "done" &&
      harness.store.listPendingOutboxForAgent("agent_a").length === 1,
    "pending terminal notice",
  );

  const logs = await harness.runTool("exp_logs", { runId }, "agent_a");
  assert.equal(logs.isError, undefined, logs.text);
  assert.match(logs.text ?? "", /all done/);
  assert.equal(harness.store.listPendingOutboxForAgent("agent_a").length, 0);

  await harness.outbox.onTurnAfter("agent_a", { kind: "completed" });
  await settle();
  assert.equal(harness.paseo.sends("agent_a").length, 0);
});

test("launchRun merges cleanly when SSE inserts the run before submitRun resolves", async (t) => {
  const harness = createHarness(t);
  const created = await harness.runTool(
    "exp_create",
    { title: "Slurm race test", runCommand: "python train.py" },
    "agent_a",
  );
  assert.equal(created.isError, undefined, created.text);
  const experimentId = (created.structuredContent as { experiment: { id: string } }).experiment.id;

  // Start the background SSE loop before launching, mirroring a live daemon.
  harness.service.startEventLoop();
  await waitFor(() => harness.backend.subscriptions.size === 1, "event loop subscription");

  const originalSubmit = harness.backend.submitRun.bind(harness.backend);
  harness.backend.submitRun = async (input) => {
    const initial = await originalSubmit(input);
    // Simulate a slow remote Slurm submission where SSE already delivers a
    // newer snapshot (`running`) before `submitRun` returns (`starting`).
    const sseSnapshot = snapshot({
      ...initial,
      phase: "running",
      backendKind: "slurm_job",
      backendLabel: "Slurm (hpc3)",
      host: "hpc3",
      updatedAt: initial.updatedAt + 500,
    });
    harness.backend.snapshots.set(initial.orxRunId, sseSnapshot);
    harness.backend.emit({
      type: "run_changed",
      orxRunId: initial.orxRunId,
      snapshot: sseSnapshot,
    });
    await waitFor(
      () => harness.store.getRunByOrxId(initial.orxRunId) !== null,
      "SSE pre-insert",
    );
    return {
      ...initial,
      phase: "starting",
      backendKind: "slurm",
      backendLabel: "Slurm",
      host: "hpc3",
    };
  };

  const launched = await harness.runTool(
    "exp_run",
    { experimentId, backend: "slurm", host: "hpc3" },
    "agent_a",
  );
  assert.equal(launched.isError, undefined, launched.text);
  const runId = (launched.structuredContent as { run: { id: string } }).run.id;

  const stored = harness.store.getRun(runId);
  assert.ok(stored, "merged run exists");
  assert.equal(stored.phase, "running", "must not regress newer SSE phase");
  assert.equal(stored.launchedByAgentId, "agent_a");
  assert.equal(stored.workspaceId, "ws_1");
  assert.equal(stored.commitSha, harness.commitSha);
  assert.ok(stored.snapshotPath, "snapshot metadata preserved");
  assert.deepEqual(harness.store.getRunSubscribers(runId), ["agent_a"]);
  assert.ok(harness.paseo.appends("agent_a").length >= 1, "timeline card projected");
  assert.ok(
    harness.paseo.appends("agent_a").every((item) => item.id === `exp-run-${runId}`),
    "timeline card updates the same item id in place",
  );

  // Completing the run must now wake agent_a via the merged subscription.
  harness.backend.updateRun(stored.orxRunId!, {
    phase: "done",
    exitCode: 0,
    endedAt: stored.updatedAt + 1_000,
    updatedAt: stored.updatedAt + 1_000,
  });
  await waitFor(() => harness.paseo.sends("agent_a").length === 1, "merged-run wakeup");
});

test("project experiment mode separates everyday dev repos from active experiment projects", async (t) => {
  const harness = createHarness(t);

  // Fresh dev repo with no experiments or .orx marker stays quiet under auto mode.
  const initial = await harness.service.resolveProjectExperimentActivation(harness.repo);
  assert.equal(initial.mode, "auto");
  assert.equal(initial.active, false);
  assert.equal(initial.reason, "no_experiment_signals");

  // Explicit .orx marker activates auto mode.
  mkdirSync(path.join(harness.repo, ".orx"), { recursive: true });
  const withMarker = await harness.service.resolveProjectExperimentActivation(harness.repo);
  assert.equal(withMarker.active, true);
  assert.equal(withMarker.reason, "has_orx_marker");
  rmSync(path.join(harness.repo, ".orx"), { recursive: true, force: true });

  // Explicit On activates even without experiments; Off overrides everything.
  const enabled = await harness.service.setProjectMode(harness.repo, "on");
  assert.equal(enabled.mode, "on");
  assert.equal(enabled.active, true);
  assert.equal(enabled.reason, "enabled_by_project");

  await harness.runTool(
    "exp_create",
    { title: "Baseline", runCommand: "python train.py" },
    "agent_a",
  );
  const autoAfterExp = await harness.service.setProjectMode(harness.repo, "auto");
  assert.equal(autoAfterExp.active, true);
  assert.equal(autoAfterExp.reason, "has_experiments");

  const disabled = await harness.service.setProjectMode(harness.repo, "off");
  assert.equal(disabled.active, false);
  assert.equal(disabled.reason, "disabled_by_project");
});

test("buildAgentSystemPrompt includes dynamic compute summary and exp_guide serves L1 guides", async (t) => {
  const harness = createHarness(t);
  harness.backend.getComputeOverview = async () => ({
    defaultBackend: "slurm",
    defaultFlavor: null,
    configuredDefaultBackend: "slurm",
    configuredDefaultFlavor: null,
    targets: [
      { id: "local", configured: true, summary: "This machine", enabled: true },
      { id: "slurm", configured: true, summary: "Login node hpc3 / partition debug", enabled: true },
    ],
    localHardware: null,
  });

  const prompt = await harness.service.buildAgentSystemPrompt();
  assert.match(prompt, /NEVER run `orx` CLI commands directly in shell/);
  assert.match(prompt, /Normal shell:/);
  assert.match(prompt, /exp_create \+ exp_run:/);
  assert.match(prompt, /default=slurm \(Login node hpc3 \/ partition debug\)/);
  assert.match(prompt, /ready backends: local, slurm/);

  const metricsGuide = await harness.runTool("exp_guide", { topic: "metrics" }, "agent_a");
  assert.equal(metricsGuide.isError, undefined);
  assert.match(metricsGuide.text ?? "", /::orx::/);
  assert.match(metricsGuide.text ?? "", /orx_run\.py/);

  const treeGuide = await harness.runTool("exp_guide", { topic: "tree" }, "agent_a");
  assert.equal(treeGuide.isError, undefined);
  assert.match(treeGuide.text ?? "", /parentExperimentId/);
});

test("setProjectMode(on) registers the repository in orx and syncs external CLI experiments", async (t) => {
  const harness = createHarness(t);
  const externalParent = {
    orxExperimentId: "orx_ext_root",
    orxProjectId: "orx_project_1",
    parentOrxExperimentId: null,
    slug: "qwen-sft-baseline",
    title: "Qwen2.5-VL SFT baseline",
    description: "Created via orx CLI",
    runCommand: "bash scripts/train.sh",
    branchName: "orx/qwen-sft-baseline",
    archived: false,
    createdAt: 1000,
    updatedAt: 1500,
  };
  const externalChild = {
    orxExperimentId: "orx_ext_child",
    orxProjectId: "orx_project_1",
    parentOrxExperimentId: "orx_ext_root",
    slug: "qwen-sft-lr-low",
    title: "Lower LR sweep",
    description: null,
    runCommand: "bash scripts/train.sh",
    branchName: "orx/qwen-sft-lr-low",
    archived: false,
    createdAt: 2000,
    updatedAt: 2500,
  };
  const externalRun = snapshot({
    orxRunId: "orx_ext_run_1",
    orxExperimentId: "orx_ext_root",
    orxProjectId: "orx_project_1",
    phase: "running",
    backendKind: "slurm",
    backendLabel: "Slurm",
    host: "hpc3",
    command: "bash scripts/train.sh",
  });

  // Return child before parent intentionally to verify parent-first topological sorting.
  harness.backend.listExperiments = async () => [externalChild, externalParent];
  harness.backend.snapshots.set(externalRun.orxRunId, externalRun);

  const mode = await harness.service.setProjectMode(harness.repo, "on");
  assert.equal(mode.active, true);
  assert.equal(harness.backend.ensureProjectCalls.length, 1);
  assert.equal(harness.store.getProjectByRoot(mode.projectRoot)?.orxProjectId, "orx_project_1");

  // External experiments must show up in both workspace scope and exp_status!
  const workspaceView = await harness.service.listExperiments({
    scope: "workspace",
    workspaceId: "wks_1",
    projectRoot: harness.repo,
  });
  assert.equal(workspaceView.experiments.length, 2);
  assert.equal(workspaceView.runs.length, 1);
  assert.equal(workspaceView.runs[0]?.orxRunId, "orx_ext_run_1");
  const rootExp = workspaceView.experiments.find((e) => e.orxExperimentId === "orx_ext_root");
  const childExp = workspaceView.experiments.find((e) => e.orxExperimentId === "orx_ext_child");
  assert.ok(rootExp && childExp);
  assert.equal(childExp.parentExperimentId, rootExp.id);

  const statusTool = await harness.runTool("exp_status", {}, "agent_a");
  assert.equal(statusTool.isError, undefined, statusTool.text);
  assert.match(statusTool.text ?? "", /Qwen2\.5-VL SFT baseline/);
  assert.match(statusTool.text ?? "", /slurm/);
});

test("SSE run_changed for an unknown orx experiment imports it and broadcasts to workspace listeners", async (t) => {
  const harness = createHarness(t);
  const externalExp = {
    orxExperimentId: "orx_live_exp",
    orxProjectId: "orx_live_proj",
    parentOrxExperimentId: null,
    slug: "live-cli-exp",
    title: "Live CLI experiment",
    description: null,
    runCommand: "python train.py",
    branchName: "orx/live-cli-exp",
    archived: false,
    createdAt: 3000,
    updatedAt: 3000,
  };
  harness.backend.listProjects = async () => [
    { orxProjectId: "orx_live_proj", projectRoot: harness.repo, name: "repo" },
  ];
  harness.backend.listExperiments = async () => [externalExp];

  const received: string[] = [];
  const off = harness.service.addRunsListener(
    { workspaceId: "wks_1", projectRoot: harness.repo },
    (event) => {
      if (event.kind === "run_updated" && event.run) {
        received.push(event.run.orxRunId ?? "");
      }
    },
  );
  t.after(off);

  await harness.service.handleBackendEvent({
    type: "run_changed",
    orxRunId: "orx_live_run",
    snapshot: snapshot({
      orxRunId: "orx_live_run",
      orxExperimentId: "orx_live_exp",
      orxProjectId: "orx_live_proj",
      phase: "running",
      backendKind: "slurm",
      backendLabel: "Slurm",
      host: "hpc3",
    }),
  });

  assert.deepEqual(received, ["orx_live_run"]);
  const imported = harness.store.getExperimentByOrxId("orx_live_exp");
  assert.ok(imported);
  assert.equal(imported.title, "Live CLI experiment");
  const importedRun = harness.store.getRunByOrxId("orx_live_run");
  assert.ok(importedRun);
  assert.equal(importedRun.phase, "running");
});

test("syncProjectByOrxId delivers terminal card, wakeup, and broadcast without spamming unchanged runs", async (t) => {
  const harness = createHarness(t);
  const { experimentId, runId, orxRunId } = await createAndLaunch(
    harness,
    "agent_a",
    "SuperMimic H100",
  );
  const exp = harness.store.getExperiment(experimentId)!;

  // Simulate SSE missing the completion (e.g. plugin reloaded before finish):
  // mutate backend snapshot directly without emitting an SSE event.
  const finished = snapshot({
    ...harness.backend.snapshots.get(orxRunId)!,
    phase: "done",
    exitCode: 0,
    metrics: [{ key: "wm_loss", value: 0.0275, step: 600, unit: null }],
    flags: [
      {
        id: "f_stall",
        severity: "info",
        title: "No progress for 1m",
        summary: "No progress for 1m since step 550",
        settled: false,
      },
    ],
    endedAt: 5_000,
    updatedAt: 5_000,
  });
  harness.backend.snapshots.set(orxRunId, finished);
  harness.backend.listExperiments = async () => [
    {
      orxExperimentId: exp.orxExperimentId!,
      orxProjectId: exp.orxProjectId!,
      parentOrxExperimentId: null,
      slug: exp.slug,
      title: exp.title,
      description: exp.description ?? null,
      runCommand: exp.runCommand,
      branchName: exp.branchName ?? null,
      archived: false,
      createdAt: exp.createdAt,
      updatedAt: exp.updatedAt,
    },
  ];

  const broadcasts: string[] = [];
  const off = harness.service.addRunsListener({ agentId: "agent_a" }, (event) => {
    if (event.kind === "run_updated" && event.run) {
      broadcasts.push(`${event.run.id}:${event.run.phase}`);
    }
  });
  t.after(off);

  // Opening the panel / overview calls listExperiments -> syncProjectByOrxId.
  await harness.service.listExperiments({
    scope: "workspace",
    workspaceId: "ws_1",
    projectRoot: harness.repo,
  });

  await waitFor(
    () =>
      harness.paseo.sends("agent_a").length === 1 &&
      harness.paseo.appends("agent_a").at(-1)?.data.phase === "done",
    "syncProjectByOrxId wakes agent and updates card",
  );
  assert.deepEqual(broadcasts, [`${runId}:done`]);
  assert.match(harness.paseo.sends("agent_a")[0]?.text ?? "", new RegExp(runId));
  assert.match(harness.paseo.sends("agent_a")[0]?.text ?? "", /wm_loss=0\.0275/);

  // A second listExperiments sync with unchanged state must not spam cards or broadcasts.
  const appendsBefore = harness.paseo.appends("agent_a").length;
  await harness.service.listExperiments({
    scope: "workspace",
    workspaceId: "ws_1",
    projectRoot: harness.repo,
  });
  await settle();
  assert.equal(harness.paseo.appends("agent_a").length, appendsBefore);
  assert.equal(harness.paseo.sends("agent_a").length, 1);
  assert.equal(broadcasts.length, 1);
});

test("resumeBackgroundTracking and SSE reconnect reconcile active runs that finished while disconnected", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Reload survival");

  // Simulate a plugin hot-reload: dispose the old service while keeping the same SQLite DB & backend state.
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-exp-reload-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, "state.db");

  const firstStore = new ExperimentStore(dbPath);
  const firstOutbox = new OutboxDispatcher({
    store: firstStore,
    getSettings: () => settings(),
    retryIntervalMs: 0,
  });
  firstOutbox.attachPaseo(harness.paseo.asApi());
  const firstService = new ExperimentsService({
    store: firstStore,
    backend: harness.backend,
    outbox: firstOutbox,
    getSettings: () => settings(),
    snapshotDir: path.join(tmpDir, "snapshots"),
  });
  const exp = await firstService.createExperiment({
    projectRoot: harness.repo,
    workspaceId: "ws_1",
    agentId: "agent_reload",
    title: "Overnight run",
    runCommand: "python train.py",
  });
  const launched = await firstService.launchRun({
    experimentId: exp.id,
    workspaceId: "ws_1",
    agentId: "agent_reload",
    cwd: harness.repo,
  });
  firstStore.close();

  // While the plugin is down, the run completes in OpenResearch.
  harness.backend.snapshots.set(
    launched.orxRunId!,
    snapshot({
      ...harness.backend.snapshots.get(launched.orxRunId!)!,
      phase: "done",
      exitCode: 0,
      endedAt: 8_000,
      updatedAt: 8_000,
    }),
  );

  // Fresh plugin instance starts up without any UI panel open yet (`paseo` not attached yet).
  const reloadedStore = new ExperimentStore(dbPath);
  const reloadedOutbox = new OutboxDispatcher({
    store: reloadedStore,
    getSettings: () => settings(),
    retryIntervalMs: 0,
  });
  const reloadedService = new ExperimentsService({
    store: reloadedStore,
    backend: harness.backend,
    outbox: reloadedOutbox,
    getSettings: () => settings(),
    snapshotDir: path.join(tmpDir, "snapshots"),
  });
  t.after(async () => {
    await reloadedService.dispose();
  });

  reloadedService.resumeBackgroundTracking();
  await waitFor(
    () =>
      reloadedStore.getRun(launched.id)?.phase === "done" &&
      reloadedStore.listPendingOutboxForAgent("agent_reload").length === 1,
    "reloaded service reconciles active run into pending outbox",
  );

  // When a client connects or bootstrap attaches paseo, the card and wakeup both deliver.
  await reloadedService.bootstrap(harness.paseo.asApi());
  await waitFor(
    () =>
      harness.paseo.sends("agent_reload").length === 1 &&
      harness.paseo.appends("agent_reload").at(-1)?.data.phase === "done",
    "bootstrap flushes recovered wakeup and deferred timeline card",
  );

  // Also verify SSE reconnected reconciles the first harness's active run.
  harness.backend.snapshots.set(
    orxRunId,
    snapshot({
      ...harness.backend.snapshots.get(orxRunId)!,
      phase: "failed",
      exitCode: 1,
      endedAt: 9_000,
      updatedAt: 9_000,
    }),
  );
  await harness.service.handleBackendEvent({ type: "reconnected" });
  await waitFor(
    () =>
      harness.store.getRun(runId)?.phase === "failed" &&
      harness.paseo.sends("agent_a").length === 1,
    "SSE reconnected reconciles active run",
  );
});

test("exp_wake on an already-terminal run projects the card without triggering a spurious recovery wakeup", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Already finished");

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    endedAt: 4_000,
    updatedAt: 4_000,
  });
  await waitFor(() => harness.paseo.sends("agent_a").length === 1, "agent_a wakeup");

  const wake = await harness.runTool("exp_wake", { runId }, "agent_b");
  assert.equal(wake.isError, undefined, wake.text);
  assert.equal(harness.paseo.appends("agent_b").length, 1);

  const recovered = await harness.outbox.recoverMissedTerminalNotices();
  assert.equal(recovered, 0);
  await settle();
  assert.equal(harness.paseo.sends("agent_b").length, 0);
});

test("resumeBackgroundTracking clears stale busy flags from before reload without interrupting active turns", async (t) => {
  const harness = createHarness(t);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-exp-busy-reload-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, "state.db");

  const firstStore = new ExperimentStore(dbPath);
  const exp = firstStore.createExperiment({
    orxExperimentId: "orx_exp_busy",
    orxProjectId: "orx_proj_busy",
    projectRoot: harness.repo,
    workspaceId: "ws_1",
    title: "Stale busy recovery",
    runCommand: "python train.py",
  });
  // Agent whose turn finished while plugin was down (busy=1 stuck in SQLite, idle in Paseo).
  firstStore.createRun({
    orxRunId: "orx_run_idle_agent",
    experimentId: exp.id,
    projectRoot: harness.repo,
    workspaceId: "ws_1",
    launchedByAgentId: "agent_idle_after_reload",
    command: "python train.py",
    phase: "done",
    exitCode: 0,
    endedAt: 5_000,
    updatedAt: 5_000,
  });
  firstStore.setAgentBusy("agent_idle_after_reload", true, "ws_1");

  // Agent still running its turn in Paseo across the reload.
  firstStore.createRun({
    orxRunId: "orx_run_running_agent",
    experimentId: exp.id,
    projectRoot: harness.repo,
    workspaceId: "ws_1",
    launchedByAgentId: "agent_still_running",
    command: "python train.py",
    phase: "done",
    exitCode: 0,
    endedAt: 5_100,
    updatedAt: 5_100,
  });
  firstStore.setAgentBusy("agent_still_running", true, "ws_1");
  firstStore.close();

  harness.paseo.state("agent_idle_after_reload").status = "idle";
  harness.paseo.state("agent_still_running").status = "running";

  const reloadedStore = new ExperimentStore(dbPath);
  const reloadedOutbox = new OutboxDispatcher({
    store: reloadedStore,
    getSettings: () => settings(),
    retryIntervalMs: 0,
  });
  const reloadedService = new ExperimentsService({
    store: reloadedStore,
    backend: harness.backend,
    outbox: reloadedOutbox,
    getSettings: () => settings(),
    snapshotDir: path.join(tmpDir, "snapshots"),
  });
  t.after(async () => {
    await reloadedService.dispose();
  });

  reloadedService.resumeBackgroundTracking();
  await reloadedService.bootstrap(harness.paseo.asApi());

  await waitFor(
    () => harness.paseo.sends("agent_idle_after_reload").length === 1,
    "stale-busy idle agent wakes after reload",
  );
  await settle();
  assert.equal(harness.paseo.sends("agent_still_running").length, 0);
  assert.equal(reloadedStore.getAgentState("agent_still_running")?.busy, true);
});

test("post-terminal metrics refresh timeline cards without duplicate wakeups and unchanged SSE replays are ignored", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Post-terminal metrics");

  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    metrics: [],
    endedAt: 4_000,
    updatedAt: 4_000,
  });
  await waitFor(
    () =>
      harness.paseo.sends("agent_a").length === 1 &&
      harness.paseo.appends("agent_a").at(-1)?.data.phase === "done",
    "initial terminal wakeup",
  );

  // Unchanged SSE replay (e.g. `event: snapshot` on reconnect) must not spam timeline or broadcasts.
  const appendsBeforeReplay = harness.paseo.appends("agent_a").length;
  const broadcasts: string[] = [];
  const off = harness.service.addRunsListener({ agentId: "agent_a" }, (event) => {
    if (event.kind === "run_updated" && event.run) broadcasts.push(event.run.id);
  });
  t.after(off);

  await harness.service.handleBackendEvent({
    type: "run_changed",
    orxRunId,
    snapshot: harness.backend.snapshots.get(orxRunId)!,
  });
  await settle();
  assert.equal(harness.paseo.appends("agent_a").length, appendsBeforeReplay);
  assert.equal(broadcasts.length, 0);
  assert.equal(harness.paseo.sends("agent_a").length, 1);

  // Metrics arriving after terminal phase refresh the card without sending a second wakeup.
  harness.backend.updateRun(orxRunId, {
    phase: "done",
    exitCode: 0,
    metrics: [{ key: "wm_loss", value: 0.021, step: 800, unit: null }],
    endedAt: 4_000,
    updatedAt: 4_500,
  });
  await waitFor(
    () => harness.paseo.appends("agent_a").length === appendsBeforeReplay + 1,
    "post-terminal metrics card refresh",
  );
  await settle();
  assert.equal(harness.paseo.sends("agent_a").length, 1);
  assert.deepEqual(broadcasts, [runId]);
});

test("getRun with readerAgentId suppresses duplicate wakeup for the reader while waking other subscribers", async (t) => {
  const harness = createHarness(t);
  const { runId, orxRunId } = await createAndLaunch(harness, "agent_a", "Reader dedupe");
  await harness.service.subscribeRunToAgent(runId, "agent_b");

  // Mutate backend snapshot directly to done without SSE delivery.
  harness.backend.snapshots.set(
    orxRunId,
    snapshot({
      ...harness.backend.snapshots.get(orxRunId)!,
      phase: "done",
      exitCode: 0,
      endedAt: 6_000,
      updatedAt: 6_000,
    }),
  );

  // agent_a reads status directly (even without busy=true): must NOT wake agent_a, MUST wake agent_b.
  const res = await harness.service.getRun(runId, "agent_a");
  assert.equal(res.run.phase, "done");
  await waitFor(() => harness.paseo.sends("agent_b").length === 1, "other subscriber wakes");
  await settle();
  assert.equal(harness.paseo.sends("agent_a").length, 0);
  assert.equal(harness.paseo.appends("agent_a").at(-1)?.data.phase, "done");
  assert.equal(harness.paseo.appends("agent_b").at(-1)?.data.phase, "done");
});
