import type {
  PluginScreenProps,
  PluginTab,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  usePaseo,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  bootstrapRpc,
  experimentsOverviewRpc,
  runsEventsSubscription,
} from "../shared/contracts";
import type {
  OverviewActiveRun,
  ProjectOverviewSummary,
  RunPhase,
} from "../shared/types";
import { ExperimentsPanel } from "./ExperimentsPanel";
import {
  formatMetricValue,
  formatRelativeTime,
  phaseColor,
  phaseLabel,
} from "./format";

const OVERVIEW_QUERY_KEY = ["paseo-experiments", "overview"] as const;

interface WorkspaceInfo {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
  readonly projectRootPath: string;
}

function isActivePhase(phase: RunPhase): boolean {
  return phase === "submitting" || phase === "starting" || phase === "running";
}

function pathTail(value: string): string {
  const clean = value.replace(/\/+$/, "");
  const parts = clean.split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

function matchWorkspaceForProject(
  project: ProjectOverviewSummary,
  workspaces: readonly WorkspaceInfo[],
): WorkspaceInfo | null {
  for (const id of project.workspaceIds) {
    const byId = workspaces.find((ws) => ws.id === id);
    if (byId) return byId;
  }
  const exact = workspaces.find(
    (ws) =>
      ws.projectRootPath === project.projectRoot ||
      ws.directory === project.projectRoot,
  );
  if (exact) return exact;
  // Handle macOS symlinked roots (e.g. /Users/.../Workspace/X vs /Volumes/DevSSD/Workspace/X).
  const targetTail = pathTail(project.projectRoot);
  if (targetTail) {
    const byTail = workspaces.find(
      (ws) =>
        pathTail(ws.projectRootPath) === targetTail ||
        pathTail(ws.directory) === targetTail,
    );
    if (byTail) return byTail;
  }
  return null;
}

function WorkspaceNameLabel({
  workspaceId,
  theme,
}: {
  workspaceId: string;
  theme: PluginScreenProps["theme"];
}) {
  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    name: snapshot.name,
  }));
  return (
    <Text
      numberOfLines={1}
      style={{
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "500",
        flexShrink: 1,
      }}
    >
      {workspace?.name?.trim() || workspaceId}
    </Text>
  );
}

function QuietWorkspaceRow({
  workspaceRef,
  onOpen,
  theme,
}: {
  workspaceRef: WorkspaceRef;
  onOpen: (workspaceId: string) => void;
  theme: PluginScreenProps["theme"];
}) {
  const workspace = useWorkspace(workspaceRef, (snapshot) => ({
    id: snapshot.id,
    name: snapshot.name,
    projectDisplayName: snapshot.projectDisplayName,
    branch: snapshot.branch,
  }));
  const title = workspace?.name?.trim() || workspaceRef.id;
  const meta = [workspace?.projectDisplayName, workspace?.branch]
    .filter((part): part is string => Boolean(part && part.trim() && part !== title))
    .join(" · ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open experiments for ${title}`}
      onPress={() => onOpen(workspaceRef.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 11,
        borderTopWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}
        >
          {title}
        </Text>
        {meta ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
          >
            {meta}
          </Text>
        ) : null}
      </View>
      <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function ActiveRunCard({
  item,
  canOpen,
  onPress,
  theme,
}: {
  item: OverviewActiveRun;
  canOpen: boolean;
  onPress: () => void;
  theme: PluginScreenProps["theme"];
}) {
  const { run, experimentTitle, projectName } = item;
  const openFlags = run.flags.filter((flag) => !flag.settled).length;
  const color = openFlags > 0 && !isActivePhase(run.phase)
    ? theme.colors.statusWarning
    : phaseColor(run.phase, theme, run.cancelling);
  const topMetrics = run.metrics.slice(0, 2);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Inspect active run ${experimentTitle}`}
      disabled={!canOpen}
      onPress={onPress}
      style={({ pressed }) => ({
        padding: 13,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: openFlags > 0 ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
        opacity: !canOpen ? 0.65 : pressed ? 0.78 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: color,
          }}
        />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: "600",
          }}
        >
          {experimentTitle}
        </Text>
        <Text style={{ color, fontSize: 11, fontWeight: "600" }}>
          {openFlags > 0 && !isActivePhase(run.phase)
            ? `${openFlags} flag${openFlags === 1 ? "" : "s"}`
            : phaseLabel(run.phase, run.cancelling)}
        </Text>
        {canOpen ? (
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
          {projectName}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>·</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {run.backendLabel}
        </Text>
        {topMetrics.map((metric) => (
          <Text
            key={metric.key}
            style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}
          >
            · {metric.key} {formatMetricValue(metric.value, metric.unit)}
          </Text>
        ))}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: "auto" }}>
          {formatRelativeTime(run.updatedAt)}
        </Text>
      </View>
    </Pressable>
  );
}

function ProjectOverviewCard({
  project,
  workspace,
  onOpen,
  theme,
}: {
  project: ProjectOverviewSummary;
  workspace: WorkspaceInfo | null;
  onOpen: () => void;
  theme: PluginScreenProps["theme"];
}) {
  const latest = project.latestRun;
  const topMetrics = (latest?.metrics ?? []).slice(0, 3);
  const dotColor =
    project.runningCount > 0
      ? theme.colors.accent
      : project.flaggedCount > 0
        ? theme.colors.statusWarning
        : latest
          ? phaseColor(latest.phase, theme, latest.cancelling)
          : theme.colors.statusSuccess;

  const statusText =
    project.runningCount > 0
      ? `${project.runningCount} running`
      : project.flaggedCount > 0
        ? `${project.flaggedCount} flagged`
        : latest
          ? phaseLabel(latest.phase, latest.cancelling)
          : "Ready";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open experiments in ${project.name}`}
      disabled={!workspace}
      onPress={onOpen}
      style={({ pressed }) => ({
        padding: 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
        opacity: !workspace ? 0.6 : pressed ? 0.78 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: dotColor,
          }}
        />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.colors.foreground,
            fontSize: 15,
            fontWeight: "700",
          }}
        >
          {workspace?.name?.trim() || project.name}
        </Text>
        {project.mode === "on" ? (
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
              ON
            </Text>
          </View>
        ) : null}
        <Text style={{ color: dotColor, fontSize: 12, fontWeight: "600" }}>{statusText}</Text>
        {workspace ? (
          <Icon name="ChevronRight" size={15} color={theme.colors.foregroundMuted} />
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {project.experimentCount} exp{project.experimentCount === 1 ? "" : "s"} ·{" "}
          {project.totalRuns} run{project.totalRuns === 1 ? "" : "s"}
        </Text>
        {project.latestExperimentTitle ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}
          >
            · {project.latestExperimentTitle}
          </Text>
        ) : null}
        {project.lastActivityAt > 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: "auto" }}>
            {formatRelativeTime(project.lastActivityAt)}
          </Text>
        ) : null}
      </View>

      {topMetrics.length > 0 ? (
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {topMetrics.map((metric) => (
            <View
              key={metric.key}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 6,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                {metric.key}: {formatMetricValue(metric.value, metric.unit)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {!workspace ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          Open {project.projectRoot} as a workspace in Paseo to browse its runs.
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * Full-screen Experiments entry point:
 * - Opened without `params.workspaceId` (sidebar): shows a global overview of
 *   active runs and experiment-enabled projects, keeping quiet everyday chat
 *   workspaces tucked inside a collapsible section.
 * - Opened with `params.workspaceId` (workspace header button, /exp, pill) or
 *   after drilling into a project: opens that workspace's ExperimentsPanel
 *   directly with a compact single-row back bar.
 */
export function ExperimentsScreen(props: PluginScreenProps) {
  const { theme, host, layout, navigation, params } = props;
  const compact = layout.compact;
  const queryClient = useQueryClient();
  const paseo = usePaseo();
  const workspaceRefs = useWorkspaces({
    orderBy: (left, right) =>
      (right.lastPromptAt ?? right.createdAt ?? "").localeCompare(
        left.lastPromptAt ?? left.createdAt ?? "",
      ),
  });

  const workspacesQuery = useQuery({
    queryKey: ["paseo-experiments", "workspaces", workspaceRefs.map((ref) => ref.id).join(",")],
    queryFn: async () => {
      const result = await paseo.workspaces.list();
      return result.entries.map((entry) => ({
        id: entry.id,
        name: entry.title?.trim() || entry.name,
        directory: entry.workspaceDirectory,
        projectRootPath: entry.projectRootPath,
      }));
    },
  });

  const workspaces: WorkspaceInfo[] = useMemo(() => {
    const fetched = workspacesQuery.data ?? [];
    const byId = new Map(fetched.map((ws) => [ws.id, ws]));
    const ordered: WorkspaceInfo[] = [];
    for (const ref of workspaceRefs) {
      const ws = byId.get(ref.id);
      if (ws) ordered.push(ws);
    }
    for (const ws of fetched) {
      if (!ordered.some((existing) => existing.id === ws.id)) ordered.push(ws);
    }
    return ordered;
  }, [workspacesQuery.data, workspaceRefs]);

  const requestedWorkspaceId =
    typeof params.workspaceId === "string" && params.workspaceId.trim().length > 0
      ? params.workspaceId.trim()
      : null;

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    requestedWorkspaceId,
  );
  const [otherWorkspacesOpen, setOtherWorkspacesOpen] = useState(false);
  const [tabStateByWorkspace, setTabStateByWorkspace] = useState<Record<string, unknown>>({});

  useEffect(() => {
    setSelectedWorkspaceId(requestedWorkspaceId);
  }, [requestedWorkspaceId]);

  const bootstrap = useRpc(bootstrapRpc);
  const getOverview = useRpc(experimentsOverviewRpc);

  useEffect(() => {
    void bootstrap({}).catch(() => undefined);
  }, [bootstrap]);

  const overviewQuery = useQuery({
    queryKey: OVERVIEW_QUERY_KEY,
    queryFn: () => getOverview({}),
    enabled: selectedWorkspaceId === null,
  });

  useSubscription(runsEventsSubscription, {}, (event) => {
    if (
      event.kind === "snapshot" ||
      event.kind === "run_updated" ||
      event.kind === "experiment_updated"
    ) {
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
    }
  });

  const openWorkspaceProject = useCallback(
    (
      workspaceId: string,
      preset?: { experimentId: string; runId: string; logsOpen?: boolean },
    ) => {
      if (preset) {
        setTabStateByWorkspace((previous) => ({
          ...previous,
          [workspaceId]: {
            scope: "project",
            agentId: null,
            experimentId: preset.experimentId,
            runId: preset.runId,
            backend: "local",
            logsOpen: preset.logsOpen ?? false,
          },
        }));
      }
      setSelectedWorkspaceId(workspaceId);
    },
    [],
  );

  const tab: PluginTab = useMemo(
    () => ({
      state: selectedWorkspaceId ? tabStateByWorkspace[selectedWorkspaceId] : undefined,
      setState: (next) => {
        if (!selectedWorkspaceId) return;
        setTabStateByWorkspace((previous) => ({
          ...previous,
          [selectedWorkspaceId]: next,
        }));
      },
      setModified: () => {},
    }),
    [selectedWorkspaceId, tabStateByWorkspace],
  );

  // Level 2: single workspace ExperimentsPanel with a slim back bar.
  if (selectedWorkspaceId) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingHorizontal: compact ? 12 : 16,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="All experiments"
            onPress={() => setSelectedWorkspaceId(null)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingVertical: 3,
              paddingRight: 8,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Icon name="ChevronLeft" size={15} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
              All Experiments
            </Text>
          </Pressable>
          <WorkspaceNameLabel workspaceId={selectedWorkspaceId} theme={theme} />
        </View>

        <View style={{ flex: 1 }}>
          <ExperimentsPanel
            key={selectedWorkspaceId}
            workspaceId={selectedWorkspaceId}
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

  // Level 1: Global Experiments overview (active runs + experiment projects).
  const overview = overviewQuery.data;
  const experimentProjects = overview?.projects ?? [];
  const activeRuns = overview?.activeRuns ?? [];

  const matchedProjectEntries = useMemo(
    () =>
      experimentProjects.map((project) => ({
        project,
        workspace: matchWorkspaceForProject(project, workspaces),
      })),
    [experimentProjects, workspaces],
  );

  const matchedWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of matchedProjectEntries) {
      if (entry.workspace) ids.add(entry.workspace.id);
    }
    return ids;
  }, [matchedProjectEntries]);

  const quietWorkspaceRefs = useMemo(
    () => workspaceRefs.filter((ref) => !matchedWorkspaceIds.has(ref.id)),
    [matchedWorkspaceIds, workspaceRefs],
  );

  const resolveWorkspaceForRun = (item: OverviewActiveRun): WorkspaceInfo | null => {
    if (item.run.workspaceId) {
      const direct = workspaces.find((ws) => ws.id === item.run.workspaceId);
      if (direct) return direct;
    }
    const matchingProject = matchedProjectEntries.find(
      (entry) => entry.project.projectRoot === item.run.projectRoot,
    );
    return matchingProject?.workspace ?? null;
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: compact ? 14 : 24,
        gap: 20,
        maxWidth: 860,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ gap: 2, flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: compact ? 20 : 22, fontWeight: "700" }}>
            Experiments
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Active runs and experiment-enabled repositories.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh experiments overview"
          onPress={() => void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY })}
          style={({ pressed }) => ({
            padding: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {overviewQuery.isPending ? (
        <View style={{ paddingVertical: 32, alignItems: "center" }}>
          <Loading />
        </View>
      ) : (
        <>
          {activeRuns.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "600",
                  textTransform: "uppercase",
                  letterSpacing: 0.6,
                }}
              >
                Active & Flagged ({activeRuns.length})
              </Text>
              <View style={{ gap: 8 }}>
                {activeRuns.map((item) => {
                  const ws = resolveWorkspaceForRun(item);
                  return (
                    <ActiveRunCard
                      key={item.run.id}
                      item={item}
                      canOpen={Boolean(ws)}
                      onPress={() => {
                        if (!ws) return;
                        openWorkspaceProject(ws.id, {
                          experimentId: item.run.experimentId,
                          runId: item.run.id,
                          logsOpen: isActivePhase(item.run.phase),
                        });
                      }}
                      theme={theme}
                    />
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: "600",
                textTransform: "uppercase",
                letterSpacing: 0.6,
              }}
            >
              Experiment Projects ({matchedProjectEntries.length})
            </Text>

            {matchedProjectEntries.length === 0 ? (
              <View
                style={{
                  padding: 18,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 6,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                  No experiment projects yet
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                  Pick a workspace below and switch its mode to On (or create your first experiment)
                  to start tracking runs here.
                </Text>
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                {matchedProjectEntries.map(({ project, workspace }) => (
                  <ProjectOverviewCard
                    key={project.projectRoot}
                    project={project}
                    workspace={workspace}
                    onOpen={() => {
                      if (!workspace) return;
                      openWorkspaceProject(workspace.id);
                    }}
                    theme={theme}
                  />
                ))}
              </View>
            )}
          </View>

          {quietWorkspaceRefs.length > 0 ? (
            <View
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Toggle other workspaces"
                onPress={() => setOtherWorkspacesOpen((open) => !open)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  opacity: pressed ? 0.72 : 1,
                })}
              >
                <View style={{ gap: 2, flex: 1 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    Enable on another workspace ({quietWorkspaceRefs.length})
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    Everyday coding and chat workspaces stay hidden until you opt in.
                  </Text>
                </View>
                <Icon
                  name={otherWorkspacesOpen ? "ChevronUp" : "ChevronDown"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {otherWorkspacesOpen ? (
                <View>
                  {quietWorkspaceRefs.map((workspaceRef) => (
                    <QuietWorkspaceRow
                      key={workspaceRef.id}
                      workspaceRef={workspaceRef}
                      onOpen={(id) => openWorkspaceProject(id)}
                      theme={theme}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

export default ExperimentsScreen;
