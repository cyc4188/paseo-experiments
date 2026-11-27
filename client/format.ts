import type { PluginTheme } from "@getpaseo/plugin";
import type { ActiveCounts, RunContact, RunPhase } from "../shared/types";

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Compact run duration such as `12s`, `3m 18s`, or `1h 04m`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${padTwo(minutes)}m`;
  if (minutes > 0) return `${minutes}m ${padTwo(secs)}s`;
  return `${secs}s`;
}

/** Short relative time for a millisecond timestamp. */
export function formatRelativeTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) return "";
  const deltaMs = Date.now() - timestampMs;
  if (deltaMs < 5000) return "just now";
  const secs = Math.floor(deltaMs / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days <= 30) return `${days}d ago`;
  return new Date(timestampMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function trimNumber(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** Human friendly metric value with an optional unit. */
export function formatMetricValue(value: number, unit?: string | null): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  let text: string;
  if (abs >= 1_000_000_000) {
    text = `${trimNumber((value / 1_000_000_000).toFixed(2))}B`;
  } else if (abs >= 1_000_000) {
    text = `${trimNumber((value / 1_000_000).toFixed(2))}M`;
  } else if (abs >= 10_000) {
    text = `${trimNumber((value / 1000).toFixed(1))}k`;
  } else if (Number.isInteger(value)) {
    text = String(value);
  } else if (abs >= 100) {
    text = value.toFixed(0);
  } else if (abs >= 1) {
    text = trimNumber(value.toFixed(2));
  } else if (abs >= 0.001) {
    text = trimNumber(value.toFixed(3));
  } else if (abs === 0) {
    text = "0";
  } else {
    text = value.toExponential(1);
  }
  const cleanUnit = unit?.trim();
  if (!cleanUnit) return text;
  if (cleanUnit === "%" || cleanUnit === "°") return `${text}${cleanUnit}`;
  return `${text} ${cleanUnit}`;
}

/** Phase is the run's own lifecycle; cancel intent is shown separately. */
export function phaseLabel(phase: RunPhase, cancelling?: boolean): string {
  if (cancelling && phase !== "done" && phase !== "failed" && phase !== "cancelled" && phase !== "lost") {
    return "Cancelling";
  }
  switch (phase) {
    case "submitting":
      return "Submitting";
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "lost":
      return "Lost";
  }
}

export function phaseColor(phase: RunPhase, theme: PluginTheme, cancelling?: boolean): string {
  if (cancelling && phase !== "done" && phase !== "failed" && phase !== "cancelled" && phase !== "lost") {
    return theme.colors.statusWarning;
  }
  switch (phase) {
    case "submitting":
    case "starting":
      return theme.colors.statusWarning;
    case "running":
      return theme.colors.accent;
    case "done":
      return theme.colors.statusSuccess;
    case "failed":
    case "lost":
      return theme.colors.statusDanger;
    case "cancelled":
      return theme.colors.foregroundMuted;
  }
}

/** Contact health is orthogonal to phase; null means there is nothing to warn about. */
export function contactLabel(contact: RunContact): string | null {
  switch (contact.type) {
    case "live":
      return null;
    case "unreachable":
      return "SSH unreachable";
    case "needs_auth":
      return "Needs SSH auth";
    case "unreconciled":
      return "Out of sync";
    case "stopping":
      return "Stopping";
  }
}

export function contactColor(contact: RunContact, theme: PluginTheme): string {
  switch (contact.type) {
    case "live":
      return theme.colors.foregroundMuted;
    case "unreachable":
      return theme.colors.statusDanger;
    case "needs_auth":
    case "unreconciled":
      return theme.colors.statusWarning;
    case "stopping":
      return theme.colors.statusWarning;
  }
}

/** Shared pill/badge wording, e.g. `2 running · 1 flag` or `3 exps`. */
export function formatActiveCounts(counts: ActiveCounts): string {
  const parts: string[] = [];
  if (counts.running > 0) {
    parts.push(`${counts.running} running`);
  }
  if (counts.flagged > 0) {
    parts.push(`${counts.flagged} flag${counts.flagged === 1 ? "" : "s"}`);
  }
  if (parts.length === 0) {
    const total = Math.max(counts.total, 0);
    if (total === 0) return "No experiments";
    parts.push(`${total} exp${total === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}
