import { smartAxios } from "../axios";
import { ensureEditorBearerToken } from "../editor/editorApi";

async function managementHeaders() {
  return { Authorization: `Bearer ${await ensureEditorBearerToken()}` };
}

export type SupportedSkillClient = "codex" | "claude" | "cursor" | "kiro" | "antigravity";

export interface InstallAgentResult {
  success: boolean;
  alreadyInstalled: boolean;
  entryFile?: string;
  agentFile?: string;
  error?: string;
}

export interface RemoveAgentResult {
  success: boolean;
  entryFile?: string;
  agentFile?: string;
  error?: string;
}

export interface AgentStatusResult {
  installed: boolean;
  entryFile?: string;
}

export interface SkillClientStatusInfo {
  client: SupportedSkillClient;
  relativeDirectory: string;
  directory: string;
  parentDetected: boolean;
  installed: boolean;
  customConflict: boolean;
  modifiedFiles: string[];
  customFiles: string[];
  skillVersion: string | null;
  skillSchemaVersion: number | null;
  projectId: string | null;
  verified: boolean;
  needsUpdate: boolean;
}

export interface McpStatus {
  state: "configured" | "verified" | "unavailable" | "conflict" | "reconnect";
  configured: boolean;
  probeVerified?: boolean;
  lastCall?: string;
  diagnostics?: boolean;
}

export interface AgentIntegrationsStatus {
  mcp?: McpStatus;
  projectId: string;
  skillName: string;
  localNavigationEnabled: boolean;
  runtimeAgent: {
    installed: boolean;
    entryFile?: string;
  };
  skills: {
    skillName: string;
    templateVersion: string;
    schemaVersion: number;
    projectRoot: string;
    clients: SkillClientStatusInfo[];
    runtime: {
      active: boolean;
      reachable: boolean;
      port: number | null;
      expired: boolean;
      projectIds: string[];
    };
  };
}

export interface InstallSkillsResult {
  mcp?: McpStatus;
  success: boolean;
  localNavigationEnabled?: boolean;
  requiresConfirmation?: boolean;
  conflicts?: Array<{ client: SupportedSkillClient; files: string[]; customConflict: boolean }>;
  installed?: Array<{
    client: SupportedSkillClient;
    targetDir: string;
    skillVersion: string;
    writtenFiles: string[];
    verification?: {
      discoverable: boolean;
      skillMdValid: boolean;
      projectBound: boolean;
      endpointPresent: boolean;
      issues: string[];
    };
  }>;
  runtimeApi?: {
    active: boolean;
    reachable: boolean;
    port: number | null;
  };
  error?: string;
}

export interface UninstallSkillsResult {
  success: boolean;
  requiresConfirmation?: boolean;
  modifiedByClient?: Array<{
    client: SupportedSkillClient;
    modifiedFiles: string[];
    customFiles: string[];
  }>;
  uninstalled?: Array<{
    client: SupportedSkillClient;
    targetDir: string;
    removedFiles: string[];
    preservedCustomFiles: string[];
    modifiedFilesDetected: string[];
    preservedModifiedFiles: string[];
  }>;
  error?: string;
}


export const agentApi = {
  install: async () =>
    smartAxios.post<InstallAgentResult>("/api/agent/install", undefined, { headers: await managementHeaders() }).then(r => r.data),

  uninstall: async () =>
    smartAxios.delete<RemoveAgentResult>("/api/agent/uninstall", { headers: await managementHeaders() }).then(r => r.data),

  status: () =>
    smartAxios.get<AgentStatusResult>("/api/agent/status").then(r => r.data),

  integrations: () =>
    smartAxios.get<AgentIntegrationsStatus>("/api/agent/integrations").then(r => r.data),

  installSkills: async (clients: SupportedSkillClient[] | "all", force = false, enableLocalNavigation = false, antigravityTransport?: "mcp" | "rest", diagnostics = false) =>
    smartAxios
      .post<InstallSkillsResult>("/api/agent/skills/install", { clients, force, enableLocalNavigation, antigravityTransport, diagnostics }, { headers: await managementHeaders() })
      .then(r => r.data),

  disconnectLocalNavigation: async () =>
    smartAxios.delete<{ success: boolean }>("/api/agent/skills/local-navigation", { headers: await managementHeaders() }).then(r => r.data),

  uninstallSkills: async (
    clients: SupportedSkillClient[] | "all",
    options: { force?: boolean; preserveModified?: boolean } = {}
  ) =>
    smartAxios
      .delete<UninstallSkillsResult>("/api/agent/skills/uninstall", {
        data: { clients, ...options },
        headers: await managementHeaders(),
      })
      .then(r => r.data),
};
