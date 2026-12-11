import {
  checkpointProjectStorage,
  closeProjectStorage,
  deleteClassificationsByFileIds,
  deleteDependenciesByFileIds,
  deleteFilesBatch,
  deleteFilesByPrefix,
  deleteKnowledgeUnitsByIds,
  deleteParseResultsByFileIds,
  deleteReferencesByFileIds,
  deleteSymbolsByFileIds,
  findGraphPath,
  findImportersByCandidatePaths,
  findImportersByTargetFileIds,
  findSymbolsByName,
  getAstArtifactByFileId,
  getChildSymbols,
  getClassificationsByFileIds,
  getDependencyConfigState,
  getDependencyCounts,
  getDirectoryEntryStats,
  getExportsByFileId,
  getFileByPath,
  getFileDependencies,
  getFileDependents,
  getFilesByDirectory,
  getFilesByExtension,
  getFilesByPaths,
  getFilesRelatedToSymbol,
  getGraphEdges,
  getGraphNeighborhood,
  getGraphNode,
  getGraphNodeByEntity,
  getGraphStats,
  getImportsByFileId,
  getKnowledgeIndexStats,
  getKnowledgeUnit,
  getKnowledgeUnitsByEntity,
  getLanguageCounts,
  getParentSymbol,
  getParseResultsByFileIds,
  getReferenceIndexFile,
  getStageState,
  getSymbolById,
  getSymbolsByFileId,
  getSymbolsInFile,
  listClassifications,
  listDependenciesByStatus,
  listDependencyCandidatesCursor,
  listExportedSymbols,
  listFilesCursor,
  listFilesByPrefixCursor,
  listGraphStateCandidatesCursor,
  listHighDegreeNodes,
  listIsolatedFiles,
  listKnowledgeUnitsCursor,
  listExternalPackagesCursor,
  listParseCandidatesCursor,
  listParseResults,
  listReferenceIndexFiles,
  listStageStates,
  listSymbolCandidatesCursor,
  listSymbolsByKind,
  listUnresolvedDependenciesGraph,
  openProjectStorage,
  pruneFilesBeforeRevision,
  pruneStaleKnowledgeUnits,
  queryIncomingReferencesByFile,
  queryIncomingReferencesBySymbol,
  queryOutgoingReferences,
  renameStoredFile,
  replaceFileDependenciesBatch,
  replaceFileReferencesBatch,
  replaceFileSymbolsBatch,
  saveDependencyConfigState,
  searchKnowledgeUnits,
  syncGraphFileStatesBatch,
  updateStageState,
  updateStageStatesBatch,
  upsertClassificationsBatch,
  upsertFilesBatch,
  upsertKnowledgeUnitsBatch,
  upsertParseResultsBatch,
  verifyProjectGraph,
  verifyProjectStorage,
  type BatchDeleteResult,
  type BatchUpsertResult,
  type ClassificationQueryOptions,
  type DependencyCandidateCursorOptions,
  type DependencyCandidateRecord,
  type DependencyConfigStateRecord,
  type DependencyCounts,
  type DependencyQueryOptions,
  type ExportedSymbolQueryOptions,
  type FileClassificationInput,
  type FileCursorOptions,
  type FileDependencyBundleInput,
  type FileQueryOptions,
  type FileReferenceBundleInput,
  type FileSymbolBundleInput,
  type FileUpsertInput,
  type FilesBatchLookupResult,
  type GraphEdge,
  type GraphEdgeQueryOptions,
  type GraphNeighborhoodOptions,
  type GraphNeighborhoodResult,
  type GraphNode,
  type GraphNodeDegreeRecord,
  type GraphNodeType,
  type GraphPathOptions,
  type GraphPathResult,
  type GraphQueryFilterOptions,
  type GraphRelatedFileRecord,
  type GraphStatsResult,
  type GraphSyncBatchResult,
  type GraphUnresolvedDependencyRecord,
  type GraphVerificationResult,
  type KnowledgeIndexStats,
  type KnowledgeSearchHit,
  type KnowledgeSearchOptions,
  type KnowledgeUnitInput,
  type ParseCandidateCursorOptions,
  type ParseCandidateRecord,
  type ParseResultInput,
  type ParseResultQueryOptions,
  type ProjectStorageInfo,
  type ReferenceBatchReplaceResult,
  type ReferenceDeleteResult,
  type ReferenceIndexFileRecord,
  type ReferenceQueryOptions,
  type StageStateInput,
  type StageStateRecord,
  type StorageOpenOptions,
  type StorageStats,
  type StoredAstArtifactRecord,
  type StoredClassificationRecord,
  type StoredDependencyRecord,
  type StoredFileRecord,
  type StoredKnowledgeUnitRecord,
  type StoredModuleExportRecord,
  type StoredModuleImportRecord,
  type StoredParseResultRecord,
  type StoredSymbolRecord,
  type StoredSymbolReferenceRecord,
  type SymbolCandidateCursorOptions,
  type SymbolCandidateRecord,
  type SymbolKindQueryOptions,
  type SymbolPageOptions,
  type SymbolSearchOptions,
  getStorageStats,
} from "../../native/codetraxisCore";
import type { ResourceLimiter } from "./resourceLimiter";
import type { StageStorageFacade } from "./stageTypes";

const MAX_PERSISTED_ERROR_CHARS = 3_800;
const MAX_PERSISTED_CHECKPOINT_CHARS = 8_000;

function boundString(value: string | null | undefined, maxLen: number): string | null {
  if (value === undefined || value === null) return null;
  if (value.length <= maxLen) return value;
  return value.slice(0, Math.max(0, maxLen - 3)) + "...";
}

function normalizeStageInputForStorage(input: StageStateInput): StageStateInput {
  return {
    ...input,
    errorInfo: boundString(input.errorInfo, MAX_PERSISTED_ERROR_CHARS),
    invalidationReason: boundString(input.invalidationReason, 1024),
    checkpointMeta: boundString(input.checkpointMeta, MAX_PERSISTED_CHECKPOINT_CHARS),
  };
}

/**
 * Persistence adapter backed strictly by Phase 5.1 SQLite index_stage_state & files repositories.
 */
export class StageStateRepository {
  constructor(private readonly limiter: ResourceLimiter) {}

  public openProject(
    projectRoot: string,
    options?: StorageOpenOptions
  ): Promise<ProjectStorageInfo> {
    return this.limiter.withStorageSlot(() => openProjectStorage(projectRoot, options));
  }

  public closeProject(canonicalRoot: string): Promise<boolean> {
    return this.limiter.withStorageSlot(() => closeProjectStorage(canonicalRoot));
  }

  public getStageState(
    canonicalRoot: string,
    stageId: string
  ): Promise<StageStateRecord | null> {
    return this.limiter.withStorageSlot(() => getStageState(canonicalRoot, stageId));
  }

  public listStageStates(canonicalRoot: string): Promise<StageStateRecord[]> {
    return this.limiter.withStorageSlot(() => listStageStates(canonicalRoot));
  }

  public saveStageState(
    canonicalRoot: string,
    state: StageStateInput
  ): Promise<StageStateRecord> {
    const normalized = normalizeStageInputForStorage(state);
    return this.limiter.withStorageSlot(() =>
      updateStageState(canonicalRoot, normalized)
    );
  }

  public saveStageStatesBatch(
    canonicalRoot: string,
    states: StageStateInput[]
  ): Promise<StageStateRecord[]> {
    if (states.length === 0) return Promise.resolve([]);
    const normalized = states.map(normalizeStageInputForStorage);
    return this.limiter.withStorageSlot(() =>
      updateStageStatesBatch(canonicalRoot, normalized)
    );
  }

  public verifyProject(canonicalRoot: string) {
    return this.limiter.withStorageSlot(() => verifyProjectStorage(canonicalRoot));
  }

  public checkpointProject(
    canonicalRoot: string,
    mode?: "passive" | "full" | "restart" | "truncate"
  ) {
    return this.limiter.withStorageSlot(() => checkpointProjectStorage(canonicalRoot, mode));
  }

  public getStats(canonicalRoot: string): Promise<StorageStats> {
    return this.limiter.withStorageSlot(() => getStorageStats(canonicalRoot));
  }

  public getFilesByPaths(
    canonicalRoot: string,
    paths: string[]
  ): Promise<FilesBatchLookupResult> {
    if (paths.length === 0) {
      return Promise.resolve({
        records: [],
        missingPaths: [],
        cacheHits: 0,
        dbHits: 0,
      });
    }
    return this.limiter.withStorageSlot(() => getFilesByPaths(canonicalRoot, paths));
  }

  public getFilesByExtension(
    canonicalRoot: string,
    extension: string,
    options?: FileQueryOptions
  ): Promise<StoredFileRecord[]> {
    return this.limiter.withStorageSlot(() =>
      getFilesByExtension(canonicalRoot, extension, options)
    );
  }

  public createStageStorageFacade(canonicalRoot: string): StageStorageFacade {
    return {
      getFileByPath: (relativePath: string): Promise<StoredFileRecord | null> =>
        this.limiter.withStorageSlot(() => getFileByPath(canonicalRoot, relativePath)),
      getFilesByPaths: (relativePaths: string[]): Promise<FilesBatchLookupResult> =>
        this.getFilesByPaths(canonicalRoot, relativePaths),
      getFilesByDirectory: (
        parentDir: string,
        options?: FileQueryOptions
      ): Promise<StoredFileRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getFilesByDirectory(canonicalRoot, parentDir, options)
        ),
      getFilesByExtension: (
        extension: string,
        options?: FileQueryOptions
      ): Promise<StoredFileRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getFilesByExtension(canonicalRoot, extension, options)
        ),
      upsertFilesBatch: (files: FileUpsertInput[]): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() => upsertFilesBatch(canonicalRoot, files)),
      deleteFilesBatch: (relativePaths: string[]): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() => deleteFilesBatch(canonicalRoot, relativePaths)),
      deleteFilesByPrefix: (prefixes: string[]): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() => deleteFilesByPrefix(canonicalRoot, prefixes)),
      pruneFilesBeforeRevision: (minRevision: number): Promise<number> =>
        this.limiter.withStorageSlot(() =>
          pruneFilesBeforeRevision(canonicalRoot, minRevision)
        ),
      renameStoredFile: (
        oldRelativePath: string,
        newRelativePath: string,
        newFileName: string,
        newParentDir: string,
        newExtension: string,
        lastObservedRevision: number
      ): Promise<StoredFileRecord | null> =>
        this.limiter.withStorageSlot(() =>
          renameStoredFile(
            canonicalRoot,
            oldRelativePath,
            newRelativePath,
            newFileName,
            newParentDir,
            newExtension,
            lastObservedRevision
          )
        ),
      listFilesCursor: (options?: FileCursorOptions): Promise<StoredFileRecord[]> =>
        this.limiter.withStorageSlot(() => listFilesCursor(canonicalRoot, options)),
      listFilesByPrefixCursor: (options) =>
        this.limiter.withStorageSlot(() => listFilesByPrefixCursor(canonicalRoot, options)),
      getDirectoryEntryStats: (parentDir) =>
        this.limiter.withStorageSlot(() => getDirectoryEntryStats(canonicalRoot, parentDir)),
      getLanguageCounts: () =>
        this.limiter.withStorageSlot(() => getLanguageCounts(canonicalRoot)),
      listExternalPackagesCursor: (afterPackageName, limit) =>
        this.limiter.withStorageSlot(() =>
          listExternalPackagesCursor(canonicalRoot, afterPackageName, limit)
        ),
      upsertClassificationsBatch: (
        records: FileClassificationInput[]
      ): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() =>
          upsertClassificationsBatch(canonicalRoot, records)
        ),
      getClassificationsByFileIds: (
        fileIds: number[]
      ): Promise<StoredClassificationRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getClassificationsByFileIds(canonicalRoot, fileIds)
        ),
      listClassifications: (
        options?: ClassificationQueryOptions
      ): Promise<StoredClassificationRecord[]> =>
        this.limiter.withStorageSlot(() => listClassifications(canonicalRoot, options)),
      deleteClassificationsByFileIds: (fileIds: number[]): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteClassificationsByFileIds(canonicalRoot, fileIds)
        ),
      listParseCandidatesCursor: (
        options?: ParseCandidateCursorOptions
      ): Promise<ParseCandidateRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listParseCandidatesCursor(canonicalRoot, options)
        ),
      upsertParseResultsBatch: (
        records: ParseResultInput[]
      ): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() =>
          upsertParseResultsBatch(canonicalRoot, records)
        ),
      getParseResultsByFileIds: (
        fileIds: number[]
      ): Promise<StoredParseResultRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getParseResultsByFileIds(canonicalRoot, fileIds)
        ),
      listParseResults: (
        options?: ParseResultQueryOptions
      ): Promise<StoredParseResultRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listParseResults(canonicalRoot, options)
        ),
      getAstArtifactByFileId: (
        fileId: number
      ): Promise<StoredAstArtifactRecord | null> =>
        this.limiter.withStorageSlot(() =>
          getAstArtifactByFileId(canonicalRoot, fileId)
        ),
      deleteParseResultsByFileIds: (
        fileIds: number[]
      ): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteParseResultsByFileIds(canonicalRoot, fileIds)
        ),
      listSymbolCandidatesCursor: (
        options?: SymbolCandidateCursorOptions
      ): Promise<SymbolCandidateRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listSymbolCandidatesCursor(canonicalRoot, options)
        ),
      replaceFileSymbolsBatch: (
        bundles: FileSymbolBundleInput[]
      ): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() =>
          replaceFileSymbolsBatch(canonicalRoot, bundles)
        ),
      deleteSymbolsByFileIds: (
        fileIds: number[]
      ): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteSymbolsByFileIds(canonicalRoot, fileIds)
        ),
      getSymbolsByFileId: (
        fileId: number,
        options?: SymbolPageOptions
      ): Promise<StoredSymbolRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getSymbolsByFileId(canonicalRoot, fileId, options)
        ),
      getSymbolById: (
        symbolId: string
      ): Promise<StoredSymbolRecord | null> =>
        this.limiter.withStorageSlot(() =>
          getSymbolById(canonicalRoot, symbolId)
        ),
      findSymbolsByName: (
        options: SymbolSearchOptions
      ): Promise<StoredSymbolRecord[]> =>
        this.limiter.withStorageSlot(() =>
          findSymbolsByName(canonicalRoot, options)
        ),
      listSymbolsByKind: (
        options: SymbolKindQueryOptions
      ): Promise<StoredSymbolRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listSymbolsByKind(canonicalRoot, options)
        ),
      listExportedSymbols: (
        options?: ExportedSymbolQueryOptions
      ): Promise<StoredSymbolRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listExportedSymbols(canonicalRoot, options)
        ),
      getChildSymbols: (
        parentSymbolId: string,
        options?: SymbolPageOptions
      ): Promise<StoredSymbolRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getChildSymbols(canonicalRoot, parentSymbolId, options)
        ),
      getParentSymbol: (
        symbolId: string
      ): Promise<StoredSymbolRecord | null> =>
        this.limiter.withStorageSlot(() =>
          getParentSymbol(canonicalRoot, symbolId)
        ),
      getImportsByFileId: (
        fileId: number,
        options?: SymbolPageOptions
      ): Promise<StoredModuleImportRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getImportsByFileId(canonicalRoot, fileId, options)
        ),
      getExportsByFileId: (
        fileId: number,
        options?: SymbolPageOptions
      ): Promise<StoredModuleExportRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getExportsByFileId(canonicalRoot, fileId, options)
        ),
      listDependencyCandidatesCursor: (
        options?: DependencyCandidateCursorOptions
      ): Promise<DependencyCandidateRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listDependencyCandidatesCursor(canonicalRoot, options)
        ),
      replaceFileDependenciesBatch: (
        bundles: FileDependencyBundleInput[]
      ): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() =>
          replaceFileDependenciesBatch(canonicalRoot, bundles)
        ),
      deleteDependenciesByFileIds: (
        fileIds: number[]
      ): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteDependenciesByFileIds(canonicalRoot, fileIds)
        ),
      getDependencyConfigState: (): Promise<DependencyConfigStateRecord | null> =>
        this.limiter.withStorageSlot(() => getDependencyConfigState(canonicalRoot)),
      saveDependencyConfigState: (
        configFingerprint: string,
        resolutionMode: string,
        configJson: string,
        diagnosticsJson?: string | null
      ): Promise<DependencyConfigStateRecord> =>
        this.limiter.withStorageSlot(() =>
          saveDependencyConfigState(
            canonicalRoot,
            configFingerprint,
            resolutionMode,
            configJson,
            diagnosticsJson
          )
        ),
      getFileDependencies: (
        fileId: number,
        options?: DependencyQueryOptions
      ): Promise<StoredDependencyRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getFileDependencies(canonicalRoot, fileId, options)
        ),
      getFileDependents: (
        targetFileId: number,
        options?: DependencyQueryOptions
      ): Promise<StoredDependencyRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getFileDependents(canonicalRoot, targetFileId, options)
        ),
      listDependenciesByStatus: (
        options?: DependencyQueryOptions
      ): Promise<StoredDependencyRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listDependenciesByStatus(canonicalRoot, options)
        ),
      getDependencyCounts: (fileId?: number | null): Promise<DependencyCounts> =>
        this.limiter.withStorageSlot(() =>
          getDependencyCounts(canonicalRoot, fileId)
        ),
      findImportersByCandidatePaths: (
        paths: string[],
        limit?: number,
        afterImporterFileId?: number
      ): Promise<number[]> =>
        this.limiter.withStorageSlot(() =>
          findImportersByCandidatePaths(canonicalRoot, paths, limit, afterImporterFileId)
        ),
      findImportersByTargetFileIds: (
        targetFileIds: number[],
        limit?: number,
        afterImporterFileId?: number
      ): Promise<number[]> =>
        this.limiter.withStorageSlot(() =>
          findImportersByTargetFileIds(canonicalRoot, targetFileIds, limit, afterImporterFileId)
        ),
      getGraphNode: (nodeId: string): Promise<GraphNode | null> =>
        this.limiter.withStorageSlot(() => getGraphNode(canonicalRoot, nodeId)),
      getGraphNodeByEntity: (
        entityType: GraphNodeType,
        entityId: string
      ): Promise<GraphNode | null> =>
        this.limiter.withStorageSlot(() =>
          getGraphNodeByEntity(canonicalRoot, entityType, entityId)
        ),
      getGraphEdges: (
        nodeId: string,
        options?: GraphEdgeQueryOptions
      ): Promise<GraphEdge[]> =>
        this.limiter.withStorageSlot(() =>
          getGraphEdges(canonicalRoot, nodeId, options)
        ),
      getGraphNeighborhood: (
        options: GraphNeighborhoodOptions
      ): Promise<GraphNeighborhoodResult> =>
        this.limiter.withStorageSlot(() =>
          getGraphNeighborhood(canonicalRoot, options)
        ),
      findGraphPath: (options: GraphPathOptions): Promise<GraphPathResult> =>
        this.limiter.withStorageSlot(() =>
          findGraphPath(canonicalRoot, options)
        ),
      getGraphStats: (): Promise<GraphStatsResult> =>
        this.limiter.withStorageSlot(() => getGraphStats(canonicalRoot)),
      listIsolatedFiles: (options?: GraphQueryFilterOptions): Promise<GraphNode[]> =>
        this.limiter.withStorageSlot(() => listIsolatedFiles(canonicalRoot, options)),
      listHighDegreeNodes: (
        options?: GraphQueryFilterOptions
      ): Promise<GraphNodeDegreeRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listHighDegreeNodes(canonicalRoot, options)
        ),
      getSymbolsInFile: (
        fileId: number,
        limit?: number,
        offset?: number
      ): Promise<GraphNode[]> =>
        this.limiter.withStorageSlot(() =>
          getSymbolsInFile(canonicalRoot, fileId, limit, offset)
        ),
      getFilesRelatedToSymbol: (
        symbolId: string,
        limit?: number
      ): Promise<GraphRelatedFileRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getFilesRelatedToSymbol(canonicalRoot, symbolId, limit)
        ),
      listUnresolvedDependenciesGraph: (
        options?: GraphQueryFilterOptions
      ): Promise<GraphUnresolvedDependencyRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listUnresolvedDependenciesGraph(canonicalRoot, options)
        ),
      listGraphStateCandidatesCursor: (
        afterFileId?: number,
        limit?: number
      ): Promise<number[]> =>
        this.limiter.withStorageSlot(() =>
          listGraphStateCandidatesCursor(canonicalRoot, afterFileId, limit)
        ),
      syncGraphFileStatesBatch: (
        fileIds: number[],
        graphVersion: number
      ): Promise<GraphSyncBatchResult> =>
        this.limiter.withStorageSlot(() =>
          syncGraphFileStatesBatch(canonicalRoot, fileIds, graphVersion)
        ),
      verifyProjectGraph: (
        expectedGraphVersion: number
      ): Promise<GraphVerificationResult> =>
        this.limiter.withStorageSlot(() =>
          verifyProjectGraph(canonicalRoot, expectedGraphVersion)
        ),
      upsertKnowledgeUnitsBatch: (
        replaceFileIds: number[],
        units: KnowledgeUnitInput[]
      ): Promise<BatchUpsertResult> =>
        this.limiter.withStorageSlot(() =>
          upsertKnowledgeUnitsBatch(canonicalRoot, replaceFileIds, units)
        ),
      deleteKnowledgeUnitsByIds: (unitIds: string[]): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteKnowledgeUnitsByIds(canonicalRoot, unitIds)
        ),
      pruneStaleKnowledgeUnits: (
        currentVersion: number,
        validNonFileUnitIds?: string[]
      ): Promise<BatchDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          pruneStaleKnowledgeUnits(canonicalRoot, currentVersion, validNonFileUnitIds)
        ),
      getKnowledgeUnit: (unitId: string): Promise<StoredKnowledgeUnitRecord | null> =>
        this.limiter.withStorageSlot(() => getKnowledgeUnit(canonicalRoot, unitId)),
      getKnowledgeUnitsByEntity: (
        entityType: string,
        entityId: string
      ): Promise<StoredKnowledgeUnitRecord[]> =>
        this.limiter.withStorageSlot(() =>
          getKnowledgeUnitsByEntity(canonicalRoot, entityType, entityId)
        ),
      listKnowledgeUnitsCursor: (
        unitType?: string,
        afterUnitId?: number | string,
        limit?: number
      ): Promise<StoredKnowledgeUnitRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listKnowledgeUnitsCursor(
            canonicalRoot,
            unitType,
            afterUnitId === undefined ? undefined : String(afterUnitId),
            limit
          )
        ),
      searchKnowledgeUnits: (
        options: KnowledgeSearchOptions
      ): Promise<KnowledgeSearchHit[]> =>
        this.limiter.withStorageSlot(() => searchKnowledgeUnits(canonicalRoot, options)),
      getKnowledgeIndexStats: (): Promise<KnowledgeIndexStats> =>
        this.limiter.withStorageSlot(() => getKnowledgeIndexStats(canonicalRoot)),
      replaceFileReferencesBatch: (
        bundles: FileReferenceBundleInput[]
      ): Promise<ReferenceBatchReplaceResult> =>
        this.limiter.withStorageSlot(() =>
          replaceFileReferencesBatch(canonicalRoot, bundles)
        ),
      deleteReferencesByFileIds: (fileIds: number[]): Promise<ReferenceDeleteResult> =>
        this.limiter.withStorageSlot(() =>
          deleteReferencesByFileIds(canonicalRoot, fileIds)
        ),
      getReferenceIndexFile: (
        fileId: number
      ): Promise<ReferenceIndexFileRecord | null> =>
        this.limiter.withStorageSlot(() =>
          getReferenceIndexFile(canonicalRoot, fileId)
        ),
      listReferenceIndexFiles: (
        indexStatus?: "needs_indexing" | "indexed" | "stale" | "failed",
        afterFileId?: number,
        limit?: number
      ): Promise<ReferenceIndexFileRecord[]> =>
        this.limiter.withStorageSlot(() =>
          listReferenceIndexFiles(canonicalRoot, indexStatus, afterFileId, limit)
        ),
      queryOutgoingReferences: (
        fileId: number,
        options?: ReferenceQueryOptions
      ): Promise<StoredSymbolReferenceRecord[]> =>
        this.limiter.withStorageSlot(() =>
          queryOutgoingReferences(canonicalRoot, fileId, options)
        ),
      queryIncomingReferencesBySymbol: (
        targetSymbolId: string,
        options?: ReferenceQueryOptions
      ): Promise<StoredSymbolReferenceRecord[]> =>
        this.limiter.withStorageSlot(() =>
          queryIncomingReferencesBySymbol(canonicalRoot, targetSymbolId, options)
        ),
      queryIncomingReferencesByFile: (
        targetFileId: number,
        options?: ReferenceQueryOptions
      ): Promise<StoredSymbolReferenceRecord[]> =>
        this.limiter.withStorageSlot(() =>
          queryIncomingReferencesByFile(canonicalRoot, targetFileId, options)
        ),
    };
  }
}
