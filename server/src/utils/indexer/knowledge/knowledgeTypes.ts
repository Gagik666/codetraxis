import type { GraphEdgeType, KnowledgeUnitType, StoredKnowledgeUnitRecord } from "../../../native/codetraxisCore";
import type { StructuredTaskRequest, TaskPlan } from "./taskPlanner";
import type { VerifiedStructuralSlice, StructuralSliceBatch } from "./structuralSlice";
import type { FrameworkEvidencePack } from "./adapters/adapterCore";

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
  | "literal_exact"
  | "literal_decoded"
  | "literal_canonical_alias"
  | "literal_fragment"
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
  | "generic_symbol_downweight"
  | "numeric_symbol_downweight"
  | "generated_artifact_demoted"
  | "non_code_asset_demoted"
  | "non_executable_symbol_demoted"
  | "executable_entry_point"
  | "task_role_match"
  | "semantic_graph_neighbor"
  | "uncovered_role_expansion"
  | "verified_relationship_participant"
  | "multi_lane_corroborated"
  | "concept_conjunction_match"
  | "path_concept_match"
  | "test_file_demoted"
  | "symbol_ref_neighbor"
  | "symbol_ref_caller"
  | `lane:${string}`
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
  taskPlan?: TaskPlan;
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

export interface WorkflowGraphEvidence {
  edges: ContextRelationshipEntry[];
  expandedRoots: string[];
}

export interface KnowledgeSearchResult {
  workflowGraph?: WorkflowGraphEvidence;
  projectId: string;
  originalQuery: string;
  normalizedQuery: string;
  fts5Enabled: boolean;
  totalCandidates: number;
  totalCandidatesIsExact: boolean;
  hasMore: boolean;
  truncated: boolean;
  truncationReason?: string;
  candidates: KnowledgeSearchCandidate[];
  cacheHit: boolean;
  durationMs: number;
  candidateFilesBeforeWindow?: number;
  candidateFilesAfterWindow?: number;
  verifiedRelCountsByFileId?: Record<number, number>;
  inMemoryRefRelationships?: ContextRelationshipEntry[];
  graphExpansionTruncations?: Array<{
    rootNodeId: string;
    reason: string;
  }>;
  graphEvidence?: GraphEvidenceEntry[];
  graphEvidenceDroppedCounts?: Record<string, number>;
  tokenBreakdown?: ContextTokenBreakdown;
  runtimeEvidence?: RuntimeEvidenceSection;
}

export interface ContextBudgetOptions {
  task?: StructuredTaskRequest;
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
  /**
   * When true, assembleContextPack enforces only independent retrieval and
   * verification resource limits (maxFiles, maxSymbols, maxGraphEdges,
   * maxExcerpts, maxBytesRead) and defers final token budgeting to the
   * authoritative serialized response selector.
   */
  deferTokenBudget?: boolean;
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

export interface VerifiedSymbolSite {
  name: string;
  line: number;
  relativePath: string;
  sourceFingerprint: string;
}

export interface ContextRelationshipEntry {
  verifiedSite?: {
    provenance: "static_reference_index";
    referenceId: string;
    source: VerifiedSymbolSite;
    target: VerifiedSymbolSite;
    memberName?: string;
    relationshipSemantics?: string;
    referenceProvenance?: string;
  };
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
  evidenceProvenance?: {
    kind: "reference_site";
    referenceId: string;
    edgeType: string;
    confidence: number;
    provenance: string;
  };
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
  structuralTokens?: number;
  adapterTokens?: number;
  totalEstimatedTokens: number;
}

export interface RuntimeEvidenceItem {
  eventId: string;
  eventType: "network" | "error" | "console";
  subtype?: string;
  timestamp: number;
  streamId: string | null;
  sequence: number | null;
  severity: "info" | "warn" | "error" | "fatal";
  provenance: "runtime_observed";
  transport?: string | null;
  method?: string;
  url?: string;
  transportState?: string | null;
  httpStatus?: number | null;
  httpOutcome?: string | null;
  durationMs?: number | null;
  level?: string;
  errorName?: string;
  message?: string;
  stackPreview?: string;
  sourceLocation?: {
    projectId: string;
    relativePath: string;
    line: number;
    column: number;
    functionName?: string;
    resolution: string;
    provenance: "runtime_correlated";
  };
}

export interface RuntimeEvidenceSection {
  enabled: true;
  items: RuntimeEvidenceItem[];
  selectedCount: number;
  omittedCount: number;
  estimatedTokens: number;
  budgetTokens: number;
  tokenEstimator: string;
  sourceQueryTruncation: {
    truncated: boolean;
    omittedBeforeRanking: number;
    sources: Array<{
      source: "network" | "error" | "console_error" | "console_warn";
      totalMatched: number;
      evaluated: number;
      truncated: boolean;
    }>;
  };
}

export type EvidenceCoverageStatus = "verified" | "partial" | "missing";

export type EvidenceVerificationStatus = "verified" | "none" | "ambiguous" | "stale";
export type EvidenceEnumerationStatus =
  | "exhausted"
  | "partial"
  | "not_attempted"
  | "unsupported"
  | "stale";
export type EvidenceSelectionStatus = "complete" | "partial" | "not_applicable";

export interface EvidenceFacetScope {
  evidenceDomain: "static_index" | "source_snapshot" | "runtime_observation";
  targetSymbolId?: string;
  direction?: "incoming" | "outgoing" | "self";
  relationshipKinds?: string[];
  runtimeCompleteness: "not_inferred";
}

export interface EvidenceFacetCoverage {
  facetId: string;
  scope: EvidenceFacetScope;
  supportedSemantics: string[];
  verification: {
    status: EvidenceVerificationStatus;
    verifiedCount: number;
    ambiguousCount: number;
    staleCount: number;
    provenance: string[];
  };
  enumeration: {
    status: EvidenceEnumerationStatus;
    discoveredCount: number;
    omissionReasons: string[];
  };
  selection: {
    status: EvidenceSelectionStatus;
    eligibleCount: number;
    selectedCount: number;
    omittedCount: number;
    omissionReasons: string[];
  };
}

export interface ContextEvidenceTargetCoverage {
  symbolId: string;
  symbolName: string;
  role: string;
  method: string;
  endpointPath: string;
  definition: EvidenceCoverageStatus;
  methodEvidence: EvidenceCoverageStatus;
  endpoint: EvidenceCoverageStatus;
  directCallers: EvidenceCoverageStatus;
  higherLevelCallers: EvidenceCoverageStatus;
  facets: {
    definition: EvidenceFacetCoverage;
    method: EvidenceFacetCoverage;
    endpoint: EvidenceFacetCoverage;
    directCallers: EvidenceFacetCoverage;
    higherLevelCallers: EvidenceFacetCoverage;
  };
}

export type EvidenceObligationKind =
  | "entity_identity"
  | "source_proof"
  | "relationship_path"
  | "incoming_usages"
  | "outgoing_effects"
  | "state_transition"
  | "architecture_structure"
  | "runtime_observation";

export type EvidenceObligationPriority = "required" | "optional";

export type EvidenceDeliveryStatus = "delivered" | "partial" | "deferred" | "none";

export type EvidenceObligationStatus =
  | "satisfied"
  | "partial"
  | "missing"
  | "ambiguous"
  | "unsupported"
  | "stale"
  | "truncated";

export interface EvidenceObligationCoverage {
  obligationId: string;
  kind: EvidenceObligationKind;
  priority: EvidenceObligationPriority;
  targetId?: string;
  targetLabel?: string;
  resolvedEntityIds?: string[];
  status: EvidenceObligationStatus;
  verification: EvidenceVerificationStatus | "unsupported";
  enumeration: EvidenceEnumerationStatus;
  delivery: EvidenceDeliveryStatus;
  counts: {
    discovered: number;
    verified: number;
    delivered: number;
    deferred: number;
  };
  evidenceIds?: string[];
  reasons: string[];
}

export type TaskSufficiencyStatus =
  | "sufficient"
  | "partially_sufficient"
  | "insufficient"
  | "blocked";

export type TaskStoppingReason =
  | "required_obligations_satisfied"
  | "missing_evidence"
  | "ambiguous_target"
  | "unsupported_semantics"
  | "stale_index_or_source"
  | "resource_limit_reached"
  | "deferred_to_continuation";

export interface TaskSufficiencySummary {
  scope: "task_plan";
  status: TaskSufficiencyStatus;
  exhaustive: boolean;
  requiredSatisfied: number;
  requiredTotal: number;
  optionalSatisfied: number;
  optionalTotal: number;
  stoppingReason: TaskStoppingReason;
  blockingReasons: string[];
}

export interface ContextEvidenceCoverage {
  status: "complete" | "partial";
  targets: ContextEvidenceTargetCoverage[];
  limits: {
    budgetExceeded: boolean;
    relationshipsTruncated: boolean;
    excerptsTruncated: boolean;
    queryLimited: boolean;
  };
  obligations?: EvidenceObligationCoverage[];
  sufficiency?: TaskSufficiencySummary;
  obligationsDeferred?: boolean;
}

export interface ContextSuggestedNextQuery {
  kind: "callers";
  targetSymbolId: string;
}

export interface ContextPack {
  schemaVersion: number;
  projectId: string;
  originalQuery: string;
  taskPlan?: TaskPlan;
  taskPlanExecution?: {
    lanes: Array<{ lane: string; status: "executed" | "skipped" | "unsupported"; calls: number; reason?: string }>;
    facets: Array<{ facet: string; status: "attempted" | "partial" | "not_attempted"; reason?: string }>;
    totalCalls: number;
    unresolvedSemantics?: string[];
  };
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
  evidenceCoverage?: ContextEvidenceCoverage;
  suggestedNextQuery?: ContextSuggestedNextQuery;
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
  verifiedRelCountsByFileId?: Record<number, number>;
  inMemoryRefRelationships?: ContextRelationshipEntry[];
  graphEvidence?: GraphEvidenceEntry[];
  graphEvidenceDroppedCounts?: Record<string, number>;
  tokenBreakdown?: ContextTokenBreakdown;
  runtimeEvidence?: RuntimeEvidenceSection;
  structuralSlices?: VerifiedStructuralSlice[];
  structuralSliceCoverage?: {
    requestedCallsites: number;
    publishedCallsites: number;
    verifiedCallsites: number;
    partialCallsites: number;
    staleCallsites: number;
    omittedCallsites: number;
    limitations: string[];
  };
  structuralSliceMetrics?: StructuralSliceBatch["metrics"] & { publishedEstimatedTokens: number };
  frameworkEvidence?: FrameworkEvidencePack;
  frameworkEvidenceAdapters?: FrameworkEvidencePack[];
  agentVisiblePayloadEstimate?: {
    serializedBytes: number;
    estimatedTokens: number;
    responseSerializedBytes?: number;
    responseEstimatedTokens?: number;
    includesResponseEnvelope?: boolean;
    estimator: string;
    isExact: boolean;
    includesRuntimeEvidence: boolean;
    requestedTokenBudget: number;
    withinRequestedTokenBudget: boolean;
  };
  budgetSelection?: {
    status: "complete" | "partial";
    selectedCount: number;
    omittedCount: number;
    omissionReason: "serialized_budget" | null;
    selectedByFacet: Record<string, number>;
    omittedByKind: Record<string, number>;
    candidateLimitReached: boolean;
    cancelled: boolean;
    discoveredCount?: number;
    verifiedCount?: number;
    deliveredCount?: number;
    deliveredVerifiedCount?: number;
    deferredCount?: number;
    upstreamOmittedCount?: number;
    compactedMetadataFields?: string[];
  };
}
