import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  configureComputeBackendRpc,
  getComputeBackendRpc,
  manageSshHostRpc,
  testComputeBackendRpc,
} from "../shared/contracts";
import type {
  ComputeTargetId,
  ComputeTestResult,
  LocalHardwareInfo,
  SshHostEntry,
} from "../shared/types";

type Theme = PluginTheme;
type Tone = "muted" | "accent" | "success" | "warning" | "danger";

export interface TargetMeta {
  label: string;
  shortLabel: string;
  icon: string;
  description: string;
  setupLabel: string;
}

export const TARGET_META: Record<ComputeTargetId, TargetMeta> = {
  local: {
    label: "This machine",
    shortLabel: "Local",
    icon: "Cpu",
    description: "Run detached processes directly on this host.",
    setupLabel: "Hardware",
  },
  ssh: {
    label: "SSH",
    shortLabel: "SSH",
    icon: "Terminal",
    description: "Remote GPU servers via saved hosts or ~/.ssh/config.",
    setupLabel: "Add hosts",
  },
  slurm: {
    label: "Slurm",
    shortLabel: "Slurm",
    icon: "Server",
    description: "Submit GPU and CPU cluster jobs through sbatch.",
    setupLabel: "Configure",
  },
  ray: {
    label: "Ray",
    shortLabel: "Ray",
    icon: "Layers",
    description: "Submit jobs to a Ray Jobs / Dashboard endpoint.",
    setupLabel: "Connect",
  },
  k8s: {
    label: "Kubernetes",
    shortLabel: "K8s",
    icon: "Layers",
    description: "Launch Kubernetes Jobs from a local kubeconfig context.",
    setupLabel: "Configure",
  },
  hf: {
    label: "Hugging Face",
    shortLabel: "HF",
    icon: "Cloud",
    description: "Managed cloud GPUs via Hugging Face Jobs.",
    setupLabel: "Add token",
  },
  modal: {
    label: "Modal",
    shortLabel: "Modal",
    icon: "Cloud",
    description: "Serverless GPU containers on Modal.",
    setupLabel: "Add token",
  },
  tinker: {
    label: "Tinker",
    shortLabel: "Tinker",
    icon: "Cloud",
    description: "Managed training runs with a Tinker API key.",
    setupLabel: "Add key",
  },
  vercel: {
    label: "Vercel",
    shortLabel: "Vercel",
    icon: "Cloud",
    description: "Sandboxed execution with a Vercel access token.",
    setupLabel: "Configure",
  },
  openresearch: {
    label: "OpenResearch Cloud",
    shortLabel: "Cloud",
    icon: "Cloud",
    description: "Ephemeral cloud GPU instances billed to your org.",
    setupLabel: "Check setup",
  },
};

export function formatLocalHardwareSummary(hw: LocalHardwareInfo | null | undefined): string | null {
  if (!hw) return null;
  const parts: string[] = [];
  if (hw.chip) parts.push(hw.chip);
  else if (hw.os && hw.arch) parts.push(`${hw.os}/${hw.arch}`);
  if (typeof hw.cpuCount === "number" && hw.cpuCount > 0) parts.push(`${hw.cpuCount} CPUs`);
  if (typeof hw.memBytes === "number" && hw.memBytes > 0) {
    parts.push(`${Math.round(hw.memBytes / (1024 ** 3))} GB`);
  }
  if (Array.isArray(hw.gpus) && hw.gpus.length > 0) {
    parts.push(`${hw.gpus.length} GPU${hw.gpus.length > 1 ? "s" : ""}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

function StatusLabel(props: { label: string; tone: Tone; theme: Theme }) {
  const color = toneColor(props.theme, props.tone);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{props.label}</Text>
    </View>
  );
}

function SubtleTag(props: { label: string; theme: Theme }) {
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: props.theme.colors.surface2,
      }}
    >
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
        {props.label}
      </Text>
    </View>
  );
}

function Btn(props: {
  label: string;
  onPress(): void;
  theme: Theme;
  tone?: "primary" | "default" | "danger";
  disabled?: boolean;
  compact?: boolean;
}) {
  const { label, onPress, theme, tone = "default", disabled = false, compact = false } = props;
  const isPrimary = tone === "primary";
  const isDanger = tone === "danger";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          paddingVertical: compact ? 5 : 7,
          paddingHorizontal: compact ? 10 : 13,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: isPrimary
            ? theme.colors.accent
            : isDanger
              ? theme.colors.statusDanger
              : theme.colors.border,
          backgroundColor: isPrimary ? theme.colors.accent : theme.colors.surface0,
          opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
        },
      ]}
    >
      <Text
        style={{
          color: isPrimary
            ? theme.colors.accentForeground
            : isDanger
              ? theme.colors.statusDanger
              : theme.colors.foreground,
          fontSize: compact ? 12 : 13,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function SelectPill(props: {
  label: string;
  selected: boolean;
  onPress(): void;
  theme: Theme;
  disabled?: boolean;
}) {
  const { label, selected, onPress, theme, disabled = false } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          paddingVertical: 5,
          paddingHorizontal: 10,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
    >
      <Text
        style={{
          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: selected ? "600" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function SectionCard(props: {
  theme: Theme;
  title?: string;
  subtitle?: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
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
      {props.title ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: props.theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
              {props.title}
            </Text>
            {props.subtitle ? (
              <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                {props.subtitle}
              </Text>
            ) : null}
          </View>
          {props.trailing ?? null}
        </View>
      ) : null}
      {props.children}
    </View>
  );
}

function Field(props: {
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  onChangeText(value: string): void;
  theme: Theme;
  multiline?: boolean;
  secureTextEntry?: boolean;
  disabled?: boolean;
}) {
  const {
    label,
    hint,
    value,
    placeholder,
    onChangeText,
    theme,
    multiline = false,
    secureTextEntry = false,
    disabled = false,
  } = props;
  return (
    <View style={{ flex: 1, gap: 5, minWidth: 0 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
        {label}
      </Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        editable={!disabled}
        multiline={multiline}
        secureTextEntry={secureTextEntry}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: multiline ? 8 : 7,
          minHeight: multiline ? 68 : 36,
          color: theme.colors.foreground,
          fontSize: 13,
          textAlignVertical: multiline ? "top" : "center",
          opacity: disabled ? 0.55 : 1,
        }}
      />
      {hint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

function FieldPair(props: { compact: boolean; children: ReactNode }) {
  return (
    <View style={{ flexDirection: props.compact ? "column" : "row", gap: 12 }}>
      {props.children}
    </View>
  );
}

function ToggleRow(props: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange(value: boolean): void;
  theme: Theme;
  disabled?: boolean;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: props.theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {props.label}
        </Text>
        {props.hint ? (
          <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 11 }}>
            {props.hint}
          </Text>
        ) : null}
      </View>
      <Switch
        value={props.value}
        onValueChange={props.onValueChange}
        disabled={props.disabled}
      />
    </View>
  );
}

function KeyVal(props: { label: string; value: string; theme: Theme }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        paddingVertical: 6,
      }}
    >
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12 }}>{props.label}</Text>
      <Text
        style={{ color: props.theme.colors.foreground, fontSize: 12, fontWeight: "500", flexShrink: 1 }}
      >
        {props.value}
      </Text>
    </View>
  );
}

function TestBanner(props: { result: ComputeTestResult | null; theme: Theme }) {
  const { result, theme } = props;
  if (!result) return null;
  const color = result.ready ? theme.colors.statusSuccess : theme.colors.statusDanger;
  return (
    <View
      style={{
        borderLeftWidth: 3,
        borderLeftColor: color,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        backgroundColor: theme.colors.surface0,
        gap: 3,
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: "700" }}>
        {result.ready ? "Connection verified" : "Preflight check failed"}
      </Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{result.summary}</Text>
      {result.error && result.error !== result.summary ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{result.error}</Text>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// SSH detail
// ---------------------------------------------------------------------------

function SshDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  compact: boolean;
  onSaved(): Promise<void>;
  onJumpToSlurm(): void;
}) {
  const { detail, theme, compact, onSaved, onJumpToSlurm } = props;
  const manageHost = useRpc(manageSshHostRpc);
  const configure = useRpc(configureComputeBackendRpc);
  const testBackend = useRpc(testComputeBackendRpc);
  const toast = useToast();

  const hosts = Array.isArray(detail.hosts) ? (detail.hosts as SshHostEntry[]) : [];
  const defaultHost = asNullableString(detail.defaultHost);

  const [newCommand, setNewCommand] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [editingHost, setEditingHost] = useState<string | null>(null);
  const [editContainer, setEditContainer] = useState("");
  const [editRemoteRoot, setEditRemoteRoot] = useState("");
  const [editKeepRuns, setEditKeepRuns] = useState(false);
  const [tests, setTests] = useState<Record<string, ComputeTestResult>>({});

  const openEdit = (entry: SshHostEntry) => {
    if (editingHost === entry.host) {
      setEditingHost(null);
      return;
    }
    setEditingHost(entry.host);
    setEditContainer(entry.container ?? "");
    setEditRemoteRoot(entry.remoteRoot ?? "");
    setEditKeepRuns(Boolean(entry.keepRemoteRuns));
  };

  const handleAddHost = async () => {
    const command = newCommand.trim();
    if (!command || adding) return;
    setAdding(true);
    try {
      const result = await manageHost({ action: "add", command });
      setNewCommand("");
      toast.show(`Added ${result.host}`, { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setAdding(false);
    }
  };

  const handleRemoveHost = async (host: string) => {
    setBusyHost(host);
    try {
      await manageHost({ action: "remove", host });
      if (editingHost === host) setEditingHost(null);
      toast.show(`Removed ${host}`, { variant: "info" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyHost(null);
    }
  };

  const handleSetDefaultHost = async (host: string | null) => {
    setBusyHost(host ?? "__none__");
    try {
      await configure({ backend: "ssh", config: { defaultHost: host } });
      toast.show(host ? `Default SSH host: ${host}` : "Cleared default SSH host", {
        variant: "success",
      });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyHost(null);
    }
  };

  const handleSaveHostOptions = async (host: string) => {
    setBusyHost(host);
    try {
      await configure({
        backend: "ssh",
        config: {
          host,
          container: editContainer.trim() || null,
          remoteRoot: editRemoteRoot.trim(),
          keepRemoteRuns: editKeepRuns,
        },
      });
      toast.show(`Saved options for ${host}`, { variant: "success" });
      setEditingHost(null);
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyHost(null);
    }
  };

  const handleTestHost = async (entry: SshHostEntry) => {
    setBusyHost(entry.host);
    try {
      const result = await testBackend({
        backend: "ssh",
        host: entry.host,
        container: entry.container ?? null,
      });
      setTests((prev) => ({ ...prev, [entry.host]: result }));
      if (result.ready) toast.show(result.summary, { variant: "success" });
      else toast.error(result.summary);
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyHost(null);
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <SectionCard
        theme={theme}
        title="Add compute host"
        subtitle="Paste an ssh command or user@hostname. Hosts added here are available to both SSH and Slurm runs."
      >
        <View style={{ flexDirection: compact ? "column" : "row", gap: 8, alignItems: compact ? "stretch" : "center" }}>
          <TextInput
            value={newCommand}
            onChangeText={setNewCommand}
            placeholder="ssh user@gpu-server.example.com -p 2222 -i ~/.ssh/id_ed25519"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!adding}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              minHeight: 36,
              color: theme.colors.foreground,
              fontSize: 13,
            }}
          />
          <Btn
            label={adding ? "Adding…" : "Add host"}
            onPress={() => void handleAddHost()}
            disabled={adding || !newCommand.trim()}
            theme={theme}
            tone="primary"
          />
        </View>
      </SectionCard>

      {hosts.length > 0 ? (
        <SectionCard
          theme={theme}
          title="Default SSH host"
          subtitle="Fallback host when an SSH run omits --host."
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <SelectPill
              label="None"
              selected={!defaultHost}
              onPress={() => void handleSetDefaultHost(null)}
              disabled={busyHost !== null}
              theme={theme}
            />
            {hosts.map((entry) => (
              <SelectPill
                key={entry.host}
                label={entry.host}
                selected={defaultHost === entry.host}
                onPress={() => void handleSetDefaultHost(entry.host)}
                disabled={busyHost !== null}
                theme={theme}
              />
            ))}
          </View>
        </SectionCard>
      ) : null}

      <SectionCard
        theme={theme}
        title={`Hosts (${hosts.length})`}
        subtitle="Saved compute hosts plus concrete entries discovered from ~/.ssh/config."
      >
        {hosts.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            No SSH hosts configured yet. Paste a connection command above to get started.
          </Text>
        ) : (
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              overflow: "hidden",
            }}
          >
            {hosts.map((entry, index) => {
              const address = `${entry.user ? `${entry.user}@` : ""}${entry.hostname ?? entry.host}${entry.port ? `:${entry.port}` : ""}`;
              const liveTest = tests[entry.host];
              const lastReady = liveTest
                ? liveTest.ready
                : entry.lastTest
                  ? Boolean(entry.lastTest.reachable && entry.lastTest.toolsFound)
                  : null;
              const isBusy = busyHost === entry.host;
              const isEditing = editingHost === entry.host;

              return (
                <View
                  key={entry.host}
                  style={{
                    padding: 12,
                    gap: 8,
                    borderTopWidth: index === 0 ? 0 : 1,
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
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                          {entry.host}
                        </Text>
                        <SubtleTag label={entry.saved ? "Saved" : "~/.ssh/config"} theme={theme} />
                        {defaultHost === entry.host ? (
                          <StatusLabel label="Default" tone="accent" theme={theme} />
                        ) : null}
                      </View>
                      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {address}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {lastReady === true ? (
                        <StatusLabel label="Ready" tone="success" theme={theme} />
                      ) : lastReady === false ? (
                        <StatusLabel label="Failed" tone="danger" theme={theme} />
                      ) : (
                        <StatusLabel label="Untested" tone="muted" theme={theme} />
                      )}
                      <Btn
                        compact
                        label={isBusy ? "Testing…" : "Test"}
                        onPress={() => void handleTestHost(entry)}
                        disabled={isBusy}
                        theme={theme}
                      />
                      <Btn
                        compact
                        label={isEditing ? "Close" : "Options"}
                        onPress={() => openEdit(entry)}
                        disabled={isBusy}
                        theme={theme}
                      />
                      {entry.saved ? (
                        <Btn
                          compact
                          label="Remove"
                          onPress={() => void handleRemoveHost(entry.host)}
                          disabled={isBusy}
                          theme={theme}
                          tone="danger"
                        />
                      ) : null}
                    </View>
                  </View>

                  {liveTest && !liveTest.ready ? (
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                      {liveTest.summary}
                    </Text>
                  ) : !liveTest && entry.lastTest?.error ? (
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                      {entry.lastTest.error}
                    </Text>
                  ) : null}

                  {entry.container || entry.remoteRoot ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {[
                        entry.container ? `Container: ${entry.container}` : null,
                        entry.remoteRoot ? `Remote root: ${entry.remoteRoot}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  ) : null}

                  {isEditing ? (
                    <View
                      style={{
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.border,
                        paddingTop: 10,
                        gap: 10,
                      }}
                    >
                      <FieldPair compact={compact}>
                        <Field
                          label="Container image (optional)"
                          placeholder="docker://pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime"
                          value={editContainer}
                          onChangeText={setEditContainer}
                          theme={theme}
                          disabled={isBusy}
                        />
                        <Field
                          label="Remote root (optional)"
                          placeholder="~/.orx"
                          value={editRemoteRoot}
                          onChangeText={setEditRemoteRoot}
                          theme={theme}
                          disabled={isBusy}
                        />
                      </FieldPair>
                      <ToggleRow
                        label="Keep every finished run directory"
                        hint="When off, keeps the 3 newest runs per project."
                        value={editKeepRuns}
                        onValueChange={setEditKeepRuns}
                        theme={theme}
                        disabled={isBusy}
                      />
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Btn
                          compact
                          label={isBusy ? "Saving…" : "Save options"}
                          onPress={() => void handleSaveHostOptions(entry.host)}
                          disabled={isBusy}
                          theme={theme}
                          tone="primary"
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </SectionCard>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Configure Slurm cluster"
        onPress={onJumpToSlurm}
        style={({ pressed }) => [
          {
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            paddingVertical: 11,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            opacity: pressed ? 0.8 : 1,
          },
        ]}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          <Icon name="Server" size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
            Running jobs on an HPC cluster? Bind one of these hosts in Slurm settings.
          </Text>
        </View>
        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
          Slurm →
        </Text>
      </Pressable>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Slurm detail
// ---------------------------------------------------------------------------

function SlurmDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  compact: boolean;
  onSaved(): Promise<void>;
  onJumpToSsh(): void;
}) {
  const { detail, theme, compact, onSaved, onJumpToSsh } = props;
  const configure = useRpc(configureComputeBackendRpc);
  const testBackend = useRpc(testComputeBackendRpc);
  const toast = useToast();

  const hosts = Array.isArray(detail.hosts) ? (detail.hosts as SshHostEntry[]) : [];
  const [host, setHost] = useState(asString(detail.host));
  const [partition, setPartition] = useState(asString(detail.partition));
  const [account, setAccount] = useState(asString(detail.account));
  const [qos, setQos] = useState(asString(detail.qos));
  const [timeLimit, setTimeLimit] = useState(asString(detail.timeLimit));
  const [cpusPerTask, setCpusPerTask] = useState(
    typeof detail.cpusPerTask === "number" ? String(detail.cpusPerTask) : "",
  );
  const [mem, setMem] = useState(asString(detail.mem));
  const [remoteRoot, setRemoteRoot] = useState(asString(detail.remoteRoot));
  const [sbatchArgs, setSbatchArgs] = useState(
    Array.isArray(detail.sbatchArgs)
      ? detail.sbatchArgs.filter((v): v is string => typeof v === "string").join("\n")
      : "",
  );
  const [requestOneTask, setRequestOneTask] = useState(asBoolean(detail.requestOneTask, true));
  const [keepRemoteRuns, setKeepRemoteRuns] = useState(asBoolean(detail.keepRemoteRuns, false));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ComputeTestResult | null>(null);

  useEffect(() => {
    setHost(asString(detail.host));
    setPartition(asString(detail.partition));
    setAccount(asString(detail.account));
    setQos(asString(detail.qos));
    setTimeLimit(asString(detail.timeLimit));
    setCpusPerTask(typeof detail.cpusPerTask === "number" ? String(detail.cpusPerTask) : "");
    setMem(asString(detail.mem));
    setRemoteRoot(asString(detail.remoteRoot));
    setSbatchArgs(
      Array.isArray(detail.sbatchArgs)
        ? detail.sbatchArgs.filter((v): v is string => typeof v === "string").join("\n")
        : "",
    );
    setRequestOneTask(asBoolean(detail.requestOneTask, true));
    setKeepRemoteRuns(asBoolean(detail.keepRemoteRuns, false));
  }, [detail]);

  const handleTest = async () => {
    if (!host.trim() || testing) return;
    setTesting(true);
    try {
      const result = await testBackend({ backend: "slurm", host: host.trim() });
      setTestResult(result);
      if (result.ready) toast.show(result.summary, { variant: "success" });
      else toast.error(result.summary);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const parsedCpus = cpusPerTask.trim() ? Number(cpusPerTask.trim()) : 0;
      if (cpusPerTask.trim() && (!Number.isInteger(parsedCpus) || parsedCpus < 0)) {
        toast.error("CPUs per job must be a positive integer.");
        return;
      }
      await configure({
        backend: "slurm",
        config: {
          host: host.trim(),
          partition: partition.trim(),
          account: account.trim(),
          qos: qos.trim(),
          timeLimit: timeLimit.trim(),
          cpusPerTask: parsedCpus || 0,
          mem: mem.trim(),
          remoteRoot: remoteRoot.trim(),
          keepRemoteRuns,
          requestOneTask,
          sbatchArgs: sbatchArgs
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        },
      });
      toast.show("Saved Slurm cluster defaults", { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <SectionCard
        theme={theme}
        title="1. Login node"
        subtitle="Pick a configured SSH login host, then test connectivity to discover partitions."
        trailing={
          <Btn compact label="+ Add SSH host" onPress={onJumpToSsh} theme={theme} />
        }
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <SelectPill
            label="Not set"
            selected={!host}
            onPress={() => {
              setHost("");
              setTestResult(null);
            }}
            theme={theme}
          />
          {hosts.map((entry) => (
            <SelectPill
              key={entry.host}
              label={entry.host}
              selected={host === entry.host}
              onPress={() => {
                setHost(entry.host);
                setTestResult(null);
              }}
              theme={theme}
            />
          ))}
        </View>
        <View style={{ flexDirection: compact ? "column" : "row", gap: 8, alignItems: compact ? "stretch" : "flex-end" }}>
          <Field
            label="Login host alias"
            placeholder="e.g. hpc3"
            value={host}
            onChangeText={(value) => {
              setHost(value);
              setTestResult(null);
            }}
            theme={theme}
          />
          <Btn
            label={testing ? "Testing…" : "Test & discover partitions"}
            onPress={() => void handleTest()}
            disabled={!host.trim() || testing}
            theme={theme}
          />
        </View>
        <TestBanner result={testResult} theme={theme} />
        {testResult?.partitions && testResult.partitions.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
              Discovered partitions (tap to select)
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {testResult.partitions.map((part) => (
                <SelectPill
                  key={part}
                  label={part}
                  selected={partition.trim() === part}
                  onPress={() => setPartition(part)}
                  theme={theme}
                />
              ))}
            </View>
          </View>
        ) : null}
      </SectionCard>

      <SectionCard
        theme={theme}
        title="2. Cluster defaults"
        subtitle="Applied to every Slurm submission unless overridden on a run."
      >
        <FieldPair compact={compact}>
          <Field
            label="Partition"
            placeholder="e.g. debug, gpu"
            value={partition}
            onChangeText={setPartition}
            theme={theme}
          />
          <Field
            label="Account"
            placeholder="Cluster default"
            value={account}
            onChangeText={setAccount}
            theme={theme}
          />
        </FieldPair>
        <FieldPair compact={compact}>
          <Field
            label="QoS"
            placeholder="Cluster default"
            value={qos}
            onChangeText={setQos}
            theme={theme}
          />
          <Field
            label="Time limit"
            placeholder="e.g. 20m, 4h, 1d"
            value={timeLimit}
            onChangeText={setTimeLimit}
            theme={theme}
          />
        </FieldPair>
        <FieldPair compact={compact}>
          <Field
            label="CPUs per job"
            placeholder="e.g. 4"
            value={cpusPerTask}
            onChangeText={setCpusPerTask}
            theme={theme}
          />
          <Field
            label="Memory"
            placeholder="e.g. 16G, 64G"
            value={mem}
            onChangeText={setMem}
            theme={theme}
          />
        </FieldPair>
        <Field
          label="Remote root directory (optional)"
          hint="Absolute remote dir for runs and source cache (default ~/.orx)."
          placeholder="~/.orx"
          value={remoteRoot}
          onChangeText={setRemoteRoot}
          theme={theme}
        />
        <Field
          label="Extra #SBATCH options (one per line)"
          hint="Directives managed above (--partition, --mem, --time, --output) cannot be duplicated here."
          placeholder="--constraint=h100"
          value={sbatchArgs}
          onChangeText={setSbatchArgs}
          theme={theme}
          multiline
        />
        <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10, gap: 10 }}>
          <ToggleRow
            label="Request one task (--ntasks=1)"
            hint="Disable only if your cluster rejects #SBATCH --ntasks=1."
            value={requestOneTask}
            onValueChange={setRequestOneTask}
            theme={theme}
          />
          <ToggleRow
            label="Keep every finished remote run directory"
            hint="When off, keeps the 3 newest runs per project."
            value={keepRemoteRuns}
            onValueChange={setKeepRemoteRuns}
            theme={theme}
          />
        </View>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 4 }}>
          <Btn
            label={saving ? "Saving…" : "Save Slurm settings"}
            onPress={() => void handleSave()}
            disabled={saving}
            theme={theme}
            tone="primary"
          />
        </View>
      </SectionCard>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Ray / K8s / Cloud Token / Local / OpenResearch details
// ---------------------------------------------------------------------------

function RayDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  onSaved(): Promise<void>;
}) {
  const { detail, theme, onSaved } = props;
  const configure = useRpc(configureComputeBackendRpc);
  const testBackend = useRpc(testComputeBackendRpc);
  const toast = useToast();

  const [address, setAddress] = useState(asString(detail.address));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ComputeTestResult | null>(null);

  useEffect(() => {
    setAddress(asString(detail.address));
  }, [detail]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await configure({ backend: "ray", config: { address: address.trim() } });
      toast.show("Saved Ray endpoint", { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const result = await testBackend({ backend: "ray", address: address.trim() || null });
      setTestResult(result);
      if (result.ready) toast.show(result.summary, { variant: "success" });
      else toast.error(result.summary);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTesting(false);
    }
  };

  return (
    <SectionCard
      theme={theme}
      title="Ray Jobs endpoint"
      subtitle="Leave empty to fall back to environment variables or http://127.0.0.1:8265."
    >
      <View
        style={{
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          paddingHorizontal: 12,
          paddingVertical: 4,
        }}
      >
        <KeyVal
          label="Resolved URL"
          value={asString(detail.resolvedAddress) || "http://127.0.0.1:8265"}
          theme={theme}
        />
        <KeyVal label="Source" value={asString(detail.source) || "default"} theme={theme} />
      </View>
      <Field
        label="Jobs / Dashboard URL"
        placeholder="http://127.0.0.1:8265"
        value={address}
        onChangeText={setAddress}
        theme={theme}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Btn
          label={saving ? "Saving…" : "Save"}
          onPress={() => void handleSave()}
          disabled={saving}
          theme={theme}
          tone="primary"
        />
        <Btn
          label={testing ? "Testing…" : "Test connection"}
          onPress={() => void handleTest()}
          disabled={testing}
          theme={theme}
        />
      </View>
      <TestBanner result={testResult} theme={theme} />
    </SectionCard>
  );
}

function K8sDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  compact: boolean;
  onSaved(): Promise<void>;
}) {
  const { detail, theme, compact, onSaved } = props;
  const configure = useRpc(configureComputeBackendRpc);
  const toast = useToast();

  const contexts = Array.isArray(detail.contexts)
    ? detail.contexts.filter((v): v is string => typeof v === "string")
    : [];
  const preflight = asRecord(detail.preflight);
  const [context, setContext] = useState(asString(detail.context));
  const [namespace, setNamespace] = useState(asString(detail.namespace) || "default");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setContext(asString(detail.context));
    setNamespace(asString(detail.namespace) || "default");
  }, [detail]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await configure({
        backend: "k8s",
        config: { context: context.trim(), namespace: namespace.trim() || "default" },
      });
      toast.show("Saved Kubernetes settings", { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SectionCard
      theme={theme}
      title="Cluster & namespace"
      subtitle="Select a kubectl context and namespace for Job submission."
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
        <StatusLabel
          label={preflight.reachable === true ? "Reachable" : "Unreachable"}
          tone={preflight.reachable === true ? "success" : "danger"}
          theme={theme}
        />
        <StatusLabel
          label={preflight.canCreateJobs === true ? "Can create Jobs" : "No Job create"}
          tone={preflight.canCreateJobs === true ? "success" : "warning"}
          theme={theme}
        />
        <StatusLabel
          label={preflight.canPatchJobs === true ? "Can patch Jobs" : "No Job patch"}
          tone={preflight.canPatchJobs === true ? "success" : "warning"}
          theme={theme}
        />
      </View>
      {asNullableString(preflight.error) ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {asString(preflight.error)}
        </Text>
      ) : null}
      {contexts.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            Detected kubeconfig contexts
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <SelectPill
              label="(kubectl default)"
              selected={!context}
              onPress={() => setContext("")}
              theme={theme}
            />
            {contexts.map((ctx) => (
              <SelectPill
                key={ctx}
                label={ctx}
                selected={context === ctx}
                onPress={() => setContext(ctx)}
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}
      <FieldPair compact={compact}>
        <Field
          label="Context"
          placeholder="(kubectl default)"
          value={context}
          onChangeText={setContext}
          theme={theme}
        />
        <Field
          label="Namespace"
          placeholder="default"
          value={namespace}
          onChangeText={setNamespace}
          theme={theme}
        />
      </FieldPair>
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Btn
          label={saving ? "Saving…" : "Save Kubernetes settings"}
          onPress={() => void handleSave()}
          disabled={saving}
          theme={theme}
          tone="primary"
        />
      </View>
    </SectionCard>
  );
}

function TokenBackendDetail(props: {
  backend: "hf" | "modal" | "tinker" | "vercel";
  detail: Record<string, unknown>;
  theme: Theme;
  compact: boolean;
  onSaved(): Promise<void>;
}) {
  const { backend, detail, theme, compact, onSaved } = props;
  const configure = useRpc(configureComputeBackendRpc);
  const toast = useToast();

  const [token, setToken] = useState("");
  const [tokenId, setTokenId] = useState("");
  const [tokenSecret, setTokenSecret] = useState("");
  const [teamId, setTeamId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    try {
      if (backend === "hf") {
        await configure({ backend: "hf", config: { token: token.trim() } });
        setToken("");
      } else if (backend === "tinker") {
        await configure({ backend: "tinker", config: { key: token.trim() } });
        setToken("");
      } else if (backend === "modal") {
        await configure({
          backend: "modal",
          config: { tokenId: tokenId.trim(), tokenSecret: tokenSecret.trim() },
        });
        setTokenId("");
        setTokenSecret("");
      } else {
        await configure({
          backend: "vercel",
          config: {
            token: token.trim() || undefined,
            teamId: teamId.trim(),
            projectId: projectId.trim() || undefined,
          },
        });
        setToken("");
      }
      toast.show(`Saved ${TARGET_META[backend].label} credentials`, { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  if (backend === "modal") {
    return (
      <SectionCard
        theme={theme}
        title="Modal credentials"
        subtitle="Provide your Modal Token ID and Token Secret."
        trailing={
          <StatusLabel
            label={detail.tokenConfigured === true ? "Configured" : "Not set"}
            tone={detail.tokenConfigured === true ? "success" : "muted"}
            theme={theme}
          />
        }
      >
        {asNullableString(detail.maskedTokenId) ? (
          <View
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: 12,
              paddingVertical: 4,
            }}
          >
            <KeyVal label="Token ID" value={asString(detail.maskedTokenId)} theme={theme} />
            {asNullableString(detail.tokenSource) ? (
              <KeyVal label="Source" value={asString(detail.tokenSource)} theme={theme} />
            ) : null}
          </View>
        ) : null}
        <FieldPair compact={compact}>
          <Field
            label="Token ID"
            placeholder="ak-..."
            value={tokenId}
            onChangeText={setTokenId}
            theme={theme}
          />
          <Field
            label="Token Secret"
            placeholder="as-..."
            value={tokenSecret}
            onChangeText={setTokenSecret}
            theme={theme}
            secureTextEntry
          />
        </FieldPair>
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Btn
            label={saving ? "Saving…" : "Save Modal token"}
            onPress={() => void handleSave()}
            disabled={saving || !tokenId.trim() || !tokenSecret.trim()}
            theme={theme}
            tone="primary"
          />
        </View>
      </SectionCard>
    );
  }

  if (backend === "vercel") {
    return (
      <SectionCard
        theme={theme}
        title="Vercel credentials"
        subtitle="Provide an access token, team ID, and project ID."
        trailing={
          <StatusLabel
            label={detail.configured === true ? "Configured" : "Not set"}
            tone={detail.configured === true ? "success" : "muted"}
            theme={theme}
          />
        }
      >
        {asNullableString(detail.error) ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {asString(detail.error)}
          </Text>
        ) : null}
        <Field
          label="Access token"
          placeholder="Enter Vercel token"
          value={token}
          onChangeText={setToken}
          theme={theme}
          secureTextEntry
        />
        <FieldPair compact={compact}>
          <Field
            label="Team ID"
            placeholder="team_..."
            value={teamId}
            onChangeText={setTeamId}
            theme={theme}
          />
          <Field
            label="Project ID"
            placeholder="prj_..."
            value={projectId}
            onChangeText={setProjectId}
            theme={theme}
          />
        </FieldPair>
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Btn
            label={saving ? "Saving…" : "Save Vercel settings"}
            onPress={() => void handleSave()}
            disabled={saving || !teamId.trim() || !projectId.trim()}
            theme={theme}
            tone="primary"
          />
        </View>
      </SectionCard>
    );
  }

  const isHf = backend === "hf";
  const status = asString(detail.validationStatus) || "missing";
  const masked = asNullableString(isHf ? detail.maskedToken : detail.maskedKey);

  return (
    <SectionCard
      theme={theme}
      title={isHf ? "Hugging Face token" : "Tinker API key"}
      subtitle={
        isHf
          ? "Requires write access for Jobs and source bucket staging."
          : "Validated against Tinker before saving."
      }
      trailing={
        <StatusLabel
          label={status === "valid" ? "Valid" : status === "missing" ? "Not set" : status}
          tone={status === "valid" ? "success" : status === "missing" ? "muted" : "danger"}
          theme={theme}
        />
      }
    >
      {masked || (isHf && asNullableString(detail.username)) ? (
        <View
          style={{
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingHorizontal: 12,
            paddingVertical: 4,
          }}
        >
          {isHf && asNullableString(detail.username) ? (
            <KeyVal label="Account" value={`@${asString(detail.username)}`} theme={theme} />
          ) : null}
          {masked ? <KeyVal label="Credential" value={masked} theme={theme} /> : null}
          {isHf && asNullableString(detail.source) ? (
            <KeyVal label="Source" value={asString(detail.source)} theme={theme} />
          ) : null}
        </View>
      ) : null}
      {asNullableString(detail.validationError) ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {asString(detail.validationError)}
        </Text>
      ) : null}
      {isHf && asNullableString(detail.sourceStagingError) ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
          {asString(detail.sourceStagingError)}
        </Text>
      ) : null}
      <Field
        label={isHf ? "HF_TOKEN" : "TINKER_API_KEY"}
        placeholder={isHf ? "hf_..." : "Enter API key"}
        value={token}
        onChangeText={setToken}
        theme={theme}
        secureTextEntry
      />
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Btn
          label={saving ? "Verifying…" : "Save & verify"}
          onPress={() => void handleSave()}
          disabled={saving || !token.trim()}
          theme={theme}
          tone="primary"
        />
      </View>
    </SectionCard>
  );
}

function LocalDetail(props: { detail: Record<string, unknown>; theme: Theme }) {
  const { detail, theme } = props;
  const memGb =
    typeof detail.memBytes === "number" && detail.memBytes > 0
      ? `${Math.round(detail.memBytes / (1024 ** 3))} GB`
      : "unknown";
  const gpus = Array.isArray(detail.gpus) ? detail.gpus : [];
  return (
    <SectionCard
      theme={theme}
      title="Detected hardware"
      subtitle="Probed locally on this host."
    >
      <View
        style={{
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          paddingHorizontal: 12,
          paddingVertical: 4,
        }}
      >
        <KeyVal label="Hostname" value={asString(detail.hostname) || "unknown"} theme={theme} />
        <KeyVal
          label="Platform"
          value={`${asString(detail.os) || "unknown"} / ${asString(detail.arch) || "unknown"}`}
          theme={theme}
        />
        <KeyVal label="Chip / CPU" value={asString(detail.chip) || "unknown"} theme={theme} />
        <KeyVal
          label="CPU cores"
          value={typeof detail.cpuCount === "number" ? String(detail.cpuCount) : "unknown"}
          theme={theme}
        />
        <KeyVal label="Memory" value={memGb} theme={theme} />
        <KeyVal
          label="GPUs"
          value={
            gpus.length === 0
              ? "None detected"
              : gpus
                  .map((gpu) =>
                    typeof gpu === "string"
                      ? gpu
                      : asString(asRecord(gpu).name) || JSON.stringify(gpu),
                  )
                  .join(", ")
          }
          theme={theme}
        />
      </View>
    </SectionCard>
  );
}

function OpenResearchDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  onSaved(): Promise<void>;
}) {
  const { detail, theme, onSaved } = props;
  const configure = useRpc(configureComputeBackendRpc);
  const toast = useToast();
  const [addingKey, setAddingKey] = useState(false);

  const loggedIn = detail.loggedIn === true;
  const sshKeyStatus = asString(detail.sshKeyStatus) || "unknown";
  const orgs = Array.isArray(detail.orgs)
    ? detail.orgs.filter((v): v is string => typeof v === "string")
    : [];

  const handleAddKey = async () => {
    setAddingKey(true);
    try {
      await configure({ backend: "openresearch", config: { action: "addSshKey" } });
      toast.show("Registered local SSH key", { variant: "success" });
      await onSaved();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setAddingKey(false);
    }
  };

  return (
    <SectionCard
      theme={theme}
      title="Account & SSH key"
      subtitle="Ephemeral cloud GPU instances billed to your OpenResearch organization."
      trailing={
        <StatusLabel
          label={loggedIn ? "Signed in" : "Signed out"}
          tone={loggedIn ? "success" : "muted"}
          theme={theme}
        />
      }
    >
      {!loggedIn ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
          Run `orx login` in a terminal on this host to sign in, then refresh this page.
        </Text>
      ) : (
        <>
          <View
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: 12,
              paddingVertical: 4,
            }}
          >
            {asNullableString(detail.apiUrl) ? (
              <KeyVal label="API URL" value={asString(detail.apiUrl)} theme={theme} />
            ) : null}
            {orgs.length > 0 ? (
              <KeyVal label="Organizations" value={orgs.join(", ")} theme={theme} />
            ) : null}
            <KeyVal label="SSH key" value={sshKeyStatus} theme={theme} />
          </View>
          {sshKeyStatus === "no_local_match" || sshKeyStatus === "none_registered" ? (
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Btn
                label={addingKey ? "Registering…" : "Register local SSH key"}
                onPress={() => void handleAddKey()}
                disabled={addingKey}
                theme={theme}
                tone="primary"
              />
            </View>
          ) : null}
        </>
      )}
      {asNullableString(detail.error) ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {asString(detail.error)}
        </Text>
      ) : null}
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------
// Public detail container
// ---------------------------------------------------------------------------

export interface ComputeTargetDetailProps {
  backend: ComputeTargetId;
  isDefault: boolean;
  theme: Theme;
  compact: boolean;
  settingDefault: boolean;
  onBack(): void;
  onSetDefault(backend: ComputeTargetId): void;
  onSelectTarget(backend: ComputeTargetId): void;
  onOverviewChanged(): Promise<void>;
}

export function ComputeTargetDetail(props: ComputeTargetDetailProps) {
  const {
    backend,
    isDefault,
    theme,
    compact,
    settingDefault,
    onBack,
    onSetDefault,
    onSelectTarget,
    onOverviewChanged,
  } = props;
  const getBackend = useRpc(getComputeBackendRpc);
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ["paseo-experiments", "computeBackend", backend],
    queryFn: () => getBackend({ backend }),
    refetchOnMount: "always",
  });

  const handleSaved = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["paseo-experiments", "computeBackend", backend] }),
      onOverviewChanged(),
    ]);
  };

  const meta = TARGET_META[backend];

  return (
    <View style={{ width: "100%", maxWidth: 820, alignSelf: "center", gap: 16 }}>
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to Compute"
            onPress={onBack}
            style={({ pressed }) => [
              {
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingVertical: 5,
                paddingHorizontal: 9,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
          >
            <Icon name="ArrowLeft" size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              Compute
            </Text>
          </Pressable>
          {isDefault ? (
            <StatusLabel label="Default target" tone="accent" theme={theme} />
          ) : (
            <Btn
              compact
              label={settingDefault ? "Updating…" : "Set as default"}
              onPress={() => onSetDefault(backend)}
              disabled={settingDefault}
              theme={theme}
            />
          )}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View
            style={{
              width: 38,
              height: 38,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name={meta.icon} size={18} color={theme.colors.foreground} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 19, fontWeight: "700" }}>
              {meta.label}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {meta.description}
            </Text>
          </View>
        </View>
      </View>

      {query.isLoading && !query.data ? (
        <Loading />
      ) : query.isError ? (
        <SectionCard theme={theme} title="Could not load settings">
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {errorMessage(query.error)}
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn label="Retry" onPress={() => void query.refetch()} theme={theme} />
          </View>
        </SectionCard>
      ) : query.data ? (
        backend === "ssh" ? (
          <SshDetail
            detail={query.data.detail}
            theme={theme}
            compact={compact}
            onSaved={handleSaved}
            onJumpToSlurm={() => onSelectTarget("slurm")}
          />
        ) : backend === "slurm" ? (
          <SlurmDetail
            detail={query.data.detail}
            theme={theme}
            compact={compact}
            onSaved={handleSaved}
            onJumpToSsh={() => onSelectTarget("ssh")}
          />
        ) : backend === "ray" ? (
          <RayDetail detail={query.data.detail} theme={theme} onSaved={handleSaved} />
        ) : backend === "k8s" ? (
          <K8sDetail
            detail={query.data.detail}
            theme={theme}
            compact={compact}
            onSaved={handleSaved}
          />
        ) : backend === "local" ? (
          <LocalDetail detail={query.data.detail} theme={theme} />
        ) : backend === "openresearch" ? (
          <OpenResearchDetail detail={query.data.detail} theme={theme} onSaved={handleSaved} />
        ) : (
          <TokenBackendDetail
            backend={backend}
            detail={query.data.detail}
            theme={theme}
            compact={compact}
            onSaved={handleSaved}
          />
        )
      ) : null}
    </View>
  );
}
