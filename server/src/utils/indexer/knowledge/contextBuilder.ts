import path from "node:path";
import {
  findSymbolsByName,
  getFileDependencies,
  getFileDependents,
  getGraphEdges,
  getGraphNeighborhood,
  getGraphNode,
  getGraphNodeByEntity,
  getStorageStats,
  getSymbolNameFileFrequencies,
  getSymbolsInFile,
  getFilesRelatedToSymbol,
  getFileByPath,
  getKnowledgeIndexStats,
  getKnowledgeUnit,
  getKnowledgeUnitsByEntity,
  searchKnowledgeUnits,
  type GraphEdge,
  type GraphNode,
  type KnowledgeSearchHit,
  type StoredKnowledgeUnitRecord,
} from "../../../native/codetraxisCore";
import type { IndexPipelineManager } from "../indexPipelineManager";
import type { StageStorageFacade } from "../stageTypes";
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
  type ContextUnitEntry,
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
import { deriveRelevantFiles, MAX_RELEVANT_FILES } from "./relevantFiles";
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

  const isExported = Boolean(meta.isExported);
  const exportMultiplier = isExported ? 1.0 : NON_EXPORTED_MULTIPLIER;

  const kind = typeof meta.kind === "string" ? meta.kind : "";
  let kindMultiplier = 1.0;
  let kindReason: RelevanceReason | null = null;
  if (kind === "parameter" || kind === "property" || kind === "enum_member") {
    kindMultiplier = LOW_VALUE_KIND_MULTIPLIER;
    kindReason = "low_value_kind_downweight";
  } else if (kind === "interface" || kind === "type_alias") {
    kindMultiplier = TYPE_DECL_KIND_MULTIPLIER;
  } else if (kind === "variable" || kind === "constant") {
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
  return {
    maxTokens: clamp(opts?.maxTokens ?? DEFAULT_TOKEN_BUDGET, 200, HARD_MAX_TOKEN_BUDGET),
    maxFiles: clamp(opts?.maxFiles ?? DEFAULT_MAX_FILES, 1, HARD_MAX_FILES),
    maxSymbols: clamp(opts?.maxSymbols ?? DEFAULT_MAX_SYMBOLS, 1, HARD_MAX_SYMBOLS),
    maxExcerpts: clamp(opts?.maxExcerpts ?? DEFAULT_MAX_EXCERPTS, 1, HARD_MAX_EXCERPTS),
    maxDocExcerpts: clamp(opts?.maxDocExcerpts ?? DEFAULT_MAX_DOC_EXCERPTS, 0, HARD_MAX_DOC_EXCERPTS),
    maxGraphDepth: clamp(opts?.maxGraphDepth ?? DEFAULT_GRAPH_DEPTH, 0, HARD_MAX_GRAPH_DEPTH),
    maxGraphEdges: clamp(opts?.maxGraphEdges ?? DEFAULT_MAX_GRAPH_EDGES, 0, HARD_MAX_GRAPH_EDGES),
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

  constructor(
    private readonly projectRoot: string,
    private readonly pipelineManager?: IndexPipelineManager
  ) {}

  public clearCaches(): void {
    this.unitCache.clear();
    this.searchCache.clear();
    this.contextPackCache.clear();
    this.symbolDfCache.clear();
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
      limit: Math.min(120, limit * 4),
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
          edgeTypes: [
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

    const sorted = Array.from(candidatesByEntity.values()).sort((a, b) => {
      if (b.relevanceScore !== a.relevanceScore) {
        return b.relevanceScore - a.relevanceScore;
      }
      return a.unit.unitId.localeCompare(b.unit.unitId);
    });

    const lexicalSlice = sorted.slice(0, limit);
    let finalCandidates = lexicalSlice;

    // Step 2 prototype (flag-gated, off by default): expand 1 hop along imports_module /
    // imports_symbol (both directions, fan-out capped, barrel/type hubs excluded) from top-4
    // lexical anchors and append expanded files strictly AFTER the lexical candidates.
    if (importExpansionBaseline && lexicalSlice.length > 0) {
      const anchorFileIds: number[] = [];
      const seenAnchors = new Set<number>();
      for (const c of lexicalSlice) {
        if (anchorFileIds.length >= MAX_IMPORT_EXPANSION_ANCHORS) break;
        const fid = c.unit.fileId;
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

      const minLexicalScore =
        lexicalSlice.length > 0 ? lexicalSlice[lexicalSlice.length - 1].relevanceScore : 10;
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
          const score = Number(
            Math.max(0.1, minLexicalScore - 0.5 - expandedNeighbors.length * 0.01).toFixed(2)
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
        finalCandidates = [...lexicalSlice, ...expandedNeighbors];
      }
    }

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
      candidates: Array.from(mergedByEntity.values()),
      initialWarnings: anchorRes.warnings,
      cacheKey: options.tokenCounter ? null : cacheKey,
      signal: options.signal,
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
    let bytesRead = 0;
    let redactedExcerpts = 0;
    let totalRedactions = 0;
    let excludedSensitiveFiles = 0;
    let docExcerptsCount = 0;
    const maxUnitBudget = Math.max(120, Math.floor(budget.maxTokens * 0.45));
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
    const preBudgetRelevantFiles = deriveRelevantFiles(
      nonSensitiveCandidates.map((c) => ({
        unitType: c.unit.unitType,
        fileId: c.unit.fileId,
        relativePath: c.unit.relativePath,
        relevanceScore: c.relevanceScore,
        relevanceReasons: c.relevanceReasons,
        summaryText: c.unit.summaryText,
      })),
      nonSensitiveCandidates
        .filter((c) => c.unit.unitType === "symbol")
        .map((c) => ({
          unitType: c.unit.unitType,
          fileId: c.unit.fileId,
          relativePath: c.unit.relativePath,
          relevanceScore: c.relevanceScore,
        })),
      [],
      MAX_RELEVANT_FILES
    );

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
    if (budget.maxGraphEdges > 0) {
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

    // Step 3: Read & verify bounded source and documentation excerpts in priority order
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
      if (estimatedTokenCount + excerptTokens > budget.maxTokens) {
        // Never slice mid-declaration: omit whole excerpt with explicit reason
        omittedItems.push({
          entityType: entry.entityType,
          entityId: entry.entityId,
          title: entry.title,
          relativePath: entry.relativePath,
          reason: "token_budget_exceeded_for_excerpt",
        });
        continue;
      }

      estimatedTokenCount += excerptTokens;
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
