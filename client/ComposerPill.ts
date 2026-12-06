import type { PaseoAgent } from "@getpaseo/client";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { agentSummaryRpc, runsEventsSubscription } from "../shared/contracts";
import { formatActiveCounts } from "./format";

interface PillState {
  readonly workspaceId: string;
  readonly registration: PluginButtonRegistration;
}

/**
 * Per-agent composer pills. The pill is added once per live agent and only becomes
 * visible while the plugin reports at least one experiment for that agent.
 */
export function registerComposerPills(client: PluginClientContext): () => void {
  const controller = new AbortController();
  const pills = new Map<string, PillState>();
  const revisions = new Map<string, number>();
  let disposed = false;
  let listUnsubscribe: (() => void) | null = null;
  let releaseList: null | (() => unknown) = null;

  const hidePill = (agentId: string) => {
    pills.get(agentId)?.registration.update({ visible: false });
  };

  const refreshAgent = async (agentId: string) => {
    const pill = pills.get(agentId);
    if (!pill || disposed) return;
    const revision = (revisions.get(agentId) ?? 0) + 1;
    revisions.set(agentId, revision);
    try {
      const summary = await client.rpc(agentSummaryRpc, { agentId });
      if (disposed || revisions.get(agentId) !== revision) return;
      const counts = summary.counts;
      if (counts.running > 0 || counts.flagged > 0) {
        const label = formatActiveCounts(counts);
        pill.registration.update({ title: label, label, visible: true });
      } else {
        hidePill(agentId);
      }
    } catch {
      // Keep the last known presentation; the runs event stream retries on the next change.
    }
  };

  const refreshAll = () => {
    for (const agentId of pills.keys()) {
      void refreshAgent(agentId);
    }
  };

  const ensurePill = (agent: PaseoAgent) => {
    const workspaceId = agent.workspaceId;
    if (!workspaceId || agent.status === "closed") return;
    if (pills.has(agent.id)) return;
    const registration = client.addComposerPill({
      id: `experiments-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "Experiments",
        label: "Experiments",
        icon: "FlaskConical",
        visible: false,
        behavior: {
          kind: "action",
          onPress: () => {
            if (Platform.OS === "ios" || Platform.OS === "android") {
              client.openScreen({ screenId: "experiments", params: { workspaceId } });
              return;
            }
            client.openPanel("experiments", { workspaceId, agentId: agent.id });
          },
        },
      },
    });
    pills.set(agent.id, { workspaceId, registration });
  };

  const reconcile = (agents: PaseoAgent[]) => {
    if (disposed) return;
    const seen: string[] = [];
    for (const agent of agents) {
      if (!agent.workspaceId || agent.status === "closed") continue;
      seen.push(agent.id);
      ensurePill(agent);
    }
    for (const agentId of Array.from(pills.keys())) {
      if (seen.includes(agentId)) continue;
      pills.get(agentId)?.registration.remove();
      pills.delete(agentId);
      revisions.delete(agentId);
    }
    refreshAll();
  };

  const runsHandle = client.subscribe(runsEventsSubscription, {}, () => {
    if (disposed) return;
    // A run may be subscribed by several agents via exp_wake, not only its
    // launcher, so refresh every known pill instead of short-circuiting.
    refreshAll();
  });

  const loadAgents = async () => {
    try {
      const result = await client.paseo.agents.list({
        subscribe: {},
        signal: controller.signal,
      });
      if (disposed) {
        void result.subscription.release().catch(() => {});
        return;
      }
      releaseList = () => result.subscription.release();
      reconcile(result.entries.map((entry) => entry.agent));
      listUnsubscribe = result.subscription.subscribe({
        snapshot: (snapshot) => {
          reconcile(snapshot.entries.map((entry) => entry.agent));
        },
        update: () => {
          void client.paseo.agents
            .list({ signal: controller.signal })
            .then((current) => {
              if (disposed) return;
              reconcile(current.entries.map((entry) => entry.agent));
            })
            .catch(() => {});
        },
        error: () => {},
      });
    } catch {
      // The agents list is optional for pill presence; runs events still refresh known pills.
    }
  };

  void loadAgents();

  return () => {
    if (disposed) return;
    disposed = true;
    controller.abort();
    if (listUnsubscribe) {
      listUnsubscribe();
      listUnsubscribe = null;
    }
    if (releaseList) {
      void Promise.resolve(releaseList()).catch(() => {});
      releaseList = null;
    }
    void runsHandle.release().catch(() => {});
    for (const pill of pills.values()) {
      pill.registration.remove();
    }
    pills.clear();
    revisions.clear();
  };
}
