import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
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
  description: string;
  setupLabel: string;
}

export const TARGET_META: Record<ComputeTargetId, TargetMeta> = {
  local: {
    label: "This machine",
    description: "Run detached experiments directly on this host.",
    setupLabel: "Inspect hardware",
  },
  ssh: {
    label: "SSH",
    description: "Run on remote GPU servers via SSH hosts and ~/.ssh/config.",
    setupLabel: "Add hosts",
  },
  slurm: {
    label: "Slurm",
    description: "Submit GPU and CPU jobs to an HPC cluster via sbatch.",
    setupLabel: "Configure cluster",
  },
  ray: {
    label: "Ray",
    description: "Submit jobs to a Ray Jobs / Dashboard endpoint.",
    setupLabel: "Connect cluster",
  },
  k8s: {
    label: "Kubernetes",
    description: "Run experiments as Kubernetes Jobs using kubectl contexts.",
    setupLabel: "Choose context",
  },
  hf: {
    label: "Hugging Face",
    description: "Launch managed cloud GPU jobs on Hugging Face Jobs.",
    setupLabel: "Add token",
  },
  modal: {
    label: "Modal",
    description: "Run serverless GPU workloads on Modal.",
    setupLabel: "Add token",
  },
  tinker: {
    label: "Tinker",
    description: "Run training jobs with a Tinker API key.",
    setupLabel: "Add API key",
  },
  vercel: {
    label: "Vercel",
    description: "Run sandboxed jobs with a Vercel access token.",
    setupLabel: "Configure token",
  },
  openresearch: {
    label: "OpenResearch Cloud",
    description: "Provision ephemeral GPU boxes billed to your OpenResearch org.",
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
    parts.push(`${Math.round(hw.memBytes / (1024 ** 3))} GB RAM`);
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

function badgePalette(theme: Theme, tone: Tone): { color: string; backgroundColor: string } {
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

function PillBadge(props: { label: string; tone: Tone; theme: Theme }) {
  const palette = badgePalette(props.theme, props.tone);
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
          backgroundColor: isPrimary ? theme.colors.accent : theme.colors.surface2,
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

function Chip(props: {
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
          borderRadius: 999,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
          opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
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
        {label}
      </Text>
    </Pressable>
  );
}

function SectionCard(props: { theme: Theme; title?: string; subtitle?: string; children: ReactNode }) {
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
        <View style={{ gap: 2 }}>
          <Text style={{ color: props.theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {props.title}
          </Text>
          {props.subtitle ? (
            <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12 }}>
              {props.subtitle}
            </Text>
          ) : null}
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
    <View style={{ gap: 5 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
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
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12, minWidth: 110 }}>
        {props.label}
      </Text>
      <Text style={{ color: props.theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>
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
        borderColor: color,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
        backgroundColor: theme.colors.surface2,
        gap: 4,
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: "700" }}>
        {result.ready ? "Preflight passed" : "Preflight failed"}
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
}) {
  const { detail, theme, compact, onSaved } = props;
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
      toast.show(`Added SSH host ${result.host}`, { variant: "success" });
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
      toast.show(`Removed SSH host ${host}`, { variant: "info" });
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
      toast.show(host ? `Default SSH host set to ${host}` : "Cleared default SSH host", {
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
      toast.show(`Saved SSH options for ${host}`, { variant: "success" });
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
      if (result.ready) {
        toast.show(result.summary, { variant: "success" });
      } else {
        toast.error(result.summary);
      }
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
        title="Add SSH compute host"
        subtitle="Paste an SSH command or user@hostname (saved to OpenResearch compute hosts alongside ~/.ssh/config)."
      >
        <Field
          label="SSH command or target"
          placeholder="ssh user@gpu-server.example.com -p 2222 -i ~/.ssh/id_ed25519"
          value={newCommand}
          onChangeText={setNewCommand}
          theme={theme}
          disabled={adding}
        />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Btn
            label={adding ? "Adding..." : "Add host"}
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
          subtitle="Used when an SSH run does not specify --host."
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Chip
              label="None (pass per run)"
              selected={!defaultHost}
              onPress={() => void handleSetDefaultHost(null)}
              disabled={busyHost !== null}
              theme={theme}
            />
            {hosts.map((entry) => (
              <Chip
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
        title={`Available SSH hosts (${hosts.length})`}
        subtitle="Includes hosts added above and concrete Host blocks from ~/.ssh/config."
      >
        {hosts.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            No SSH hosts found yet. Add one above or configure entries in ~/.ssh/config.
          </Text>
        ) : (
          <View style={{ gap: 10 }}>
            {hosts.map((entry) => {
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
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 10,
                    padding: 12,
                    gap: 8,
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
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                          {entry.host}
                        </Text>
                        {entry.saved ? (
                          <PillBadge label="Saved" tone="accent" theme={theme} />
                        ) : (
                          <PillBadge label="~/.ssh/config" tone="muted" theme={theme} />
                        )}
                        {defaultHost === entry.host ? (
                          <PillBadge label="Default" tone="success" theme={theme} />
                        ) : null}
                      </View>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{address}</Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {lastReady === true ? (
                        <PillBadge label="Ready" tone="success" theme={theme} />
                      ) : lastReady === false ? (
                        <PillBadge label="Failed" tone="danger" theme={theme} />
                      ) : (
                        <PillBadge label="Not tested" tone="muted" theme={theme} />
                      )}
                      <Btn
                        compact
                        label={isBusy ? "Testing..." : "Test"}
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
                      <Field
                        label="Container image (optional)"
                        placeholder="e.g. docker://pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime"
                        value={editContainer}
                        onChangeText={setEditContainer}
                        theme={theme}
                        disabled={isBusy}
                      />
                      <Field
                        label="Remote root directory (optional)"
                        hint="Leave empty for default ~/.orx."
                        placeholder="~/.orx"
                        value={editRemoteRoot}
                        onChangeText={setEditRemoteRoot}
                        theme={theme}
                        disabled={isBusy}
                      />
                      <ToggleRow
                        label="Keep every finished run directory"
                        hint="When off, OpenResearch keeps the 3 newest run directories per project."
                        value={editKeepRuns}
                        onValueChange={setEditKeepRuns}
                        theme={theme}
                        disabled={isBusy}
                      />
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Btn
                          compact
                          label={isBusy ? "Saving..." : "Save host options"}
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
    </View>
  );
}

// ---------------------------------------------------------------------------
// Slurm detail
// ---------------------------------------------------------------------------

function SlurmDetail(props: {
  detail: Record<string, unknown>;
  theme: Theme;
  onSaved(): Promise<void>;
  onJumpToSsh(): void;
}) {
  const { detail, theme, onSaved, onJumpToSsh } = props;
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
      if (result.ready) {
        toast.show(result.summary, { variant: "success" });
      } else {
        toast.error(result.summary);
      }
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
      toast.show("Saved Slurm settings", { variant: "success" });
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
        title="Login node"
        subtitle="Select an SSH host for sbatch/squeue submission, then test to discover cluster partitions."
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Chip
            label="Not set"
            selected={!host}
            onPress={() => {
              setHost("");
              setTestResult(null);
            }}
            theme={theme}
          />
          {hosts.map((entry) => (
            <Chip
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
        <Field
          label="Login host alias"
          hint="Pick a chip above or enter an SSH alias. Need to add a new host first?"
          placeholder="e.g. hpc3"
          value={host}
          onChangeText={(value) => {
            setHost(value);
            setTestResult(null);
          }}
          theme={theme}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Btn
            label={testing ? "Testing cluster..." : "Test & discover partitions"}
            onPress={() => void handleTest()}
            disabled={!host.trim() || testing}
            theme={theme}
          />
          <Btn
            label="Add / manage SSH hosts"
            onPress={onJumpToSsh}
            theme={theme}
          />
        </View>
        <TestBanner result={testResult} theme={theme} />
        {testResult?.partitions && testResult.partitions.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Discovered partitions (tap to select):
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {testResult.partitions.map((part) => (
                <Chip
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
        title="Cluster defaults"
        subtitle="Default #SBATCH directives applied when a run does not override them."
      >
        <Field
          label="Partition"
          placeholder="Cluster default (e.g. debug, gpu)"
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
        <Field
          label="QoS"
          placeholder="Cluster default"
          value={qos}
          onChangeText={setQos}
          theme={theme}
        />
        <Field
          label="Time limit"
          hint="Use formats like 20m, 4h, 1d."
          placeholder="e.g. 20m, 4h"
          value={timeLimit}
          onChangeText={setTimeLimit}
          theme={theme}
        />
        <Field
          label="CPUs per job"
          hint="Leave blank to use the partition default."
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
          hint="Options that OpenResearch sets itself (--output, --partition, etc.) are rejected."
          placeholder="--constraint=h100"
          value={sbatchArgs}
          onChangeText={setSbatchArgs}
          theme={theme}
          multiline
        />
        <ToggleRow
          label="Request one task (--ntasks=1)"
          hint="Turn off only if your cluster refuses #SBATCH --ntasks=1."
          value={requestOneTask}
          onValueChange={setRequestOneTask}
          theme={theme}
        />
        <ToggleRow
          label="Keep every finished remote run directory"
          hint="When off, OpenResearch keeps the 3 newest runs per project."
          value={keepRemoteRuns}
          onValueChange={setKeepRemoteRuns}
          theme={theme}
        />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Btn
            label={saving ? "Saving..." : "Save Slurm settings"}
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
// Ray / K8s / Cloud Token / Local details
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
      toast.show("Saved Ray address", { variant: "success" });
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
      const result = await testBackend({
        backend: "ray",
        address: address.trim() || null,
      });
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
      subtitle="Connect to a Ray cluster dashboard / Jobs API (leave empty to fall back to env or http://127.0.0.1:8265)."
    >
      <KeyVal label="Resolved address" value={asString(detail.resolvedAddress) || "http://127.0.0.1:8265"} theme={theme} />
      <KeyVal label="Source" value={asString(detail.source) || "default"} theme={theme} />
      <Field
        label="Jobs URL"
        placeholder="http://127.0.0.1:8265"
        value={address}
        onChangeText={setAddress}
        theme={theme}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Btn
          label={saving ? "Saving..." : "Save"}
          onPress={() => void handleSave()}
          disabled={saving}
          theme={theme}
          tone="primary"
        />
        <Btn
          label={testing ? "Testing..." : "Test connection"}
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
  onSaved(): Promise<void>;
}) {
  const { detail, theme, onSaved } = props;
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
      title="Kubernetes cluster"
      subtitle="Select a kubectl context and namespace for Job submission."
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <PillBadge
          label={preflight.reachable === true ? "Reachable" : "Not reachable"}
          tone={preflight.reachable === true ? "success" : "danger"}
          theme={theme}
        />
        <PillBadge
          label={preflight.canCreateJobs === true ? "Can create Jobs" : "No Job create"}
          tone={preflight.canCreateJobs === true ? "success" : "warning"}
          theme={theme}
        />
        <PillBadge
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
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            Detected kubeconfig contexts
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Chip
              label="(kubectl default)"
              selected={!context}
              onPress={() => setContext("")}
              theme={theme}
            />
            {contexts.map((ctx) => (
              <Chip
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
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Btn
          label={saving ? "Saving..." : "Save Kubernetes settings"}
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
  onSaved(): Promise<void>;
}) {
  const { backend, detail, theme, onSaved } = props;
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
        subtitle="Provide your Modal Token ID and Token Secret to run serverless GPU jobs."
      >
        <KeyVal
          label="Status"
          value={detail.tokenConfigured === true ? "Configured" : "Not configured"}
          theme={theme}
        />
        {asNullableString(detail.maskedTokenId) ? (
          <KeyVal label="Token ID" value={asString(detail.maskedTokenId)} theme={theme} />
        ) : null}
        {asNullableString(detail.tokenSource) ? (
          <KeyVal label="Source" value={asString(detail.tokenSource)} theme={theme} />
        ) : null}
        <Field
          label="Modal Token ID"
          placeholder="ak-..."
          value={tokenId}
          onChangeText={setTokenId}
          theme={theme}
        />
        <Field
          label="Modal Token Secret"
          placeholder="as-..."
          value={tokenSecret}
          onChangeText={setTokenSecret}
          theme={theme}
          secureTextEntry
        />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Btn
            label={saving ? "Saving..." : "Save Modal token"}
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
        subtitle="Configure a Vercel access token, team ID, and project ID."
      >
        <KeyVal
          label="Status"
          value={detail.configured === true ? "Configured" : "Not configured"}
          theme={theme}
        />
        {asNullableString(detail.maskedToken) ? (
          <KeyVal label="Token" value={asString(detail.maskedToken)} theme={theme} />
        ) : null}
        {asNullableString(detail.projectId) ? (
          <KeyVal label="Project ID" value={asString(detail.projectId)} theme={theme} />
        ) : null}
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
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Btn
            label={saving ? "Saving..." : "Save Vercel settings"}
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
          ? "Token must have write access for Jobs and source bucket staging."
          : "Enter your Tinker API key to validate and save it for runs."
      }
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <PillBadge
          label={`Status: ${status}`}
          tone={status === "valid" ? "success" : status === "missing" ? "muted" : "danger"}
          theme={theme}
        />
        {isHf && asNullableString(detail.username) ? (
          <PillBadge label={`@${asString(detail.username)}`} tone="accent" theme={theme} />
        ) : null}
      </View>
      {masked ? <KeyVal label="Saved credential" value={masked} theme={theme} /> : null}
      {isHf && asNullableString(detail.source) ? (
        <KeyVal label="Source" value={asString(detail.source)} theme={theme} />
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
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Btn
          label={saving ? "Validating & saving..." : "Save & verify"}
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
      title="Local machine hardware"
      subtitle="Detected automatically by OpenResearch on this host."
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
      toast.show("Registered local SSH key with OpenResearch", { variant: "success" });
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
      title="OpenResearch Cloud"
      subtitle="Ephemeral cloud GPU instances billed to your OpenResearch organization."
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <PillBadge
          label={loggedIn ? "Signed in" : "Not signed in"}
          tone={loggedIn ? "success" : "muted"}
          theme={theme}
        />
        {loggedIn ? (
          <PillBadge
            label={`SSH key: ${sshKeyStatus}`}
            tone={sshKeyStatus === "matched" ? "success" : "warning"}
            theme={theme}
          />
        ) : null}
      </View>
      {!loggedIn ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Run `orx login` in a terminal on this host to authenticate with OpenResearch Cloud, then refresh.
        </Text>
      ) : (
        <>
          {asNullableString(detail.apiUrl) ? (
            <KeyVal label="API URL" value={asString(detail.apiUrl)} theme={theme} />
          ) : null}
          {orgs.length > 0 ? (
            <KeyVal label="Organizations" value={orgs.join(", ")} theme={theme} />
          ) : null}
          {sshKeyStatus === "no_local_match" || sshKeyStatus === "none_registered" ? (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Btn
                label={addingKey ? "Registering..." : "Register local SSH key"}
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
    <View style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Btn label="← Back to Compute" onPress={onBack} theme={theme} compact />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {isDefault ? (
              <PillBadge label="Default" tone="success" theme={theme} />
            ) : (
              <Btn
                compact
                label={settingDefault ? "Updating..." : "Set as default"}
                onPress={() => onSetDefault(backend)}
                disabled={settingDefault}
                theme={theme}
                tone="primary"
              />
            )}
          </View>
        </View>
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>
            {meta.label}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {meta.description}
          </Text>
        </View>
      </View>

      {query.isLoading && !query.data ? (
        <Loading />
      ) : query.isError ? (
        <SectionCard theme={theme} title="Could not load backend settings">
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
          />
        ) : backend === "slurm" ? (
          <SlurmDetail
            detail={query.data.detail}
            theme={theme}
            onSaved={handleSaved}
            onJumpToSsh={() => onSelectTarget("ssh")}
          />
        ) : backend === "ray" ? (
          <RayDetail detail={query.data.detail} theme={theme} onSaved={handleSaved} />
        ) : backend === "k8s" ? (
          <K8sDetail detail={query.data.detail} theme={theme} onSaved={handleSaved} />
        ) : backend === "local" ? (
          <LocalDetail detail={query.data.detail} theme={theme} />
        ) : backend === "openresearch" ? (
          <OpenResearchDetail detail={query.data.detail} theme={theme} onSaved={handleSaved} />
        ) : (
          <TokenBackendDetail
            backend={backend}
            detail={query.data.detail}
            theme={theme}
            onSaved={handleSaved}
          />
        )
      ) : null}
    </View>
  );
}
