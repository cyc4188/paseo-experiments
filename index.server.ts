import type {
  PluginCleanup,
} from "@getpaseo/plugin";
import type {
  PluginServerContext,
} from "@getpaseo/plugin/server";

import {
  agentSummaryRpc,
  bootstrapRpc,
  cancelRunRpc,
  chooseFlagRpc,
  computeOverviewRpc,
  computeStatusRpc,
  configureComputeBackendRpc,
  createExperimentRpc,
  experimentsOverviewRpc,
  getComputeBackendRpc,
  getRunRpc,
  launchRunRpc,
  listExperimentsRpc,
  logStreamSubscription,
  manageSshHostRpc,
  projectModeRpc,
  readLogsRpc,
  retryHostRpc,
  runsEventsSubscription,
  searchRunsRpc,
  setComputeDefaultRpc,
  setProjectModeRpc,
  testComputeBackendRpc,
  workspaceSummaryRpc,
} from "./shared/contracts";
import {
  DEFAULT_EXPERIMENTS_SETTINGS,
  experimentsSettings,
  type ExperimentsSettings,
} from "./shared/settings";
import { OrxBackend } from "./server/orx-backend.ts";
import { OutboxDispatcher } from "./server/outbox.ts";
import { ExperimentsService } from "./server/service.ts";
import { ExperimentStore, resolveDefaultDbPath } from "./server/store.ts";
import {
  createExperimentTools,
} from "./server/tools.ts";

export default function contribute(server: PluginServerContext): PluginCleanup {
  const settingsHandle = server.registerSettings(experimentsSettings);

  let settings: ExperimentsSettings = { ...DEFAULT_EXPERIMENTS_SETTINGS };
  const getSettings = (): ExperimentsSettings => settings;

  const store = new ExperimentStore(resolveDefaultDbPath());
  const backend = new OrxBackend(getSettings);
  const outbox = new OutboxDispatcher({ store, getSettings });
  const service = new ExperimentsService({
    store,
    backend,
    outbox,
    getSettings,
  });

  const applySettings = (state: Awaited<ReturnType<typeof settingsHandle.read>>): void => {
    if (state.status !== "ready") return;
    const previousAutoWakeup = settings.autoWakeup;
    settings = state.values;
    if (!previousAutoWakeup && settings.autoWakeup) {
      void outbox.flushAllPending().catch(() => undefined);
    }
  };
  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    applySettings(state);
  });
  void settingsHandle
    .read()
    .then(applySettings)
    .catch(() => undefined)
    .finally(() => {
      service.resumeBackgroundTracking();
    });
  const agentTools = createExperimentTools(service);

  // -------------------------------------------------------------------------
  // RPC surface
  // -------------------------------------------------------------------------

  server.handle(bootstrapRpc, (input, context) =>
    service.bootstrap(context.paseo),
  );

  server.handle(listExperimentsRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.listExperiments(input);
  });

  server.handle(experimentsOverviewRpc, (_input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.getExperimentsOverview();
  });

  server.handle(createExperimentRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.createExperiment(input).then((experiment) => ({ experiment }));
  });

  server.handle(launchRunRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.launchRun(input).then((run) => ({ run }));
  });

  server.handle(cancelRunRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.cancelRun(input).then((run) => ({ run }));
  });

  server.handle(getRunRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.getRun(input.runId);
  });

  server.handle(readLogsRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.readLogs(input);
  });

  server.handle(chooseFlagRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.chooseFlag(input).then((run) => ({ run }));
  });

  server.handle(agentSummaryRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return store.getAgentSummary(input.agentId);
  });

  server.handle(workspaceSummaryRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return store.getWorkspaceSummary(input.workspaceId, input.projectRoot);
  });

  server.handle(projectModeRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.resolveProjectExperimentActivation(input.projectRoot);
  });

  server.handle(setProjectModeRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.setProjectMode(input.projectRoot, input.mode);
  });

  server.handle(computeStatusRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.getComputeStatus();
  });

  server.handle(retryHostRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.retryHost(input.alias).then((host) => ({ host }));
  });

  server.handle(computeOverviewRpc, (_input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.getComputeOverview();
  });

  server.handle(setComputeDefaultRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.setComputeDefault(input.backend, input.flavor);
  });

  server.handle(getComputeBackendRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service
      .getComputeBackend(input.backend)
      .then((detail) => ({ backend: input.backend, detail }));
  });

  server.handle(configureComputeBackendRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service
      .configureComputeBackend(input.backend, input.config)
      .then((detail) => ({ backend: input.backend, detail }));
  });

  server.handle(manageSshHostRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.manageSshHost(input);
  });

  server.handle(testComputeBackendRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.testComputeBackend(input.backend, {
      host: input.host,
      container: input.container,
      address: input.address,
    });
  });

  server.handle(searchRunsRpc, (input, context) => {
    outbox.attachPaseo(context.paseo);
    return service.searchAttachments(input.query);
  });

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  server.handle(logStreamSubscription, async (input, context) => {
    outbox.attachPaseo(context.paseo);
    await service.streamLogs(input.runId, input.fromByte, context.push, context.signal);
  });

  server.handle(runsEventsSubscription, async (input, context) => {
    outbox.attachPaseo(context.paseo);
    const remove = service.addRunsListener(input, (event) => {
      void context.push(event).catch(() => undefined);
    });
    context.signal.addEventListener("abort", remove, { once: true });

    try {
      const state = await service.listExperiments({
        scope: input.agentId
          ? "agent"
          : input.workspaceId
            ? "workspace"
            : input.projectRoot
              ? "project"
              : "workspace",
        workspaceId: input.workspaceId,
        projectRoot: input.projectRoot,
        agentId: input.agentId,
        includeArchived: false,
      });
      if (!context.signal.aborted) {
        await context.push({
          kind: "snapshot",
          activeCounts: state.activeCounts,
        }).catch(() => undefined);
      }
    } catch {
      // An unavailable scope is not a subscription failure: events still flow.
    }
  });

  // -------------------------------------------------------------------------
  // Lifecycle hooks
  // -------------------------------------------------------------------------

  const cleanups: Array<() => void> = [];
  cleanups.push(unsubscribeSettings);

  cleanups.push(
    server.addHook("agent.open.before", async (payload, context) => {
      outbox.attachPaseo(context.paseo);
      const { request } = payload;
      outbox.onAgentOpened(request.agentId, request.workspaceId);
      if (request.purpose !== "interactive" || !getSettings().injectAgentTools) {
        return;
      }
      const activation = await service.resolveProjectExperimentActivation(request.cwd);
      if (!activation.active) {
        return;
      }
      // Best-effort: register the repository in `orx` and import any existing
      // experiments/runs without blocking interactive agent launch.
      void Promise.race([
        service.ensureProjectRegistered(request.cwd),
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 1_500);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]).catch(() => undefined);
      const systemPrompt = await service.buildAgentSystemPrompt();
      const env =
        request.provider === "opencode"
          ? request.env
          : {
              ...request.env,
              PASEO_EXP_AGENT_ID: request.agentId,
              PASEO_EXP_WORKSPACE_ID: request.workspaceId ?? "",
              PASEO_EXP_DB_PATH: store.dbPath,
            };
      return {
        ...request,
        env,
        tools: [...request.tools, ...agentTools],
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          systemPrompt,
        ],
      };
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async (payload, context) => {
      outbox.attachPaseo(context.paseo);
      outbox.onTurnBefore(payload.agent.id, payload.agent.workspaceId);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async (payload, context) => {
      outbox.attachPaseo(context.paseo);
      await outbox.onTurnAfter(payload.agent.id, payload.outcome);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async (payload, context) => {
      outbox.attachPaseo(context.paseo);
      outbox.onAgentArchived(payload.agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async (payload, context) => {
      outbox.attachPaseo(context.paseo);
      outbox.onAgentClosed(payload.agent.id);
    }),
  );

  return async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch {
        // Cleanup must always reach service.dispose().
      }
    }
    await service.dispose();
  };
}
