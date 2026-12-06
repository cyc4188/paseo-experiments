import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";

/**
 * Registers a compact Experiments button in every active workspace's header so
 * users can reach Experiments with one tap on both mobile and desktop.
 */
export function registerHeaderButtons(client: PluginClientContext): () => void {
  const buttons = new Map<string, PluginButtonRegistration>();
  let disposed = false;
  let listUnsubscribe: (() => void) | null = null;
  let releaseList: null | (() => unknown) = null;

  const openExperiments = (workspaceId: string) => {
    if (Platform.OS === "ios" || Platform.OS === "android") {
      client.openScreen({ screenId: "experiments", params: { workspaceId } });
      return;
    }
    client.openPanel("experiments", { workspaceId });
  };

  const ensureButton = (workspaceId: string) => {
    if (!workspaceId || buttons.has(workspaceId)) return;
    const registration = client.addHeaderButton({
      id: `experiments-header-${workspaceId}`,
      workspaceId,
      button: {
        title: "Experiments",
        icon: "FlaskConical",
        visible: true,
        behavior: {
          kind: "action",
          onPress: () => openExperiments(workspaceId),
        },
      },
    });
    buttons.set(workspaceId, registration);
  };

  const reconcile = (workspaceIds: readonly string[]) => {
    if (disposed) return;
    const seen = new Set<string>();
    for (const workspaceId of workspaceIds) {
      if (!workspaceId) continue;
      seen.add(workspaceId);
      ensureButton(workspaceId);
    }
    for (const workspaceId of Array.from(buttons.keys())) {
      if (seen.has(workspaceId)) continue;
      buttons.get(workspaceId)?.remove();
      buttons.delete(workspaceId);
    }
  };

  const loadWorkspaces = async () => {
    try {
      const result = await client.paseo.workspaces.list({
        subscribe: {},
      });
      if (disposed) {
        void result.subscription.release().catch(() => {});
        return;
      }
      releaseList = () => result.subscription.release();
      reconcile(result.entries.map((entry) => entry.id));
      listUnsubscribe = result.subscription.subscribe({
        snapshot: (snapshot) => {
          reconcile(snapshot.entries.map((entry) => entry.id));
        },
        update: () => {
          void client.paseo.workspaces
            .list()
            .then((current) => {
              if (disposed) return;
              reconcile(current.entries.map((entry) => entry.id));
            })
            .catch(() => {});
        },
        error: () => {},
      });
    } catch {
      // Optional enhancement: sidebar and slash command entries still open Experiments.
    }
  };

  void loadWorkspaces();

  return () => {
    if (disposed) return;
    disposed = true;
    if (listUnsubscribe) {
      listUnsubscribe();
      listUnsubscribe = null;
    }
    if (releaseList) {
      void Promise.resolve(releaseList()).catch(() => {});
      releaseList = null;
    }
    for (const button of buttons.values()) {
      button.remove();
    }
    buttons.clear();
  };
}
