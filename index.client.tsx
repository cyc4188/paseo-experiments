import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Platform } from "react-native";
import { ComputeScreen } from "./client/ComputeScreen";
import { registerComposerPills } from "./client/ComposerPill";
import { ExperimentsPanel } from "./client/ExperimentsPanel";
import { ExperimentsScreen } from "./client/ExperimentsScreen";
import { registerHeaderButtons } from "./client/HeaderButtons";
import { RunTimelineCard } from "./client/RunTimelineCard";
import { SettingsScreen } from "./client/SettingsScreen";
import { WorkspaceBadge } from "./client/WorkspaceBadge";
import {
  agentSummaryRpc,
  bootstrapRpc,
  cancelRunRpc,
  experimentRunAttachmentSource,
  setProjectModeRpc,
} from "./shared/contracts";
import {
  RUN_TIMELINE_KIND,
  RUN_TIMELINE_VERSION,
  RunTimelineCardDataSchema,
} from "./shared/types";

function ExperimentsSidebarItem(props: PluginSidebarItemProps) {
  const { currentScreen, openScreen } = props;
  return (
    <SidebarRow
      icon="FlaskConical"
      active={currentScreen?.screenId === "experiments"}
      onPress={() => openScreen({ screenId: "experiments" })}
    />
  );
}

function ComputeSidebarItem(props: PluginSidebarItemProps) {
  const { currentScreen, openScreen } = props;
  return (
    <SidebarRow
      icon="Cpu"
      active={currentScreen?.screenId === "compute"}
      onPress={() => openScreen({ screenId: "compute" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: PluginCleanup[] = [];

  // Kick the server once per client connection so it can acquire the `paseo`
  // handle and flush any notices waiting in the wakeup outbox.
  void client.rpc(bootstrapRpc, {}).catch(() => undefined);

  cleanups.push(
    client.addWorkspacePanel({
      id: "experiments",
      title: "Experiments",
      icon: "FlaskConical",
      locations: ["workspace", "explorer"],
      Component: ExperimentsPanel,
    }),
  );

  cleanups.push(
    client.addWorkspaceRowBadgeItem({
      id: "experiments-active",
      title: "Active experiments",
      icon: "FlaskConical",
      Component: WorkspaceBadge,
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: RUN_TIMELINE_KIND,
      version: RUN_TIMELINE_VERSION,
      schema: RunTimelineCardDataSchema,
      Component: RunTimelineCard,
    }),
  );

  cleanups.push(registerComposerPills(client));
  cleanups.push(registerHeaderButtons(client));

  cleanups.push(client.addAttachmentSource(experimentRunAttachmentSource));

  cleanups.push(
    client.addSlashCommand({
      name: "exp",
      description: "Manage experiments, project mode, and active runs",
      argumentHint: "[open|status|on|off|auto|cancel <runId>|compute]",
      context: "agent",
      onSubmit: async ({ args, agent, workspace, openPanel, openScreen, rpc }) => {
        const openExperimentsView = () => {
          if (Platform.OS === "ios" || Platform.OS === "android") {
            openScreen({ screenId: "experiments", params: { workspaceId: workspace.id } });
            return;
          }
          openPanel("experiments");
        };
        const trimmed = args.trim();
        const [verb = "", ...rest] = trimmed.length > 0 ? trimmed.split(/\s+/) : [];

        if (verb === "compute") {
          openScreen({ screenId: "compute" });
          return;
        }

        if (verb === "on" || verb === "off" || verb === "auto" || verb === "enable" || verb === "disable") {
          const mode =
            verb === "enable" ? "on" : verb === "disable" ? "off" : (verb as "on" | "off" | "auto");
          try {
            await rpc(setProjectModeRpc, { projectRoot: agent.cwd, mode });
          } catch {
            // The panel surfaces the project mode state.
          }
          openExperimentsView();
          return;
        }

        if (verb === "cancel") {
          const runId = rest[0];
          if (runId) {
            const reason = rest.slice(1).join(" ").trim();
            try {
              await rpc(cancelRunRpc, {
                runId,
                reason: reason.length > 0 ? reason : undefined,
                agentId: agent.id,
              });
            } catch {
              // The panel surfaces the run state and any cancellation error.
            }
          }
          openExperimentsView();
          return;
        }

        if (verb === "status") {
          try {
            await rpc(agentSummaryRpc, { agentId: agent.id });
          } catch {
            // Open the panel regardless; it renders its own error state.
          }
          openExperimentsView();
          return;
        }

        openExperimentsView();
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-experiments",
      context: "workspace",
      title: "Open experiments panel",
      icon: "FlaskConical",
      keywords: ["experiments", "runs", "slurm", "orx"],
      onSelect: ({ openPanel }) => {
        openPanel("experiments");
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-compute",
      context: "global",
      title: "Open experiment compute",
      icon: "Cpu",
      keywords: ["compute", "slurm", "ssh", "orx", "experiments"],
      onSelect: ({ openScreen }) => {
        openScreen({ screenId: "compute" });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-experiments-settings",
      context: "global",
      title: "Experiments settings",
      icon: "SlidersHorizontal",
      onSelect: ({ openSettings }) => {
        openSettings("paseo-experiments");
      },
    }),
  );

  cleanups.push(
    client.addScreen({
      id: "experiments",
      title: "Experiments",
      Component: ExperimentsScreen,
    }),
  );

  cleanups.push(
    client.addScreen({
      id: "compute",
      title: "Compute",
      Component: ComputeScreen,
    }),
  );

  cleanups.push(
    client.addSidebarFooterItem({
      id: "experiments",
      title: "Experiments",
      Component: ExperimentsSidebarItem,
    }),
  );

  cleanups.push(
    client.addSidebarFooterItem({
      id: "compute",
      title: "Compute",
      Component: ComputeSidebarItem,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "paseo-experiments",
      title: "Experiments",
      icon: "FlaskConical",
      Component: SettingsScreen,
    }),
  );

  return () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        void Promise.resolve(cleanup()).catch(() => undefined);
      } catch {
        // Cleanup is best effort; one failure must not block the rest.
      }
    }
    cleanups.length = 0;
  };
}
