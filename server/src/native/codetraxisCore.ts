import path from "node:path";
import fs from "node:fs";

/**
 * Information returned by CodeTraxis Rust Core.
 */
export interface CoreInfo {
  name: string;
  version: string;
  runtime: string;
  engine: string;
}

/**
 * Node in the hierarchical file tree returned by Rust Core.
 */
export interface ScanNode {
  name: string;
  path: string;
  type: "file" | "folder";
  size?: number | null;
  modifiedMs?: number | null;
  contentHash?: string | null;
  children?: ScanNode[];
}

/**
 * Flat filesystem entry record.
 */
export interface ScanEntry {
  name: string;
  path: string;
  type: "file" | "folder";
  size?: number | null;
  modifiedMs?: number | null;
  contentHash?: string | null;
  depth: number;
}

export interface ScanIssue {
  path: string;
  kind: string;
  message: string;
}

/**
 * Configuration options for directory scanning.
 */
export interface ScanOptions {
  respectGitignore?: boolean;
  exclude?: string[];
  includeHidden?: boolean;
  followSymlinks?: boolean;
  maxDepth?: number;
  includeEntries?: boolean;
  includeTree?: boolean;
  includeContentHashes?: boolean;
}

/**
 * Result returned by the project directory scanner.
 */
export interface ScanResult {
  rootPath: string;
  totalFiles: number;
  totalFolders: number;
  durationMs: number;
  tree: ScanNode[];
  entries?: ScanEntry[];
  complete: boolean;
  issues: ScanIssue[];
}

/**
 * Normalized filesystem event delivered by Rust Core watcher.
 */
export interface WatchEvent {
  kind: "add" | "addDir" | "unlink" | "unlinkDir" | "change" | "rename" | "rescan" | "error" | string;
  path: string;
  oldPath?: string | null;
  isDir: boolean;
  message?: string | null;
}

/**
 * Options for configuring the native project watcher.
 */
export interface WatchOptions {
  respectGitignore?: boolean;
  exclude?: string[];
  debounceMs?: number;
  maxQueueSize?: number;
  maxDepth?: number;
}

/**
 * Active native watcher instance returned by startProjectWatcher.
 */
export interface NativeWatcher {
  stop(): void;
  stopAsync?(): Promise<void>;
  isActive(): boolean;
  isRescanNeeded?(): boolean;
  clearRescanFlag?(): void;
}

/**
 * Configuration options when opening project index storage.
 */
export interface StorageOpenOptions {
  dataDir?: string;
  synchronousMode?: "normal" | "full";
  busyTimeoutMs?: number;
  maxReaders?: number;
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
}

/**
 * Persistent storage identity and schema metadata for an opened project.
 */
export interface ProjectStorageInfo {
  projectId: string;
  canonicalRoot: string;
  dbPath: string;
  schemaVersion: number;
  storageEngineVersion: string;
  sqliteVersion: string;
  synchronousMode: string;
  fts5Available: boolean;
  createdAtMs: number;
  lastMigrationAtMs: number;
  reopened: boolean;
}

/**
 * Input record for batch file metadata persistence (no raw source contents stored).
 */
export interface FileUpsertInput {
  relativePath: string;
  fileName: string;
  parentDir: string;
  extension: string;
  entryType: "file" | "folder" | string;
  sizeBytes: number;
  modifiedMs: number;
  contentHash?: string | null;
  lastObservedRevision: number;
}

/**
 * Stored file metadata record returned from SQLite / RAM cache.
 */
export interface StoredFileRecord {
  fileId: number;
  relativePath: string;
  fileName: string;
  parentDir: string;
  extension: string;
  entryType: string;
  sizeBytes: number;
  modifiedMs: number;
  contentHash?: string | null;
  lastObservedRevision: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface BatchUpsertResult {
  inserted: number;
  updated: number;
  unchanged: number;
  processed: number;
  durationMs: number;
}

export interface BatchDeleteResult {
  deleted: number;
  notFound: number;
  durationMs: number;
}

export interface FileQueryOptions {
  limit?: number;
  offset?: number;
}

export interface FileCursorOptions {
  afterFileId?: number;
  limit?: number;
  entryType?: "file" | "folder" | string;
}

export interface FileClassificationInput {
  fileId: number;
  classifierVersion: number;
  fileRole: string;
  language: string;
  artifactKind: string;
  isGenerated: boolean;
  isDeclaration: boolean;
  isTest: boolean;
  isConfiguration: boolean;
  confidence: number;
  classificationReason: string;
  inputFingerprint: string;
}

export interface StoredClassificationRecord {
  fileId: number;
  projectId: string;
  classifierVersion: number;
  fileRole: string;
  language: string;
  artifactKind: string;
  isGenerated: boolean;
  isDeclaration: boolean;
  isTest: boolean;
  isConfiguration: boolean;
  confidence: number;
  classificationReason: string;
  inputFingerprint: string;
  classifiedAtMs: number;
}

export interface ClassificationQueryOptions {
  fileRole?: string;
  language?: string;
  artifactKind?: string;
  limit?: number;
  offset?: number;
}

export interface FilesBatchLookupResult {
  records: StoredFileRecord[];
  missingPaths: string[];
  cacheHits: number;
  dbHits: number;
}

export type StageStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "stale"
  | "blocked";

export interface StageStateInput {
  stageId: string;
  stageVersion: number;
  inputRevision: number;
  inputFingerprint?: string | null;
  outputRevision: number;
  status: StageStatus | string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  errorInfo?: string | null;
  retryCount?: number | null;
  invalidationReason?: string | null;
  checkpointMeta?: string | null;
}

export interface StageStateRecord {
  stageId: string;
  projectId: string;
  stageVersion: number;
  inputRevision: number;
  inputFingerprint: string;
  outputRevision: number;
  status: StageStatus | string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  errorInfo?: string | null;
  retryCount: number;
  invalidationReason?: string | null;
  checkpointMeta?: string | null;
  updatedAtMs: number;
}

export interface CheckpointResult {
  mode: string;
  busy: number;
  walFrames: number;
  checkpointedFrames: number;
  walBytesBefore: number;
  walBytesAfter: number;
  durationMs: number;
}

export interface StorageVerificationResult {
  ok: boolean;
  integrityCheck: string;
  fts5Available: boolean;
  schemaVersion: number;
  projectId: string;
  canonicalRoot: string;
  journalMode: string;
  durationMs: number;
}

export interface StorageStats {
  projectId: string;
  canonicalRoot: string;
  dbPath: string;
  schemaVersion: number;
  fileCount: number;
  classificationCount: number;
  parseResultCount: number;
  astArtifactCount: number;
  astTotalBytes: number;
  symbolCount: number;
  importCount: number;
  exportCount: number;
  symbolIndexedFileCount: number;
  dependencyCount: number;
  externalDependencyCount: number;
  unresolvedDependencyCount: number;
  dependencyIndexedFileCount: number;
  graphTrackedFileCount: number;
  knowledgeUnitCount: number;
  stageCount: number;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  cacheEntries: number;
  cacheBytes: number;
  cacheMaxEntries: number;
  cacheMaxBytes: number;
  cacheHits: number;
  cacheMisses: number;
  cacheEvictions: number;
  activeOperations: number;
  activeReaders: number;
}

export interface RemoveStorageResult {
  projectId: string;
  removed: boolean;
  dbDir: string;
}

export type ParseFileStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "syntax_error"
  | "unsupported"
  | "skipped_oversized"
  | "unreadable"
  | "failed"
  | "cancelled"
  | "stale";

export interface ParseCandidateCursorOptions {
  afterFileId?: number;
  limit?: number;
}

export interface ParseCandidateRecord {
  fileId: number;
  relativePath: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  modifiedMs: number;
  fileContentHash: string | null;
  lastObservedRevision: number;
  classifierVersion: number | null;
  fileRole: string | null;
  language: string | null;
  artifactKind: string | null;
  isGenerated: boolean | null;
  isDeclaration: boolean | null;
  isTest: boolean | null;
  isConfiguration: boolean | null;
}

export interface AstArtifactInput {
  astFormat: string;
  astNormalizationVersion: number;
  compression: "none" | "deflate" | string;
  uncompressedBytes: number;
  nodeCount: number;
  payload: Buffer;
}

export interface ParseResultInput {
  fileId: number;
  parserId: string;
  parserVersion: string;
  parserConfigFingerprint: string;
  astNormalizationVersion: number;
  language: string;
  status: ParseFileStatus | string;
  contentHash?: string | null;
  fileSizeBytes: number;
  modifiedMs: number;
  parseFingerprint: string;
  diagnosticsJson?: string | null;
  diagnosticsCount: number;
  nodeCount: number;
  parseDurationMs: number;
  astArtifact?: AstArtifactInput | null;
}

export interface StoredParseResultRecord {
  fileId: number;
  projectId: string;
  parserId: string;
  parserVersion: string;
  parserConfigFingerprint: string;
  astNormalizationVersion: number;
  language: string;
  status: ParseFileStatus | string;
  contentHash: string | null;
  fileSizeBytes: number;
  modifiedMs: number;
  parseFingerprint: string;
  diagnosticsJson: string | null;
  diagnosticsCount: number;
  nodeCount: number;
  parseDurationMs: number;
  parsedAtMs: number;
}

export interface StoredAstArtifactRecord {
  fileId: number;
  projectId: string;
  astFormat: string;
  astNormalizationVersion: number;
  compression: "none" | "deflate" | string;
  uncompressedBytes: number;
  storedBytes: number;
  nodeCount: number;
  payload: Buffer;
  updatedAtMs: number;
}

export interface ParseResultQueryOptions {
  status?: string;
  language?: string;
  parserId?: string;
  limit?: number;
  offset?: number;
}

export type SymbolKind =
  | "function"
  | "arrow_function"
  | "class"
  | "method"
  | "constructor"
  | "variable"
  | "constant"
  | "interface"
  | "type_alias"
  | "enum"
  | "enum_member"
  | "namespace"
  | "parameter"
  | "property"
  | "getter"
  | "setter";

export type SymbolSemanticRole = "component" | "custom_hook";
export type SymbolVisibility = "public" | "protected" | "private";
export type ModuleImportKind =
  | "default"
  | "named"
  | "namespace"
  | "side_effect"
  | "equals"
  | "dynamic_import"
  | "dynamic_import_nonliteral"
  | "require"
  | "require_nonliteral";
export type ModuleExportKind =
  | "named"
  | "default"
  | "re_export"
  | "export_all"
  | "export_all_as"
  | "type_assignment";

export interface SymbolCandidateCursorOptions {
  afterFileId?: number;
  limit?: number;
}

export interface SymbolCandidateRecord {
  fileId: number;
  relativePath: string;
  parseStatus: string;
  parserId: string;
  parserVersion: string;
  astNormalizationVersion: number;
  parseLanguage: string;
  parseFingerprint: string;
  parsedAtMs: number;
  indexedParseFingerprint: string | null;
  indexedExtractorVersion: number | null;
  indexedInputFingerprint: string | null;
}

export interface SymbolRecordInput {
  symbolId: string;
  parentSymbolId?: string | null;
  name: string;
  qualifiedName: string;
  kind: SymbolKind | string;
  semanticRole?: SymbolSemanticRole | string | null;
  semanticConfidence?: number | null;
  semanticEvidence?: string | null;
  language: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  isExported: boolean;
  isDefaultExport: boolean;
  isAsync: boolean;
  isStatic: boolean;
  isAbstract: boolean;
  visibility?: SymbolVisibility | string | null;
  confidence: number;
}

export interface ModuleImportInput {
  importId: string;
  sourceSpecifier: string;
  importKind: ModuleImportKind | string;
  importedName?: string | null;
  localName?: string | null;
  isTypeOnly: boolean;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface ModuleExportInput {
  exportId: string;
  exportedName?: string | null;
  localName?: string | null;
  localSymbolId?: string | null;
  sourceSpecifier?: string | null;
  exportKind: ModuleExportKind | string;
  isTypeOnly: boolean;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface FileSymbolBundleInput {
  fileId: number;
  parseFingerprint: string;
  extractorVersion: number;
  inputFingerprint: string;
  symbols: SymbolRecordInput[];
  imports: ModuleImportInput[];
  exports: ModuleExportInput[];
}

export interface StoredSymbolRecord {
  projectId: string;
  symbolId: string;
  fileId: number;
  parentSymbolId: string | null;
  name: string;
  qualifiedName: string;
  kind: SymbolKind | string;
  semanticRole: SymbolSemanticRole | string | null;
  semanticConfidence: number | null;
  semanticEvidence: string | null;
  language: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  isExported: boolean;
  isDefaultExport: boolean;
  isAsync: boolean;
  isStatic: boolean;
  isAbstract: boolean;
  visibility: SymbolVisibility | string | null;
  confidence: number;
  extractorVersion: number;
  inputFingerprint: string;
  extractedAtMs: number;
  matchTier?: string | null;
}

export interface StoredModuleImportRecord {
  projectId: string;
  importId: string;
  fileId: number;
  sourceSpecifier: string;
  importKind: ModuleImportKind | string;
  importedName: string | null;
  localName: string | null;
  isTypeOnly: boolean;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  extractorVersion: number;
  inputFingerprint: string;
}

export interface StoredModuleExportRecord {
  projectId: string;
  exportId: string;
  fileId: number;
  exportedName: string | null;
  localName: string | null;
  localSymbolId: string | null;
  sourceSpecifier: string | null;
  exportKind: ModuleExportKind | string;
  isTypeOnly: boolean;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  extractorVersion: number;
  inputFingerprint: string;
}

export interface SymbolSearchOptions {
  name: string;
  exact?: boolean;
  kind?: string;
  semanticRole?: string;
  exportedOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface SymbolKindQueryOptions {
  kind: string;
  semanticRole?: string;
  exportedOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface ExportedSymbolQueryOptions {
  fileId?: number;
  limit?: number;
  offset?: number;
}

export interface SymbolPageOptions {
  limit?: number;
  offset?: number;
}

export interface SymbolNameFrequencyRecord {
  nameLower: string;
  distinctFileCount: number;
}

export type DependencyKind =
  | "static_import"
  | "side_effect_import"
  | "type_import"
  | "dynamic_import"
  | "require"
  | "re_export_named"
  | "re_export_all"
  | "package_import";

export type ResolutionStatus =
  | "resolved_internal"
  | "resolved_external"
  | "unresolved"
  | "ambiguous"
  | "unsupported"
  | "blocked";

export interface DependencyCandidateCursorOptions {
  afterFileId?: number;
  limit?: number;
}

export interface DependencyCandidateRecord {
  fileId: number;
  relativePath: string;
  parseStatus: string;
  symbolInputFingerprint: string | null;
  symbolExtractorVersion: number | null;
  indexedSymbolFingerprint: string | null;
  indexedConfigFingerprint: string | null;
  indexedResolverVersion: number | null;
  indexedInputFingerprint: string | null;
}

export interface DependencyRecordInput {
  dependencyId: string;
  targetFileId?: number | null;
  sourceSpecifier: string;
  dependencyKind: DependencyKind | string;
  resolutionStatus: ResolutionStatus | string;
  resolutionMode: string;
  isTypeOnly: boolean;
  importedName?: string | null;
  localName?: string | null;
  sourceExportName?: string | null;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  resolvedPackageName?: string | null;
  resolvedSubpath?: string | null;
  diagnostic?: string | null;
  candidatePaths: string[];
}

export interface FileDependencyBundleInput {
  fileId: number;
  symbolInputFingerprint: string;
  configFingerprint: string;
  resolverVersion: number;
  inputFingerprint: string;
  dependencies: DependencyRecordInput[];
}

export interface StoredDependencyRecord {
  projectId: string;
  dependencyId: string;
  importerFileId: number;
  targetFileId: number | null;
  sourceSpecifier: string;
  dependencyKind: DependencyKind | string;
  resolutionStatus: ResolutionStatus | string;
  resolutionMode: string;
  isTypeOnly: boolean;
  importedName: string | null;
  localName: string | null;
  sourceExportName: string | null;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  resolvedPackageName: string | null;
  resolvedSubpath: string | null;
  diagnostic: string | null;
  resolverVersion: number;
  inputFingerprint: string;
  resolvedAtMs: number;
}

export interface DependencyQueryOptions {
  status?: string;
  kind?: string;
  packageName?: string;
  specifier?: string;
  includeTypeOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface DependencyCounts {
  total: number;
  resolvedInternal: number;
  resolvedExternal: number;
  unresolved: number;
  ambiguous: number;
  unsupported: number;
  blocked: number;
}

export interface DependencyConfigStateRecord {
  projectId: string;
  configFingerprint: string;
  resolutionMode: string;
  configJson: string;
  diagnosticsJson: string | null;
  updatedAtMs: number;
}

export type GraphNodeType =
  | "project"
  | "directory"
  | "file"
  | "symbol"
  | "external_package";

export type GraphEdgeType =
  | "contains_directory"
  | "contains_file"
  | "declares_symbol"
  | "contains_symbol"
  | "imports_module"
  | "reexports_module"
  | "depends_on_package"
  | "imports_symbol"
  | "calls_symbol"
  | "references_symbol"
  | "binds_handler"
  | "renders_component"
  | "dispatches_thunk"
  | "unresolved_dependency";

export interface GraphNode {
  nodeId: string;
  nodeType: GraphNodeType;
  entityType: GraphNodeType;
  entityId: string;
  label: string;
  fileId: number | null;
  relativePath: string | null;
  parentDir: string | null;
  language: string | null;
  fileRole: string | null;
  symbolKind: string | null;
  semanticRole: string | null;
  isExported: boolean | null;
  isTest: boolean | null;
  packageName: string | null;
}

export interface GraphEdge {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string | null;
  edgeType: GraphEdgeType;
  sourceRecordId: string | null;
  sourceSpecifier: string | null;
  dependencyKind: string | null;
  resolutionStatus: string | null;
  isTypeOnly: boolean | null;
  importedName: string | null;
  localName: string | null;
  sourceExportName: string | null;
  startLine: number | null;
  resolvedPackageName: string | null;
  diagnostic: string | null;
  evidenceProvenance?: "static_reference_index" | null;
}

export interface GraphEdgeQueryOptions {
  direction?: "outgoing" | "incoming" | "both";
  edgeTypes?: GraphEdgeType[];
  includeTypeOnly?: boolean;
  includeUnresolved?: boolean;
  limit?: number;
  offset?: number;
}

export interface GraphEdgePageResult {
  edges: GraphEdge[];
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface GraphNeighborhoodOptions {
  rootNodeId: string;
  depth?: number;
  direction?: "outgoing" | "incoming" | "both";
  edgeTypes?: GraphEdgeType[];
  nodeTypes?: GraphNodeType[];
  includeTypeOnly?: boolean;
  maxNodes?: number;
  maxEdges?: number;
}

export interface GraphNeighborhoodResult {
  rootNodeId: string;
  depth: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  truncationReason: string | null;
  durationMs: number;
}

export interface GraphPathOptions {
  fromNodeId: string;
  toNodeId: string;
  maxDepth?: number;
  direction?: "outgoing" | "both";
  edgeTypes?: GraphEdgeType[];
  maxVisitedNodes?: number;
}

export interface GraphPathResult {
  found: boolean;
  fromNodeId: string;
  toNodeId: string;
  hopCount: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  visitedCount: number;
  truncated: boolean;
  durationMs: number;
}

export interface GraphStatsResult {
  projectId: string;
  projectNodeCount: number;
  directoryNodeCount: number;
  fileNodeCount: number;
  symbolNodeCount: number;
  externalPackageNodeCount: number;
  totalNodeCount: number;
  containsDirectoryEdgeCount: number;
  containsFileEdgeCount: number;
  declaresSymbolEdgeCount: number;
  containsSymbolEdgeCount: number;
  importsModuleEdgeCount: number;
  reexportsModuleEdgeCount: number;
  dependsOnPackageEdgeCount: number;
  importsSymbolEdgeCount: number;
  symbolReferenceEdgeCount: number;
  unresolvedDependencyCount: number;
  totalEdgeCount: number;
  trackedFileStateCount: number;
  durationMs: number;
}

export interface GraphNodeDegreeRecord {
  node: GraphNode;
  inDegree: number;
  outDegree: number;
  totalDegree: number;
}

export interface GraphUnresolvedDependencyRecord {
  dependencyId: string;
  importerFileId: number;
  importerNodeId: string;
  importerRelativePath: string;
  sourceSpecifier: string;
  dependencyKind: string;
  resolutionStatus: string;
  isTypeOnly: boolean;
  importedName: string | null;
  localName: string | null;
  startLine: number;
  diagnostic: string | null;
  candidatePaths: string[];
}

export interface GraphRelatedFileRecord {
  fileNode: GraphNode;
  relationKind: "declaring_file" | "direct_importer" | "direct_reexporter";
  edge: GraphEdge | null;
}

export interface GraphQueryFilterOptions {
  fileId?: number;
  resolutionStatus?: string;
  edgeTypes?: GraphEdgeType[];
  nodeTypes?: GraphNodeType[];
  limit?: number;
  offset?: number;
}

export interface GraphSyncBatchResult {
  inserted: number;
  updated: number;
  unchanged: number;
  deletedStale: number;
  processed: number;
  durationMs: number;
}

export interface GraphVerificationResult {
  valid: boolean;
  totalFiles: number;
  trackedFileStates: number;
  missingFileStates: number;
  staleFileStates: number;
  brokenTargetRefs: number;
  brokenParentSymbolRefs: number;
  unresolvedInternalTargets: number;
  directoryCycleCount: number;
  warnings: string[];
  durationMs: number;
}

export type KnowledgeUnitType =
  | "project_overview"
  | "directory"
  | "file"
  | "symbol"
  | "module"
  | "external_package"
  | "documentation";

export interface KnowledgeUnitInput {
  unitId: string;
  unitType: KnowledgeUnitType;
  entityType: string;
  entityId: string;
  fileId?: number;
  title: string;
  relativePath?: string;
  searchableText: string;
  summaryText: string;
  metadataJson: string;
  sourceRefJson: string;
  knowledgeVersion: number;
  inputFingerprint: string;
}

export interface StoredKnowledgeUnitRecord {
  unitId: string;
  projectId: string;
  unitType: KnowledgeUnitType;
  entityType: string;
  entityId: string;
  fileId: number | null;
  title: string;
  relativePath: string | null;
  searchableText: string;
  summaryText: string;
  metadataJson: string;
  sourceRefJson: string;
  knowledgeVersion: number;
  inputFingerprint: string;
  updatedAtMs: number;
}

export interface KnowledgeSearchLane {
  laneId: string;
  ftsQuery?: string;
  pathTerms?: string[];
  limit?: number;
}

export interface KnowledgeSearchHit {
  unit: StoredKnowledgeUnitRecord;
  bm25Rank: number;
  matchSource: "exact" | "fts5" | "path_lane" | "like_fallback";
  matchedLanes?: string[];
  distinctLaneCount?: number;
}

export interface KnowledgeSearchOptions {
  exactTerms?: string[];
  ftsQuery?: string;
  likeTerms?: string[];
  unitTypes?: KnowledgeUnitType[];
  limit?: number;
  offset?: number;
  lanes?: KnowledgeSearchLane[];
}

export interface KnowledgeSearchPage {
  hits: KnowledgeSearchHit[];
  hasMore: boolean;
  truncated: boolean;
}

export type SourceLiteralKind = "string" | "template_static" | "template_fragment_dynamic" | "module_specifier" | "regexp";
export interface SourceLiteralInput {
  literalId:string; ownerSymbolId?:string|null; literalKind:SourceLiteralKind;
  rawValue:string; decodedValue:string; canonicalAlias?:string|null; regexpFlags?:string|null;
  isDynamicFragment:boolean; startOffset:number; endOffset:number; startLine:number;
  startColumn:number; endLine:number; endColumn:number;
}
export interface FileLiteralBundleInput { fileId:number; parseFingerprint:string; extractorVersion:number; generationRevision:number; indexStatus?:string; literals:SourceLiteralInput[]; }
export interface LiteralIndexFileRecord { fileId:number; projectId:string; parseFingerprint:string; extractorVersion:number; generationRevision:number; indexStatus:string; literalCount:number; indexedAtMs:number; }
export interface StoredSourceLiteralRecord extends SourceLiteralInput { projectId:string; fileId:number; relativePath:string; sourceParseFingerprint:string; extractorVersion:number; generationRevision:number; matchType:"exact"|"decoded"|"canonical_alias"|"fragment"; }
export interface LiteralSearchOptions { query:string; compoundPrefix?:boolean; kinds?:SourceLiteralKind[]; limit?:number; offset?:number; }
export interface LiteralSearchPage { matches:StoredSourceLiteralRecord[]; hasMore:boolean; truncated:boolean; totalMatched:number; }
export interface LiteralReplaceResult { filesProcessed:number; literalsPersisted:number; durationMs:number; }

export interface FilePrefixCursorOptions {
  prefix: string;
  afterFileId?: number;
  limit?: number;
}

export interface DirectoryEntryStats {
  directFileCount: number;
  directDirectoryCount: number;
}

export interface LanguageCount {
  language: string;
  count: number;
}

export interface KnowledgeUnitTypeCount {
  unitType: KnowledgeUnitType;
  count: number;
}

export interface KnowledgeIndexStats {
  projectId: string;
  totalUnits: number;
  trackedFiles: number;
  fts5Enabled: boolean;
  byType: KnowledgeUnitTypeCount[];
}

/**
 * Internal interface describing raw exports from the native addon.
 */
interface NativeBinding {
  getCoreInfo(): CoreInfo;
  scanProject(rootPath: string, options?: ScanOptions): Promise<ScanResult>;
  scanProjectSync(rootPath: string, options?: ScanOptions): ScanResult;
  scanSubtree(
    rootPath: string,
    subPath: string,
    options?: ScanOptions
  ): Promise<ScanResult>;
  scanSubtreeSync(
    rootPath: string,
    subPath: string,
    options?: ScanOptions
  ): ScanResult;
  getEntryMetadata(
    rootPath: string,
    relPath: string
  ): ScanNode | null;
  startProjectWatcher(
    rootPath: string,
    options: WatchOptions | null | undefined,
    callback: (event: WatchEvent) => void
  ): NativeWatcher;
  startProjectWatcherAsync?(
    rootPath: string,
    options: WatchOptions | null | undefined,
    callback: (event: WatchEvent) => void
  ): Promise<NativeWatcher>;
  openProjectStorage(
    projectRoot: string,
    options?: StorageOpenOptions
  ): Promise<ProjectStorageInfo>;
  closeProjectStorage(projectRoot: string): Promise<boolean>;
  closeAllProjectStorages(): Promise<number>;
  removeProjectStorage(
    projectRoot: string,
    dataDir?: string
  ): Promise<RemoveStorageResult>;
  upsertFilesBatch(
    projectRoot: string,
    files: FileUpsertInput[]
  ): Promise<BatchUpsertResult>;
  deleteFilesBatch(
    projectRoot: string,
    relativePaths: string[]
  ): Promise<BatchDeleteResult>;
  deleteFilesByPrefix(
    projectRoot: string,
    prefixes: string[]
  ): Promise<BatchDeleteResult>;
  pruneFilesBeforeRevision(
    projectRoot: string,
    minRevision: number
  ): Promise<number>;
  renameStoredFile(
    projectRoot: string,
    oldRelativePath: string,
    newRelativePath: string,
    newFileName: string,
    newParentDir: string,
    newExtension: string,
    lastObservedRevision: number
  ): Promise<StoredFileRecord | null>;
  getFileByPath(
    projectRoot: string,
    relativePath: string
  ): Promise<StoredFileRecord | null>;
  getFilesByPaths(
    projectRoot: string,
    relativePaths: string[]
  ): Promise<FilesBatchLookupResult>;
  getFilesByDirectory(
    projectRoot: string,
    parentDir: string,
    options?: FileQueryOptions
  ): Promise<StoredFileRecord[]>;
  getFilesByExtension(
    projectRoot: string,
    extension: string,
    options?: FileQueryOptions
  ): Promise<StoredFileRecord[]>;
  listFilesCursor(
    projectRoot: string,
    options?: FileCursorOptions
  ): Promise<StoredFileRecord[]>;
  listFilesByPrefixCursor(
    projectRoot: string,
    options: FilePrefixCursorOptions
  ): Promise<StoredFileRecord[]>;
  getDirectoryEntryStats(projectRoot: string, parentDir: string): Promise<DirectoryEntryStats>;
  getLanguageCounts(projectRoot: string): Promise<LanguageCount[]>;
  listExternalPackagesCursor(
    projectRoot: string,
    afterPackageName?: string,
    limit?: number
  ): Promise<string[]>;
  upsertClassificationsBatch(
    projectRoot: string,
    records: FileClassificationInput[]
  ): Promise<BatchUpsertResult>;
  getClassificationsByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<StoredClassificationRecord[]>;
  listClassifications(
    projectRoot: string,
    options?: ClassificationQueryOptions
  ): Promise<StoredClassificationRecord[]>;
  deleteClassificationsByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<BatchDeleteResult>;
  listParseCandidatesCursor(
    projectRoot: string,
    options?: ParseCandidateCursorOptions
  ): Promise<ParseCandidateRecord[]>;
  upsertParseResultsBatch(
    projectRoot: string,
    records: ParseResultInput[]
  ): Promise<BatchUpsertResult>;
  getParseResultsByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<StoredParseResultRecord[]>;
  listParseResults(
    projectRoot: string,
    options?: ParseResultQueryOptions
  ): Promise<StoredParseResultRecord[]>;
  getAstArtifactByFileId(
    projectRoot: string,
    fileId: number
  ): Promise<StoredAstArtifactRecord | null>;
  deleteParseResultsByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<BatchDeleteResult>;
  listSymbolCandidatesCursor(
    projectRoot: string,
    options?: SymbolCandidateCursorOptions
  ): Promise<SymbolCandidateRecord[]>;
  replaceFileSymbolsBatch(
    projectRoot: string,
    bundles: FileSymbolBundleInput[]
  ): Promise<BatchUpsertResult>;
  deleteSymbolsByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<BatchDeleteResult>;
  getSymbolsByFileId(
    projectRoot: string,
    fileId: number,
    options?: SymbolPageOptions
  ): Promise<StoredSymbolRecord[]>;
  getSymbolById(
    projectRoot: string,
    symbolId: string
  ): Promise<StoredSymbolRecord | null>;
  findSymbolsByName(
    projectRoot: string,
    options: SymbolSearchOptions
  ): Promise<StoredSymbolRecord[]>;
  getSymbolNameFileFrequencies(
    projectRoot: string,
    namesLower: string[]
  ): Promise<SymbolNameFrequencyRecord[]>;
  listSymbolsByKind(
    projectRoot: string,
    options: SymbolKindQueryOptions
  ): Promise<StoredSymbolRecord[]>;
  listExportedSymbols(
    projectRoot: string,
    options?: ExportedSymbolQueryOptions
  ): Promise<StoredSymbolRecord[]>;
  getChildSymbols(
    projectRoot: string,
    parentSymbolId: string,
    options?: SymbolPageOptions
  ): Promise<StoredSymbolRecord[]>;
  getParentSymbol(
    projectRoot: string,
    symbolId: string
  ): Promise<StoredSymbolRecord | null>;
  replaceFileLiteralsBatch(projectRoot:string,bundles:FileLiteralBundleInput[]):Promise<LiteralReplaceResult>;
  deleteLiteralsByFileIds(projectRoot:string,fileIds:number[]):Promise<number>;
  listLiteralIndexFiles(projectRoot:string,offset?:number,limit?:number):Promise<LiteralIndexFileRecord[]>;
  searchLiteralsPage(projectRoot:string,options:LiteralSearchOptions):Promise<LiteralSearchPage>;
  getImportsByFileId(
    projectRoot: string,
    fileId: number,
    options?: SymbolPageOptions
  ): Promise<StoredModuleImportRecord[]>;
  getExportsByFileId(
    projectRoot: string,
    fileId: number,
    options?: SymbolPageOptions
  ): Promise<StoredModuleExportRecord[]>;
  listDependencyCandidatesCursor(
    projectRoot: string,
    options?: DependencyCandidateCursorOptions
  ): Promise<DependencyCandidateRecord[]>;
  replaceFileDependenciesBatch(
    projectRoot: string,
    bundles: FileDependencyBundleInput[]
  ): Promise<BatchUpsertResult>;
  deleteDependenciesByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<BatchDeleteResult>;
  getDependencyConfigState(
    projectRoot: string
  ): Promise<DependencyConfigStateRecord | null>;
  saveDependencyConfigState(
    projectRoot: string,
    configFingerprint: string,
    resolutionMode: string,
    configJson: string,
    diagnosticsJson?: string | null
  ): Promise<DependencyConfigStateRecord>;
  getFileDependencies(
    projectRoot: string,
    fileId: number,
    options?: DependencyQueryOptions
  ): Promise<StoredDependencyRecord[]>;
  getFileDependents(
    projectRoot: string,
    targetFileId: number,
    options?: DependencyQueryOptions
  ): Promise<StoredDependencyRecord[]>;
  listDependenciesByStatus(
    projectRoot: string,
    options?: DependencyQueryOptions
  ): Promise<StoredDependencyRecord[]>;
  getDependencyCounts(
    projectRoot: string,
    fileId?: number | null
  ): Promise<DependencyCounts>;
  findImportersByCandidatePaths(
    projectRoot: string,
    paths: string[],
    limit?: number,
    afterImporterFileId?: number
  ): Promise<number[]>;
  findImportersByTargetFileIds(
    projectRoot: string,
    targetFileIds: number[],
    limit?: number,
    afterImporterFileId?: number
  ): Promise<number[]>;
  getGraphNode(projectRoot: string, nodeId: string): Promise<GraphNode | null>;
  getGraphNodeByEntity(
    projectRoot: string,
    entityType: GraphNodeType,
    entityId: string
  ): Promise<GraphNode | null>;
  getGraphEdges(
    projectRoot: string,
    nodeId: string,
    options?: GraphEdgeQueryOptions
  ): Promise<GraphEdge[]>;
  getGraphEdgesPage(
    projectRoot: string,
    nodeId: string,
    options?: GraphEdgeQueryOptions
  ): Promise<GraphEdgePageResult>;
  getGraphNeighborhood(
    projectRoot: string,
    options: GraphNeighborhoodOptions
  ): Promise<GraphNeighborhoodResult>;
  findGraphPath(
    projectRoot: string,
    options: GraphPathOptions
  ): Promise<GraphPathResult>;
  getGraphStats(projectRoot: string): Promise<GraphStatsResult>;
  listIsolatedFiles(
    projectRoot: string,
    options?: GraphQueryFilterOptions
  ): Promise<GraphNode[]>;
  listHighDegreeNodes(
    projectRoot: string,
    options?: GraphQueryFilterOptions
  ): Promise<GraphNodeDegreeRecord[]>;
  getSymbolsInFile(
    projectRoot: string,
    fileId: number,
    limit?: number,
    offset?: number
  ): Promise<GraphNode[]>;
  getFilesRelatedToSymbol(
    projectRoot: string,
    symbolId: string,
    limit?: number
  ): Promise<GraphRelatedFileRecord[]>;
  listUnresolvedDependenciesGraph(
    projectRoot: string,
    options?: GraphQueryFilterOptions
  ): Promise<GraphUnresolvedDependencyRecord[]>;
  listGraphStateCandidatesCursor(
    projectRoot: string,
    afterFileId?: number,
    limit?: number
  ): Promise<number[]>;
  syncGraphFileStatesBatch(
    projectRoot: string,
    fileIds: number[],
    graphVersion: number
  ): Promise<GraphSyncBatchResult>;
  verifyProjectGraph(
    projectRoot: string,
    expectedGraphVersion: number
  ): Promise<GraphVerificationResult>;
  upsertKnowledgeUnitsBatch(
    projectRoot: string,
    replaceFileIds: number[],
    units: KnowledgeUnitInput[]
  ): Promise<BatchUpsertResult>;
  deleteKnowledgeUnitsByIds(
    projectRoot: string,
    unitIds: string[]
  ): Promise<BatchDeleteResult>;
  pruneStaleKnowledgeUnits(
    projectRoot: string,
    currentVersion: number,
    validNonFileUnitIds?: string[]
  ): Promise<BatchDeleteResult>;
  getKnowledgeUnit(
    projectRoot: string,
    unitId: string
  ): Promise<StoredKnowledgeUnitRecord | null>;
  getKnowledgeUnitsByEntity(
    projectRoot: string,
    entityType: string,
    entityId: string
  ): Promise<StoredKnowledgeUnitRecord[]>;
  listKnowledgeUnitsCursor(
    projectRoot: string,
    unitType?: string,
    afterUnitId?: string,
    limit?: number
  ): Promise<StoredKnowledgeUnitRecord[]>;
  searchKnowledgeUnits(
    projectRoot: string,
    options: KnowledgeSearchOptions
  ): Promise<KnowledgeSearchHit[]>;
  searchKnowledgeUnitsPage(
    projectRoot: string,
    options: KnowledgeSearchOptions
  ): Promise<KnowledgeSearchPage>;
  getKnowledgeIndexStats(projectRoot: string): Promise<KnowledgeIndexStats>;
  getStageState(
    projectRoot: string,
    stageId: string
  ): Promise<StageStateRecord | null>;
  listStageStates(projectRoot: string): Promise<StageStateRecord[]>;
  updateStageState(
    projectRoot: string,
    state: StageStateInput
  ): Promise<StageStateRecord>;
  updateStageStatesBatch(
    projectRoot: string,
    states: StageStateInput[]
  ): Promise<StageStateRecord[]>;
  checkpointProjectStorage(
    projectRoot: string,
    mode?: "passive" | "full" | "restart" | "truncate"
  ): Promise<CheckpointResult>;
  verifyProjectStorage(projectRoot: string): Promise<StorageVerificationResult>;
  getStorageStats(projectRoot: string): Promise<StorageStats>;
  replaceFileReferences(
    projectRoot: string,
    bundle: FileReferenceBundleInput
  ): Promise<ReferenceBatchReplaceResult>;
  replaceFileReferencesBatch(
    projectRoot: string,
    bundles: FileReferenceBundleInput[]
  ): Promise<ReferenceBatchReplaceResult>;
  deleteReferencesByFileIds(
    projectRoot: string,
    fileIds: number[]
  ): Promise<ReferenceDeleteResult>;
  queryOutgoingReferences(
    projectRoot: string,
    fileId: number,
    options?: ReferenceQueryOptions
  ): Promise<StoredSymbolReferenceRecord[]>;
  queryIncomingReferencesBySymbol(
    projectRoot: string,
    targetSymbolId: string,
    options?: ReferenceQueryOptions
  ): Promise<StoredSymbolReferenceRecord[]>;
  queryIncomingReferencesByFile(
    projectRoot: string,
    targetFileId: number,
    options?: ReferenceQueryOptions
  ): Promise<StoredSymbolReferenceRecord[]>;
  getReferenceIndexFile(
    projectRoot: string,
    fileId: number
  ): Promise<ReferenceIndexFileRecord | null>;
  listReferenceIndexFiles(
    projectRoot: string,
    indexStatus?: string,
    afterFileId?: number,
    limit?: number
  ): Promise<ReferenceIndexFileRecord[]>;
  getStorageWriteEpoch?(projectRoot: string): number;
}

let nativeBinding: NativeBinding | null = null;
let loadError: Error | null = null;

function resolveCandidates(): string[] {
  const platform = process.platform;
  let dynamicLibName: string;
  if (platform === "darwin") {
    dynamicLibName = "libcodetraxis_core.dylib";
  } else if (platform === "win32") {
    dynamicLibName = "codetraxis_core.dll";
  } else {
    dynamicLibName = "libcodetraxis_core.so";
  }

  return [
    // 1. Packaged colocated with codetraxisCore.js (e.g. in server/dist/native/)
    path.resolve(__dirname, "./codetraxis_core.node"),
    path.resolve(__dirname, "../codetraxis_core.node"),
    // 2. Direct .node file in native/codetraxis-core/ (created by npm run build:core)
    path.resolve(__dirname, "../../../native/codetraxis-core/codetraxis_core.node"),
    // 3. Relative to server dist in production
    path.resolve(__dirname, "../../native/codetraxis-core/codetraxis_core.node"),
    // 4. Fallback: cargo target/release dynamic library
    path.resolve(__dirname, `../../../native/codetraxis-core/target/release/${dynamicLibName}`),
    // 5. Fallback: cargo target/debug dynamic library
    path.resolve(__dirname, `../../../native/codetraxis-core/target/debug/${dynamicLibName}`),
  ];
}

function loadNativeBinding(): NativeBinding | null {
  const candidates = resolveCandidates();

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }

    try {
      if (candidate.endsWith(".node")) {
        // Standard Node.js native addon
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require(candidate) as NativeBinding;
      }

      // Dynamic library loaded directly via process.dlopen
      const mod = { exports: {} as Partial<NativeBinding> };
      process.dlopen(mod as unknown as NodeModule, candidate);
      if (
        typeof mod.exports.getCoreInfo === "function" &&
        typeof mod.exports.scanProject === "function"
      ) {
        return mod.exports as NativeBinding;
      }
    } catch (err) {
      loadError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (!loadError) {
    loadError = new Error(
      `Native module "codetraxis_core" not found. Searched in:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nRun "npm run build:core" to compile the Rust module.`
    );
  }

  return null;
}

// Attempt to load binding once at module initialization time
try {
  nativeBinding = loadNativeBinding();
} catch (err) {
  loadError = err instanceof Error ? err : new Error(String(err));
  nativeBinding = null;
}

/**
 * Checks whether the Rust Core native addon is successfully loaded.
 */
export function isCoreAvailable(): boolean {
  return nativeBinding !== null;
}

/**
 * Returns the error that occurred when attempting to load the native module, or null if loaded.
 */
export function getCoreLoadError(): Error | null {
  return loadError;
}

/**
 * Smoke-test API: retrieves core identification information from Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function getCoreInfo(): CoreInfo {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.getCoreInfo();
}

/**
 * Asynchronously scans a project directory on a libuv background thread via Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export async function scanProject(
  rootPath: string,
  options?: ScanOptions
): Promise<ScanResult> {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanProject(rootPath, options);
}

/**
 * Synchronously scans a project directory using Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function scanProjectSync(
  rootPath: string,
  options?: ScanOptions
): ScanResult {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanProjectSync(rootPath, options);
}

/**
 * Asynchronously scans a subdirectory within a project on a libuv worker thread.
 */
export async function scanSubtree(
  rootPath: string,
  subPath: string,
  options?: ScanOptions
): Promise<ScanResult> {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanSubtree(rootPath, subPath, options);
}

/**
 * Synchronously scans a subdirectory within a project using Rust Core.
 */
export function scanSubtreeSync(
  rootPath: string,
  subPath: string,
  options?: ScanOptions
): ScanResult {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanSubtreeSync(rootPath, subPath, options);
}

/**
 * Fast $O(1)$ metadata retrieval for a single filesystem entry without tree traversal.
 */
export function getEntryMetadata(
  rootPath: string,
  relPath: string
): ScanNode | null {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.getEntryMetadata(rootPath, relPath);
}

/**
 * Starts watching a project directory using Rust Core notify implementation.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function startProjectWatcher(
  rootPath: string,
  options: WatchOptions | null | undefined,
  callback: (event: WatchEvent) => void
): NativeWatcher {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.startProjectWatcher(rootPath, options, callback);
}

/**
 * Starts watching a project directory asynchronously on a libuv worker thread
 * so ignore-rule discovery and OS watch registration never block the Node.js event loop.
 */
export async function startProjectWatcherAsync(
  rootPath: string,
  options: WatchOptions | null | undefined,
  callback: (event: WatchEvent) => void
): Promise<NativeWatcher> {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  if (typeof nativeBinding.startProjectWatcherAsync === "function") {
    return nativeBinding.startProjectWatcherAsync(rootPath, options, callback);
  }
  return nativeBinding.startProjectWatcher(rootPath, options, callback);
}

function requireStorageBinding(): NativeBinding {
  if (!nativeBinding) {
    throw new Error(
      `Persistent project indexing requires CodeTraxis Rust Core native module: ${loadError?.message ?? "unknown load error"}`
    );
  }
  if (typeof nativeBinding.openProjectStorage !== "function") {
    throw new Error(
      `Loaded CodeTraxis Rust Core binary does not export storage APIs. Rebuild native core with "npm run build:core -- --force".`
    );
  }
  return nativeBinding;
}

export async function openProjectStorage(
  projectRoot: string,
  options?: StorageOpenOptions
): Promise<ProjectStorageInfo> {
  return requireStorageBinding().openProjectStorage(projectRoot, options);
}

export async function closeProjectStorage(projectRoot: string): Promise<boolean> {
  return requireStorageBinding().closeProjectStorage(projectRoot);
}

export async function closeAllProjectStorages(): Promise<number> {
  return requireStorageBinding().closeAllProjectStorages();
}

export async function removeProjectStorage(
  projectRoot: string,
  dataDir?: string
): Promise<RemoveStorageResult> {
  return requireStorageBinding().removeProjectStorage(projectRoot, dataDir);
}

export async function upsertFilesBatch(
  projectRoot: string,
  files: FileUpsertInput[]
): Promise<BatchUpsertResult> {
  const needsNorm = files.some((f) => f.contentHash === null);
  const payload = needsNorm
    ? files.map((f) => (f.contentHash === null ? { ...f, contentHash: undefined } : f))
    : files;
  return requireStorageBinding().upsertFilesBatch(projectRoot, payload);
}

export async function deleteFilesBatch(
  projectRoot: string,
  relativePaths: string[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteFilesBatch(projectRoot, relativePaths);
}

export async function deleteFilesByPrefix(
  projectRoot: string,
  prefixes: string[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteFilesByPrefix(projectRoot, prefixes);
}

export async function pruneFilesBeforeRevision(
  projectRoot: string,
  minRevision: number
): Promise<number> {
  return requireStorageBinding().pruneFilesBeforeRevision(projectRoot, minRevision);
}

export async function renameStoredFile(
  projectRoot: string,
  oldRelativePath: string,
  newRelativePath: string,
  newFileName: string,
  newParentDir: string,
  newExtension: string,
  lastObservedRevision: number
): Promise<StoredFileRecord | null> {
  return requireStorageBinding().renameStoredFile(
    projectRoot,
    oldRelativePath,
    newRelativePath,
    newFileName,
    newParentDir,
    newExtension,
    lastObservedRevision
  );
}

export async function getFileByPath(
  projectRoot: string,
  relativePath: string
): Promise<StoredFileRecord | null> {
  return requireStorageBinding().getFileByPath(projectRoot, relativePath);
}

export async function getFilesByPaths(
  projectRoot: string,
  relativePaths: string[]
): Promise<FilesBatchLookupResult> {
  return requireStorageBinding().getFilesByPaths(projectRoot, relativePaths);
}

export async function getFilesByDirectory(
  projectRoot: string,
  parentDir: string,
  options?: FileQueryOptions
): Promise<StoredFileRecord[]> {
  return requireStorageBinding().getFilesByDirectory(projectRoot, parentDir, options);
}

export async function getFilesByExtension(
  projectRoot: string,
  extension: string,
  options?: FileQueryOptions
): Promise<StoredFileRecord[]> {
  return requireStorageBinding().getFilesByExtension(projectRoot, extension, options);
}

export async function getStageState(
  projectRoot: string,
  stageId: string
): Promise<StageStateRecord | null> {
  return requireStorageBinding().getStageState(projectRoot, stageId);
}

export async function listStageStates(projectRoot: string): Promise<StageStateRecord[]> {
  return requireStorageBinding().listStageStates(projectRoot);
}

function normalizeStageStateInput(state: StageStateInput): StageStateInput {
  return {
    ...state,
    inputFingerprint: state.inputFingerprint ?? undefined,
    startedAtMs: state.startedAtMs ?? undefined,
    completedAtMs: state.completedAtMs ?? undefined,
    errorInfo: state.errorInfo ?? undefined,
    retryCount: state.retryCount ?? undefined,
    invalidationReason: state.invalidationReason ?? undefined,
    checkpointMeta: state.checkpointMeta ?? undefined,
  };
}

export async function updateStageState(
  projectRoot: string,
  state: StageStateInput
): Promise<StageStateRecord> {
  return requireStorageBinding().updateStageState(projectRoot, normalizeStageStateInput(state));
}

export async function updateStageStatesBatch(
  projectRoot: string,
  states: StageStateInput[]
): Promise<StageStateRecord[]> {
  return requireStorageBinding().updateStageStatesBatch(
    projectRoot,
    states.map(normalizeStageStateInput)
  );
}

export async function checkpointProjectStorage(
  projectRoot: string,
  mode?: "passive" | "full" | "restart" | "truncate"
): Promise<CheckpointResult> {
  return requireStorageBinding().checkpointProjectStorage(projectRoot, mode);
}

export async function verifyProjectStorage(
  projectRoot: string
): Promise<StorageVerificationResult> {
  return requireStorageBinding().verifyProjectStorage(projectRoot);
}

export async function getStorageStats(projectRoot: string): Promise<StorageStats> {
  return requireStorageBinding().getStorageStats(projectRoot);
}

export async function listFilesCursor(
  projectRoot: string,
  options?: FileCursorOptions
): Promise<StoredFileRecord[]> {
  return requireStorageBinding().listFilesCursor(projectRoot, options);
}

export async function listFilesByPrefixCursor(
  projectRoot: string,
  options: FilePrefixCursorOptions
): Promise<StoredFileRecord[]> {
  return requireStorageBinding().listFilesByPrefixCursor(projectRoot, options);
}

export async function getDirectoryEntryStats(
  projectRoot: string,
  parentDir: string
): Promise<DirectoryEntryStats> {
  return requireStorageBinding().getDirectoryEntryStats(projectRoot, parentDir);
}

export async function getLanguageCounts(projectRoot: string): Promise<LanguageCount[]> {
  return requireStorageBinding().getLanguageCounts(projectRoot);
}

export async function listExternalPackagesCursor(
  projectRoot: string,
  afterPackageName?: string,
  limit?: number
): Promise<string[]> {
  return requireStorageBinding().listExternalPackagesCursor(projectRoot, afterPackageName, limit);
}

export async function upsertClassificationsBatch(
  projectRoot: string,
  records: FileClassificationInput[]
): Promise<BatchUpsertResult> {
  return requireStorageBinding().upsertClassificationsBatch(projectRoot, records);
}

export async function getClassificationsByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<StoredClassificationRecord[]> {
  return requireStorageBinding().getClassificationsByFileIds(projectRoot, fileIds);
}

export async function listClassifications(
  projectRoot: string,
  options?: ClassificationQueryOptions
): Promise<StoredClassificationRecord[]> {
  return requireStorageBinding().listClassifications(projectRoot, options);
}

export async function deleteClassificationsByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteClassificationsByFileIds(projectRoot, fileIds);
}

export async function listParseCandidatesCursor(
  projectRoot: string,
  options?: ParseCandidateCursorOptions
): Promise<ParseCandidateRecord[]> {
  return requireStorageBinding().listParseCandidatesCursor(projectRoot, options);
}

export async function upsertParseResultsBatch(
  projectRoot: string,
  records: ParseResultInput[]
): Promise<BatchUpsertResult> {
  return requireStorageBinding().upsertParseResultsBatch(
    projectRoot,
    records.map((rec) => ({
      ...rec,
      contentHash: rec.contentHash ?? undefined,
      diagnosticsJson: rec.diagnosticsJson ?? undefined,
      astArtifact: rec.astArtifact ?? undefined,
    }))
  );
}

export async function getParseResultsByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<StoredParseResultRecord[]> {
  return requireStorageBinding().getParseResultsByFileIds(projectRoot, fileIds);
}

export async function listParseResults(
  projectRoot: string,
  options?: ParseResultQueryOptions
): Promise<StoredParseResultRecord[]> {
  return requireStorageBinding().listParseResults(projectRoot, options);
}

export async function getAstArtifactByFileId(
  projectRoot: string,
  fileId: number
): Promise<StoredAstArtifactRecord | null> {
  return requireStorageBinding().getAstArtifactByFileId(projectRoot, fileId);
}

export async function deleteParseResultsByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteParseResultsByFileIds(projectRoot, fileIds);
}

export async function listSymbolCandidatesCursor(
  projectRoot: string,
  options?: SymbolCandidateCursorOptions
): Promise<SymbolCandidateRecord[]> {
  return requireStorageBinding().listSymbolCandidatesCursor(projectRoot, options);
}

export async function replaceFileSymbolsBatch(
  projectRoot: string,
  bundles: FileSymbolBundleInput[]
): Promise<BatchUpsertResult> {
  return requireStorageBinding().replaceFileSymbolsBatch(
    projectRoot,
    bundles.map((b) => ({
      ...b,
      symbols: b.symbols.map((s) => ({
        ...s,
        parentSymbolId: s.parentSymbolId ?? undefined,
        semanticRole: s.semanticRole ?? undefined,
        semanticConfidence: s.semanticConfidence ?? undefined,
        semanticEvidence: s.semanticEvidence ?? undefined,
        visibility: s.visibility ?? undefined,
      })),
      imports: b.imports.map((imp) => ({
        ...imp,
        importedName: imp.importedName ?? undefined,
        localName: imp.localName ?? undefined,
      })),
      exports: b.exports.map((exp) => ({
        ...exp,
        exportedName: exp.exportedName ?? undefined,
        localName: exp.localName ?? undefined,
        localSymbolId: exp.localSymbolId ?? undefined,
        sourceSpecifier: exp.sourceSpecifier ?? undefined,
      })),
    }))
  );
}

export async function deleteSymbolsByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteSymbolsByFileIds(projectRoot, fileIds);
}

export async function replaceFileLiteralsBatch(projectRoot:string,bundles:FileLiteralBundleInput[]):Promise<LiteralReplaceResult>{
  return requireStorageBinding().replaceFileLiteralsBatch(projectRoot,bundles.map((bundle)=>({...bundle,indexStatus:bundle.indexStatus ?? undefined,literals:bundle.literals.map((literal)=>({...literal,ownerSymbolId:literal.ownerSymbolId ?? undefined,canonicalAlias:literal.canonicalAlias ?? undefined,regexpFlags:literal.regexpFlags ?? undefined}))})));
}
export async function deleteLiteralsByFileIds(projectRoot:string,fileIds:number[]):Promise<number>{return requireStorageBinding().deleteLiteralsByFileIds(projectRoot,fileIds);}
export async function listLiteralIndexFiles(projectRoot:string,offset=0,limit=200):Promise<LiteralIndexFileRecord[]>{return requireStorageBinding().listLiteralIndexFiles(projectRoot,offset,limit);}
export async function searchLiteralsPage(projectRoot:string,options:LiteralSearchOptions):Promise<LiteralSearchPage>{return requireStorageBinding().searchLiteralsPage(projectRoot,options);}

function normalizeStoredSymbolRecord(record: StoredSymbolRecord): StoredSymbolRecord {
  return {
    ...record,
    parentSymbolId: record.parentSymbolId ?? null,
    semanticRole: record.semanticRole ?? null,
    semanticConfidence: record.semanticConfidence ?? null,
    semanticEvidence: record.semanticEvidence ?? null,
    visibility: record.visibility ?? null,
    matchTier: record.matchTier ?? null,
  };
}

export async function getSymbolsByFileId(
  projectRoot: string,
  fileId: number,
  options?: SymbolPageOptions
): Promise<StoredSymbolRecord[]> {
  const records = await requireStorageBinding().getSymbolsByFileId(projectRoot, fileId, options);
  return records.map(normalizeStoredSymbolRecord);
}

export async function getSymbolById(
  projectRoot: string,
  symbolId: string
): Promise<StoredSymbolRecord | null> {
  const record = await requireStorageBinding().getSymbolById(projectRoot, symbolId);
  return record ? normalizeStoredSymbolRecord(record) : null;
}

export async function findSymbolsByName(
  projectRoot: string,
  options: SymbolSearchOptions
): Promise<StoredSymbolRecord[]> {
  const records = await requireStorageBinding().findSymbolsByName(projectRoot, options);
  return records.map(normalizeStoredSymbolRecord);
}

export async function getSymbolNameFileFrequencies(
  projectRoot: string,
  namesLower: string[]
): Promise<SymbolNameFrequencyRecord[]> {
  return requireStorageBinding().getSymbolNameFileFrequencies(projectRoot, namesLower);
}

export async function listSymbolsByKind(
  projectRoot: string,
  options: SymbolKindQueryOptions
): Promise<StoredSymbolRecord[]> {
  const records = await requireStorageBinding().listSymbolsByKind(projectRoot, options);
  return records.map(normalizeStoredSymbolRecord);
}

export async function listExportedSymbols(
  projectRoot: string,
  options?: ExportedSymbolQueryOptions
): Promise<StoredSymbolRecord[]> {
  const records = await requireStorageBinding().listExportedSymbols(projectRoot, options);
  return records.map(normalizeStoredSymbolRecord);
}

export async function getChildSymbols(
  projectRoot: string,
  parentSymbolId: string,
  options?: SymbolPageOptions
): Promise<StoredSymbolRecord[]> {
  const records = await requireStorageBinding().getChildSymbols(projectRoot, parentSymbolId, options);
  return records.map(normalizeStoredSymbolRecord);
}

export async function getParentSymbol(
  projectRoot: string,
  symbolId: string
): Promise<StoredSymbolRecord | null> {
  const record = await requireStorageBinding().getParentSymbol(projectRoot, symbolId);
  return record ? normalizeStoredSymbolRecord(record) : null;
}

export async function getImportsByFileId(
  projectRoot: string,
  fileId: number,
  options?: SymbolPageOptions
): Promise<StoredModuleImportRecord[]> {
  return requireStorageBinding().getImportsByFileId(projectRoot, fileId, options);
}

export async function getExportsByFileId(
  projectRoot: string,
  fileId: number,
  options?: SymbolPageOptions
): Promise<StoredModuleExportRecord[]> {
  return requireStorageBinding().getExportsByFileId(projectRoot, fileId, options);
}

export async function listDependencyCandidatesCursor(
  projectRoot: string,
  options?: DependencyCandidateCursorOptions
): Promise<DependencyCandidateRecord[]> {
  return requireStorageBinding().listDependencyCandidatesCursor(projectRoot, options);
}

export async function replaceFileDependenciesBatch(
  projectRoot: string,
  bundles: FileDependencyBundleInput[]
): Promise<BatchUpsertResult> {
  return requireStorageBinding().replaceFileDependenciesBatch(
    projectRoot,
    bundles.map((b) => ({
      ...b,
      dependencies: b.dependencies.map((d) => ({
        ...d,
        targetFileId: d.targetFileId ?? undefined,
        importedName: d.importedName ?? undefined,
        localName: d.localName ?? undefined,
        sourceExportName: d.sourceExportName ?? undefined,
        resolvedPackageName: d.resolvedPackageName ?? undefined,
        resolvedSubpath: d.resolvedSubpath ?? undefined,
        diagnostic: d.diagnostic ?? undefined,
      })),
    }))
  );
}

export async function deleteDependenciesByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteDependenciesByFileIds(projectRoot, fileIds);
}

export async function getDependencyConfigState(
  projectRoot: string
): Promise<DependencyConfigStateRecord | null> {
  return requireStorageBinding().getDependencyConfigState(projectRoot);
}

export async function saveDependencyConfigState(
  projectRoot: string,
  configFingerprint: string,
  resolutionMode: string,
  configJson: string,
  diagnosticsJson?: string | null
): Promise<DependencyConfigStateRecord> {
  return requireStorageBinding().saveDependencyConfigState(
    projectRoot,
    configFingerprint,
    resolutionMode,
    configJson,
    diagnosticsJson ?? undefined
  );
}

export async function getFileDependencies(
  projectRoot: string,
  fileId: number,
  options?: DependencyQueryOptions
): Promise<StoredDependencyRecord[]> {
  return requireStorageBinding().getFileDependencies(projectRoot, fileId, options);
}

export async function getFileDependents(
  projectRoot: string,
  targetFileId: number,
  options?: DependencyQueryOptions
): Promise<StoredDependencyRecord[]> {
  return requireStorageBinding().getFileDependents(projectRoot, targetFileId, options);
}

export async function listDependenciesByStatus(
  projectRoot: string,
  options?: DependencyQueryOptions
): Promise<StoredDependencyRecord[]> {
  return requireStorageBinding().listDependenciesByStatus(projectRoot, options);
}

export async function getDependencyCounts(
  projectRoot: string,
  fileId?: number | null
): Promise<DependencyCounts> {
  return requireStorageBinding().getDependencyCounts(projectRoot, fileId ?? undefined);
}

export async function findImportersByCandidatePaths(
  projectRoot: string,
  paths: string[],
  limit?: number,
  afterImporterFileId?: number
): Promise<number[]> {
  return requireStorageBinding().findImportersByCandidatePaths(
    projectRoot,
    paths,
    limit,
    afterImporterFileId
  );
}

export async function findImportersByTargetFileIds(
  projectRoot: string,
  targetFileIds: number[],
  limit?: number,
  afterImporterFileId?: number
): Promise<number[]> {
  return requireStorageBinding().findImportersByTargetFileIds(
    projectRoot,
    targetFileIds,
    limit,
    afterImporterFileId
  );
}

export async function getGraphNode(
  projectRoot: string,
  nodeId: string
): Promise<GraphNode | null> {
  return (await requireStorageBinding().getGraphNode(projectRoot, nodeId)) ?? null;
}

export async function getGraphNodeByEntity(
  projectRoot: string,
  entityType: GraphNodeType,
  entityId: string
): Promise<GraphNode | null> {
  return (await requireStorageBinding().getGraphNodeByEntity(projectRoot, entityType, entityId)) ?? null;
}

export async function getGraphEdges(
  projectRoot: string,
  nodeId: string,
  options?: GraphEdgeQueryOptions
): Promise<GraphEdge[]> {
  return requireStorageBinding().getGraphEdges(projectRoot, nodeId, options);
}

export async function getGraphEdgesPage(
  projectRoot: string,
  nodeId: string,
  options?: GraphEdgeQueryOptions
): Promise<GraphEdgePageResult> {
  return requireStorageBinding().getGraphEdgesPage(projectRoot, nodeId, options);
}

export async function getGraphNeighborhood(
  projectRoot: string,
  options: GraphNeighborhoodOptions
): Promise<GraphNeighborhoodResult> {
  return requireStorageBinding().getGraphNeighborhood(projectRoot, options);
}

export async function findGraphPath(
  projectRoot: string,
  options: GraphPathOptions
): Promise<GraphPathResult> {
  return requireStorageBinding().findGraphPath(projectRoot, options);
}

export async function getGraphStats(projectRoot: string): Promise<GraphStatsResult> {
  return requireStorageBinding().getGraphStats(projectRoot);
}

export async function listIsolatedFiles(
  projectRoot: string,
  options?: GraphQueryFilterOptions
): Promise<GraphNode[]> {
  return requireStorageBinding().listIsolatedFiles(projectRoot, options);
}

export async function listHighDegreeNodes(
  projectRoot: string,
  options?: GraphQueryFilterOptions
): Promise<GraphNodeDegreeRecord[]> {
  return requireStorageBinding().listHighDegreeNodes(projectRoot, options);
}

export async function getSymbolsInFile(
  projectRoot: string,
  fileId: number,
  limit?: number,
  offset?: number
): Promise<GraphNode[]> {
  return requireStorageBinding().getSymbolsInFile(projectRoot, fileId, limit, offset);
}

export async function getFilesRelatedToSymbol(
  projectRoot: string,
  symbolId: string,
  limit?: number
): Promise<GraphRelatedFileRecord[]> {
  return requireStorageBinding().getFilesRelatedToSymbol(projectRoot, symbolId, limit);
}

export async function listUnresolvedDependenciesGraph(
  projectRoot: string,
  options?: GraphQueryFilterOptions
): Promise<GraphUnresolvedDependencyRecord[]> {
  return requireStorageBinding().listUnresolvedDependenciesGraph(projectRoot, options);
}

export async function listGraphStateCandidatesCursor(
  projectRoot: string,
  afterFileId?: number,
  limit?: number
): Promise<number[]> {
  return requireStorageBinding().listGraphStateCandidatesCursor(projectRoot, afterFileId, limit);
}

export async function syncGraphFileStatesBatch(
  projectRoot: string,
  fileIds: number[],
  graphVersion: number
): Promise<GraphSyncBatchResult> {
  return requireStorageBinding().syncGraphFileStatesBatch(projectRoot, fileIds, graphVersion);
}

export async function verifyProjectGraph(
  projectRoot: string,
  expectedGraphVersion: number
): Promise<GraphVerificationResult> {
  return requireStorageBinding().verifyProjectGraph(projectRoot, expectedGraphVersion);
}

export async function upsertKnowledgeUnitsBatch(
  projectRoot: string,
  replaceFileIds: number[],
  units: KnowledgeUnitInput[]
): Promise<BatchUpsertResult> {
  return requireStorageBinding().upsertKnowledgeUnitsBatch(projectRoot, replaceFileIds, units);
}

export async function deleteKnowledgeUnitsByIds(
  projectRoot: string,
  unitIds: string[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().deleteKnowledgeUnitsByIds(projectRoot, unitIds);
}

export async function pruneStaleKnowledgeUnits(
  projectRoot: string,
  currentVersion: number,
  validNonFileUnitIds?: string[]
): Promise<BatchDeleteResult> {
  return requireStorageBinding().pruneStaleKnowledgeUnits(
    projectRoot,
    currentVersion,
    validNonFileUnitIds
  );
}

export async function getKnowledgeUnit(
  projectRoot: string,
  unitId: string
): Promise<StoredKnowledgeUnitRecord | null> {
  return (await requireStorageBinding().getKnowledgeUnit(projectRoot, unitId)) ?? null;
}

export async function getKnowledgeUnitsByEntity(
  projectRoot: string,
  entityType: string,
  entityId: string
): Promise<StoredKnowledgeUnitRecord[]> {
  return requireStorageBinding().getKnowledgeUnitsByEntity(projectRoot, entityType, entityId);
}

export async function listKnowledgeUnitsCursor(
  projectRoot: string,
  unitType?: string,
  afterUnitId?: string,
  limit?: number
): Promise<StoredKnowledgeUnitRecord[]> {
  return requireStorageBinding().listKnowledgeUnitsCursor(
    projectRoot,
    unitType,
    afterUnitId,
    limit
  );
}

export async function searchKnowledgeUnits(
  projectRoot: string,
  options: KnowledgeSearchOptions
): Promise<KnowledgeSearchHit[]> {
  return requireStorageBinding().searchKnowledgeUnits(projectRoot, options);
}

export async function searchKnowledgeUnitsPage(
  projectRoot: string,
  options: KnowledgeSearchOptions
): Promise<KnowledgeSearchPage> {
  return requireStorageBinding().searchKnowledgeUnitsPage(projectRoot, options);
}

export async function getKnowledgeIndexStats(
  projectRoot: string
): Promise<KnowledgeIndexStats> {
  return requireStorageBinding().getKnowledgeIndexStats(projectRoot);
}

// ── Schema v10 Persistent Symbol References ───────────────────────────────────

export interface SymbolReferenceInput {
  referenceId: string;
  fromSymbolId?: string | null;
  fromSymbolName?: string | null;
  fromSymbolLine?: number | null;
  targetFileId?: number | null;
  targetSymbolId?: string | null;
  targetSymbolName?: string | null;
  refKind: "calls_symbol" | "references_symbol" | "binds_handler" | "renders_component" | "dispatches_thunk" | string;
  resolutionStatus: "resolved" | "ambiguous" | "unresolved" | string;
  targetResolutionKind?: string | null;
  provenance: string;
  confidence: number;
  resolutionReason: string;
  sourceName: string;
  qualifierName?: string | null;
  callbackPropName?: string | null;
  isShadowedRoot: boolean;
  candidateCount: number;
  candidateTargetsJson?: string | null;
  startOffset: number;
  endOffset: number;
  line: number;
}

export interface FileReferenceBundleInput {
  fileId: number;
  parseFingerprint: string;
  exportSurfaceFingerprint: string;
  extractorVersion: number;
  resolverVersion: number;
  indexStatus?: "needs_indexing" | "indexed" | "stale" | "failed" | string;
  references: SymbolReferenceInput[];
}

export interface StoredSymbolReferenceRecord {
  projectId: string;
  referenceId: string;
  fileId: number;
  fromSymbolId: string | null;
  fromSymbolName: string | null;
  fromSymbolLine: number | null;
  targetFileId: number | null;
  targetSymbolId: string | null;
  targetSymbolName: string | null;
  refKind: string;
  resolutionStatus: string;
  targetResolutionKind: string | null;
  provenance: string;
  confidence: number;
  resolutionReason: string;
  sourceName: string;
  qualifierName: string | null;
  callbackPropName: string | null;
  isShadowedRoot: boolean;
  candidateCount: number;
  candidateTargetsJson: string | null;
  startOffset: number;
  endOffset: number;
  line: number;
  sourceParseFingerprint: string;
  createdAtMs: number;
  confidenceTier: "proven" | "likely" | "ambiguous";
}

export interface ReferenceIndexFileRecord {
  fileId: number;
  projectId: string;
  parseFingerprint: string;
  exportSurfaceFingerprint: string;
  extractorVersion: number;
  resolverVersion: number;
  indexStatus: string;
  referenceCount: number;
  resolvedCount: number;
  ambiguousCount: number;
  unresolvedCount: number;
  indexedAtMs: number;
}

export interface ReferenceQueryOptions {
  refKinds?: string[];
  resolvedOnly?: boolean;
  minConfidenceTier?: "proven" | "likely" | "ambiguous";
  limit?: number;
  offset?: number;
}

export interface ReferenceBatchReplaceResult {
  filesProcessed: number;
  referencesPersisted: number;
  noiseSkipped: number;
  durationMs: number;
}

export interface ReferenceDeleteResult {
  filesCleared: number;
  referencesDeleted: number;
  durationMs: number;
}

export async function replaceFileReferences(
  projectRoot: string,
  bundle: FileReferenceBundleInput
): Promise<ReferenceBatchReplaceResult> {
  return requireStorageBinding().replaceFileReferences(projectRoot, bundle);
}

export async function replaceFileReferencesBatch(
  projectRoot: string,
  bundles: FileReferenceBundleInput[]
): Promise<ReferenceBatchReplaceResult> {
  return requireStorageBinding().replaceFileReferencesBatch(projectRoot, bundles);
}

export async function deleteReferencesByFileIds(
  projectRoot: string,
  fileIds: number[]
): Promise<ReferenceDeleteResult> {
  return requireStorageBinding().deleteReferencesByFileIds(projectRoot, fileIds);
}

export async function queryOutgoingReferences(
  projectRoot: string,
  fileId: number,
  options?: ReferenceQueryOptions
): Promise<StoredSymbolReferenceRecord[]> {
  return requireStorageBinding().queryOutgoingReferences(projectRoot, fileId, options);
}

export async function queryIncomingReferencesBySymbol(
  projectRoot: string,
  targetSymbolId: string,
  options?: ReferenceQueryOptions
): Promise<StoredSymbolReferenceRecord[]> {
  return requireStorageBinding().queryIncomingReferencesBySymbol(projectRoot, targetSymbolId, options);
}

export async function queryIncomingReferencesByFile(
  projectRoot: string,
  targetFileId: number,
  options?: ReferenceQueryOptions
): Promise<StoredSymbolReferenceRecord[]> {
  return requireStorageBinding().queryIncomingReferencesByFile(projectRoot, targetFileId, options);
}

export async function getReferenceIndexFile(
  projectRoot: string,
  fileId: number
): Promise<ReferenceIndexFileRecord | null> {
  return (await requireStorageBinding().getReferenceIndexFile(projectRoot, fileId)) ?? null;
}

export async function listReferenceIndexFiles(
  projectRoot: string,
  indexStatus?: string,
  afterFileId?: number,
  limit?: number
): Promise<ReferenceIndexFileRecord[]> {
  return requireStorageBinding().listReferenceIndexFiles(projectRoot, indexStatus, afterFileId, limit);
}

/**
 * Returns the monotonic in-process SQLite write commit epoch for an open project storage
 * instance (even when idle, odd while a writer transaction commit is in progress),
 * or null if the native binding is unavailable or the project storage is not open.
 */
export function getStorageWriteEpoch(projectRoot: string): number | null {
  if (!nativeBinding || typeof nativeBinding.getStorageWriteEpoch !== "function") {
    return null;
  }
  try {
    return nativeBinding.getStorageWriteEpoch(projectRoot);
  } catch {
    return null;
  }
}
