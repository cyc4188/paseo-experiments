import type {
  ComputeHost,
  ComputeOverview,
  ComputeTargetId,
  ComputeTestResult,
  FlagChoice,
  FlagSummary,
  MetricPoint,
  RunContact,
  RunPhase,
} from "../shared/types";

export interface BackendHealth {
  orxAvailable: boolean;
  orxVersion: string | null;
  orxBinaryPath: string | null;
  serverRunning: boolean;
  serverPort: number | null;
}

export interface CreateExperimentBackendInput {
  projectRoot: string;
  title: string;
  description?: string;
  runCommand: string;
  parentOrxExperimentId?: string;
  baseline?: boolean;
}

export interface CreateExperimentBackendResult {
  orxProjectId: string;
  orxExperimentId: string;
  slug: string;
  branchName: string | null;
}

export interface BackendProjectSummary {
  orxProjectId: string;
  projectRoot: string;
  name?: string;
}

export interface BackendExperimentSummary {
  orxExperimentId: string;
  orxProjectId: string;
  parentOrxExperimentId: string | null;
  slug: string;
  title: string;
  description: string | null;
  runCommand: string;
  branchName: string | null;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SubmitRunBackendInput {
  orxProjectId: string;
  orxExperimentId: string;
  projectRoot: string;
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
}

export interface BackendRunSnapshot {
  orxRunId: string;
  orxExperimentId: string;
  orxProjectId: string;
  phase: RunPhase;
  contact: RunContact;
  backendKind: string;
  backendLabel: string;
  host: string | null;
  command: string;
  commitSha: string | null;
  exitCode: number | null;
  cancelling: boolean;
  cancelReason: string | null;
  waitingReason: string | null;
  cancelError: string | null;
  lostReason: string | null;
  resultMarkdown: string | null;
  metrics: MetricPoint[];
  flags: FlagSummary[];
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  endedAt: number | null;
}

export interface LogReadResult {
  text: string;
  start: number;
  end: number;
  totalBytes: number | null;
  eof: boolean;
  truncated: boolean;
  ident?: string;
}

export interface BackendEvent {
  type: "run_changed" | "log_grew" | "flag_changed" | "disconnected" | "reconnected";
  orxRunId?: string;
  snapshot?: BackendRunSnapshot;
  error?: string;
}

export interface RunBackend {
  getHealth(): Promise<BackendHealth>;
  ensureReady(): Promise<BackendHealth>;
  ensureProject(projectRoot: string): Promise<{ orxProjectId: string }>;
  findProject?(projectRoot: string): Promise<BackendProjectSummary | null>;
  listProjects?(): Promise<BackendProjectSummary[]>;
  listExperiments?(orxProjectId: string): Promise<BackendExperimentSummary[]>;
  createExperiment(input: CreateExperimentBackendInput): Promise<CreateExperimentBackendResult>;
  submitRun(input: SubmitRunBackendInput): Promise<BackendRunSnapshot>;
  getRun(orxRunId: string): Promise<BackendRunSnapshot | null>;
  listRuns(filter?: { orxProjectId?: string; orxExperimentId?: string }): Promise<BackendRunSnapshot[]>;
  cancelRun(orxRunId: string, reason?: string): Promise<BackendRunSnapshot>;
  readLogs(
    orxRunId: string,
    options?: { start?: number; end?: number; tailBytes?: number; ident?: string },
  ): Promise<LogReadResult>;
  chooseFlag(
    orxRunId: string,
    flagId: string,
    choice: FlagChoice,
    reason?: string,
  ): Promise<BackendRunSnapshot>;
  listComputeHosts(): Promise<ComputeHost[]>;
  retryComputeHost(alias: string): Promise<ComputeHost>;
  getComputeOverview?(): Promise<ComputeOverview>;
  setComputeDefault?(backend: ComputeTargetId | null, flavor?: string | null): Promise<ComputeOverview>;
  getComputeBackend?(backend: ComputeTargetId): Promise<Record<string, unknown>>;
  configureComputeBackend?(
    backend: ComputeTargetId,
    config: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  addSshHost?(command: string): Promise<{ host: string; detail: Record<string, unknown> }>;
  removeSshHost?(host: string): Promise<{ host: string; detail: Record<string, unknown> }>;
  testComputeBackend?(
    backend: ComputeTargetId,
    options?: { host?: string; container?: string | null; address?: string | null },
  ): Promise<ComputeTestResult>;
  subscribeEvents(
    onEvent: (event: BackendEvent) => void,
    signal: AbortSignal,
    filter?: { orxRunId?: string; follow?: boolean },
  ): Promise<void>;
  dispose(): Promise<void>;
}
