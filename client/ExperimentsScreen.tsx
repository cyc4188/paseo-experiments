import type {
  PluginScreenProps,
  PluginTab,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import { useWorkspace, useWorkspaces } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ExperimentsPanel } from "./ExperimentsPanel";

function WorkspaceChip({
  workspaceRef,
  selected,
  onSelect,
  theme,
}: {
  workspaceRef: WorkspaceRef;
  selected: boolean;
  onSelect: (workspaceId: string) => void;
  theme: PluginScreenProps["theme"];
}) {
  const workspace = useWorkspace(workspaceRef, (snapshot) => ({
    id: snapshot.id,
    name: snapshot.name,
  }));
  const label = workspace?.name?.trim() || workspaceRef.id;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Select workspace ${label}`}
      onPress={() => onSelect(workspaceRef.id)}
      style={({ pressed }) => ({
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: selected ? "600" : "500",
          maxWidth: 180,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Full-screen Experiments entry point reachable from the sidebar (desktop and
 * mobile) and from mobile workspace header buttons / slash commands.
 */
export function ExperimentsScreen(props: PluginScreenProps) {
  const { theme, host, layout, navigation, params } = props;
  const workspaceRefs = useWorkspaces({
    orderBy: (left, right) =>
      (right.lastPromptAt ?? right.createdAt ?? "").localeCompare(
        left.lastPromptAt ?? left.createdAt ?? "",
      ),
  });

  const requestedWorkspaceId =
    typeof params.workspaceId === "string" && params.workspaceId.trim().length > 0
      ? params.workspaceId.trim()
      : null;

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    requestedWorkspaceId,
  );
  const [tabStateByWorkspace, setTabStateByWorkspace] = useState<Record<string, unknown>>({});

  useEffect(() => {
    if (requestedWorkspaceId) {
      setSelectedWorkspaceId(requestedWorkspaceId);
    }
  }, [requestedWorkspaceId]);

  const activeWorkspaceId = useMemo(() => {
    if (
      selectedWorkspaceId &&
      workspaceRefs.some((ref) => ref.id === selectedWorkspaceId)
    ) {
      return selectedWorkspaceId;
    }
    return workspaceRefs[0]?.id ?? selectedWorkspaceId ?? null;
  }, [selectedWorkspaceId, workspaceRefs]);

  const tab: PluginTab = useMemo(
    () => ({
      state: activeWorkspaceId ? tabStateByWorkspace[activeWorkspaceId] : undefined,
      setState: (next) => {
        if (!activeWorkspaceId) return;
        setTabStateByWorkspace((previous) => ({
          ...previous,
          [activeWorkspaceId]: next,
        }));
      },
      setModified: () => {},
    }),
    [activeWorkspaceId, tabStateByWorkspace],
  );

  if (!activeWorkspaceId) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: theme.colors.surface0,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
          No workspaces yet
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 13,
            textAlign: "center",
            maxWidth: 320,
            lineHeight: 19,
          }}
        >
          Open or create a workspace in Paseo to browse experiment trees, metrics, and live logs.
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {workspaceRefs.length > 1 ? (
        <View
          style={{
            borderBottomWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingVertical: 8,
          }}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: layout.compact ? 12 : 16,
              gap: 8,
              alignItems: "center",
            }}
          >
            {workspaceRefs.map((workspaceRef) => (
              <WorkspaceChip
                key={workspaceRef.id}
                workspaceRef={workspaceRef}
                selected={workspaceRef.id === activeWorkspaceId}
                onSelect={setSelectedWorkspaceId}
                theme={theme}
              />
            ))}
          </ScrollView>
        </View>
      ) : null}

      <View style={{ flex: 1 }}>
        <ExperimentsPanel
          key={activeWorkspaceId}
          workspaceId={activeWorkspaceId}
          context="workspace"
          params={{}}
          revision={0}
          tab={tab}
          theme={theme}
          host={host}
          layout={layout}
          navigation={navigation}
        />
      </View>
    </View>
  );
}

export default ExperimentsScreen;
