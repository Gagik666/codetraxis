import type { StageStatus } from "../../native/codetraxisCore";

export type { StageStatus };

export type StandardStageId =
  | "project_discovery"
  | "file_classification"
  | "source_parsing"
  | "symbol_extraction"
  | "dependency_resolution"
  | "relationship_index";

export type WorkloadKind = "io" | "cpu" | "mixed";

export interface ResourceProfile {
  workloadKind: WorkloadKind;
  estimatedMemoryBytes?: number;
  maxBatchSize?: number;
  maxConcurrentStorageOps?: number;
}

export interface ChangeEventInput {
  kind: "add" | "addDir" | "change" | "unlink" | "unlinkDir" | "rename" | "rescan";
  path: string;
  oldPath?: string;
  isDir?: boolean;
  contentHash?: string | null;
  revision?: number;
}

export interface InvalidationScope {
  fullReset: boolean;
  affectedPaths: string[];
  reasons: string[];
  renames?: Array<{ oldPath: string; newPath: string }>;
}

export interface InvalidationDecision {
  invalidate: boolean;
  reason?: string;
  fullReset?: boolean;
  affectedPaths?: string[];
  renames?: Array<{ oldPath: string; newPath: string }>;
}

export interface StageChangeContext {
  projectId: string;
  canonicalRoot: string;
  change: ChangeEventInput;
}

/**
 * Declarative + programmatic invalidation rules owned by each individual stage.
 * Keeps stage-specific rules out of the central scheduler.
 */
export interface StageInvalidationPolicy {
  /** Invalidate when .gitignore rules are modified. */
  invalidateOnGitignore?: boolean;
  /** Invalidate when a full tree rescan is triggered. */
  invalidateOnRescan?: boolean;
  /** Exact relative filenames or basenames (e.g. ["package.json", "tsconfig.json"]). */
  watchedFiles?: string[];
  /** Lowercase extensions without leading dot (e.g. ["ts", "tsx", "js", "jsx"]). */
  watchedExtensions?: string[];
  /** Path prefixes (e.g. ["src/", "server/"]). */
  watchedPrefixes?: string[];
  /** Invalidate on any filesystem entry addition/removal/rename. */
  invalidateOnTreeStructureChange?: boolean;
  /** Optional custom predicate for stage-specific invalidation decisions. */
  matchesChange?: (ctx: StageChangeContext) => InvalidationDecision | boolean;
}

export interface UpstreamStageOutput {
  stageId: string;
  stageVersion: number;
  outputRevision: number;
  inputFingerprint: string;
  checkpointMeta: string | null;
}

export interface StageFingerprintContext {
  projectId: string;
  canonicalRoot: string;
  inputRevision: number;
  upstreamOutputs: ReadonlyMap<string, UpstreamStageOutput>;
  relevantFileHashes: ReadonlyMap<string, string | null>;
  invalidationScope: Readonly<InvalidationScope>;
}

export interface StageProgressReport {
  processed?: number;
  total?: number;
  processedItems?: number;
  totalItems?: number | null;
  createdItems?: number;
  updatedItems?: number;
  deletedItems?: number;
  reusedItems?: number;
  skippedItems?: number;
  failedItems?: number;
  warningsCount?: number;
  phase?: string;
  message?: string;
  checkpointMeta?: string;
}

export type ProjectIndexingOverallStatus =
  | "initializing"
  | "indexing"
  | "ready"
  | "updating"
  | "partially_ready"
  | "stale"
  | "failed"
  | "stopped";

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
  status: StageStatus;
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
  kind: "file_syntax_error" | "skipped_oversized" | "unsupported_file" | "unresolved_dependency" | "stale_index" | "stage_cancelled";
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

export interface StageResourceBudget {
  workloadKind: WorkloadKind;
  estimatedMemoryBytes: number;
  maxBatchSize: number;
  maxConcurrentStorageOps: number;
}

export interface StageStorageFacade {
  getFileByPath(relativePath: string): Promise<import("../../native/codetraxisCore").StoredFileRecord | null>;
  getFilesByPaths(relativePaths: string[]): Promise<import("../../native/codetraxisCore").FilesBatchLookupResult>;
  getFilesByDirectory(
    parentDir: string,
    options?: import("../../native/codetraxisCore").FileQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredFileRecord[]>;
  getFilesByExtension(
    extension: string,
    options?: import("../../native/codetraxisCore").FileQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredFileRecord[]>;
  upsertFilesBatch(
    files: import("../../native/codetraxisCore").FileUpsertInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  deleteFilesBatch(
    relativePaths: string[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  deleteFilesByPrefix(
    prefixes: string[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  pruneFilesBeforeRevision(minRevision: number): Promise<number>;
  renameStoredFile(
    oldRelativePath: string,
    newRelativePath: string,
    newFileName: string,
    newParentDir: string,
    newExtension: string,
    lastObservedRevision: number
  ): Promise<import("../../native/codetraxisCore").StoredFileRecord | null>;
  listFilesCursor(
    options?: import("../../native/codetraxisCore").FileCursorOptions
  ): Promise<import("../../native/codetraxisCore").StoredFileRecord[]>;
  listFilesByPrefixCursor(
    options: import("../../native/codetraxisCore").FilePrefixCursorOptions
  ): Promise<import("../../native/codetraxisCore").StoredFileRecord[]>;
  getDirectoryEntryStats(
    parentDir: string
  ): Promise<import("../../native/codetraxisCore").DirectoryEntryStats>;
  getLanguageCounts(): Promise<import("../../native/codetraxisCore").LanguageCount[]>;
  listExternalPackagesCursor(afterPackageName?: string, limit?: number): Promise<string[]>;
  upsertClassificationsBatch(
    records: import("../../native/codetraxisCore").FileClassificationInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  getClassificationsByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").StoredClassificationRecord[]>;
  listClassifications(
    options?: import("../../native/codetraxisCore").ClassificationQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredClassificationRecord[]>;
  deleteClassificationsByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  listParseCandidatesCursor(
    options?: import("../../native/codetraxisCore").ParseCandidateCursorOptions
  ): Promise<import("../../native/codetraxisCore").ParseCandidateRecord[]>;
  upsertParseResultsBatch(
    records: import("../../native/codetraxisCore").ParseResultInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  getParseResultsByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").StoredParseResultRecord[]>;
  listParseResults(
    options?: import("../../native/codetraxisCore").ParseResultQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredParseResultRecord[]>;
  getAstArtifactByFileId(
    fileId: number
  ): Promise<import("../../native/codetraxisCore").StoredAstArtifactRecord | null>;
  deleteParseResultsByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  listSymbolCandidatesCursor(
    options?: import("../../native/codetraxisCore").SymbolCandidateCursorOptions
  ): Promise<import("../../native/codetraxisCore").SymbolCandidateRecord[]>;
  replaceFileSymbolsBatch(
    bundles: import("../../native/codetraxisCore").FileSymbolBundleInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  deleteSymbolsByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  getSymbolsByFileId(
    fileId: number,
    options?: import("../../native/codetraxisCore").SymbolPageOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord[]>;
  getSymbolById(
    symbolId: string
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord | null>;
  findSymbolsByName(
    options: import("../../native/codetraxisCore").SymbolSearchOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord[]>;
  listSymbolsByKind(
    options: import("../../native/codetraxisCore").SymbolKindQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord[]>;
  listExportedSymbols(
    options?: import("../../native/codetraxisCore").ExportedSymbolQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord[]>;
  getChildSymbols(
    parentSymbolId: string,
    options?: import("../../native/codetraxisCore").SymbolPageOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord[]>;
  getParentSymbol(
    symbolId: string
  ): Promise<import("../../native/codetraxisCore").StoredSymbolRecord | null>;
  getImportsByFileId(
    fileId: number,
    options?: import("../../native/codetraxisCore").SymbolPageOptions
  ): Promise<import("../../native/codetraxisCore").StoredModuleImportRecord[]>;
  getExportsByFileId(
    fileId: number,
    options?: import("../../native/codetraxisCore").SymbolPageOptions
  ): Promise<import("../../native/codetraxisCore").StoredModuleExportRecord[]>;
  listDependencyCandidatesCursor(
    options?: import("../../native/codetraxisCore").DependencyCandidateCursorOptions
  ): Promise<import("../../native/codetraxisCore").DependencyCandidateRecord[]>;
  replaceFileDependenciesBatch(
    bundles: import("../../native/codetraxisCore").FileDependencyBundleInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  deleteDependenciesByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  getDependencyConfigState(): Promise<
    import("../../native/codetraxisCore").DependencyConfigStateRecord | null
  >;
  saveDependencyConfigState(
    configFingerprint: string,
    resolutionMode: string,
    configJson: string,
    diagnosticsJson?: string | null
  ): Promise<import("../../native/codetraxisCore").DependencyConfigStateRecord>;
  getFileDependencies(
    fileId: number,
    options?: import("../../native/codetraxisCore").DependencyQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredDependencyRecord[]>;
  getFileDependents(
    targetFileId: number,
    options?: import("../../native/codetraxisCore").DependencyQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredDependencyRecord[]>;
  listDependenciesByStatus(
    options?: import("../../native/codetraxisCore").DependencyQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredDependencyRecord[]>;
  getDependencyCounts(
    fileId?: number | null
  ): Promise<import("../../native/codetraxisCore").DependencyCounts>;
  findImportersByCandidatePaths(
    paths: string[],
    limit?: number,
    afterImporterFileId?: number
  ): Promise<number[]>;
  findImportersByTargetFileIds(
    targetFileIds: number[],
    limit?: number,
    afterImporterFileId?: number
  ): Promise<number[]>;
  getGraphNode(
    nodeId: string
  ): Promise<import("../../native/codetraxisCore").GraphNode | null>;
  getGraphNodeByEntity(
    entityType: import("../../native/codetraxisCore").GraphNodeType,
    entityId: string
  ): Promise<import("../../native/codetraxisCore").GraphNode | null>;
  getGraphEdges(
    nodeId: string,
    options?: import("../../native/codetraxisCore").GraphEdgeQueryOptions
  ): Promise<import("../../native/codetraxisCore").GraphEdge[]>;
  getGraphNeighborhood(
    options: import("../../native/codetraxisCore").GraphNeighborhoodOptions
  ): Promise<import("../../native/codetraxisCore").GraphNeighborhoodResult>;
  findGraphPath(
    options: import("../../native/codetraxisCore").GraphPathOptions
  ): Promise<import("../../native/codetraxisCore").GraphPathResult>;
  getGraphStats(): Promise<import("../../native/codetraxisCore").GraphStatsResult>;
  listIsolatedFiles(
    options?: import("../../native/codetraxisCore").GraphQueryFilterOptions
  ): Promise<import("../../native/codetraxisCore").GraphNode[]>;
  listHighDegreeNodes(
    options?: import("../../native/codetraxisCore").GraphQueryFilterOptions
  ): Promise<import("../../native/codetraxisCore").GraphNodeDegreeRecord[]>;
  getSymbolsInFile(
    fileId: number,
    limit?: number,
    offset?: number
  ): Promise<import("../../native/codetraxisCore").GraphNode[]>;
  getFilesRelatedToSymbol(
    symbolId: string,
    limit?: number
  ): Promise<import("../../native/codetraxisCore").GraphRelatedFileRecord[]>;
  listUnresolvedDependenciesGraph(
    options?: import("../../native/codetraxisCore").GraphQueryFilterOptions
  ): Promise<import("../../native/codetraxisCore").GraphUnresolvedDependencyRecord[]>;
  listGraphStateCandidatesCursor(
    afterFileId?: number,
    limit?: number
  ): Promise<number[]>;
  syncGraphFileStatesBatch(
    fileIds: number[],
    graphVersion: number
  ): Promise<import("../../native/codetraxisCore").GraphSyncBatchResult>;
  verifyProjectGraph(
    expectedGraphVersion: number
  ): Promise<import("../../native/codetraxisCore").GraphVerificationResult>;
  upsertKnowledgeUnitsBatch(
    replaceFileIds: number[],
    units: import("../../native/codetraxisCore").KnowledgeUnitInput[]
  ): Promise<import("../../native/codetraxisCore").BatchUpsertResult>;
  deleteKnowledgeUnitsByIds(
    unitIds: string[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  pruneStaleKnowledgeUnits(
    currentVersion: number,
    validNonFileUnitIds?: string[]
  ): Promise<import("../../native/codetraxisCore").BatchDeleteResult>;
  getKnowledgeUnit(
    unitId: string
  ): Promise<import("../../native/codetraxisCore").StoredKnowledgeUnitRecord | null>;
  getKnowledgeUnitsByEntity(
    entityType: string,
    entityId: string
  ): Promise<import("../../native/codetraxisCore").StoredKnowledgeUnitRecord[]>;
  listKnowledgeUnitsCursor(
    unitType?: string,
    afterUnitId?: number | string,
    limit?: number
  ): Promise<import("../../native/codetraxisCore").StoredKnowledgeUnitRecord[]>;
  searchKnowledgeUnits(
    options: import("../../native/codetraxisCore").KnowledgeSearchOptions
  ): Promise<import("../../native/codetraxisCore").KnowledgeSearchHit[]>;
  getKnowledgeIndexStats(): Promise<
    import("../../native/codetraxisCore").KnowledgeIndexStats
  >;
  replaceFileReferencesBatch(
    bundles: import("../../native/codetraxisCore").FileReferenceBundleInput[]
  ): Promise<import("../../native/codetraxisCore").ReferenceBatchReplaceResult>;
  deleteReferencesByFileIds(
    fileIds: number[]
  ): Promise<import("../../native/codetraxisCore").ReferenceDeleteResult>;
  getReferenceIndexFile(
    fileId: number
  ): Promise<import("../../native/codetraxisCore").ReferenceIndexFileRecord | null>;
  listReferenceIndexFiles(
    indexStatus?: "needs_indexing" | "indexed" | "stale" | "failed",
    afterFileId?: number,
    limit?: number
  ): Promise<import("../../native/codetraxisCore").ReferenceIndexFileRecord[]>;
  queryOutgoingReferences(
    fileId: number,
    options?: import("../../native/codetraxisCore").ReferenceQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolReferenceRecord[]>;
  queryIncomingReferencesBySymbol(
    targetSymbolId: string,
    options?: import("../../native/codetraxisCore").ReferenceQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolReferenceRecord[]>;
  queryIncomingReferencesByFile(
    targetFileId: number,
    options?: import("../../native/codetraxisCore").ReferenceQueryOptions
  ): Promise<import("../../native/codetraxisCore").StoredSymbolReferenceRecord[]>;
}

export interface IndexStageContext {
  projectId: string;
  runtimeProjectId?: string;
  canonicalRoot: string;
  inputRevision: number;
  inputFingerprint: string;
  previousOutputRevision: number;
  previousCheckpointMeta: string | null;
  invalidationScope: InvalidationScope;
  upstreamOutputs: ReadonlyMap<string, UpstreamStageOutput>;
  signal: AbortSignal;
  resourceBudget: StageResourceBudget;
  reportProgress(progress: StageProgressReport): void;
  storage: StageStorageFacade;
}

export interface IndexStageResult {
  outputRevision: number;
  checkpointMeta?: string | null;
  metrics?: Record<string, number>;
}

export interface IndexStage {
  readonly id: string;
  readonly version: number;
  readonly dependencies: string[];
  readonly priority: number;
  readonly resourceProfile?: ResourceProfile;
  readonly invalidationPolicy?: StageInvalidationPolicy;
  computeFingerprintInput?(
    context: StageFingerprintContext
  ): Promise<Record<string, unknown> | string> | Record<string, unknown> | string;
  execute(context: IndexStageContext): Promise<IndexStageResult>;
}

export interface ProjectStageDiagnostic {
  stageId: string;
  version: number;
  status: StageStatus;
  inputRevision: number;
  inputFingerprint: string;
  outputRevision: number;
  retryCount: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
  updatedAtMs: number;
  lastError: string | null;
  invalidationReason: string | null;
  checkpointMeta: string | null;
  dependencies?: string[];
  transitioning?: boolean;
  publicationUncertain?: boolean;
}

export interface ProjectPipelineStatus {
  projectId: string;
  canonicalRoot: string;
  runtimeProjectId: string | null;
  currentRevision: number;
  paused: boolean;
  closing: boolean;
  publicationBlocked?: boolean;
  lastCompletedStage: string | null;
  pendingJobs: number;
  activeJobs: number;
  failedJobs: number;
  staleStages: number;
  totalExecutionMs: number;
  lastError: string | null;
  statusCounts: Record<StageStatus, number>;
  stages: Record<string, ProjectStageDiagnostic>;
}

export interface GlobalPipelineDiagnostics {
  activeProjects: number;
  pausedProjects: number;
  activeStageCount: number;
  activeCpuStageCount: number;
  activeIoStageCount: number;
  queuedStageCount: number;
  allocatedMemoryBytes: number;
  availableGlobalSlots: number;
  availableMemoryBytes: number;
  storageOperationsInProgress: number;
  rejectedJobs: number;
  deduplicatedJobs: number;
}

export interface StartProjectOptions {
  dataDir?: string;
  runtimeProjectId?: string;
  revision?: number;
  autoSchedule?: boolean;
  stageIds?: string[];
}

export interface InvalidateChangeOptions {
  revision?: number;
  autoSchedule?: boolean;
}

export interface ShutdownPipelineOptions {
  mode?: "drain" | "cancel";
  timeoutMs?: number;
}

export interface PlannedStageSpec {
  id: StandardStageId;
  dependencies: string[];
  priority: number;
  workloadKind: WorkloadKind;
}

/**
 * Canonical planned dependency topology documented for CodeTraxis Project Intelligence.
 * External filesystem snapshots come from existing CodeTraxis Tree/Scanner infrastructure.
 */
export const PLANNED_STAGE_TOPOLOGY: readonly PlannedStageSpec[] = [
  {
    id: "project_discovery",
    dependencies: [],
    priority: 100,
    workloadKind: "io",
  },
  {
    id: "file_classification",
    dependencies: ["project_discovery"],
    priority: 90,
    workloadKind: "mixed",
  },
  {
    id: "source_parsing",
    dependencies: ["file_classification"],
    priority: 80,
    workloadKind: "cpu",
  },
  {
    id: "symbol_extraction",
    dependencies: ["source_parsing"],
    priority: 70,
    workloadKind: "cpu",
  },
  {
    id: "dependency_resolution",
    dependencies: ["project_discovery", "source_parsing"],
    priority: 60,
    workloadKind: "mixed",
  },
  {
    id: "relationship_index",
    dependencies: ["symbol_extraction", "dependency_resolution"],
    priority: 50,
    workloadKind: "io",
  },
] as const;
