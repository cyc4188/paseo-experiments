import { useQuery } from "@tanstack/react-query";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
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
import type { PluginTheme } from "@getpaseo/plugin";
import {
  ComputeTargetDetail,
  TARGET_META,
  formatLocalHardwareSummary,
} from "./ComputeTargetDetail";

type Theme = PluginTheme;
type Tone = "muted" | "accent" | "success" | "warning" | "danger";

interface ActionButtonProps {
  label: string;
  onPress(): void;
  theme: Theme;
  tone?: "primary" | "default" | "danger";
  disabled?: boolean;
  compact?: boolean;
}

function ActionButton(props: ActionButtonProps) {
  const { label, onPress, theme, tone = "default", disabled = false, compact = false } = props;
  const isPrimary = tone === "primary";
  const isDanger = tone === "danger";
  const backgroundColor = isPrimary ? theme.colors.accent : theme.colors.surface2;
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
          paddingVertical: compact ? 5 : 7,
          paddingHorizontal: compact ? 9 : 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: isDanger ? theme.colors.statusDanger : theme.colors.border,
          backgroundColor,
          opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
        },
      ]}
    >
      <Text
        style={{
          color: textColor,
          fontSize: compact ? 12 : 13,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function badgeColors(theme: Theme, tone: Tone): { color: string; backgroundColor: string } {
  switch (tone) {
    case "success":
      return { color: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 };
    case "warning":
      return { color: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 };
    case "danger":
      return { color: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 };
    case "accent":
      return { color: theme.colors.accent, backgroundColor: theme.colors.surface2 };
    default:
      return { color: theme.colors.foregroundMuted, backgroundColor: theme.colors.surface2 };
  }
}

function Badge(props: { label: string; tone: Tone; theme: Theme }) {
  const palette = badgeColors(props.theme, props.tone);
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: palette.color,
        backgroundColor: palette.backgroundColor,
      }}
    >
      <Text style={{ color: palette.color, fontSize: 11, fontWeight: "700" }}>{props.label}</Text>
    </View>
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
  if (value.length === 0) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(rest).padStart(2, "0")}s`;
  }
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
  const firstLine = command.split("\n")[0] ?? "";
  const trimmed = firstLine.trim();
  if (trimmed.length <= 96) return trimmed;
  return `${trimmed.slice(0, 96)}...`;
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

function Card(props: { theme: Theme; children: ReactNode }) {
  return (
    <View
      style={{
        backgroundColor: props.theme.colors.surface1,
        borderColor: props.theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 12,
      }}
    >
      {props.children}
    </View>
  );
}

function KeyValue(props: { label: string; value: string; theme: Theme }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12, minWidth: 96 }}>
        {props.label}
      </Text>
      <Text
        style={{
          color: props.theme.colors.foreground,
          fontSize: 12,
          flexShrink: 1,
        }}
      >
        {props.value}
      </Text>
    </View>
  );
}

interface HostRowProps {
  host: ComputeHost;
  theme: Theme;
  compact: boolean;
  now: number;
  pending: boolean;
  onRetry(alias: string): void;
}

function HostRow(props: HostRowProps) {
  const { host, theme, compact, now, pending, onRetry } = props;
  const needsAttention = host.status === "backoff" || host.status === "needs_auth";
  const retry = formatRetry(host.nextRetryMs, now);
  return (
    <View
      style={{
        borderColor: needsAttention
          ? host.status === "needs_auth"
            ? theme.colors.statusDanger
            : theme.colors.statusWarning
          : theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: theme.colors.surface0,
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
        <View style={{ flexShrink: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {host.alias}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{host.root}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Badge label={labelForHostStatus(host.status)} tone={toneForHostStatus(host.status)} theme={theme} />
          {needsAttention ? (
            <ActionButton
              compact
              label={pending ? "Retrying..." : "Retry"}
              onPress={() => onRetry(host.alias)}
              disabled={pending}
              theme={theme}
              tone={host.status === "needs_auth" ? "danger" : "default"}
            />
          ) : null}
        </View>
      </View>
      {host.authClass ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Auth: {host.authClass === "key" ? "SSH key" : "Interactive"}
        </Text>
      ) : null}
      {host.cause ? (
        <Text style={{ color: needsAttention ? theme.colors.statusWarning : theme.colors.foregroundMuted, fontSize: 12 }}>
          {host.cause}
        </Text>
      ) : null}
      {retry ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{retry}</Text> : null}
    </View>
  );
}

interface RunRowProps {
  run: RunRecord;
  theme: Theme;
  compact: boolean;
  now: number;
  cancelling: boolean;
  canOpenWorkspace: boolean;
  canOpenAgent: boolean;
  onOpenWorkspace(workspaceId: string): void;
  onOpenAgent(agentId: string): void;
  onCancel(runId: string): void;
}

function RunRow(props: RunRowProps) {
  const {
    run,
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
  const start = run.startedAt ?? run.createdAt;
  const elapsed = formatDuration((now - start) / 1000);
  const showWorkspace = canOpenWorkspace && Boolean(run.workspaceId);
  const showAgent = canOpenAgent && Boolean(run.launchedByAgentId);
  const cancelDisabled = cancelling || run.cancelling;

  return (
    <View
      style={{
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
        gap: 6,
        backgroundColor: theme.colors.surface0,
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
        <View style={{ flexShrink: 1, gap: 2 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "700",
            }}
          >
            {run.id}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {run.backendLabel}
            {run.host ? ` · ${run.host}` : ""} · running {elapsed}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Badge label={capitalize(run.phase)} tone={toneForPhase(run.phase)} theme={theme} />
          {run.cancelling ? <Badge label="Cancelling" tone="warning" theme={theme} /> : null}
        </View>
      </View>
      {warning ? (
        <Text
          style={{
            color: warning.tone === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning,
            fontSize: 12,
          }}
        >
          {warning.text}
        </Text>
      ) : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
        {previewCommand(run.command)}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        experiment {run.experimentId}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 2 }}>
        {showWorkspace ? (
          <ActionButton
            compact
            label="Open workspace"
            onPress={() => onOpenWorkspace(run.workspaceId as string)}
            theme={theme}
          />
        ) : null}
        {showAgent ? (
          <ActionButton
            compact
            label="Open agent"
            onPress={() => onOpenAgent(run.launchedByAgentId as string)}
            theme={theme}
          />
        ) : null}
        <ActionButton
          compact
          label={cancelDisabled ? "Cancelling..." : "Cancel run"}
          onPress={() => onCancel(run.id)}
          disabled={cancelDisabled}
          theme={theme}
          tone="danger"
        />
      </View>
    </View>
  );
}

interface TargetCardProps {
  target: ComputeTargetSummary;
  isDefault: boolean;
  summaryOverride?: string | null;
  attention?: string | null;
  theme: Theme;
  compact: boolean;
  onOpen(): void;
}

function TargetCard(props: TargetCardProps) {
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
          flexBasis: compact ? "100%" : 240,
          borderColor: isDefault
            ? theme.colors.accent
            : attention
              ? theme.colors.statusWarning
              : theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          padding: 14,
          gap: 8,
          backgroundColor: theme.colors.surface1,
          opacity: !target.enabled ? 0.5 : pressed ? 0.8 : 1,
        },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", flexShrink: 1 }}>
          {meta.label}
        </Text>
        {isDefault ? (
          <Badge label="Default" tone="accent" theme={theme} />
        ) : target.configured ? (
          <Badge label="Ready" tone="success" theme={theme} />
        ) : (
          <Badge label="Set up" tone="muted" theme={theme} />
        )}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
        {meta.description}
      </Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={2}>
        {summary}
      </Text>
      {attention ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
          {attention}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 2 }}>
        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
          {target.configured ? "Configure →" : `${meta.setupLabel} →`}
        </Text>
      </View>
    </Pressable>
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
  const [bootstrapping, setBootstrapping] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [retryingAlias, setRetryingAlias] = useState(null as string | null);
  const [cancellingRunId, setCancellingRunId] = useState(null as string | null);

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
        toast.show("Engine check complete", { variant: "success" });
      } else {
        toast.error("Engine is not available. Install orx and check the binary path in Settings.");
      }
      await refreshAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to check the engine");
    } finally {
      setBootstrapping(false);
    }
  };

  const handleSetDefault = async (backend: ComputeTargetId) => {
    if (settingDefault) return;
    setSettingDefault(true);
    try {
      await setDefaultRpc({ backend, flavor: null });
      toast.show(`Default compute target set to ${TARGET_META[backend].label}`, {
        variant: "success",
      });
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
        toast.error(`Host ${alias} still needs authentication`);
      } else if (result.host.status === "backoff") {
        toast.show(`Host ${alias} is backing off`, { variant: "warning" });
      } else {
        toast.show(`Host ${alias}: ${labelForHostStatus(result.host.status)}`, { variant: "success" });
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
      toast.show(`Cancelling run ${runId}`, { variant: "info" });
      await query.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to cancel ${runId}`);
    } finally {
      setCancellingRunId(null);
    }
  };

  const handleOpenWorkspace = (workspaceId: string) => {
    navigation?.openWorkspace({ workspaceId });
  };

  const handleOpenAgent = (agentId: string) => {
    navigation?.openAgent({ agentId });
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
        <ActionButton label="Retry" onPress={() => void refreshAll()} theme={theme} tone="primary" />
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
  const configuredTargets = orderedTargets.filter((target) => target.configured);
  const availableTargets = orderedTargets.filter((target) => !target.configured);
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

  const renderTarget = (target: ComputeTargetSummary) => (
    <TargetCard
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
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: compact ? 14 : 24, gap: 18 }}
    >
      <View style={{ gap: 4 }}>
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>
            Compute
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {status?.orxAvailable ? (
              <>
                <ActionButton
                  label="+ Add SSH host"
                  onPress={() => setSelectedTarget("ssh")}
                  theme={theme}
                />
                <ActionButton
                  label="Configure Slurm"
                  onPress={() => setSelectedTarget("slurm")}
                  theme={theme}
                />
              </>
            ) : null}
            <ActionButton
              label={bootstrapping ? "Checking..." : "Refresh"}
              onPress={() => void handleBootstrap()}
              disabled={bootstrapping || query.isFetching}
              theme={theme}
              tone="primary"
            />
          </View>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Connect compute backends, choose your default run target, and monitor active runs across projects.
        </Text>
      </View>

      {query.isError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          Refresh failed: {query.error instanceof Error ? query.error.message : "Unknown error"}
        </Text>
      ) : null}

      {status?.orxAvailable && overview ? (
        <>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
              Default Compute Target
            </Text>
            <Card theme={theme}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Choose where new experiment runs execute by default when no backend override is specified.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {orderedTargets.map((target) => {
                  const selected = defaultBackend === target.id;
                  return (
                    <Pressable
                      key={target.id}
                      accessibilityRole="button"
                      accessibilityLabel={`Default ${TARGET_META[target.id].label}`}
                      disabled={settingDefault}
                      onPress={() => void handleSetDefault(target.id)}
                      style={({ pressed }) => [
                        {
                          paddingVertical: 6,
                          paddingHorizontal: 11,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                          opacity: settingDefault ? 0.5 : pressed ? 0.72 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                          fontSize: 12,
                          fontWeight: selected ? "700" : "500",
                        }}
                      >
                        {TARGET_META[target.id].label}
                        {!target.configured && !selected ? " (unconfigured)" : ""}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </Card>
          </View>

          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
                Ready to Use
              </Text>
              <Badge label={`${configuredTargets.length}`} tone="success" theme={theme} />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              {configuredTargets.map(renderTarget)}
            </View>
          </View>

          {availableTargets.length > 0 ? (
            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
                  More Compute Options
                </Text>
                <Badge label={`${availableTargets.length}`} tone="muted" theme={theme} />
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
                {availableTargets.map(renderTarget)}
              </View>
            </View>
          ) : null}
        </>
      ) : status?.orxAvailable && overviewQuery.isLoading ? (
        <Card theme={theme}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Loading compute targets from OpenResearch...
          </Text>
        </Card>
      ) : status?.orxAvailable && overviewQuery.isError ? (
        <Card theme={theme}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
            Could not load compute targets:{" "}
            {overviewQuery.error instanceof Error ? overviewQuery.error.message : "Unknown error"}
          </Text>
        </Card>
      ) : null}

      <View style={{ gap: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>Engine</Text>
        <Card theme={theme}>
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              justifyContent: "space-between",
              alignItems: compact ? "flex-start" : "center",
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              orx CLI
            </Text>
            <Badge
              label={status?.orxAvailable ? "Available" : "Not installed"}
              tone={status?.orxAvailable ? "success" : "danger"}
              theme={theme}
            />
          </View>

          {status?.orxAvailable ? (
            <View style={{ gap: 6 }}>
              <KeyValue label="Version" value={status.orxVersion ?? "unknown"} theme={theme} />
              <KeyValue
                label="Binary path"
                value={status.orxBinaryPath ?? "not reported"}
                theme={theme}
              />
              <KeyValue
                label="Headless service"
                value={
                  status.serverRunning
                    ? `orx up running${status.serverPort ? ` on port ${status.serverPort}` : ""}`
                    : "orx up is not running"
                }
                theme={theme}
              />
            </View>
          ) : (
            <View
              style={{
                borderColor: theme.colors.statusDanger,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                gap: 4,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
                orx is not installed or cannot be found
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Install the orx CLI, or set the binary path in Experiments settings, then check again.
              </Text>
            </View>
          )}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label={bootstrapping ? "Checking..." : status?.orxAvailable ? "Refresh engine" : "Check again"}
              onPress={() => void handleBootstrap()}
              disabled={bootstrapping}
              theme={theme}
            />
          </View>
        </Card>
      </View>

      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
            Live Hosts and Auth Breaker
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {attentionHosts.length > 0 ? (
              <Badge label={`${attentionHosts.length} need attention`} tone="warning" theme={theme} />
            ) : null}
            {status?.orxAvailable ? (
              <ActionButton
                compact
                label="Manage SSH"
                onPress={() => setSelectedTarget("ssh")}
                theme={theme}
              />
            ) : null}
          </View>
        </View>
        <Card theme={theme}>
          {hosts.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              No active SSH/Slurm control connections right now. Open SSH or Slurm above to add hosts or configure cluster defaults.
            </Text>
          ) : (
            <View style={{ gap: 10 }}>
              {hosts.map((host) => (
                <HostRow
                  key={host.alias}
                  host={host}
                  theme={theme}
                  compact={compact}
                  now={now}
                  pending={retryingAlias === host.alias}
                  onRetry={(alias) => void handleRetryHost(alias)}
                />
              ))}
            </View>
          )}
        </Card>
      </View>

      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
            Active runs
          </Text>
          <Badge label={`${activeRuns.length}`} tone={activeRuns.length > 0 ? "accent" : "muted"} theme={theme} />
        </View>
        <Card theme={theme}>
          {activeRuns.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              No active runs on this host.
            </Text>
          ) : (
            <View style={{ gap: 10 }}>
              {activeRuns.map((run) => (
                <RunRow
                  key={run.id}
                  run={run}
                  theme={theme}
                  compact={compact}
                  now={now}
                  cancelling={cancellingRunId === run.id}
                  canOpenWorkspace={Boolean(navigation?.openWorkspace)}
                  canOpenAgent={Boolean(navigation?.openAgent)}
                  onOpenWorkspace={handleOpenWorkspace}
                  onOpenAgent={handleOpenAgent}
                  onCancel={(runId) => void handleCancelRun(runId)}
                />
              ))}
            </View>
          )}
        </Card>
      </View>
    </ScrollView>
  );
}

export default ComputeScreen;
