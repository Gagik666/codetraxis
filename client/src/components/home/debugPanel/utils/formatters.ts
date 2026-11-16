import type { ReduxEvent } from "../../../../redux/debugSlice/types";

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatDelta(ms: number): string {
  if (ms === 0) return "+0ms";
  if (ms < 1000) return `+${ms}ms`;
  return `+${(ms / 1000).toFixed(2)}s`;
}

export function getPathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
}

export function getReduxActionName(event: ReduxEvent): string | null {
  if (typeof event.actionType === "string" && event.actionType) {
    return event.actionType;
  }
  if (
    event.action &&
    typeof event.action === "object" &&
    typeof (event.action as { type?: unknown }).type === "string"
  ) {
    return (event.action as { type: string }).type;
  }
  return null;
}

function summarizeShallowValue(val: unknown): string {
  if (val === undefined) return "";
  if (val === null || typeof val === "boolean" || typeof val === "number") {
    return String(val);
  }
  if (typeof val === "string") {
    return val.length > 80 ? `${val.slice(0, 80)}…` : val;
  }
  if (Array.isArray(val)) {
    return `Array(${val.length})`;
  }
  if (typeof val === "object") {
    const keys = Object.keys(val as Record<string, unknown>);
    if (keys.length === 0) return "{}";
    const head = keys.slice(0, 4).join(", ");
    return keys.length > 4 ? `{${head}, +${keys.length - 4}}` : `{${head}}`;
  }
  return String(val);
}

/**
 * Computes a concise, bounded single-line preview for collapsed Redux timeline rows.
 * Inspects only shallow top-level metadata so large state trees never stringify on render.
 */
export function formatReduxPreview(event: ReduxEvent): string {
  const actionName = getReduxActionName(event);

  if (event.type === "redux.action") {
    const payload =
      event.payload !== undefined
        ? event.payload
        : event.action && typeof event.action === "object"
          ? (event.action as { payload?: unknown }).payload
          : undefined;
    const summaryPart = event.summary
      ? event.summary
      : payload !== undefined
        ? summarizeShallowValue(payload)
        : "";
    const combined = actionName
      ? summaryPart
        ? `${actionName} — ${summaryPart}`
        : actionName
      : summaryPart || "Redux Action";
    return combined.slice(0, 200);
  }

  if (event.type === "redux.state_diff") {
    const sliceNames =
      Array.isArray(event.changedSlices) && event.changedSlices.length > 0
        ? event.changedSlices.slice(0, 5)
        : event.diff && typeof event.diff === "object" && !Array.isArray(event.diff)
          ? Object.keys(event.diff as Record<string, unknown>).slice(0, 5)
          : [];
    const diffText =
      sliceNames.length > 0
        ? `[${sliceNames.join(", ")}]`
        : event.summary || "state updated";
    const combined = actionName ? `${actionName} ${diffText}` : diffText;
    return combined.slice(0, 200);
  }

  // redux.snapshot
  const target = event.snapshot !== undefined ? event.snapshot : event.state;
  const topKeys =
    target && typeof target === "object" && !Array.isArray(target)
      ? Object.keys(target as Record<string, unknown>).slice(0, 5)
      : [];
  const snapSummary =
    event.summary ||
    (topKeys.length > 0 ? `snapshot (${topKeys.join(", ")})` : "state snapshot");
  const combined = actionName ? `${actionName} — ${snapSummary}` : snapSummary;
  return combined.slice(0, 200);
}

function shallowValueContainsQuery(val: unknown, query: string): boolean {
  if (val == null) return false;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val).toLowerCase().includes(query);
  }
  if (Array.isArray(val)) {
    const limit = Math.min(val.length, 20);
    for (let i = 0; i < limit; i++) {
      const item = val[i];
      if (
        (typeof item === "string" || typeof item === "number" || typeof item === "boolean") &&
        String(item).toLowerCase().includes(query)
      ) {
        return true;
      }
    }
    return false;
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    const keys = Object.keys(rec);
    const limit = Math.min(keys.length, 25);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      if (k.toLowerCase().includes(query)) return true;
      const v = rec[k];
      if (
        (typeof v === "string" || typeof v === "number" || typeof v === "boolean") &&
        String(v).toLowerCase().includes(query)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Searches retained Redux events without deep-scanning large unrendered state trees.
 */
export function matchesReduxSearch(event: ReduxEvent, lowerQuery: string): boolean {
  if (event.type.toLowerCase().includes(lowerQuery)) return true;
  const actionName = getReduxActionName(event);
  if (actionName && actionName.toLowerCase().includes(lowerQuery)) return true;
  if (event.summary && event.summary.toLowerCase().includes(lowerQuery)) return true;
  if (event.storeId && event.storeId.toLowerCase().includes(lowerQuery)) return true;
  if (event.correlationId && event.correlationId.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  if (
    Array.isArray(event.changedSlices) &&
    event.changedSlices.some((s) => String(s).toLowerCase().includes(lowerQuery))
  ) {
    return true;
  }
  const payload =
    event.payload !== undefined
      ? event.payload
      : event.action && typeof event.action === "object"
        ? (event.action as { payload?: unknown }).payload
        : undefined;
  if (shallowValueContainsQuery(payload, lowerQuery)) return true;
  if (shallowValueContainsQuery(event.diff, lowerQuery)) return true;
  return shallowValueContainsQuery(
    event.snapshot !== undefined ? event.snapshot : event.state,
    lowerQuery,
  );
}
