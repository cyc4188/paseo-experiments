import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  BackendEvent,
  BackendExperimentSummary,
  BackendHealth,
  BackendProjectSummary,
  BackendRunSnapshot,
  CreateExperimentBackendInput,
  CreateExperimentBackendResult,
  LogReadResult,
  RunBackend,
  SubmitRunBackendInput,
} from "./backend";
import type {
  ComputeHost,
  ComputeOverview,
  ComputeTargetId,
  ComputeTargetSummary,
  ComputeTestResult,
  FlagChoice,
  FlagSummary,
  LocalHardwareInfo,
  MetricPoint,
  RunContact,
  RunPhase,
} from "../shared/types";
import type { ExperimentsSettings } from "../shared/settings";

const DEFAULT_SETTINGS: ExperimentsSettings = {
  orxBinaryPath: "",
  orxDataDir: "",
  autoWakeup: true,
  injectAgentTools: true,
};

// ---------------------------------------------------------------------------
// Discovery protocol (matches src/commands/remote_host.rs)
// ---------------------------------------------------------------------------

export interface ServerDescriptor {
  instance: string;
  pid: number;
  starttime: number;
  port: number;
  version: string;
  proto: number;
  token: string;
}

export interface ServerEndpoint {
  baseUrl: string;
  token: string;
  instance?: string;
  port: number | null;
  version?: string;
  pid?: number;
}

export function computeHelloProof(token: string, instance: string, nonce: string): string {
  return createHmac("sha256", token)
    .update(`${instance}\0${nonce}`)
    .digest("base64");
}

export function verifyHelloResponse(
  descriptor: Pick<ServerDescriptor, "token" | "instance">,
  nonce: string,
  helloPayload: unknown,
): boolean {
  if (!helloPayload || typeof helloPayload !== "object") return false;
  const hello = helloPayload as Record<string, unknown>;
  if (hello.proto !== 2) return false;
  if (typeof hello.instance !== "string" || hello.instance !== descriptor.instance) {
    return false;
  }
  if (typeof hello.proof !== "string") return false;
  const expected = Buffer.from(computeHelloProof(descriptor.token, descriptor.instance, nonce));
  const provided = Buffer.from(hello.proof);
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

export interface SseFrame {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export interface SseParseResult {
  frames: SseFrame[];
  rest: string;
}

/**
 * Parse complete SSE frames from `buffer` and return any unfinished tail in `rest`.
 * Handles CRLF/LF, multi-line `data:` fields and comment/keep-alive frames.
 */
export function parseSseChunk(buffer: string): SseParseResult {
  const frames: SseFrame[] = [];
  let rest = buffer;
  const separator = /\r?\n\r?\n/;
  for (;;) {
    const match = separator.exec(rest);
    if (!match) break;
    const block = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    const frame = parseSseBlock(block);
    if (frame) frames.push(frame);
  }
  return { frames, rest };
}

function parseSseBlock(block: string): SseFrame | null {
  if (!block) return null;
  let event = "message";
  let id: string | undefined;
  let retry: number | undefined;
  const data: string[] = [];
  let sawField = false;

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine;
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        event = value;
        sawField = true;
        break;
      case "data":
        data.push(value);
        sawField = true;
        break;
      case "id":
        id = value;
        sawField = true;
        break;
      case "retry": {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) retry = parsed;
        sawField = true;
        break;
      }
      default:
        break;
    }
  }

  if (!sawField) return null;
  return {
    event: event || "message",
    data: data.join("\n"),
    ...(id === undefined ? {} : { id }),
    ...(retry === undefined ? {} : { retry }),
  };
}

// ---------------------------------------------------------------------------
// Snapshot mapping
// ---------------------------------------------------------------------------

const PHASES: ReadonlySet<string> = new Set([
  "submitting",
  "starting",
  "running",
  "done",
  "failed",
  "cancelled",
  "lost",
]);

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function mapContact(raw: Record<string, unknown>, phase: RunPhase): RunContact {
  const contactValue = raw.contact;
  const contact = typeof contactValue === "string" ? { type: contactValue } : asRecord(contactValue);
  const type = asString(contact?.type);

  switch (type) {
    case "unreachable":
      return {
        type: "unreachable",
        since: asNumber(contact?.since) ?? 0,
        cause: asString(contact?.cause) ?? "unreachable",
      };
    case "needs_auth":
      return {
        type: "needs_auth",
        since: asNumber(contact?.since) ?? 0,
        cause: asString(contact?.cause) ?? "needs_auth",
      };
    case "unreconciled":
      return {
        type: "unreconciled",
        since: asNumber(contact?.since) ?? 0,
        detail: asString(contact?.detail) ?? "unreconciled",
      };
    case "stopping":
      return {
        type: "stopping",
        since: asNumber(contact?.since) ?? 0,
        count: asNumber(contact?.count) ?? 1,
      };
    case "live":
      return { type: "live" };
    default:
      break;
  }

  if (raw.cancelling === true && !isTerminalPhase(phase)) {
    return {
      type: "stopping",
      since: asNumber(raw.updatedAt) ?? 0,
      count: 1,
    };
  }
  return { type: "live" };
}

function isTerminalPhase(phase: RunPhase): boolean {
  return phase === "done" || phase === "failed" || phase === "cancelled" || phase === "lost";
}

function backendLabel(kind: string, host: string | null): string {
  const labels: Record<string, string> = {
    local: "Local",
    ssh: "SSH",
    ssh_job: "SSH job",
    slurm: "Slurm",
    slurm_job: "Slurm",
    k8s: "Kubernetes",
    k8s_job: "Kubernetes",
    hf: "Hugging Face",
    hf_job: "Hugging Face",
    modal: "Modal",
    modal_job: "Modal",
    openresearch: "OpenResearch",
    openresearch_job: "OpenResearch",
    ray: "Ray",
    ray_job: "Ray",
    vercel: "Vercel",
    vercel_job: "Vercel",
    tinker: "Tinker",
  };
  const base = labels[kind] ?? kind;
  return host && kind !== "local" ? `${base} (${host})` : base;
}

function mapMetricPoints(value: unknown): MetricPoint[] {
  if (Array.isArray(value)) {
    const points: MetricPoint[] = [];
    for (const item of value) {
      const record = asRecord(item);
      const key =
        asString(record?.key) ?? asString(record?.name) ?? asString(record?.metric);
      const point = asNumber(record?.value ?? record?.y ?? record?.last);
      if (!key || point === null) continue;
      points.push({
        key,
        value: point,
        step: asNumber(record?.step ?? record?.x),
        unit: asString(record?.unit),
      });
    }
    return points;
  }
  const record = asRecord(value);
  if (!record) return [];
  const points: MetricPoint[] = [];
  for (const [key, rawValue] of Object.entries(record)) {
    const point = asNumber(rawValue);
    if (point === null) continue;
    points.push({ key, value: point, step: null, unit: null });
  }
  return points;
}

function mapMonitorSummaryMetrics(monitor: Record<string, unknown> | null): MetricPoint[] {
  if (!monitor) return [];
  const signals = asRecord(monitor.signals);
  const bindings = asRecord(monitor.bindings);
  const headline = asRecord(monitor.headline);
  const stage = asRecord(monitor.stage);
  const step = asNumber(stage?.done);

  const byKey = new Map<string, MetricPoint>();
  const addPoint = (key: string, rawValue: unknown): void => {
    if (!key || key.endsWith(".vs") || key.startsWith("count:")) return;
    const numeric = asNumber(rawValue);
    if (numeric === null) return;
    const spec = asRecord(signals?.[key]);
    const scale = asNumber(spec?.scale);
    const value = scale !== null ? numeric * scale : numeric;
    const unit = asString(spec?.unit);
    byKey.set(key, { key, value, step, unit });
  };

  // Put the headline metric first so timeline cards and compact summaries lead with it.
  const headlineName = asString(headline?.name);
  if (headlineName) {
    addPoint(headlineName, headline?.value ?? bindings?.[headlineName]);
  }
  if (bindings) {
    for (const [key, rawValue] of Object.entries(bindings)) {
      if (!byKey.has(key)) addPoint(key, rawValue);
    }
  }
  return [...byKey.values()];
}

function mapFlags(value: unknown): FlagSummary[] {
  if (!Array.isArray(value)) return [];
  const flags: FlagSummary[] = [];
  for (const item of value) {
    const flag = asRecord(item);
    if (!flag) continue;
    const id = asString(flag.id);
    if (!id) continue;
    const text =
      asString(flag.text) ?? asString(flag.template) ?? asString(flag.detail) ?? "";
    const firstLine = text.split(/\r?\n/)[0]?.replace(/\*\*/g, "").trim();
    const state = asString(flag.state) ?? "";
    const choiceValue = flag.choice;
    const choiceRecord = asRecord(choiceValue);
    const rawChoice = asString(choiceValue) ?? asString(choiceRecord?.c);
    const choice: FlagChoice | null =
      rawChoice === "keep" || rawChoice === "stop" || rawChoice === "ask"
        ? rawChoice
        : null;
    const reason = asString(choiceRecord?.reason) ?? asString(flag.reason);
    const settled =
      flag.settled === true || state === "kept" || state === "stopped" || choice !== null;

    flags.push({
      id,
      severity: asString(flag.severity) ?? asString(flag.level) ?? "info",
      title:
        asString(flag.title) ??
        asString(flag.name) ??
        (firstLine && firstLine.length > 0 ? firstLine.slice(0, 120) : id),
      summary: asString(flag.summary) ?? text,
      settled,
      ...(choice === null ? { choice: null } : { choice }),
      ...(reason === null ? {} : { reason }),
      ...(asNumber(flag.at ?? flag.createdAt) === null
        ? {}
        : { createdAt: asNumber(flag.at ?? flag.createdAt) ?? undefined }),
    });
  }
  return flags;
}

export function mapOrxRunToSnapshot(raw: Record<string, unknown>): BackendRunSnapshot {
  const status = asString(raw.status) ?? asString(raw.phase) ?? "running";
  const phase: RunPhase = PHASES.has(status) ? (status as RunPhase) : "running";

  const backend = asRecord(parseJsonValue(raw.backendJson ?? raw.backend));
  const explicitKind = asString(raw.backendKind);
  const kind = explicitKind ?? asString(backend?.kind) ?? "local";
  const host =
    asString(raw.host) ??
    asString(backend?.namespace) ??
    asString(backend?.sshHost) ??
    asString(backend?.host) ??
    null;
  const label =
    asString(raw.backendLabel) ??
    asString(backend?.label) ??
    backendLabel(kind, host);

  const monitor = asRecord(raw.monitor);
  const rawFlags =
    raw.flags ??
    monitor?.flags ??
    (asRecord(monitor?.flag) ? [monitor?.flag] : undefined);
  const explicitMetrics = raw.metrics ?? monitor?.latest ?? raw.latest;
  const metrics =
    explicitMetrics !== undefined
      ? mapMetricPoints(explicitMetrics)
      : mapMonitorSummaryMetrics(monitor);
  const cancelling =
    raw.cancelling === true ||
    (raw.cancelRequested === true && !isTerminalPhase(phase));

  const createdAt =
    asNumber(raw.createdAt) ?? asNumber(raw.created_at) ?? Date.now();
  const updatedAt =
    asNumber(raw.updatedAt) ?? asNumber(raw.updated_at) ?? createdAt;

  return {
    orxRunId: asString(raw.id) ?? asString(raw.orxRunId) ?? "",
    orxExperimentId:
      asString(raw.experimentId) ??
      asString(raw.experiment_id) ??
      asString(raw.orxExperimentId) ??
      "",
    orxProjectId:
      asString(raw.projectId) ??
      asString(raw.project_id) ??
      asString(raw.orxProjectId) ??
      "",
    phase,
    contact: mapContact(raw, phase),
    backendKind: kind,
    backendLabel: label,
    host,
    command: asString(raw.command) ?? asString(backend?.command) ?? "",
    commitSha: asString(raw.commitSha) ?? asString(raw.commit_sha),
    exitCode: asNumber(raw.exitCode ?? raw.exit_code),
    cancelling,
    cancelReason: asString(raw.cancelReason) ?? asString(raw.cancel_reason),
    waitingReason:
      asString(raw.waitingReason) ??
      asString(raw.waiting_reason) ??
      asString(monitor?.waitingReason),
    cancelError: asString(raw.cancelError),
    lostReason:
      asString(raw.lostReason) ??
      asString(raw.lost_reason) ??
      asString(monitor?.lostReason) ??
      (phase === "lost" ? asString(monitor?.statusText) : null),
    resultMarkdown:
      asString(raw.resultMarkdown) ?? asString(raw.result_markdown) ?? null,
    metrics,
    flags: mapFlags(rawFlags),
    createdAt,
    startedAt: asNumber(raw.startedAt) ?? asNumber(raw.started_at),
    updatedAt,
    endedAt: asNumber(raw.endedAt) ?? asNumber(raw.ended_at),
  };
}

// ---------------------------------------------------------------------------
// Filesystem discovery
// ---------------------------------------------------------------------------

function executable(pathname: string): boolean {
  try {
    return statSync(pathname).isFile();
  } catch {
    return false;
  }
}

function realpathOrSelf(value: string): string {
  try {
    return realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

function canonicalPath(value: string): string {
  return realpathOrSelf(path.resolve(value));
}

/** Mirrors Rust's `normalize_lock_key`: canonicalize what exists, then append missing tail. */
function normalizeLockKey(value: string): string {
  const absolute = path.resolve(value);
  const missing: string[] = [];
  let cursor = absolute;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  let normalized: string;
  try {
    normalized = realpathSync.native(cursor);
  } catch {
    normalized = path.resolve(cursor);
  }
  return path.join(normalized, ...missing);
}

export function resolveServerDescriptorPath(dataDir: string): string {
  const uid =
    typeof process.geteuid === "function"
      ? process.geteuid()
      : typeof process.getuid === "function"
        ? process.getuid()
        : 0;
  const root =
    process.platform === "win32"
      ? path.join(dataDir, "runtime")
      : `/tmp/orx-${uid}`;
  const hash = createHash("sha256")
    .update(Buffer.from(normalizeLockKey(dataDir), "utf8"))
    .digest("hex")
    .slice(0, 32);
  return path.join(root, `${hash}.server.json`);
}

export function configDirectory(): string {
  const base =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
      ? process.env.XDG_CONFIG_HOME
      : path.join(os.homedir(), ".config");
  return path.join(base, "openresearch");
}

export function defaultOrxDataDir(): string {
  if (process.env.ORX_DATA_DIR && process.env.ORX_DATA_DIR.trim()) {
    return path.resolve(process.env.ORX_DATA_DIR);
  }
  const base =
    process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim()
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), ".local", "share");
  return path.join(base, "openresearch");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class OrxHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    let detail = body.slice(0, 500);
    try {
      const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error.trim();
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        detail = parsed.message.trim();
      }
    } catch {
      // Keep raw text detail when body is not JSON.
    }
    super(detail || `orx API returned HTTP ${status}`);
    this.name = "OrxHttpError";
    this.status = status;
    this.body = body;
  }
}

interface LogPageData {
  kind: "data";
  len?: number | null;
  ident: string;
  start: number;
  data: string;
  eof: boolean;
}

interface LogPageReset {
  kind: "reset";
  info?: { ident: string; len: number } | null;
}

type LogPage = LogPageData | LogPageReset;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mapComputeHost(raw: Record<string, unknown>): ComputeHost {
  const status = asString(raw.status) ?? "idle";
  const authClass = asString(raw.class) ?? asString(raw.authClass);
  return {
    alias: asString(raw.alias) ?? "",
    root: asString(raw.root) ?? "",
    status: (
      ["idle", "connecting", "live", "backoff", "needs_auth"].includes(status)
        ? status
        : "idle"
    ) as ComputeHost["status"],
    authClass:
      authClass === "key" || authClass === "interactive" ? authClass : null,
    sinceMs: asNumber(raw.sinceMs),
    nextRetryMs: asNumber(raw.nextRetryMs),
    cause: asString(raw.cause),
  };
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export interface OrxBackendOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  orxBinaryPath?: string;
  dataDir?: string;
  discoveryTimeoutMs?: number;
  discoveryPollMs?: number;
}

const MAX_LOG_PAGE = 1024 * 1024;

export class OrxBackend implements RunBackend {
  private readonly getSettings: () => Partial<ExperimentsSettings>;
  private readonly options: OrxBackendOptions;
  private readonly fetchImpl: typeof fetch;
  private endpoint: ServerEndpoint | null;
  private binaryPath: string | null | undefined;
  private dataDir: string | undefined;
  private version: string | null | undefined;
  private lastOrxBinaryPath: string;
  private lastOrxDataDir: string;
  private disposed = false;
  private readonly subscriptionControllers = new Set<AbortController>();

  constructor(
    settings: Partial<ExperimentsSettings> | (() => Partial<ExperimentsSettings>) = {},
    options: OrxBackendOptions = {},
  ) {
    this.getSettings = typeof settings === "function" ? settings : () => settings;
    const initial = this.resolveSettings();
    this.lastOrxBinaryPath = initial.orxBinaryPath.trim();
    this.lastOrxDataDir = initial.orxDataDir.trim();
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.endpoint =
      options.baseUrl && options.token
        ? {
            baseUrl: options.baseUrl.replace(/\/$/, ""),
            token: options.token,
            port: null,
          }
        : null;
  }

  private resolveSettings(): ExperimentsSettings {
    return { ...DEFAULT_SETTINGS, ...this.getSettings() };
  }

  /**
   * Read the latest settings and drop caches whose source path changed so edits
   * to `orxBinaryPath` / `orxDataDir` take effect without reloading the plugin.
   */
  private refreshCachedSettings(): ExperimentsSettings {
    const current = this.resolveSettings();
    const binaryPath = current.orxBinaryPath.trim();
    const dataDir = current.orxDataDir.trim();
    if (binaryPath !== this.lastOrxBinaryPath) {
      this.lastOrxBinaryPath = binaryPath;
      this.binaryPath = undefined;
      this.version = undefined;
    }
    if (dataDir !== this.lastOrxDataDir) {
      this.lastOrxDataDir = dataDir;
      this.dataDir = undefined;
      if (!(this.options.baseUrl && this.options.token)) {
        this.endpoint = null;
      }
    }
    return current;
  }

  async findOrxBinary(): Promise<string | null> {
    const settings = this.refreshCachedSettings();
    if (this.binaryPath !== undefined) return this.binaryPath;
    const candidates: Array<string | undefined> = [
      settings.orxBinaryPath.trim() || undefined,
      this.options.orxBinaryPath,
      process.env.ORX_BIN || undefined,
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const resolved = realpathOrSelf(candidate);
      if (executable(resolved)) {
        this.binaryPath = resolved;
        return resolved;
      }
    }

    try {
      const which = await execCommand(process.platform === "win32" ? "where" : "which", ["orx"], {
        timeout: 5_000,
      });
      const found = which.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (found && executable(found)) {
        this.binaryPath = realpathOrSelf(found);
        return this.binaryPath;
      }
    } catch {
      // Fall through to the well-known install locations.
    }

    const home = os.homedir();
    for (const candidate of [
      path.join(home, ".cargo", "bin", "orx"),
      path.join(home, ".local", "bin", "orx"),
      "/opt/homebrew/bin/orx",
      "/usr/local/bin/orx",
    ]) {
      if (executable(candidate)) {
        this.binaryPath = candidate;
        return candidate;
      }
    }

    this.binaryPath = null;
    return null;
  }

  async findDataDir(): Promise<string> {
    const settings = this.refreshCachedSettings();
    if (this.dataDir) return this.dataDir;
    if (settings.orxDataDir.trim()) {
      this.dataDir = path.resolve(settings.orxDataDir.trim());
      return this.dataDir;
    }
    if (this.options.dataDir) {
      this.dataDir = path.resolve(this.options.dataDir);
      return this.dataDir;
    }
    if (process.env.ORX_DATA_DIR && process.env.ORX_DATA_DIR.trim()) {
      this.dataDir = path.resolve(process.env.ORX_DATA_DIR.trim());
      return this.dataDir;
    }
    try {
      const raw = await fs.readFile(path.join(configDirectory(), "settings.json"), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const configured = parsed.dataDir;
      if (typeof configured === "string" && configured.trim()) {
        this.dataDir = path.resolve(configured.trim());
        return this.dataDir;
      }
    } catch {
      // No settings file (or an unreadable one): use the platform default.
    }
    this.dataDir = defaultOrxDataDir();
    return this.dataDir;
  }

  private async orxVersion(binary: string): Promise<string | null> {
    if (this.version !== undefined) return this.version;
    try {
      const result = await execCommand(binary, ["--version"], { timeout: 5_000 });
      const match = result.stdout.trim().match(/\d+\.\d+\.\d+(?:[-+][^\s]+)?/);
      this.version = match ? match[0] : result.stdout.trim() || null;
    } catch {
      this.version = null;
    }
    return this.version;
  }

  private async readDescriptor(): Promise<ServerDescriptor | null> {
    const dataDir = await this.findDataDir();
    const descriptorPath = resolveServerDescriptorPath(dataDir);
    try {
      const raw = await fs.readFile(descriptorPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ServerDescriptor>;
      if (
        parsed.proto !== 2 ||
        typeof parsed.token !== "string" ||
        !parsed.token ||
        typeof parsed.port !== "number" ||
        typeof parsed.instance !== "string"
      ) {
        return null;
      }
      return {
        instance: parsed.instance,
        pid: typeof parsed.pid === "number" ? parsed.pid : 0,
        starttime: typeof parsed.starttime === "number" ? parsed.starttime : 0,
        port: parsed.port,
        version: typeof parsed.version === "string" ? parsed.version : "",
        proto: 2,
        token: parsed.token,
      };
    } catch {
      return null;
    }
  }

  private async verifyLiveDescriptor(descriptor: ServerDescriptor): Promise<boolean> {
    if (!isProcessAlive(descriptor.pid)) return false;
    const nonce = randomUUID();
    const url = `http://127.0.0.1:${descriptor.port}/api/v2/hello?nonce=${encodeURIComponent(nonce)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return false;
      const hello = (await response.json()) as unknown;
      return verifyHelloResponse(descriptor, nonce, hello);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async discoverLive(): Promise<ServerEndpoint | null> {
    const descriptor = await this.readDescriptor();
    if (!descriptor) return null;
    if (!(await this.verifyLiveDescriptor(descriptor))) return null;
    return {
      baseUrl: `http://127.0.0.1:${descriptor.port}`,
      token: descriptor.token,
      instance: descriptor.instance,
      port: descriptor.port,
      version: descriptor.version,
      pid: descriptor.pid > 0 ? descriptor.pid : undefined,
    };
  }

  private isFixedEndpoint(): boolean {
    return Boolean(this.options.baseUrl && this.options.token);
  }

  /**
   * Drop the cached `orx up` endpoint if the detached process has exited (for
   * example, after OpenResearch's 10-minute idle timeout).
   */
  private dropDeadEndpoint(): void {
    if (this.isFixedEndpoint() || !this.endpoint) return;
    if (this.endpoint.pid && !isProcessAlive(this.endpoint.pid)) {
      this.endpoint = null;
    }
  }

  private async startDetached(): Promise<void> {
    const binary = await this.findOrxBinary();
    if (!binary) {
      throw new Error(
        "OpenResearch's `orx` binary was not found. Set the orxBinaryPath plugin setting or install orx.",
      );
    }
    const dataDir = await this.findDataDir();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ORX_DATA_DIR: dataDir,
    };
    const child = spawn(
      binary,
      ["up", "--headless", "--port", "0", "--no-telemetry"],
      {
        detached: true,
        stdio: "ignore",
        env,
        cwd: os.homedir(),
      },
    );
    // Deliberately never keep a handle that could be used to kill the server or its runs.
    child.on("error", () => undefined);
    child.unref();
  }

  private async requireEndpoint(): Promise<ServerEndpoint> {
    this.refreshCachedSettings();
    this.dropDeadEndpoint();
    if (this.endpoint) return this.endpoint;
    await this.ensureReady();
    if (!this.endpoint) throw new Error("OpenResearch's local server is not available.");
    return this.endpoint;
  }

  private async request(
    pathname: string,
    init: RequestInit = {},
    allowNotFound = false,
  ): Promise<{ status: number; text: string }> {
    const attempt = async (): Promise<{ status: number; text: string }> => {
      const endpoint = await this.requireEndpoint();
      const headers = new Headers(init.headers);
      if (!headers.has("accept")) headers.set("accept", "application/json");
      if (endpoint.token && !headers.has("authorization")) {
        headers.set("authorization", `Bearer ${endpoint.token}`);
      }
      const response = await this.fetchImpl(`${endpoint.baseUrl}${pathname}`, {
        ...init,
        headers,
      });
      const text = await response.text();
      if (!response.ok && !(allowNotFound && response.status === 404)) {
        throw new OrxHttpError(response.status, text);
      }
      return { status: response.status, text };
    };

    try {
      return await attempt();
    } catch (error) {
      // If a managed `orx up --headless` server exited while idle, drop the stale
      // endpoint and restart/rediscover once before surfacing a fetch failure.
      if (
        error instanceof OrxHttpError ||
        this.isFixedEndpoint() ||
        this.disposed ||
        init.signal?.aborted
      ) {
        throw error;
      }
      this.endpoint = null;
      return attempt();
    }
  }

  private async requestJson<T>(
    pathname: string,
    init: RequestInit = {},
    allowNotFound = false,
  ): Promise<T | null> {
    const result = await this.request(pathname, init, allowNotFound);
    if (result.status === 404 && allowNotFound) return null;
    if (!result.text.trim()) return null;
    return JSON.parse(result.text) as T;
  }

  private postJson(pathname: string, body: unknown): Promise<unknown> {
    return this.requestJson<unknown>(pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as Promise<unknown>;
  }

  async getHealth(): Promise<BackendHealth> {
    const binary = await this.findOrxBinary();
    const version = binary ? await this.orxVersion(binary) : null;
    this.dropDeadEndpoint();
    if (this.endpoint) {
      return {
        orxAvailable: binary !== null,
        orxVersion: version,
        orxBinaryPath: binary,
        serverRunning: true,
        serverPort: this.endpoint.port,
      };
    }
    const live = await this.discoverLive().catch(() => null);
    if (live) this.endpoint = live;
    return {
      orxAvailable: binary !== null,
      orxVersion: version,
      orxBinaryPath: binary,
      serverRunning: live !== null,
      serverPort: live?.port ?? null,
    };
  }

  async ensureReady(): Promise<BackendHealth> {
    this.refreshCachedSettings();
    this.dropDeadEndpoint();
    if (this.endpoint) return this.getHealth();

    const live = await this.discoverLive();
    if (live) {
      this.endpoint = live;
      return this.getHealth();
    }

    const binary = await this.findOrxBinary();
    if (!binary) return this.getHealth();

    await this.startDetached();
    const timeout = this.options.discoveryTimeoutMs ?? 10_000;
    const poll = this.options.discoveryPollMs ?? 200;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const discovered = await this.discoverLive();
      if (discovered) {
        this.endpoint = discovered;
        return this.getHealth();
      }
      await sleep(poll);
    }
    throw new Error(`Timed out waiting for the detached OpenResearch server (${timeout}ms).`);
  }

  async listProjects(): Promise<BackendProjectSummary[]> {
    const list = await this.requestJson<{ projects?: Array<Record<string, unknown>> }>(
      "/api/projects",
    );
    const results: BackendProjectSummary[] = [];
    for (const project of list?.projects ?? []) {
      const id = asString(project.id);
      const rawPath = asString(project.path) ?? asString(project.repoPath);
      if (!id || !rawPath) continue;
      results.push({
        orxProjectId: id,
        projectRoot: canonicalPath(rawPath),
        name: asString(project.name) ?? undefined,
      });
    }
    return results;
  }

  async findProject(projectRoot: string): Promise<BackendProjectSummary | null> {
    const wanted = canonicalPath(projectRoot);
    const projects = await this.listProjects();
    return projects.find((project) => canonicalPath(project.projectRoot) === wanted) ?? null;
  }

  async ensureProject(projectRoot: string): Promise<{ orxProjectId: string }> {
    const wanted = canonicalPath(projectRoot);
    const existing = await this.findProject(wanted);
    if (existing) {
      return { orxProjectId: existing.orxProjectId };
    }

    try {
      const created = await this.postJson("/api/projects", {
        name: path.basename(wanted) || "project",
        path: wanted,
      });
      const record = asRecord(asRecord(created)?.project);
      if (record && typeof record.id === "string") {
        return { orxProjectId: record.id };
      }
    } catch (error) {
      const found = await this.findProject(wanted).catch(() => null);
      if (found) {
        return { orxProjectId: found.orxProjectId };
      }
      throw error;
    }

    throw new Error(`Could not register ${projectRoot} as an OpenResearch project.`);
  }

  async createExperiment(
    input: CreateExperimentBackendInput,
  ): Promise<CreateExperimentBackendResult> {
    const { orxProjectId } = await this.ensureProject(input.projectRoot);
    const before = await this.listExperimentsRaw(orxProjectId);
    const beforeIds = new Set(before.map((experiment) => experiment.id));

    const binary = await this.findOrxBinary();
    if (!binary) throw new Error("OpenResearch's `orx` binary was not found.");
    const dataDir = await this.findDataDir();

    const args = ["create-experiment", orxProjectId, "--title", input.title];
    if (input.description?.trim()) args.push("--description", input.description);
    if (input.parentOrxExperimentId) {
      args.push("--parent", input.parentOrxExperimentId);
    } else if (input.baseline) {
      args.push("--baseline");
    }
    if (input.runCommand.trim()) args.push("--run-command", input.runCommand);

    await execCommand(binary, args, {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: input.projectRoot,
      env: { ...process.env, ORX_DATA_DIR: dataDir },
    });

    const deadline = Date.now() + 5_000;
    let created: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      const experiments = await this.listExperimentsRaw(orxProjectId);
      created =
        experiments
          .filter((experiment) => !beforeIds.has(experiment.id))
          .sort((a, b) => (asNumber(b.createdAt) ?? 0) - (asNumber(a.createdAt) ?? 0))[0] ??
        null;
      if (created) break;
      await sleep(100);
    }

    if (!created) {
      throw new Error(
        `orx created an experiment in project ${orxProjectId}, but it was not visible in the project list.`,
      );
    }

    return {
      orxProjectId,
      orxExperimentId: String(created.id),
      slug: asString(created.slug) ?? String(created.id),
      branchName: asString(created.branchName),
    };
  }

  private async listExperimentsRaw(
    orxProjectId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const result = await this.requestJson<{ experiments?: Array<Record<string, unknown>> }>(
      `/api/projects/${encodeURIComponent(orxProjectId)}/experiments`,
    );
    return (result?.experiments ?? []).filter(
      (experiment) => typeof experiment.id === "string",
    );
  }

  async listExperiments(orxProjectId: string): Promise<BackendExperimentSummary[]> {
    const rows = await this.listExperimentsRaw(orxProjectId);
    const now = Date.now();
    return rows.map((row) => {
      const id = String(row.id);
      const slug = asString(row.slug) ?? id;
      const title = asString(row.title)?.trim() || slug;
      const createdAt = asNumber(row.createdAt) ?? asNumber(row.created_at) ?? now;
      const updatedAt = asNumber(row.updatedAt) ?? asNumber(row.updated_at) ?? createdAt;
      return {
        orxExperimentId: id,
        orxProjectId: asString(row.projectId) ?? asString(row.project_id) ?? orxProjectId,
        parentOrxExperimentId:
          asString(row.parentExperimentId) ?? asString(row.parent_experiment_id) ?? null,
        slug,
        title,
        description: asString(row.description) ?? null,
        runCommand: asString(row.runCommand) ?? asString(row.run_command) ?? "",
        branchName: asString(row.branchName) ?? asString(row.branch_name) ?? null,
        archived: row.archived === true || row.archived === 1,
        createdAt,
        updatedAt,
      };
    });
  }

  async submitRun(input: SubmitRunBackendInput): Promise<BackendRunSnapshot> {
    const body: Record<string, unknown> = {
      exp_id: input.orxExperimentId,
      no_container: false,
      force: input.force === true,
      forwarded: true,
      telemetry_suppressed: false,
    };
    const backend = input.backend?.trim();
    if (backend) body.backend = backend;
    if (input.host) body.host = input.host;
    if (input.flavor) body.flavor = input.flavor;
    if (input.partition) body.partition = input.partition;
    if (input.qos) body.qos = input.qos;
    if (input.cpus !== undefined) body.cpus = input.cpus;
    if (input.mem) body.mem = input.mem;
    if (input.timeout) body.timeout = input.timeout;
    const raw = await this.postJson("/api/v2/runs", body);
    return mapOrxRunToSnapshot(asRecord(raw) ?? {});
  }

  async getRun(orxRunId: string): Promise<BackendRunSnapshot | null> {
    const raw = await this.requestJson<Record<string, unknown>>(
      `/api/v2/runs/${encodeURIComponent(orxRunId)}`,
      {},
      true,
    );
    return raw ? mapOrxRunToSnapshot(raw) : null;
  }

  async listRuns(filter?: {
    orxProjectId?: string;
    orxExperimentId?: string;
  }): Promise<BackendRunSnapshot[]> {
    const params = new URLSearchParams();
    if (filter?.orxProjectId) params.set("project", filter.orxProjectId);
    if (filter?.orxExperimentId) params.set("experiment", filter.orxExperimentId);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const result = await this.requestJson<{ runs?: Array<Record<string, unknown>> }>(
      `/api/v2/runs${suffix}`,
    );
    return (result?.runs ?? []).map(mapOrxRunToSnapshot);
  }

  async cancelRun(orxRunId: string, reason?: string): Promise<BackendRunSnapshot> {
    const raw = await this.postJson(`/api/v2/runs/${encodeURIComponent(orxRunId)}/cancel`, {
      reason: reason ?? "Cancelled from Paseo",
    });
    return mapOrxRunToSnapshot(asRecord(raw) ?? {});
  }

  private async rawLogPage(
    orxRunId: string,
    start: number,
    end: number,
    ident?: string,
  ): Promise<LogPage> {
    const params = new URLSearchParams({ start: String(start), end: String(end) });
    if (ident) params.set("ident", ident);
    const raw = await this.requestJson<Record<string, unknown>>(
      `/api/v2/runs/${encodeURIComponent(orxRunId)}/log?${params.toString()}`,
    );
    if (!raw) throw new Error("Empty log response from orx");
    if (raw.kind === "reset") {
      const info = asRecord(raw.info);
      return {
        kind: "reset",
        info:
          info && typeof info.ident === "string"
            ? { ident: info.ident, len: asNumber(info.len) ?? 0 }
            : null,
      };
    }
    return {
      kind: "data",
      len: asNumber(raw.len),
      ident: asString(raw.ident) ?? "",
      start: asNumber(raw.start) ?? start,
      data: asString(raw.data) ?? "",
      eof: raw.eof === true,
    };
  }

  async readLogs(
    orxRunId: string,
    options: { start?: number; end?: number; tailBytes?: number; ident?: string } = {},
  ): Promise<LogReadResult> {
    let start = options.start;
    let end = options.end;

    if (end === undefined) {
      const probe = await this.rawLogPage(orxRunId, 0, 1, options.ident);
      if (probe.kind === "reset") {
        return {
          text: "",
          start: options.start ?? 0,
          end: options.start ?? 0,
          totalBytes: probe.info?.len ?? null,
          eof: false,
          truncated: false,
          ...(probe.info ? { ident: probe.info.ident } : {}),
        };
      }
      const total = probe.len ?? probe.start + Buffer.from(probe.data, "base64").length;
      if (options.tailBytes !== undefined && options.tailBytes >= 0) {
        start = Math.max(0, total - options.tailBytes);
      } else {
        start = options.start ?? 0;
      }
      end = total;
    }

    start = Math.max(0, start ?? 0);
    end = Math.max(start, end);
    if (end - start > MAX_LOG_PAGE) end = start + MAX_LOG_PAGE;

    const page = await this.rawLogPage(orxRunId, start, end, options.ident);
    if (page.kind === "reset") {
      return {
        text: "",
        start,
        end,
        totalBytes: page.info?.len ?? null,
        eof: false,
        truncated: false,
        ...(page.info ? { ident: page.info.ident } : {}),
      };
    }

    const bytes = Buffer.from(page.data, "base64");
    const totalBytes = page.len ?? null;
    const actualEnd = page.start + bytes.length;
    return {
      text: bytes.toString("utf8"),
      start: page.start,
      end: actualEnd,
      totalBytes,
      eof: page.eof,
      truncated: page.start > 0 || (totalBytes !== null && actualEnd < totalBytes),
      ident: page.ident,
    };
  }

  async chooseFlag(
    orxRunId: string,
    flagId: string,
    choice: FlagChoice,
    reason?: string,
  ): Promise<BackendRunSnapshot> {
    const raw = asRecord(
      await this.postJson(`/api/v2/runs/${encodeURIComponent(orxRunId)}/flag`, {
        flagId,
        choice,
        ...(reason === undefined ? {} : { reason }),
      }),
    );
    const run = asRecord(raw?.run);
    if (run) return mapOrxRunToSnapshot(run);
    const refreshed = await this.getRun(orxRunId);
    if (!refreshed) throw new Error(`Run ${orxRunId} disappeared after choosing a flag.`);
    return refreshed;
  }

  async listComputeHosts(): Promise<ComputeHost[]> {
    const raw = await this.requestJson<Array<Record<string, unknown>>>("/api/compute/hosts");
    return (raw ?? []).map(mapComputeHost);
  }

  async retryComputeHost(alias: string): Promise<ComputeHost> {
    const raw = await this.requestJson<Record<string, unknown>>(
      `/api/compute/hosts/${encodeURIComponent(alias)}/retry`,
      { method: "POST" },
    );
    return mapComputeHost(raw ?? {});
  }

  private mapComputeOverview(
    raw: Record<string, unknown>,
    localHardware: LocalHardwareInfo | null,
  ): ComputeOverview {
    const validTargets = new Set<ComputeTargetId>([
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
    const rawTargets = Array.isArray(raw.targets) ? raw.targets : [];
    const targets: ComputeTargetSummary[] = [];
    for (const item of rawTargets) {
      const record = asRecord(item);
      const id = asString(record?.id) as ComputeTargetId | null;
      if (!id || !validTargets.has(id)) continue;
      targets.push({
        id,
        configured: record?.configured === true,
        summary: asString(record?.summary) ?? "",
        enabled: record?.enabled !== false,
        disabledReason: asString(record?.disabledReason),
        ...(typeof record?.fromEnvironmentTab === "boolean"
          ? { fromEnvironmentTab: record.fromEnvironmentTab }
          : {}),
        ...(typeof record?.signedIn === "boolean" ? { signedIn: record.signedIn } : {}),
        ...(typeof record?.unverified === "boolean" ? { unverified: record.unverified } : {}),
      });
    }
    return {
      defaultBackend: asString(raw.defaultBackend) ?? "local",
      defaultFlavor: asString(raw.defaultFlavor),
      configuredDefaultBackend: asString(raw.configuredDefaultBackend),
      configuredDefaultFlavor: asString(raw.configuredDefaultFlavor),
      targets,
      localHardware,
    };
  }

  private async fetchLocalHardware(): Promise<LocalHardwareInfo | null> {
    try {
      const raw = asRecord(await this.requestJson<Record<string, unknown>>("/api/settings/local"));
      if (!raw) return null;
      return {
        hostname: asString(raw.hostname),
        os: asString(raw.os),
        arch: asString(raw.arch),
        chip: asString(raw.chip),
        cpuCount: asNumber(raw.cpuCount),
        memBytes: asNumber(raw.memBytes),
        gpus: Array.isArray(raw.gpus) ? raw.gpus : [],
      };
    } catch {
      return null;
    }
  }

  async getComputeOverview(): Promise<ComputeOverview> {
    const [raw, localHardware] = await Promise.all([
      this.requestJson<Record<string, unknown>>("/api/settings/compute"),
      this.fetchLocalHardware(),
    ]);
    return this.mapComputeOverview(raw ?? {}, localHardware);
  }

  async setComputeDefault(
    backend: ComputeTargetId | null,
    flavor?: string | null,
  ): Promise<ComputeOverview> {
    const [raw, localHardware] = await Promise.all([
      this.postJson("/api/settings/compute/default", {
        backend,
        flavor: flavor ?? null,
      }),
      this.fetchLocalHardware(),
    ]);
    return this.mapComputeOverview(asRecord(raw) ?? {}, localHardware);
  }

  async getComputeBackend(backend: ComputeTargetId): Promise<Record<string, unknown>> {
    const pathMap: Record<ComputeTargetId, string> = {
      local: "/api/settings/local",
      ssh: "/api/settings/ssh",
      slurm: "/api/settings/slurm",
      ray: "/api/settings/ray",
      k8s: "/api/settings/k8s",
      hf: "/api/settings/hf",
      modal: "/api/settings/modal",
      tinker: "/api/settings/tinker",
      vercel: "/api/settings/vercel",
      openresearch: "/api/settings/openresearch",
    };
    const raw = await this.requestJson<Record<string, unknown>>(pathMap[backend]);
    return asRecord(raw) ?? {};
  }

  async configureComputeBackend(
    backend: ComputeTargetId,
    config: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (backend) {
      case "ssh": {
        if (Object.prototype.hasOwnProperty.call(config, "defaultHost")) {
          const host =
            typeof config.defaultHost === "string" && config.defaultHost.trim()
              ? config.defaultHost.trim()
              : null;
          await this.postJson("/api/settings/ssh/default", { host });
        }
        if (
          typeof config.host === "string" &&
          config.host.trim() &&
          (Object.prototype.hasOwnProperty.call(config, "container") ||
            Object.prototype.hasOwnProperty.call(config, "remoteRoot") ||
            Object.prototype.hasOwnProperty.call(config, "keepRemoteRuns"))
        ) {
          const body: Record<string, unknown> = { host: config.host.trim() };
          if (Object.prototype.hasOwnProperty.call(config, "container")) {
            body.container =
              typeof config.container === "string" && config.container.trim()
                ? config.container.trim()
                : null;
          }
          if (Object.prototype.hasOwnProperty.call(config, "remoteRoot")) {
            body.remoteRoot = typeof config.remoteRoot === "string" ? config.remoteRoot.trim() : "";
          }
          if (typeof config.keepRemoteRuns === "boolean") {
            body.keepRemoteRuns = config.keepRemoteRuns;
          }
          await this.postJson("/api/settings/ssh", body);
        }
        return this.getComputeBackend("ssh");
      }
      case "slurm": {
        const raw = await this.postJson("/api/settings/slurm", config);
        return asRecord(raw) ?? {};
      }
      case "ray": {
        const raw = await this.postJson("/api/settings/ray", config);
        return asRecord(raw) ?? {};
      }
      case "k8s": {
        const raw = await this.postJson("/api/settings/k8s", config);
        return asRecord(raw) ?? {};
      }
      case "hf": {
        const raw = await this.postJson("/api/settings/hf", {
          token: asString(config.token) ?? "",
        });
        return asRecord(raw) ?? {};
      }
      case "modal": {
        const raw = await this.postJson("/api/settings/modal", {
          tokenId: asString(config.tokenId) ?? "",
          tokenSecret: asString(config.tokenSecret) ?? "",
        });
        return asRecord(raw) ?? {};
      }
      case "tinker": {
        const raw = await this.postJson("/api/settings/tinker", {
          key: asString(config.key) ?? "",
        });
        return asRecord(raw) ?? {};
      }
      case "vercel": {
        const raw = await this.postJson("/api/settings/vercel", config);
        return asRecord(raw) ?? {};
      }
      case "openresearch": {
        if (config.action === "addSshKey") {
          await this.postJson("/api/settings/openresearch/ssh-key", {});
        }
        return this.getComputeBackend("openresearch");
      }
      case "local":
      default:
        return this.getComputeBackend(backend);
    }
  }

  async addSshHost(command: string): Promise<{ host: string; detail: Record<string, unknown> }> {
    const created = asRecord(await this.postJson("/api/settings/ssh/hosts", { command }));
    const host = asString(created?.host) ?? "";
    const detail = await this.getComputeBackend("ssh");
    return { host, detail };
  }

  async removeSshHost(host: string): Promise<{ host: string; detail: Record<string, unknown> }> {
    await this.requestJson(`/api/settings/ssh/hosts/${encodeURIComponent(host)}`, {
      method: "DELETE",
    });
    const detail = await this.getComputeBackend("ssh");
    return { host, detail };
  }

  async testComputeBackend(
    backend: ComputeTargetId,
    options: { host?: string; container?: string | null; address?: string | null } = {},
  ): Promise<ComputeTestResult> {
    switch (backend) {
      case "ssh": {
        const host = options.host?.trim();
        if (!host) throw new Error("Choose an SSH host to test.");
        const raw = asRecord(
          await this.postJson("/api/settings/ssh/preflight", {
            host,
            container: options.container ?? null,
          }),
        ) ?? {};
        const container = asRecord(raw.container);
        const ready =
          raw.reachable === true &&
          raw.toolsFound === true &&
          (!container || container.ready === true);
        const error =
          asString(raw.error) ??
          (container && container.ready === false ? asString(container.error) : null);
        const summary = ready
          ? `Connected to ${host} (bash/tar ready)`
          : error ?? `Could not verify ${host}`;
        return { backend, ready, summary, error, detail: raw };
      }
      case "slurm": {
        const host = options.host?.trim();
        if (!host) throw new Error("Choose a Slurm login node to test.");
        const raw = asRecord(
          await this.postJson("/api/settings/slurm/preflight", { host }),
        ) ?? {};
        const partitions = Array.isArray(raw.partitions)
          ? raw.partitions.filter((item): item is string => typeof item === "string")
          : [];
        const ready =
          raw.reachable === true && raw.slurmFound === true && raw.toolsFound === true;
        const error = asString(raw.error);
        const summary = ready
          ? `Slurm ready on ${host}${partitions.length > 0 ? ` (${partitions.length} partitions)` : ""}`
          : !raw.reachable
            ? error ?? `Cannot reach ${host}`
            : !raw.slurmFound
              ? `Slurm CLI (sbatch/squeue) not found on ${host}`
              : `Missing bash/tar tools on ${host}`;
        return { backend, ready, summary, error, partitions, detail: raw };
      }
      case "ray": {
        const raw = asRecord(
          await this.postJson("/api/settings/ray/preflight", {
            address: options.address ?? null,
          }),
        ) ?? {};
        const ready = raw.reachable === true;
        const version = asString(raw.rayVersion);
        const address = asString(raw.address) ?? options.address ?? "";
        const error = asString(raw.error);
        const summary = ready
          ? `Ray ${version ?? "cluster"} reachable at ${address}`
          : error ?? `Could not reach Ray at ${address}`;
        return { backend, ready, summary, error, detail: raw };
      }
      case "k8s": {
        const raw = await this.getComputeBackend("k8s");
        const preflight = asRecord(raw.preflight);
        const ready =
          preflight?.reachable === true &&
          preflight?.canCreateJobs === true &&
          preflight?.canPatchJobs === true;
        const error = asString(preflight?.error);
        const summary = ready
          ? `Cluster ready (namespace ${asString(raw.namespace) ?? "default"})`
          : error ?? "Cluster not ready or missing job permissions";
        return { backend, ready, summary, error, detail: raw };
      }
      case "hf": {
        const raw = await this.getComputeBackend("hf");
        const ready =
          raw.validationStatus === "valid" &&
          raw.jobsWrite !== false &&
          raw.sourceStaging === true;
        const error = asString(raw.validationError) ?? asString(raw.sourceStagingError);
        const summary = ready
          ? `Authenticated as ${asString(raw.username) ?? "Hugging Face user"}`
          : error ?? `Status: ${asString(raw.validationStatus) ?? "missing"}`;
        return { backend, ready, summary, error, detail: raw };
      }
      case "tinker": {
        const raw = await this.getComputeBackend("tinker");
        const ready = raw.validationStatus === "valid";
        const summary = ready
          ? "Tinker API key is valid"
          : `Status: ${asString(raw.validationStatus) ?? "missing"}`;
        return { backend, ready, summary, error: ready ? null : summary, detail: raw };
      }
      case "modal": {
        const raw = await this.getComputeBackend("modal");
        const ready = raw.tokenConfigured === true;
        const summary = ready ? "Modal token configured" : "No Modal token configured";
        return { backend, ready, summary, error: ready ? null : summary, detail: raw };
      }
      case "openresearch": {
        const raw = await this.getComputeBackend("openresearch");
        const ready =
          raw.loggedIn === true && raw.sshKeyStatus === "matched" && !asString(raw.error);
        const error = asString(raw.error);
        const summary = ready
          ? "Signed in and local SSH key registered"
          : raw.loggedIn !== true
            ? "Not signed in — run `orx login` in terminal"
            : `SSH key status: ${asString(raw.sshKeyStatus) ?? "unknown"}`;
        return { backend, ready, summary, error, detail: raw };
      }
      case "vercel": {
        const raw = await this.getComputeBackend("vercel");
        const error = asString(raw.error);
        const ready = raw.configured === true && !error;
        const summary = ready ? "Vercel configured" : error ?? "No Vercel token configured";
        return { backend, ready, summary, error, detail: raw };
      }
      case "local":
      default: {
        const raw = await this.getComputeBackend("local");
        return {
          backend: "local",
          ready: true,
          summary: `Local machine ready (${asString(raw.chip) ?? asString(raw.arch) ?? "CPU"})`,
          error: null,
          detail: raw,
        };
      }
    }
  }

  async subscribeEvents(
    onEvent: (event: BackendEvent) => void,
    signal: AbortSignal,
    filter?: { orxRunId?: string; follow?: boolean },
  ): Promise<void> {
    if (this.disposed) return;
    const controller = new AbortController();
    this.subscriptionControllers.add(controller);
    const abortFromCaller = () => controller.abort();
    signal.addEventListener("abort", abortFromCaller, { once: true });

    let backoff = 500;
    let disconnected = false;

    try {
      while (!controller.signal.aborted) {
        const params = new URLSearchParams();
        if (filter?.orxRunId) params.set("run", filter.orxRunId);
        if (filter?.follow) params.set("follow", "true");
        const suffix = params.size > 0 ? `?${params.toString()}` : "";
        try {
          const endpoint = await this.requireEndpoint();
          const response = await this.fetchImpl(`${endpoint.baseUrl}/api/v2/events${suffix}`, {
            headers: {
              accept: "text/event-stream",
              authorization: `Bearer ${endpoint.token}`,
            },
            signal: controller.signal,
          });
          if (!response.ok || !response.body) {
            throw new OrxHttpError(response.status, await response.text());
          }
          if (disconnected) {
            onEvent({ type: "reconnected" });
          }
          disconnected = false;
          backoff = 500;
          await this.consumeEventStream(response.body, onEvent, controller.signal);
          if (controller.signal.aborted) break;
          throw new Error("OpenResearch event stream closed.");
        } catch (error) {
          if (controller.signal.aborted || signal.aborted) break;
          if (!this.isFixedEndpoint()) {
            this.endpoint = null;
          }
          if (!disconnected) {
            disconnected = true;
            onEvent({
              type: "disconnected",
              error: error instanceof Error ? error.message : String(error),
            });
          }
          await sleep(backoff, controller.signal);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    } finally {
      signal.removeEventListener("abort", abortFromCaller);
      this.subscriptionControllers.delete(controller);
    }
  }

  private async consumeEventStream(
    body: ReadableStream<Uint8Array>,
    onEvent: (event: BackendEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseChunk(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          this.dispatchSseFrame(frame, onEvent);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private dispatchSseFrame(frame: SseFrame, onEvent: (event: BackendEvent) => void): void {
    let payload: Record<string, unknown> = {};
    if (frame.data.trim()) {
      try {
        const parsed = JSON.parse(frame.data);
        payload = asRecord(parsed) ?? {};
      } catch {
        return;
      }
    }

    if (frame.event === "snapshot") {
      const snapshot = payload.snapshot;
      if (Array.isArray(snapshot)) {
        for (const run of snapshot) {
          const record = asRecord(run);
          if (!record) continue;
          const mapped = mapOrxRunToSnapshot(record);
          onEvent({ type: "run_changed", orxRunId: mapped.orxRunId, snapshot: mapped });
        }
      }
      return;
    }

    if (frame.event === "error") {
      onEvent({
        type: "disconnected",
        error: asString(payload.error) ?? frame.data ?? "OpenResearch event error",
      });
      return;
    }

    if (frame.event === "disconnected" || frame.event === "reconnected") {
      onEvent({
        type: frame.event,
        ...(asString(payload.error) ? { error: asString(payload.error) as string } : {}),
      });
      return;
    }

    if (payload.run) {
      const record = asRecord(payload.run);
      if (record) {
        const mapped = mapOrxRunToSnapshot(record);
        onEvent({ type: "run_changed", orxRunId: mapped.orxRunId, snapshot: mapped });
      }
      return;
    }

    const runId = asString(payload.id) ?? asString(payload.runId) ?? asString(payload.orxRunId);
    const eventKind = asString(payload.event) ?? frame.event;
    const hasRunSnapshotFields =
      asString(payload.status) !== null || asString(payload.phase) !== null;
    const mapped = runId && hasRunSnapshotFields ? mapOrxRunToSnapshot(payload) : null;

    if (
      frame.event === "log_grew" ||
      frame.event === "log" ||
      eventKind === "log_grew" ||
      eventKind === "grew" ||
      payload.file !== undefined ||
      payload.len !== undefined
    ) {
      onEvent({
        type: "log_grew",
        ...(runId ? { orxRunId: runId } : {}),
        ...(mapped ? { snapshot: mapped } : {}),
      });
      return;
    }

    if (
      frame.event === "flag_changed" ||
      frame.event === "flag" ||
      eventKind === "flag_changed" ||
      eventKind === "flag"
    ) {
      onEvent({
        type: "flag_changed",
        ...(runId ? { orxRunId: runId } : {}),
        ...(mapped ? { snapshot: mapped } : {}),
      });
      return;
    }

    if (payload.resync === true) {
      onEvent({ type: "reconnected" });
      return;
    }

    if (mapped) {
      onEvent({ type: "run_changed", orxRunId: mapped.orxRunId, snapshot: mapped });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controller of this.subscriptionControllers) controller.abort();
    this.subscriptionControllers.clear();
    // Never kill `orx up` or its detached runs: they outlive the plugin process.
    this.endpoint = null;
  }
}

