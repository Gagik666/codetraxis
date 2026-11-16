import { useState, useCallback, useEffect, useRef } from "react";
import type { DebugEvent } from "../../../../redux/debugSlice/types";
import type {
  NetTab,
  ResponseView,
  NetworkItemUIState,
  TimelineExpansionController,
} from "../utils/types";

export const MAX_EXPANDED_JSON_PATHS_PER_SECTION = 500;

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_UI_STATE_MAP: ReadonlyMap<string, NetworkItemUIState> = new Map();

/**
 * Encodes a JSON node key sequence into a collision-free canonical path string.
 * Distinguishes numeric array indexes from string object keys (including keys with dots/brackets).
 */
export function encodeJsonPath(keys: readonly (string | number)[]): string {
  if (keys.length === 0) return "$";
  let path = "$";
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    path += typeof key === "number" ? `[${key}]` : `.${JSON.stringify(key)}`;
  }
  return path;
}

/**
 * Returns a new Set without stale IDs when at least one tracked ID is no longer valid,
 * or returns `prev` untouched to preserve reference equality and avoid redundant re-renders.
 */
export function pruneExpandedIds(
  prev: ReadonlySet<string>,
  validIds: ReadonlySet<string>
): ReadonlySet<string> {
  if (prev.size === 0) return prev;
  if (validIds.size === 0) return EMPTY_ID_SET;

  let changed = false;
  for (const id of prev) {
    if (!validIds.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;

  const next = new Set<string>();
  for (const id of prev) {
    if (validIds.has(id)) {
      next.add(id);
    }
  }
  return next.size === 0 ? EMPTY_ID_SET : next;
}

/**
 * Returns a new Map without stale event entries when at least one tracked ID was removed,
 * or returns `prev` untouched if every tracked UI entry is still present in `validIds`.
 */
export function pruneUiStateById(
  prev: ReadonlyMap<string, NetworkItemUIState>,
  validIds: ReadonlySet<string>
): ReadonlyMap<string, NetworkItemUIState> {
  if (prev.size === 0) return prev;
  if (validIds.size === 0) return EMPTY_UI_STATE_MAP;

  let changed = false;
  for (const id of prev.keys()) {
    if (!validIds.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;

  const next = new Map<string, NetworkItemUIState>();
  for (const [id, state] of prev.entries()) {
    if (validIds.has(id)) {
      next.set(id, state);
    }
  }
  return next.size === 0 ? EMPTY_UI_STATE_MAP : next;
}

export function updateJsonPathsInUiState(
  prevState: NetworkItemUIState | undefined,
  section: string,
  path: string,
  expanded: boolean
): NetworkItemUIState | undefined {
  const prevSections = prevState?.expandedJsonPathsBySection;
  const prevPaths = prevSections?.[section];

  if (expanded) {
    if (prevPaths && prevPaths.includes(path)) {
      return prevState;
    }
    const base = prevPaths ? prevPaths.slice() : [];
    base.push(path);
    if (base.length > MAX_EXPANDED_JSON_PATHS_PER_SECTION) {
      base.shift();
    }
    return {
      ...prevState,
      expandedJsonPathsBySection: {
        ...prevSections,
        [section]: base,
      },
    };
  }

  if (!prevPaths || !prevPaths.includes(path)) {
    return prevState;
  }

  const filtered = prevPaths.filter((p) => p !== path);
  if (filtered.length === 0) {
    if (!prevSections) return prevState;
    const nextSections: Record<string, readonly string[]> = { ...prevSections };
    delete nextSections[section];
    const hasRemainingSections = Object.keys(nextSections).length > 0;
    if (!hasRemainingSections && !prevState?.activeTab && !prevState?.responseView) {
      return undefined;
    }
    return {
      ...prevState,
      expandedJsonPathsBySection: hasRemainingSections ? nextSections : undefined,
    };
  }

  return {
    ...prevState,
    expandedJsonPathsBySection: {
      ...prevSections,
      [section]: filtered,
    },
  };
}

export interface UseTimelineExpansionStateOptions {
  events: readonly DebugEvent[];
  projectId?: string | null;
  enabled?: boolean;
}

/**
 * Owns independent per-event timeline expansion and inspection state (open rows,
 * active Network tabs, HTML preview toggle, and expanded nested JSON paths).
 * Mounted at a stable parent (e.g. Home) so state survives virtualization and view navigation.
 */
export function useTimelineExpansionState({
  events,
  projectId = null,
  enabled = true,
}: UseTimelineExpansionStateOptions): TimelineExpansionController {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(EMPTY_ID_SET);
  const [uiStateById, setUiStateById] =
    useState<ReadonlyMap<string, NetworkItemUIState>>(EMPTY_UI_STATE_MAP);

  const prevProjectIdRef = useRef<string | null>(projectId ?? null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const expandedIdsRef = useRef(expandedIds);
  const uiStateByIdRef = useRef(uiStateById);

  useEffect(() => {
    expandedIdsRef.current = expandedIds;
    uiStateByIdRef.current = uiStateById;
  }, [expandedIds, uiStateById]);

  const scheduleReset = useCallback((resetFn: () => void) => {
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    clearTimerRef.current = setTimeout(() => {
      clearTimerRef.current = null;
      resetFn();
    }, 0);
  }, []);

  // Isolate UI state by projectId: clear when switching from one project to another.
  useEffect(() => {
    if (!enabled) return;
    const normalized = projectId ?? null;
    const prev = prevProjectIdRef.current;

    if (prev !== null && normalized !== prev) {
      prevProjectIdRef.current = normalized;
      scheduleReset(() => {
        setExpandedIds(EMPTY_ID_SET);
        setUiStateById(EMPTY_UI_STATE_MAP);
      });
      return;
    }

    if (prev === null && normalized !== null) {
      prevProjectIdRef.current = normalized;
    }
  }, [enabled, projectId, scheduleReset]);

  // Prune IDs evicted past MAX_EVENTS or cleared via Clear/clearEvents.
  useEffect(() => {
    if (!enabled) return;
    if (expandedIdsRef.current.size === 0 && uiStateByIdRef.current.size === 0) {
      return;
    }

    const validIds = new Set<string>();
    for (let i = 0; i < events.length; i++) {
      validIds.add(events[i].id);
    }

    const nextExpanded = pruneExpandedIds(expandedIdsRef.current, validIds);
    const nextUi = pruneUiStateById(uiStateByIdRef.current, validIds);

    if (nextExpanded === expandedIdsRef.current && nextUi === uiStateByIdRef.current) {
      return;
    }

    scheduleReset(() => {
      if (nextExpanded !== expandedIdsRef.current) {
        setExpandedIds((prev) => pruneExpandedIds(prev, validIds));
      }
      if (nextUi !== uiStateByIdRef.current) {
        setUiStateById((prev) => pruneUiStateById(prev, validIds));
      }
    });
  }, [enabled, events, scheduleReset]);

  // Release pending micro-timers and UI collections on unmount (e.g. Home unmount).
  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, []);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next.size === 0 ? EMPTY_ID_SET : next;
    });
  }, []);

  const setItemTab = useCallback((id: string, tab: NetTab) => {
    setUiStateById((prev) => {
      const current = prev.get(id);
      if ((current?.activeTab ?? "response") === tab) {
        return prev;
      }
      const next = new Map(prev);
      next.set(id, {
        ...current,
        activeTab: tab,
      });
      return next;
    });
  }, []);

  const setItemResponseView = useCallback((id: string, view: ResponseView) => {
    setUiStateById((prev) => {
      const current = prev.get(id);
      if ((current?.responseView ?? "code") === view) {
        return prev;
      }
      const next = new Map(prev);
      next.set(id, {
        ...current,
        responseView: view,
      });
      return next;
    });
  }, []);

  const toggleJsonPath = useCallback(
    (id: string, section: string, path: string, expanded: boolean) => {
      setUiStateById((prev) => {
        const current = prev.get(id);
        const updated = updateJsonPathsInUiState(current, section, path, expanded);
        if (updated === current) {
          return prev;
        }
        const next = new Map(prev);
        if (updated === undefined) {
          next.delete(id);
        } else {
          next.set(id, updated);
        }
        return next.size === 0 ? EMPTY_UI_STATE_MAP : next;
      });
    },
    []
  );

  const removeEventState = useCallback((id: string) => {
    setExpandedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next.size === 0 ? EMPTY_ID_SET : next;
    });
    setUiStateById((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next.size === 0 ? EMPTY_UI_STATE_MAP : next;
    });
  }, []);

  const clearAll = useCallback(() => {
    setExpandedIds(EMPTY_ID_SET);
    setUiStateById(EMPTY_UI_STATE_MAP);
  }, []);

  return {
    expandedIds,
    uiStateById,
    toggleExpanded,
    setItemTab,
    setItemResponseView,
    toggleJsonPath,
    removeEventState,
    clearAll,
  };
}
