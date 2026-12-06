import {
  defineAttachmentSource,
  defineRpc,
  defineSubscription,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";
import {
  ActiveCountsSchema,
  ComputeHostSchema,
  ComputeOverviewSchema,
  ComputeTargetIdSchema,
  ComputeTestResultSchema,
  ExperimentRecordSchema,
  ExperimentScopeSchema,
  ExperimentsOverviewSchema,
  FlagChoiceSchema,
  ProjectExperimentModeSchema,
  ProjectModeInfoSchema,
  RunContactSchema,
  RunPhaseSchema,
  RunRecordSchema,
} from "./types";

export const bootstrapRpc = defineRpc({
  name: "experiments.bootstrap",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    orxAvailable: z.boolean(),
    orxVersion: z.string().nullable(),
    orxBinaryPath: z.string().nullable(),
    serverRunning: z.boolean(),
    serverPort: z.number().nullable(),
    dbPath: z.string(),
  }),
});

export const listExperimentsRpc = defineRpc({
  name: "experiments.list",
  input: z.object({
    scope: ExperimentScopeSchema.default("workspace"),
    agentId: z.string().optional(),
    workspaceId: z.string().optional(),
    projectRoot: z.string().optional(),
    includeArchived: z.boolean().default(false),
  }),
  output: z.object({
    experiments: z.array(ExperimentRecordSchema),
    runs: z.array(RunRecordSchema),
    activeCounts: ActiveCountsSchema,
  }),
});

export const experimentsOverviewRpc = defineRpc({
  name: "experiments.overview",
  input: z.object({}),
  output: ExperimentsOverviewSchema,
});

export const createExperimentRpc = defineRpc({
  name: "experiments.create",
  input: z.object({
    projectRoot: z.string().min(1),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    title: z.string().min(1),
    description: z.string().optional(),
    runCommand: z.string().min(1),
    parentExperimentId: z.string().optional(),
    baseline: z.boolean().optional(),
  }),
  output: z.object({
    experiment: ExperimentRecordSchema,
  }),
});

export const launchRunRpc = defineRpc({
  name: "experiments.run",
  input: z.object({
    experimentId: z.string().min(1),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    backend: z.string().optional(),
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
  output: z.object({
    run: RunRecordSchema,
  }),
});

export const cancelRunRpc = defineRpc({
  name: "experiments.cancel",
  input: z.object({
    runId: z.string().min(1),
    reason: z.string().optional(),
    agentId: z.string().optional(),
  }),
  output: z.object({
    run: RunRecordSchema,
  }),
});

export const getRunRpc = defineRpc({
  name: "experiments.get_run",
  input: z.object({
    runId: z.string().min(1),
  }),
  output: z.object({
    run: RunRecordSchema,
    experiment: ExperimentRecordSchema.nullable(),
    subscriberAgentIds: z.array(z.string()),
  }),
});

export const readLogsRpc = defineRpc({
  name: "experiments.logs",
  input: z.object({
    runId: z.string().min(1),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    tailBytes: z.number().int().positive().max(1024 * 1024).optional(),
  }),
  output: z.object({
    text: z.string(),
    start: z.number(),
    end: z.number(),
    totalBytes: z.number().nullable(),
    eof: z.boolean(),
    truncated: z.boolean(),
  }),
});

export const chooseFlagRpc = defineRpc({
  name: "experiments.flag",
  input: z.object({
    runId: z.string().min(1),
    flagId: z.string().min(1),
    choice: FlagChoiceSchema,
    reason: z.string().optional(),
    agentId: z.string().optional(),
  }),
  output: z.object({
    run: RunRecordSchema,
  }),
});

export const agentSummaryRpc = defineRpc({
  name: "experiments.agent_summary",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    counts: ActiveCountsSchema,
    latestRun: RunRecordSchema.nullable(),
  }),
});

export const workspaceSummaryRpc = defineRpc({
  name: "experiments.workspace_summary",
  input: z.object({
    workspaceId: z.string().min(1),
    projectRoot: z.string().optional(),
  }),
  output: z.object({
    counts: ActiveCountsSchema,
  }),
});

export const projectModeRpc = defineRpc({
  name: "experiments.project_mode",
  input: z.object({
    projectRoot: z.string().min(1),
  }),
  output: ProjectModeInfoSchema,
});

export const setProjectModeRpc = defineRpc({
  name: "experiments.set_project_mode",
  input: z.object({
    projectRoot: z.string().min(1),
    mode: ProjectExperimentModeSchema,
  }),
  output: ProjectModeInfoSchema,
});

export const computeStatusRpc = defineRpc({
  name: "experiments.compute_status",
  input: z.object({}),
  output: z.object({
    orxAvailable: z.boolean(),
    orxVersion: z.string().nullable(),
    orxBinaryPath: z.string().nullable(),
    serverRunning: z.boolean(),
    serverPort: z.number().nullable(),
    hosts: z.array(ComputeHostSchema),
    activeRuns: z.array(RunRecordSchema),
  }),
});

export const retryHostRpc = defineRpc({
  name: "experiments.retry_host",
  input: z.object({
    alias: z.string().min(1),
  }),
  output: z.object({
    host: ComputeHostSchema,
  }),
});

export const computeOverviewRpc = defineRpc({
  name: "experiments.compute_overview",
  input: z.object({}),
  output: ComputeOverviewSchema,
});

export const setComputeDefaultRpc = defineRpc({
  name: "experiments.compute_set_default",
  input: z.object({
    backend: ComputeTargetIdSchema.nullable(),
    flavor: z.string().nullable().optional(),
  }),
  output: ComputeOverviewSchema,
});

export const getComputeBackendRpc = defineRpc({
  name: "experiments.compute_get_backend",
  input: z.object({
    backend: ComputeTargetIdSchema,
  }),
  output: z.object({
    backend: ComputeTargetIdSchema,
    detail: z.record(z.string(), z.unknown()),
  }),
});

export const configureComputeBackendRpc = defineRpc({
  name: "experiments.compute_configure_backend",
  input: z.object({
    backend: ComputeTargetIdSchema,
    config: z.record(z.string(), z.unknown()),
  }),
  output: z.object({
    backend: ComputeTargetIdSchema,
    detail: z.record(z.string(), z.unknown()),
  }),
});

export const manageSshHostRpc = defineRpc({
  name: "experiments.compute_manage_ssh_host",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("add"),
      command: z.string().min(1),
    }),
    z.object({
      action: z.literal("remove"),
      host: z.string().min(1),
    }),
  ]),
  output: z.object({
    host: z.string(),
    detail: z.record(z.string(), z.unknown()),
  }),
});

export const testComputeBackendRpc = defineRpc({
  name: "experiments.compute_test_backend",
  input: z.object({
    backend: ComputeTargetIdSchema,
    host: z.string().optional(),
    container: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
  }),
  output: ComputeTestResultSchema,
});

export const logStreamSubscription = defineSubscription({
  name: "experiments.log_stream",
  input: z.object({
    runId: z.string().min(1),
    fromByte: z.number().int().nonnegative().optional(),
  }),
  event: z.object({
    kind: z.enum(["chunk", "status", "reset", "eof", "error"]),
    text: z.string().optional(),
    offset: z.number().optional(),
    phase: RunPhaseSchema.optional(),
    contact: RunContactSchema.optional(),
    message: z.string().optional(),
  }),
});

export const runsEventsSubscription = defineSubscription({
  name: "experiments.events",
  input: z.object({
    workspaceId: z.string().optional(),
    projectRoot: z.string().optional(),
    agentId: z.string().optional(),
  }),
  event: z.object({
    kind: z.enum(["snapshot", "run_updated", "experiment_updated"]),
    run: RunRecordSchema.optional(),
    experiment: ExperimentRecordSchema.optional(),
    activeCounts: ActiveCountsSchema.optional(),
  }),
});

export const searchRunsRpc = defineRpc({
  name: "experiments.search_attachment",
  input: z.object({
    query: z.string(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

export const experimentRunAttachmentSource = defineAttachmentSource({
  id: "experiment-run",
  title: "Experiment run",
  icon: "FlaskConical",
  pickerTitle: "Attach experiment run",
  searchPlaceholder: "Search by run ID, experiment title, or status",
  search: searchRunsRpc,
});
