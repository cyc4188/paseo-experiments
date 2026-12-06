import { z } from "zod";

export const RunPhaseSchema = z.enum([
  "submitting",
  "starting",
  "running",
  "done",
  "failed",
  "cancelled",
  "lost",
]);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

export const TERMINAL_PHASES: ReadonlySet<RunPhase> = new Set([
  "done",
  "failed",
  "cancelled",
  "lost",
]);

export function isTerminalPhase(phase: RunPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

export function isActivePhase(phase: RunPhase): boolean {
  return !TERMINAL_PHASES.has(phase);
}

export const RunContactSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("live") }),
  z.object({
    type: z.literal("unreachable"),
    since: z.number(),
    cause: z.string(),
  }),
  z.object({
    type: z.literal("needs_auth"),
    since: z.number(),
    cause: z.string(),
  }),
  z.object({
    type: z.literal("unreconciled"),
    since: z.number(),
    detail: z.string(),
  }),
  z.object({
    type: z.literal("stopping"),
    since: z.number(),
    count: z.number(),
  }),
]);
export type RunContact = z.infer<typeof RunContactSchema>;

export const FlagChoiceSchema = z.enum(["keep", "stop", "ask"]);
export type FlagChoice = z.infer<typeof FlagChoiceSchema>;

export const FlagSummarySchema = z.object({
  id: z.string(),
  severity: z.string(),
  title: z.string(),
  summary: z.string(),
  settled: z.boolean(),
  choice: FlagChoiceSchema.nullable().optional(),
  reason: z.string().nullable().optional(),
  createdAt: z.number().optional(),
});
export type FlagSummary = z.infer<typeof FlagSummarySchema>;

export const MetricPointSchema = z.object({
  key: z.string(),
  value: z.number(),
  step: z.number().nullable().optional(),
  unit: z.string().nullable().optional(),
});
export type MetricPoint = z.infer<typeof MetricPointSchema>;

export const ExperimentRecordSchema = z.object({
  id: z.string(),
  orxExperimentId: z.string().nullable().optional(),
  orxProjectId: z.string().nullable().optional(),
  projectRoot: z.string(),
  workspaceId: z.string().nullable().optional(),
  parentExperimentId: z.string().nullable().optional(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  runCommand: z.string(),
  branchName: z.string().nullable().optional(),
  gitRef: z.string().nullable().optional(),
  createdByAgentId: z.string().nullable().optional(),
  archived: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ExperimentRecord = z.infer<typeof ExperimentRecordSchema>;

export const RunRecordSchema = z.object({
  id: z.string(),
  orxRunId: z.string().nullable().optional(),
  experimentId: z.string(),
  projectRoot: z.string(),
  workspaceId: z.string().nullable().optional(),
  launchedByAgentId: z.string().nullable().optional(),
  phase: RunPhaseSchema,
  contact: RunContactSchema,
  backendKind: z.string(),
  backendLabel: z.string(),
  host: z.string().nullable().optional(),
  command: z.string(),
  commitSha: z.string().nullable().optional(),
  snapshotPath: z.string().nullable().optional(),
  snapshotSha256: z.string().nullable().optional(),
  exitCode: z.number().nullable().optional(),
  cancelling: z.boolean(),
  cancelReason: z.string().nullable().optional(),
  waitingReason: z.string().nullable().optional(),
  cancelError: z.string().nullable().optional(),
  lostReason: z.string().nullable().optional(),
  resultMarkdown: z.string().nullable().optional(),
  metrics: z.array(MetricPointSchema),
  flags: z.array(FlagSummarySchema),
  createdAt: z.number(),
  startedAt: z.number().nullable().optional(),
  updatedAt: z.number(),
  endedAt: z.number().nullable().optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const ExperimentScopeSchema = z.enum(["agent", "workspace", "project"]);
export type ExperimentScope = z.infer<typeof ExperimentScopeSchema>;

export const ProjectExperimentModeSchema = z.enum(["auto", "on", "off"]);
export type ProjectExperimentMode = z.infer<typeof ProjectExperimentModeSchema>;

export const ProjectModeInfoSchema = z.object({
  projectRoot: z.string(),
  mode: ProjectExperimentModeSchema,
  active: z.boolean(),
  reason: z.enum([
    "enabled_by_project",
    "disabled_by_project",
    "has_experiments",
    "linked_orx_project",
    "has_orx_marker",
    "no_experiment_signals",
  ]),
});
export type ProjectModeInfo = z.infer<typeof ProjectModeInfoSchema>;

export const OutboxStatusSchema = z.enum(["pending", "sent", "retired", "failed"]);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const OutboxNoticeKindSchema = z.enum(["terminal", "flag", "attention", "recovered"]);
export type OutboxNoticeKind = z.infer<typeof OutboxNoticeKindSchema>;

export const ComputeHostStatusSchema = z.enum([
  "idle",
  "connecting",
  "live",
  "backoff",
  "needs_auth",
]);
export type ComputeHostStatus = z.infer<typeof ComputeHostStatusSchema>;

export const ComputeHostSchema = z.object({
  alias: z.string(),
  root: z.string(),
  status: ComputeHostStatusSchema,
  authClass: z.enum(["key", "interactive"]).nullable().optional(),
  sinceMs: z.number().nullable().optional(),
  nextRetryMs: z.number().nullable().optional(),
  cause: z.string().nullable().optional(),
});
export type ComputeHost = z.infer<typeof ComputeHostSchema>;

export const ComputeTargetIdSchema = z.enum([
  "local",
  "ssh",
  "slurm",
  "ray",
  "k8s",
  "hf",
  "modal",
  "tinker",
  "vercel",
  "openresearch",
]);
export type ComputeTargetId = z.infer<typeof ComputeTargetIdSchema>;

export const ComputeTargetSummarySchema = z.object({
  id: ComputeTargetIdSchema,
  configured: z.boolean(),
  summary: z.string(),
  enabled: z.boolean().default(true),
  disabledReason: z.string().nullable().optional(),
  fromEnvironmentTab: z.boolean().optional(),
  signedIn: z.boolean().optional(),
  unverified: z.boolean().optional(),
});
export type ComputeTargetSummary = z.infer<typeof ComputeTargetSummarySchema>;

export const LocalHardwareInfoSchema = z.object({
  hostname: z.string().nullable().optional(),
  os: z.string().nullable().optional(),
  arch: z.string().nullable().optional(),
  chip: z.string().nullable().optional(),
  cpuCount: z.number().nullable().optional(),
  memBytes: z.number().nullable().optional(),
  gpus: z.array(z.unknown()).default([]),
});
export type LocalHardwareInfo = z.infer<typeof LocalHardwareInfoSchema>;

export const ComputeOverviewSchema = z.object({
  defaultBackend: z.string(),
  defaultFlavor: z.string().nullable().optional(),
  configuredDefaultBackend: z.string().nullable().optional(),
  configuredDefaultFlavor: z.string().nullable().optional(),
  targets: z.array(ComputeTargetSummarySchema),
  localHardware: LocalHardwareInfoSchema.nullable().optional(),
});
export type ComputeOverview = z.infer<typeof ComputeOverviewSchema>;

export const SshHostLastTestSchema = z.object({
  host: z.string().optional(),
  reachable: z.boolean(),
  toolsFound: z.boolean(),
  missingTools: z.array(z.string()).default([]),
  error: z.string().nullable().optional(),
  testedAt: z.number().nullable().optional(),
  container: z
    .object({
      reference: z.string(),
      ready: z.boolean(),
      error: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type SshHostLastTest = z.infer<typeof SshHostLastTestSchema>;

export const SshHostEntrySchema = z.object({
  host: z.string(),
  hostname: z.string().nullable().optional(),
  user: z.string().nullable().optional(),
  port: z.string().nullable().optional(),
  identityFile: z.string().nullable().optional(),
  saved: z.boolean().optional(),
  container: z.string().nullable().optional(),
  remoteRoot: z.string().nullable().optional(),
  keepRemoteRuns: z.boolean().optional(),
  lastTest: SshHostLastTestSchema.nullable().optional(),
});
export type SshHostEntry = z.infer<typeof SshHostEntrySchema>;

export const ComputeTestResultSchema = z.object({
  backend: ComputeTargetIdSchema,
  ready: z.boolean(),
  summary: z.string(),
  error: z.string().nullable().optional(),
  partitions: z.array(z.string()).optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ComputeTestResult = z.infer<typeof ComputeTestResultSchema>;

/**
 * Lightweight timeline projection stored in Paseo daemon memory (must stay well below 64 KiB).
 */
export const RUN_TIMELINE_KIND = "experiment-run";
export const RUN_TIMELINE_VERSION = 1;

export const RunTimelineCardDataSchema = z.object({
  runId: z.string(),
  experimentId: z.string(),
  experimentTitle: z.string(),
  workspaceId: z.string().nullable().optional(),
  phase: RunPhaseSchema,
  contact: RunContactSchema,
  backendKind: z.string(),
  backendLabel: z.string(),
  host: z.string().nullable().optional(),
  command: z.string(),
  durationSecs: z.number(),
  exitCode: z.number().nullable().optional(),
  cancelling: z.boolean(),
  waitingReason: z.string().nullable().optional(),
  metrics: z.array(MetricPointSchema),
  openFlagsCount: z.number(),
  summary: z.string().nullable().optional(),
  updatedAt: z.number(),
});
export type RunTimelineCardData = z.infer<typeof RunTimelineCardDataSchema>;

export const ActiveCountsSchema = z.object({
  running: z.number(),
  flagged: z.number(),
  total: z.number(),
});
export type ActiveCounts = z.infer<typeof ActiveCountsSchema>;

export const OverviewActiveRunSchema = z.object({
  run: RunRecordSchema,
  experimentTitle: z.string(),
  projectName: z.string(),
});
export type OverviewActiveRun = z.infer<typeof OverviewActiveRunSchema>;

export const ProjectOverviewSummarySchema = z.object({
  projectRoot: z.string(),
  name: z.string(),
  mode: ProjectExperimentModeSchema,
  orxProjectId: z.string().nullable(),
  experimentCount: z.number(),
  runningCount: z.number(),
  flaggedCount: z.number(),
  totalRuns: z.number(),
  latestRun: RunRecordSchema.nullable(),
  latestExperimentTitle: z.string().nullable(),
  lastActivityAt: z.number(),
  workspaceIds: z.array(z.string()),
});
export type ProjectOverviewSummary = z.infer<typeof ProjectOverviewSummarySchema>;

export const ExperimentsOverviewSchema = z.object({
  activeRuns: z.array(OverviewActiveRunSchema),
  projects: z.array(ProjectOverviewSummarySchema),
});
export type ExperimentsOverview = z.infer<typeof ExperimentsOverviewSchema>;
