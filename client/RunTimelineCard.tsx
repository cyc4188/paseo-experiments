import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { cancelRunRpc } from "../shared/contracts";
import { isTerminalPhase, type RunTimelineCardData } from "../shared/types";
import {
  contactColor,
  contactLabel,
  formatDuration,
  formatMetricValue,
  phaseColor,
  phaseLabel,
} from "./format";

/**
 * Compact live projection of one experiment run inside the agent conversation.
 * The card is intentionally lightweight; full history lives in the Experiments panel.
 */
export function RunTimelineCard({
  theme,
  layout,
  item,
  agentId,
}: PluginTimelineItemProps<RunTimelineCardData>) {
  const data = item.data;
  const toast = useToast();
  const cancelRun = useRpc(cancelRunRpc);
  const [cancelling, setCancelling] = useState(false);

  const accent = phaseColor(data.phase, theme, data.cancelling || cancelling);
  const label = phaseLabel(data.phase, data.cancelling || cancelling);
  const contact = contactLabel(data.contact);
  const contactTint = contactColor(data.contact, theme);
  const terminal = isTerminalPhase(data.phase);
  const backendText = data.host
    ? `${data.backendLabel} · ${data.host}`
    : data.backendLabel || data.backendKind || "Local";
  const metrics = data.metrics.slice(0, 6);

  const handleOpenPanel = () => {
    if (!data.workspaceId) return;
    toast.show("Open Experiments from the workspace sidebar to view logs and metrics.", {
      variant: "info",
    });
  };

  const handleCancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await cancelRun({ runId: data.runId, agentId });
      toast.show("Cancellation requested.", { variant: "success" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to cancel this run.";
      toast.error(message);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        paddingHorizontal: layout.compact ? 10 : 14,
        paddingVertical: layout.compact ? 10 : 12,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Icon name="FlaskConical" size={16} color={theme.colors.accent} />
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: "600",
          }}
        >
          {data.experimentTitle}
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            borderColor: accent,
            borderWidth: 1,
            borderRadius: 999,
            paddingHorizontal: 7,
            paddingVertical: 2,
          }}
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: accent,
            }}
          />
          <Text style={{ color: accent, fontSize: 11, fontWeight: "600" }}>{label}</Text>
        </View>
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}
        >
          {backendText}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {formatDuration(data.durationSecs)}
        </Text>
        {data.exitCode !== null && data.exitCode !== undefined ? (
          <Text
            style={{
              color: data.exitCode === 0 ? theme.colors.statusSuccess : theme.colors.statusDanger,
              fontSize: 11,
            }}
          >
            exit {data.exitCode}
          </Text>
        ) : null}
      </View>

      {contact ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            borderColor: contactTint,
            borderWidth: 1,
            borderRadius: 8,
            backgroundColor: theme.colors.surface0,
            paddingHorizontal: 9,
            paddingVertical: 6,
          }}
        >
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: contactTint,
            }}
          />
          <Text style={{ color: contactTint, fontSize: 12, fontWeight: "600" }}>
            {contact}
          </Text>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}
          >
            Phase is tracked independently from connectivity.
          </Text>
        </View>
      ) : null}

      {data.waitingReason ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }} numberOfLines={2}>
          Waiting: {data.waitingReason}
        </Text>
      ) : null}

      {data.summary ? (
        <Text
          numberOfLines={layout.compact ? 1 : 2}
          style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
        >
          {data.summary}
        </Text>
      ) : null}

      <View
        style={{
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 7,
          paddingHorizontal: 8,
          paddingVertical: 5,
        }}
      >
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}
        >
          {data.command}
        </Text>
      </View>

      {metrics.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {metrics.map((metric, index) => (
            <View
              key={`${metric.key}-${index}`}
              style={{
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 999,
                backgroundColor: theme.colors.surface0,
                paddingHorizontal: 8,
                paddingVertical: 3,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                {metric.key}: {formatMetricValue(metric.value, metric.unit)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {data.openFlagsCount > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            alignSelf: "flex-start",
            borderColor: theme.colors.statusWarning,
            borderWidth: 1,
            borderRadius: 999,
            paddingHorizontal: 8,
            paddingVertical: 3,
          }}
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: theme.colors.statusWarning,
            }}
          />
          <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
            {data.openFlagsCount} open flag{data.openFlagsCount === 1 ? "" : "s"}
          </Text>
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {data.workspaceId ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open experiments panel"
            onPress={handleOpenPanel}
            style={{
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: 10,
              paddingVertical: 6,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Open panel</Text>
          </Pressable>
        ) : null}
        {!terminal && !data.cancelling ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel experiment run"
            disabled={cancelling}
            onPress={handleCancel}
            style={{
              borderColor: theme.colors.statusDanger,
              borderWidth: 1,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: 10,
              paddingVertical: 6,
              opacity: cancelling ? 0.6 : 1,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
              {cancelling ? "Stopping…" : "Stop"}
            </Text>
          </Pressable>
        ) : null}
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 10,
            alignSelf: "center",
            marginLeft: "auto",
          }}
        >
          {data.runId.slice(0, 10)}
        </Text>
      </View>
    </View>
  );
}
