import { useCallback, useEffect, useMemo, useState } from "react";
import {
  editorApi,
  type EditorDescriptor,
  type EditorDetectionSource,
  type SupportedEditorId,
} from "../axios/editor/editorApi";

const STORAGE_KEY = "codetraxis.externalEditorId";

function readStoredEditorChoice(): SupportedEditorId | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? (raw as SupportedEditorId) : null;
  } catch {
    return null;
  }
}

function writeStoredEditorChoice(editorId: SupportedEditorId): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, editorId);
    }
  } catch {
    // Ignore storage quota / private-browsing failures
  }
}

function extractEditorErrorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const resp = (err as { response?: { data?: { error?: { message?: string } } } }).response;
    const apiMsg = resp?.data?.error?.message;
    if (apiMsg) return apiMsg;
  }
  return err instanceof Error ? err.message : "Failed to open file in external code editor.";
}

export interface EditorFeedback {
  ok: boolean;
  message: string;
}

export function useExternalEditor() {
  const [availableEditors, setAvailableEditors] = useState<EditorDescriptor[]>([]);
  const [detectedOriginEditorId, setDetectedOriginEditorId] = useState<SupportedEditorId | null>(null);
  const [detectionSource, setDetectionSource] = useState<EditorDetectionSource>("none");
  const [fallbackEditorId, setFallbackEditorId] = useState<SupportedEditorId | null>(null);
  const [savedChoice, setSavedChoice] = useState<SupportedEditorId | null>(() => readStoredEditorChoice());
  const [opening, setOpening] = useState(false);
  const [feedback, setFeedback] = useState<EditorFeedback | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    editorApi
      .listAvailableEditors(ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted && res && Array.isArray(res.editors)) {
          setAvailableEditors(res.editors);
          setDetectedOriginEditorId(res.detectedOriginEditorId ?? res.preferredEditorId ?? null);
          setDetectionSource(res.detectionSource ?? (res.preferredEditorId ? "ide_session" : "none"));
          setFallbackEditorId(res.fallbackEditorId ?? null);
        }
      })
      .catch(() => {
        // Editor detection is optional while backend starts up
      });
    editorApi.preloadSessionToken(ctrl.signal).catch(() => {
      // Token will be fetched on demand when opening if preload raced startup
    });
    return () => ctrl.abort();
  }, []);

  const installedEditors = useMemo(
    () => (Array.isArray(availableEditors) ? availableEditors.filter((e) => e.available) : []),
    [availableEditors]
  );

  const activeEditorId = useMemo<SupportedEditorId | undefined>(() => {
    if (savedChoice && installedEditors.some((e) => e.id === savedChoice)) {
      return savedChoice;
    }
    if (detectedOriginEditorId && installedEditors.some((e) => e.id === detectedOriginEditorId)) {
      return detectedOriginEditorId;
    }
    if (fallbackEditorId && installedEditors.some((e) => e.id === fallbackEditorId)) {
      return fallbackEditorId;
    }
    return installedEditors[0]?.id;
  }, [savedChoice, installedEditors, detectedOriginEditorId, fallbackEditorId]);

  const selectEditor = useCallback((editorId: SupportedEditorId) => {
    setSavedChoice(editorId);
    writeStoredEditorChoice(editorId);
    setFeedback(null);
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  const openInEditor = useCallback(
    async (params: {
      projectId?: string | null;
      relativePath: string;
      line?: number;
      column?: number;
      editorId?: SupportedEditorId;
    }) => {
      setOpening(true);
      setFeedback(null);
      try {
        const res = await editorApi.openInEditor({
          ...params,
          editorId: params.editorId ?? activeEditorId,
        });
        setFeedback({
          ok: true,
          message: `Opened in ${res.editorLabel} (L${res.line}:C${res.column})`,
        });
        return res;
      } catch (err) {
        setFeedback({
          ok: false,
          message: extractEditorErrorMessage(err),
        });
        return null;
      } finally {
        setOpening(false);
      }
    },
    [activeEditorId]
  );

  return {
    availableEditors,
    installedEditors,
    preferredEditorId: detectedOriginEditorId,
    detectedOriginEditorId,
    detectionSource,
    fallbackEditorId,
    activeEditorId,
    selectEditor,
    opening,
    feedback,
    clearFeedback,
    openInEditor,
  };
}
