import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { runsEventsSubscription, workspaceSummaryRpc } from "../shared/contracts";
import { formatActiveCounts } from "./format";

/**
 * Small sidebar badge that stays out of the row when the workspace has no active runs
 * and no open flags.
 */
export function WorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    id: snapshot.id,
    root: snapshot.projectRootPath,
  }));
  const queryClient = useQueryClient();
  const summary = useRpc(workspaceSummaryRpc);
  const projectRoot = workspace?.root;

  const { data } = useQuery({
    queryKey: ["experiments", "workspaceSummary", workspaceId, projectRoot ?? null],
    queryFn: () => summary({ workspaceId, projectRoot }),
    enabled: workspace !== null,
    staleTime: 10_000,
  });

  useSubscription(runsEventsSubscription, { workspaceId }, () => {
    void queryClient.invalidateQueries({
      queryKey: ["experiments", "workspaceSummary", workspaceId],
    });
  });

  const counts = data?.counts;
  if (!counts || (counts.running === 0 && counts.flagged === 0)) {
    return null;
  }

  return (
    <WorkspaceRowBadge
      icon="FlaskConical"
      label={formatActiveCounts(counts)}
      tone={counts.flagged > 0 ? "warning" : "info"}
    />
  );
}
