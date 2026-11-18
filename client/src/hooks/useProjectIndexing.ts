import { useCallback, useEffect, useState } from "react";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../redux/Store";
import {
  indexingApi,
  type IndexingLifecycleEvent,
} from "../axios/indexing/indexingApi";
import {
  applyIndexingEvent,
  setIndexingConnectionStatus,
  setIndexingSnapshot,
  setSelectedIndexingProject,
} from "../redux/indexingSlice/IndexingSlice";

const RECONNECT_MS = 2000;
const PROGRESS_COALESCE_MS = 80;

const LIFECYCLE_EVENT_NAMES = [
  "indexing_snapshot",
  "indexing_started",
  "stage_started",
  "stage_progress",
  "stage_completed",
  "stage_failed",
  "stage_stale",
  "indexing_updated",
  "indexing_ready",
  "indexing_failed",
  "indexing_stopped",
] as const;

export const useProjectIndexing = (preferredProjectId: string | null) => {
  const dispatch = useDispatch<AppDispatch>();
  const [fetchedProjectId, setFetchedProjectId] = useState<string | null>(null);

  useEffect(() => {
    if (preferredProjectId) return;
    let active = true;
    indexingApi
      .fetchActiveProjects()
      .then((res) => {
        if (!active) return;
        if (res.activeProjectId) {
          setFetchedProjectId(res.activeProjectId);
        }
      })
      .catch(() => {
        // Server not reachable yet; caller may provide tree/debug projectId when ready.
      });

    return () => {
      active = false;
    };
  }, [preferredProjectId]);

  const resolvedProjectId = preferredProjectId ?? fetchedProjectId;

  useEffect(() => {
    if (!resolvedProjectId) {
      dispatch(setSelectedIndexingProject(null));
      return;
    }

    const projectId = resolvedProjectId;
    dispatch(setSelectedIndexingProject(projectId));
    dispatch(setIndexingConnectionStatus({ projectId, status: "connecting" }));

    let cancelled = false;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingProgressEvent: IndexingLifecycleEvent | null = null;
    let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushPendingProgress = () => {
      if (progressFlushTimer) {
        clearTimeout(progressFlushTimer);
        progressFlushTimer = null;
      }
      if (pendingProgressEvent && !cancelled) {
        dispatch(applyIndexingEvent(pendingProgressEvent));
        pendingProgressEvent = null;
      }
    };

    const loadAuthoritativeSnapshot = async () => {
      try {
        const snapshot = await indexingApi.fetchStatus(projectId);
        if (!cancelled) {
          flushPendingProgress();
          dispatch(setIndexingSnapshot(snapshot));
        }
      } catch {
        // SSE reconnect or subsequent poll will recover if server temporarily restarting.
      }
    };

    const connectSse = () => {
      if (cancelled) return;

      const url = `/api/projects/${encodeURIComponent(projectId)}/indexing/events`;
      const es = new EventSource(url);
      source = es;

      es.onopen = () => {
        if (cancelled) {
          es.close();
          return;
        }
        dispatch(setIndexingConnectionStatus({ projectId, status: "connected" }));
      };

      const onNamedEvent = (rawEvent: MessageEvent<string>) => {
        if (cancelled) return;
        try {
          const parsed = JSON.parse(rawEvent.data) as IndexingLifecycleEvent;
          if (parsed.projectId !== projectId && parsed.storageProjectId !== projectId) {
            return;
          }

          if (parsed.type === "stage_progress") {
            pendingProgressEvent = parsed;
            if (!progressFlushTimer) {
              progressFlushTimer = setTimeout(flushPendingProgress, PROGRESS_COALESCE_MS);
            }
            return;
          }

          flushPendingProgress();
          dispatch(applyIndexingEvent(parsed));

          // Reconcile full warnings/errors immediately on terminal state transitions.
          if (
            parsed.type === "stage_completed" ||
            parsed.type === "stage_failed" ||
            parsed.type === "indexing_ready" ||
            parsed.type === "indexing_failed"
          ) {
            void loadAuthoritativeSnapshot();
          }
        } catch {
          // ignore malformed SSE JSON frame
        }
      };

      for (const evName of LIFECYCLE_EVENT_NAMES) {
        es.addEventListener(evName, onNamedEvent as EventListener);
      }

      es.onerror = () => {
        if (cancelled) return;
        es.close();
        if (source === es) {
          source = null;
        }
        dispatch(setIndexingConnectionStatus({ projectId, status: "reconnecting" }));
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!cancelled) {
              void loadAuthoritativeSnapshot();
              connectSse();
            }
          }, RECONNECT_MS);
        }
      };
    };

    void loadAuthoritativeSnapshot();
    connectSse();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (progressFlushTimer) clearTimeout(progressFlushTimer);
      if (source) {
        source.close();
        source = null;
      }
    };
  }, [dispatch, resolvedProjectId]);

  const retryStage = useCallback(
    async (stageId: string) => {
      if (!resolvedProjectId) return;
      const updated = await indexingApi.retryStage(resolvedProjectId, stageId);
      dispatch(setIndexingSnapshot(updated));
    },
    [dispatch, resolvedProjectId]
  );

  return {
    projectId: resolvedProjectId,
    retryStage,
  };
};
