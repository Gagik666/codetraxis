import axios from "axios";
import { smartAxios } from "../axios";

export type SupportedEditorId =
  | "cursor"
  | "vscode"
  | "windsurf"
  | "antigravity"
  | "zed"
  | "webstorm"
  | "subl";

export type EditorDetectionSource = "ide_session" | "env_config" | "none";

export type EditorSupportLevel =
  | "verified_cli"
  | "cli_unverified"
  | "app_only_unverified"
  | "unavailable";

export interface EditorDescriptor {
  id: SupportedEditorId;
  label: string;
  available: boolean;
  appInstalled: boolean;
  cliAvailable: boolean;
  fileOpenArgsSupported: boolean;
  guiLaunchVerified: boolean;
  supportLevel: EditorSupportLevel;
  isPreferred: boolean;
  executable: string | null;
  cliExecutable: string | null;
  appPath: string | null;
  note?: string;
}

export interface AvailableEditorsResponse {
  preferredEditorId: SupportedEditorId | null;
  detectedOriginEditorId: SupportedEditorId | null;
  detectionSource: EditorDetectionSource;
  fallbackEditorId: SupportedEditorId | null;
  editors: EditorDescriptor[];
}

export interface ExternalEditorOpenResponse {
  opened: boolean;
  editorId: SupportedEditorId;
  editorLabel: string;
  selectionReason: "explicit" | "detected_origin" | "fallback";
  relativePath: string;
  absolutePath: string;
  line: number;
  column: number;
}

interface EditorSessionCredential {
  token: string;
  expiresAtMs: number;
}

// Held strictly in memory — never persisted to Web Storage, URLs, or logs.
let cachedCredential: EditorSessionCredential | null = null;
let pendingTokenFetch: Promise<string> | null = null;

async function fetchSessionCredential(signal?: AbortSignal): Promise<string> {
  if (pendingTokenFetch) {
    return pendingTokenFetch;
  }
  pendingTokenFetch = (async () => {
    const res = await smartAxios.get<EditorSessionCredential>("/api/editor/session", {
      signal,
      headers: {
        "X-CodeTraxis-Client": "web-ui",
      },
    });
    cachedCredential = res.data;
    return res.data.token;
  })().finally(() => {
    pendingTokenFetch = null;
  });
  return pendingTokenFetch;
}

export async function ensureEditorBearerToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
  if (
    !forceRefresh &&
    cachedCredential &&
    cachedCredential.token &&
    Date.now() < cachedCredential.expiresAtMs - 5_000
  ) {
    return cachedCredential.token;
  }
  return fetchSessionCredential(signal);
}

export function clearCachedEditorCredential(): void {
  cachedCredential = null;
}

export const editorApi = {
  async listAvailableEditors(signal?: AbortSignal): Promise<AvailableEditorsResponse> {
    const res = await smartAxios.get<AvailableEditorsResponse>("/api/editor/available", { signal });
    return res.data;
  },

  async preloadSessionToken(signal?: AbortSignal): Promise<void> {
    await ensureEditorBearerToken(false, signal);
  },

  async openInEditor(params: {
    projectId?: string | null;
    relativePath: string;
    line?: number;
    column?: number;
    editorId?: SupportedEditorId;
  }): Promise<ExternalEditorOpenResponse> {
    const safeLine =
      typeof params.line === "number" && Number.isFinite(params.line)
        ? Math.max(1, Math.trunc(params.line))
        : undefined;
    const safeColumn =
      typeof params.column === "number" && Number.isFinite(params.column)
        ? Math.max(1, Math.trunc(params.column))
        : undefined;

    const payload = {
      projectId: params.projectId || undefined,
      relativePath: params.relativePath,
      line: safeLine,
      column: safeColumn,
      editorId: params.editorId,
    };

    const sendWithToken = async (token: string) => {
      const res = await smartAxios.post<ExternalEditorOpenResponse>("/api/editor/open", payload, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      return res.data;
    };

    const token = await ensureEditorBearerToken(false);
    try {
      return await sendWithToken(token);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        clearCachedEditorCredential();
        const refreshed = await ensureEditorBearerToken(true);
        return await sendWithToken(refreshed);
      }
      throw err;
    }
  },
};
