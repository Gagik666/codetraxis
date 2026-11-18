import type { GraphEdgeType, KnowledgeUnitType, StoredKnowledgeUnitRecord } from "../../../native/codetraxisCore";

export const KNOWLEDGE_MODEL_VERSION = 2;
export const CONTEXT_PACK_SCHEMA_VERSION = 1;

export const HARD_MAX_TOKEN_BUDGET = 32_000;
export const DEFAULT_TOKEN_BUDGET = 4_000;
export const HARD_MAX_FILES = 30;
export const DEFAULT_MAX_FILES = 12;
export const HARD_MAX_SYMBOLS = 60;
export const DEFAULT_MAX_SYMBOLS = 24;
export const HARD_MAX_EXCERPTS = 40;
export const DEFAULT_MAX_EXCERPTS = 16;
export const HARD_MAX_DOC_EXCERPTS = 10;
export const DEFAULT_MAX_DOC_EXCERPTS = 4;
export const HARD_MAX_GRAPH_DEPTH = 3;
export const DEFAULT_GRAPH_DEPTH = 2;
export const HARD_MAX_GRAPH_EDGES = 200;
export const DEFAULT_MAX_GRAPH_EDGES = 60;
export const HARD_MAX_BYTES_READ = 2 * 1024 * 1024;
export const DEFAULT_MAX_BYTES_READ = 512 * 1024;
export const MAX_DOC_INDEX_BYTES = 512 * 1024;
export const MAX_DOC_SEARCHABLE_CHARS = 4_096;

export type RelevanceReason =
  | "exact_symbol_name"
  | "exact_file_name"
  | "exact_relative_path"
  | "matching_export"
  | "exact_package_name"
  | "prefix_match"
  | "lexical_match"
  | "fts_bm25_match"
  | "direct_dependency"
  | "imported_by"
  | "parent_symbol"
  | "child_symbol"
  | "declaring_file"
  | "import_neighbor"
  | "related_directory"
  | "related_documentation"
  | "unresolved_dependency"
  | "project_overview"
  | "focus_path_anchor"
  | "focus_symbol_anchor"
  | "ambiguous"
  | "non_exported_downweight"
  | "low_value_kind_downweight"
  | "test_file_demoted"
  | "symbol_ref_neighbor"
  | "symbol_ref_caller"
  | `specificity:${string}`;

export interface TokenCounter {
  readonly name: string;
  readonly isExact: boolean;
  countTokens(text: string): number;
}

export interface SemanticRetrievalCandidate {
  entityType: string;
  entityId: string;
  score: number;
  reason?: string;
}

/**
 * Optional boundary for future embedding/vector retrieval providers.
 * Not implemented in Phase 7.
 */
export interface SemanticRetrievalAdapter {
  readonly adapterId: string;
  retrieve?(
    projectId: string,
    normalizedQuery: string,
    limit: number
  ): Promise<SemanticRetrievalCandidate[]>;
}

export interface NormalizedQuery {
  originalQuery: string;
  normalizedText: string;
  quotedIdentifiers: string[];
  rawTokens: string[];
  meaningfulTokens: string[];
  expandedTokens: string[];
  ftsQuery: string;
}

export interface KnowledgeSearchRequestOptions {
  unitTypes?: KnowledgeUnitType[];
  limit?: number;
  maxGraphDepth?: number;
  includeGraphExpansion?: boolean;
  includeDocumentation?: boolean;
  includePackages?: boolean;
  signal?: AbortSignal;
}

export interface KnowledgeScoreBreakdown {
  exactScore: number;
  lexicalScore: number;
  structuralScore: number;
  kindWeight: number;
}

export interface KnowledgeSearchCandidate {
  unit: StoredKnowledgeUnitRecord;
  relevanceScore: number;
  relevanceReasons: RelevanceReason[];
  scoreBreakdown: KnowledgeScoreBreakdown;
  isAnchor?: boolean;
}

export interface KnowledgeSearchResult {
  projectId: string;
  originalQuery: string;
  normalizedQuery: string;
  fts5Enabled: boolean;
  totalCandidates: number;
  candidates: KnowledgeSearchCandidate[];
  cacheHit: boolean;
  durationMs: number;
  candidateFilesBeforeWindow?: number;
  candidateFilesAfterWindow?: number;
  inMemoryRefRelationships?: ContextRelationshipEntry[];
  graphEvidence?: GraphEvidenceEntry[];
  graphEvidenceDroppedCounts?: Record<string, number>;
  tokenBreakdown?: ContextTokenBreakdown;
}

export interface ContextBudgetOptions {
  focusPaths?: string[];
  focusSymbols?: string[];
  maxTokens?: number;
  maxFiles?: number;
  maxSymbols?: number;
  maxExcerpts?: number;
  maxDocExcerpts?: number;
  maxGraphDepth?: number;
  maxGraphEdges?: number;
  maxGraphTokens?: number;
  maxBytesRead?: number;
  allowStaleFallback?: boolean;
  unitTypes?: KnowledgeUnitType[];
  tokenCounter?: TokenCounter;
  signal?: AbortSignal;
}

export interface ResolvedContextBudget {
  maxTokens: number;
  maxFiles: number;
  maxSymbols: number;
  maxExcerpts: number;
  maxDocExcerpts: number;
  maxGraphDepth: number;
  maxGraphEdges: number;
  maxGraphTokens: number;
  maxBytesRead: number;
  allowStaleFallback: boolean;
}

export interface ContextUnitEntry {
  unitId: string;
  unitType: KnowledgeUnitType;
  entityType: string;
  entityId: string;
  title: string;
  summaryText: string;
  relevanceScore: number;
  relevanceReasons: RelevanceReason[];
  relativePath: string | null;
  fileId: number | null;
  symbolId: string | null;
  lineRange: { startLine: number; endLine: number } | null;
  metadata: Record<string, unknown>;
}

export interface ContextRelationshipEntry {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string | null;
  edgeType:
    | GraphEdgeType
    | "calls_symbol"
    | "references_symbol"
    | "binds_handler"
    | "renders_component"
    | "dispatches_thunk";
  sourceRecordId: string | null;
  sourceSpecifier: string | null;
  resolutionStatus: string | null;
  diagnostic: string | null;
}

export interface SourceExcerptEntry {
  excerptId: string;
  fileId: number;
  relativePath: string;
  kind: "source" | "documentation";
  startLine: number;
  endLine: number;
  sourceFingerprint: string | null;
  associatedSymbolIds: string[];
  text: string;
  estimatedTokens: number;
  stale: boolean;
  redaction: {
    redacted: boolean;
    redactionCount: number;
    categories: string[];
  };
}

export interface ContextCitation {
  citationId: string;
  entityType: string;
  entityId: string;
  relativePath: string | null;
  fileId: number | null;
  startLine: number | null;
  endLine: number | null;
  sourceFingerprint: string | null;
}

export interface OmittedContextItem {
  entityType: string;
  entityId: string;
  title: string;
  relativePath: string | null;
  reason: string;
}

export interface GraphEvidenceEntry {
  evidenceId: string;
  sourceFile: string;
  lineRange: { startLine: number; endLine: number };
  fromSymbol: string | null;
  targetFile: string;
  targetSymbol: string;
  targetSymbolId: string;
  edgeType:
    | "calls_symbol"
    | "references_symbol"
    | "binds_handler"
    | "renders_component"
    | "dispatches_thunk";
  resolutionReason: string;
  confidence: number;
  confidenceTier?: "proven" | "likely" | "ambiguous";
  hop: number;
  targetInDegree: number;
  relevanceScore: number;
  selectionReason: string;
  estimatedTokens: number;
}

export interface ContextTokenBreakdown {
  sourceTokens: number;
  graphEvidenceTokens: number;
  relationshipTokens: number;
  totalEstimatedTokens: number;
}

export interface ContextPack {
  schemaVersion: number;
  projectId: string;
  originalQuery: string;
  normalizedQuery: string;
  projectIndexRevision: number;
  graphRevision: number;
  tokenBudget: number;
  estimatedTokenCount: number;
  tokenEstimator: {
    name: string;
    isExact: boolean;
  };
  budgetUsed: ResolvedContextBudget;
  relevantFiles?: import("./relevantFiles").DerivedRelevantFile[];
  units: ContextUnitEntry[];
  relationships: ContextRelationshipEntry[];
  excerpts: SourceExcerptEntry[];
  citations: ContextCitation[];
  omittedItems: OmittedContextItem[];
  warnings: string[];
  truncationMetadata: {
    truncated: boolean;
    omittedCount: number;
    bytesRead: number;
  };
  redactionSummary: {
    redactedExcerpts: number;
    totalRedactions: number;
    excludedSensitiveFiles: number;
    categories: string[];
  };
  cacheHit: boolean;
  durationMs: number;
  candidateFilesBeforeWindow?: number;
  candidateFilesAfterWindow?: number;
  inMemoryRefRelationships?: ContextRelationshipEntry[];
  graphEvidence?: GraphEvidenceEntry[];
  graphEvidenceDroppedCounts?: Record<string, number>;
  tokenBreakdown?: ContextTokenBreakdown;
}
