import { useEffect, useRef } from "react";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../redux/Store";
import { getAppTreeThunk } from "../redux/treeSlice/asyncthunk";
import { getFileContentThunk } from "../redux/fileSlice/asyncthunk";
import { useAppSelector } from "./redux/useRedux";
import { selectFile } from "../redux/fileSlice/FileSlice";
import {
  applyTreePatch,
  setTreeResync,
  selectTreeRevision,
} from "../redux/treeSlice/TreeSlice";
import type {
  TreePatchMessage,
  TreeResyncMessage,
} from "../axios/tree/treeModel";

type ProjectEvent =
  | { type: "connected"; projectId?: string; revision?: number }
  | { type: "tree_changed" }
  | { type: "file_changed"; path: string }
  | TreePatchMessage
  | TreeResyncMessage;

const RECONNECT_MS = 3000;

function getWatcherWsUrl(): string {
  if (typeof window === "undefined") {
    return "ws://localhost:3333/ws";
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host || "localhost:3333";
  return `${protocol}//${host}/ws`;
}

export const useProjectWatcher = () => {
  const dispatch = useDispatch<AppDispatch>();
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selectedFile = useAppSelector(selectFile);
  const selectedFileRef = useRef(selectedFile);
  selectedFileRef.current = selectedFile;

  const currentRevision = useAppSelector(selectTreeRevision);
  const revisionRef = useRef(currentRevision);
  revisionRef.current = currentRevision;

  useEffect(() => {
    const connect = () => {
      const ws = new WebSocket(getWatcherWsUrl());
      wsRef.current = ws;

      ws.onopen = () => {
        console.log("🔌 WebSocket connected");
        if (reconnectTimer.current) {
          clearTimeout(reconnectTimer.current);
          reconnectTimer.current = null;
        }
      };

      ws.onmessage = (event) => {
        try {
          const data: ProjectEvent = JSON.parse(event.data as string);

          if (data.type === "connected") {
            console.log("✅ Watcher ready", data.projectId ? `(project: ${data.projectId}, rev: ${data.revision})` : "");
          } else if (data.type === "tree_patch") {
            // Incremental patch update without fetching full tree
            if (revisionRef.current === 0 || data.baseRevision === revisionRef.current) {
              dispatch(applyTreePatch(data));
            } else {
              console.warn(
                `[Watcher] Revision gap: expected base ${revisionRef.current}, received ${data.baseRevision}. Refetching full tree.`
              );
              dispatch(getAppTreeThunk());
            }
          } else if (data.type === "tree_resync") {
            dispatch(setTreeResync(data));
          } else if (data.type === "tree_changed") {
            console.log("🌳 Tree changed (fallback) — refetching...");
            dispatch(getAppTreeThunk());
          } else if (data.type === "file_changed") {
            console.log(`📝 File changed: ${data.path}`);
            if (selectedFileRef.current?.path === data.path) {
              console.log(`🔄 Reloading open file: ${data.path}`);
              dispatch(getFileContentThunk(data.path));
            }
          }
        } catch (err) {
          console.error("WebSocket parse error:", err);
        }
      };

      ws.onclose = () => {
        console.warn(`⚠️ WebSocket disconnected — reconnecting in ${RECONNECT_MS}ms...`);
        reconnectTimer.current = setTimeout(connect, RECONNECT_MS);
      };

      ws.onerror = (err) => {
        console.error("❌ WebSocket error:", err);
        ws.close();
      };
    };

    connect();

    return () => {
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      wsRef.current?.close();
    };
  }, [dispatch]);
};
