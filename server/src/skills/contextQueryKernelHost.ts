import type { ProjectGraphQueryService } from "../utils/indexer/graph/projectGraphQuery";
import type { ProjectKnowledgeService } from "../utils/indexer/knowledge/contextBuilder";
import type { OpenProjectDescriptor } from "../utils/indexer/projectLifecycle";
import type { ProjectIndexingSnapshot, ProjectPipelineStatus } from "../utils/indexer/stageTypes";

export type RuntimeCaptureMode = "off" | "failures" | "all";

export interface ProjectBindingAccess {
  listProjects(): OpenProjectDescriptor[];
}

export interface ReadOnlyIndexAccess {
  getKnowledgeService(canonicalRoot: string): ProjectKnowledgeService;
  getProjectGraph(canonicalRoot: string): ProjectGraphQueryService;
}

export interface GenerationConsistencyAccess {
  getProjectPipelineStatus(canonicalRoot: string): ProjectPipelineStatus;
  getProjectIndexingSnapshot(canonicalRoot: string): ProjectIndexingSnapshot | null;
}

export interface SourceVerificationAccess {
  readonly strategy: "indexed-hash-and-reread";
  readonly sensitivePathFiltering: true;
}

export interface RuntimeEvidenceAccess {
  getConnectionSummary(projectIds: string[]): {
    agentConnected: boolean;
    connectedAgents: number;
    connectedViewers: number;
    retainedEvents: number;
    retainedBytes: number;
  };
  queryNetwork(projectIds: string[], options?: Record<string, unknown>): {
    totalMatched: number;
    returnedCount: number;
    items: Array<Record<string, unknown>>;
  };
  queryConsole(projectIds: string[], options?: Record<string, unknown>): {
    totalMatched: number;
    returnedCount: number;
    items: Array<Record<string, unknown>>;
  };
  queryErrors(projectIds: string[], options?: Record<string, unknown>): {
    totalMatched: number;
    returnedCount: number;
    items: Array<Record<string, unknown>>;
  };
  getCaptureMode(projectIds: string[]): RuntimeCaptureMode;
  setCaptureMode(projectIds: string[], mode: RuntimeCaptureMode): {
    mode: RuntimeCaptureMode;
    notifiedAgents: number;
  };
}

export interface ContextQueryKernelHost {
  readonly binding: ProjectBindingAccess;
  readonly index: ReadOnlyIndexAccess;
  readonly generation: GenerationConsistencyAccess;
  readonly sourceVerification: SourceVerificationAccess;
  readonly runtime?: RuntimeEvidenceAccess;
}
