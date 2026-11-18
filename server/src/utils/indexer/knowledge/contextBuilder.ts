import path from "node:path";
import {
  findSymbolsByName,
  getAstArtifactByFileId,
  getExportsByFileId,
  getFileDependencies,
  getFileDependents,
  getGraphEdges,
  getGraphNeighborhood,
  getGraphNode,
  getGraphNodeByEntity,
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
  searchKnowledgeUnits,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNode,
  type KnowledgeSearchHit,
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
  type ContextPack,
  type ContextRelationshipEntry,
  type ContextTokenBreakdown,
  type ContextUnitEntry,
  type GraphEvidenceEntry,
  type KnowledgeScoreBreakdown,
  type KnowledgeSearchCandidate,
  type KnowledgeSearchRequestOptions,
  type KnowledgeSearchResult,
  type OmittedContextItem,
  type RelevanceReason,
  type ResolvedContextBudget,
  type SourceExcerptEntry,
  type TokenCounter,
} from "./knowledgeTypes";
import { readVerifiedRedactedExcerpt } from "./sourceExcerptReader";
import {
  ADDITIONAL_SYMBOL_FILE_BONUS,
  deriveRelevantFiles,
  MAX_EXTRA_SYMBOL_BONUSES,
  MAX_RELEVANT_FILES,
} from "./relevantFiles";
import { ApproxCharTokenCounter, normalizeSearchQuery } from "./tokenizer";
import { isSensitivePath } from "../../security/secretRedactor";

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

function scoreUnitCandidate(
  hit: KnowledgeSearchHit,
  rawTokens: string[],
  meaningfulTokens: string[]
): KnowledgeSearchCandidate {
  const unit = hit.unit;
  const meta = safeJsonParse(unit.metadataJson);
  const reasons = new Set<RelevanceReason>();
  const titleLower = unit.title.toLowerCase();
  const relLower = (unit.relativePath ?? "").toLowerCase();
  const entityLower = unit.entityId.toLowerCase();
  const searchableLower = unit.searchableText.toLowerCase();

  let exactScore = 0;
  let lexicalScore = 0;
  const kindWeight = kindPriorityWeight(unit, meta);

  for (const qt of rawTokens) {
    const ql = qt.toLowerCase();
    if (!ql) continue;
    if (unit.unitType === "symbol" && titleLower === ql) {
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
    } else if (Array.isArray(meta.exportedSymbols) && meta.exportedSymbols.some((e) => String(e).toLowerCase() === ql)) {
      exactScore = Math.max(exactScore, 85);
      reasons.add("matching_export");
    } else if (titleLower.startsWith(ql)) {
      lexicalScore = Math.max(lexicalScore, 45);
      reasons.add("prefix_match");
    }
  }

  if (hit.matchSource === "fts5") {
    reasons.add("fts_bm25_match");
    const bm25Boost = hit.bm25Rank < 0 ? Math.min(60, 12 + (-hit.bm25Rank) * 3.5) : 12;
    lexicalScore += bm25Boost;
  } else if (hit.matchSource === "like_fallback") {
    reasons.add("lexical_match");
    lexicalScore += 18;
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

  const breakdown: KnowledgeScoreBreakdown = {
    exactScore,
    lexicalScore: Number(lexicalScore.toFixed(2)),
    structuralScore: 0,
    kindWeight,
  };

  return {
    unit,
    relevanceScore: Number((exactScore + lexicalScore + kindWeight).toFixed(2)),
    relevanceReasons: Array.from(reasons),
    scoreBreakdown: breakdown,
  };
}

function lineRangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

/**
 * Coordinates project-scoped bounded Knowledge Search and ContextPack assembly.
 */
export class ProjectKnowledgeService {
  private readonly unitCache = new BoundedLruCache<StoredKnowledgeUnitRecord>(512, 2 * 1024 * 1024);
  private readonly searchCache = new BoundedLruCache<KnowledgeSearchResult>(128, 2 * 1024 * 1024);
  private readonly contextPackCache = new BoundedLruCache<ContextPack>(64, 4 * 1024 * 1024);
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

      for (let i = 0; i < freshFileIds.length; i += 32) {
        const chunk = freshFileIds.slice(i, i + 32);
        const chunkResults = await Promise.all(
          chunk.map((fid) =>
            queryOutgoingReferences(this.projectRoot, fid, {
              resolvedOnly: true,
              limit: 2000,
            })
          )
        );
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

      for (const f of allFiles) {
        if (f.entryType !== "file") continue;
        const [syms, deps, exps, art] = await Promise.all([
          getSymbolsByFileId(this.projectRoot, f.fileId, { limit: 500 }),
          getFileDependencies(this.projectRoot, f.fileId, { includeTypeOnly: true, limit: 200 }),
          getExportsByFileId(this.projectRoot, f.fileId, { limit: 200 }),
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
      q: norm.normalizedText,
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
      return { ...cached, cacheHit: true };
    }

    const exactTerms = Array.from(new Set([...norm.quotedIdentifiers, ...norm.rawTokens]));
    const likeTerms = norm.expandedTokens.slice(0, 4);

    const rawHits = await searchKnowledgeUnits(this.projectRoot, {
      exactTerms,
      ftsQuery: norm.ftsQuery || undefined,
      likeTerms: likeTerms.length > 0 ? likeTerms : undefined,
      unitTypes: options.unitTypes,
      limit: expFileWindow ? expFileWindowRawLimit : Math.min(120, limit * 4),
    });

    const candidatesByEntity = new Map<string, KnowledgeSearchCandidate>();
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
      let scored = scoreUnitCandidate(h, exactTerms, norm.meaningfulTokens);
      if (scored.unit.unitType === "symbol") {
        const lower = scored.unit.title.trim().toLowerCase();
        const df = dfByLowerName.get(lower) ?? 1;
        scored = applySymbolSpecificityWeighting(scored, df, totalFileCount);
      }
      addOrMergeCandidate(scored);
    }

    // Structural graph expansion on top anchor matches (bounded to top 4 anchors)
    if (includeGraphExpansion && maxGraphDepth > 0 && candidatesByEntity.size > 0) {
      const anchors = Array.from(candidatesByEntity.values())
        .sort((a, b) => b.relevanceScore - a.relevanceScore)
        .slice(0, 4);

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
          depth: maxGraphDepth,
          direction: "both",
          edgeTypes: expSymbolRefGraph
            ? ["declares_symbol", "contains_symbol"]
            : [
                "declares_symbol",
                "contains_symbol",
                "imports_module",
                "reexports_module",
                "imports_symbol",
                "depends_on_package",
              ],
          maxNodes: 25,
          maxEdges: 40,
        });

        for (const edge of hood.edges) {
          const isOutgoing = edge.fromNodeId === gNode.nodeId;
          const peerNid = isOutgoing ? edge.toNodeId : edge.fromNodeId;
          if (!peerNid || peerNid === gNode.nodeId) continue;

          const peerNode = hood.nodes.find((n) => n.nodeId === peerNid);
          if (!peerNode) continue;
          const peerUnits = await getKnowledgeUnitsByEntity(
            this.projectRoot,
            peerNode.entityType,
            peerNode.entityId
          );
          const peerUnit = peerUnits[0];
          if (!peerUnit) continue;
          if (
            options.unitTypes &&
            options.unitTypes.length > 0 &&
            !options.unitTypes.includes(peerUnit.unitType)
          ) {
            continue;
          }

          const { bonus, reason } = classifyEdgeExpansionScore(edge, isOutgoing);
          const meta = safeJsonParse(peerUnit.metadataJson);
          const kw = kindPriorityWeight(peerUnit, meta);
          const cand: KnowledgeSearchCandidate = applySymbolSpecificityWeighting(
            {
              unit: peerUnit,
              relevanceScore: Number((bonus + kw + anchor.relevanceScore * 0.15).toFixed(2)),
              relevanceReasons: [reason],
              scoreBreakdown: {
                exactScore: 0,
                lexicalScore: 0,
                structuralScore: Number(bonus.toFixed(2)),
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
          addOrMergeCandidate(cand);
        }
      }
    }

    if (expDemoteTests && !queryConcernsTests(query)) {
      for (const [k, cand] of candidatesByEntity.entries()) {
        if (cand.isAnchor) continue;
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
    const result: KnowledgeSearchResult = {
      projectId,
      originalQuery: query,
      normalizedQuery: norm.normalizedText,
      fts5Enabled: kStats.fts5Enabled,
      totalCandidates,
      candidates,
      cacheHit: false,
      durationMs: Number((performance.now() - started).toFixed(2)),
      candidateFilesBeforeWindow,
      candidateFilesAfterWindow,
      ...(inMemoryRefRelationships ? { inMemoryRefRelationships } : {}),
    };

    this.searchCache.set(cacheKey, result, JSON.stringify(result).length);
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

  public async buildProjectContext(
    query: string,
    options: ContextBudgetOptions = {}
  ): Promise<ContextPack> {
    const started = performance.now();
    const norm = normalizeSearchQuery(query);
    const budget = resolveBudget(options);
    const focusPaths = (options.focusPaths ?? []).map((p) => p.trim()).filter(Boolean);
    const focusSymbols = (options.focusSymbols ?? []).map((s) => s.trim()).filter(Boolean);
    const counter: TokenCounter = options.tokenCounter ?? new ApproxCharTokenCounter();
    const { projectId, revisionKey, projectIndexRevision, graphRevision, storage } =
      await this.getStorageFacade();

    const cacheKey = JSON.stringify({
      projectId,
      revisionKey,
      v: CONTEXT_PACK_SCHEMA_VERSION,
      q: norm.normalizedText,
      focusPaths,
      focusSymbols,
      budget,
      unitTypes: options.unitTypes ?? null,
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
    });
    if (!options.tokenCounter) {
      const cached = this.contextPackCache.get(cacheKey);
      if (cached) {
        return { ...cached, cacheHit: true };
      }
    }

    const [anchorRes, searchRes] = await Promise.all([
      focusPaths.length > 0 || focusSymbols.length > 0
        ? this.resolveFocusAnchors(
            focusPaths,
            focusSymbols,
            budget,
            options.unitTypes,
            options.signal
          )
        : Promise.resolve({ anchors: [], warnings: [] }),
      this.searchProjectKnowledge(query, {
        unitTypes: options.unitTypes,
        limit: Math.min(80, budget.maxSymbols + budget.maxFiles + budget.maxDocExcerpts),
        maxGraphDepth: Math.min(2, budget.maxGraphDepth),
        includeGraphExpansion: budget.maxGraphDepth > 0,
        includeDocumentation: budget.maxDocExcerpts > 0,
        signal: options.signal,
      }),
    ]);

    const mergedByEntity = new Map<string, KnowledgeSearchCandidate>();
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

    const candidates = Array.from(mergedByEntity.values());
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
      candidates,
      initialWarnings: anchorRes.warnings,
      cacheKey: options.tokenCounter ? null : cacheKey,
      signal: options.signal,
      candidateFilesBeforeWindow: searchRes.candidateFilesBeforeWindow,
      candidateFilesAfterWindow: searchRes.candidateFilesAfterWindow,
      inMemoryRefRelationships: searchRes.inMemoryRefRelationships,
      twoLayerPlan,
    });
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
    candidates: KnowledgeSearchCandidate[];
    initialWarnings?: string[];
    cacheKey: string | null;
    signal?: AbortSignal;
    candidateFilesBeforeWindow?: number;
    candidateFilesAfterWindow?: number;
    inMemoryRefRelationships?: ContextRelationshipEntry[];
    twoLayerPlan?: {
      candidateItems: GraphEvidenceEntry[];
      totalCandidateTokens: number;
      droppedCounts: Record<string, number>;
    };
  }): Promise<ContextPack> {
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
      candidates,
      initialWarnings,
      cacheKey,
      signal,
      candidateFilesBeforeWindow,
      candidateFilesAfterWindow,
      inMemoryRefRelationships,
      twoLayerPlan,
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

    let estimatedTokenCount = 0;
    let sourceTokens = 0;
    let relationshipTokens = 0;
    let graphEvidenceTokens = 0;
    let bytesRead = 0;
    let redactedExcerpts = 0;
    let totalRedactions = 0;
    let excludedSensitiveFiles = 0;
    let docExcerptsCount = 0;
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
          })),
        [],
        cap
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
      } else if (estimatedTokenCount + unitTokens > maxUnitBudget && units.length >= 1) {
        omittedItems.push({
          entityType: u.entityType,
          entityId: u.entityId,
          title: u.title,
          relativePath: u.relativePath,
          reason: "token_budget_reserved_for_excerpts",
        });
        continue;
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
          omittedItems.push({
            entityType: "relationship",
            entityId: e.edgeId,
            title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
            relativePath: null,
            reason: "token_budget_reserved_for_excerpts",
          });
          break;
        }
        seenEdgeIds.add(e.edgeId);
        estimatedTokenCount += relTokens;
        relationshipTokens += relTokens;
        relationships.push(e);
      }
    } else if (budget.maxGraphEdges > 0) {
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

        const edges = await getGraphEdges(this.projectRoot, gNode.nodeId, {
          direction: "both",
          includeUnresolved: true,
          limit: 30,
        });
        for (const e of edges) {
          if (seenEdgeIds.has(e.edgeId)) continue;
          if (relationships.length >= budget.maxGraphEdges) {
            omittedItems.push({
              entityType: "relationship",
              entityId: e.edgeId,
              title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
              relativePath: entry.relativePath,
              reason: "max_graph_edges_limit_reached",
            });
            break;
          }
          const relTokens = counter.countTokens(`${e.fromNodeId}->${e.toNodeId ?? "unresolved"}:${e.edgeType}`);
          if (estimatedTokenCount + relTokens > maxRelBudget) {
            omittedItems.push({
              entityType: "relationship",
              entityId: e.edgeId,
              title: `${e.edgeType}:${e.sourceSpecifier ?? e.edgeId}`,
              relativePath: entry.relativePath,
              reason: "token_budget_reserved_for_excerpts",
            });
            break;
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

    for (const entry of units) {
      if (signal?.aborted) break;
      if (entry.fileId === null || !entry.relativePath) continue;
      if (entry.unitType === "directory" || entry.unitType === "project_overview" || entry.unitType === "external_package") {
        continue;
      }

      const isDoc = entry.unitType === "documentation";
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
      if (existingRanges.some((r) => lineRangesOverlap(r.start, r.end, reqStart, reqEnd))) {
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
        }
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
      const graphBudgetCap = Math.min(budget.maxGraphTokens, remainingBudget);
      graphEvidence = [];
      graphEvidenceDroppedCounts = { ...twoLayerPlan.droppedCounts };
      for (const item of twoLayerPlan.candidateItems) {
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

    const pack: ContextPack = {
      schemaVersion: CONTEXT_PACK_SCHEMA_VERSION,
      projectId,
      originalQuery,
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
        totalEstimatedTokens: estimatedTokenCount,
      } satisfies ContextTokenBreakdown,
    };

    if (cacheKey) {
      this.contextPackCache.set(cacheKey, pack, JSON.stringify(pack).length);
    }
    return pack;
  }
}

function classifyEdgeExpansionScore(
  edge: GraphEdge,
  isOutgoing: boolean
): { bonus: number; reason: RelevanceReason } {
  switch (edge.edgeType) {
    case "imports_symbol":
      return {
        bonus: isOutgoing ? 26 : 16,
        reason: isOutgoing ? "direct_dependency" : "imported_by",
      };
    case "imports_module":
    case "reexports_module":
      return {
        bonus: isOutgoing ? 25 : 15,
        reason: isOutgoing ? "direct_dependency" : "imported_by",
      };
    case "declares_symbol":
      return { bonus: 24, reason: "declaring_file" };
    case "contains_symbol":
      return {
        bonus: 22,
        reason: isOutgoing ? "child_symbol" : "parent_symbol",
      };
    case "depends_on_package":
      return { bonus: 14, reason: "exact_package_name" };
    case "unresolved_dependency":
      return { bonus: 12, reason: "unresolved_dependency" };
    default:
      return { bonus: 8, reason: "related_directory" };
  }
}

export function createProjectKnowledgeService(
  projectRoot: string,
  pipelineManager?: IndexPipelineManager
): ProjectKnowledgeService {
  return new ProjectKnowledgeService(projectRoot, pipelineManager);
}
