import { verifySourceUnchangedBeforeCommit } from "../stages/sourceReader";
import { verifyRelationshipSites } from "./relationshipVerification";
import { explorationDepth, neighborhoodSteps } from "./workflowGraph";
import path from "node:path";
import {
  findSymbolsByName,
  getAstArtifactByFileId,
  getExportsByFileId,
  getFileDependencies,
  getFileDependents,
  getGraphEdges,
  getGraphEdgesPage,
  getGraphNeighborhood,
  getGraphNode,
  getGraphNodeByEntity,
  getSymbolById,
  getStorageStats,
  getSymbolNameFileFrequencies,
  getSymbolsByFileId,
  getSymbolsInFile,
  getFilesRelatedToSymbol,
  getFileByPath,
  getKnowledgeIndexStats,
  getKnowledgeUnit,
  getKnowledgeUnitsByEntity,
  listFilesCursor,
  listParseResults,
  listReferenceIndexFiles,
  queryOutgoingReferences,
  queryIncomingReferencesBySymbol,
  searchKnowledgeUnits,
  searchKnowledgeUnitsPage,
  searchLiteralsPage,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNode,
  type KnowledgeSearchHit,
  type KnowledgeSearchLane,
  type LiteralSearchPage,
  type StoredDependencyRecord,
  type StoredKnowledgeUnitRecord,
  type StoredModuleExportRecord,
  type StoredSymbolRecord,
  type StoredSymbolReferenceRecord,
} from "../../../native/codetraxisCore";
import type { IndexPipelineManager } from "../indexPipelineManager";
import type { StageStorageFacade } from "../stageTypes";
import { decodeAstDocument, type NormalizedAstDocument } from "../parsers/parserTypes";
import {
  extractReferencesFromAst,
  resolveExtractedReferences,
  type ExtractedRefKind,
  type ResolvedAstReference,
} from "../symbols/referenceExtractor";
import {
  CONTEXT_PACK_SCHEMA_VERSION,
  DEFAULT_GRAPH_DEPTH,
  DEFAULT_MAX_BYTES_READ,
  DEFAULT_MAX_DOC_EXCERPTS,
  DEFAULT_MAX_EXCERPTS,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_GRAPH_EDGES,
  DEFAULT_MAX_SYMBOLS,
  DEFAULT_TOKEN_BUDGET,
  HARD_MAX_BYTES_READ,
  HARD_MAX_DOC_EXCERPTS,
  HARD_MAX_EXCERPTS,
  HARD_MAX_FILES,
  HARD_MAX_GRAPH_DEPTH,
  HARD_MAX_GRAPH_EDGES,
  HARD_MAX_SYMBOLS,
  HARD_MAX_TOKEN_BUDGET,
  KNOWLEDGE_MODEL_VERSION,
  type ContextBudgetOptions,
  type ContextCitation,
  type EvidenceEnumerationStatus,
  type ContextEvidenceCoverage,
  type ContextPack,
  type ContextRelationshipEntry,
  type ContextTokenBreakdown,
  type ContextUnitEntry,
  type GraphEvidenceEntry,
  type KnowledgeScoreBreakdown,
  type KnowledgeSearchCandidate,
  type KnowledgeSearchRequestOptions,
  type WorkflowGraphEvidence,
  type KnowledgeSearchResult,
  type OmittedContextItem,
  type RelevanceReason,
  type ResolvedContextBudget,
  type SourceExcerptEntry,
  type TokenCounter,
} from "./knowledgeTypes";
import {
  deriveEvidenceFacetCoverage,
  evaluateTaskEvidenceObligations,
  legacyCoverageStatus,
} from "./evidenceCoverage";
import {
  ContextSourceReadCache,
  SourceSnapshotChangedError,
  readVerifiedRedactedExcerpt,
} from "./sourceExcerptReader";
import {
  ADDITIONAL_SYMBOL_FILE_BONUS,
  deriveRelevantFiles,
  MAX_EXTRA_SYMBOL_BONUSES,
  MAX_RELEVANT_FILES,
} from "./relevantFiles";
import {
  ApproxCharTokenCounter,
  escapeFtsToken,
  inferHttpRequestTargets,
  isGenericIdentifierToken,
  isNumericOnlyToken,
  normalizeSearchQuery,
  type HttpRequestTargetHint,
} from "./tokenizer";
import { isSensitivePath } from "../../security/secretRedactor";
import {
  createTaskPlan,
  decomposeTaskQuery,
  type StructuralRole,
  type TaskConceptGroup,
  type TaskDecomposition,
  type TaskPlan,
} from "./taskPlanner";
import {
  applyPhase10cCandidateRanking,
  classifyArtifactCategory,
  inferStructuralRolesForCandidate,
  isCallerOrImpactIntent,
  queryExplicitlyMentionsAssetsOrIcons,
  queryExplicitlyMentionsGeneratedIntegration,
  queryExplicitlyMentionsStyles,
  queryExplicitlyMentionsTests,
  rankRelationshipsForTask,
  selectValidatedGraphAnchors,
  SEMANTIC_EDGE_TYPE_SET,
  SEMANTIC_WORKFLOW_EDGE_TYPES,
} from "./semanticRanking";
import {
  StructuralSliceBuilder,
  type ServiceTransportLink,
  type StructuralCallsiteInput,
} from "./structuralSlice";

// Fixed anchor limits for Commit b2 (locked prior to eval):
// - Anchors can claim at most 50% of maxFiles / maxSymbols slots (>=1) so general
//   query results always retain half the structural budget.
// - Ambiguous focusSymbol names pin at most 2 highest-ranked matches and carry "ambiguous".
const MAX_ANCHOR_FILE_SHARE = 0.5;
const MAX_ANCHOR_SYMBOL_SHARE = 0.5;
const MAX_AMBIGUOUS_PER_FOCUS_SYMBOL = 2;
const ANCHOR_FILE_SCORE = 300;
const ANCHOR_SYMBOL_SCORE = 310;
const ANCHOR_AMBIGUOUS_SYMBOL_SCORE = 260;
const ANCHOR_DECLARING_FILE_SCORE = 240;

// Fixed data-driven specificity constants for Commit b3 (locked prior to eval):
// - Bounded candidate batch for symbol DF lookup (max 200 unique names).
// - Smooth IDF over distinct file counts (unscaled when df <= 2, clamped to [0.25, 1.0]).
// - Existing index signal multipliers (no word list):
//   * non-exported symbol: 0.72
//   * low-value structural kinds (parameter, property, enum_member): 0.55
//   * type-only declarations (interface, type_alias): 0.85
//   * value variables/constants: 0.90
const MAX_SYMBOL_DF_QUERY_NAMES = 200;
const IDF_UNSCALED_DF_THRESHOLD = 2;
const IDF_FLOOR = 0.25;
const IDF_CEILING = 1.0;
const NON_EXPORTED_MULTIPLIER = 0.72;
const LOW_VALUE_KIND_MULTIPLIER = 0.55;
const TYPE_DECL_KIND_MULTIPLIER = 0.85;
const VARIABLE_KIND_MULTIPLIER = 0.9;
const MIN_COMBINED_SPECIFICITY_FACTOR = 0.15;
const MAX_COMBINED_SPECIFICITY_FACTOR = 1.0;

// Import-expansion baseline prototype constants (Step 2, flag-gated via CODETRAXIS_IMPORT_EXPANSION_BASELINE=1, off by default)
const MAX_IMPORT_EXPANSION_ANCHORS = 4;
const MAX_IMPORT_FANOUT_PER_DIR = 6;
const MAX_IMPORT_NEIGHBORS_PER_ANCHOR = 8;
const IMPORT_NEIGHBOR_DECAY = 0.65;

// Phase A candidate-retrieval experimental constants (flag-gated, off by default)
const TEST_FILE_DEMOTE_FACTOR = 0.45;
const MAX_SYMBOLS_PER_FILE_IN_WINDOW = 4;

// Phase C in-memory expansion constants (flag-gated, off by default; never tuned on frozen NMF)
const MAX_REF_EXPANSION_ANCHORS = 4;
const MAX_REF_HOP1_PER_ANCHOR = 6;
const MAX_REF_HOP2_PER_BRANCH = 3;
const REF_CALL_HOP1_DECAY = 0.72;
const REF_DATA_HOP1_DECAY = 0.62;
const REF_HOP2_DECAY = 0.67;

// Two-layer ContextPack & relevance-aware hub policy constants (flag-gated, off by default)
const MAX_TWO_LAYER_EVIDENCE_ITEMS = 12;
const MAX_TWO_LAYER_TOKEN_SHARE = 0.2;
const HUB_DEGREE_PIVOT = 6;
const MIN_DEGREE_FACTOR = 0.2;
const UNANCHORED_RENDER_HUB_DROP_DEGREE = 12;
const MAX_OUTGOING_PER_ANCHOR = 8;
const MAX_ENDPOINT_CALL_REFS = 8;
const MAX_ENDPOINT_TARGETS = 4;
const MAX_ENDPOINT_OUTGOING_REFS = 12;
const REFERENCE_SITE_CONTEXT_LINES = 3;
const MAX_OWNER_CHAIN_DEPTH = 8;
const MAX_ENCLOSING_OWNER_CANDIDATES = 8;

interface EndpointPlannedExcerpt {
  fileId: number;
  relativePath: string;
  startLine: number;
  endLine: number;
  associatedSymbolIds: string[];
  reference?: StoredSymbolReferenceRecord;
  targetSymbolId: string;
  evidenceRole: "definition" | "endpoint_definition" | "direct_caller" | "higher_level_caller" | "literal_site";
}

interface EndpointEvidenceTarget {
  symbolId: string;
  symbolName: string;
  method: string;
  endpointPath: string;
  directQueryLimited: boolean;
  higherLevelQueryLimited: boolean;
  directReferenceIds: string[];
  higherLevelReferenceIds: string[];
  endpointReferenceIds: string[];
  directEnumerationStatus: EvidenceEnumerationStatus;
  higherLevelEnumerationStatus: EvidenceEnumerationStatus;
  directRetrievalOmissionReasons: string[];
  higherLevelRetrievalOmissionReasons: string[];
}
const EDGE_TYPE_FANIN_LIMITS: Record<ExtractedRefKind, number> = {
  dispatches_thunk: 10,
  calls_symbol: 8,
  references_symbol: 8,
  binds_handler: 6,
  renders_component: 4,
};

function getExpTwoLayerGraph(): boolean {
  return process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH === "1";
}

function getExpHubPolicy(): boolean {
  return process.env.CODETRAXIS_EXP_HUB_POLICY === "1";
}

function isTraversalOwnerSymbol(symbol: StoredSymbolRecord): boolean {
  if (symbol.isExported) return true;
  return (
    symbol.kind === "function" ||
    symbol.kind === "method" ||
    symbol.kind === "arrow_function" ||
    symbol.kind === "function_declaration" ||
    symbol.kind === "constructor"
  );
}

function resolveEnclosingTraversalOwner(
  symbols: StoredSymbolRecord[],
  sourceSymbolId: string | null,
  sourceLine: number
): StoredSymbolRecord | null {
  const byId = new Map(symbols.map((symbol) => [symbol.symbolId, symbol]));
  const source = sourceSymbolId ? byId.get(sourceSymbolId) : undefined;

  let current = source;
  const visited = new Set<string>();
  for (let depth = 0; current?.parentSymbolId && depth < MAX_OWNER_CHAIN_DEPTH; depth++) {
    if (visited.has(current.parentSymbolId)) return null;
    visited.add(current.parentSymbolId);
    const parent = byId.get(current.parentSymbolId);
    if (!parent) break;
    if (isTraversalOwnerSymbol(parent)) return parent;
    current = parent;
  }

  const sourceStart = source?.startLine ?? sourceLine;
  const sourceEnd = source?.endLine ?? sourceLine;
  const enclosing = symbols
    .filter(
      (symbol) =>
        symbol.symbolId !== sourceSymbolId &&
        symbol.startLine <= sourceStart &&
        symbol.endLine >= sourceEnd &&
        (symbol.startLine < sourceStart || symbol.endLine > sourceEnd) &&
        isTraversalOwnerSymbol(symbol)
    )
    .sort((a, b) => {
      const aSpan = a.endLine - a.startLine;
      const bSpan = b.endLine - b.startLine;
      if (aSpan !== bSpan) return aSpan - bSpan;
      return a.symbolId.localeCompare(b.symbolId);
    })
    .slice(0, MAX_ENCLOSING_OWNER_CANDIDATES);

  if (enclosing.length === 0) return null;
  const narrowestSpan = enclosing[0]!.endLine - enclosing[0]!.startLine;
  const equallyNarrow = enclosing.filter(
    (symbol) => symbol.endLine - symbol.startLine === narrowestSpan
  );
  return equallyNarrow.length === 1 ? equallyNarrow[0]! : null;
}

function getConfiguredGraphTokenBound(maxTokens: number, optBound?: number): number {
  const envRaw = Number(process.env.CODETRAXIS_TWO_LAYER_MAX_GRAPH_TOKENS ?? "0");
  const fallback = Math.floor(maxTokens * MAX_TWO_LAYER_TOKEN_SHARE);
  const raw =
    typeof optBound === "number" && Number.isFinite(optBound)
      ? optBound
      : Number.isFinite(envRaw) && envRaw > 0
        ? envRaw
        : fallback;
  return clamp(Math.trunc(raw), 0, maxTokens);
}

function scoreResolvedConfidence(reason: string): number {
  switch (reason) {
    case "resolved_import":
    case "resolved_import_overload":
    case "resolved_local":
      return 0.95;
    case "resolved_barrel_reexport":
    case "resolved_object_property":
    case "resolved_rtk_thunk_lifecycle":
    case "resolved_imported_instance_member_call":
    case "resolved_imported_instance_member_ref":
      return 0.9;
    case "resolved_namespace_member":
    case "resolved_alias_chain":
      return 0.85;
    default:
      return 0.8;
  }
}

function getExpFileWindow(): boolean {
  return process.env.CODETRAXIS_EXP_FILE_WINDOW === "1";
}

function getExpFileWindowRawLimit(limit: number): number {
  const override = Number(process.env.CODETRAXIS_EXP_FILE_WINDOW_RAW_LIMIT ?? "0");
  if (Number.isFinite(override) && override > 0) {
    return Math.min(200, Math.max(limit * 4, Math.trunc(override)));
  }
  return Math.min(120, limit * 4);
}

function getExpDemoteTests(): boolean {
  return process.env.CODETRAXIS_EXP_DEMOTE_TESTS === "1";
}

function getExpCorrectedImport(): boolean {
  return process.env.CODETRAXIS_EXP_CORRECTED_IMPORT === "1";
}

import {
  REFERENCE_EXTRACTOR_VERSION,
  REFERENCE_RESOLVER_VERSION,
} from "../stages/referenceIndexStage";

function getExpSymbolRefGraph(): boolean {
  return process.env.CODETRAXIS_EXP_SYMBOL_REF_GRAPH === "1";
}

function getExpPersistentRefs(): boolean {
  return process.env.CODETRAXIS_EXP_PERSISTENT_REFS === "1";
}

function isTestOrSnapshotPath(relPath: string): boolean {
  return /(?:^|\/)(?:__tests__|__snapshots__|tests?|specs?)(?:\/|$)|\.(?:test|spec)\.[^/]+$|\.snap$/i.test(
    relPath
  );
}

function queryConcernsTests(query: string): boolean {
  return /\b(?:tests?|specs?|jest|vitest|mocha|snapshots?|snap|coverage|mocks?)\b/i.test(query);
}

function getDiagSpecMode(): string {
  return process.env.CODETRAXIS_DIAG_SPEC_MODE || "all";
}

function getImportReserveSlots(): number {
  const raw = Number(process.env.CODETRAXIS_IMPORT_RESERVE_SLOTS ?? "0");
  return Number.isFinite(raw) ? Math.max(0, Math.min(4, Math.trunc(raw))) : 0;
}

function isBarrelOrTypeHubPath(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  return (
    base === "index.ts" ||
    base === "index.tsx" ||
    base === "index.js" ||
    base === "index.jsx" ||
    base === "index.mjs" ||
    base === "index.cjs" ||
    base === "types.ts" ||
    base === "types.tsx" ||
    base.endsWith(".d.ts")
  );
}

function clampFloat(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function applySymbolSpecificityWeighting(
  cand: KnowledgeSearchCandidate,
  dfFiles: number,
  totalProjectFiles: number
): KnowledgeSearchCandidate {
  if (cand.unit.unitType !== "symbol" || cand.isAnchor) {
    return cand;
  }
  const meta = safeJsonParse(cand.unit.metadataJson);
  const nFiles = Math.max(2, totalProjectFiles);

  let idfFactor = 1.0;
  if (dfFiles > IDF_UNSCALED_DF_THRESHOLD) {
    const denom = Math.log((nFiles + 1) / 2);
    const rawIdf = denom > 0 ? Math.log((nFiles + 1) / (dfFiles + 1)) / denom : 1.0;
    idfFactor = clampFloat(rawIdf, IDF_FLOOR, IDF_CEILING);
  }

  const diagSpecMode = getDiagSpecMode();
  const disableNonExported = diagSpecMode === "no_non_exported" || diagSpecMode === "neither";
  const disableVariableKind = diagSpecMode === "no_variable_kind" || diagSpecMode === "neither";

  const isExported = Boolean(meta.isExported);
  const exportMultiplier = disableNonExported || isExported ? 1.0 : NON_EXPORTED_MULTIPLIER;

  const kind = typeof meta.kind === "string" ? meta.kind : "";
  let kindMultiplier = 1.0;
  let kindReason: RelevanceReason | null = null;
  if (kind === "parameter" || kind === "property" || kind === "enum_member") {
    kindMultiplier = LOW_VALUE_KIND_MULTIPLIER;
    kindReason = "low_value_kind_downweight";
  } else if (kind === "interface" || kind === "type_alias") {
    kindMultiplier = TYPE_DECL_KIND_MULTIPLIER;
  } else if (!disableVariableKind && (kind === "variable" || kind === "constant")) {
    kindMultiplier = VARIABLE_KIND_MULTIPLIER;
  }

  const combinedFactor = Number(
    clampFloat(
      idfFactor * exportMultiplier * kindMultiplier,
      MIN_COMBINED_SPECIFICITY_FACTOR,
      MAX_COMBINED_SPECIFICITY_FACTOR
    ).toFixed(2)
  );

  const reasons = new Set<RelevanceReason>(cand.relevanceReasons);
  reasons.add(`specificity:${combinedFactor.toFixed(2)}`);
  if (exportMultiplier < 1.0) reasons.add("non_exported_downweight");
  if (kindReason) reasons.add(kindReason);

  return {
    ...cand,
    relevanceScore: Number((cand.relevanceScore * combinedFactor).toFixed(2)),
    relevanceReasons: Array.from(reasons),
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("ContextPack request aborted");
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

class BoundedLruCache<V> {
  private readonly map = new Map<string, { value: V; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number
  ) {}

  public get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  public set(key: string, value: V, estimatedBytes: number): void {
    const bytes = Math.max(64, estimatedBytes);
    if (bytes > this.maxBytes) return;
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(key);
    }
    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
  }

  public clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  public stats(): { entries: number; bytes: number } {
    return { entries: this.map.size, bytes: this.totalBytes };
  }
}

function resolveBudget(opts?: ContextBudgetOptions): ResolvedContextBudget {
  const maxTokens = clamp(opts?.maxTokens ?? DEFAULT_TOKEN_BUDGET, 200, HARD_MAX_TOKEN_BUDGET);
  return {
    maxTokens,
    maxFiles: clamp(opts?.maxFiles ?? DEFAULT_MAX_FILES, 1, HARD_MAX_FILES),
    maxSymbols: clamp(opts?.maxSymbols ?? DEFAULT_MAX_SYMBOLS, 1, HARD_MAX_SYMBOLS),
    maxExcerpts: clamp(opts?.maxExcerpts ?? DEFAULT_MAX_EXCERPTS, 1, HARD_MAX_EXCERPTS),
    maxDocExcerpts: clamp(opts?.maxDocExcerpts ?? DEFAULT_MAX_DOC_EXCERPTS, 0, HARD_MAX_DOC_EXCERPTS),
    maxGraphDepth: clamp(opts?.maxGraphDepth ?? DEFAULT_GRAPH_DEPTH, 0, HARD_MAX_GRAPH_DEPTH),
    maxGraphEdges: clamp(opts?.maxGraphEdges ?? DEFAULT_MAX_GRAPH_EDGES, 0, HARD_MAX_GRAPH_EDGES),
    maxGraphTokens: getConfiguredGraphTokenBound(maxTokens, opts?.maxGraphTokens),
    maxBytesRead: clamp(opts?.maxBytesRead ?? DEFAULT_MAX_BYTES_READ, 4_096, HARD_MAX_BYTES_READ),
    allowStaleFallback: Boolean(opts?.allowStaleFallback),
  };
}

function kindPriorityWeight(unit: StoredKnowledgeUnitRecord, meta: Record<string, unknown>): number {
  switch (unit.unitType) {
    case "symbol":
      return meta.isExported ? 15 : 10;
    case "file":
      return 8;
    case "module":
      return 7;
    case "documentation":
      return 6;
    case "directory":
      return 4;
    case "external_package":
      return 3;
    case "project_overview":
      return 2;
    default:
      return 1;
  }
}

function buildConceptFtsClause(terms: string[]): string {
  const parts = terms
    .filter((t) => /^[a-z0-9_$]{2,}$/i.test(t))
    .slice(0, 4)
    .map((t) => `${escapeFtsToken(t)}*`);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!;
  return `(${parts.join(" OR ")})`;
}

function buildMultiLaneSearchSpecs(
  decomposition: TaskDecomposition,
  fallbackFtsQuery: string
): {
  lanes: KnowledgeSearchLane[];
  broadFtsQuery: string | undefined;
} {
  const concepts = decomposition.conceptGroups;
  if (!decomposition.isNaturalLanguageTask && concepts.length < 2) {
    return {
      lanes: [],
      broadFtsQuery: fallbackFtsQuery || undefined,
    };
  }

  const lanes: KnowledgeSearchLane[] = [];

  // 1. Conjunctive FTS5 lanes across top concept pairs (high precision for multi-stage flows)
  const pairIndices: Array<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];
  for (const [i, j] of pairIndices) {
    const a = concepts[i];
    const b = concepts[j];
    if (!a || !b) continue;
    const clauseA = buildConceptFtsClause(a.terms);
    const clauseB = buildConceptFtsClause(b.terms);
    if (!clauseA || !clauseB) continue;
    lanes.push({
      laneId: `conjunctive:${a.concept}+${b.concept}`,
      ftsQuery: `${clauseA} AND ${clauseB}`,
      limit: 24,
    });
  }

  // 2. Per-concept FTS5 lanes (bounded so every workflow stage gets dedicated candidate slots)
  for (const c of concepts.slice(0, 4)) {
    const clause = buildConceptFtsClause(c.terms);
    if (!clause) continue;
    lanes.push({
      laneId: `concept:${c.concept}`,
      ftsQuery: clause,
      limit: 20,
    });
  }

  // 3. Path/title substring lanes for top concepts (require >= 4 chars to avoid spurious substring matches)
  for (const c of concepts.slice(0, 4)) {
    const pathTerms = c.terms
      .filter((t) => t.length >= 4 && !isNumericOnlyToken(t) && !isGenericIdentifierToken(t))
      .slice(0, 3);
    if (pathTerms.length === 0) continue;
    lanes.push({
      laneId: `path:${c.concept}`,
      pathTerms,
      limit: 20,
    });
  }

  // Cleaned broad FTS query: combine salient concept terms with fallback query terms so long
  // symptom descriptions never lose trailing keywords
  const salientTerms = Array.from(
    new Set(
      concepts
        .flatMap((c) => c.terms)
        .filter((t) => /^[a-z0-9_$]{3,}$/i.test(t) && !isNumericOnlyToken(t))
    )
  ).slice(0, 12);
  const cleanedBroadFts =
    salientTerms.length > 0
      ? salientTerms.map((t) => `${escapeFtsToken(t)}*`).join(" OR ")
      : fallbackFtsQuery;

  return {
    lanes: lanes.slice(0, 12),
    broadFtsQuery: cleanedBroadFts || undefined,
  };
}

function scoreUnitCandidate(
  hit: KnowledgeSearchHit,
  rawTokens: string[],
  meaningfulTokens: string[],
  scoringOpts?: {
    isNaturalLanguageTask?: boolean;
    conceptGroups?: TaskConceptGroup[];
  }
): KnowledgeSearchCandidate {
  const unit = hit.unit;
  const meta = safeJsonParse(unit.metadataJson);
  const reasons = new Set<RelevanceReason>();
  const titleLower = unit.title.toLowerCase();
  const relLower = (unit.relativePath ?? "").toLowerCase();
  const entityLower = unit.entityId.toLowerCase();
  const searchableLower = unit.searchableText.toLowerCase();
  const isNlTask = Boolean(scoringOpts?.isNaturalLanguageTask);
  const conceptGroups = scoringOpts?.conceptGroups ?? [];

  const titleIsNumeric = unit.unitType === "symbol" && isNumericOnlyToken(unit.title);
  const titleIsGeneric = unit.unitType === "symbol" && isGenericIdentifierToken(unit.title);

  let exactScore = 0;
  let lexicalScore = 0;
  let structuralScore = 0;
  const kindWeight = kindPriorityWeight(unit, meta);

  for (const qt of rawTokens) {
    const ql = qt.toLowerCase();
    if (!ql) continue;
    if (unit.unitType === "symbol" && titleLower === ql) {
      if (isNlTask && (titleIsNumeric || titleIsGeneric)) {
        // Do not award exact_symbol_name +100 to generic or numeric symbols in natural-language tasks
        continue;
      }
      exactScore = Math.max(exactScore, 100);
      reasons.add("exact_symbol_name");
      if (meta.isExported) reasons.add("matching_export");
    } else if ((unit.unitType === "file" || unit.unitType === "documentation") && relLower === ql) {
      exactScore = Math.max(exactScore, 95);
      reasons.add("exact_relative_path");
    } else if ((unit.unitType === "file" || unit.unitType === "documentation") && titleLower === ql) {
      exactScore = Math.max(exactScore, 90);
      reasons.add("exact_file_name");
    } else if (unit.unitType === "external_package" && entityLower === ql) {
      exactScore = Math.max(exactScore, 80);
      reasons.add("exact_package_name");
    } else if (unit.unitType === "directory" && (relLower === ql || titleLower === ql)) {
      exactScore = Math.max(exactScore, 75);
      reasons.add("related_directory");
    } else if (
      Array.isArray(meta.exportedSymbols) &&
      meta.exportedSymbols.some((e) => {
        const expLower = String(e).toLowerCase();
        if (expLower !== ql) return false;
        if (isNlTask && (isNumericOnlyToken(expLower) || isGenericIdentifierToken(expLower))) return false;
        return true;
      })
    ) {
      exactScore = Math.max(exactScore, 85);
      reasons.add("matching_export");
    } else if (titleLower.startsWith(ql) && (!isNlTask || (!isGenericIdentifierToken(ql) && !isNumericOnlyToken(ql)))) {
      lexicalScore = Math.max(lexicalScore, 45);
      reasons.add("prefix_match");
    }
  }

  if (hit.matchSource === "fts5") {
    reasons.add("fts_bm25_match");
    const bm25Boost = hit.bm25Rank < 0 ? Math.min(60, 12 + (-hit.bm25Rank) * 3.5) : 12;
    lexicalScore += bm25Boost;
  } else if (hit.matchSource === "path_lane") {
    reasons.add("path_concept_match");
    lexicalScore += 28;
  } else if (hit.matchSource === "like_fallback") {
    reasons.add("lexical_match");
    lexicalScore += 18;
  }

  // Multi-lane corroboration & lane provenance
  const matchedLanes = hit.matchedLanes ?? [];
  if (matchedLanes.length > 0) {
    let conjunctiveCount = 0;
    let pathLaneCount = 0;
    for (const laneId of matchedLanes.slice(0, 6)) {
      if (laneId.startsWith("conjunctive:")) {
        conjunctiveCount++;
        reasons.add("concept_conjunction_match");
      } else if (laneId.startsWith("path:")) {
        pathLaneCount++;
        reasons.add("path_concept_match");
      }
      if (reasons.size < 16) {
        reasons.add(`lane:${laneId}`);
      }
    }
    if (conjunctiveCount > 0) {
      lexicalScore += Math.min(48, conjunctiveCount * 24);
    }
    if (pathLaneCount > 0 && hit.matchSource !== "path_lane") {
      structuralScore += Math.min(24, pathLaneCount * 12);
    }
    if ((hit.distinctLaneCount ?? matchedLanes.length) >= 2) {
      reasons.add("multi_lane_corroborated");
      lexicalScore += Math.min(36, ((hit.distinctLaneCount ?? matchedLanes.length) - 1) * 10);
    }
  }

  // Multi-concept coverage bonus (rewards files/symbols participating in multiple task concepts)
  if (conceptGroups.length > 0) {
    let matchedConcepts = 0;
    let titleOrPathConceptHits = 0;
    for (const group of conceptGroups) {
      const inTitleOrPath = group.terms.some(
        (term) => titleLower.includes(term) || relLower.includes(term)
      );
      const inSearchable = !inTitleOrPath && group.terms.some((term) => searchableLower.includes(term));
      if (inTitleOrPath || inSearchable) {
        matchedConcepts++;
        if (inTitleOrPath) titleOrPathConceptHits++;
      }
    }
    if (matchedConcepts >= 2) {
      lexicalScore += Math.min(60, (matchedConcepts - 1) * 20);
    }
    if (titleOrPathConceptHits > 0) {
      structuralScore += Math.min(30, titleOrPathConceptHits * 12);
    }
  }

  if (meaningfulTokens.length > 0) {
    let matchedCount = 0;
    for (const tok of meaningfulTokens) {
      if (titleLower.includes(tok) || relLower.includes(tok) || searchableLower.includes(tok)) {
        matchedCount++;
      }
    }
    if (matchedCount > 0) {
      reasons.add("lexical_match");
      lexicalScore += Math.round((30 * matchedCount) / meaningfulTokens.length);
    }
  }

  if (unit.unitType === "documentation") reasons.add("related_documentation");
  if (unit.unitType === "project_overview") reasons.add("project_overview");

  let totalScore = exactScore + lexicalScore + structuralScore + kindWeight;

  // Downweight numeric-only and generic single-word symbols for natural-language tasks
  if (isNlTask && unit.unitType === "symbol") {
    if (titleIsNumeric) {
      totalScore *= 0.15;
      reasons.add("numeric_symbol_downweight");
    } else if (titleIsGeneric) {
      totalScore *= 0.35;
      reasons.add("generic_symbol_downweight");
    }
  }

  const breakdown: KnowledgeScoreBreakdown = {
    exactScore,
    lexicalScore: Number(lexicalScore.toFixed(2)),
    structuralScore: Number(structuralScore.toFixed(2)),
    kindWeight,
  };

  return {
    unit,
    relevanceScore: Number(totalScore.toFixed(2)),
    relevanceReasons: Array.from(reasons),
    scoreBreakdown: breakdown,
  };
}

/**
 * Coordinates project-scoped bounded Knowledge Search and ContextPack assembly.
 */
export class ProjectKnowledgeService {
  private readonly unitCache = new BoundedLruCache<StoredKnowledgeUnitRecord>(512, 2 * 1024 * 1024);
  private readonly searchCache = new BoundedLruCache<KnowledgeSearchResult>(128, 2 * 1024 * 1024);
  private readonly contextPackCache = new BoundedLruCache<{ pack: ContextPack; fingerprints: Array<[string, string]> }>(64, 4 * 1024 * 1024);
  private readonly symbolDfCache = new BoundedLruCache<number>(4096, 512 * 1024);
  private inMemoryRefIndex: {
    revisionKey: string;
    outByFileId: Map<number, ResolvedAstReference[]>;
    inByFileId: Map<number, ResolvedAstReference[]>;
    inBySymbolId: Map<string, ResolvedAstReference[]>;
    targetInFileDegreeBySymbolId: Map<string, number>;
    targetInFileDegreeByFileId: Map<number, number>;
    depsByImporterFileId: Map<number, StoredDependencyRecord[]>;
    filePathById: Map<number, string>;
    fileIdByPath: Map<string, number>;
    buildMs: number;
  } | null = null;

  constructor(
    private readonly projectRoot: string,
    private readonly pipelineManager?: IndexPipelineManager
  ) {}

  public clearCaches(): void {
    this.unitCache.clear();
    this.searchCache.clear();
    this.contextPackCache.clear();
    this.symbolDfCache.clear();
    this.inMemoryRefIndex = null;
  }

  private async getOrBuildInMemoryRefIndex(revisionKey: string) {
    const usePersistent = getExpPersistentRefs();
    const cacheKey = `${revisionKey}:${usePersistent ? "persistent" : "memory"}`;
    if (this.inMemoryRefIndex && this.inMemoryRefIndex.revisionKey === cacheKey) {
      return this.inMemoryRefIndex;
    }
    const t0 = performance.now();
    const allFiles: Array<{ fileId: number; entryType: string; relativePath: string }> = [];
    let afterFileId = 0;
    for (;;) {
      const page = await listFilesCursor(this.projectRoot, { afterFileId, limit: 2000 });
      if (page.length === 0) break;
      for (const f of page) allFiles.push(f);
      afterFileId = page[page.length - 1]!.fileId;
    }

    const filePathById = new Map<number, string>();
    const fileIdByPath = new Map<string, number>();
    for (const f of allFiles) {
      if (f.entryType !== "file") continue;
      filePathById.set(f.fileId, f.relativePath);
      fileIdByPath.set(f.relativePath, f.fileId);
    }

    const depsByImporterFileId = new Map<number, StoredDependencyRecord[]>();
    let resolvedAll: ResolvedAstReference[] = [];

    if (usePersistent) {
      // Phase 5: Read persisted resolved references from SQLite v10 storage,
      // strictly enforcing freshness against current parse_fingerprint and extractor/resolver versions.
      const parseFpByFileId = new Map<number, string>();
      let pOffset = 0;
      for (;;) {
        const pPage = await listParseResults(this.projectRoot, {
          status: "completed",
          limit: 1000,
          offset: pOffset,
        });
        for (const p of pPage) {
          parseFpByFileId.set(p.fileId, p.parseFingerprint);
        }
        if (pPage.length < 1000) break;
        pOffset += pPage.length;
      }

      const freshFileIds: number[] = [];
      let refAfterId = 0;
      for (;;) {
        const refPage = await listReferenceIndexFiles(
          this.projectRoot,
          "indexed",
          refAfterId,
          1000
        );
        for (const rf of refPage) {
          if (rf.fileId > refAfterId) refAfterId = rf.fileId;
          const curFp = parseFpByFileId.get(rf.fileId);
          if (
            curFp &&
            rf.parseFingerprint === curFp &&
            rf.extractorVersion === REFERENCE_EXTRACTOR_VERSION &&
            rf.resolverVersion === REFERENCE_RESOLVER_VERSION
          ) {
            freshFileIds.push(rf.fileId);
          }
        }
        if (refPage.length < 1000) break;
      }

      const referencePageSize = 1000;
      const loadResolvedReferences = async (fileId: number): Promise<StoredSymbolReferenceRecord[]> => {
        const all: StoredSymbolReferenceRecord[] = [];
        for (let offset = 0;; offset += referencePageSize) {
          const page = await queryOutgoingReferences(this.projectRoot, fileId, {
            resolvedOnly: true,
            limit: referencePageSize,
            offset,
          });
          all.push(...page);
          if (page.length < referencePageSize) return all;
        }
      };

      for (let i = 0; i < freshFileIds.length; i += 32) {
        const chunk = freshFileIds.slice(i, i + 32);
        const chunkResults = await Promise.all(chunk.map(loadResolvedReferences));
        for (const rows of chunkResults) {
          for (const row of rows) {
            resolvedAll.push({
              fileId: row.fileId,
              fromSymbolName: row.fromSymbolName,
              fromSymbolLine: row.fromSymbolLine,
              refKind: row.refKind as ResolvedAstReference["refKind"],
              sourceName: row.sourceName,
              qualifierName: row.qualifierName,
              callbackPropName: row.callbackPropName,
              shadowedRoot: row.isShadowedRoot,
              provenance: row.provenance as ResolvedAstReference["provenance"],
              startOffset: row.startOffset,
              endOffset: row.endOffset,
              line: row.line,
              status: "resolved",
              targetFileId: row.targetFileId,
              targetSymbolId: row.targetSymbolId,
              targetSymbolName: row.targetSymbolName,
              targetResolutionKind:
                (row.targetResolutionKind as ResolvedAstReference["targetResolutionKind"]) ??
                undefined,
              candidateCount: row.candidateCount,
              reason: row.resolutionReason,
            });
          }
        }
      }
    } else {
      const symbolsByFileId = new Map<number, StoredSymbolRecord[]>();
      const exportsByFileId = new Map<number, StoredModuleExportRecord[]>();
      const docsByFileId = new Map<number, NormalizedAstDocument>();
      const extractedAll = [];

      const loadAllPages = async <T>(
        loadPage: (offset: number, limit: number) => Promise<T[]>,
        pageSize: number
      ): Promise<T[]> => {
        const all: T[] = [];
        for (let offset = 0;; offset += pageSize) {
          const page = await loadPage(offset, pageSize);
          all.push(...page);
          if (page.length < pageSize) return all;
        }
      };

      for (const f of allFiles) {
        if (f.entryType !== "file") continue;
        const [syms, deps, exps, art] = await Promise.all([
          loadAllPages(
            (offset, limit) => getSymbolsByFileId(this.projectRoot, f.fileId, { limit, offset }),
            500
          ),
          loadAllPages(
            (offset, limit) =>
              getFileDependencies(this.projectRoot, f.fileId, {
                includeTypeOnly: true,
                limit,
                offset,
              }),
            200
          ),
          loadAllPages(
            (offset, limit) => getExportsByFileId(this.projectRoot, f.fileId, { limit, offset }),
            200
          ),
          getAstArtifactByFileId(this.projectRoot, f.fileId),
        ]);
        symbolsByFileId.set(f.fileId, syms);
        depsByImporterFileId.set(f.fileId, deps);
        exportsByFileId.set(f.fileId, exps);
        if (art) {
          const doc = decodeAstDocument(art.payload, art.compression);
          docsByFileId.set(f.fileId, doc);
          const refs = extractReferencesFromAst(doc, f.fileId, syms);
          for (const r of refs) extractedAll.push(r);
        }
      }

      resolvedAll = resolveExtractedReferences(extractedAll, {
        symbolsByFileId,
        depsByImporterFileId,
        exportsByFileId,
        docsByFileId,
        filePathById,
        fileIdByPath,
      });
    }

    const outByFileId = new Map<number, ResolvedAstReference[]>();
    const inByFileId = new Map<number, ResolvedAstReference[]>();
    const inBySymbolId = new Map<string, ResolvedAstReference[]>();
    const callerFilesBySymbolId = new Map<string, Set<number>>();
    const callerFilesByTargetFileId = new Map<number, Set<number>>();
    const dedup = new Set<string>();

    for (const r of resolvedAll) {
      // Strictly exclude ambiguous, unresolved, missing-target, and same-file self-loops
      if (r.status !== "resolved" || r.targetFileId == null || r.targetSymbolId == null) continue;
      if (r.targetFileId === r.fileId) continue;

      let symCallers = callerFilesBySymbolId.get(r.targetSymbolId);
      if (!symCallers) {
        symCallers = new Set<number>();
        callerFilesBySymbolId.set(r.targetSymbolId, symCallers);
      }
      symCallers.add(r.fileId);

      let fileCallers = callerFilesByTargetFileId.get(r.targetFileId);
      if (!fileCallers) {
        fileCallers = new Set<number>();
        callerFilesByTargetFileId.set(r.targetFileId, fileCallers);
      }
      fileCallers.add(r.fileId);

      const key = `${r.fileId}|${r.refKind}|${r.targetFileId}|${r.targetSymbolId}`;
      if (dedup.has(key)) continue;
      dedup.add(key);

      let outList = outByFileId.get(r.fileId);
      if (!outList) {
        outList = [];
        outByFileId.set(r.fileId, outList);
      }
      outList.push(r);

      let inList = inByFileId.get(r.targetFileId);
      if (!inList) {
        inList = [];
        inByFileId.set(r.targetFileId, inList);
      }
      inList.push(r);

      let inSymList = inBySymbolId.get(r.targetSymbolId);
      if (!inSymList) {
        inSymList = [];
        inBySymbolId.set(r.targetSymbolId, inSymList);
      }
      inSymList.push(r);
    }

    const targetInFileDegreeBySymbolId = new Map<string, number>();
    for (const [sid, set] of callerFilesBySymbolId.entries()) {
      targetInFileDegreeBySymbolId.set(sid, set.size);
    }
    const targetInFileDegreeByFileId = new Map<number, number>();
    for (const [fid, set] of callerFilesByTargetFileId.entries()) {
      targetInFileDegreeByFileId.set(fid, set.size);
    }

    const buildMs = Number((performance.now() - t0).toFixed(2));
    this.inMemoryRefIndex = {
      revisionKey: cacheKey,
      outByFileId,
      inByFileId,
      inBySymbolId,
      targetInFileDegreeBySymbolId,
      targetInFileDegreeByFileId,
      depsByImporterFileId,
      filePathById,
      fileIdByPath,
      buildMs,
    };
    return this.inMemoryRefIndex;
  }

  private async buildTwoLayerGraphEvidence(params: {
    revisionKey: string;
    query: string;
    meaningfulTokens: string[];
    candidates: KnowledgeSearchCandidate[];
    budget: ResolvedContextBudget;
    counter: TokenCounter;
    hubPolicyEnabled: boolean;
  }): Promise<{
    candidateItems: GraphEvidenceEntry[];
    totalCandidateTokens: number;
    droppedCounts: Record<string, number>;
  }> {
    const {
      revisionKey,
      query,
      meaningfulTokens,
      candidates,
      budget,
      counter,
      hubPolicyEnabled,
    } = params;
    const refIdx = await this.getOrBuildInMemoryRefIndex(revisionKey);
    const queryAboutTests = queryConcernsTests(query);
    const queryTokensLower = new Set(meaningfulTokens.map((t) => t.toLowerCase()));
    const droppedCounts: Record<string, number> = {};
    const drop = (reason: string) => {
      droppedCounts[reason] = (droppedCounts[reason] ?? 0) + 1;
    };

    const sortedCands = candidates
      .slice()
      .sort((a, b) => b.relevanceScore - a.relevanceScore || a.unit.unitId.localeCompare(b.unit.unitId));

    const anchorFiles: Array<{
      fileId: number;
      score: number;
      symIds: string[];
      symNames: Set<string>;
    }> = [];
    const anchorByFid = new Map<number, (typeof anchorFiles)[number]>();
    const explicitAnchorSymIds = new Set<string>();
    const explicitAnchorSymNamesLower = new Set<string>();
    const explicitAnchorFids = new Set<number>();

    for (const c of sortedCands) {
      const fid = c.unit.fileId;
      const rel = c.unit.relativePath ?? "";
      if (fid == null || isSensitivePath(rel) || isBarrelOrTypeHubPath(rel)) continue;
      if (!queryAboutTests && isTestOrSnapshotPath(rel)) continue;

      const isLexicalOrExplicitAnchor =
        Boolean(c.isAnchor) || c.scoreBreakdown.exactScore > 0 || c.scoreBreakdown.lexicalScore > 0;
      if (isLexicalOrExplicitAnchor) {
        explicitAnchorFids.add(fid);
        if (c.unit.unitType === "symbol") {
          explicitAnchorSymIds.add(c.unit.entityId);
          explicitAnchorSymNamesLower.add(c.unit.title.toLowerCase());
        }
      }

      let entry = anchorByFid.get(fid);
      if (!entry) {
        if (anchorFiles.length >= MAX_REF_EXPANSION_ANCHORS) continue;
        entry = {
          fileId: fid,
          score: c.relevanceScore,
          symIds: [],
          symNames: new Set<string>(),
        };
        anchorByFid.set(fid, entry);
        anchorFiles.push(entry);
      } else if (c.relevanceScore > entry.score) {
        entry.score = c.relevanceScore;
      }

      if (c.unit.unitType === "symbol") {
        entry.symIds.push(c.unit.entityId);
        entry.symNames.add(c.unit.title);
      }
    }

    const isQueryAnchorTarget = (r: ResolvedAstReference): boolean => {
      if (r.targetSymbolId && explicitAnchorSymIds.has(r.targetSymbolId)) return true;
      if (r.targetFileId != null && explicitAnchorFids.has(r.targetFileId)) return true;
      const symLower = (r.targetSymbolName ?? r.sourceName).toLowerCase();
      return explicitAnchorSymNamesLower.has(symLower) || queryTokensLower.has(symLower);
    };

    const scoreEdge = (
      r: ResolvedAstReference,
      anchorScore: number,
      hop: number,
      exactAnchorSymCaller: boolean
    ): { ok: boolean; score: number; inDegree: number; selectionReason: string } => {
      const srcPath = refIdx.filePathById.get(r.fileId) ?? "";
      const tgtPath = refIdx.filePathById.get(r.targetFileId!) ?? "";
      if (!srcPath || !tgtPath || isSensitivePath(srcPath) || isSensitivePath(tgtPath)) {
        drop("dropped:sensitive_or_missing_path");
        return { ok: false, score: 0, inDegree: 0, selectionReason: "" };
      }
      if (isBarrelOrTypeHubPath(srcPath) || isBarrelOrTypeHubPath(tgtPath)) {
        drop("dropped:barrel_or_type_hub");
        return { ok: false, score: 0, inDegree: 0, selectionReason: "" };
      }
      if (!queryAboutTests && (isTestOrSnapshotPath(srcPath) || isTestOrSnapshotPath(tgtPath))) {
        drop("dropped:test_file_for_non_test_query");
        return { ok: false, score: 0, inDegree: 0, selectionReason: "" };
      }

      const inDegree = r.targetSymbolId
        ? refIdx.targetInFileDegreeBySymbolId.get(r.targetSymbolId) ?? 1
        : refIdx.targetInFileDegreeByFileId.get(r.targetFileId!) ?? 1;

      const queryTarget = isQueryAnchorTarget(r);
      const baseDecay =
        r.refKind === "references_symbol" || r.refKind === "binds_handler"
          ? REF_DATA_HOP1_DECAY
          : REF_CALL_HOP1_DECAY;
      const hopDecay = hop === 1 ? baseDecay : baseDecay * REF_HOP2_DECAY;

      if (!hubPolicyEnabled) {
        return {
          ok: true,
          score: Number((anchorScore * hopDecay).toFixed(2)),
          inDegree,
          selectionReason: hop === 1 ? "included:uncontrolled_hop1" : "included:uncontrolled_hop2",
        };
      }

      if (
        r.refKind === "renders_component" &&
        inDegree > UNANCHORED_RENDER_HUB_DROP_DEGREE &&
        !queryTarget
      ) {
        drop("dropped:high_indegree_unanchored_render_hub");
        return { ok: false, score: 0, inDegree, selectionReason: "" };
      }

      let degreeFactor = 1.0;
      if (inDegree > HUB_DEGREE_PIVOT && !queryTarget) {
        degreeFactor = Math.max(
          MIN_DEGREE_FACTOR,
          1 / (1 + Math.log2(inDegree / HUB_DEGREE_PIVOT))
        );
      }

      const anchorBoost = exactAnchorSymCaller
        ? 1.25
        : queryTarget
          ? 1.15
          : 1.0;

      const reasonTag = exactAnchorSymCaller
        ? "included:exact_anchor_symbol_caller"
        : queryTarget && inDegree > HUB_DEGREE_PIVOT
          ? "included:query_anchor_high_degree_target"
          : hop === 1
            ? "included:hop1_domain_ref"
            : "included:hop2_domain_ref";

      return {
        ok: true,
        score: Number((anchorScore * hopDecay * degreeFactor * anchorBoost).toFixed(2)),
        inDegree,
        selectionReason: reasonTag,
      };
    };

    const collected = new Map<
      string,
      {
        ref: ResolvedAstReference;
        hop: number;
        inDegree: number;
        relevanceScore: number;
        selectionReason: string;
      }
    >();

    const tryRecord = (
      r: ResolvedAstReference,
      hop: number,
      scored: { ok: boolean; score: number; inDegree: number; selectionReason: string }
    ): boolean => {
      if (!scored.ok) return false;
      const dedupKey = `${r.fileId}:${r.targetFileId}:${r.refKind}:${r.targetSymbolId}`;
      const prev = collected.get(dedupKey);
      if (prev) {
        drop("dropped:duplicate_relationship");
        if (scored.score > prev.relevanceScore) {
          prev.relevanceScore = scored.score;
          prev.selectionReason = scored.selectionReason;
          prev.hop = Math.min(prev.hop, hop);
        }
        return false;
      }
      collected.set(dedupKey, {
        ref: r,
        hop,
        inDegree: scored.inDegree,
        relevanceScore: scored.score,
        selectionReason: scored.selectionReason,
      });
      return true;
    };

    for (const af of anchorFiles) {
      const hop1Targets: Array<{ targetFid: number; score: number }> = [];

      // 1. Outgoing edges from anchor file (bounded per anchor)
      const outRaw = (refIdx.outByFileId.get(af.fileId) ?? [])
        .map((r) => {
          const matchesAnchorFromSym = r.fromSymbolName != null && af.symNames.has(r.fromSymbolName);
          const sc = scoreEdge(r, af.score * (matchesAnchorFromSym ? 1.1 : 1.0), 1, false);
          return { r, sc };
        })
        .filter((x) => x.sc.ok)
        .sort((a, b) => b.sc.score - a.sc.score || a.r.line - b.r.line);

      let outUsed = 0;
      const outLimit = hubPolicyEnabled ? MAX_OUTGOING_PER_ANCHOR : 6;
      for (const item of outRaw) {
        if (outUsed >= outLimit) {
          drop("dropped:outgoing_fanout_limit");
          continue;
        }
        outUsed++;
        if (tryRecord(item.r, 1, item.sc)) {
          hop1Targets.push({ targetFid: item.r.targetFileId!, score: item.sc.score });
        }
      }

      // 2. Incoming edges: query exact target symbols FIRST without arbitrary slice(0, 6)
      const incomingCandidates: Array<{ r: ResolvedAstReference; exactSym: boolean }> = [];
      const seenIncomingIds = new Set<string>();
      const pushIncoming = (r: ResolvedAstReference, exactSym: boolean) => {
        const k = `${r.fileId}:${r.refKind}:${r.targetSymbolId}`;
        if (seenIncomingIds.has(k)) return;
        seenIncomingIds.add(k);
        incomingCandidates.push({ r, exactSym });
      };

      if (hubPolicyEnabled) {
        for (const symId of af.symIds) {
          for (const r of refIdx.inBySymbolId.get(symId) ?? []) {
            pushIncoming(r, true);
          }
        }
        for (const r of refIdx.inByFileId.get(af.fileId) ?? []) {
          pushIncoming(r, false);
        }
      } else {
        for (const r of (refIdx.inByFileId.get(af.fileId) ?? []).slice(0, 6)) {
          pushIncoming(r, false);
        }
      }

      const inScored = incomingCandidates
        .map(({ r, exactSym }) => ({
          r,
          sc: scoreEdge(r, af.score, 1, exactSym),
        }))
        .filter((x) => x.sc.ok)
        .sort((a, b) => b.sc.score - a.sc.score || a.r.line - b.r.line);

      const fanInByType: Record<ExtractedRefKind, number> = {
        calls_symbol: 0,
        references_symbol: 0,
        binds_handler: 0,
        renders_component: 0,
        dispatches_thunk: 0,
      };
      for (const item of inScored) {
        const cap = hubPolicyEnabled ? EDGE_TYPE_FANIN_LIMITS[item.r.refKind] : 6;
        if (fanInByType[item.r.refKind] >= cap) {
          drop(`dropped:edge_type_fanin_limit:${item.r.refKind}`);
          continue;
        }
        fanInByType[item.r.refKind]++;
        tryRecord(item.r, 1, item.sc);
      }

      // 3. Hop-2 outgoing edges from top Hop-1 targets
      for (const h1 of hop1Targets.slice(0, MAX_REF_HOP2_PER_BRANCH)) {
        const h2Raw = (refIdx.outByFileId.get(h1.targetFid) ?? [])
          .filter((r) => r.targetFileId !== af.fileId)
          .map((r) => ({ r, sc: scoreEdge(r, h1.score, 2, false) }))
          .filter((x) => x.sc.ok)
          .sort((a, b) => b.sc.score - a.sc.score || a.r.line - b.r.line);

        let h2Used = 0;
        for (const item of h2Raw) {
          if (h2Used >= MAX_REF_HOP2_PER_BRANCH) {
            drop("dropped:hop2_branch_limit");
            break;
          }
          h2Used++;
          tryRecord(item.r, 2, item.sc);
        }
      }
    }

    const ranked = Array.from(collected.values()).sort(
      (a, b) =>
        b.relevanceScore - a.relevanceScore ||
        a.hop - b.hop ||
        a.ref.line - b.ref.line
    );

    const maxItems = Math.min(MAX_TWO_LAYER_EVIDENCE_ITEMS, Math.max(4, budget.maxGraphEdges));
    const candidateItems: GraphEvidenceEntry[] = [];
    let totalCandidateTokens = 0;

    for (const item of ranked) {
      if (candidateItems.length >= maxItems) {
        drop("dropped:max_graph_evidence_items");
        break;
      }
      const r = item.ref;
      const sourceFile = refIdx.filePathById.get(r.fileId) ?? "";
      const targetFile = refIdx.filePathById.get(r.targetFileId!) ?? "";
      const targetSymbol = r.targetSymbolName ?? r.sourceName;
      const confidence = scoreResolvedConfidence(r.reason);
      const confidenceTier: "proven" | "likely" | "ambiguous" =
        confidence >= 0.9 ? "proven" : confidence >= 0.5 ? "likely" : "ambiguous";
      const compactSerialized = JSON.stringify({
        sourceFile,
        lineRange: { startLine: r.line, endLine: r.line },
        fromSymbol: r.fromSymbolName,
        targetFile,
        targetSymbol,
        edgeType: r.refKind,
        resolutionReason: r.reason,
        confidence,
        confidenceTier,
        hop: item.hop,
        selectionReason: item.selectionReason,
      });
      const estTok = counter.countTokens(compactSerialized);
      totalCandidateTokens += estTok;
      candidateItems.push({
        evidenceId: `ge:${r.fileId}:${r.line}:${r.refKind}:${r.targetSymbolId}`,
        sourceFile,
        lineRange: { startLine: r.line, endLine: r.line },
        fromSymbol: r.fromSymbolName,
        targetFile,
        targetSymbol,
        targetSymbolId: r.targetSymbolId!,
        edgeType: r.refKind,
        resolutionReason: r.reason,
        confidence,
        confidenceTier,
        hop: item.hop,
        targetInDegree: item.inDegree,
        relevanceScore: item.relevanceScore,
        selectionReason: item.selectionReason,
        estimatedTokens: estTok,
      });
    }

    return { candidateItems, totalCandidateTokens, droppedCounts };
  }

  public getCacheStats() {
    return {
      units: this.unitCache.stats(),
      searches: this.searchCache.stats(),
      contextPacks: this.contextPackCache.stats(),
      symbolDf: this.symbolDfCache.stats(),
    };
  }

  private async getStorageFacade(): Promise<{
    projectId: string;
    revisionKey: string;
    projectIndexRevision: number;
    graphRevision: number;
    totalFileCount: number;
    storage: StageStorageFacade;
  }> {
    const stats = await getStorageStats(this.projectRoot);
    const totalFileCount = Math.max(1, stats.fileCount);
    let projectIndexRevision = 0;
    let graphRevision = 0;

    if (this.pipelineManager) {
      try {
        const pStatus = this.pipelineManager.getProjectPipelineStatus(this.projectRoot);
        projectIndexRevision = pStatus.currentRevision;
        graphRevision = pStatus.stages["project-graph"]?.outputRevision ?? projectIndexRevision;
        const facade = this.pipelineManager.repository.createStageStorageFacade(this.projectRoot);
        return {
          projectId: stats.projectId,
          revisionKey: `${stats.schemaVersion}:${stats.fileCount}:${stats.symbolCount}:${stats.dependencyCount}:${stats.graphTrackedFileCount}:${stats.knowledgeUnitCount}:${projectIndexRevision}:${graphRevision}`,
          projectIndexRevision,
          graphRevision,
          totalFileCount,
          storage: facade,
        };
      } catch {
        // Fallback below if storage opened standalone without pipelineManager
      }
    }

    const core = await import("../../../native/codetraxisCore");
    const { ResourceLimiter } = await import("../resourceLimiter");
    const { StageStateRepository } = await import("../stageStateRepository");
    const repo = new StageStateRepository(new ResourceLimiter());
    const facade = repo.createStageStorageFacade(this.projectRoot);
    const states = await core.listStageStates(this.projectRoot);
    const disc = states.find((s) => s.stageId === "project-discovery");
    const graphSt = states.find((s) => s.stageId === "project-graph");
    projectIndexRevision = disc?.outputRevision ?? 0;
    graphRevision = graphSt?.outputRevision ?? 0;

    return {
      projectId: stats.projectId,
      revisionKey: `${stats.schemaVersion}:${stats.fileCount}:${stats.symbolCount}:${stats.dependencyCount}:${stats.graphTrackedFileCount}:${stats.knowledgeUnitCount}:${projectIndexRevision}:${graphRevision}`,
      projectIndexRevision,
      graphRevision,
      totalFileCount,
      storage: facade,
    };
  }

  public async getKnowledgeUnit(unitId: string): Promise<StoredKnowledgeUnitRecord | null> {
    const { projectId, revisionKey, projectIndexRevision, totalFileCount } =
      await this.getStorageFacade();
    const cacheKey = `${projectId}:${revisionKey}:${unitId}`;
    const cached = this.unitCache.get(cacheKey);
    if (cached) return cached;

    const unit = await getKnowledgeUnit(this.projectRoot, unitId);
    if (unit && !isSensitivePath(unit.relativePath ?? "")) {
      this.unitCache.set(cacheKey, unit, unit.searchableText.length + unit.summaryText.length + 256);
    }
    return unit && isSensitivePath(unit.relativePath ?? "") ? null : unit;
  }

  public async searchProjectKnowledge(
    query: string,
    options: KnowledgeSearchRequestOptions = {}
  ): Promise<KnowledgeSearchResult> {
    const started = performance.now();
    throwIfAborted(options.signal);
    const norm = normalizeSearchQuery(query);
    const limit = clamp(options.limit ?? 20, 1, 100);
    const includeGraphExpansion = options.includeGraphExpansion ?? true;
    const maxGraphDepth = clamp(options.maxGraphDepth ?? 1, 0, 2);

    const importExpansionBaseline = process.env.CODETRAXIS_IMPORT_EXPANSION_BASELINE === "1";
    const importReserveSlots = getImportReserveSlots();
    const diagSpecMode = getDiagSpecMode();
    const expFileWindow = getExpFileWindow();
    const expFileWindowRawLimit = expFileWindow ? getExpFileWindowRawLimit(limit) : Math.min(120, limit * 4);
    const expDemoteTests = getExpDemoteTests();
    const expCorrectedImport = getExpCorrectedImport();
    const expSymbolRefGraph = getExpSymbolRefGraph();

    const { projectId, revisionKey, projectIndexRevision, totalFileCount } =
      await this.getStorageFacade();
    const kStats = await getKnowledgeIndexStats(this.projectRoot);
    const cacheKey = JSON.stringify({
      projectId,
      revisionKey,
      v: KNOWLEDGE_MODEL_VERSION,
      q: query,
      decomposition: options.taskPlan?.decomposition,
      limit,
      unitTypes: options.unitTypes ?? null,
      includeGraphExpansion,
      maxGraphDepth,
      includeDocumentation: options.includeDocumentation ?? true,
      includePackages: options.includePackages ?? true,
      importExpansionBaseline,
      importReserveSlots,
      diagSpecMode,
      expFileWindow,
      expFileWindowRawLimit,
      expDemoteTests,
      expCorrectedImport,
      expSymbolRefGraph,
    });
    const cached = this.searchCache.get(cacheKey);
    if (cached) {
      return { ...structuredClone(cached), cacheHit: true };
    }

    const decomposition =
      options.taskPlan?.decomposition ??
      decomposeTaskQuery(query, [
        {
          targetId: "target-1",
          kind: "free_text",
          value: query,
          source: "query_fallback",
          originalAnchor: query,
          occurrence: 1,
          ambiguity: "unknown",
        },
      ]);
    const multiLane = buildMultiLaneSearchSpecs(decomposition, norm.ftsQuery);
    const exactTerms = decomposition.exactLookupTerms;
    const likeTerms =
      decomposition.conceptGroups.length > 0
        ? decomposition.conceptGroups.slice(0, 4).map((c) => c.terms[0] ?? c.concept)
        : norm.expandedTokens.slice(0, 4);

    const rawPage = await searchKnowledgeUnitsPage(this.projectRoot, {
      exactTerms: decomposition.projectOverview ? [...exactTerms, "README.md", "package.json"] : exactTerms.length > 0 ? exactTerms : undefined,
      ftsQuery: multiLane.broadFtsQuery,
      likeTerms: likeTerms.length > 0 ? likeTerms : undefined,
      lanes: multiLane.lanes.length > 0 ? multiLane.lanes : undefined,
      unitTypes: options.unitTypes,
      limit: expFileWindow
        ? expFileWindowRawLimit
        : Math.min(200, multiLane.lanes.length > 0 ? Math.max(160, limit * 4) : Math.min(120, limit * 4)),
    });
    const rawHits = [...rawPage.hits];

    // Bounded file/module FTS supplement: when one file floods the mixed FTS pool with many
    // local symbols (e.g., component props/parameters sharing the parent path), fetch a single
    // bounded file/module slice so matching files cannot be crowded out before ranking.
    const canSupplementFiles =
      !options.unitTypes || options.unitTypes.length === 0 || options.unitTypes.includes("file");
    if (
      canSupplementFiles &&
      (Boolean(multiLane.broadFtsQuery) || multiLane.lanes.length > 0 || likeTerms.length > 0)
    ) {
      let maxSymbolsInSingleFile = 0;
      const symCountByFile = new Map<number, number>();
      for (const h of rawHits) {
        if (h.unit.unitType === "symbol" && h.unit.fileId != null) {
          const next = (symCountByFile.get(h.unit.fileId) ?? 0) + 1;
          symCountByFile.set(h.unit.fileId, next);
          if (next > maxSymbolsInSingleFile) maxSymbolsInSingleFile = next;
        }
      }
      if (maxSymbolsInSingleFile >= 4 || (rawPage.truncated && symCountByFile.size > 0)) {
        const fileSuppPage = await searchKnowledgeUnitsPage(this.projectRoot, {
          exactTerms: decomposition.projectOverview
            ? [...exactTerms, "README.md", "package.json"]
            : exactTerms.length > 0
              ? exactTerms
              : undefined,
          ftsQuery: multiLane.broadFtsQuery,
          likeTerms: likeTerms.length > 0 ? likeTerms : undefined,
          lanes: multiLane.lanes.length > 0 ? multiLane.lanes : undefined,
          unitTypes: ["file", "module"],
          limit: Math.min(32, Math.max(16, limit)),
        });
        const seenUnitIds = new Set(rawHits.map((h) => h.unit.unitId));
        for (const h of fileSuppPage.hits) {
          if (!seenUnitIds.has(h.unit.unitId)) {
            seenUnitIds.add(h.unit.unitId);
            rawHits.push(h);
          }
        }
      }
    }

    const candidatesByEntity = new Map<string, KnowledgeSearchCandidate>();
    const graphExpansionTruncations: Array<{ rootNodeId: string; reason: string }> = [];
    const addOrMergeCandidate = (cand: KnowledgeSearchCandidate) => {
      if (isSensitivePath(cand.unit.relativePath ?? "")) return;
      if (options.includeDocumentation === false && cand.unit.unitType === "documentation") return;
      if (options.includePackages === false && cand.unit.unitType === "external_package") return;

      const dedupKey =
        cand.unit.unitType === "documentation"
          ? `documentation:${cand.unit.fileId ?? cand.unit.unitId}`
          : `${cand.unit.entityType}:${cand.unit.entityId}`;
      const prev = candidatesByEntity.get(dedupKey);
      if (!prev) {
        candidatesByEntity.set(dedupKey, cand);
        return;
      }
      // Prefer more specific unit or higher relevance score; merge relevance reasons cleanly
      const mergedReasons = Array.from(
        new Set([...prev.relevanceReasons, ...cand.relevanceReasons])
      );
      if (cand.relevanceScore > prev.relevanceScore) {
        candidatesByEntity.set(dedupKey, {
          ...cand,
          relevanceReasons: mergedReasons,
        });
      } else {
        prev.relevanceReasons = mergedReasons;
      }
    };

    // Batched symbol distinct-file frequency lookup (1 query max per request, cached per index revision)
    const dfByLowerName = new Map<string, number>();
    const missingSymbolNames: string[] = [];
    for (const h of rawHits) {
      if (h.unit.unitType !== "symbol") continue;
      const lower = h.unit.title.trim().toLowerCase();
      if (!lower || dfByLowerName.has(lower)) continue;
      const dfCacheKey = `${projectId}:${projectIndexRevision}:${lower}`;
      const cachedDf = this.symbolDfCache.get(dfCacheKey);
      if (cachedDf !== undefined) {
        dfByLowerName.set(lower, cachedDf);
      } else {
        dfByLowerName.set(lower, 1);
        if (missingSymbolNames.length < MAX_SYMBOL_DF_QUERY_NAMES) {
          missingSymbolNames.push(lower);
        }
      }
    }

    if (missingSymbolNames.length > 0) {
      const freqRows = await getSymbolNameFileFrequencies(this.projectRoot, missingSymbolNames);
      const fetched = new Map<string, number>();
      for (const row of freqRows) {
        fetched.set(row.nameLower, row.distinctFileCount);
      }
      for (const nameLower of missingSymbolNames) {
        const dfVal = fetched.get(nameLower) ?? 1;
        dfByLowerName.set(nameLower, dfVal);
        this.symbolDfCache.set(`${projectId}:${projectIndexRevision}:${nameLower}`, dfVal, 64);
      }
    }

    for (const h of rawHits) {
      if (options.signal?.aborted) break;
      let scored = scoreUnitCandidate(h, exactTerms, norm.meaningfulTokens, {
        isNaturalLanguageTask: decomposition.isNaturalLanguageTask,
        conceptGroups: decomposition.conceptGroups,
      });
      if (scored.unit.unitType === "symbol") {
        const lower = scored.unit.title.trim().toLowerCase();
        const df = dfByLowerName.get(lower) ?? 1;
        scored = applySymbolSpecificityWeighting(scored, df, totalFileCount);
      }
      scored = applyPhase10cCandidateRanking(
        scored,
        query,
        decomposition,
        safeJsonParse(scored.unit.metadataJson)
      );
      addOrMergeCandidate(scored);
    }

    // Track verified semantic relationship participation per fileId (from real indexed edges only)
    const workflowEdges = new Map<string, ContextRelationshipEntry>();
    const expandedRoots: string[] = [];
    const verifiedRelCountByFileId = new Map<number, number>();
    const recordVerifiedRelFile = (fid: number | null | undefined) => {
      if (typeof fid === "number") {
        verifiedRelCountByFileId.set(fid, (verifiedRelCountByFileId.get(fid) ?? 0) + 1);
      }
    };

    // Validated semantic-first graph expansion with intent-aware direction & role-aware marginal allocation
    if (includeGraphExpansion && maxGraphDepth > 0 && candidatesByEntity.size > 0) {
      const { anchors, coveredRoles } = selectValidatedGraphAnchors(
        Array.from(candidatesByEntity.values()),
        query,
        decomposition,
        safeJsonParse,
        4
      );
      const callerOrImpactOnly = isCallerOrImpactIntent(decomposition.relationships);
      const expansionDirection: "both" | "incoming" = callerOrImpactOnly ? "incoming" : "both";
      let connectedHops = 0;
      const connectedRoles = new Set<StructuralRole>();
      const hydrated = new Map<string, StoredKnowledgeUnitRecord | undefined>();
      const creditedEdges = new Set<string>();
      const expansionEdgeTypes = expSymbolRefGraph
        ? [
            "calls_symbol",
            "references_symbol",
            "binds_handler",
            "renders_component",
            "dispatches_thunk",
          ]
        : [...SEMANTIC_WORKFLOW_EDGE_TYPES];
      const wantsGenerated = queryExplicitlyMentionsGeneratedIntegration(query);
      const wantsAssets = queryExplicitlyMentionsAssetsOrIcons(query);
      const wantsStyles = queryExplicitlyMentionsStyles(query);
      const wantsTests = queryExplicitlyMentionsTests(query);

      for (const anchor of anchors) {
        if (options.signal?.aborted) break;
        const gNode = await getGraphNodeByEntity(
          this.projectRoot,
          anchor.unit.entityType as "file" | "symbol" | "directory" | "external_package" | "project",
          anchor.unit.entityId
        );
        if (!gNode) continue;

        const hood = await getGraphNeighborhood(this.projectRoot, {
          rootNodeId: gNode.nodeId,
          depth: explorationDepth(decomposition, maxGraphDepth, connectedHops, connectedRoles),
          direction: expansionDirection,
          edgeTypes: expansionEdgeTypes as GraphEdgeType[],
          maxNodes: 20,
          maxEdges: 32,
        });
        if (hood.truncated) {
          graphExpansionTruncations.push({
            rootNodeId: gNode.nodeId,
            reason: hood.truncationReason ?? "graph_neighborhood_limit_reached",
          });
        }

        if (!hood.truncated && expansionDirection === "both" && !expSymbolRefGraph) expandedRoots.push(gNode.nodeId);
        for (const { edge, origin, peer: peerNode, outgoing: isOutgoing, depth } of neighborhoodSteps(hood, expansionDirection)) {
          if (!SEMANTIC_EDGE_TYPE_SET.has(edge.edgeType) || isSensitivePath(origin.relativePath ?? "") ||
              isSensitivePath(peerNode.relativePath ?? "")) continue;
          if (!hydrated.has(peerNode.nodeId)) {
            const units = await getKnowledgeUnitsByEntity(this.projectRoot, peerNode.entityType, peerNode.entityId);
            hydrated.set(peerNode.nodeId, units[0]);
          }
          const peerUnit = hydrated.get(peerNode.nodeId);
          if (!peerUnit) continue;
          if (
            options.unitTypes &&
            options.unitTypes.length > 0 &&
            !options.unitTypes.includes(peerUnit.unitType)
          ) {
            continue;
          }

          const peerRel = peerUnit.relativePath ?? "";
          if (decomposition.isNaturalLanguageTask) {
            const peerCat = classifyArtifactCategory(peerRel);
            if (peerCat === "generated_integration" && !wantsGenerated) continue;
            if (peerCat === "static_asset_or_icon" && !wantsAssets) continue;
            if (peerCat === "style_or_theme" && !wantsStyles) continue;
            if (peerCat === "test_or_fixture" && !wantsTests) continue;
            if (
              (edge.edgeType === "imports_module" || edge.edgeType === "reexports_module") &&
              isBarrelOrTypeHubPath(peerRel)
            ) {
              continue;
            }
          }

          if (decomposition.isNaturalLanguageTask && !workflowEdges.has(edge.edgeId)) {
            workflowEdges.set(edge.edgeId, {
              edgeId: edge.edgeId, fromNodeId: edge.fromNodeId, toNodeId: edge.toNodeId,
              edgeType: edge.edgeType, sourceRecordId: edge.sourceRecordId, sourceSpecifier: edge.sourceSpecifier,
              diagnostic: edge.diagnostic, resolutionStatus: edge.resolutionStatus,
            });
          }
          // Only credit symbol-level verified relationships for file participation bonus (avoids inflating shared import hubs)
          if (
            edge.edgeType !== "imports_module" &&
            edge.edgeType !== "reexports_module" &&
            !isBarrelOrTypeHubPath(peerRel) && !creditedEdges.has(edge.edgeId)
          ) {
            creditedEdges.add(edge.edgeId);
            recordVerifiedRelFile(origin.fileId);
            if (origin.fileId !== peerUnit.fileId) recordVerifiedRelFile(peerUnit.fileId);
          }

          const { bonus: rawBonus, reason } = classifyEdgeExpansionScore(edge, isOutgoing);
          const bonus = callerOrImpactOnly && !isOutgoing ? rawBonus + 12 : rawBonus;
          const meta = safeJsonParse(peerUnit.metadataJson);
          const kw = kindPriorityWeight(peerUnit, meta);
          const peerRoles = inferStructuralRolesForCandidate(peerRel, peerUnit.title, meta);
          connectedHops = Math.max(connectedHops, depth);
          for (const role of peerRoles) connectedRoles.add(role);
          const coversUncoveredRole =
            decomposition.isNaturalLanguageTask &&
            !callerOrImpactOnly &&
            peerRoles.some((r) => decomposition.roles.includes(r) && !coveredRoles.has(r));
          const uncoveredRoleBonus = coversUncoveredRole ? 12 : 0;
          if (coversUncoveredRole) {
            for (const r of peerRoles) coveredRoles.add(r);
          }

          const expandedReasons: RelevanceReason[] = [reason, "semantic_graph_neighbor"];
          if (coversUncoveredRole) expandedReasons.push("uncovered_role_expansion");

          let cand: KnowledgeSearchCandidate = applySymbolSpecificityWeighting(
            {
              unit: peerUnit,
              relevanceScore: Number(
                (bonus + uncoveredRoleBonus + kw + anchor.relevanceScore * 0.22 / depth).toFixed(2)
              ),
              relevanceReasons: expandedReasons,
              scoreBreakdown: {
                exactScore: 0,
                lexicalScore: 0,
                structuralScore: Number((bonus + uncoveredRoleBonus).toFixed(2)),
                kindWeight: kw,
              },
            },
            peerUnit.unitType === "symbol"
              ? dfByLowerName.get(peerUnit.title.trim().toLowerCase()) ??
                  this.symbolDfCache.get(
                    `${projectId}:${projectIndexRevision}:${peerUnit.title.trim().toLowerCase()}`
                  ) ??
                  1
              : 1,
            totalFileCount
          );
          cand = applyPhase10cCandidateRanking(cand, query, decomposition, meta);
          addOrMergeCandidate(cand);
        }
      }
    }

    if (expDemoteTests && !queryConcernsTests(query)) {
      for (const [k, cand] of candidatesByEntity.entries()) {
        if (cand.isAnchor || cand.relevanceReasons.includes("test_file_demoted")) continue;
        const relPath = cand.unit.relativePath ?? "";
        if (relPath && isTestOrSnapshotPath(relPath)) {
          candidatesByEntity.set(k, {
            ...cand,
            relevanceScore: Number((cand.relevanceScore * TEST_FILE_DEMOTE_FACTOR).toFixed(2)),
            relevanceReasons: Array.from(new Set([...cand.relevanceReasons, "test_file_demoted"])),
          });
        }
      }
    }

    const sorted = Array.from(candidatesByEntity.values()).sort((a, b) => {
      if (norm.rawTokens.length === 1) {
        const exact = Number(b.relevanceReasons.includes("exact_symbol_name")) - Number(a.relevanceReasons.includes("exact_symbol_name"));
        if (exact) return exact;
      }
      if (b.relevanceScore !== a.relevanceScore) {
        return b.relevanceScore - a.relevanceScore;
      }
      return a.unit.unitId.localeCompare(b.unit.unitId);
    });

    const distinctFilesBeforeSet = new Set<number>();
    for (const c of sorted) {
      if (c.unit.fileId != null) distinctFilesBeforeSet.add(c.unit.fileId);
    }
    const candidateFilesBeforeWindow = distinctFilesBeforeSet.size;

    let lexicalSlice: KnowledgeSearchCandidate[];
    if (expFileWindow) {
      const buckets = new Map<
        string,
        {
          fileKey: string;
          relPath: string;
          units: KnowledgeSearchCandidate[];
          symbolScores: number[];
          maxScore: number;
        }
      >();
      for (const c of sorted) {
        const key = c.unit.fileId != null ? `f:${c.unit.fileId}` : `u:${c.unit.unitId}`;
        let b = buckets.get(key);
        if (!b) {
          b = {
            fileKey: key,
            relPath: c.unit.relativePath ?? c.unit.title,
            units: [],
            symbolScores: [],
            maxScore: 0,
          };
          buckets.set(key, b);
        }
        b.units.push(c);
        if (c.relevanceScore > b.maxScore) b.maxScore = c.relevanceScore;
        if (c.unit.unitType === "symbol") b.symbolScores.push(c.relevanceScore);
      }

      const rankedBuckets = Array.from(buckets.values())
        .map((b) => {
          const extraSyms = Math.min(MAX_EXTRA_SYMBOL_BONUSES, Math.max(0, b.symbolScores.length - 1));
          const aggScore = Number((b.maxScore + extraSyms * ADDITIONAL_SYMBOL_FILE_BONUS).toFixed(2));
          return { ...b, aggScore };
        })
        .sort((a, b) => {
          if (b.aggScore !== a.aggScore) return b.aggScore - a.aggScore;
          if (b.symbolScores.length !== a.symbolScores.length) {
            return b.symbolScores.length - a.symbolScores.length;
          }
          return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
        });

      const selectedBuckets = rankedBuckets.slice(0, limit);
      const flattened: KnowledgeSearchCandidate[] = [];
      for (const b of selectedBuckets) {
        let symCount = 0;
        for (const u of b.units) {
          if (u.unit.unitType === "symbol") {
            if (symCount >= MAX_SYMBOLS_PER_FILE_IN_WINDOW) continue;
            symCount++;
          }
          flattened.push(u);
        }
      }
      flattened.sort((a, b) => {
        if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
        return a.unit.unitId.localeCompare(b.unit.unitId);
      });
      lexicalSlice = flattened;
    } else if (distinctFilesBeforeSet.size >= 2 && sorted.length > limit) {
      // Bounded per-file diversity window: preserve all exact/anchor hits unconditionally while
      // capping non-exact entries per file in the first pass so distinct relevant files are not
      // crowded out by high-symbol-count files. Remaining slots backfill in score order.
      const MAX_NON_EXACT_PER_FILE = 3;
      const isProtectedExact = (c: KnowledgeSearchCandidate): boolean =>
        Boolean(c.isAnchor) ||
        c.relevanceReasons.includes("exact_symbol_name") ||
        c.relevanceReasons.includes("exact_relative_path") ||
        c.relevanceReasons.includes("exact_file_name") ||
        c.relevanceReasons.includes("focus_symbol_anchor") ||
        c.relevanceReasons.includes("focus_path_anchor") ||
        c.relevanceReasons.includes("literal_exact") ||
        c.relevanceReasons.includes("literal_decoded");

      const selected: KnowledgeSearchCandidate[] = [];
      const deferred: KnowledgeSearchCandidate[] = [];
      const nonExactPerFile = new Map<number, number>();
      for (const c of sorted) {
        if (selected.length >= limit) {
          deferred.push(c);
          continue;
        }
        const fid = c.unit.fileId;
        if (fid == null || isProtectedExact(c)) {
          selected.push(c);
          continue;
        }
        const used = nonExactPerFile.get(fid) ?? 0;
        if (used < MAX_NON_EXACT_PER_FILE) {
          nonExactPerFile.set(fid, used + 1);
          selected.push(c);
        } else {
          deferred.push(c);
        }
      }
      if (selected.length < limit) {
        for (const c of deferred) {
          if (selected.length >= limit) break;
          selected.push(c);
        }
      }
      lexicalSlice = selected;
    } else {
      lexicalSlice = sorted.slice(0, limit);
    }
    let finalCandidates = lexicalSlice;

    // Step 2 prototype (flag-gated, off by default): expand 1 hop along imports_module /
    // imports_symbol (both directions, fan-out capped, barrel/type hubs excluded) from top-4
    // lexical anchors and append expanded files strictly AFTER the lexical candidates.
    if (importExpansionBaseline && lexicalSlice.length > 0) {
      const anchorFileIds: number[] = [];
      const anchorScoreByFileId = new Map<number, number>();
      const seenAnchors = new Set<number>();
      for (const c of lexicalSlice) {
        const fid = c.unit.fileId;
        if (fid != null) {
          const prev = anchorScoreByFileId.get(fid) ?? 0;
          if (c.relevanceScore > prev) anchorScoreByFileId.set(fid, c.relevanceScore);
        }
        if (anchorFileIds.length >= MAX_IMPORT_EXPANSION_ANCHORS) continue;
        const rel = c.unit.relativePath ?? "";
        if (fid == null || seenAnchors.has(fid)) continue;
        if (isSensitivePath(rel) || isBarrelOrTypeHubPath(rel)) continue;
        seenAnchors.add(fid);
        anchorFileIds.push(fid);
      }

      const existingFileIds = new Set<number>();
      for (const c of sorted) {
        if (c.unit.fileId != null) existingFileIds.add(c.unit.fileId);
      }

      const expandedNeighbors: KnowledgeSearchCandidate[] = [];
      const seenNeighborFiles = new Set<number>();

      const isPureReexportHub = async (fid: number, relPath: string): Promise<boolean> => {
        if (isBarrelOrTypeHubPath(relPath)) return true;
        const outDeps = await getFileDependencies(this.projectRoot, fid, {
          includeTypeOnly: true,
          limit: 20,
        });
        return (
          outDeps.length > 0 &&
          outDeps.every(
            (d) =>
              d.dependencyKind === "re_export_named" ||
              d.dependencyKind === "re_export_all" ||
              d.isTypeOnly
          )
        );
      };

      for (const anchorFid of anchorFileIds) {
        if (options.signal?.aborted) break;
        const anchorBaseScore = anchorScoreByFileId.get(anchorFid) ?? 100;
        const [outDeps, inDeps] = await Promise.all([
          getFileDependencies(this.projectRoot, anchorFid, {
            includeTypeOnly: false,
            limit: 40,
          }),
          getFileDependents(this.projectRoot, anchorFid, {
            includeTypeOnly: false,
            limit: 40,
          }),
        ]);

        const neighborIds: number[] = [];
        let outCount = 0;
        for (const d of outDeps) {
          if (outCount >= MAX_IMPORT_FANOUT_PER_DIR) break;
          if (!d.targetFileId || d.resolutionStatus !== "resolved_internal") continue;
          if (d.dependencyKind === "re_export_named" || d.dependencyKind === "re_export_all") continue;
          if (existingFileIds.has(d.targetFileId) || seenNeighborFiles.has(d.targetFileId)) continue;
          neighborIds.push(d.targetFileId);
          outCount++;
        }
        let inCount = 0;
        for (const d of inDeps) {
          if (inCount >= MAX_IMPORT_FANOUT_PER_DIR) break;
          if (!d.importerFileId || d.resolutionStatus !== "resolved_internal") continue;
          if (d.dependencyKind === "re_export_named" || d.dependencyKind === "re_export_all") continue;
          if (existingFileIds.has(d.importerFileId) || seenNeighborFiles.has(d.importerFileId)) continue;
          neighborIds.push(d.importerFileId);
          inCount++;
        }

        let addedForAnchor = 0;
        for (const nid of neighborIds) {
          if (addedForAnchor >= MAX_IMPORT_NEIGHBORS_PER_ANCHOR) break;
          if (seenNeighborFiles.has(nid)) continue;
          const fileUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(nid));
          const fileUnit = fileUnits[0];
          if (!fileUnit || !fileUnit.relativePath) continue;
          if (isSensitivePath(fileUnit.relativePath)) continue;
          if (await isPureReexportHub(nid, fileUnit.relativePath)) continue;

          seenNeighborFiles.add(nid);
          addedForAnchor++;
          // Fixed score decay (0.65x of parent anchor score, monotonic order tie-broken by -0.01/item)
          const score = Number(
            Math.max(0.1, anchorBaseScore * IMPORT_NEIGHBOR_DECAY - expandedNeighbors.length * 0.01).toFixed(2)
          );
          expandedNeighbors.push({
            unit: fileUnit,
            relevanceScore: score,
            relevanceReasons: ["import_neighbor"],
            scoreBreakdown: {
              exactScore: 0,
              lexicalScore: 0,
              structuralScore: Number(score.toFixed(2)),
              kindWeight: 8,
            },
          });
        }
      }

      if (expandedNeighbors.length > 0) {
        finalCandidates = [...lexicalSlice, ...expandedNeighbors].sort((a, b) => {
          if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
          return a.unit.unitId.localeCompare(b.unit.unitId);
        });
      }
    }

    // Phase C comparator 2 (flag-gated): corrected import expansion (no reserve eviction,
    // resolves compound-stem relative imports in-memory, excludes test noise if non-test query,
    // allows score upgrades without blocking files outside top-40 lexicalSlice).
    if (expCorrectedImport && !expSymbolRefGraph && lexicalSlice.length > 0) {
      const refIdx = await this.getOrBuildInMemoryRefIndex(revisionKey);
      const queryAboutTests = queryConcernsTests(query);
      const anchorFileIds: number[] = [];
      const anchorScoreByFileId = new Map<number, number>();
      for (const c of lexicalSlice) {
        const fid = c.unit.fileId;
        if (fid != null) {
          const prev = anchorScoreByFileId.get(fid) ?? 0;
          if (c.relevanceScore > prev) anchorScoreByFileId.set(fid, c.relevanceScore);
        }
        if (anchorFileIds.length >= MAX_IMPORT_EXPANSION_ANCHORS) continue;
        const rel = c.unit.relativePath ?? "";
        if (fid == null || anchorFileIds.includes(fid)) continue;
        if (isSensitivePath(rel) || isBarrelOrTypeHubPath(rel)) continue;
        if (!queryAboutTests && isTestOrSnapshotPath(rel)) continue;
        anchorFileIds.push(fid);
      }

      // Build augmented bidirectional adjacency (including compound dotted relative imports resolved in-memory)
      const outMap = new Map<number, number[]>();
      const inMap = new Map<number, number[]>();
      const pushAdj = (map: Map<number, number[]>, k: number, v: number) => {
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        if (!arr.includes(v)) arr.push(v);
      };
      for (const [impFid, deps] of refIdx.depsByImporterFileId.entries()) {
        for (const d of deps) {
          if (d.isTypeOnly) continue;
          const tid =
            d.resolutionStatus === "resolved_internal" && d.targetFileId != null
              ? d.targetFileId
              : null;
          if (tid != null && tid !== impFid) {
            pushAdj(outMap, impFid, tid);
            pushAdj(inMap, tid, impFid);
          }
        }
      }

      const bestByFileId = new Map<number, KnowledgeSearchCandidate>();
      for (const c of finalCandidates) {
        if (c.unit.fileId == null) continue;
        const prev = bestByFileId.get(c.unit.fileId);
        if (!prev || c.relevanceScore > prev.relevanceScore) {
          bestByFileId.set(c.unit.fileId, c);
        }
      }

      const addedOrBoosted = new Map<number, { score: number; reason: RelevanceReason }>();
      for (const anchorFid of anchorFileIds) {
        const anchorBase = anchorScoreByFileId.get(anchorFid) ?? 100;
        const rawPeers = [
          ...(outMap.get(anchorFid) ?? []).slice(0, MAX_IMPORT_FANOUT_PER_DIR),
          ...(inMap.get(anchorFid) ?? []).slice(0, MAX_IMPORT_FANOUT_PER_DIR),
        ];
        // Unwrap 1 hop through barrel files so `ducks/index.ts` forwards to concrete slice files
        const resolvedPeers: number[] = [];
        for (const pid of rawPeers) {
          const prel = refIdx.filePathById.get(pid) ?? "";
          if (isBarrelOrTypeHubPath(prel)) {
            for (const sub of (outMap.get(pid) ?? []).slice(0, 4)) {
              if (sub !== anchorFid && !resolvedPeers.includes(sub)) resolvedPeers.push(sub);
            }
          } else if (!resolvedPeers.includes(pid)) {
            resolvedPeers.push(pid);
          }
        }

        let added = 0;
        for (const nid of resolvedPeers) {
          if (added >= MAX_IMPORT_NEIGHBORS_PER_ANCHOR) break;
          const nrel = refIdx.filePathById.get(nid) ?? "";
          if (!nrel || isSensitivePath(nrel) || isBarrelOrTypeHubPath(nrel)) continue;
          if (!queryAboutTests && isTestOrSnapshotPath(nrel)) continue;
          const existingScore = bestByFileId.get(nid)?.relevanceScore ?? 0;
          const candidateScore = Number(
            Math.max(0.1, anchorBase * IMPORT_NEIGHBOR_DECAY - added * 0.01).toFixed(2)
          );
          if (candidateScore > existingScore && candidateScore > (addedOrBoosted.get(nid)?.score ?? 0)) {
            addedOrBoosted.set(nid, { score: candidateScore, reason: "import_neighbor" });
            added++;
          }
        }
      }

      if (addedOrBoosted.size > 0) {
        const extraUnits: KnowledgeSearchCandidate[] = [];
        for (const [fid, info] of addedOrBoosted.entries()) {
          const fUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(fid));
          const fileUnit = fUnits[0];
          if (!fileUnit) continue;
          extraUnits.push({
            unit: fileUnit,
            relevanceScore: info.score,
            relevanceReasons: [info.reason],
            scoreBreakdown: {
              exactScore: 0,
              lexicalScore: 0,
              structuralScore: info.score,
              kindWeight: 8,
            },
          });
        }
        finalCandidates = [...finalCandidates, ...extraUnits].sort((a, b) => {
          if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
          return a.unit.unitId.localeCompare(b.unit.unitId);
        });
      }
    }

    // Phase C comparator 3 (flag-gated): high-confidence in-memory symbol-reference expansion
    // (does NOT mix imports_module with calls_symbol; excludes ambiguous & unresolved refs).
    let inMemoryRefRelationships: ContextRelationshipEntry[] | undefined;
    if (expSymbolRefGraph && lexicalSlice.length > 0) {
      const refIdx = await this.getOrBuildInMemoryRefIndex(revisionKey);
      const queryAboutTests = queryConcernsTests(query);

      const anchorFiles: Array<{
        fileId: number;
        score: number;
        topSymbolNames: Set<string>;
      }> = [];
      const anchorIdxByFid = new Map<number, number>();
      for (const c of lexicalSlice) {
        const fid = c.unit.fileId;
        const rel = c.unit.relativePath ?? "";
        if (fid == null || isSensitivePath(rel) || isBarrelOrTypeHubPath(rel)) continue;
        if (!queryAboutTests && isTestOrSnapshotPath(rel)) continue;
        const existIdx = anchorIdxByFid.get(fid);
        if (existIdx !== undefined) {
          const af = anchorFiles[existIdx]!;
          if (c.relevanceScore > af.score) af.score = c.relevanceScore;
          if (c.unit.unitType === "symbol") af.topSymbolNames.add(c.unit.title);
          continue;
        }
        if (anchorFiles.length >= MAX_REF_EXPANSION_ANCHORS) continue;
        anchorIdxByFid.set(fid, anchorFiles.length);
        const topSymbolNames = new Set<string>();
        if (c.unit.unitType === "symbol") topSymbolNames.add(c.unit.title);
        anchorFiles.push({ fileId: fid, score: c.relevanceScore, topSymbolNames });
      }

      const existingScoreByFile = new Map<number, number>();
      for (const c of finalCandidates) {
        if (c.unit.fileId == null) continue;
        const prev = existingScoreByFile.get(c.unit.fileId) ?? 0;
        if (c.relevanceScore > prev) existingScoreByFile.set(c.unit.fileId, c.relevanceScore);
      }

      const traversedEdges: Array<{
        edge: ContextRelationshipEntry;
        priorityScore: number;
      }> = [];
      const seenRelKeys = new Set<string>();
      const candidateBoostByEntity = new Map<
        string,
        { entityType: "symbol" | "file"; entityId: string; fileId: number; score: number; reason: RelevanceReason }
      >();

      const recordBoost = (
        entityType: "symbol" | "file",
        entityId: string,
        fileId: number,
        score: number,
        reason: RelevanceReason
      ) => {
        const key = `${entityType}:${entityId}`;
        const prev = candidateBoostByEntity.get(key);
        if (!prev || score > prev.score) {
          candidateBoostByEntity.set(key, { entityType, entityId, fileId, score, reason });
        }
      };

      const edgeSortScore = (r: ResolvedAstReference, matchesAnchorSym: boolean): number => {
        const base =
          r.refKind === "dispatches_thunk"
            ? 4
            : r.refKind === "calls_symbol" || r.refKind === "renders_component"
              ? 3
              : 1;
        return base + (matchesAnchorSym ? 3 : 0);
      };

      for (const af of anchorFiles) {
        const hop1Edges: Array<{
          ref: ResolvedAstReference;
          neighborFid: number;
          isOutgoing: boolean;
          score: number;
        }> = [];

        const outRefs = (refIdx.outByFileId.get(af.fileId) ?? [])
          .filter((r) => {
            const trel = refIdx.filePathById.get(r.targetFileId!) ?? "";
            return trel && !isSensitivePath(trel) && !isBarrelOrTypeHubPath(trel) && (queryAboutTests || !isTestOrSnapshotPath(trel));
          })
          .sort((a, b) => {
            const aMatch = a.fromSymbolName != null && af.topSymbolNames.has(a.fromSymbolName);
            const bMatch = b.fromSymbolName != null && af.topSymbolNames.has(b.fromSymbolName);
            return edgeSortScore(b, bMatch) - edgeSortScore(a, aMatch);
          });

        const inRefs = (refIdx.inByFileId.get(af.fileId) ?? [])
          .filter((r) => {
            const srel = refIdx.filePathById.get(r.fileId) ?? "";
            return srel && !isSensitivePath(srel) && !isBarrelOrTypeHubPath(srel) && (queryAboutTests || !isTestOrSnapshotPath(srel));
          })
          .sort((a, b) => {
            const aMatch = a.targetSymbolName != null && af.topSymbolNames.has(a.targetSymbolName);
            const bMatch = b.targetSymbolName != null && af.topSymbolNames.has(b.targetSymbolName);
            return edgeSortScore(b, bMatch) - edgeSortScore(a, aMatch);
          });

        const pickedNeighbors = new Set<number>();
        const mergeDir = [...outRefs.slice(0, MAX_REF_HOP1_PER_ANCHOR), ...inRefs.slice(0, MAX_REF_HOP1_PER_ANCHOR)]
          .sort((a, b) => {
            const aIsOut = a.fileId === af.fileId;
            const bIsOut = b.fileId === af.fileId;
            const aSym = aIsOut ? a.fromSymbolName : a.targetSymbolName;
            const bSym = bIsOut ? b.fromSymbolName : b.targetSymbolName;
            return (
              edgeSortScore(b, Boolean(bSym && af.topSymbolNames.has(bSym))) -
              edgeSortScore(a, Boolean(aSym && af.topSymbolNames.has(aSym)))
            );
          });

        for (const r of mergeDir) {
          const isOutgoing = r.fileId === af.fileId;
          const neighborFid = isOutgoing ? r.targetFileId! : r.fileId;
          if (pickedNeighbors.has(neighborFid)) {
            // Still capture high-confidence edge metadata if both endpoints are kept
            const relKey = `${r.fileId}:${r.targetFileId}:${r.refKind}:${r.targetSymbolId}`;
            if (!seenRelKeys.has(relKey)) {
              seenRelKeys.add(relKey);
              traversedEdges.push({
                edge: {
                  edgeId: `ref:${relKey}`,
                  fromNodeId: `file:${r.fileId}`,
                  toNodeId: `file:${r.targetFileId}`,
                  edgeType: r.refKind,
                  sourceRecordId: r.targetSymbolId,
                  sourceSpecifier: `${r.fromSymbolName ?? "*"} -> ${r.targetSymbolName ?? r.sourceName}`,
                  resolutionStatus: "resolved",
                  diagnostic: `${r.reason}@L${r.line}`,
                },
                priorityScore: Number((af.score * REF_CALL_HOP1_DECAY).toFixed(2)),
              });
            }
            continue;
          }
          if (pickedNeighbors.size >= MAX_REF_HOP1_PER_ANCHOR) continue;
          pickedNeighbors.add(neighborFid);

          const decay =
            r.refKind === "references_symbol" ? REF_DATA_HOP1_DECAY : REF_CALL_HOP1_DECAY;
          const hop1Score = Number(
            Math.max(0.1, af.score * decay - hop1Edges.length * 0.01).toFixed(2)
          );
          hop1Edges.push({ ref: r, neighborFid, isOutgoing, score: hop1Score });

          const relKey = `${r.fileId}:${r.targetFileId}:${r.refKind}:${r.targetSymbolId}`;
          if (!seenRelKeys.has(relKey)) {
            seenRelKeys.add(relKey);
            traversedEdges.push({
              edge: {
                edgeId: `ref:${relKey}`,
                fromNodeId: `file:${r.fileId}`,
                toNodeId: `file:${r.targetFileId}`,
                edgeType: r.refKind,
                sourceRecordId: r.targetSymbolId,
                sourceSpecifier: `${r.fromSymbolName ?? "*"} -> ${r.targetSymbolName ?? r.sourceName}`,
                resolutionStatus: "resolved",
                diagnostic: `${r.reason}@L${r.line}`,
              },
              priorityScore: hop1Score,
            });
          }

          const existingFileScore = existingScoreByFile.get(neighborFid) ?? 0;
          if (hop1Score > existingFileScore) {
            if (isOutgoing && r.targetSymbolId) {
              recordBoost("symbol", r.targetSymbolId, neighborFid, hop1Score, "symbol_ref_neighbor");
            } else {
              recordBoost("file", String(neighborFid), neighborFid, hop1Score, "symbol_ref_caller");
            }
          }
        }

        // Hop 2 traversal from top Hop-1 targets
        for (const h1 of hop1Edges.slice(0, MAX_REF_HOP2_PER_BRANCH)) {
          const h2Candidates = [
            ...(refIdx.outByFileId.get(h1.neighborFid) ?? []),
            ...(refIdx.inByFileId.get(h1.neighborFid) ?? []),
          ]
            .filter((r) => {
              const otherFid = r.fileId === h1.neighborFid ? r.targetFileId! : r.fileId;
              if (otherFid === af.fileId || otherFid === h1.neighborFid) return false;
              const orel = refIdx.filePathById.get(otherFid) ?? "";
              return orel && !isSensitivePath(orel) && !isBarrelOrTypeHubPath(orel) && (queryAboutTests || !isTestOrSnapshotPath(orel));
            })
            .slice(0, MAX_REF_HOP2_PER_BRANCH);

          let h2Count = 0;
          for (const r2 of h2Candidates) {
            const isOut2 = r2.fileId === h1.neighborFid;
            const hop2Fid = isOut2 ? r2.targetFileId! : r2.fileId;
            const hop2Score = Number(
              Math.max(0.1, h1.score * REF_HOP2_DECAY - h2Count * 0.01).toFixed(2)
            );
            h2Count++;

            const relKey2 = `${r2.fileId}:${r2.targetFileId}:${r2.refKind}:${r2.targetSymbolId}`;
            if (!seenRelKeys.has(relKey2)) {
              seenRelKeys.add(relKey2);
              traversedEdges.push({
                edge: {
                  edgeId: `ref:${relKey2}`,
                  fromNodeId: `file:${r2.fileId}`,
                  toNodeId: `file:${r2.targetFileId}`,
                  edgeType: r2.refKind,
                  sourceRecordId: r2.targetSymbolId,
                  sourceSpecifier: `${r2.fromSymbolName ?? "*"} -> ${r2.targetSymbolName ?? r2.sourceName}`,
                  resolutionStatus: "resolved",
                  diagnostic: `${r2.reason}@L${r2.line}`,
                },
                priorityScore: hop2Score,
              });
            }

            const existingH2Score = existingScoreByFile.get(hop2Fid) ?? 0;
            if (hop2Score > existingH2Score) {
              if (isOut2 && r2.targetSymbolId) {
                recordBoost("symbol", r2.targetSymbolId, hop2Fid, hop2Score, "symbol_ref_neighbor");
              } else {
                recordBoost("file", String(hop2Fid), hop2Fid, hop2Score, "symbol_ref_caller");
              }
            }
          }
        }
      }

      if (candidateBoostByEntity.size > 0) {
        const extraUnits: KnowledgeSearchCandidate[] = [];
        for (const item of candidateBoostByEntity.values()) {
          const fetched = await getKnowledgeUnitsByEntity(this.projectRoot, item.entityType, item.entityId);
          const u = fetched[0];
          if (!u) continue;
          extraUnits.push({
            unit: u,
            relevanceScore: item.score,
            relevanceReasons: [item.reason],
            scoreBreakdown: {
              exactScore: 0,
              lexicalScore: 0,
              structuralScore: item.score,
              kindWeight: item.entityType === "symbol" ? 15 : 8,
            },
          });
        }
        if (extraUnits.length > 0) {
          finalCandidates = [...finalCandidates, ...extraUnits].sort((a, b) => {
            if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
            return a.unit.unitId.localeCompare(b.unit.unitId);
          });
        }
      }

      traversedEdges.sort((a, b) => b.priorityScore - a.priorityScore || a.edge.edgeId.localeCompare(b.edge.edgeId));
      inMemoryRefRelationships = traversedEdges.map((x) => x.edge);
    }

    const distinctFilesAfterSet = new Set<number>();
    for (const c of finalCandidates) {
      if (c.unit.fileId != null) distinctFilesAfterSet.add(c.unit.fileId);
    }
    const candidateFilesAfterWindow = distinctFilesAfterSet.size;
    const totalCandidates = finalCandidates.length > lexicalSlice.length ? sorted.length + (finalCandidates.length - lexicalSlice.length) : sorted.length;
    const candidates = finalCandidates;
    throwIfAborted(options.signal);
    const result: KnowledgeSearchResult = {
      projectId,
      originalQuery: query,
      normalizedQuery: norm.normalizedText,
      fts5Enabled: kStats.fts5Enabled,
      totalCandidates,
      totalCandidatesIsExact: !rawPage.truncated,
      hasMore: rawPage.hasMore || lexicalSlice.length < sorted.length,
      truncated: rawPage.truncated || lexicalSlice.length < sorted.length,
      ...(rawPage.truncated
        ? { truncationReason: "knowledge_search_candidate_limit" }
        : {}),
      candidates,
      cacheHit: false,
      durationMs: Number((performance.now() - started).toFixed(2)),
      candidateFilesBeforeWindow,
      candidateFilesAfterWindow,
      ...(verifiedRelCountByFileId.size > 0
        ? { verifiedRelCountsByFileId: Object.fromEntries(verifiedRelCountByFileId.entries()) }
        : {}),
      ...(workflowEdges.size ? {workflowGraph: {edges: [...workflowEdges.values()], expandedRoots}} : {}),
      ...(inMemoryRefRelationships ? { inMemoryRefRelationships } : {}),
      ...(graphExpansionTruncations.length > 0 ? { graphExpansionTruncations } : {}),
    };

    this.searchCache.set(cacheKey, structuredClone(result), Buffer.byteLength(JSON.stringify(result)));
    return result;
  }

  private async resolveFocusAnchors(
    focusPaths: string[],
    focusSymbols: string[],
    budget: ResolvedContextBudget,
    unitTypes?: ContextBudgetOptions["unitTypes"],
    signal?: AbortSignal
  ): Promise<{ anchors: KnowledgeSearchCandidate[]; warnings: string[] }> {
    const anchors: KnowledgeSearchCandidate[] = [];
    const warnings: string[] = [];
    const seenEntities = new Set<string>();

    const maxFileAnchors = Math.max(1, Math.floor(budget.maxFiles * MAX_ANCHOR_FILE_SHARE));
    const maxSymbolAnchors = Math.max(1, Math.floor(budget.maxSymbols * MAX_ANCHOR_SYMBOL_SHARE));
    let pinnedFiles = 0;
    let pinnedSymbols = 0;

    const unitTypeAllowed = (unitType: StoredKnowledgeUnitRecord["unitType"]) =>
      !unitTypes || unitTypes.length === 0 || unitTypes.includes(unitType);

    const pushAnchor = (
      unit: StoredKnowledgeUnitRecord,
      relevanceScore: number,
      reasons: RelevanceReason[],
      structuralScore: number
    ): boolean => {
      if (isSensitivePath(unit.relativePath ?? "")) return false;
      if (!unitTypeAllowed(unit.unitType)) return false;
      const key = `${unit.entityType}:${unit.entityId}`;
      if (seenEntities.has(key)) return false;
      seenEntities.add(key);
      anchors.push({
        unit,
        relevanceScore,
        relevanceReasons: reasons,
        scoreBreakdown: {
          exactScore: relevanceScore,
          lexicalScore: 0,
          structuralScore,
          kindWeight: 20,
        },
        isAnchor: true,
      });
      return true;
    };

    const uniqueFocusPaths = Array.from(
      new Set(focusPaths.map((p) => p.trim()).filter(Boolean))
    );
    for (const fp of uniqueFocusPaths) {
      if (signal?.aborted) break;
      if (isSensitivePath(fp)) {
        warnings.push(`excluded_sensitive_file:${fp}`);
        continue;
      }
      const fileRec = await getFileByPath(this.projectRoot, fp);
      if (!fileRec) {
        warnings.push(`focus_path_not_found:${fp}`);
        continue;
      }
      if (pinnedFiles >= maxFileAnchors) {
        warnings.push(`focus_anchor_limit_reached:file:${fp}`);
        continue;
      }
      const fileUnits = await getKnowledgeUnitsByEntity(
        this.projectRoot,
        "file",
        String(fileRec.fileId)
      );
      const primary = fileUnits.find((u) => u.unitType === "file") ?? fileUnits[0];
      if (!primary) {
        warnings.push(`focus_path_not_found:${fp}`);
        continue;
      }
      if (
        pushAnchor(
          primary,
          ANCHOR_FILE_SCORE,
          ["focus_path_anchor", "exact_relative_path"],
          100
        )
      ) {
        pinnedFiles++;
      }
    }

    const uniqueFocusSymbols = Array.from(
      new Set(focusSymbols.map((s) => s.trim()).filter(Boolean))
    );
    for (const fsym of uniqueFocusSymbols) {
      if (signal?.aborted) break;
      let matches = await findSymbolsByName(this.projectRoot, {
        name: fsym,
        exact: true,
        limit: 10,
      });
      if (matches.length === 0) {
        matches = await findSymbolsByName(this.projectRoot, {
          name: fsym,
          exact: false,
          limit: 10,
        });
      }

      const resolvedUnits: Array<{
        symbolId: string;
        fileId: number;
        unit: StoredKnowledgeUnitRecord;
      }> = [];
      for (const m of matches) {
        const symUnits = await getKnowledgeUnitsByEntity(
          this.projectRoot,
          "symbol",
          m.symbolId
        );
        const symUnit = symUnits.find((u) => u.unitType === "symbol") ?? symUnits[0];
        if (!symUnit || isSensitivePath(symUnit.relativePath ?? "")) continue;
        resolvedUnits.push({
          symbolId: m.symbolId,
          fileId: m.fileId,
          unit: symUnit,
        });
      }

      if (resolvedUnits.length === 0) {
        warnings.push(`focus_symbol_not_found:${fsym}`);
        continue;
      }

      const isAmbiguous = resolvedUnits.length > 1;
      if (isAmbiguous) {
        warnings.push(`focus_symbol_ambiguous:${fsym}:${resolvedUnits.length}`);
      }

      const selected = resolvedUnits.slice(
        0,
        isAmbiguous ? MAX_AMBIGUOUS_PER_FOCUS_SYMBOL : 1
      );
      for (const item of selected) {
        if (pinnedSymbols >= maxSymbolAnchors) {
          warnings.push(`focus_anchor_limit_reached:symbol:${fsym}`);
          break;
        }
        const reasons: RelevanceReason[] = isAmbiguous
          ? ["focus_symbol_anchor", "ambiguous"]
          : ["focus_symbol_anchor", "exact_symbol_name"];
        const score = isAmbiguous ? ANCHOR_AMBIGUOUS_SYMBOL_SCORE : ANCHOR_SYMBOL_SCORE;
        if (pushAnchor(item.unit, score, reasons, 90)) {
          pinnedSymbols++;
        }

        if (pinnedFiles < maxFileAnchors) {
          const declUnits = await getKnowledgeUnitsByEntity(
            this.projectRoot,
            "file",
            String(item.fileId)
          );
          const declFileUnit =
            declUnits.find((u) => u.unitType === "file") ?? declUnits[0];
          if (
            declFileUnit &&
            pushAnchor(
              declFileUnit,
              ANCHOR_DECLARING_FILE_SCORE,
              ["focus_symbol_anchor", "declaring_file"],
              80
            )
          ) {
            pinnedFiles++;
          }
        }
      }
    }

    return { anchors, warnings };
  }

  private async resolveEndpointHandlerByIndexedLiteral(
    target: HttpRequestTargetHint,
    storage: StageStorageFacade,
    searchLiteral: (query: string) => Promise<LiteralSearchPage>,
    sourceCache: ContextSourceReadCache
  ): Promise<{ symbol: StoredSymbolRecord | null; warning?: string }> {
    const pathSegments = target.endpointPath.split("/").filter(Boolean);
    const literalName = pathSegments[pathSegments.length - 1];
    if (!literalName) return { symbol: null };

    const methodPrefix = target.method.toLowerCase();
    const hintedLiteralName = target.symbolHint.toLowerCase().startsWith(methodPrefix)
      ? target.symbolHint.slice(methodPrefix.length)
      : target.symbolHint;
    const literalCandidateNames = new Set([
      literalName,
      hintedLiteralName
        ? hintedLiteralName[0]!.toLowerCase() + hintedLiteralName.slice(1)
        : literalName,
    ]);
    const literalSymbolsById = new Map<string, StoredSymbolRecord>();
    const literalPage = await searchLiteral(target.endpointPath);
    for (const occurrence of literalPage.matches) {
      if (occurrence.literalKind !== "string" && occurrence.literalKind !== "template_static") continue;
      if (occurrence.matchType !== "exact" && occurrence.matchType !== "decoded") continue;
      if (!occurrence.ownerSymbolId || isSensitivePath(occurrence.relativePath)) continue;
      const owner = await getSymbolById(this.projectRoot, occurrence.ownerSymbolId);
      if (owner) literalSymbolsById.set(owner.symbolId, owner);
    }
    let nameLookupLimited = false;
    for (const candidateName of literalCandidateNames) {
      const matches = await findSymbolsByName(this.projectRoot, {
        name: candidateName,
        exact: true,
        limit: 16,
      });
      if (matches.length === 16) nameLookupLimited = true;
      for (const match of matches) literalSymbolsById.set(match.symbolId, match);
    }
    const literalSymbols = [...literalSymbolsById.values()];
    const verifiedLiteralIds: string[] = [];
    for (const symbol of literalSymbols) {
      const fileUnits = await getKnowledgeUnitsByEntity(
        this.projectRoot,
        "file",
        String(symbol.fileId)
      );
      const fileUnit = fileUnits.find((unit) => unit.unitType === "file") ?? fileUnits[0];
      if (!fileUnit?.relativePath || isSensitivePath(fileUnit.relativePath)) continue;
      const outcome = await readVerifiedRedactedExcerpt(
        this.projectRoot,
        storage,
        {
          fileId: symbol.fileId,
          relativePath: fileUnit.relativePath,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          associatedSymbolIds: [symbol.symbolId],
          kind: "source",
          expectedContentHash: null,
        }, undefined, sourceCache
      );
      if (outcome.ok && outcome.text.includes(target.endpointPath)) {
        verifiedLiteralIds.push(symbol.symbolId);
      }
    }

    let referencesLimited = false;
    const handlers = new Map<string, StoredSymbolRecord>();
    for (const literalSymbolId of verifiedLiteralIds) {
      const references = await queryIncomingReferencesBySymbol(
        this.projectRoot,
        literalSymbolId,
        {
          refKinds: ["references_symbol"],
          resolvedOnly: true,
          minConfidenceTier: "proven",
          limit: 32,
        }
      );
      if (references.length === 32) referencesLimited = true;
      for (const reference of references) {
        if (!reference.fromSymbolId) continue;
        const owner = await getSymbolById(this.projectRoot, reference.fromSymbolId);
        if (owner && isTraversalOwnerSymbol(owner)) handlers.set(owner.symbolId, owner);
      }
    }

    if (handlers.size > 1) {
      return {
        symbol: null,
        warning: `endpoint_literal_handler_ambiguous:${target.method}:${target.endpointPath}:${handlers.size}`,
      };
    }
    if (literalPage.hasMore || nameLookupLimited || referencesLimited) {
      return {
        symbol: null,
        warning: `endpoint_literal_candidates_truncated:${target.method}:${target.endpointPath}`,
      };
    }
    if (handlers.size === 1) return { symbol: handlers.values().next().value ?? null };
    return {
      symbol: null,
      warning: `endpoint_literal_handler_not_found:${target.method}:${target.endpointPath}`,
    };
  }

  private async collectStructuralCallsites(
    taskPlan: TaskPlan,
    endpointTargets: EndpointEvidenceTarget[]
  ): Promise<{ callsites: StructuralCallsiteInput[]; warnings: string[]; retrievalCalls: number }> {
    if (!taskPlan.requestedFacets.includes("trigger_conditions")) {
      return { callsites: [], warnings: [], retrievalCalls: 0 };
    }
    const warnings: string[] = [];
    const symbolIds = new Set(endpointTargets.map((target) => target.symbolId));
    for (const target of taskPlan.targets.filter((item) => item.kind === "symbol")) {
      const matches = await findSymbolsByName(this.projectRoot, { name: target.value, exact: true, limit: 3 });
      if (matches.length === 1) symbolIds.add(matches[0]!.symbolId);
      else warnings.push(matches.length === 0
        ? `structural_slice_target_not_found:${target.targetId}`
        : `structural_slice_target_ambiguous:${target.targetId}:${matches.length}`);
    }
    const callsites: StructuralCallsiteInput[] = [];
    let retrievalCalls = 0;
    const pathCache = new Map<number, string | null>();
    for (const symbolId of symbolIds) {
      const refs = await queryIncomingReferencesBySymbol(this.projectRoot, symbolId, {
        refKinds: ["calls_symbol", "references_symbol", "binds_handler"],
        resolvedOnly: true,
        minConfidenceTier: "proven",
        limit: 13,
      });
      retrievalCalls++;
      if (refs.length > 12) warnings.push(`structural_slice_reference_limit:${symbolId}:${refs.length - 12}`);
      for (const reference of refs.slice(0, 12)) {
        let relativePath = pathCache.get(reference.fileId);
        if (relativePath === undefined) {
          const units = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(reference.fileId));
          relativePath = units.find((unit) => unit.unitType === "file")?.relativePath ?? units[0]?.relativePath ?? null;
          pathCache.set(reference.fileId, relativePath);
        }
        if (!relativePath || isSensitivePath(relativePath)) continue;
        callsites.push({ reference, relativePath });
      }
    }
    const unique = new Map(callsites.map((item) => [item.reference.referenceId, item]));
    return { callsites: [...unique.values()], warnings, retrievalCalls };
  }

  public async buildProjectContext(
    query: string,
    options: ContextBudgetOptions = {}
  ): Promise<ContextPack> {
    const started = performance.now();
    throwIfAborted(options.signal);
    const taskPlan = createTaskPlan({ query, structured: options.task, focusPaths: options.focusPaths, focusSymbols: options.focusSymbols });
    const plannedLanes = new Set(taskPlan.lanes.map((lane) => lane.lane));
    const norm = normalizeSearchQuery(query);
    const budget = resolveBudget(options);
    const focusPaths = Array.from(new Set([...(options.focusPaths ?? []), ...taskPlan.targets.filter((target) => target.kind === "file").map((target) => target.value), ...taskPlan.constraints.includePaths])).map((p) => p.trim()).filter(Boolean);
    const requestedFocusSymbols = Array.from(new Set([...(options.focusSymbols ?? []), ...taskPlan.targets.filter((target) => target.kind === "symbol").map((target) => target.value)])).map((s) => s.trim()).filter(Boolean);
    const counter: TokenCounter = options.tokenCounter ?? new ApproxCharTokenCounter();
    const { projectId, revisionKey, projectIndexRevision, graphRevision, storage } =
      await this.getStorageFacade();
    const deferTokenBudget = Boolean(options.deferTokenBudget);
    const baseCachePayload = {
      projectId,
      revisionKey,
      v: CONTEXT_PACK_SCHEMA_VERSION,
      q: norm.normalizedText,
      focusPaths,
      requestedFocusSymbols,
      budget,
      unitTypes: options.unitTypes ?? null,
      taskPlan,
      counterName: counter.name,
      importExpansionBaseline: process.env.CODETRAXIS_IMPORT_EXPANSION_BASELINE === "1",
      importReserveSlots: getImportReserveSlots(),
      diagSpecMode: getDiagSpecMode(),
      expFileWindow: getExpFileWindow(),
      expFileWindowRawLimit: getExpFileWindow() ? getExpFileWindowRawLimit(40) : null,
      expDemoteTests: getExpDemoteTests(),
      expCorrectedImport: getExpCorrectedImport(),
      expSymbolRefGraph: getExpSymbolRefGraph(),
      expTwoLayerGraph: getExpTwoLayerGraph(),
      expHubPolicy: getExpHubPolicy(),
    };
    const standardCacheKey = JSON.stringify(baseCachePayload);
    const cacheKey = deferTokenBudget
      ? JSON.stringify({ ...baseCachePayload, deferTokenBudget: true })
      : standardCacheKey;
    if (!options.tokenCounter) {
      const cached = this.contextPackCache.get(cacheKey);
      if (cached) {
        for (const [path, hash] of cached.fingerprints) {
          throwIfAborted(options.signal);
          if (!(await verifySourceUnchangedBeforeCommit(this.projectRoot, path, hash)).matches) {
            throw new SourceSnapshotChangedError([path]);
          }
        }
        return { ...structuredClone(cached.pack), cacheHit: true };
      }
    }
    const discoverySources = new ContextSourceReadCache();
    const literalPageCache = new Map<string, Promise<LiteralSearchPage>>();
    const searchLiteralCached = (literalQuery: string): Promise<LiteralSearchPage> => {
      let pending = literalPageCache.get(literalQuery);
      if (!pending) {
        pending = searchLiteralsPage(this.projectRoot, { query: literalQuery, limit: 40 });
        literalPageCache.set(literalQuery, pending);
      }
      return pending;
    };

    // HTTP investigations frequently contain a precise method/path but no source symbol.
    // Verify the conventional method+resource hint in the Rust-backed Symbol Index before
    // using it. Ambiguous or absent hints fall back to the original query unchanged.
    const inferredHttpTargets = Array.from(new Map([
      ...inferHttpRequestTargets(query),
      ...taskPlan.targets.filter((target) => target.kind === "http_endpoint" && target.method).flatMap((target) => inferHttpRequestTargets(`${target.method} ${target.value}`)),
    ].map((target) => [`${target.method}:${target.endpointPath}`, target] as const)).values()).slice(0, MAX_ENDPOINT_TARGETS);
    const verifiedHttpTargets: Array<EndpointEvidenceTarget> = [];
    const endpointDiscoveryWarnings: string[] = [];
    const nonCurrentReferenceRows = inferredHttpTargets.length > 0
      ? await Promise.all(
          ["stale", "needs_indexing", "failed"].map((status) =>
            listReferenceIndexFiles(this.projectRoot, status, 0, 1)
          )
        )
      : [];
    let referenceStageCurrent = false;
    if (inferredHttpTargets.length > 0 && this.pipelineManager) {
      try {
        const status = this.pipelineManager.getProjectPipelineStatus(this.projectRoot);
        const referenceStage = status.stages["reference-index"];
        referenceStageCurrent = Boolean(
          referenceStage?.status === "completed" &&
          referenceStage.outputRevision >= status.currentRevision
        );
      } catch {
        referenceStageCurrent = false;
      }
    }
    const referenceEnumerationCurrent =
      referenceStageCurrent && nonCurrentReferenceRows.every((rows) => rows.length === 0);
    for (const target of inferredHttpTargets) {
      const exactMatches = await findSymbolsByName(this.projectRoot, {
        name: target.symbolHint,
        exact: true,
        limit: 8,
      });
      const callableMatches = exactMatches.filter(isTraversalOwnerSymbol);
      let resolvedSymbol = callableMatches.length === 1 ? callableMatches[0]! : null;
      if (!resolvedSymbol) {
        const literalResolution = await this.resolveEndpointHandlerByIndexedLiteral(target, storage, searchLiteralCached, discoverySources);
        resolvedSymbol = literalResolution.symbol;
        if (literalResolution.warning) endpointDiscoveryWarnings.push(literalResolution.warning);
      }
      if (resolvedSymbol) {
        verifiedHttpTargets.push({
          symbolId: resolvedSymbol.symbolId,
          symbolName: resolvedSymbol.name,
          method: target.method,
          endpointPath: target.endpointPath,
          directQueryLimited: false,
          higherLevelQueryLimited: false,
          directReferenceIds: [],
          higherLevelReferenceIds: [],
          endpointReferenceIds: [],
          directEnumerationStatus: referenceEnumerationCurrent ? "not_attempted" : "stale",
          higherLevelEnumerationStatus: referenceEnumerationCurrent ? "not_attempted" : "stale",
          directRetrievalOmissionReasons: referenceEnumerationCurrent ? [] : ["reference_index_not_current"],
          higherLevelRetrievalOmissionReasons: referenceEnumerationCurrent ? [] : ["reference_index_not_current"],
        });
      }
    }
    const verifiedHttpSymbolNames = verifiedHttpTargets.map((target) => target.symbolName);
    const focusSymbols = Array.from(new Set([...requestedFocusSymbols, ...verifiedHttpSymbolNames]));
    const retrievalQuery = verifiedHttpSymbolNames.length > 0 ? verifiedHttpSymbolNames.join(" ") : query;

    const [anchorRes, searchRes] = await Promise.all([
      plannedLanes.has("focus_anchors") && (focusPaths.length > 0 || focusSymbols.length > 0)
        ? this.resolveFocusAnchors(
            focusPaths,
            focusSymbols,
            budget,
            options.unitTypes,
            options.signal
          )
        : Promise.resolve({ anchors: [], warnings: [] }),
      plannedLanes.has("knowledge") ? this.searchProjectKnowledge(retrievalQuery, {
        unitTypes: options.unitTypes,
        limit: taskPlan.decomposition.isNaturalLanguageTask ? 80 : Math.min(80, budget.maxSymbols + budget.maxFiles + budget.maxDocExcerpts),
        maxGraphDepth: Math.min(2, budget.maxGraphDepth),
        includeGraphExpansion: plannedLanes.has("graph") && budget.maxGraphDepth > 0,
        includeDocumentation: plannedLanes.has("documentation") && budget.maxDocExcerpts > 0,
        taskPlan,
        signal: options.signal,
      }) : Promise.resolve<KnowledgeSearchResult>({
        projectId,
        originalQuery: retrievalQuery,
        normalizedQuery: norm.normalizedText,
        fts5Enabled: true,
        totalCandidates: 0,
        totalCandidatesIsExact: true,
        hasMore: false,
        truncated: false,
        candidates: [],
        cacheHit: false,
        durationMs: 0,
      }),
    ]);

    const mergedByEntity = new Map<string, KnowledgeSearchCandidate>();
    const literalWarnings: string[] = [];
    for (const anchor of anchorRes.anchors) {
      mergedByEntity.set(`${anchor.unit.entityType}:${anchor.unit.entityId}`, anchor);
    }
    for (const cand of searchRes.candidates) {
      const key = `${cand.unit.entityType}:${cand.unit.entityId}`;
      const existing = mergedByEntity.get(key);
      if (!existing) {
        mergedByEntity.set(key, cand);
      } else {
        existing.relevanceReasons = Array.from(
          new Set([...existing.relevanceReasons, ...cand.relevanceReasons])
        );
      }
    }
    const literalQueries = new Set([
      ...inferredHttpTargets.map((target) => target.endpointPath),
      ...taskPlan.targets.filter((target) => target.kind === "literal" || target.kind === "http_endpoint").map((target) => target.value),
      ...(plannedLanes.has("knowledge") && taskPlan.inference.unclassifiedFreeForm ? taskPlan.decomposition.literals : []),
    ]);
    for (const match of query.matchAll(/(["'`])([^\n]{2,512}?)\1/g)) literalQueries.add(match[2]!);
    if (literalQueries.size > 8) literalWarnings.push(`task_lane_truncated:literal:${literalQueries.size - 8}`);
    const exactLiteralQueries = [...literalQueries].slice(0, 8);
    const lexicalCandidates = [...mergedByEntity.values()];
    const compoundQueries = taskPlan.inference.unclassifiedFreeForm
      ? norm.meaningfulTokens
          .filter((token) => /^[a-z0-9]{4,64}$/.test(token))
          .filter((token) => lexicalCandidates.length < 4 || !lexicalCandidates.some(({ unit }) =>
            `${unit.title} ${unit.relativePath ?? ""} ${unit.searchableText}`.toLowerCase().includes(token)
          ))
          .slice(0, 4)
      : [];
    const literalPages = [
      ...await Promise.all(exactLiteralQueries.map(searchLiteralCached)),
      ...await Promise.all(compoundQueries.map(query =>
        searchLiteralsPage(this.projectRoot, { query, compoundPrefix: true, limit: 8 })
      )),
    ];
    const compoundAnchorKeys = new Set<string>();
    const compoundExcerpts = new Map<number, EndpointPlannedExcerpt>();
    for (const [pageIndex, page] of literalPages.entries()) {
      if (page.hasMore) literalWarnings.push(`literal_search_truncated:${page.totalMatched}`);
      for (const occurrence of page.matches) {
        if (isSensitivePath(occurrence.relativePath)) continue;
        const units = occurrence.ownerSymbolId
          ? await getKnowledgeUnitsByEntity(this.projectRoot, "symbol", occurrence.ownerSymbolId)
          : await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(occurrence.fileId));
        const statementUnits = units.length || !occurrence.ownerSymbolId ? units
          : await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(occurrence.fileId));
        const unit = statementUnits.find((item) => item.unitType === (occurrence.ownerSymbolId ? "symbol" : "file")) ?? statementUnits[0];
        if (!unit || (options.unitTypes?.length && !options.unitTypes.includes(unit.unitType))) continue;
        const reason: RelevanceReason = occurrence.matchType === "exact" ? "literal_exact"
          : occurrence.matchType === "decoded" ? "literal_decoded"
          : occurrence.matchType === "canonical_alias" ? "literal_canonical_alias" : "literal_fragment";
        const base = occurrence.matchType === "exact" ? 210 : occurrence.matchType === "decoded" ? 205 : occurrence.matchType === "canonical_alias" ? 175
          : pageIndex >= exactLiteralQueries.length ? 185 : 130;
        const pathIntentBonus = inferredHttpTargets.length > 0 && /(^|\/)(api|route|routes|endpoint|endpoints|service|services)(\/|\.|$)/i.test(occurrence.relativePath) ? 12 : 0;
        const candidate: KnowledgeSearchCandidate = { unit, relevanceScore: base + pathIntentBonus, relevanceReasons: [reason], scoreBreakdown: { exactScore: base, lexicalScore: 0, structuralScore: pathIntentBonus, kindWeight: 0 } };
        const key = `${unit.entityType}:${unit.entityId}`; const prior = mergedByEntity.get(key);
        if (pageIndex >= exactLiteralQueries.length && compoundAnchorKeys.size < 4) {
          compoundAnchorKeys.add(key);
          if (compoundExcerpts.size < 2 && !compoundExcerpts.has(occurrence.fileId)) {
            compoundExcerpts.set(occurrence.fileId, {
              fileId: occurrence.fileId,
              relativePath: occurrence.relativePath,
              startLine: Math.max(1, occurrence.startLine - 2),
              endLine: occurrence.startLine + 14,
              associatedSymbolIds: occurrence.ownerSymbolId ? [occurrence.ownerSymbolId] : [],
              targetSymbolId: occurrence.ownerSymbolId ?? unit.entityId,
              evidenceRole: "literal_site",
            });
          }
        }
        if (!prior || candidate.relevanceScore > prior.relevanceScore) mergedByEntity.set(key, candidate);
        else prior.relevanceReasons = Array.from(new Set([...prior.relevanceReasons, reason]));
      }
    }

    let endpointEvidencePlan:
      | Awaited<ReturnType<ProjectKnowledgeService["buildEndpointEvidencePlans"]>>
      | undefined;
    if (verifiedHttpTargets.length > 0 && plannedLanes.has("references")) {
      endpointEvidencePlan = await this.buildEndpointEvidencePlans(verifiedHttpTargets);
      for (const cand of endpointEvidencePlan.candidates) {
        const key = `${cand.unit.entityType}:${cand.unit.entityId}`;
        const existing = mergedByEntity.get(key);
        if (!existing || cand.relevanceScore > existing.relevanceScore) {
          mergedByEntity.set(key, cand);
        } else {
          existing.relevanceReasons = Array.from(
            new Set([...existing.relevanceReasons, ...cand.relevanceReasons])
          );
        }
      }
    }
    const structuralPlan = await this.collectStructuralCallsites(taskPlan, verifiedHttpTargets);

    // Exact endpoint investigations must not expand every consumer of a shared module.
    // Keep broad importers for module/architecture queries, and retain any file promoted
    // by a proven symbol reference in the bounded endpoint evidence plan.
    const mergedCandidates = [...mergedByEntity].sort(([left], [right]) =>
      Number(compoundAnchorKeys.has(right)) - Number(compoundAnchorKeys.has(left))
    ).map(([, candidate]) => candidate);
    const broadImporterFileIds = new Set<number>();
    if (verifiedHttpTargets.length > 0) {
      for (const cand of mergedCandidates) {
        if (
          cand.unit.fileId != null &&
          cand.relevanceReasons.includes("imported_by") &&
          !endpointEvidencePlan?.evidenceFileIds.has(cand.unit.fileId)
        ) {
          broadImporterFileIds.add(cand.unit.fileId);
        }
      }
    }
    const candidates = mergedCandidates.filter((cand) => {
      const candidatePath = cand.unit.relativePath;
      if (candidatePath && taskPlan.constraints.excludePaths.some((prefix) => candidatePath === prefix || candidatePath.startsWith(`${prefix.replace(/\/$/, "")}/`))) return false;
      if (verifiedHttpTargets.length === 0 || endpointEvidencePlan?.evidenceFileIds.has(cand.unit.fileId ?? -1)) {
        return true;
      }
      return cand.unit.fileId == null || !broadImporterFileIds.has(cand.unit.fileId);
    });
    let twoLayerPlan:
      | {
          candidateItems: GraphEvidenceEntry[];
          totalCandidateTokens: number;
          droppedCounts: Record<string, number>;
        }
      | undefined;

    if (getExpTwoLayerGraph()) {
      twoLayerPlan = await this.buildTwoLayerGraphEvidence({
        revisionKey,
        query,
        meaningfulTokens: norm.meaningfulTokens,
        candidates,
        budget,
        counter,
        hubPolicyEnabled: getExpHubPolicy(),
      });
    }

    const unresolvedSemantics = [...taskPlan.decomposition.unresolvedSemantics];
    if (taskPlan.decomposition.isNaturalLanguageTask && taskPlan.decomposition.conceptGroups.length > 0) {
      for (const group of taskPlan.decomposition.conceptGroups) {
        const covered = candidates.some(({ unit }) => {
          const hay = `${unit.title} ${unit.relativePath ?? ""} ${unit.searchableText}`.toLowerCase();
          return group.terms.some((term) => hay.includes(term));
        });
        if (!covered) {
          unresolvedSemantics.push(`unresolved_concept:${group.concept}`);
        }
      }
    }

    return this.assembleContextPack({
      started,
      projectId,
      originalQuery: query,
      normalizedQuery: norm.normalizedText,
      projectIndexRevision,
      graphRevision,
      budget,
      counter,
      storage,
      taskPlan,
      taskPlanExecution: {
        lanes: [...new Set([...plannedLanes, ...(literalPages.length ? ["literal" as const] : [])])].map(lane => lane === "runtime"
          ? { lane, status: "skipped" as const, calls: 0, reason: "runtime_execution_owned_by_api_layer" }
          : lane === "references" && verifiedHttpTargets.length === 0 && structuralPlan.retrievalCalls === 0
            ? { lane, status: "executed" as const, calls: 0, reason: "projected_by_graph_lane" }
            : { lane, status: "executed" as const, calls: lane === "literal" ? literalPages.length : lane === "references" ? verifiedHttpTargets.length + structuralPlan.retrievalCalls : 1 }),
        facets: taskPlan.requestedFacets.map((facet) => {
          const unsupported = taskPlan.unsupportedFacets.find((item) => item.facet === facet);
          if (unsupported) return { facet, status: "partial" as const, reason: unsupported.reason };
          if (facet === "runtime_evidence") return { facet, status: "not_attempted" as const, reason: "runtime_execution_owned_by_api_layer" };
          return { facet, status: "attempted" as const };
        }),
        totalCalls: literalPages.length + taskPlan.lanes.filter((lane) => lane.lane !== "runtime" && lane.lane !== "literal").reduce((sum, lane) => sum + (lane.lane === "references" ? verifiedHttpTargets.length + structuralPlan.retrievalCalls : 1), 0),
        ...(unresolvedSemantics.length > 0 ? { unresolvedSemantics: Array.from(new Set(unresolvedSemantics)) } : {}),
      },
      candidates,
      initialWarnings: [
        ...anchorRes.warnings, ...endpointDiscoveryWarnings, ...literalWarnings,
        ...taskPlan.unsupportedFacets.map((item) => `task_facet_partial:${item.facet}:${item.reason}`),
        ...structuralPlan.warnings,
        ...(compoundQueries.length ? ["searched_compound_literals_for_uncovered_query_terms"] : []),
        ...(!candidates.length ? ["no_indexed_evidence_retrieved:flow_presence_unknown"] : []),
        ...(taskPlan.inference.unclassifiedFreeForm ? ["task_free_form_semantics:structural_only"] : []),
        ...verifiedHttpSymbolNames.map((name) => `inferred_http_symbol_anchor:${name}`),
      ],
      cacheKey: options.tokenCounter ? null : cacheKey,
      standardCacheKey: options.tokenCounter ? null : standardCacheKey,
      deferTokenBudget,
      signal: options.signal,
      candidateFilesBeforeWindow: searchRes.candidateFilesBeforeWindow,
      candidateFilesAfterWindow: searchRes.candidateFilesAfterWindow,
      verifiedRelCountsByFileId: searchRes.verifiedRelCountsByFileId,
      sourceCache: discoverySources,
      workflowGraph: taskPlan.constraints.excludePaths.length ? undefined : searchRes.workflowGraph,
      inMemoryRefRelationships: searchRes.inMemoryRefRelationships,
      twoLayerPlan,
      priorityRelationships: endpointEvidencePlan?.relationships,
      priorityExcerpts: [...(endpointEvidencePlan?.excerpts ?? []), ...compoundExcerpts.values()],
      targetedEvidenceFileIds: endpointEvidencePlan?.evidenceFileIds,
      endpointEvidenceTargets: endpointEvidencePlan?.targets,
      structuralCallsites: structuralPlan.callsites,
      graphExpansionTruncations: searchRes.graphExpansionTruncations,
      knowledgeSearchTruncated: searchRes.truncated,
      knowledgeSearchHasMore: searchRes.hasMore,
      knowledgeSearchTruncationReason: searchRes.truncationReason,
    });
  }

  private async buildEndpointEvidencePlans(targets: EndpointEvidenceTarget[]): Promise<{
    candidates: KnowledgeSearchCandidate[];
    relationships: ContextRelationshipEntry[];
    excerpts: EndpointPlannedExcerpt[];
    evidenceFileIds: Set<number>;
    targets: EndpointEvidenceTarget[];
  }> {
    const plans = [];
    for (const target of targets.slice(0, MAX_ENDPOINT_TARGETS)) {
      plans.push(await this.buildEndpointEvidencePlan(target));
    }
    const candidates = plans.flatMap((plan) => plan.candidates);
    const relationships: ContextRelationshipEntry[] = [];
    const excerpts: EndpointPlannedExcerpt[] = [];
    const maxRows = Math.max(0, ...plans.map((plan) => Math.max(plan.relationships.length, plan.excerpts.length)));
    for (let index = 0; index < maxRows; index++) {
      for (const plan of plans) {
        if (plan.relationships[index]) relationships.push(plan.relationships[index]!);
        if (plan.excerpts[index]) excerpts.push(plan.excerpts[index]!);
      }
    }
    return {
      candidates,
      relationships,
      excerpts,
      evidenceFileIds: new Set(plans.flatMap((plan) => Array.from(plan.evidenceFileIds))),
      targets: plans.map((plan) => plan.target),
    };
  }

  private async buildEndpointEvidencePlan(target: EndpointEvidenceTarget): Promise<{
    candidates: KnowledgeSearchCandidate[];
    relationships: ContextRelationshipEntry[];
    excerpts: EndpointPlannedExcerpt[];
    evidenceFileIds: Set<number>;
    target: EndpointEvidenceTarget;
  }> {
    const candidates: KnowledgeSearchCandidate[] = [];
    const relationships: ContextRelationshipEntry[] = [];
    const excerpts: EndpointPlannedExcerpt[] = [];
    const evidenceFileIds = new Set<number>();
    const seenCandidates = new Set<string>();
    const seenRelationships = new Set<string>();
    const seenExcerptKeys = new Set<string>();

    const addCandidate = async (
      entityType: "symbol" | "file",
      entityId: string,
      score: number,
      reason: RelevanceReason
    ) => {
      const key = `${entityType}:${entityId}`;
      if (seenCandidates.has(key)) return;
      const units = await getKnowledgeUnitsByEntity(this.projectRoot, entityType, entityId);
      const unit = units.find((u) => u.unitType === entityType) ?? units[0];
      if (!unit || isSensitivePath(unit.relativePath ?? "")) return;
      seenCandidates.add(key);
      if (unit.fileId != null) evidenceFileIds.add(unit.fileId);
      candidates.push({
        unit,
        relevanceScore: score,
        relevanceReasons: [reason],
        scoreBreakdown: {
          exactScore: 0,
          lexicalScore: 0,
          structuralScore: score,
          kindWeight: entityType === "symbol" ? 15 : 8,
        },
      });
    };

    // The exact endpoint target is direct evidence even when its declaring module also
    // has broad incoming imports. Protect its stable file ID before classifying importers.
    await addCandidate("symbol", target.symbolId, ANCHOR_SYMBOL_SCORE, "focus_symbol_anchor");

    const addDefinitionExcerpt = async (
      symbolId: string,
      role: EndpointPlannedExcerpt["evidenceRole"]
    ) => {
      const symbol = await getSymbolById(this.projectRoot, symbolId);
      if (!symbol) return;
      const fileUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(symbol.fileId));
      const fileUnit = fileUnits.find((unit) => unit.unitType === "file") ?? fileUnits[0];
      if (!fileUnit?.relativePath || isSensitivePath(fileUnit.relativePath)) return;
      const key = `definition:${symbol.symbolId}:${symbol.startLine}:${symbol.endLine}`;
      if (seenExcerptKeys.has(key)) return;
      seenExcerptKeys.add(key);
      evidenceFileIds.add(symbol.fileId);
      excerpts.push({
        fileId: symbol.fileId,
        relativePath: fileUnit.relativePath,
        startLine: symbol.startLine,
        endLine: Math.min(symbol.endLine, symbol.startLine + 119),
        associatedSymbolIds: [symbolId],
        targetSymbolId: target.symbolId,
        evidenceRole: role,
      });
    };

    await addDefinitionExcerpt(target.symbolId, "definition");

    const addReference = async (ref: StoredSymbolReferenceRecord, score: number) => {
      if (!ref.targetSymbolId || !ref.fromSymbolId || ref.resolutionStatus !== "resolved") return;
      const edgeId = `edge:sref:${ref.referenceId}`;
      if (!seenRelationships.has(edgeId)) {
        seenRelationships.add(edgeId);
        relationships.push({
          edgeId,
          fromNodeId: `sym:${ref.fromSymbolId}`,
          toNodeId: `sym:${ref.targetSymbolId}`,
          edgeType: ref.refKind as ContextRelationshipEntry["edgeType"],
          sourceRecordId: ref.referenceId,
          sourceSpecifier: `${ref.fromSymbolName ?? ref.sourceName} -> ${ref.targetSymbolName ?? ref.sourceName}`,
          resolutionStatus: ref.resolutionStatus,
          diagnostic: `${ref.resolutionReason}@L${ref.line}`,
        });
      }

      const fileUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(ref.fileId));
      const fileUnit = fileUnits.find((u) => u.unitType === "file") ?? fileUnits[0];
      if (!fileUnit?.relativePath || isSensitivePath(fileUnit.relativePath)) return;
      evidenceFileIds.add(ref.fileId);
      await addCandidate("file", String(ref.fileId), score, "symbol_ref_caller");
      await addCandidate("symbol", ref.fromSymbolId, score + 10, "symbol_ref_caller");
      const excerptKey = `${ref.fileId}:${ref.line}:${ref.referenceId}`;
      if (!seenExcerptKeys.has(excerptKey)) {
        seenExcerptKeys.add(excerptKey);
        excerpts.push({
          fileId: ref.fileId,
          relativePath: fileUnit.relativePath,
          startLine: Math.max(1, ref.line - REFERENCE_SITE_CONTEXT_LINES),
          endLine: ref.line + REFERENCE_SITE_CONTEXT_LINES,
          associatedSymbolIds: [ref.fromSymbolId, ref.targetSymbolId],
          reference: ref,
          targetSymbolId: target.symbolId,
          evidenceRole: "direct_caller",
        });
      }
    };

    const targetSymbol = await getSymbolById(this.projectRoot, target.symbolId);
    if (targetSymbol) {
      const outgoing = await queryOutgoingReferences(this.projectRoot, targetSymbol.fileId, {
        refKinds: ["references_symbol"],
        resolvedOnly: true,
        minConfidenceTier: "proven",
        limit: MAX_ENDPOINT_OUTGOING_REFS,
      });
      for (const ref of outgoing) {
        if (ref.fromSymbolId !== target.symbolId || !ref.targetSymbolId) continue;
        target.endpointReferenceIds.push(ref.referenceId);
        await addReference(ref, 230);
        await addCandidate("symbol", ref.targetSymbolId, 245, "symbol_ref_neighbor");
        await addDefinitionExcerpt(ref.targetSymbolId, "endpoint_definition");
      }
    }

    const directPage = await queryIncomingReferencesBySymbol(this.projectRoot, target.symbolId, {
      refKinds: ["calls_symbol"],
      resolvedOnly: true,
      minConfidenceTier: "proven",
      limit: MAX_ENDPOINT_CALL_REFS + 1,
    });
    const directRefs = directPage.slice(0, MAX_ENDPOINT_CALL_REFS);
    target.directQueryLimited = directPage.length > MAX_ENDPOINT_CALL_REFS;
    if (target.directEnumerationStatus !== "stale") {
      target.directEnumerationStatus = target.directQueryLimited ? "partial" : "exhausted";
    }
    if (target.directQueryLimited) {
      target.directRetrievalOmissionReasons.push("incoming_reference_limit_reached");
    }

    for (const ref of directRefs) {
      target.directReferenceIds.push(ref.referenceId);
      await addReference(ref, 220);
      const symbols = await getSymbolsByFileId(this.projectRoot, ref.fileId, {
        limit: 200,
        offset: 0,
      });
      const owner = resolveEnclosingTraversalOwner(symbols, ref.fromSymbolId, ref.line);
      if (!owner) continue;
      await addCandidate("symbol", owner.symbolId, 240, "symbol_ref_caller");

      const callerPage = await queryIncomingReferencesBySymbol(this.projectRoot, owner.symbolId, {
        refKinds: ["dispatches_thunk", "calls_symbol"],
        resolvedOnly: true,
        minConfidenceTier: "proven",
        limit: MAX_ENDPOINT_CALL_REFS + 1,
      });
      const callerRefs = callerPage.slice(0, MAX_ENDPOINT_CALL_REFS);
      for (const callerRef of callerRefs) {
        target.higherLevelReferenceIds.push(callerRef.referenceId);
        await addReference(callerRef, 200);
        const planned = excerpts.find((excerpt) => excerpt.reference?.referenceId === callerRef.referenceId);
        if (planned) planned.evidenceRole = "higher_level_caller";
      }
      if (callerPage.length > MAX_ENDPOINT_CALL_REFS) target.higherLevelQueryLimited = true;
    }

    if (target.higherLevelEnumerationStatus !== "stale") {
      if (directRefs.length === 0 && target.directEnumerationStatus === "exhausted") {
        target.higherLevelEnumerationStatus = "not_attempted";
        target.higherLevelRetrievalOmissionReasons.push("no_direct_callers_to_expand");
      } else if (target.directQueryLimited || target.higherLevelQueryLimited) {
        target.higherLevelEnumerationStatus = "partial";
        target.higherLevelRetrievalOmissionReasons.push(
          target.directQueryLimited
            ? "direct_caller_enumeration_partial"
            : "incoming_reference_limit_reached"
        );
      } else {
        target.higherLevelEnumerationStatus = "exhausted";
      }
    }

    return { candidates, relationships, excerpts, evidenceFileIds, target };
  }

  public async getProjectOverview(options: ContextBudgetOptions = {}): Promise<ContextPack> {
    const started = performance.now();
    const budget = resolveBudget({ maxTokens: 2_500, maxExcerpts: 4, maxDocExcerpts: 2, ...options });
    const counter = options.tokenCounter ?? new ApproxCharTokenCounter();
    const { projectId, projectIndexRevision, graphRevision, storage } = await this.getStorageFacade();

    const candidates: KnowledgeSearchCandidate[] = [];
    const overviewUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "project", projectId);
    for (const u of overviewUnits) {
      candidates.push({
        unit: u,
        relevanceScore: 150,
        relevanceReasons: ["project_overview"],
        scoreBreakdown: { exactScore: 100, lexicalScore: 0, structuralScore: 40, kindWeight: 10 },
      });
    }

    const docs = await searchKnowledgeUnits(this.projectRoot, {
      exactTerms: ["README.md", "README"],
      unitTypes: ["documentation"],
      limit: 3,
    });
    for (const h of docs) {
      candidates.push(scoreUnitCandidate(h, ["README.md"], ["readme"]));
    }

    return this.assembleContextPack({
      started,
      projectId,
      originalQuery: "__project_overview__",
      normalizedQuery: "project_overview",
      projectIndexRevision,
      graphRevision,
      budget,
      counter,
      storage,
      candidates,
      cacheKey: null,
      signal: options.signal,
    });
  }

  public async getSymbolContext(
    symbolId: string,
    options: ContextBudgetOptions = {}
  ): Promise<ContextPack> {
    const started = performance.now();
    const budget = resolveBudget(options);
    const counter = options.tokenCounter ?? new ApproxCharTokenCounter();
    const { projectId, projectIndexRevision, graphRevision, storage } = await this.getStorageFacade();

    const candidates: KnowledgeSearchCandidate[] = [];
    const symUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "symbol", symbolId);
    for (const u of symUnits) {
      candidates.push({
        unit: u,
        relevanceScore: 200,
        relevanceReasons: ["exact_symbol_name"],
        scoreBreakdown: { exactScore: 100, lexicalScore: 0, structuralScore: 80, kindWeight: 20 },
      });
    }

    const relatedFiles = await getFilesRelatedToSymbol(this.projectRoot, symbolId, 15);
    for (const rel of relatedFiles) {
      if (rel.fileNode.fileId == null) continue;
      const fUnits = await getKnowledgeUnitsByEntity(
        this.projectRoot,
        "file",
        String(rel.fileNode.fileId)
      );
      for (const fu of fUnits) {
        const isDecl = rel.relationKind === "declaring_file";
        candidates.push({
          unit: fu,
          relevanceScore: isDecl ? 160 : 90,
          relevanceReasons: [isDecl ? "declaring_file" : "imported_by"],
          scoreBreakdown: {
            exactScore: 0,
            lexicalScore: 0,
            structuralScore: isDecl ? 120 : 60,
            kindWeight: 10,
          },
        });
      }
    }

    return this.assembleContextPack({
      started,
      projectId,
      originalQuery: `symbol:${symbolId}`,
      normalizedQuery: symbolId,
      projectIndexRevision,
      graphRevision,
      budget,
      counter,
      storage,
      candidates,
      cacheKey: null,
      signal: options.signal,
    });
  }

  public async getFileContext(
    fileId: number,
    options: ContextBudgetOptions = {}
  ): Promise<ContextPack> {
    const started = performance.now();
    const budget = resolveBudget(options);
    const counter = options.tokenCounter ?? new ApproxCharTokenCounter();
    const { projectId, projectIndexRevision, graphRevision, storage } = await this.getStorageFacade();

    const candidates: KnowledgeSearchCandidate[] = [];
    const fileUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "file", String(fileId));
    for (const u of fileUnits) {
      candidates.push({
        unit: u,
        relevanceScore: u.unitType === "file" ? 200 : 185,
        relevanceReasons: [u.unitType === "documentation" ? "related_documentation" : "exact_file_name"],
        scoreBreakdown: { exactScore: 100, lexicalScore: 0, structuralScore: 80, kindWeight: 20 },
      });
    }

    const symsInFile = await getSymbolsInFile(this.projectRoot, fileId, budget.maxSymbols, 0);
    for (const s of symsInFile) {
      const symUnits = await getKnowledgeUnitsByEntity(this.projectRoot, "symbol", s.entityId);
      for (const su of symUnits) {
        candidates.push({
          unit: su,
          relevanceScore: s.isExported ? 140 : 110,
          relevanceReasons: ["declaring_file"],
          scoreBreakdown: { exactScore: 0, lexicalScore: 0, structuralScore: 100, kindWeight: 15 },
        });
      }
    }

    return this.assembleContextPack({
      started,
      projectId,
      originalQuery: `file:${fileId}`,
      normalizedQuery: String(fileId),
      projectIndexRevision,
      graphRevision,
      budget,
      counter,
      storage,
      candidates,
      cacheKey: null,
      signal: options.signal,
    });
  }

  public async getRelatedProjectContext(
    entityIdOrPathOrNodeId: string,
    options: ContextBudgetOptions = {}
  ): Promise<ContextPack> {
    const trimmed = entityIdOrPathOrNodeId.trim();
    if (trimmed.startsWith("sym:")) {
      return this.getSymbolContext(trimmed.slice(4), options);
    }
    if (trimmed.startsWith("file:")) {
      const fid = Number(trimmed.slice(5));
      if (Number.isInteger(fid) && fid > 0) {
        return this.getFileContext(fid, options);
      }
    }
    if (trimmed.startsWith("ku:")) {
      const u = await this.getKnowledgeUnit(trimmed);
      if (u?.entityType === "symbol") return this.getSymbolContext(u.entityId, options);
      if (u?.entityType === "file" && u.fileId) return this.getFileContext(u.fileId, options);
    }
    const byPath = await getFileByPath(this.projectRoot, trimmed);
    if (byPath) {
      return this.getFileContext(byPath.fileId, options);
    }
    return this.buildProjectContext(trimmed, options);
  }

  private async assembleContextPack(params: {
    started: number;
    projectId: string;
    originalQuery: string;
    normalizedQuery: string;
    projectIndexRevision: number;
    graphRevision: number;
    budget: ResolvedContextBudget;
    counter: TokenCounter;
    storage: StageStorageFacade;
    taskPlan?: TaskPlan;
    taskPlanExecution?: ContextPack["taskPlanExecution"];
    candidates: KnowledgeSearchCandidate[];
    initialWarnings?: string[];
    cacheKey: string | null;
    standardCacheKey?: string | null;
    deferTokenBudget?: boolean;
    signal?: AbortSignal;
    candidateFilesBeforeWindow?: number;
    candidateFilesAfterWindow?: number;
    verifiedRelCountsByFileId?: Record<number, number>;
    inMemoryRefRelationships?: ContextRelationshipEntry[];
    twoLayerPlan?: {
      candidateItems: GraphEvidenceEntry[];
      totalCandidateTokens: number;
      droppedCounts: Record<string, number>;
    };
    sourceCache?: ContextSourceReadCache;
    workflowGraph?: WorkflowGraphEvidence;
    priorityRelationships?: ContextRelationshipEntry[];
    priorityExcerpts?: EndpointPlannedExcerpt[];
    targetedEvidenceFileIds?: Set<number>;
    endpointEvidenceTargets?: EndpointEvidenceTarget[];
    structuralCallsites?: StructuralCallsiteInput[];
    graphExpansionTruncations?: Array<{ rootNodeId: string; reason: string }>;
    knowledgeSearchTruncated?: boolean;
    knowledgeSearchHasMore?: boolean;
    knowledgeSearchTruncationReason?: string;
  }): Promise<ContextPack> {
    const sourceReadCache = params.sourceCache ?? new ContextSourceReadCache();
    const {
      started,
      projectId,
      originalQuery,
      normalizedQuery,
      projectIndexRevision,
      graphRevision,
      budget,
      counter,
      storage,
      taskPlan,
      taskPlanExecution,
      candidates,
      initialWarnings,
      cacheKey,
      standardCacheKey,
      deferTokenBudget = false,
      signal,
      candidateFilesBeforeWindow,
      candidateFilesAfterWindow,
      verifiedRelCountsByFileId,
      inMemoryRefRelationships,
      twoLayerPlan,
      priorityRelationships,
      priorityExcerpts,
      targetedEvidenceFileIds,
      endpointEvidenceTargets,
      structuralCallsites,
      graphExpansionTruncations,
      knowledgeSearchTruncated,
      knowledgeSearchHasMore,
      knowledgeSearchTruncationReason,
    } = params;

    const units: ContextUnitEntry[] = [];
    const relationships: ContextRelationshipEntry[] = [];
    const excerpts: SourceExcerptEntry[] = [];
    const citations: ContextCitation[] = [];
    const omittedItems: OmittedContextItem[] = [];
    const warnings: string[] = [...(initialWarnings ?? [])];
    const seenEdgeIds = new Set<string>();
    const seenLineRangesByFile = new Map<number, Array<{ start: number; end: number }>>();
    const includedFileIds = new Set<number>();
    const includedSymbolIds = new Set<string>();
    const redactionCats = new Set<string>();

    if (knowledgeSearchTruncated) {
      const reason = knowledgeSearchTruncationReason ?? "knowledge_search_candidate_limit";
      warnings.push(`knowledge_search_truncated:${reason}`);
      omittedItems.push({
        entityType: "knowledge_search",
        entityId: normalizedQuery,
        title: reason,
        relativePath: null,
        reason: knowledgeSearchHasMore
          ? "knowledge_search_has_more_candidates"
          : "knowledge_search_source_truncated",
      });
    }

    for (const truncation of graphExpansionTruncations ?? []) {
      warnings.push(
        `graph_expansion_truncated:${truncation.rootNodeId}:${truncation.reason}`
      );
      omittedItems.push({
        entityType: "relationship",
        entityId: truncation.rootNodeId,
        title: truncation.reason,
        relativePath: null,
        reason: "graph_neighborhood_truncated",
      });
    }

    let estimatedTokenCount = 0;
    let sourceTokens = 0;
    let relationshipTokens = 0;
    let graphEvidenceTokens = 0;
    let bytesRead = 0;
    let redactedExcerpts = 0;
    let totalRedactions = 0;
    let excludedSensitiveFiles = 0;
    let docExcerptsCount = 0;
    let inlineTokenTruncationDeferred = false;
    const maxUnitBudget = Math.max(
      120,
      Math.floor(budget.maxTokens * 0.45)
    );
    const maxRelBudget = Math.max(160, Math.floor(budget.maxTokens * 0.65));

    // Derive relevantFiles from the full ranked non-sensitive candidate set BEFORE token-budget
    // trimming so budget limits excerpts/unit summaries without dropping ranked files (Class 2b).
    const nonSensitiveCandidates = candidates.filter((cand) => {
      const meta = safeJsonParse(cand.unit.metadataJson);
      return !isSensitivePath(
        cand.unit.relativePath ?? "",
        typeof meta.artifactKind === "string" ? meta.artifactKind : null
      );
    });
    const verifiedRelMap = new Map<number, number>();
    if (verifiedRelCountsByFileId) {
      for (const [k, v] of Object.entries(verifiedRelCountsByFileId)) {
        const fid = Number(k);
        if (Number.isFinite(fid) && v > 0) verifiedRelMap.set(fid, v);
      }
    }
    const isNlTaskForFiles = Boolean(taskPlan?.decomposition.isNaturalLanguageTask);
    const requestedRolesForFiles = taskPlan?.decomposition.roles ?? [];

    const toRelevantUnits = (list: KnowledgeSearchCandidate[], cap: number) =>
      deriveRelevantFiles(
        list.map((c) => ({
          unitType: c.unit.unitType,
          fileId: c.unit.fileId,
          relativePath: c.unit.relativePath,
          relevanceScore: c.relevanceScore,
          relevanceReasons: c.relevanceReasons,
          summaryText: c.unit.summaryText,
        })),
        list
          .filter((c) => c.unit.unitType === "symbol")
          .map((c) => ({
            unitType: c.unit.unitType,
            fileId: c.unit.fileId,
            relativePath: c.unit.relativePath,
            relevanceScore: c.relevanceScore,
            relevanceReasons: c.relevanceReasons,
          })),
        [],
        cap,
        {
          requestedRoles: requestedRolesForFiles,
          verifiedRelationshipCountsByFileId:
            isNlTaskForFiles && verifiedRelMap.size > 0 ? verifiedRelMap : undefined,
          isNaturalLanguageTask: isNlTaskForFiles,
        }
      );
    const importReserveSlots =
      process.env.CODETRAXIS_IMPORT_EXPANSION_BASELINE === "1" ? getImportReserveSlots() : 0;
    let preBudgetRelevantFiles = toRelevantUnits(nonSensitiveCandidates, MAX_RELEVANT_FILES);
    if (importReserveSlots > 0) {
      const baseCands = nonSensitiveCandidates.filter(
        (c) => !c.relevanceReasons.includes("import_neighbor")
      );
      const neighborCands = nonSensitiveCandidates.filter((c) =>
        c.relevanceReasons.includes("import_neighbor")
      );
      if (neighborCands.length > 0) {
        const baseRanked = toRelevantUnits(baseCands, MAX_RELEVANT_FILES);
        const neighborRanked = toRelevantUnits(neighborCands, importReserveSlots);
        const keepBaseCount = Math.max(0, MAX_RELEVANT_FILES - neighborRanked.length);
        const pickedBase = baseRanked.slice(0, keepBaseCount);
        const pickedSet = new Set(pickedBase.map((f) => f.relativePath));
        const pickedNeighbors = neighborRanked.filter((f) => !pickedSet.has(f.relativePath));
        for (const f of pickedNeighbors) pickedSet.add(f.relativePath);
        const remainderBase = baseRanked
          .slice(keepBaseCount)
          .filter((f) => !pickedSet.has(f.relativePath));
        preBudgetRelevantFiles = [...pickedBase, ...pickedNeighbors, ...remainderBase].slice(
          0,
          MAX_RELEVANT_FILES
        );
      }
    }

    // Step 1: Select prioritized Knowledge Units within count & reserved unit budget limits
    for (const cand of candidates) {
      if (signal?.aborted) break;
      const u = cand.unit;
      const meta = safeJsonParse(u.metadataJson);
      const sourceRef = safeJsonParse(u.sourceRefJson);

      if (isSensitivePath(u.relativePath ?? "", typeof meta.artifactKind === "string" ? meta.artifactKind : null)) {
        excludedSensitiveFiles++;
        warnings.push(`excluded_sensitive_file:${u.relativePath ?? u.title}`);
        continue;
      }

      if (u.unitType === "file" || u.unitType === "module" || u.unitType === "documentation") {
        if (u.fileId !== null && !includedFileIds.has(u.fileId) && includedFileIds.size >= budget.maxFiles) {
          omittedItems.push({
            entityType: u.entityType,
            entityId: u.entityId,
            title: u.title,
            relativePath: u.relativePath,
            reason: "max_files_limit_reached",
          });
          continue;
        }
      }
      if (u.unitType === "symbol" && includedSymbolIds.size >= budget.maxSymbols) {
        omittedItems.push({
          entityType: u.entityType,
          entityId: u.entityId,
          title: u.title,
          relativePath: u.relativePath,
          reason: "max_symbols_limit_reached",
        });
        continue;
      }

      const unitTokens = counter.countTokens(`${u.title}\n${u.summaryText}\n${u.relativePath ?? ""}`);
      if (cand.isAnchor) {
        if (estimatedTokenCount + unitTokens > budget.maxTokens) {
          if (deferTokenBudget) {
            inlineTokenTruncationDeferred = true;
          } else {
            warnings.push(`token_budget_exceeded_for_anchor:${u.relativePath ?? u.title}`);
            omittedItems.push({
              entityType: u.entityType,
              entityId: u.entityId,
              title: u.title,
              relativePath: u.relativePath,
              reason: "token_budget_exceeded_for_anchor",
            });
            continue;
          }
        }
      } else if (estimatedTokenCount + unitTokens > maxUnitBudget && units.length >= 1) {
        if (deferTokenBudget) {
          inlineTokenTruncationDeferred = true;
        } else {
          omittedItems.push({
            entityType: u.entityType,
            entityId: u.entityId,
            title: u.title,
            relativePath: u.relativePath,
            reason: "token_budget_reserved_for_excerpts",
          });
          continue;
        }
      }

      estimatedTokenCount += unitTokens;
      sourceTokens += unitTokens;
      if (u.fileId !== null) includedFileIds.add(u.fileId);
      if (u.unitType === "symbol") includedSymbolIds.add(u.entityId);

      const startLine = typeof sourceRef.startLine === "number" ? sourceRef.startLine : null;
      const endLine = typeof sourceRef.endLine === "number" ? sourceRef.endLine : null;

      units.push({
        unitId: u.unitId,
        unitType: u.unitType,
        entityType: u.entityType,
        entityId: u.entityId,
        title: u.title,
        summaryText: u.summaryText,
        relevanceScore: cand.relevanceScore,
        relevanceReasons: cand.relevanceReasons,
        relativePath: u.relativePath,
        fileId: u.fileId,
        symbolId: u.unitType === "symbol" ? u.entityId : null,
        lineRange: startLine !== null && endLine !== null ? { startLine, endLine } : null,
        metadata: meta,
      });

      citations.push({
        citationId: `cite:${citations.length + 1}`,
        entityType: u.entityType,
        entityId: u.entityId,
        relativePath: u.relativePath,
        fileId: u.fileId,
        startLine,
        endLine,
        sourceFingerprint:
          typeof sourceRef.parseContentHash === "string"
            ? sourceRef.parseContentHash
            : typeof sourceRef.contentHash === "string"
              ? sourceRef.contentHash
              : null,
      });
    }

    // Step 2: Gather bounded graph relationships around top matched units
    // Under Two-Layer Graph Evidence mode, relationships stays empty (no imports_module mixing)
    // and separate structured Graph Evidence carries resolved symbol references cleanly.
    for (const e of priorityRelationships ?? []) {
      if (relationships.length >= budget.maxGraphEdges) break;
      if (seenEdgeIds.has(e.edgeId)) continue;
      const relTokens = counter.countTokens(`${e.fromNodeId}->${e.toNodeId ?? "unresolved"}:${e.edgeType}`);
      if (estimatedTokenCount + relTokens > maxRelBudget) {
        if (deferTokenBudget) {
          inlineTokenTruncationDeferred = true;
        } else {
          break;
        }
      }
      seenEdgeIds.add(e.edgeId);
      estimatedTokenCount += relTokens;
      relationshipTokens += relTokens;
      relationships.push(e);
    }

    if (twoLayerPlan) {
      // Two-Layer mode omits raw `imports_module` relationships in Step 2 so Step 4 admits Graph Evidence strictly from remaining budget
    } else if (budget.maxGraphEdges > 0 && inMemoryRefRelationships) {
      for (const e of inMemoryRefRelationships) {
        if (signal?.aborted) break;
        if (seenEdgeIds.has(e.edgeId)) continue;
        if (relationships.length >= budget.maxGraphEdges) {
          omittedItems.push({
            entityType: "relationship",
            entityId: e.edgeId,
            title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
            relativePath: null,
            reason: "max_graph_edges_limit_reached",
          });
          break;
        }
        const relTokens = counter.countTokens(`${e.fromNodeId}->${e.toNodeId ?? "unresolved"}:${e.edgeType}`);
        if (estimatedTokenCount + relTokens > maxRelBudget) {
          if (deferTokenBudget) {
            inlineTokenTruncationDeferred = true;
          } else {
            omittedItems.push({
              entityType: "relationship",
              entityId: e.edgeId,
              title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
              relativePath: null,
              reason: "token_budget_reserved_for_excerpts",
            });
            break;
          }
        }
        seenEdgeIds.add(e.edgeId);
        estimatedTokenCount += relTokens;
        relationshipTokens += relTokens;
        relationships.push(e);
      }
    } else if (budget.maxGraphDepth > 0 && budget.maxGraphEdges > 0 && taskPlan?.lanes.some(l => l.lane === "graph" || l.lane === "references")) {
      const isNlGraphTask = Boolean(taskPlan.decomposition.isNaturalLanguageTask);
      const requestedRelationships = taskPlan.decomposition.relationships ?? [];
      const relevantNodeIds = new Set<string>();
      for (const u of units) {
        if (u.entityType === "symbol") relevantNodeIds.add(`sym:${u.entityId}`);
        if (u.fileId !== null) relevantNodeIds.add(`file:${u.fileId}`);
      }
      for (const rf of preBudgetRelevantFiles) {
        if (rf.fileId !== null) relevantNodeIds.add(`file:${rf.fileId}`);
      }

      // Build ordered list of validated graph roots (top units + top relevantFiles, deduplicated)
      const rootNodeSpecs: Array<{ nodeId: string; relativePath: string | null }> = [];
      const seenRootNodeIds = new Set<string>();
      const pushRoot = (nodeId: string, relativePath: string | null) => {
        if (seenRootNodeIds.has(nodeId)) return;
        seenRootNodeIds.add(nodeId);
        rootNodeSpecs.push({ nodeId, relativePath });
      };
      for (const entry of units.slice(0, 10)) {
        if (entry.entityType === "symbol") {
          pushRoot(`sym:${entry.entityId}`, entry.relativePath);
        } else if (entry.entityType === "file" && entry.fileId !== null) {
          pushRoot(`file:${entry.fileId}`, entry.relativePath);
        } else if (entry.entityType === "external_package") {
          const gNode = await getGraphNodeByEntity(this.projectRoot, "external_package", entry.entityId);
          if (gNode) pushRoot(gNode.nodeId, entry.relativePath);
        }
      }
      for (const rf of preBudgetRelevantFiles.slice(0, 6)) {
        if (rf.fileId !== null) pushRoot(`file:${rf.fileId}`, rf.relativePath);
      }

      // Collect semantic edges FIRST (prevents containment/declaration edges from exhausting edge budget)
      const collectedEdgesById = new Map<
        string,
        { edge: ContextRelationshipEntry; relativePath: string | null }
      >();
      for (const edge of params.workflowGraph?.edges ?? []) {
        collectedEdgesById.set(edge.edgeId, {edge, relativePath: null});
      }
      const collectNodeEdges = async (
        nodeId: string,
        relativePath: string | null,
        edgeTypes?: GraphEdgeType[],
        maxPages = 4
      ) => {
        const gNode = await getGraphNode(this.projectRoot, nodeId);
        if (!gNode) return;
        let graphOffset = 0;
        for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
          if (signal?.aborted) break;
          const page = await getGraphEdgesPage(this.projectRoot, gNode.nodeId, {
            direction: "both",
            edgeTypes,
            includeUnresolved: true,
            limit: 30,
            offset: graphOffset,
          });
          for (const e of page.edges) {
            if (seenEdgeIds.has(e.edgeId) || collectedEdgesById.has(e.edgeId)) continue;
            collectedEdgesById.set(e.edgeId, {
              edge: {
                edgeId: e.edgeId,
                fromNodeId: e.fromNodeId,
                toNodeId: e.toNodeId,
                edgeType: e.edgeType,
                sourceRecordId: e.sourceRecordId,
                sourceSpecifier: e.sourceSpecifier,
                resolutionStatus: e.resolutionStatus,
                diagnostic: e.diagnostic,
              },
              relativePath,
            });
          }
          if (!page.hasMore) break;
          if (pageIdx + 1 === maxPages) {
            omittedItems.push({entityType: "relationship", entityId: nodeId, title: "Additional graph edges", relativePath, reason: "graph_edge_page_limit"});
          }
          graphOffset += page.edges.length;
          if (page.edges.length === 0) {
            warnings.push(`graph_edges_truncated:${gNode.nodeId}:empty_page_with_has_more`);
            omittedItems.push({
              entityType: "relationship",
              entityId: gNode.nodeId,
              title: "graph_edge_pagination_incomplete",
              relativePath,
              reason: "graph_edge_pagination_incomplete",
            });
            break;
          }
        }
      };

      const semanticFilter = [...SEMANTIC_WORKFLOW_EDGE_TYPES] as GraphEdgeType[];
      for (const spec of rootNodeSpecs.slice(0, isNlGraphTask ? 8 : 10)) {
        if (signal?.aborted) break;
        if (params.workflowGraph?.expandedRoots.includes(spec.nodeId)) continue;
        await collectNodeEdges(spec.nodeId, spec.relativePath, semanticFilter, isNlGraphTask ? 2 : 4);
      }

      if (!isNlGraphTask || collectedEdgesById.size === 0) {
        const fallbackRoots = isNlGraphTask ? rootNodeSpecs.slice(0, 2) : rootNodeSpecs.slice(0, 4);
        for (const spec of fallbackRoots) {
          if (signal?.aborted) break;
          await collectNodeEdges(spec.nodeId, spec.relativePath, undefined, isNlGraphTask ? 1 : 4);
        }
      }

      const rawCollected = Array.from(collectedEdgesById.values());
      const rankedEdges = rankRelationshipsForTask(
        rawCollected.map((x) => x.edge),
        relevantNodeIds,
        requestedRelationships,
        { allowContainmentFallback: true, maxContainmentFallback: 2 }
      );

      for (const e of rankedEdges) {
        if (signal?.aborted) break;
        if (seenEdgeIds.has(e.edgeId)) continue;
        const relPath = collectedEdgesById.get(e.edgeId)?.relativePath ?? null;
        if (relationships.length >= budget.maxGraphEdges) {
          omittedItems.push({
            entityType: "relationship",
            entityId: e.edgeId,
            title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
            relativePath: relPath,
            reason: "max_graph_edges_limit_reached",
          });
          break;
        }
        const relTokens = counter.countTokens(`${e.fromNodeId}->${e.toNodeId ?? "unresolved"}:${e.edgeType}`);
        if (estimatedTokenCount + relTokens > maxRelBudget) {
          if (deferTokenBudget) {
            inlineTokenTruncationDeferred = true;
          } else {
            omittedItems.push({
              entityType: "relationship",
              entityId: e.edgeId,
              title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
              relativePath: relPath,
              reason: "token_budget_reserved_for_excerpts",
            });
            break;
          }
        }
        seenEdgeIds.add(e.edgeId);
        estimatedTokenCount += relTokens;
        relationshipTokens += relTokens;
        relationships.push(e);
      }
    } else if (budget.maxGraphEdges > 0 && !taskPlan) {
      // Direct symbol/file/node context inspection (no taskPlan): preserve deterministic paginated order
      for (const entry of units.slice(0, 10)) {
        if (signal?.aborted) break;
        if (relationships.length >= budget.maxGraphEdges) break;

        let gNode: GraphNode | null = null;
        if (entry.entityType === "symbol") {
          gNode = await getGraphNode(this.projectRoot, `sym:${entry.entityId}`);
        } else if (entry.entityType === "file" && entry.fileId !== null) {
          gNode = await getGraphNode(this.projectRoot, `file:${entry.fileId}`);
        } else if (entry.entityType === "external_package") {
          gNode = await getGraphNodeByEntity(this.projectRoot, "external_package", entry.entityId);
        }
        if (!gNode) continue;

        let graphOffset = 0;
        let stopGraphExpansion = false;
        for (;;) {
          const page = await getGraphEdgesPage(this.projectRoot, gNode.nodeId, {
            direction: "both",
            includeUnresolved: true,
            limit: 30,
            offset: graphOffset,
          });
          for (const e of page.edges) {
            if (seenEdgeIds.has(e.edgeId)) continue;
            if (relationships.length >= budget.maxGraphEdges) {
              omittedItems.push({
                entityType: "relationship",
                entityId: e.edgeId,
                title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
                relativePath: entry.relativePath,
                reason: "max_graph_edges_limit_reached",
              });
              stopGraphExpansion = true;
              break;
            }
            const relTokens = counter.countTokens(`${e.fromNodeId}->${e.toNodeId ?? "unresolved"}:${e.edgeType}`);
            if (estimatedTokenCount + relTokens > maxRelBudget) {
              if (deferTokenBudget) {
                inlineTokenTruncationDeferred = true;
              } else {
                omittedItems.push({
                  entityType: "relationship",
                  entityId: e.edgeId,
                  title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
                  relativePath: entry.relativePath,
                  reason: "token_budget_reserved_for_excerpts",
                });
                stopGraphExpansion = true;
                break;
              }
            }
            seenEdgeIds.add(e.edgeId);
            estimatedTokenCount += relTokens;
            relationshipTokens += relTokens;
            relationships.push({
              edgeId: e.edgeId,
              fromNodeId: e.fromNodeId,
              toNodeId: e.toNodeId,
              edgeType: e.edgeType,
              sourceRecordId: e.sourceRecordId,
              sourceSpecifier: e.sourceSpecifier,
              resolutionStatus: e.resolutionStatus,
              diagnostic: e.diagnostic,
            });
          }
          if (stopGraphExpansion) break;
          if (!page.hasMore) break;
          graphOffset += page.edges.length;
          if (page.edges.length === 0) {
            warnings.push(`graph_edges_truncated:${gNode.nodeId}:empty_page_with_has_more`);
            omittedItems.push({
              entityType: "relationship",
              entityId: gNode.nodeId,
              title: "graph_edge_pagination_incomplete",
              relativePath: entry.relativePath,
              reason: "graph_edge_pagination_incomplete",
            });
            break;
          }
        }
      }
    }

    // Step 3: Read & verify bounded source and documentation excerpts in priority order.
    // Under Two-Layer Graph mode, protect minimum source evidence (first/best excerpt per focus/top-2 primary anchor
    // and the sole implementation excerpt); subsequent excerpts yield to the configurable Graph Evidence reserve.
    const primaryAnchorFileIds = new Set<number>();
    for (const entry of units) {
      if (entry.fileId === null || !entry.relativePath) continue;
      if (entry.unitType === "directory" || entry.unitType === "project_overview" || entry.unitType === "external_package") {
        continue;
      }
      const isFocusAnchor = entry.relevanceReasons.some(
        (r) => r === "focus_path_anchor" || r === "focus_symbol_anchor"
      );
      if (isFocusAnchor || primaryAnchorFileIds.size < 2) {
        primaryAnchorFileIds.add(entry.fileId);
      }
    }
    const coveredPrimaryFiles = new Set<number>();
    const desiredGraphReserve =
      twoLayerPlan && twoLayerPlan.candidateItems.length > 0 && budget.maxGraphTokens > 0
        ? Math.min(budget.maxGraphTokens, twoLayerPlan.totalCandidateTokens)
        : 0;

    for (const site of priorityExcerpts ?? []) {
      if (excerpts.length >= budget.maxExcerpts || bytesRead >= budget.maxBytesRead) {
        omittedItems.push({entityType: site.reference ? "reference" : "symbol",
          entityId: site.reference?.referenceId ?? site.targetSymbolId, title: site.evidenceRole,
          relativePath: site.relativePath, reason: "priority_excerpt_limit"});
        continue;
      }
      const existingRanges = seenLineRangesByFile.get(site.fileId) ?? [];
      if (excerpts.some(e => e.fileId === site.fileId && e.startLine <= site.startLine && e.endLine >= site.endLine &&
        e.evidenceProvenance?.referenceId === site.reference?.referenceId &&
        site.associatedSymbolIds.every(id => e.associatedSymbolIds.includes(id)))) {
        continue;
      }
      const outcome = await readVerifiedRedactedExcerpt(
        this.projectRoot,
        storage,
        {
          fileId: site.fileId,
          relativePath: site.relativePath,
          startLine: site.startLine,
          endLine: site.endLine,
          associatedSymbolIds: site.associatedSymbolIds,
          kind: "source",
          expectedContentHash: null,
          maxBytes: Math.max(1024, budget.maxBytesRead - bytesRead),
          allowStaleFallback: budget.allowStaleFallback,
        },
        () => {},
        sourceReadCache
      );
      bytesRead += outcome.bytesRead;
      if (!outcome.ok) {
        omittedItems.push({
          entityType: site.reference ? "reference" : "symbol",
          entityId: site.reference?.referenceId ?? site.targetSymbolId,
          title: site.reference ? `${site.reference.refKind}@L${site.reference.line}` : site.evidenceRole,
          relativePath: site.relativePath,
          reason: outcome.skippedReason ?? "excerpt_unavailable",
        });
        continue;
      }
      const excerptTokens = counter.countTokens(outcome.text);
      if (estimatedTokenCount + excerptTokens > budget.maxTokens) {
        if (deferTokenBudget) {
          inlineTokenTruncationDeferred = true;
        } else {
          omittedItems.push({
            entityType: site.reference ? "reference" : "symbol",
            entityId: site.reference?.referenceId ?? site.targetSymbolId,
            title: site.reference ? `${site.reference.refKind}@L${site.reference.line}` : site.evidenceRole,
            relativePath: site.relativePath,
            reason: "token_budget_exceeded_for_excerpt",
          });
          continue;
        }
      }
      estimatedTokenCount += excerptTokens;
      sourceTokens += excerptTokens;
      existingRanges.push({ start: outcome.startLine, end: outcome.endLine });
      seenLineRangesByFile.set(site.fileId, existingRanges);
      excerpts.push({
        excerptId: `exc:${site.fileId}:${outcome.startLine}-${outcome.endLine}:${site.reference?.referenceId ?? site.targetSymbolId}`,
        fileId: site.fileId,
        relativePath: site.relativePath,
        kind: "source",
        startLine: outcome.startLine,
        endLine: outcome.endLine,
        sourceFingerprint: outcome.sourceFingerprint,
        associatedSymbolIds: site.associatedSymbolIds,
        ...(site.reference
          ? {
              evidenceProvenance: {
                kind: "reference_site" as const,
                referenceId: site.reference.referenceId,
                edgeType: site.reference.refKind,
                confidence: site.reference.confidence,
                provenance: site.reference.provenance,
              },
            }
          : {}),
        text: outcome.text,
        estimatedTokens: excerptTokens,
        stale: outcome.stale,
        redaction: outcome.redaction,
      });
    }

    for (const entry of units) {
      if (signal?.aborted) break;
      if (entry.fileId === null || !entry.relativePath) continue;
      if (entry.unitType === "directory" || entry.unitType === "project_overview" || entry.unitType === "external_package") {
        continue;
      }

      const isDoc = entry.unitType === "documentation";
      if (
        entry.unitType === "file" &&
        targetedEvidenceFileIds?.has(entry.fileId) &&
        units.some((u) => u.unitType === "symbol" && u.fileId === entry.fileId)
      ) {
        continue;
      }
      if (isDoc && docExcerptsCount >= budget.maxDocExcerpts) {
        omittedItems.push({
          entityType: entry.entityType,
          entityId: entry.entityId,
          title: entry.title,
          relativePath: entry.relativePath,
          reason: "max_doc_excerpts_limit_reached",
        });
        continue;
      }
      if (excerpts.length >= budget.maxExcerpts) {
        omittedItems.push({
          entityType: entry.entityType,
          entityId: entry.entityId,
          title: entry.title,
          relativePath: entry.relativePath,
          reason: "max_excerpts_limit_reached",
        });
        continue;
      }
      if (bytesRead >= budget.maxBytesRead) {
        omittedItems.push({
          entityType: entry.entityType,
          entityId: entry.entityId,
          title: entry.title,
          relativePath: entry.relativePath,
          reason: "max_bytes_read_limit_reached",
        });
        continue;
      }

      // Compute requested line span (smallest useful range without cutting mid-declaration)
      const reqStart = entry.lineRange?.startLine ?? 1;
      let reqEnd = entry.lineRange?.endLine ?? (isDoc ? 60 : 50);
      if (entry.lineRange && reqEnd - reqStart > 120) {
        // Large block: preserve declaration header without arbitrarily cutting short statements
        reqEnd = reqStart + 119;
      } else if (!entry.lineRange && reqEnd - reqStart > 60) {
        reqEnd = reqStart + 59;
      }

      // Avoid duplicating already-covered line ranges for the same file
      const existingRanges = seenLineRangesByFile.get(entry.fileId) ?? [];
      if (existingRanges.some(r => r.start <= reqStart && r.end >= reqEnd)) {
        continue;
      }

      const expectedHash =
        typeof entry.metadata.parseContentHash === "string"
          ? entry.metadata.parseContentHash
          : typeof entry.metadata.contentHash === "string"
            ? entry.metadata.contentHash
            : null;

      const remainingReadBudget = Math.max(1024, budget.maxBytesRead - bytesRead);
      const outcome = await readVerifiedRedactedExcerpt(
        this.projectRoot,
        storage,
        {
          fileId: entry.fileId,
          relativePath: entry.relativePath,
          startLine: reqStart,
          endLine: reqEnd,
          associatedSymbolIds: entry.symbolId ? [entry.symbolId] : [],
          kind: isDoc ? "documentation" : "source",
          expectedContentHash: expectedHash,
          maxBytes: remainingReadBudget,
          allowStaleFallback: budget.allowStaleFallback,
        },
        (staleRelPath) => {
          if (this.pipelineManager) {
            void this.pipelineManager
              .invalidateFromChange(this.projectRoot, [
                { kind: "change", path: staleRelPath },
              ])
              .catch(() => {});
          }
        },
        sourceReadCache
      );

      bytesRead += outcome.bytesRead;

      if (outcome.redaction.redacted) {
        for (const cat of outcome.redaction.categories) redactionCats.add(cat);
      }

      if (!outcome.ok) {
        if (outcome.skippedReason === "excluded_sensitive_file") {
          excludedSensitiveFiles++;
          warnings.push(`excluded_sensitive_file:${entry.relativePath}`);
        } else {
          if (outcome.stale) {
            warnings.push(`stale_excerpt_omitted:${entry.relativePath}:${outcome.skippedReason}`);
          } else if (outcome.skippedReason) {
            warnings.push(`excerpt_skipped:${entry.relativePath}:${outcome.skippedReason}`);
          }
          omittedItems.push({
            entityType: entry.entityType,
            entityId: entry.entityId,
            title: entry.title,
            relativePath: entry.relativePath,
            reason: outcome.skippedReason ?? "excerpt_unavailable",
          });
        }
        continue;
      }

      const excerptTokens = counter.countTokens(outcome.text);
      const isMinimumPrimaryOrSoleExcerpt =
        excerpts.length === 0 ||
        (entry.fileId != null &&
          primaryAnchorFileIds.has(entry.fileId) &&
          !coveredPrimaryFiles.has(entry.fileId));
      const excerptBudgetCeiling =
        desiredGraphReserve > 0 && !isMinimumPrimaryOrSoleExcerpt
          ? Math.max(0, budget.maxTokens - desiredGraphReserve)
          : budget.maxTokens;
      if (estimatedTokenCount + excerptTokens > excerptBudgetCeiling) {
        if (deferTokenBudget) {
          inlineTokenTruncationDeferred = true;
        } else {
          // Never slice mid-declaration: omit whole excerpt with explicit reason
          omittedItems.push({
            entityType: entry.entityType,
            entityId: entry.entityId,
            title: entry.title,
            relativePath: entry.relativePath,
            reason:
              estimatedTokenCount + excerptTokens <= budget.maxTokens
                ? "token_budget_reserved_for_graph_evidence"
                : "token_budget_exceeded_for_excerpt",
          });
          continue;
        }
      }

      if (entry.fileId != null && primaryAnchorFileIds.has(entry.fileId)) {
        coveredPrimaryFiles.add(entry.fileId);
      }

      estimatedTokenCount += excerptTokens;
      sourceTokens += excerptTokens;
      existingRanges.push({ start: outcome.startLine, end: outcome.endLine });
      seenLineRangesByFile.set(entry.fileId, existingRanges);
      if (isDoc) docExcerptsCount++;
      if (outcome.redaction.redacted) {
        redactedExcerpts++;
        totalRedactions += outcome.redaction.redactionCount;
      }

      excerpts.push({
        excerptId: `exc:${entry.fileId}:${outcome.startLine}-${outcome.endLine}`,
        fileId: entry.fileId,
        relativePath: entry.relativePath,
        kind: isDoc ? "documentation" : "source",
        startLine: outcome.startLine,
        endLine: outcome.endLine,
        sourceFingerprint: outcome.sourceFingerprint,
        associatedSymbolIds: entry.symbolId ? [entry.symbolId] : [],
        text: outcome.text,
        estimatedTokens: excerptTokens,
        stale: outcome.stale,
        redaction: outcome.redaction,
      });
    }

    // Step 4: Under Two-Layer mode, admit bounded Graph Evidence ONLY from remaining token budget
    let graphEvidence: GraphEvidenceEntry[] | undefined;
    let graphEvidenceDroppedCounts: Record<string, number> | undefined;
    if (twoLayerPlan) {
      const remainingBudget = Math.max(0, budget.maxTokens - estimatedTokenCount);
      const graphBudgetCap = deferTokenBudget
        ? budget.maxGraphTokens
        : Math.min(budget.maxGraphTokens, remainingBudget);
      graphEvidence = [];
      graphEvidenceDroppedCounts = { ...twoLayerPlan.droppedCounts };
      for (const item of twoLayerPlan.candidateItems) {
        if (deferTokenBudget && graphEvidenceTokens + item.estimatedTokens > Math.min(budget.maxGraphTokens, remainingBudget)) {
          inlineTokenTruncationDeferred = true;
        }
        if (graphEvidenceTokens + item.estimatedTokens > graphBudgetCap) {
          graphEvidenceDroppedCounts["dropped:token_budget_exceeded"] =
            (graphEvidenceDroppedCounts["dropped:token_budget_exceeded"] ?? 0) + 1;
          continue;
        }
        graphEvidenceTokens += item.estimatedTokens;
        estimatedTokenCount += item.estimatedTokens;
        graphEvidence.push(item);
      }
    }

    const shouldVerifyRelationships =
      Boolean(taskPlan?.decomposition.isNaturalLanguageTask) ||
      Boolean(
        taskPlan?.requestedFacets.some(
          (facet) =>
            facet === "direct_callers" ||
            facet === "upward_call_chain" ||
            facet === "usages" ||
            facet === "dependencies" ||
            facet === "dependents"
        )
      );
    if (shouldVerifyRelationships && relationships.length > 0) {
      const verifyRelevantNodeIds = new Set<string>();
      const verifyPrioritySymbolIds = new Set<string>();
      for (const u of units) {
        if (u.entityType === "symbol") {
          verifyRelevantNodeIds.add(`sym:${u.entityId}`);
          if (
            u.relevanceReasons.includes("focus_symbol_anchor") ||
            u.relevanceReasons.includes("exact_symbol_name") ||
            verifyPrioritySymbolIds.size < 8
          ) {
            verifyPrioritySymbolIds.add(u.entityId);
          }
        }
        if (u.fileId !== null) verifyRelevantNodeIds.add(`file:${u.fileId}`);
      }
      for (const rf of preBudgetRelevantFiles) {
        if (rf.fileId !== null) verifyRelevantNodeIds.add(`file:${rf.fileId}`);
      }
      bytesRead += await verifyRelationshipSites(
        this.projectRoot,
        storage,
        sourceReadCache,
        relationships,
        budget.maxBytesRead - bytesRead,
        signal,
        {
          relevantNodeIds: verifyRelevantNodeIds,
          prioritySymbolIds: verifyPrioritySymbolIds,
          requestedRelationships: taskPlan?.decomposition.relationships,
        }
      );
    }

    let evidenceCoverage: ContextEvidenceCoverage | undefined;
    let suggestedNextQuery: ContextPack["suggestedNextQuery"];
    if (endpointEvidenceTargets?.length) {
      const publishedReferenceIds = new Set<string>();
      for (const relationship of relationships) {
        if (relationship.sourceRecordId) publishedReferenceIds.add(relationship.sourceRecordId);
      }
      for (const excerpt of excerpts) {
        if (excerpt.evidenceProvenance?.referenceId) {
          publishedReferenceIds.add(excerpt.evidenceProvenance.referenceId);
        }
      }
      const selectionOmissionReasons = (evidenceIds: string[]): string[] => {
        const missing = evidenceIds.filter((id) => !publishedReferenceIds.has(id));
        if (missing.length === 0) return [];
        const reasons = new Set<string>();
        for (const item of omittedItems) {
          if (
            missing.includes(item.entityId) ||
            missing.some((id) => item.entityId === `edge:sref:${id}`)
          ) {
            reasons.add(item.reason);
          }
        }
        if (reasons.size === 0) reasons.add("not_selected_within_output_limits");
        return Array.from(reasons);
      };
      const staticScope = (
        targetSymbolId: string,
        direction: "incoming" | "outgoing" | "self",
        relationshipKinds: string[] = []
      ) => ({
        evidenceDomain: "static_index" as const,
        targetSymbolId,
        direction,
        relationshipKinds,
        runtimeCompleteness: "not_inferred" as const,
      });
      const targetCoverage = endpointEvidenceTargets.map((target) => {
        const definitionExcerpt = excerpts.find(
          (excerpt) =>
            !excerpt.stale && !excerpt.evidenceProvenance && excerpt.associatedSymbolIds.length === 1 &&
            excerpt.associatedSymbolIds[0] === target.symbolId
        );
        const outgoingEndpointEdges = relationships.filter(
          (relationship) =>
            relationship.fromNodeId === `sym:${target.symbolId}` &&
            relationship.edgeType === "references_symbol" &&
            relationship.toNodeId?.startsWith("sym:")
        );
        const endpointDefinitionPresent = outgoingEndpointEdges.some((relationship) => {
          const endpointSymbolId = relationship.toNodeId!.slice(4);
          return excerpts.some(
            (excerpt) =>
              excerpt.associatedSymbolIds.length === 1 &&
              excerpt.associatedSymbolIds[0] === endpointSymbolId
          );
        });
        const definitionEvidenceId = `definition:${target.symbolId}`;
        const definitionFacet = deriveEvidenceFacetCoverage({
          facetId: "definition",
          scope: staticScope(target.symbolId, "self"),
          supportedSemantics: ["symbol_declaration_span"],
          enumerationStatus: "exhausted",
          discoveredEvidenceIds: [definitionEvidenceId],
          publishedEvidenceIds: definitionExcerpt ? [definitionEvidenceId] : [],
          selectionOmissionReasons: definitionExcerpt ? [] : ["definition_excerpt_not_selected"],
          provenance: ["symbol_index", "verified_source_snapshot"],
        });
        const methodVerified = Boolean(
          definitionExcerpt && excerptVerifiesHttpMethod(definitionExcerpt.text, target.method)
        );
        const methodEvidenceId = `method:${target.symbolId}:${target.method}`;
        const methodFacet = deriveEvidenceFacetCoverage({
          facetId: "method",
          scope: staticScope(target.symbolId, "self"),
          supportedSemantics: ["source_syntax_http_method"],
          enumerationStatus: methodVerified ? "exhausted" : "not_attempted",
          discoveredEvidenceIds: methodVerified ? [methodEvidenceId] : [],
          publishedEvidenceIds: methodVerified ? [methodEvidenceId] : [],
          selectionApplicable: methodVerified,
          provenance: ["verified_source_snapshot"],
        });
        const endpointFacet = deriveEvidenceFacetCoverage({
          facetId: "endpoint",
          scope: staticScope(target.symbolId, "outgoing", ["references_symbol"]),
          supportedSemantics: ["resolved_proven_endpoint_property_reference"],
          enumerationStatus:
            target.directEnumerationStatus === "stale" ? "stale" : "unsupported",
          discoveredEvidenceIds: target.endpointReferenceIds,
          publishedEvidenceIds: Array.from(publishedReferenceIds),
          staleCount: target.directEnumerationStatus === "stale" ? 1 : 0,
          retrievalOmissionReasons:
            target.directEnumerationStatus === "stale"
              ? ["reference_index_not_current"]
              : ["target_scoped_endpoint_enumeration_not_supported"],
          selectionOmissionReasons: selectionOmissionReasons(target.endpointReferenceIds),
          provenance: ["reference_index", "symbol_index", "verified_source_snapshot"],
        });
        const directCallersFacet = deriveEvidenceFacetCoverage({
          facetId: "direct_callers",
          scope: staticScope(target.symbolId, "incoming", ["calls_symbol"]),
          supportedSemantics: ["resolved_proven_calls_symbol"],
          enumerationStatus: target.directEnumerationStatus,
          discoveredEvidenceIds: target.directReferenceIds,
          publishedEvidenceIds: Array.from(publishedReferenceIds),
          staleCount: target.directEnumerationStatus === "stale" ? 1 : 0,
          retrievalOmissionReasons: target.directRetrievalOmissionReasons,
          selectionOmissionReasons: selectionOmissionReasons(target.directReferenceIds),
          selectionApplicable: target.directReferenceIds.length > 0,
          provenance: ["reference_index", "project_graph"],
        });
        const higherLevelCallersFacet = deriveEvidenceFacetCoverage({
          facetId: "higher_level_callers",
          scope: staticScope(target.symbolId, "incoming", ["calls_symbol", "dispatches_thunk"]),
          supportedSemantics: ["resolved_proven_calls_symbol", "resolved_proven_dispatches_thunk"],
          enumerationStatus: target.higherLevelEnumerationStatus,
          discoveredEvidenceIds: target.higherLevelReferenceIds,
          publishedEvidenceIds: Array.from(publishedReferenceIds),
          staleCount: target.higherLevelEnumerationStatus === "stale" ? 1 : 0,
          retrievalOmissionReasons: target.higherLevelRetrievalOmissionReasons,
          selectionOmissionReasons: selectionOmissionReasons(target.higherLevelReferenceIds),
          selectionApplicable: target.higherLevelReferenceIds.length > 0,
          provenance: ["reference_index", "project_graph"],
        });
        return {
          symbolId: target.symbolId,
          symbolName: target.symbolName,
          role: `${target.method.toLowerCase()}_operation`,
          method: target.method,
          endpointPath: target.endpointPath,
          definition: definitionExcerpt ? "verified" as const : "missing" as const,
          methodEvidence: methodVerified
            ? "verified" as const
            : "missing" as const,
          endpoint: endpointDefinitionPresent
            ? "verified" as const
            : outgoingEndpointEdges.length > 0
              ? "partial" as const
              : "missing" as const,
          directCallers: legacyCoverageStatus(directCallersFacet),
          higherLevelCallers: legacyCoverageStatus(higherLevelCallersFacet),
          facets: {
            definition: definitionFacet,
            method: methodFacet,
            endpoint: endpointFacet,
            directCallers: directCallersFacet,
            higherLevelCallers: higherLevelCallersFacet,
          },
        };
      });
      const budgetExceeded = omittedItems.some((item) => item.reason.includes("token_budget"));
      const relationshipsTruncated = omittedItems.some((item) => item.reason === "max_graph_edges_limit_reached");
      const excerptsTruncated = omittedItems.some((item) =>
        item.reason === "max_excerpts_limit_reached" ||
        item.reason === "max_bytes_read_limit_reached" ||
        item.reason.includes("token_budget")
      );
      const queryLimited = endpointEvidenceTargets.some(
        (target) => target.directQueryLimited || target.higherLevelQueryLimited
      );
      evidenceCoverage = {
        status: targetCoverage.every((target) =>
          Object.values(target.facets).every(facet => facet.enumeration.status === "exhausted" && facet.selection.status !== "partial") &&
          target.definition === "verified" &&
          target.methodEvidence === "verified" &&
          target.endpoint === "verified" &&
          target.directCallers === "verified" &&
          target.higherLevelCallers === "verified"
        ) ? "complete" : "partial",
        targets: targetCoverage,
        limits: { budgetExceeded, relationshipsTruncated, excerptsTruncated, queryLimited },
      };
      const followUpTarget = targetCoverage.find(
        (coverage) => coverage.directCallers !== "verified" || coverage.higherLevelCallers !== "verified"
      );
      if (followUpTarget) {
        suggestedNextQuery = { kind: "callers", targetSymbolId: followUpTarget.symbolId };
      }
    }

    let structuralSlices: ContextPack["structuralSlices"];
    let structuralSliceCoverage: ContextPack["structuralSliceCoverage"];
    let structuralSliceMetrics: ContextPack["structuralSliceMetrics"];
    let frameworkEvidence: ContextPack["frameworkEvidence"];
    let frameworkEvidenceAdapters: ContextPack["frameworkEvidenceAdapters"];
    let structuralTokens = 0;
    let adapterTokens = 0;
    let structuralVerificationReadsBefore = 0;
    const wantsTriggerConditions = Boolean(taskPlan?.requestedFacets.includes("trigger_conditions"));
    const wantsWorkflowTransportEvidence =
      !wantsTriggerConditions &&
      Boolean(taskPlan?.decomposition.isNaturalLanguageTask) &&
      (taskPlan!.decomposition.relationships.some(
        (r) => r === "flow_trace" || r === "origin" || r === "state_transition"
      ) ||
        taskPlan!.decomposition.roles.includes("interceptor") ||
        taskPlan!.decomposition.roles.includes("service"));

    const collectWorkflowAxiosInputs = async (): Promise<{
      workflowFileIds: Set<number>;
      serviceTransportLinks: ServiceTransportLink[];
    }> => {
      const workflowFileIds = new Set<number>();
      const pathByFileId = new Map<number, string>();
      for (const f of preBudgetRelevantFiles) {
        if (typeof f.fileId === "number") {
          workflowFileIds.add(f.fileId);
          pathByFileId.set(f.fileId, f.relativePath);
        }
      }
      for (const u of units) {
        if (typeof u.fileId === "number" && u.relativePath) {
          workflowFileIds.add(u.fileId);
          if (!pathByFileId.has(u.fileId)) pathByFileId.set(u.fileId, u.relativePath);
        }
      }
      const serviceTransportLinks: ServiceTransportLink[] = [];
      const seenRefIds = new Set<string>();
      const candidateSourceIds = Array.from(workflowFileIds).slice(0, 8);
      for (const sourceFileId of candidateSourceIds) {
        if (signal?.aborted) break;
        const outgoing = await queryOutgoingReferences(this.projectRoot, sourceFileId, { limit: 40 });
        for (const ref of outgoing) {
          if (seenRefIds.has(ref.referenceId)) continue;
          if (
            ref.resolutionStatus !== "resolved" ||
            (ref.resolutionReason !== "resolved_imported_instance_member_call" &&
              ref.resolutionReason !== "resolved_imported_instance_member_ref") ||
            ref.targetFileId == null ||
            !ref.targetSymbolName
          ) {
            continue;
          }
          seenRefIds.add(ref.referenceId);
          workflowFileIds.add(ref.targetFileId);
          let targetRelativePath = pathByFileId.get(ref.targetFileId);
          if (!targetRelativePath) {
            const targetUnits = await getKnowledgeUnitsByEntity(
              this.projectRoot,
              "file",
              String(ref.targetFileId)
            );
            targetRelativePath =
              targetUnits.find((u) => u.unitType === "file")?.relativePath ??
              targetUnits[0]?.relativePath ??
              "";
            if (targetRelativePath) pathByFileId.set(ref.targetFileId, targetRelativePath);
          }
          const sourceRelativePath = pathByFileId.get(sourceFileId) ?? "";
          if (!sourceRelativePath || !targetRelativePath) continue;
          serviceTransportLinks.push({
            referenceId: ref.referenceId,
            sourceFileId,
            sourceRelativePath,
            line: ref.line,
            startOffset: ref.startOffset,
            endOffset: ref.endOffset,
            fromSymbol: ref.fromSymbolName ?? null,
            memberName: ref.sourceName,
            targetFileId: ref.targetFileId,
            targetRelativePath,
            targetSymbolName: ref.targetSymbolName,
            sourceParseFingerprint: ref.sourceParseFingerprint,
          });
        }
      }
      return { workflowFileIds, serviceTransportLinks };
    };

    if (wantsTriggerConditions) {
      const beforeVerifyStats = sourceReadCache.getStats();
      structuralVerificationReadsBefore = beforeVerifyStats.verificationReads;
      const axiosInputs = await collectWorkflowAxiosInputs();
      const batch = await new StructuralSliceBuilder(
        this.projectRoot,
        storage,
        sourceReadCache
      ).build(structuralCallsites ?? [], 12, signal, axiosInputs);
      if (batch.frameworkEvidence?.detected) {
        frameworkEvidence = batch.frameworkEvidence;
        adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
        if (deferTokenBudget) {
          if (estimatedTokenCount + structuralTokens + adapterTokens > budget.maxTokens) {
            inlineTokenTruncationDeferred = true;
          }
          frameworkEvidence.metrics.serializedBytes = Buffer.byteLength(JSON.stringify(frameworkEvidence));
          adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
        } else {
          while (frameworkEvidence.evidence.length > 0 && estimatedTokenCount + structuralTokens + adapterTokens > budget.maxTokens) {
            frameworkEvidence.evidence.pop();
            frameworkEvidence.omissions.push("token_budget_framework_evidence");
            for (const coverage of frameworkEvidence.coverage) {
              coverage.selectedCount = frameworkEvidence.evidence.filter((item) => item.facet === coverage.facet).length;
              if (coverage.selectedCount < coverage.discoveredCount) coverage.selection = "partial";
              if (!coverage.omissionReasons.includes("token_budget_framework_evidence")) coverage.omissionReasons.push("token_budget_framework_evidence");
            }
            adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
          }
          if (frameworkEvidence.omissions.includes("token_budget_framework_evidence")) warnings.push("framework_evidence_budget_omitted");
          if (frameworkEvidence.evidence.length === 0 && estimatedTokenCount + structuralTokens + adapterTokens > budget.maxTokens) {
            frameworkEvidence = undefined;
            adapterTokens = 0;
          } else if (frameworkEvidence) {
            frameworkEvidence.metrics.serializedBytes = Buffer.byteLength(JSON.stringify(frameworkEvidence));
            adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
          }
        }
      }
      frameworkEvidenceAdapters = [];
      for (const adapter of batch.frameworkEvidenceAdapters ?? []) {
        let tokens = counter.countTokens(JSON.stringify(adapter));
        if (deferTokenBudget) {
          if (estimatedTokenCount + structuralTokens + adapterTokens + tokens > budget.maxTokens) {
            inlineTokenTruncationDeferred = true;
          }
        } else {
          while (adapter.evidence.length > 0 && estimatedTokenCount + structuralTokens + adapterTokens + tokens > budget.maxTokens) {
            adapter.evidence.pop();
            adapter.omissions.push("token_budget_framework_evidence");
            for (const coverage of adapter.coverage) {
              coverage.selectedCount = adapter.evidence.filter((item) => item.facet === coverage.facet).length;
              if (coverage.selectedCount < coverage.discoveredCount) coverage.selection = "partial";
              if (!coverage.omissionReasons.includes("token_budget_framework_evidence")) coverage.omissionReasons.push("token_budget_framework_evidence");
            }
            tokens = counter.countTokens(JSON.stringify(adapter));
          }
          if (adapter.evidence.length === 0 && estimatedTokenCount + structuralTokens + adapterTokens + tokens > budget.maxTokens) continue;
        }
        adapter.metrics.serializedBytes = Buffer.byteLength(JSON.stringify(adapter));
        tokens = counter.countTokens(JSON.stringify(adapter));
        adapterTokens += tokens;
        frameworkEvidenceAdapters.push(adapter);
      }
      if (frameworkEvidenceAdapters.length === 0) frameworkEvidenceAdapters = undefined;
      structuralSlices = [];
      let budgetOmitted = 0;
      for (const slice of batch.slices) {
        const tokens = counter.countTokens(JSON.stringify(slice));
        if (estimatedTokenCount + adapterTokens + structuralTokens + tokens > budget.maxTokens) {
          if (deferTokenBudget) {
            inlineTokenTruncationDeferred = true;
          } else {
            budgetOmitted++;
            omittedItems.push({
              entityType: "reference",
              entityId: slice.referenceId,
              title: `Structural slice ${slice.referenceId}`,
              relativePath: slice.relativePath,
              reason: "token_budget_structural_slice",
            });
            continue;
          }
        }
        structuralTokens += tokens;
        structuralSlices.push(slice);
      }
      estimatedTokenCount += structuralTokens;
      estimatedTokenCount += adapterTokens;
      warnings.push(...batch.warnings);
      if (budgetOmitted > 0) warnings.push(`structural_slice_budget_omitted:${budgetOmitted}`);
      structuralSliceCoverage = {
        requestedCallsites: structuralCallsites?.length ?? 0,
        publishedCallsites: structuralSlices.length,
        verifiedCallsites: structuralSlices.filter((slice) => slice.status === "verified").length,
        partialCallsites: structuralSlices.filter((slice) => slice.status === "partial" || slice.status === "ambiguous" || slice.status === "unsupported").length,
        staleCallsites: structuralSlices.filter((slice) => slice.status === "stale").length,
        omittedCallsites: batch.omitted + budgetOmitted,
        limitations: [
          "AST ancestry is structural evidence, not proof of reachability or general control dependence.",
          "Callback argument or prop binding does not prove callback execution.",
          "Complete trigger conditions require later CFG and reaching-definition analysis.",
        ],
      };
      structuralSliceMetrics = {
        ...batch.metrics,
        sourceVerificationReads: 0,
        publishedEstimatedTokens: structuralTokens,
      };
    } else if (wantsWorkflowTransportEvidence) {
      const axiosInputs = await collectWorkflowAxiosInputs();
      if (axiosInputs.workflowFileIds.size > 0) {
        const compactPack = await new StructuralSliceBuilder(
          this.projectRoot,
          storage,
          sourceReadCache
        ).buildCompactWorkflowAxiosEvidence(axiosInputs, signal);
        if (compactPack?.detected) {
          frameworkEvidence = compactPack;
          adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
          if (deferTokenBudget) {
            if (estimatedTokenCount + adapterTokens > budget.maxTokens) {
              inlineTokenTruncationDeferred = true;
            }
            frameworkEvidence.metrics.serializedBytes = Buffer.byteLength(
              JSON.stringify(frameworkEvidence)
            );
            adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
          } else {
            while (
              frameworkEvidence.evidence.length > 0 &&
              estimatedTokenCount + adapterTokens > budget.maxTokens
            ) {
              frameworkEvidence.evidence.pop();
              frameworkEvidence.omissions.push("token_budget_framework_evidence");
              for (const coverage of frameworkEvidence.coverage) {
                coverage.selectedCount = frameworkEvidence.evidence.filter(
                  (item) => item.facet === coverage.facet
                ).length;
                if (coverage.selectedCount < coverage.discoveredCount) coverage.selection = "partial";
                if (!coverage.omissionReasons.includes("token_budget_framework_evidence")) {
                  coverage.omissionReasons.push("token_budget_framework_evidence");
                }
              }
              adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
            }
            if (frameworkEvidence.omissions.includes("token_budget_framework_evidence")) {
              warnings.push("framework_evidence_budget_omitted");
            }
            if (
              frameworkEvidence.evidence.length === 0 &&
              estimatedTokenCount + adapterTokens > budget.maxTokens
            ) {
              frameworkEvidence = undefined;
              adapterTokens = 0;
            } else if (frameworkEvidence) {
              frameworkEvidence.metrics.serializedBytes = Buffer.byteLength(
                JSON.stringify(frameworkEvidence)
              );
              adapterTokens = counter.countTokens(JSON.stringify(frameworkEvidence));
            }
          }
          estimatedTokenCount += adapterTokens;
        }
      }
    }

    if (taskPlan) {
      const obligationEval = evaluateTaskEvidenceObligations({
        taskPlan,
        units,
        relevantFiles: preBudgetRelevantFiles,
        relationships,
        excerpts,
        omittedItems,
        warnings,
        endpointTargets: evidenceCoverage?.targets,
        structuralSlices,
        frameworkEvidence,
        frameworkEvidenceAdapters,
        runtimeRequested: taskPlan.requestedFacets.includes("runtime_evidence"),
      });
      if (evidenceCoverage) {
        evidenceCoverage.obligations = obligationEval.obligations;
        evidenceCoverage.sufficiency = obligationEval.sufficiency;
      } else {
        const budgetExceeded = omittedItems.some((item) => item.reason.includes("token_budget"));
        const relationshipsTruncated =
          omittedItems.some((item) => item.reason === "max_graph_edges_limit_reached") ||
          warnings.some(
            (w) =>
              w.startsWith("graph_expansion_truncated:") ||
              w.startsWith("graph_edges_truncated:")
          );
        const excerptsTruncated = omittedItems.some(
          (item) =>
            item.reason === "max_excerpts_limit_reached" ||
            item.reason === "max_bytes_read_limit_reached" ||
            item.reason.includes("token_budget")
        );
        const queryLimited =
          omittedItems.some(
            (item) =>
              item.reason === "max_files_limit_reached" ||
              item.reason === "max_symbols_limit_reached" ||
              item.reason === "knowledge_search_source_truncated" ||
              item.reason === "knowledge_search_candidate_limit"
          ) || warnings.some((w) => w.startsWith("knowledge_search_truncated:"));
        evidenceCoverage = {
          status:
            obligationEval.sufficiency.status === "sufficient" &&
            obligationEval.sufficiency.exhaustive
              ? "complete"
              : "partial",
          targets: [],
          limits: { budgetExceeded, relationshipsTruncated, excerptsTruncated, queryLimited },
          obligations: obligationEval.obligations,
          sufficiency: obligationEval.sufficiency,
        };
      }
    }

    throwIfAborted(signal);
    try {
      await sourceReadCache.verifyReusedSources();
    } catch (error) {
      if (error instanceof SourceSnapshotChangedError && this.pipelineManager) {
        await this.pipelineManager.invalidateFromChange(
          this.projectRoot,
          error.relativePaths.map((relativePath) => ({ kind: "change", path: relativePath }))
        );
      }
      throw error;
    }
    throwIfAborted(signal);
    if (structuralSliceMetrics) {
      structuralSliceMetrics.sourceVerificationReads = Math.max(
        0,
        sourceReadCache.getStats().verificationReads - structuralVerificationReadsBefore
      );
    }

    const pack: ContextPack = {
      schemaVersion: CONTEXT_PACK_SCHEMA_VERSION,
      projectId,
      originalQuery,
      ...(taskPlan ? { taskPlan } : {}),
      ...(taskPlanExecution ? { taskPlanExecution } : {}),
      normalizedQuery,
      projectIndexRevision,
      graphRevision,
      tokenBudget: budget.maxTokens,
      estimatedTokenCount,
      tokenEstimator: {
        name: counter.name,
        isExact: counter.isExact,
      },
      budgetUsed: budget,
      relevantFiles: preBudgetRelevantFiles,
      units,
      relationships,
      excerpts,
      citations,
      omittedItems,
      warnings: Array.from(new Set(warnings)),
      truncationMetadata: {
        truncated: omittedItems.length > 0,
        omittedCount: omittedItems.length,
        bytesRead,
      },
      ...(evidenceCoverage ? { evidenceCoverage } : {}),
      ...(suggestedNextQuery ? { suggestedNextQuery } : {}),
      ...(structuralSlices ? { structuralSlices } : {}),
      ...(structuralSliceCoverage ? { structuralSliceCoverage } : {}),
      ...(structuralSliceMetrics ? { structuralSliceMetrics } : {}),
      ...(frameworkEvidence ? { frameworkEvidence } : {}),
      ...(frameworkEvidenceAdapters ? { frameworkEvidenceAdapters } : {}),
      redactionSummary: {
        redactedExcerpts,
        totalRedactions,
        excludedSensitiveFiles,
        categories: Array.from(redactionCats).sort(),
      },
      cacheHit: false,
      durationMs: Number((performance.now() - started).toFixed(2)),
      ...(candidateFilesBeforeWindow !== undefined ? { candidateFilesBeforeWindow } : {}),
      ...(candidateFilesAfterWindow !== undefined ? { candidateFilesAfterWindow } : {}),
      ...(graphEvidence
        ? {
            graphEvidence,
            graphEvidenceDroppedCounts,
          }
        : {}),
      tokenBreakdown: {
        sourceTokens,
        graphEvidenceTokens,
        relationshipTokens,
        structuralTokens,
        adapterTokens,
        totalEstimatedTokens: estimatedTokenCount,
      } satisfies ContextTokenBreakdown,
    };

    if (cacheKey) {
      const entry = { pack: structuredClone(pack), fingerprints: sourceReadCache.fingerprints() };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry));
      this.contextPackCache.set(cacheKey, entry, entryBytes);
      if (deferTokenBudget && standardCacheKey && standardCacheKey !== cacheKey && !inlineTokenTruncationDeferred) {
        this.contextPackCache.set(standardCacheKey, entry, entryBytes);
      }
    }
    return pack;
  }
}

function excerptVerifiesHttpMethod(text: string, method: string): boolean {
  const escapedMethod = method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\.${escapedMethod}\\s*\\(`, "i").test(text)) return true;
  if (new RegExp(`\\bmethod\\s*:\\s*["']${escapedMethod}["']`, "i").test(text)) return true;
  return method === "GET" && /\bfetch\s*\(/.test(text) && !/\bmethod\s*:/.test(text);
}

function classifyEdgeExpansionScore(
  edge: GraphEdge,
  isOutgoing: boolean
): { bonus: number; reason: RelevanceReason } {
  switch (edge.edgeType) {
    case "calls_symbol":
    case "dispatches_thunk":
      return {
        bonus: isOutgoing ? 34 : 26,
        reason: isOutgoing ? "direct_dependency" : "symbol_ref_caller",
      };
    case "binds_handler":
    case "renders_component":
    case "references_symbol":
      return {
        bonus: isOutgoing ? 30 : 22,
        reason: isOutgoing ? "symbol_ref_neighbor" : "symbol_ref_caller",
      };
    case "imports_symbol":
      return {
        bonus: isOutgoing ? 26 : 18,
        reason: isOutgoing ? "direct_dependency" : "imported_by",
      };
    case "imports_module":
    case "reexports_module":
      return {
        bonus: isOutgoing ? 20 : 13,
        reason: isOutgoing ? "direct_dependency" : "imported_by",
      };
    case "declares_symbol":
      return { bonus: 10, reason: "declaring_file" };
    case "contains_symbol":
      return {
        bonus: 8,
        reason: isOutgoing ? "child_symbol" : "parent_symbol",
      };
    case "depends_on_package":
      return { bonus: 10, reason: "exact_package_name" };
    case "unresolved_dependency":
      return { bonus: 8, reason: "unresolved_dependency" };
    default:
      return { bonus: 6, reason: "related_directory" };
  }
}

export function createProjectKnowledgeService(
  projectRoot: string,
  pipelineManager?: IndexPipelineManager
): ProjectKnowledgeService {
  return new ProjectKnowledgeService(projectRoot, pipelineManager);
}
