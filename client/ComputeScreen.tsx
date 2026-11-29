import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  bootstrapRpc,
  cancelRunRpc,
  computeOverviewRpc,
  computeStatusRpc,
  retryHostRpc,
  runsEventsSubscription,
  setComputeDefaultRpc,
} from "../shared/contracts";
import type {
  ComputeHost,
  ComputeHostStatus,
  ComputeTargetId,
  ComputeTargetSummary,
  RunContact,
  RunPhase,
  RunRecord,
} from "../shared/types";
import {
  ComputeTargetDetail,
  TARGET_META,
  formatLocalHardwareSummary,
} from "./ComputeTargetDetail";

type Theme = PluginTheme;
type Tone = "muted" | "accent" | "success" | "warning" | "danger";

const ORX_INSTALL_COMMAND = "curl -fsSL https://openresearch.sh/install.sh | sh";

function toneColor(theme: Theme, tone: Tone): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "accent":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

function StatusDot(props: { tone: Tone; theme: Theme; size?: number }) {
  const size = props.size ?? 6;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: toneColor(props.theme, props.tone),
      }}
    />
  );
}

function StatusLabel(props: { label: string; tone: Tone; theme: Theme }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <StatusDot tone={props.tone} theme={props.theme} />
      <Text style={{ color: toneColor(props.theme, props.tone), fontSize: 11, fontWeight: "600" }}>
        {props.label}
      </Text>
    </View>
  );
}

function ActionButton(props: {
  label: string;
  onPress(): void;
  theme: Theme;
  tone?: "primary" | "default" | "danger";
  disabled?: boolean;
  compact?: boolean;
  icon?: string;
}) {
  const { label, onPress, theme, tone = "default", disabled = false, compact = false, icon } = props;
  const isPrimary = tone === "primary";
  const isDanger = tone === "danger";
  const textColor = isPrimary
    ? theme.colors.accentForeground
    : isDanger
      ? theme.colors.statusDanger
      : theme.colors.foreground;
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
          paddingVertical: compact ? 5 : 6,
          paddingHorizontal: compact ? 9 : 11,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: isPrimary
            ? theme.colors.accent
            : isDanger
              ? theme.colors.statusDanger
              : theme.colors.border,
          backgroundColor: isPrimary ? theme.colors.accent : theme.colors.surface0,
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={13} color={textColor} /> : null}
      <Text style={{ color: textColor, fontSize: compact ? 11 : 12, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function toneForHostStatus(status: ComputeHostStatus): Tone {
  switch (status) {
    case "live":
      return "success";
    case "connecting":
      return "accent";
    case "backoff":
      return "warning";
    case "needs_auth":
      return "danger";
    default:
      return "muted";
  }
}

function labelForHostStatus(status: ComputeHostStatus): string {
  switch (status) {
    case "live":
      return "Live";
    case "connecting":
      return "Connecting";
    case "backoff":
      return "Backoff";
    case "needs_auth":
      return "Needs auth";
    default:
      return "Idle";
  }
}

function toneForPhase(phase: RunPhase): Tone {
  switch (phase) {
    case "done":
      return "success";
    case "failed":
    case "lost":
      return "danger";
    case "cancelled":
      return "muted";
    default:
      return "accent";
  }
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1);
}

function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(rest).padStart(2, "0")}s`;
  return `${rest}s`;
}

function formatRetry(nextRetryMs: number | null | undefined, now: number): string | null {
  if (nextRetryMs === null || nextRetryMs === undefined) return null;
  const target = nextRetryMs > 1_000_000_000_000 ? nextRetryMs : now + nextRetryMs;
  const remaining = Math.round((target - now) / 1000);
  if (remaining <= 0) return "retrying now";
  return `next retry in ${formatDuration(remaining)}`;
}

function previewCommand(command: string): string {
  const trimmed = (command.split("\n")[0] ?? "").trim();
  return trimmed.length <= 96 ? trimmed : `${trimmed.slice(0, 96)}…`;
}

function contactWarning(contact: RunContact): { text: string; tone: Tone } | null {
  switch (contact.type) {
    case "live":
      return null;
    case "unreachable":
      return { text: `Unreachable: ${contact.cause}`, tone: "warning" };
    case "needs_auth":
      return { text: `Needs auth: ${contact.cause}`, tone: "danger" };
    case "unreconciled":
      return { text: `Unreconciled: ${contact.detail}`, tone: "warning" };
    case "stopping":
      return { text: `Stopping (${contact.count})`, tone: "muted" };
    default:
      return null;
  }
}

function DefaultTargetSegmented(props: {
  targets: ComputeTargetSummary[];
  defaultBackend: string;
  disabled: boolean;
  onSelect(backend: ComputeTargetId): void;
  theme: Theme;
}) {
  const { targets, defaultBackend, disabled, onSelect, theme } = props;
  if (targets.length === 0) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        padding: 2,
        gap: 2,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      {targets.map((target) => {
        const selected = target.id === defaultBackend;
        const meta = TARGET_META[target.id];
        return (
          <Pressable
            key={target.id}
            accessibilityRole="button"
            accessibilityLabel={`Default ${meta.label}`}
            disabled={disabled}
            onPress={() => onSelect(target.id)}
            style={({ pressed }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: selected ? theme.colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: selected ? theme.colors.border : "transparent",
                opacity: disabled ? 0.5 : pressed ? 0.78 : 1,
              },
            ]}
          >
            {selected ? <StatusDot tone="accent" theme={theme} size={6} /> : null}
            <Text
              style={{
                color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: selected ? "600" : "500",
              }}
            >
              {meta.shortLabel}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function ReadyTargetCard(props: {
  target: ComputeTargetSummary;
  isDefault: boolean;
  summaryOverride?: string | null;
  attention?: string | null;
  theme: Theme;
  compact: boolean;
  onOpen(): void;
}) {
  const { target, isDefault, summaryOverride, attention, theme, compact, onOpen } = props;
  const meta = TARGET_META[target.id];
  const summary = summaryOverride ?? target.summary;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={meta.label}
      disabled={!target.enabled}
      onPress={onOpen}
      style={({ pressed }) => [
        {
          flexGrow: 1,
          flexBasis: compact ? "100%" : 260,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: attention ? theme.colors.statusWarning : theme.colors.border,
          borderLeftWidth: isDefault ? 3 : 1,
          borderLeftColor: isDefault
            ? theme.colors.accent
            : attention
              ? theme.colors.statusWarning
              : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: 15,
          gap: 10,
          opacity: !target.enabled ? 0.5 : pressed ? 0.82 : 1,
        },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 1 }}>
          <View
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon
              name={meta.icon}
              size={15}
              color={isDefault ? theme.colors.accent : theme.colors.foreground}
            />
          </View>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}
          >
            {meta.label}
          </Text>
        </View>
        {isDefault ? (
          <StatusLabel label="Default" tone="accent" theme={theme} />
        ) : (
          <StatusLabel label="Ready" tone="success" theme={theme} />
        )}
      </View>

      <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 17 }}>
        {summary}
      </Text>

      {attention ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
          {attention}
        </Text>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: 2,
        }}
      >
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}>
          {meta.description}
        </Text>
        <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600", marginLeft: 8 }}>
          Configure →
        </Text>
      </View>
    </Pressable>
  );
}

function AvailableTargetRow(props: {
  target: ComputeTargetSummary;
  first: boolean;
  theme: Theme;
  onOpen(): void;
}) {
  const { target, first, theme, onOpen } = props;
  const meta = TARGET_META[target.id];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Set up ${meta.label}`}
      disabled={!target.enabled}
      onPress={onOpen}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: theme.colors.border,
          opacity: !target.enabled ? 0.5 : pressed ? 0.78 : 1,
        },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: 7,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={meta.icon} size={13} color={theme.colors.foregroundMuted} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {meta.label}
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {target.summary || meta.description}
          </Text>
        </View>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
        {meta.setupLabel} →
      </Text>
    </Pressable>
  );
}

function HostAlertRow(props: {
  host: ComputeHost;
  theme: Theme;
  compact: boolean;
  now: number;
  pending: boolean;
  onRetry(alias: string): void;
  onOpenSsh(): void;
}) {
  const { host, theme, compact, now, pending, onRetry, onOpenSsh } = props;
  const isAuth = host.status === "needs_auth";
  const retry = formatRetry(host.nextRetryMs, now);
  return (
    <View
      style={{
        borderLeftWidth: 3,
        borderLeftColor: isAuth ? theme.colors.statusDanger : theme.colors.statusWarning,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          <Icon
            name="AlertTriangle"
            size={14}
            color={isAuth ? theme.colors.statusDanger : theme.colors.statusWarning}
          />
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
            {host.alias}
          </Text>
          <StatusLabel
            label={labelForHostStatus(host.status)}
            tone={toneForHostStatus(host.status)}
            theme={theme}
          />
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <ActionButton
            compact
            label={pending ? "Retrying…" : "Retry"}
            onPress={() => onRetry(host.alias)}
            disabled={pending}
            theme={theme}
            tone={isAuth ? "danger" : "default"}
          />
          <ActionButton compact label="SSH settings" onPress={onOpenSsh} theme={theme} />
        </View>
      </View>
      {host.cause ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{host.cause}</Text>
      ) : null}
      {retry ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{retry}</Text>
      ) : null}
    </View>
  );
}

function ActiveRunRow(props: {
  run: RunRecord;
  first: boolean;
  theme: Theme;
  compact: boolean;
  now: number;
  cancelling: boolean;
  canOpenWorkspace: boolean;
  canOpenAgent: boolean;
  onOpenWorkspace(workspaceId: string): void;
  onOpenAgent(agentId: string): void;
  onCancel(runId: string): void;
}) {
  const {
    run,
    first,
    theme,
    compact,
    now,
    cancelling,
    canOpenWorkspace,
    canOpenAgent,
    onOpenWorkspace,
    onOpenAgent,
    onCancel,
  } = props;
  const warning = contactWarning(run.contact);
  const elapsed = formatDuration((now - (run.startedAt ?? run.createdAt)) / 1000);
  const cancelDisabled = cancelling || run.cancelling;

  return (
    <View
      style={{
        padding: 13,
        gap: 6,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: theme.colors.border,
      }}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", flex: 1 }}>
          <StatusLabel
            label={run.cancelling ? "Cancelling" : capitalize(run.phase)}
            tone={run.cancelling ? "warning" : toneForPhase(run.phase)}
            theme={theme}
          />
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
            {run.id}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {run.backendLabel} · {elapsed}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {canOpenWorkspace && run.workspaceId ? (
            <ActionButton
              compact
              label="Workspace"
              onPress={() => onOpenWorkspace(run.workspaceId as string)}
              theme={theme}
            />
          ) : null}
          {canOpenAgent && run.launchedByAgentId ? (
            <ActionButton
              compact
              label="Agent"
              onPress={() => onOpenAgent(run.launchedByAgentId as string)}
              theme={theme}
            />
          ) : null}
          <ActionButton
            compact
            label={cancelDisabled ? "Cancelling…" : "Cancel"}
            onPress={() => onCancel(run.id)}
            disabled={cancelDisabled}
            theme={theme}
            tone="danger"
          />
        </View>
      </View>
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {previewCommand(run.command)}
      </Text>
      {warning ? (
        <Text
          style={{
            color: toneColor(theme, warning.tone),
            fontSize: 11,
            fontWeight: "600",
          }}
        >
          {warning.text}
        </Text>
      ) : null}
    </View>
  );
}

export function ComputeScreen(props: PluginScreenProps) {
  const { theme, layout, navigation } = props;
  const compact = layout.compact;

  const statusRpc = useRpc(computeStatusRpc);
  const overviewRpc = useRpc(computeOverviewRpc);
  const setDefaultRpc = useRpc(setComputeDefaultRpc);
  const bootstrap = useRpc(bootstrapRpc);
  const retryHost = useRpc(retryHostRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const toast = useToast();

  const [now, setNow] = useState(() => Date.now());
  const [selectedTarget, setSelectedTarget] = useState<ComputeTargetId | null>(null);
  const [engineExpanded, setEngineExpanded] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [retryingAlias, setRetryingAlias] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const query = useQuery({
    queryKey: ["paseo-experiments", "computeStatus"],
    queryFn: () => statusRpc({}),
    refetchOnMount: "always",
  });

  const overviewQuery = useQuery({
    queryKey: ["paseo-experiments", "computeOverview"],
    queryFn: () => overviewRpc({}),
    refetchOnMount: "always",
    enabled: query.data?.orxAvailable !== false,
  });

  useSubscription(runsEventsSubscription, {}, () => {
    void query.refetch();
  });

  const status = query.data;
  const overview = overviewQuery.data;

  const refreshAll = async () => {
    await Promise.all([query.refetch(), overviewQuery.refetch()]);
  };

  const handleBootstrap = async () => {
    if (bootstrapping) return;
    setBootstrapping(true);
    try {
      const result = await bootstrap({});
      if (result.ok) {
        toast.show("Compute engine ready", { variant: "success" });
      } else {
        toast.error("orx is unavailable. Install orx or set its binary path in Settings.");
      }
      await refreshAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to check engine");
    } finally {
      setBootstrapping(false);
    }
  };

  const handleCopyInstall = async () => {
    try {
      await copyText(ORX_INSTALL_COMMAND);
      toast.show("Copied install command", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not copy command");
    }
  };

  const handleSetDefault = async (backend: ComputeTargetId) => {
    if (settingDefault) return;
    setSettingDefault(true);
    try {
      await setDefaultRpc({ backend, flavor: null });
      toast.show(`Default compute: ${TARGET_META[backend].label}`, { variant: "success" });
      await overviewQuery.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update default compute");
    } finally {
      setSettingDefault(false);
    }
  };

  const handleRetryHost = async (alias: string) => {
    setRetryingAlias(alias);
    try {
      const result = await retryHost({ alias });
      if (result.host.status === "needs_auth") {
        toast.error(`${alias} still needs authentication`);
      } else if (result.host.status === "backoff") {
        toast.show(`${alias} is backing off`, { variant: "warning" });
      } else {
        toast.show(`${alias}: ${labelForHostStatus(result.host.status)}`, { variant: "success" });
      }
      await query.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to retry ${alias}`);
    } finally {
      setRetryingAlias(null);
    }
  };

  const handleCancelRun = async (runId: string) => {
    setCancellingRunId(runId);
    try {
      await cancelRun({ runId });
      toast.show(`Cancelling ${runId}`, { variant: "info" });
      await query.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to cancel ${runId}`);
    } finally {
      setCancellingRunId(null);
    }
  };

  if (query.isLoading && !status) {
    return <Loading />;
  }

  if (query.isError && !status) {
    return (
      <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 15, fontWeight: "700" }}>
          Could not load compute status
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {query.error instanceof Error ? query.error.message : "Unknown error"}
        </Text>
        <View style={{ flexDirection: "row" }}>
          <ActionButton label="Retry" onPress={() => void refreshAll()} theme={theme} tone="primary" />
        </View>
      </View>
    );
  }

  const hosts = status?.hosts ?? [];
  const activeRuns = status?.activeRuns ?? [];
  const attentionHosts = hosts.filter(
    (host) => host.status === "backoff" || host.status === "needs_auth",
  );
  const needsAuthHosts = hosts.filter((host) => host.status === "needs_auth");
  const defaultBackend = overview?.defaultBackend ?? "local";
  const orderedTargets = [...(overview?.targets ?? [])].sort(
    (a, b) => Number(b.id === defaultBackend) - Number(a.id === defaultBackend),
  );
  const configuredTargets = orderedTargets.filter(
    (target) => target.configured || target.id === defaultBackend,
  );
  const availableTargets = orderedTargets.filter(
    (target) => !target.configured && target.id !== defaultBackend,
  );
  const localSummary = formatLocalHardwareSummary(overview?.localHardware);

  if (selectedTarget) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: compact ? 14 : 24, gap: 18 }}
      >
        <ComputeTargetDetail
          backend={selectedTarget}
          isDefault={defaultBackend === selectedTarget}
          theme={theme}
          compact={compact}
          settingDefault={settingDefault}
          onBack={() => setSelectedTarget(null)}
          onSetDefault={(backend) => void handleSetDefault(backend)}
          onSelectTarget={(backend) => setSelectedTarget(backend)}
          onOverviewChanged={refreshAll}
        />
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: compact ? 14 : 24 }}
    >
      <View style={{ width: "100%", maxWidth: 960, alignSelf: "center", gap: 22 }}>
        {/* Header */}
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "flex-start" : "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <Icon name="Cpu" size={18} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>
                Compute
              </Text>
              <StatusLabel
                label={
                  status?.orxAvailable && status?.serverRunning
                    ? `orx ${status.orxVersion ?? ""}`.trim()
                    : status?.orxAvailable
                      ? "Engine stopped"
                      : "orx missing"
                }
                tone={
                  status?.orxAvailable && status?.serverRunning
                    ? "success"
                    : status?.orxAvailable
                      ? "warning"
                      : "danger"
                }
                theme={theme}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Refresh compute"
                disabled={bootstrapping || query.isFetching}
                onPress={() => void handleBootstrap()}
                style={({ pressed }) => [
                  {
                    padding: 7,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: bootstrapping || query.isFetching ? 0.5 : pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              {status?.orxAvailable ? (
                <ActionButton
                  label="Add host"
                  icon="Plus"
                  onPress={() => setSelectedTarget("ssh")}
                  theme={theme}
                  tone="primary"
                />
              ) : null}
            </View>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Manage SSH servers, Slurm clusters, and cloud backends shared across your workspaces.
          </Text>
        </View>

        {/* Engine Missing / Setup Banner */}
        {!status?.orxAvailable ? (
          <View
            style={{
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusDanger,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 12,
              padding: 16,
              gap: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
              Install OpenResearch (orx) to run experiments
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              Run this installer in your terminal or set a custom binary path in Experiments settings.
            </Text>
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "stretch" : "center",
                justifyContent: "space-between",
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>
                {ORX_INSTALL_COMMAND}
              </Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <ActionButton compact label="Copy" onPress={() => void handleCopyInstall()} theme={theme} />
                <ActionButton
                  compact
                  label={bootstrapping ? "Checking…" : "Check again"}
                  onPress={() => void handleBootstrap()}
                  disabled={bootstrapping}
                  theme={theme}
                  tone="primary"
                />
              </View>
            </View>
          </View>
        ) : null}

        {/* Auth Breaker / Host Alerts (only when attention is needed) */}
        {attentionHosts.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
              Needs attention
            </Text>
            {attentionHosts.map((host) => (
              <HostAlertRow
                key={host.alias}
                host={host}
                theme={theme}
                compact={compact}
                now={now}
                pending={retryingAlias === host.alias}
                onRetry={(alias) => void handleRetryHost(alias)}
                onOpenSsh={() => setSelectedTarget("ssh")}
              />
            ))}
          </View>
        ) : null}

        {/* Active Runs (surfaced first whenever jobs are in flight) */}
        {activeRuns.length > 0 ? (
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                Active runs
              </Text>
              <StatusLabel label={`${activeRuns.length} running`} tone="accent" theme={theme} />
            </View>
            <View
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                overflow: "hidden",
              }}
            >
              {activeRuns.map((run, index) => (
                <ActiveRunRow
                  key={run.id}
                  run={run}
                  first={index === 0}
                  theme={theme}
                  compact={compact}
                  now={now}
                  cancelling={cancellingRunId === run.id}
                  canOpenWorkspace={Boolean(navigation?.openWorkspace)}
                  canOpenAgent={Boolean(navigation?.openAgent)}
                  onOpenWorkspace={(id) => navigation?.openWorkspace({ workspaceId: id })}
                  onOpenAgent={(id) => navigation?.openAgent({ agentId: id })}
                  onCancel={(runId) => void handleCancelRun(runId)}
                />
              ))}
            </View>
          </View>
        ) : null}

        {/* Ready Compute + Inline Default Target Switcher */}
        {status?.orxAvailable && overview ? (
          <>
            <View style={{ gap: 12 }}>
              <View
                style={{
                  flexDirection: compact ? "column" : "row",
                  alignItems: compact ? "flex-start" : "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <View style={{ gap: 2 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                    Ready compute
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    Choose the default target for new runs or open a backend to configure it.
                  </Text>
                </View>
                <DefaultTargetSegmented
                  targets={configuredTargets}
                  defaultBackend={defaultBackend}
                  disabled={settingDefault}
                  onSelect={(backend) => void handleSetDefault(backend)}
                  theme={theme}
                />
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
                {configuredTargets.map((target) => (
                  <ReadyTargetCard
                    key={target.id}
                    target={target}
                    isDefault={defaultBackend === target.id}
                    summaryOverride={target.id === "local" ? localSummary : undefined}
                    attention={
                      target.id === "ssh" && needsAuthHosts.length > 0
                        ? needsAuthHosts.length === 1
                          ? `${needsAuthHosts[0].alias} needs auth`
                          : `${needsAuthHosts.length} hosts need auth`
                        : null
                    }
                    theme={theme}
                    compact={compact}
                    onOpen={() => setSelectedTarget(target.id)}
                  />
                ))}
              </View>
            </View>

            {/* Compact Catalog for Additional Backends */}
            {availableTargets.length > 0 ? (
              <View style={{ gap: 10 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                  Add compute
                </Text>
                <View
                  style={{
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    overflow: "hidden",
                  }}
                >
                  {availableTargets.map((target, index) => (
                    <AvailableTargetRow
                      key={target.id}
                      target={target}
                      first={index === 0}
                      theme={theme}
                      onOpen={() => setSelectedTarget(target.id)}
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </>
        ) : status?.orxAvailable && overviewQuery.isLoading ? (
          <View style={{ paddingVertical: 16 }}>
            <Loading />
          </View>
        ) : status?.orxAvailable && overviewQuery.isError ? (
          <View
            style={{
              borderRadius: 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              padding: 14,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
              Could not load compute backends
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {overviewQuery.error instanceof Error ? overviewQuery.error.message : "Unknown error"}
            </Text>
          </View>
        ) : null}

        {/* Quiet Engine & Live Connections Footer Strip */}
        {status?.orxAvailable ? (
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              paddingHorizontal: 14,
              paddingVertical: 10,
              gap: 10,
            }}
          >
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "flex-start" : "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <StatusDot
                  tone={status.serverRunning ? "success" : "warning"}
                  theme={theme}
                  size={6}
                />
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {status.serverRunning
                    ? `orx up running${status.serverPort ? ` · :${status.serverPort}` : ""}`
                    : "orx up not running"}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  · {hosts.length} live host{hosts.length === 1 ? "" : "s"} · {activeRuns.length} active run
                  {activeRuns.length === 1 ? "" : "s"}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={engineExpanded ? "Hide engine details" : "Show engine details"}
                onPress={() => setEngineExpanded((prev) => !prev)}
                style={({ pressed }) => [{ opacity: pressed ? 0.7 : 1 }]}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                  {engineExpanded ? "Hide details" : "Diagnostics"}
                </Text>
              </Pressable>
            </View>

            {engineExpanded ? (
              <View
                style={{
                  borderTopWidth: 1,
                  borderTopColor: theme.colors.border,
                  paddingTop: 10,
                  gap: 6,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  Version: {status.orxVersion ?? "unknown"}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  Binary: {status.orxBinaryPath ?? "not reported"}
                </Text>
                {hosts.length > 0 ? (
                  <View style={{ gap: 4, marginTop: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                      Control connections
                    </Text>
                    {hosts.map((host) => (
                      <View
                        key={host.alias}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {host.alias} ({host.root})
                        </Text>
                        <StatusLabel
                          label={labelForHostStatus(host.status)}
                          tone={toneForHostStatus(host.status)}
                          theme={theme}
                        />
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

export default ComputeScreen;
