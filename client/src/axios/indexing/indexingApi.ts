import { smartAxios } from "../axios";

export type ProjectIndexingOverallStatus =
  | "initializing"
  | "indexing"
  | "ready"
  | "updating"
  | "partially_ready"
  | "stale"
  | "failed"
  | "stopped";

export type IndexingStageStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "stale"
  | "blocked";

export type IndexingLifecycleEventType =
  | "indexing_snapshot"
  | "indexing_started"
  | "stage_started"
  | "stage_progress"
  | "stage_completed"
  | "stage_failed"
  | "stage_stale"
  | "indexing_updated"
  | "indexing_ready"
  | "indexing_failed"
  | "indexing_stopped";

export interface IndexingStageProgressCounters {
  processedItems: number;
  totalItems: number | null;
  createdItems: number;
  updatedItems: number;
  deletedItems: number;
  reusedItems: number;
  skippedItems: number;
  failedItems: number;
  warningsCount: number;
  progressPercent: number | null;
  phase: string | null;
  message: string | null;
}

export interface ProjectStageStatusSnapshot {
  stageId: string;
  displayName: string;
  order: number;
  version: number;
  status: IndexingStageStatus;
  isIncremental: boolean;
  reusedOnRestart: boolean;
  recoveredFromCrash: boolean;
  startedAtMs: number | null;
  updatedAtMs: number;
  completedAtMs: number | null;
  inputRevision: number;
  outputRevision: number;
  retryCount: number;
  progress: IndexingStageProgressCounters;
  errorSummary: string | null;
  invalidationReason: string | null;
}

export interface IndexingWarningItem {
  stageId: string;
  kind:
    | "file_syntax_error"
    | "skipped_oversized"
    | "unsupported_file"
    | "unresolved_dependency"
    | "stale_index"
    | "stage_cancelled";
  count: number;
  message: string;
}

export interface IndexingErrorItem {
  stageId: string;
  message: string;
  retryable: boolean;
}

export interface ProjectIndexingSnapshot {
  projectId: string;
  storageProjectId: string;
  projectName: string;
  overallStatus: ProjectIndexingOverallStatus;
  isInitialIndexing: boolean;
  reusedExistingIndex: boolean;
  recoveredFromInterruption: boolean;
  completedStages: number;
  totalStages: number;
  currentStageId: string | null;
  startedAt: number | null;
  updatedAt: number;
  readyAt: number | null;
  revision: number;
  eventSequence: number;
  stages: ProjectStageStatusSnapshot[];
  warnings: IndexingWarningItem[];
  errors: IndexingErrorItem[];
}

export interface IndexingLifecycleEvent {
  type: IndexingLifecycleEventType;
  projectId: string;
  storageProjectId: string;
  revision: number;
  eventSequence: number;
  timestamp: number;
  overallStatus: ProjectIndexingOverallStatus;
  isInitialIndexing: boolean;
  completedStages: number;
  totalStages: number;
  currentStageId: string | null;
  stage?: ProjectStageStatusSnapshot;
  snapshot?: ProjectIndexingSnapshot;
  message?: string;
}

export interface ActiveProjectsResponse {
  activeProjectId: string | null;
  projects: Array<{
    projectId: string;
    storageProjectId: string | null;
    runtimeProjectId: string | null;
    projectName: string;
  }>;
}

export const indexingApi = {
  async fetchActiveProjects(): Promise<ActiveProjectsResponse> {
    const res = await smartAxios.get<ActiveProjectsResponse>("/api/projects/active");
    return res.data;
  },

  async fetchStatus(projectId: string): Promise<ProjectIndexingSnapshot> {
    const res = await smartAxios.get<ProjectIndexingSnapshot>(
      `/api/projects/${encodeURIComponent(projectId)}/indexing/status`
    );
    return res.data;
  },

  async retryStage(projectId: string, stageId: string): Promise<ProjectIndexingSnapshot> {
    const res = await smartAxios.post<ProjectIndexingSnapshot>(
      `/api/projects/${encodeURIComponent(projectId)}/indexing/stages/${encodeURIComponent(stageId)}/retry`
    );
    return res.data;
  },
};
