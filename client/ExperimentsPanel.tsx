import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  Text,
  TextInput,
  View,
  type ScrollView as NativeScrollView,
  type ViewStyle,
} from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useRpc,
  useSubscription,
  useTabState,
  useWorkspace,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import {
  bootstrapRpc,
  cancelRunRpc,
  chooseFlagRpc,
  createExperimentRpc,
  launchRunRpc,
  listExperimentsRpc,
  logStreamSubscription,
  projectModeRpc,
  readLogsRpc,
  runsEventsSubscription,
  setProjectModeRpc,
} from "../shared/contracts";
import type {
  ExperimentRecord,
  ExperimentScope,
  FlagChoice,
  FlagSummary,
  MetricPoint,
  ProjectExperimentMode,
  RunContact,
  RunPhase,
  RunRecord,
} from "../shared/types";
import { isActivePhase, isTerminalPhase } from "../shared/types";

const TabStateSchema = z.object({
  scope: z.enum(["agent", "workspace", "project"]).default("workspace"),
  agentId: z.string().nullable().default(null),
  experimentId: z.string().nullable().default(null),
  runId: z.string().nullable().default(null),
  backend: z.enum(["local", "slurm", "ssh"]).default("local"),
  logsOpen: z.boolean().default(false),
});

type TabState = {
  scope: ExperimentScope;
  agentId: MaybeText;
  experimentId: MaybeText;
  runId: MaybeText;
  backend: "local" | "slurm" | "ssh";
  logsOpen: boolean;
};

type MaybeText = string | null;
type MaybeNumber = number | null;
type BooleanValue = boolean;
type AsyncBoolean = Promise<BooleanValue>;

const DEFAULT_TAB_STATE: TabState = {
  scope: "workspace",
  agentId: null,
  experimentId: null,
  runId: null,
  backend: "local",
  logsOpen: false,
};

const QUERY_ROOT = ["paseo-experiments"] as const;
const MAX_LOG_LINES = 2000;
const BACKEND_OPTIONS = ["local", "slurm", "ssh"] as const;

const SCOPE_OPTIONS: ReadonlyArray<{ value: ExperimentScope; label: string }> = [
  { value: "agent", label: "Agent" },
  { value: "workspace", label: "Workspace" },
  { value: "project", label: "Project" },
];

const PROJECT_MODE_OPTIONS: ReadonlyArray<{ value: ProjectExperimentMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortId(id: string): string {
  return id.length <= 10 ? id : `${id.slice(0, 6)}…`;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

function phaseColor(phase: RunPhase, theme: PluginTheme): string {
  switch (phase) {
    case "done":
      return theme.colors.statusSuccess;
    case "failed":
    case "lost":
      return theme.colors.statusDanger;
    case "cancelled":
      return theme.colors.foregroundMuted;
    case "running":
      return theme.colors.accent;
    case "submitting":
    case "starting":
      return theme.colors.statusWarning;
    default:
      return theme.colors.foregroundMuted;
  }
}

function contactLabel(contact: RunContact): string | null {
  switch (contact.type) {
    case "live":
      return null;
    case "unreachable":
      return "Unreachable";
    case "needs_auth":
      return "Needs auth";
    case "unreconciled":
      return "Unreconciled";
    case "stopping":
      return contact.count > 1 ? `Stopping ×${contact.count}` : "Stopping";
    default:
      return null;
  }
}

function contactColor(contact: RunContact, theme: PluginTheme): string {
  switch (contact.type) {
    case "live":
      return theme.colors.statusSuccess;
    case "unreachable":
    case "needs_auth":
      return theme.colors.statusDanger;
    case "unreconciled":
      return theme.colors.statusWarning;
    case "stopping":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

function formatDuration(run: RunRecord): string {
  const start = run.startedAt ?? run.createdAt;
  const end = run.endedAt ?? run.updatedAt;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
}

function formatMetric(metric: MetricPoint): string {
  const value = Number.isInteger(metric.value)
    ? String(metric.value)
    : metric.value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return metric.unit ? `${value} ${metric.unit}` : value;
}

function metricValue(run: RunRecord, key: string): string {
  const found = run.metrics.find((metric) => metric.key === key);
  return found ? formatMetric(found) : "—";
}

function openFlags(run: RunRecord | null): FlagSummary[] {
  if (!run) return [];
  return run.flags.filter((flag) => !flag.settled);
}

function runNumberMap(runs: readonly RunRecord[]): Map<string, number> {
  const sorted = [...runs].sort((left, right) => left.createdAt - right.createdAt);
  const map = new Map<string, number>();
  sorted.forEach((run, index) => map.set(run.id, index + 1));
  return map;
}

interface TreeNode {
  experiment: ExperimentRecord;
  children: TreeNode[];
}

function buildForest(experiments: readonly ExperimentRecord[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const experiment of experiments) {
    nodes.set(experiment.id, { experiment, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const experiment of experiments) {
    const node = nodes.get(experiment.id);
    if (!node) continue;
    const parentId = experiment.parentExperimentId;
    const parent = parentId && parentId !== experiment.id ? nodes.get(parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (list: TreeNode[]) => {
    list.sort((left, right) => left.experiment.createdAt - right.experiment.createdAt);
    for (const item of list) sortNodes(item.children);
  };
  sortNodes(roots);
  return roots;
}

function cardStyle(theme: PluginTheme): ViewStyle {
  return {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 12,
  };
}

function Chip({
  label,
  active,
  onPress,
  theme,
  tone = "accent",
  disabled = false,
}: {
  label: string;
  active?: boolean;
  onPress: () => void;
  theme: PluginTheme;
  tone?: "accent" | "success" | "danger" | "warning";
  disabled?: boolean;
}) {
  const accent =
    tone === "success"
      ? theme.colors.statusSuccess
      : tone === "danger"
        ? theme.colors.statusDanger
        : tone === "warning"
          ? theme.colors.statusWarning
          : theme.colors.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: active ? accent : theme.colors.border,
          backgroundColor: active ? theme.colors.surface2 : "transparent",
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text
        style={{
          color: active ? accent : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: active ? "600" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function StatusDot({ color, size = 8 }: { color: string; size?: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
      }}
    />
  );
}

function ErrorNote({
  message,
  theme,
  onRetry,
}: {
  message: string;
  theme: PluginTheme;
  onRetry: () => void;
}) {
  return (
    <View style={[{ padding: 16, gap: 8 }, cardStyle(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
          Could not load experiments
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{message}</Text>
      <Chip label="Retry" onPress={onRetry} theme={theme} />
    </View>
  );
}

function AgentTag({ agentId, theme }: { agentId: string; theme: PluginTheme }) {
  const agent = useAgent(agentId, (snapshot) => ({
    id: snapshot.id,
    title: snapshot.title,
    status: snapshot.status,
  }));
  const label = agent?.title?.trim() || shortId(agentId);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        maxWidth: 150,
      }}
    >
      <Icon name="Bot" size={10} color={theme.colors.accent} />
      <Text numberOfLines={1} style={{ color: theme.colors.accent, fontSize: 10 }}>
        {label}
      </Text>
    </View>
  );
}

function AgentChip({
  agentId,
  selected,
  fallback,
  theme,
  onPress,
}: {
  agentId: string;
  selected: boolean;
  fallback: string;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const agent = useAgent(agentId, (snapshot) => ({
    id: snapshot.id,
    title: snapshot.title,
    status: snapshot.status,
  }));
  const label = agent?.title?.trim() || fallback;
  const statusColor =
    agent?.status === "running"
      ? theme.colors.accent
      : agent?.status === "error"
        ? theme.colors.statusDanger
        : agent?.status === "idle"
          ? theme.colors.statusSuccess
          : theme.colors.foregroundMuted;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Agent ${label}`}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 9,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : "transparent",
          opacity: pressed ? 0.75 : 1,
          maxWidth: 210,
        },
      ]}
    >
      <StatusDot color={statusColor} size={6} />
      <Text
        numberOfLines={1}
        style={{
          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: selected ? "600" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function ScopeTabs({
  value,
  onChange,
  theme,
}: {
  value: ExperimentScope;
  onChange: (scope: ExperimentScope) => void;
  theme: PluginTheme;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        padding: 2,
        gap: 2,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        alignSelf: "flex-start",
      }}
    >
      {SCOPE_OPTIONS.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityLabel={`${option.label} scope`}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => [
              {
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: active ? theme.colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: active ? theme.colors.border : "transparent",
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "600" : "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function ProjectModeControl({
  mode,
  active,
  disabled,
  onChange,
  theme,
}: {
  mode: ProjectExperimentMode;
  active: boolean;
  disabled: boolean;
  onChange: (next: ProjectExperimentMode) => void;
  theme: PluginTheme;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        padding: 2,
        gap: 2,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      {PROJECT_MODE_OPTIONS.map((option) => {
        const selected = option.value === mode;
        const dotColor = active ? theme.colors.statusSuccess : theme.colors.foregroundMuted;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityLabel={`Agent experiment tools ${option.label}`}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: selected ? theme.colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: selected ? theme.colors.border : "transparent",
                opacity: disabled ? 0.5 : pressed ? 0.78 : 1,
              },
            ]}
          >
            {selected ? <StatusDot color={dotColor} size={6} /> : null}
            <Text
              style={{
                color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: selected ? "600" : "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function ActiveCountsBadge({
  running,
  flagged,
  theme,
}: {
  running: number;
  flagged: number;
  theme: PluginTheme;
}) {
  if (running === 0 && flagged === 0) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {running > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 7,
            paddingVertical: 2,
            borderRadius: 999,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <StatusDot color={theme.colors.accent} size={6} />
          <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
            {running} running
          </Text>
        </View>
      ) : null}
      {flagged > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 7,
            paddingVertical: 2,
            borderRadius: 999,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
          }}
        >
          <StatusDot color={theme.colors.statusWarning} size={6} />
          <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
            {flagged} flagged
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function PhaseBadge({ phase, theme }: { phase: RunPhase; theme: PluginTheme }) {
  const color = phaseColor(phase, theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <StatusDot color={color} size={6} />
      <Text style={{ color, fontSize: 10, fontWeight: "600" }}>{capitalize(phase)}</Text>
    </View>
  );
}

function ContactBadge({ contact, theme }: { contact: RunContact; theme: PluginTheme }) {
  const label = contactLabel(contact);
  if (!label) return null;
  const color = contactColor(contact, theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      <Icon name="WifiOff" size={10} color={color} />
      <Text style={{ color, fontSize: 10, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function ExperimentTreeNode({
  node,
  depth,
  selectedId,
  runsByExperiment,
  theme,
  onSelect,
}: {
  node: TreeNode;
  depth: number;
  selectedId: string | null;
  runsByExperiment: ReadonlyMap<string, readonly RunRecord[]>;
  theme: PluginTheme;
  onSelect: (experimentId: string) => void;
}) {
  const experiment = node.experiment;
  const runs = runsByExperiment.get(experiment.id) ?? [];
  const latest = runs[0];
  const flags = openFlags(latest ?? null);
  const selected = experiment.id === selectedId;
  const metrics = latest ? latest.metrics.slice(0, 2) : [];

  return (
    <View style={{ marginLeft: depth === 0 ? 0 : 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open experiment ${experiment.title}`}
        onPress={() => onSelect(experiment.id)}
        style={({ pressed }) => [
          {
            gap: 6,
            paddingVertical: 10,
            paddingHorizontal: 11,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: selected ? theme.colors.border : "transparent",
            borderLeftWidth: selected ? 3 : 1,
            borderLeftColor: selected ? theme.colors.accent : "transparent",
            backgroundColor: selected ? theme.colors.surface2 : "transparent",
            opacity: pressed ? 0.8 : 1,
          },
        ]}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {depth > 0 ? (
            <Icon name="CornerDownRight" size={12} color={theme.colors.foregroundMuted} />
          ) : (
            <Icon
              name="FlaskConical"
              size={12}
              color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          )}
          <Text
            numberOfLines={2}
            style={{
              flexShrink: 1,
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: selected ? "700" : "600",
            }}
          >
            {experiment.title}
          </Text>
          {flags.length > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginLeft: "auto" }}>
              <Icon name="Flag" size={11} color={theme.colors.statusWarning} />
              <Text style={{ color: theme.colors.statusWarning, fontSize: 10, fontWeight: "700" }}>
                {flags.length}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {latest ? <PhaseBadge phase={latest.phase} theme={theme} /> : null}
          {latest ? <ContactBadge contact={latest.contact} theme={theme} /> : null}
          {latest ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Server" size={10} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {latest.backendLabel}
              </Text>
            </View>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>No runs yet</Text>
          )}
        </View>

        {metrics.length > 0 ? (
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {metrics.map((metric) => (
              <Text
                key={metric.key}
                numberOfLines={1}
                style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
              >
                {metric.key}: {formatMetric(metric)}
              </Text>
            ))}
          </View>
        ) : null}

        {experiment.createdByAgentId ? (
          <AgentTag agentId={experiment.createdByAgentId} theme={theme} />
        ) : null}
      </Pressable>

      {node.children.length > 0 ? (
        <View
          style={{
            marginLeft: 8,
            paddingLeft: 4,
            borderLeftWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          {node.children.map((child) => (
            <ExperimentTreeNode
              key={child.experiment.id}
              node={child}
              depth={depth + 1}
              selectedId={selectedId}
              runsByExperiment={runsByExperiment}
              theme={theme}
              onSelect={onSelect}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function LiveLogTail({
  runId,
  fromByte,
  initialLines,
  theme,
}: {
  runId: string;
  fromByte: number;
  initialLines: readonly string[];
  theme: PluginTheme;
}) {
  const toast = useToast();
  const [lines, setLines] = useState<string[]>(() => [...initialLines].slice(-MAX_LOG_LINES));
  const scrollRef = useRef<NativeScrollView | null>(null);
  const partialRef = useRef("");
  const subscription = useSubscription(
    logStreamSubscription,
    { runId, fromByte },
    (event) => {
      if (event.kind === "chunk" && typeof event.text === "string") {
        const combined = `${partialRef.current}${event.text}`.replace(/\r\n/g, "\n");
        const parts = combined.split("\n");
        partialRef.current = parts.pop() ?? "";
        if (parts.length > 0) {
          setLines((previous) => [...previous, ...parts].slice(-MAX_LOG_LINES));
        }
      } else if (event.kind === "reset") {
        partialRef.current = "";
        setLines([]);
      } else if (event.kind === "eof" && partialRef.current.length > 0) {
        const tail = partialRef.current;
        partialRef.current = "";
        setLines((previous) => [...previous, tail].slice(-MAX_LOG_LINES));
      }
    },
  );

  const statusLabel =
    subscription.status === "live"
      ? "live"
      : subscription.status === "connecting"
        ? "connecting"
        : subscription.status === "error"
          ? "error"
          : "closed";
  const statusColor =
    subscription.status === "live"
      ? theme.colors.statusSuccess
      : subscription.status === "error"
        ? theme.colors.statusDanger
        : theme.colors.foregroundMuted;

  const copy = async () => {
    try {
      await copyText(lines.join("\n"));
      toast.show("Logs copied", { variant: "success" });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <StatusDot color={statusColor} size={6} />
          <Text style={{ color: statusColor, fontSize: 10, fontWeight: "600" }}>
            {statusLabel}
          </Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
          {lines.length} lines
        </Text>
        <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto" }}>
          <Chip label="Copy" onPress={() => void copy()} theme={theme} />
          <Chip
            label="Clear"
            onPress={() => {
              partialRef.current = "";
              setLines([]);
            }}
            theme={theme}
          />
        </View>
      </View>
      <ScrollView
        ref={scrollRef}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
        style={{
          height: 230,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
        contentContainerStyle={{ padding: 8, gap: 2 }}
      >
        {lines.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            Waiting for log output…
          </Text>
        ) : (
          lines.map((line, index) => (
            <Text
              key={`${index}-${line.slice(0, 16)}`}
              style={{ color: theme.colors.foreground, fontSize: 11 }}
            >
              {line.length === 0 ? " " : line}
            </Text>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function LogViewer({
  runId,
  theme,
  onClose,
}: {
  runId: string;
  theme: PluginTheme;
  onClose: () => void;
}) {
  const readLogs = useRpc(readLogsRpc);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<MaybeText>(null);
  const [initialLines, setInitialLines] = useState<string[]>([]);
  const [fromByte, setFromByte] = useState<MaybeNumber>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setInitialLines([]);
    setFromByte(null);
    void (async () => {
      try {
        const result = await readLogs({ runId, tailBytes: 256 * 1024 });
        if (cancelled) return;
        const text = result.text ?? "";
        const lines = text.length > 0 ? text.replace(/\r\n/g, "\n").split("\n") : [];
        setInitialLines(lines.slice(-MAX_LOG_LINES));
        setFromByte(result.end);
      } catch (readError) {
        if (cancelled) return;
        setError(errorMessage(readError));
        setFromByte(0);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [readLogs, runId]);

  return (
    <View style={[{ padding: 12, gap: 8 }, cardStyle(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="Terminal" size={14} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
          Live logs
        </Text>
        <View style={{ marginLeft: "auto" }}>
          <Chip label="Hide" onPress={onClose} theme={theme} />
        </View>
      </View>
      {error ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
          Log history could not be loaded: {error}. Streaming from the start.
        </Text>
      ) : null}
      {loading || fromByte === null ? (
        <View style={{ paddingVertical: 14, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Loading logs…</Text>
        </View>
      ) : (
        <LiveLogTail
          key={`${runId}:${fromByte}`}
          runId={runId}
          fromByte={fromByte}
          initialLines={initialLines}
          theme={theme}
        />
      )}
    </View>
  );
}

function RunHistoryRow({
  run,
  number,
  selected,
  theme,
  busy,
  canOpenAgent,
  onSelect,
  onCancel,
  onOpenAgent,
}: {
  run: RunRecord;
  number: number;
  selected: boolean;
  theme: PluginTheme;
  busy: boolean;
  canOpenAgent: boolean;
  onSelect: () => void;
  onCancel: () => void;
  onOpenAgent: (agentId: string) => void;
}) {
  const cancellable = !isTerminalPhase(run.phase) && !run.cancelling;
  return (
    <View
      style={{
        gap: 6,
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Select run ${number}`}
          onPress={onSelect}
          style={({ pressed }) => [
            {
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flexShrink: 1,
              opacity: pressed ? 0.75 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>
            #{number}
          </Text>
          <PhaseBadge phase={run.phase} theme={theme} />
          <ContactBadge contact={run.contact} theme={theme} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {run.backendLabel}
          </Text>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginLeft: "auto" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {formatDuration(run)}
          </Text>
          {run.exitCode !== null && run.exitCode !== undefined ? (
            <Text
              style={{
                color:
                  run.exitCode === 0 ? theme.colors.statusSuccess : theme.colors.statusDanger,
                fontSize: 10,
                fontWeight: "600",
              }}
            >
              exit {run.exitCode}
            </Text>
          ) : null}
        </View>
      </View>

      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
        {run.command}
      </Text>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {run.launchedByAgentId ? (
          <AgentTag agentId={run.launchedByAgentId} theme={theme} />
        ) : null}
        <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto" }}>
          {run.launchedByAgentId && canOpenAgent ? (
            <Chip
              label="Agent"
              onPress={() => onOpenAgent(run.launchedByAgentId as string)}
              theme={theme}
            />
          ) : null}
          {cancellable ? (
            <Chip
              label={run.cancelling ? "Cancelling…" : "Cancel"}
              tone="danger"
              disabled={busy || run.cancelling}
              onPress={onCancel}
              theme={theme}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

function MetricsComparison({
  runs,
  numbers,
  theme,
}: {
  runs: readonly RunRecord[];
  numbers: ReadonlyMap<string, number>;
  theme: PluginTheme;
}) {
  const compareRuns = runs.slice(0, 4);
  const keys: string[] = [];
  const seen: Record<string, true> = {};
  for (const run of compareRuns) {
    for (const metric of run.metrics) {
      if (!Object.prototype.hasOwnProperty.call(seen, metric.key)) {
        seen[metric.key] = true;
        keys.push(metric.key);
      }
    }
  }

  return (
    <View style={[{ padding: 12, gap: 8 }, cardStyle(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="BarChart3" size={14} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
          Metric comparison
        </Text>
      </View>
      {keys.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          No metrics recorded for these runs yet.
        </Text>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View>
            <View style={{ flexDirection: "row" }}>
              <View style={{ width: 130, padding: 6 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700" }}>
                  Metric
                </Text>
              </View>
              {compareRuns.map((run) => (
                <View key={run.id} style={{ width: 100, padding: 6 }}>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 10,
                      fontWeight: "700",
                      textAlign: "right",
                    }}
                  >
                    #{numbers.get(run.id) ?? "?"}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: phaseColor(run.phase, theme),
                      fontSize: 9,
                      textAlign: "right",
                    }}
                  >
                    {capitalize(run.phase)}
                  </Text>
                </View>
              ))}
            </View>
            {keys.map((key) => (
              <View
                key={key}
                style={{
                  flexDirection: "row",
                  borderTopWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <View style={{ width: 130, padding: 6 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {key}
                  </Text>
                </View>
                {compareRuns.map((run) => (
                  <View key={`${key}:${run.id}`} style={{ width: 100, padding: 6 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 11,
                        textAlign: "right",
                      }}
                    >
                      {metricValue(run, key)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function FlagsDecision({
  run,
  busy,
  theme,
  onChoose,
}: {
  run: RunRecord;
  busy: boolean;
  theme: PluginTheme;
  onChoose: (flagId: string, choice: FlagChoice) => void;
}) {
  const flags = openFlags(run);
  if (flags.length === 0) return null;
  return (
    <View style={[{ padding: 12, gap: 10 }, cardStyle(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Flag" size={14} color={theme.colors.statusWarning} />
        <Text style={{ color: theme.colors.statusWarning, fontSize: 13, fontWeight: "700" }}>
          Needs a decision
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
          {flags.length} open
        </Text>
      </View>
      {flags.map((flag) => (
        <View
          key={flag.id}
          style={{
            gap: 6,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>
              {flag.title}
            </Text>
            <Text
              style={{
                color:
                  flag.severity === "error" || flag.severity === "critical"
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning,
                fontSize: 9,
                fontWeight: "700",
              }}
            >
              {flag.severity.toUpperCase()}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {flag.summary}
          </Text>
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            <Chip
              label="Keep"
              tone="success"
              disabled={busy}
              onPress={() => onChoose(flag.id, "keep")}
              theme={theme}
            />
            <Chip
              label="Stop"
              tone="danger"
              disabled={busy}
              onPress={() => onChoose(flag.id, "stop")}
              theme={theme}
            />
            <Chip
              label="Ask"
              tone="warning"
              disabled={busy}
              onPress={() => onChoose(flag.id, "ask")}
              theme={theme}
            />
          </View>
        </View>
      ))}
    </View>
  );
}

function LaunchBar({
  experiment,
  backend,
  theme,
  compact,
  busy,
  onChangeBackend,
  onRun,
}: {
  experiment: ExperimentRecord;
  backend: string;
  theme: PluginTheme;
  compact: boolean;
  busy: boolean;
  onChangeBackend: (backend: "local" | "slurm" | "ssh") => void;
  onRun: (command: string, host: string) => void;
}) {
  const [command, setCommand] = useState("");
  const [host, setHost] = useState("");
  return (
    <View style={[{ padding: 12, gap: 10 }, cardStyle(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Play" size={14} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
          Launch a run
        </Text>
      </View>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8, alignItems: compact ? "stretch" : "center" }}>
        <View
          style={{
            flexDirection: "row",
            padding: 2,
            gap: 2,
            borderRadius: 8,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
            alignSelf: "flex-start",
          }}
        >
          {BACKEND_OPTIONS.map((option) => {
            const active = backend === option;
            const label = option === "local" ? "Local" : option === "slurm" ? "Slurm" : "SSH";
            return (
              <Pressable
                key={option}
                accessibilityRole="button"
                accessibilityLabel={`Backend ${label}`}
                onPress={() => onChangeBackend(option)}
                style={({ pressed }) => [
                  {
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    borderRadius: 6,
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                    borderWidth: 1,
                    borderColor: active ? theme.colors.border : "transparent",
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View
          style={{
            flex: 1,
            flexDirection: compact ? "column" : "row",
            gap: 8,
            minWidth: 0,
          }}
        >
          <TextInput
            value={command}
            onChangeText={setCommand}
            placeholder={experiment.runCommand}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              flex: 1,
              minWidth: 0,
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 9,
              paddingVertical: 7,
              fontSize: 12,
            }}
          />
          {backend !== "local" ? (
            <TextInput
              value={host}
              onChangeText={setHost}
              placeholder={backend === "slurm" ? "partition / host" : "user@host"}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                width: compact ? "100%" : 150,
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 9,
                paddingVertical: 7,
                fontSize: 12,
              }}
            />
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Run experiment"
            disabled={busy}
            onPress={() => onRun(command.trim(), host.trim())}
            style={({ pressed }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
                opacity: busy ? 0.5 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="Play" size={13} color={theme.colors.accentForeground} />
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: 12,
                fontWeight: "700",
              }}
            >
              {busy ? "Launching…" : "Run"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function FieldLabel({ children, theme }: { children: string; theme: PluginTheme }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
      {children}
    </Text>
  );
}

function CreateExperimentModal({
  open,
  onOpenChange,
  theme,
  experiments,
  defaultParentId,
  creating,
  canCreate,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginTheme;
  experiments: readonly ExperimentRecord[];
  defaultParentId: string | null;
  creating: boolean;
  canCreate: boolean;
  onCreate: (input: {
    title: string;
    description: string;
    command: string;
    parentId: string | null;
  }) => AsyncBoolean;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [command, setCommand] = useState("");
  const [parentId, setParentId] = useState<MaybeText>(defaultParentId);

  useEffect(() => {
    if (open) setParentId(defaultParentId);
  }, [open, defaultParentId]);

  const submit = async () => {
    const created = await onCreate({ title, description, command, parentId });
    if (created) {
      setTitle("");
      setDescription("");
      setCommand("");
      setParentId(null);
    }
  };

  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  } as const;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New experiment"
      icon={<Icon name="FlaskConical" size={17} color={theme.colors.accent} />}
    >
      <Modal.Content contentContainerStyle={{ gap: 12 }}>
        <View style={{ gap: 5 }}>
          <FieldLabel theme={theme}>Title</FieldLabel>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="Ablation: learning rate 3e-4"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={inputStyle}
          />
        </View>
        <View style={{ gap: 5 }}>
          <FieldLabel theme={theme}>Run command</FieldLabel>
          <TextInput
            value={command}
            onChangeText={setCommand}
            placeholder="python train.py --lr 3e-4"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={inputStyle}
          />
        </View>
        <View style={{ gap: 5 }}>
          <FieldLabel theme={theme}>Description (optional)</FieldLabel>
          <TextInput
            value={description}
            onChangeText={setDescription}
            placeholder="What is being tested?"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={{ ...inputStyle, minHeight: 64, textAlignVertical: "top" }}
          />
        </View>
        <View style={{ gap: 6 }}>
          <FieldLabel theme={theme}>Parent experiment (optional)</FieldLabel>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: 6, paddingVertical: 2 }}>
              <Chip
                label="None (root)"
                active={parentId === null}
                onPress={() => setParentId(null)}
                theme={theme}
              />
              {experiments.map((experiment) => (
                <Chip
                  key={experiment.id}
                  label={experiment.title}
                  active={parentId === experiment.id}
                  onPress={() => setParentId(experiment.id)}
                  theme={theme}
                />
              ))}
            </View>
          </ScrollView>
        </View>
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Chip label="Cancel" onPress={() => onOpenChange(false)} theme={theme} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Create experiment"
            disabled={creating || !canCreate}
            onPress={() => void submit()}
            style={({ pressed }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
                opacity: creating || !canCreate ? 0.45 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: 12,
                fontWeight: "700",
              }}
            >
              {creating ? "Creating…" : "Create"}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

function SectionTitle({
  icon,
  title,
  trailing,
  theme,
}: {
  icon: string;
  title: string;
  trailing?: string;
  theme: PluginTheme;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Icon name={icon} size={14} color={theme.colors.accent} />
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
        {title}
      </Text>
      {trailing ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>{trailing}</Text>
      ) : null}
    </View>
  );
}

function ExperimentDetails({
  experiment,
  runs,
  selectedRun,
  numbers,
  theme,
  compact,
  busy,
  backend,
  logsOpen,
  canOpenAgent,
  onBack,
  onSelectRun,
  onChangeBackend,
  onRun,
  onCancelRun,
  onChooseFlag,
  onOpenAgent,
  onToggleLogs,
}: {
  experiment: ExperimentRecord;
  runs: readonly RunRecord[];
  selectedRun: RunRecord | null;
  numbers: ReadonlyMap<string, number>;
  theme: PluginTheme;
  compact: boolean;
  busy: boolean;
  backend: "local" | "slurm" | "ssh";
  logsOpen: boolean;
  canOpenAgent: boolean;
  onBack: () => void;
  onSelectRun: (run: RunRecord) => void;
  onChangeBackend: (backend: "local" | "slurm" | "ssh") => void;
  onRun: (command: string, host: string) => void;
  onCancelRun: (run: RunRecord) => void;
  onChooseFlag: (run: RunRecord, flagId: string, choice: FlagChoice) => void;
  onOpenAgent: (agentId: string) => void;
  onToggleLogs: () => void;
}) {
  const branch = experiment.branchName ?? experiment.gitRef ?? null;
  const latestRun = runs[0] ?? null;
  const active = selectedRun ? isActivePhase(selectedRun.phase) : false;

  return (
    <View style={{ gap: 10 }}>
      {compact ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to experiment list"
          onPress={onBack}
          style={({ pressed }) => [
            {
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              alignSelf: "flex-start",
              paddingVertical: 4,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
        >
          <Icon name="ArrowLeft" size={14} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
            All experiments
          </Text>
        </Pressable>
      ) : null}

      <View style={[{ padding: 16, gap: 12 }, cardStyle(theme)]}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
          <View style={{ flex: 1, gap: 4, minWidth: 0 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 18,
                fontWeight: "700",
                lineHeight: 23,
              }}
            >
              {experiment.title}
            </Text>
            {experiment.description ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {experiment.description}
              </Text>
            ) : null}
          </View>
          {latestRun ? <PhaseBadge phase={latestRun.phase} theme={theme} /> : null}
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Icon name="Terminal" size={12} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={2}
            style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}
          >
            {experiment.runCommand}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          {branch ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="GitBranch" size={12} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{branch}</Text>
            </View>
          ) : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {runs.length} run{runs.length === 1 ? "" : "s"}
          </Text>
          {experiment.createdByAgentId ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginLeft: "auto" }}>
              <AgentTag agentId={experiment.createdByAgentId} theme={theme} />
              {canOpenAgent ? (
                <Chip
                  label="Open agent"
                  onPress={() => onOpenAgent(experiment.createdByAgentId as string)}
                  theme={theme}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      </View>

      <LaunchBar
        experiment={experiment}
        backend={backend}
        theme={theme}
        compact={compact}
        busy={busy}
        onChangeBackend={onChangeBackend}
        onRun={onRun}
      />

      {selectedRun ? (
        <FlagsDecision
          run={selectedRun}
          busy={busy}
          theme={theme}
          onChoose={(flagId, choice) => onChooseFlag(selectedRun, flagId, choice)}
        />
      ) : null}

      <View style={[{ padding: 12, gap: 8 }, cardStyle(theme)]}>
        <SectionTitle
          icon="ListOrdered"
          title="Run history"
          trailing={`${runs.length} total`}
          theme={theme}
        />
        {runs.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No runs yet. Launch the first run above.
          </Text>
        ) : (
          runs.map((run) => (
            <RunHistoryRow
              key={run.id}
              run={run}
              number={numbers.get(run.id) ?? 0}
              selected={selectedRun?.id === run.id}
              theme={theme}
              busy={busy}
              canOpenAgent={canOpenAgent}
              onSelect={() => onSelectRun(run)}
              onCancel={() => onCancelRun(run)}
              onOpenAgent={onOpenAgent}
            />
          ))
        )}
      </View>

      <MetricsComparison runs={runs} numbers={numbers} theme={theme} />

      <View style={[{ padding: 12, gap: 8 }, cardStyle(theme)]}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <SectionTitle icon="Terminal" title="Logs" theme={theme} />
          <View style={{ marginLeft: "auto" }}>
            <Chip
              label={logsOpen ? "Hide logs" : "Show live logs"}
              disabled={!selectedRun}
              active={logsOpen}
              onPress={onToggleLogs}
              theme={theme}
            />
          </View>
        </View>
        {!selectedRun ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Select a run to stream its logs.
          </Text>
        ) : logsOpen ? (
          <LogViewer
            runId={selectedRun.id}
            theme={theme}
            onClose={onToggleLogs}
          />
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {active
              ? "This run is active. Open live logs to follow output in real time."
              : "Open live logs to inspect the recorded output."}
          </Text>
        )}
      </View>
    </View>
  );
}

export function ExperimentsPanel(props: PluginWorkspacePanelProps) {
  const { workspaceId, tab, theme, layout } = props;
  const compact = layout.compact;
  const toast = useToast();
  const queryClient = useQueryClient();

  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    id: snapshot.id,
    name: snapshot.name,
    directory: snapshot.directory,
    projectRootPath: snapshot.projectRootPath,
  }));

  const [tabState, setTabState] = useTabState<TabState>(tab, TabStateSchema, DEFAULT_TAB_STATE);
  const { scope, backend, experimentId, runId, logsOpen } = tabState;

  const updateTab = useCallback(
    (patch: Partial<TabState>) => {
      setTabState({ ...tabState, ...patch });
    },
    [setTabState, tabState],
  );

  const agentRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId,
    orderBy: (left, right) => right.updatedAt.localeCompare(left.updatedAt),
  });

  const effectiveAgentId = useMemo(() => {
    if (scope !== "agent") return null;
    if (tabState.agentId && agentRefs.some((ref) => ref.id === tabState.agentId)) {
      return tabState.agentId;
    }
    return agentRefs[0]?.id ?? null;
  }, [agentRefs, scope, tabState.agentId]);

  const projectRoot = workspace?.projectRootPath ?? workspace?.directory ?? null;

  const listExperiments = useRpc(listExperimentsRpc);
  const createExperiment = useRpc(createExperimentRpc);
  const launchRun = useRpc(launchRunRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const chooseFlag = useRpc(chooseFlagRpc);
  const bootstrap = useRpc(bootstrapRpc);
  const getProjectMode = useRpc(projectModeRpc);
  const updateProjectMode = useRpc(setProjectModeRpc);

  const projectModeQuery = useQuery({
    queryKey: [...QUERY_ROOT, "projectMode", projectRoot],
    queryFn: () => getProjectMode({ projectRoot: projectRoot! }),
    enabled: Boolean(projectRoot),
  });
  const [savingMode, setSavingMode] = useState(false);

  const handleSetProjectMode = useCallback(
    async (mode: ProjectExperimentMode) => {
      if (!projectRoot || savingMode) return;
      setSavingMode(true);
      try {
        const next = await updateProjectMode({ projectRoot, mode });
        queryClient.setQueryData([...QUERY_ROOT, "projectMode", projectRoot], next);
        void queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
        toast.show(
          next.active
            ? `Experiments ${mode.toUpperCase()} (registered with orx; active for new agent sessions)`
            : `Experiments ${mode.toUpperCase()} (quiet for everyday dev)`,
          { variant: "success" },
        );
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        setSavingMode(false);
      }
    },
    [projectRoot, queryClient, savingMode, toast, updateProjectMode],
  );

  const queryInput = useMemo(
    () => ({
      scope,
      agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
      workspaceId: scope === "project" ? undefined : workspaceId,
      projectRoot: projectRoot ?? undefined,
      includeArchived: false,
    }),
    [effectiveAgentId, projectRoot, scope, workspaceId],
  );

  const queryReady =
    (scope !== "agent" || effectiveAgentId !== null) &&
    (scope !== "project" || projectRoot !== null);

  const experimentsQuery = useQuery({
    queryKey: [...QUERY_ROOT, queryInput],
    queryFn: () => listExperiments(queryInput),
    enabled: queryReady,
  });

  const eventInput = useMemo(
    () => ({
      workspaceId: scope === "project" ? undefined : workspaceId,
      projectRoot: projectRoot ?? undefined,
      agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
    }),
    [effectiveAgentId, projectRoot, scope, workspaceId],
  );

  useSubscription(runsEventsSubscription, eventInput, (event) => {
    if (
      event.kind === "snapshot" ||
      event.kind === "run_updated" ||
      event.kind === "experiment_updated"
    ) {
      void queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
    }
  });

  const bootstrapped = useRef(false);
  useEffect(() => {
    if (bootstrapped.current) return;
    bootstrapped.current = true;
    void bootstrap({}).catch(() => undefined);
  }, [bootstrap]);

  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState<MaybeText>(null);

  const experiments = experimentsQuery.data?.experiments ?? [];
  const runs = experimentsQuery.data?.runs ?? [];
  const activeCounts = experimentsQuery.data?.activeCounts ?? {
    running: 0,
    flagged: 0,
    total: 0,
  };

  const runsByExperiment = useMemo(() => {
    const map = new Map<string, RunRecord[]>();
    for (const run of runs) {
      const list = map.get(run.experimentId);
      if (list) list.push(run);
      else map.set(run.experimentId, [run]);
    }
    for (const list of map.values()) {
      list.sort((left, right) => right.createdAt - left.createdAt);
    }
    return map;
  }, [runs]);

  const forest = useMemo(() => buildForest(experiments), [experiments]);
  const numbers = useMemo(() => runNumberMap(runs), [runs]);

  const selectedExperiment = useMemo(() => {
    if (!experimentId) return null;
    return experiments.find((experiment) => experiment.id === experimentId) ?? null;
  }, [experimentId, experiments]);

  const experimentRuns = selectedExperiment
    ? runsByExperiment.get(selectedExperiment.id) ?? []
    : [];

  const selectedRun = useMemo(() => {
    if (experimentRuns.length === 0) return null;
    if (runId) {
      const found = experimentRuns.find((run) => run.id === runId);
      if (found) return found;
    }
    return experimentRuns[0] ?? null;
  }, [experimentRuns, runId]);

  const selectExperiment = useCallback(
    (id: string) => {
      const list = runsByExperiment.get(id) ?? [];
      const latest = list[0] ?? null;
      updateTab({
        experimentId: id,
        runId: latest?.id ?? null,
        logsOpen: latest ? isActivePhase(latest.phase) : false,
      });
    },
    [runsByExperiment, updateTab],
  );

  const selectRun = useCallback(
    (run: RunRecord) => {
      updateTab({ runId: run.id });
    },
    [updateTab],
  );

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
  }, [queryClient]);

  const handleCreate = useCallback(
    async (input: {
      title: string;
      description: string;
      command: string;
      parentId: string | null;
    }): AsyncBoolean => {
      if (!projectRoot) {
        toast.error("This workspace has no project root.");
        return false;
      }
      if (input.title.trim().length === 0 || input.command.trim().length === 0) {
        toast.error("Title and run command are required.");
        return false;
      }
      setBusy("create");
      try {
        const result = await createExperiment({
          projectRoot,
          workspaceId,
          agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
          title: input.title.trim(),
          description: input.description.trim() || undefined,
          runCommand: input.command.trim(),
          parentExperimentId: input.parentId ?? undefined,
        });
        await queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
        updateTab({
          experimentId: result.experiment.id,
          runId: null,
          logsOpen: false,
        });
        setCreateOpen(false);
        toast.show("Experiment created", { variant: "success" });
        return true;
      } catch (error) {
        toast.error(errorMessage(error));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [
      createExperiment,
      effectiveAgentId,
      projectRoot,
      queryClient,
      scope,
      toast,
      updateTab,
      workspaceId,
    ],
  );

  const handleLaunch = useCallback(
    async (command: string, host: string) => {
      if (!selectedExperiment) return;
      setBusy("launch");
      try {
        const result = await launchRun({
          experimentId: selectedExperiment.id,
          workspaceId: selectedExperiment.workspaceId ?? workspaceId,
          agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
          backend,
          host: host || undefined,
          command: command || undefined,
        });
        await queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
        updateTab({ runId: result.run.id, logsOpen: true });
        toast.show("Run submitted", { variant: "success" });
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        setBusy(null);
      }
    },
    [
      backend,
      effectiveAgentId,
      launchRun,
      queryClient,
      scope,
      selectedExperiment,
      toast,
      updateTab,
      workspaceId,
    ],
  );

  const handleCancelRun = useCallback(
    async (run: RunRecord) => {
      setBusy(`cancel:${run.id}`);
      try {
        await cancelRun({
          runId: run.id,
          agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
        });
        await queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
        toast.show(`Cancellation requested for run #${numbers.get(run.id) ?? "?"}`, {
          variant: "info",
        });
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        setBusy(null);
      }
    },
    [cancelRun, effectiveAgentId, numbers, queryClient, scope, toast],
  );

  const handleChooseFlag = useCallback(
    async (run: RunRecord, flagId: string, choice: FlagChoice) => {
      setBusy(`flag:${run.id}:${flagId}`);
      try {
        await chooseFlag({
          runId: run.id,
          flagId,
          choice,
          agentId: scope === "agent" ? effectiveAgentId ?? undefined : undefined,
        });
        await queryClient.invalidateQueries({ queryKey: QUERY_ROOT });
        toast.show(`Flag marked ${choice}`, { variant: "success" });
      } catch (error) {
        toast.error(errorMessage(error));
      } finally {
        setBusy(null);
      }
    },
    [chooseFlag, effectiveAgentId, queryClient, scope, toast],
  );

  const openAgent = useCallback(
    (agentId: string) => {
      props.navigation?.openAgent({ agentId });
    },
    [props.navigation],
  );

  const canOpenAgent = Boolean(props.navigation?.openAgent);

  const scopeLabel =
    scope === "agent" ? "Agent experiments" : scope === "workspace" ? "Workspace experiments" : "Project tree";

  const listPane = (
    <View
      style={{
        width: compact ? "100%" : 356,
        flexShrink: 0,
        borderRightWidth: compact ? 0 : 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {scopeLabel} · {experiments.length}
          </Text>
          {projectRoot ? (
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}
            >
              {(scope === "project" ? projectRoot : workspace?.directory ?? projectRoot).split("/").pop()}
            </Text>
          ) : null}
        </View>

        {forest.length === 0 ? (
          <View
            style={{
              gap: 10,
              paddingVertical: 28,
              paddingHorizontal: 16,
              alignItems: "center",
              borderRadius: 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              marginTop: 4,
            }}
          >
            <Icon name="FlaskConical" size={24} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {projectModeQuery.data && !projectModeQuery.data.active
                ? "Quiet in dev mode"
                : "No experiments yet"}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                textAlign: "center",
                lineHeight: 17,
                maxWidth: 260,
              }}
            >
              {projectModeQuery.data && !projectModeQuery.data.active
                ? "Experiment tools stay off for regular coding repos. Enable them here or create a baseline to start tracking runs."
                : "Create a baseline here, or ask an agent to run training or evaluation jobs."}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "center", marginTop: 2 }}>
              {projectModeQuery.data && !projectModeQuery.data.active ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Enable experiments for this project"
                  disabled={savingMode}
                  onPress={() => void handleSetProjectMode("on")}
                  style={({ pressed }) => [
                    {
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: 8,
                      backgroundColor: theme.colors.accent,
                      opacity: savingMode ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                    {savingMode ? "Enabling…" : "Turn on for project"}
                  </Text>
                </Pressable>
              ) : null}
              <Chip label="Create baseline" onPress={() => setCreateOpen(true)} theme={theme} />
            </View>
          </View>
        ) : (
          <View style={{ gap: 2 }}>
            {forest.map((node) => (
              <ExperimentTreeNode
                key={node.experiment.id}
                node={node}
                depth={0}
                selectedId={selectedExperiment?.id ?? null}
                runsByExperiment={runsByExperiment}
                theme={theme}
                onSelect={selectExperiment}
              />
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );

  const detailPane = (
    <View style={{ flex: 1, minWidth: 0 }}>
      <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
        {selectedExperiment ? (
          <ExperimentDetails
            experiment={selectedExperiment}
            runs={experimentRuns}
            selectedRun={selectedRun}
            numbers={numbers}
            theme={theme}
            compact={compact}
            busy={busy !== null}
            backend={backend}
            logsOpen={logsOpen}
            canOpenAgent={canOpenAgent}
            onBack={() => updateTab({ experimentId: null, runId: null, logsOpen: false })}
            onSelectRun={selectRun}
            onChangeBackend={(next) => updateTab({ backend: next })}
            onRun={(command, host) => void handleLaunch(command, host)}
            onCancelRun={(run) => void handleCancelRun(run)}
            onChooseFlag={(run, flagId, choice) => void handleChooseFlag(run, flagId, choice)}
            onOpenAgent={openAgent}
            onToggleLogs={() => updateTab({ logsOpen: !logsOpen })}
          />
        ) : (
          <View style={{ flex: 1, paddingVertical: 40, alignItems: "center", gap: 10 }}>
            <Icon name="FlaskConical" size={34} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
              Select an experiment
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                textAlign: "center",
                maxWidth: 320,
                lineHeight: 17,
              }}
            >
              Inspect runs, compare metrics, settle flags, and follow live logs from the experiment
              tree.
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );

  const showList = !compact || !selectedExperiment;
  const showDetail = !compact || Boolean(selectedExperiment);
  const showPanelHeader = !compact || !selectedExperiment;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {showPanelHeader ? (
      <View
        style={{
          paddingHorizontal: 14,
          paddingVertical: 11,
          gap: 10,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            <Icon name="FlaskConical" size={16} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
              Experiments
            </Text>
            <ActiveCountsBadge
              running={activeCounts.running}
              flagged={activeCounts.flagged}
              theme={theme}
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
            {projectRoot && projectModeQuery.data ? (
              <ProjectModeControl
                mode={projectModeQuery.data.mode}
                active={projectModeQuery.data.active}
                disabled={savingMode}
                onChange={(next) => void handleSetProjectMode(next)}
                theme={theme}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh experiments"
              onPress={refresh}
              style={({ pressed }) => [
                {
                  padding: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New experiment"
              onPress={() => setCreateOpen(true)}
              style={({ pressed }) => [
                {
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 11,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                New
              </Text>
            </Pressable>
          </View>
        </View>

        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "center",
            gap: 8,
          }}
        >
          <ScopeTabs
            value={scope}
            onChange={(next) =>
              updateTab({
                scope: next,
                experimentId: null,
                runId: null,
                logsOpen: false,
              })
            }
            theme={theme}
          />
          {scope === "agent" ? (
            agentRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                No agents in this workspace yet.
              </Text>
            ) : (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ flexDirection: "row", gap: 6, paddingVertical: 1 }}>
                  {agentRefs.map((ref, index) => (
                    <AgentChip
                      key={ref.id}
                      agentId={ref.id}
                      fallback={`Agent ${index + 1}`}
                      selected={effectiveAgentId === ref.id}
                      theme={theme}
                      onPress={() =>
                        updateTab({
                          agentId: ref.id,
                          experimentId: null,
                          runId: null,
                          logsOpen: false,
                        })
                      }
                    />
                  ))}
                </View>
              </ScrollView>
            )
          ) : null}
        </View>
      </View>
      ) : null}

      {experimentsQuery.isError ? (
        <View style={{ padding: 12 }}>
          <ErrorNote
            message={errorMessage(experimentsQuery.error)}
            theme={theme}
            onRetry={refresh}
          />
        </View>
      ) : !queryReady ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 20 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {scope === "agent"
              ? "Waiting for an agent in this workspace."
              : "Waiting for the workspace project root."}
          </Text>
        </View>
      ) : experimentsQuery.isPending ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Loading />
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: compact ? "column" : "row", minHeight: 0 }}>
          {showList ? listPane : null}
          {showDetail ? detailPane : null}
        </View>
      )}

      <CreateExperimentModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        theme={theme}
        experiments={experiments}
        defaultParentId={selectedExperiment?.id ?? null}
        creating={busy === "create"}
        canCreate={Boolean(projectRoot)}
        onCreate={handleCreate}
      />
    </View>
  );
}

export default ExperimentsPanel;
