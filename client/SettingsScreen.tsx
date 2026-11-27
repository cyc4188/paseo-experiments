import {
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { experimentsSettings, type ExperimentsSettings } from "../shared/settings";

type Backend = ExperimentsSettings["defaultBackend"];

const BACKEND_OPTIONS: readonly { label: string; value: Backend }[] = [
  { label: "Local", value: "local" },
  { label: "Slurm", value: "slurm" },
  { label: "SSH", value: "ssh" },
];

function sameValues(a: ExperimentsSettings, b: ExperimentsSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function SettingsScreen(props: PluginSurfaceProps) {
  const { theme, layout } = props;
  const state = useSettings(experimentsSettings);
  const toast = useToast();

  const [draft, setDraft] = useState<ExperimentsSettings | null>(null);
  const revisionRef = useRef(null as string | null);

  const readyRevision = state.status === "ready" ? state.revision : null;
  const readyValues = state.status === "ready" ? state.values : null;

  useEffect(() => {
    if (readyRevision === null || readyValues === null) return;
    if (revisionRef.current === readyRevision) return;
    revisionRef.current = readyRevision;
    setDraft(readyValues);
  }, [readyRevision, readyValues]);

  const handleSave = async () => {
    if (state.status !== "ready") return;
    const values = draft ?? state.values;
    const ok = await state.save(values, state.revision);
    if (ok) {
      toast.show("Settings saved", { variant: "success" });
    } else {
      toast.error("Could not save settings");
    }
  };

  const handleReset = async () => {
    const ok = await state.reset();
    if (ok) {
      toast.show("Settings reset to defaults", { variant: "success" });
    } else {
      toast.error("Could not reset settings");
    }
  };

  if (state.status === "loading") {
    return <Loading />;
  }

  if (state.status === "error") {
    return (
      <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 16, fontWeight: "700" }}>
          Could not load settings
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{state.error}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reload settings"
          onPress={() => void state.reload()}
          style={({ pressed }) => [
            {
              alignSelf: "flex-start",
              paddingVertical: 8,
              paddingHorizontal: 14,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
            Reload
          </Text>
        </Pressable>
      </View>
    );
  }

  if (state.status === "invalid") {
    return (
      <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 16, fontWeight: "700" }}>
          Stored settings are invalid
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{state.error}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reset settings"
          disabled={state.saving}
          onPress={() => void handleReset()}
          style={({ pressed }) => [
            {
              alignSelf: "flex-start",
              paddingVertical: 8,
              paddingHorizontal: 14,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              opacity: state.saving ? 0.5 : pressed ? 0.7 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
            Reset to defaults
          </Text>
        </Pressable>
      </View>
    );
  }

  const values = draft ?? state.values;
  const dirty = !sameValues(values, state.values);
  const disabled = state.saving;

  const update = <Key extends keyof ExperimentsSettings>(
    key: Key,
    value: ExperimentsSettings[Key],
  ) => {
    setDraft((previous) => ({
      ...(previous ?? state.values),
      [key]: value,
    }));
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 18 }}
    >
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>
          Experiments
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Configure the orx engine, default compute backend, and agent integration.
        </Text>
      </View>

      <SettingsSection title="Engine & Binary">
        <SettingsCard>
          <SettingsInput
            key={`binary-${state.revision}`}
            label="orx binary path"
            hint="Leave empty to auto-detect the orx CLI on PATH."
            placeholder="Auto-detect"
            initialValue={values.orxBinaryPath}
            onChangeText={(text) => update("orxBinaryPath", text)}
            disabled={disabled}
          />
          <SettingsInput
            key={`data-${state.revision}`}
            label="orx data directory"
            hint="Leave empty to use the default orx data location."
            placeholder="Default"
            initialValue={values.orxDataDir}
            onChangeText={(text) => update("orxDataDir", text)}
            disabled={disabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Compute Defaults">
        <SettingsCard>
          <SettingsSelect<Backend>
            label="Default backend"
            hint="Backend used when a run does not specify one."
            value={values.defaultBackend}
            options={BACKEND_OPTIONS}
            onValueChange={(next) => update("defaultBackend", next)}
            disabled={disabled}
          />
          <SettingsInput
            key={`slurm-${state.revision}`}
            label="Default Slurm host"
            hint="Alias of the Slurm login host to submit through by default."
            placeholder="e.g. cluster-login"
            initialValue={values.defaultSlurmHost}
            onChangeText={(text) => update("defaultSlurmHost", text)}
            disabled={disabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Agent Integration">
        <SettingsCard>
          <SettingsSwitch
            label="Inject experiment tools"
            hint="Add exp_create / exp_run / exp_status tools and workflow guidance when an interactive agent opens."
            value={values.injectAgentTools}
            onValueChange={(next) => update("injectAgentTools", next)}
            disabled={disabled}
          />
          <SettingsSwitch
            label="Auto wake agents"
            hint="Wake the launching agent through the Outbox when a run finishes or raises a flag."
            value={values.autoWakeup}
            onValueChange={(next) => update("autoWakeup", next)}
            disabled={disabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Changes"
        info={
          state.saveError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{state.saveError}</Text>
          ) : null
        }
      >
        <SettingsCard>
          <SettingsAction
            label="Save settings"
            hint={dirty ? "You have unsaved changes." : "All changes are saved."}
            actionLabel={state.saving ? "Saving..." : "Save"}
            onPress={() => void handleSave()}
            disabled={disabled || !dirty}
          />
          <SettingsAction
            label="Reset to defaults"
            hint="Restore the plugin's default settings."
            actionLabel="Reset"
            onPress={() => void handleReset()}
            disabled={disabled}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

export default SettingsScreen;
