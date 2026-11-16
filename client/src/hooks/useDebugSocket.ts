import { useEffect, useRef, useState } from "react";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../redux/Store";
import {
  addEventsBatch,
  setConnectionStatus,
  recordStreamGap,
  setDisconnectReason,
} from "../redux/debugSlice/DebugSlice";
import type {
  DebugEvent,
  StreamGapSummary,
} from "../redux/debugSlice/types";
import { smartAxios } from "../axios/axios";

const REDUX_EVENT_TYPES = new Set<string>([
  "redux.action",
  "redux.state_diff",
  "redux.snapshot",
]);

function isSuppressedReduxType(eventType: unknown): boolean {
  return typeof eventType === "string" && REDUX_EVENT_TYPES.has(eventType);
}

const LEGACY_FLUSH_MS = 16;
const LEGACY_MAX_BUFFER = 50;

export interface StreamGapMessage {
  kind: "protocol_control";
  action: "stream_gap";
  reason: "slow_viewer";
  droppedFrames: number;
  droppedEvents: number;
  droppedBytes: number;
  firstDroppedSequence?: number | null;
  lastDroppedSequence?: number | null;
  timestamp: number;
}

export type ParsedDebugMessage =
  | { kind: "control" }
  | { kind: "gap"; gap: StreamGapSummary }
  | { kind: "batch"; events: DebugEvent[] }
  | { kind: "legacy"; event: DebugEvent }
  | { kind: "ignored" }
  | { kind: "invalid" };

export function parseDebugMessage(raw: string): ParsedDebugMessage {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "invalid" };
    }

    if (parsed.kind === "protocol_control") {
      if (parsed.action === "stream_gap") {
        return {
          kind: "gap",
          gap: {
            droppedFrames: Number(parsed.droppedFrames || 0),
            droppedEvents: Number(parsed.droppedEvents || 0),
            droppedBytes: Number(parsed.droppedBytes || 0),
            firstDroppedSequence:
              parsed.firstDroppedSequence != null ? Number(parsed.firstDroppedSequence) : null,
            lastDroppedSequence:
              parsed.lastDroppedSequence != null ? Number(parsed.lastDroppedSequence) : null,
            timestamp: Number(parsed.timestamp || Date.now()),
          },
        };
      }
      return { kind: "control" };
    }

    if (parsed.kind === "event_batch") {
      if (parsed.protocolVersion !== 2 || !Array.isArray(parsed.events)) {
        return { kind: "invalid" };
      }
      const events = parsed.events.filter(
        (ev): ev is DebugEvent =>
          Boolean(
            ev &&
              typeof ev === "object" &&
              typeof (ev as Record<string, unknown>).id === "string" &&
              !isSuppressedReduxType((ev as Record<string, unknown>).type)
          ),
      );
      return { kind: "batch", events };
    }

    if (typeof parsed.id === "string" && typeof parsed.type === "string") {
      if (isSuppressedReduxType(parsed.type)) {
        return { kind: "ignored" };
      }
      return { kind: "legacy", event: parsed as unknown as DebugEvent };
    }

    return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Подключается к ws://host:port/debug?projectId=xyz и добавляет входящие события в Redux.
 * Поддерживает event_batch v2 и legacy одиночные события с ограниченной буферизацией.
 */
export const useDebugSocket = (enabled: boolean) => {
  const dispatch = useDispatch<AppDispatch>();
  const wsRef    = useRef<WebSocket | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const retryCountRef = useRef(0);

  // Fetch projectId from server once
  useEffect(() => {
    if (!enabled) return;

    smartAxios.get<{ projectId: string }>("/api/project-id")
      .then(res => setProjectId(res.data.projectId))
      .catch(() => {
        setTimeout(() => setProjectId(null), 3000);
      });
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !projectId) {
      dispatch(setConnectionStatus("disconnected"));
      return;
    }

    let disposed = false;
    let legacyBuffer: DebugEvent[] = [];
    let legacyTimer: ReturnType<typeof setTimeout> | null = null;

    const flushLegacyBuffer = () => {
      if (legacyTimer) {
        clearTimeout(legacyTimer);
        legacyTimer = null;
      }
      if (legacyBuffer.length === 0) return;
      const batch = legacyBuffer;
      legacyBuffer = [];
      dispatch(addEventsBatch(batch));
    };

    const scheduleLegacyFlush = () => {
      if (legacyTimer || disposed) return;
      legacyTimer = setTimeout(() => {
        legacyTimer = null;
        flushLegacyBuffer();
      }, LEGACY_FLUSH_MS);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flushLegacyBuffer();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    const connect = () => {
      if (disposed) return;
      const isReconnect = retryCountRef.current > 0;
      dispatch(setConnectionStatus(isReconnect ? "reconnecting" : "connecting"));

      const port = window.location.port || "3333";
      const url = `ws://${window.location.hostname}:${port}/debug?projectId=${projectId}`;
      const ws  = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        retryCountRef.current = 0;
        dispatch(setConnectionStatus("connected"));
        dispatch(setDisconnectReason(null));
        try {
          ws.send(
            JSON.stringify({
              kind: "protocol_control",
              action: "viewer_hello",
              protocolVersion: 2,
              capabilities: ["event_batch_v1"],
            }),
          );
        } catch { /* ignore */ }
      };

      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        const parsed = parseDebugMessage(e.data);
        if (parsed.kind === "control" || parsed.kind === "invalid" || parsed.kind === "ignored") {
          return;
        }
        if (parsed.kind === "gap") {
          dispatch(recordStreamGap(parsed.gap));
          return;
        }
        if (parsed.kind === "batch") {
          flushLegacyBuffer();
          if (parsed.events.length > 0) {
            dispatch(addEventsBatch(parsed.events));
          }
          return;
        }
        // Legacy individual event
        legacyBuffer.push(parsed.event);
        if (legacyBuffer.length >= LEGACY_MAX_BUFFER) {
          flushLegacyBuffer();
        } else {
          scheduleLegacyFlush();
        }
      };

      ws.onclose = (event: CloseEvent) => {
        flushLegacyBuffer();
        dispatch(setConnectionStatus("disconnected"));
        if (disposed) return;

        if (event.code === 1011 || event.reason === "slow_consumer") {
          dispatch(
            setDisconnectReason(
              "Disconnected: Client queue overflow (slow consumer). The connection was closed to prevent server memory growth."
            )
          );
          // Avoid aggressive reconnect loops when disconnected as slow consumer
          retryCountRef.current = Math.max(retryCountRef.current, 3);
          timerRef.current = setTimeout(connect, 10000);
          return;
        }

        retryCountRef.current++;
        const delay = Math.min(1000 * Math.pow(2, retryCountRef.current - 1), 10000);
        timerRef.current = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        dispatch(setConnectionStatus("disconnected"));
      };
    };

    connect();

    return () => {
      disposed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (legacyTimer) {
        clearTimeout(legacyTimer);
        legacyTimer = null;
      }
      legacyBuffer = [];
      wsRef.current?.close();
      if (timerRef.current) clearTimeout(timerRef.current);
      dispatch(setConnectionStatus("disconnected"));
      retryCountRef.current = 0;
    };
  }, [enabled, projectId, dispatch]);

  return projectId;
};
