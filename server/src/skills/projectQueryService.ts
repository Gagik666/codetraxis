import fs from "node:fs";
import path from "node:path";
import {
  findSymbolsByName,
  getClassificationsByFileIds,
  getExportsByFileId,
  getFileByPath,
  getFileDependencies,
  getFileDependents,
  getGraphNode,
  getGraphStats,
  getImportsByFileId,
  getKnowledgeIndexStats,
  getKnowledgeUnitsByEntity,
  getStorageStats,
  getSymbolById,
  getSymbolsByFileId,
  isCoreAvailable,
  listSymbolsByKind,
  type KnowledgeUnitType,
  type StoredDependencyRecord,
  type StoredFileRecord,
  type StoredSymbolRecord,
} from "../native/codetraxisCore";
import {
  makeFileNodeId,
  makeSymbolNodeId,
} from "../utils/indexer/graph/projectGraphQuery";
import {
  getRuntimeConnectionSummary,
  queryRetainedRuntimeConsoleEvents,
  queryRetainedRuntimeNetworkEvents,
} from "../utils/agent/debugHub";
import type {
  OpenProjectDescriptor,
  ProjectLifecycleController,
} from "../utils/indexer/projectLifecycle";
import type { ProjectPipelineStatus } from "../utils/indexer/stageTypes";
import { DEPENDENCY_INDEX_STAGE_ID } from "../utils/indexer/stages/dependencyIndexStage";
import { KNOWLEDGE_INDEX_STAGE_ID } from "../utils/indexer/stages/knowledgeIndexStage";
import { PROJECT_DISCOVERY_STAGE_ID } from "../utils/indexer/stages/projectDiscoveryStage";
import { PROJECT_GRAPH_STAGE_ID } from "../utils/indexer/stages/projectGraphStage";
import { SYMBOL_INDEX_STAGE_ID } from "../utils/indexer/stages/symbolIndexStage";
import { isSensitivePath } from "../utils/security/secretRedactor";
import { LocalApiError, type ProjectHealthSummary } from "./skillTypes";

export interface ResolvedProject {
  descriptor: OpenProjectDescriptor;
  canonicalRoot: string;
  projectId: string | null;
  pipelineStatus: ProjectPipelineStatus | null;
  summary: ProjectHealthSummary;
}

const VALID_PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function validateOptionalProjectId(projectId?: string): string | undefined {
  if (projectId === undefined) return undefined;
  const trimmed = projectId.trim();
  if (!trimmed) {
    throw new LocalApiError("INVALID_INPUT", "projectId must not be empty when provided.");
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !VALID_PROJECT_ID_RE.test(trimmed)
  ) {
    throw new LocalApiError(
      "INVALID_INPUT",
      "projectId must be a registered identifier without filesystem path characters."
    );
  }
  return trimmed;
}

export function buildProjectHealthSummary(
  descriptor: OpenProjectDescriptor,
  pipelineStatus: ProjectPipelineStatus | null
): ProjectHealthSummary {
  if (!isCoreAvailable()) {
    return {
      projectId: descriptor.projectId ?? descriptor.runtimeProjectId,
      projectName: descriptor.projectName,
      revision: null,
      ready: false,
      status: "unavailable",
      stale: false,
      staleStages: [],
      failedStages: [],
    };
  }

  if (!pipelineStatus) {
    return {
      projectId: descriptor.projectId ?? descriptor.runtimeProjectId,
      projectName: descriptor.projectName,
      revision: null,
      ready: false,
      status: "indexing",
      stale: false,
      staleStages: [],
      failedStages: [],
    };
  }

  const stageList = Object.values(pipelineStatus.stages);
  const staleStages = stageList.filter((s) => s.status === "stale").map((s) => s.stageId);
  const failedStages = stageList.filter((s) => s.status === "failed").map((s) => s.stageId);
  const runningOrQueued = stageList.some(
    (s) => s.status === "running" || s.status === "queued" || s.status === "pending"
  );
  const completedCount = stageList.filter((s) => s.status === "completed").length;
  const knowledgeCompleted =
    pipelineStatus.stages[KNOWLEDGE_INDEX_STAGE_ID]?.status === "completed";

  let status: ProjectHealthSummary["status"] = "partial";
  if (
    knowledgeCompleted &&
    staleStages.length === 0 &&
    failedStages.length === 0 &&
    !runningOrQueued
  ) {
    status = "ready";
  } else if (staleStages.length > 0 && completedCount > 0) {
    status = "stale";
  } else if (runningOrQueued && completedCount === 0) {
    status = "indexing";
  } else if (completedCount === 0) {
    status = "not_ready";
  } else if (knowledgeCompleted) {
    status = runningOrQueued ? "indexing" : "partial";
  }

  return {
    projectId: pipelineStatus.projectId,
    projectName: descriptor.projectName,
    revision: pipelineStatus.currentRevision,
    ready:
      knowledgeCompleted ||
      (pipelineStatus.stages[SYMBOL_INDEX_STAGE_ID]?.status === "completed" &&
        pipelineStatus.stages[PROJECT_GRAPH_STAGE_ID]?.status === "completed"),
    status,
    stale: staleStages.length > 0,
    staleStages,
    failedStages,
  };
}

export function resolveRegisteredProject(
  lifecycle: ProjectLifecycleController,
  requestedProjectId?: string
): ResolvedProject {
  const openProjects = lifecycle.listOpenProjects();
  if (openProjects.length === 0) {
    throw new LocalApiError("NO_ACTIVE_PROJECT", "No project is currently open in CodeTraxis.", {
      retryable: true,
    });
  }

  const normalizedId = validateOptionalProjectId(requestedProjectId);
  let selected: OpenProjectDescriptor | undefined;

  if (normalizedId) {
    selected = openProjects.find(
      (p) => p.projectId === normalizedId || p.runtimeProjectId === normalizedId
    );
    if (!selected) {
      throw new LocalApiError(
        "PROJECT_NOT_REGISTERED",
        `Project '${normalizedId}' is not currently registered or open in CodeTraxis.`,
        {
          retryable: false,
          details: {
            requestedProjectId: normalizedId,
            activeProjects: openProjects.map((p) => ({
              projectId: p.projectId ?? p.runtimeProjectId,
              projectName: p.projectName,
            })),
          },
        }
      );
    }
  } else if (openProjects.length === 1) {
    selected = openProjects[0];
  } else {
    throw new LocalApiError(
      "PROJECT_NOT_REGISTERED",
      "Multiple projects are open in CodeTraxis. Specify projectId to select one.",
      {
        retryable: false,
        details: {
          activeProjects: openProjects.map((p) => ({
            projectId: p.projectId ?? p.runtimeProjectId,
            projectName: p.projectName,
          })),
        },
      }
    );
  }

  let pipelineStatus: ProjectPipelineStatus | null = null;
  if (isCoreAvailable()) {
    try {
      pipelineStatus = lifecycle.pipelineManager.getProjectPipelineStatus(selected.canonicalRoot);
    } catch {
      pipelineStatus = null;
    }
  }

  return {
    descriptor: selected,
    canonicalRoot: selected.canonicalRoot,
    projectId: pipelineStatus?.projectId ?? selected.projectId ?? selected.runtimeProjectId,
    pipelineStatus,
    summary: buildProjectHealthSummary(selected, pipelineStatus),
  };
}

export function assertProjectIndexReady(
  resolved: ResolvedProject,
  requiredStages: string[] = [PROJECT_DISCOVERY_STAGE_ID]
): void {
  if (!isCoreAvailable()) {
    throw new LocalApiError(
      "SERVER_UNAVAILABLE",
      "Native CodeTraxis SQLite storage core is unavailable in this runtime.",
      { retryable: false }
    );
  }

  if (!resolved.pipelineStatus) {
    throw new LocalApiError(
      "PROJECT_INDEX_NOT_READY",
      "Project index pipeline is still initializing.",
      { retryable: true, details: { project: resolved.summary } }
    );
  }

  const missingOrUnbuilt: Array<{ stageId: string; status: string }> = [];
  for (const stageId of requiredStages) {
    const diag = resolved.pipelineStatus.stages[stageId];
    if (!diag) {
      missingOrUnbuilt.push({ stageId, status: "unregistered" });
      continue;
    }
    if (diag.outputRevision <= 0 && diag.status !== "completed") {
      missingOrUnbuilt.push({ stageId, status: diag.status });
    }
  }

  if (missingOrUnbuilt.length > 0) {
    throw new LocalApiError(
      "PROJECT_INDEX_NOT_READY",
      `Required project index stages are not ready yet: ${missingOrUnbuilt.map((s) => `${s.stageId}(${s.status})`).join(", ")}.`,
      {
        retryable: true,
        details: { project: resolved.summary, missingStages: missingOrUnbuilt },
      }
    );
  }
}

export function normalizeAndValidateRelativePath(
  canonicalRoot: string,
  rawPath: string
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new LocalApiError("INVALID_INPUT", "relativePath must be a non-empty string.");
  }
  if (rawPath.includes("\0")) {
    throw new LocalApiError("INVALID_INPUT", "Path contains invalid null byte.");
  }

  const unified = rawPath.trim().replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    throw new LocalApiError(
      "ACCESS_DENIED",
      "Absolute filesystem paths are forbidden; provide a project-relative path."
    );
  }

  const rawSegments = unified.split("/").filter((s) => s.length > 0 && s !== ".");
  if (rawSegments.length === 0 || rawSegments.some((s) => s === "..")) {
    throw new LocalApiError(
      "ACCESS_DENIED",
      "Path traversal outside the registered project root is forbidden."
    );
  }

  const normalized = rawSegments.join("/");
  if (isSensitivePath(normalized)) {
    throw new LocalApiError(
      "ACCESS_DENIED",
      "Access to sensitive/secret file paths is blocked by CodeTraxis security policy."
    );
  }

  const candidateAbs = path.resolve(canonicalRoot, normalized);
  const rootWithSep = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : `${canonicalRoot}${path.sep}`;

  if (candidateAbs !== canonicalRoot && !candidateAbs.startsWith(rootWithSep)) {
    throw new LocalApiError("ACCESS_DENIED", "Resolved path escapes the registered project root.");
  }

  try {
    if (fs.existsSync(candidateAbs)) {
      const realCandidate = fs.realpathSync(candidateAbs);
      if (realCandidate !== canonicalRoot && !realCandidate.startsWith(rootWithSep)) {
        throw new LocalApiError(
          "ACCESS_DENIED",
          "Symlink target escapes the registered project root."
        );
      }
    }
  } catch (err) {
    if (err instanceof LocalApiError) throw err;
  }

  return normalized;
}

function sanitizeSummaryText(text: string, maxLen = 360): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 3)}...`;
}

export const MAX_RELEVANT_FILES = 8;
export const ADDITIONAL_SYMBOL_FILE_BONUS = 12;
export const MAX_EXTRA_SYMBOL_BONUSES = 4;
export const SOURCE_EXCERPT_FILE_BONUS = 10;

export interface DerivedRelevantFile {
  fileId: number | null;
  relativePath: string;
  relevanceScore: number;
  relevanceReasons: string[];
  summary: string;
}

export function deriveRelevantFiles(
  units: Array<Record<string, unknown>>,
  relevantSymbols: Array<Record<string, unknown>> = units.filter((u) => u?.unitType === "symbol"),
  excerpts: Array<Record<string, unknown>> = [],
  maxFiles = MAX_RELEVANT_FILES
): DerivedRelevantFile[] {
  const byPath = new Map<
    string,
    {
      fileId: number | null;
      relativePath: string;
      hasDirectUnit: boolean;
      baseScore: number;
      symbolScores: number[];
      hasSourceExcerpt: boolean;
      reasons: Set<string>;
      summary: string;
    }
  >();

  const ensureEntry = (relativePath: unknown, fileId: unknown) => {
    const cleanPath = typeof relativePath === "string" ? relativePath.trim() : "";
    if (!cleanPath) return null;
    const normFileId = typeof fileId === "number" ? fileId : null;
    let entry = byPath.get(cleanPath);
    if (!entry) {
      entry = {
        fileId: normFileId,
        relativePath: cleanPath,
        hasDirectUnit: false,
        baseScore: 0,
        symbolScores: [],
        hasSourceExcerpt: false,
        reasons: new Set<string>(),
        summary: "",
      };
      byPath.set(cleanPath, entry);
    } else if (entry.fileId == null && normFileId != null) {
      entry.fileId = normFileId;
    }
    return entry;
  };

  for (const u of units || []) {
    if (u?.unitType !== "file" && u?.unitType !== "module") continue;
    const entry = ensureEntry(u.relativePath, u.fileId);
    if (!entry) continue;
    entry.hasDirectUnit = true;
    entry.baseScore = Math.max(entry.baseScore, Number(u.relevanceScore ?? 0));
    if (!entry.summary && typeof u.summaryText === "string") {
      entry.summary = sanitizeSummaryText(u.summaryText, 240);
    }
    if (Array.isArray(u.relevanceReasons)) {
      for (const reason of u.relevanceReasons) {
        if (typeof reason === "string") entry.reasons.add(reason);
      }
    }
  }

  for (const sym of relevantSymbols || []) {
    const entry = ensureEntry(sym?.relativePath, sym?.fileId);
    if (!entry) continue;
    entry.symbolScores.push(Number(sym.relevanceScore ?? 0));
    entry.reasons.add("declares_relevant_symbol");
  }

  for (const exc of excerpts || []) {
    if (!exc || exc.kind === "documentation") continue;
    const entry = ensureEntry(exc.relativePath, exc.fileId);
    if (!entry) continue;
    entry.hasSourceExcerpt = true;
    entry.reasons.add("source_excerpt");
  }

  const ranked = Array.from(byPath.values()).map((entry) => {
    const sortedSymScores = entry.symbolScores.slice().sort((a, b) => b - a);
    const bestSymbolScore = sortedSymScores[0] ?? 0;
    const extraCount = Math.min(MAX_EXTRA_SYMBOL_BONUSES, Math.max(0, sortedSymScores.length - 1));
    const derivedScore = Number(
      (
        Math.max(entry.baseScore, bestSymbolScore) +
        extraCount * ADDITIONAL_SYMBOL_FILE_BONUS +
        (entry.hasSourceExcerpt ? SOURCE_EXCERPT_FILE_BONUS : 0)
      ).toFixed(2)
    );
    return {
      fileId: entry.fileId,
      relativePath: entry.relativePath,
      relevanceScore: derivedScore,
      relevanceReasons: Array.from(entry.reasons),
      summary: entry.summary,
      _hasDirectUnit: entry.hasDirectUnit,
      _symbolCount: sortedSymScores.length,
    };
  });

  ranked.sort((a, b) => {
    if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
    if (b._hasDirectUnit !== a._hasDirectUnit) return b._hasDirectUnit ? 1 : -1;
    if (b._symbolCount !== a._symbolCount) return b._symbolCount - a._symbolCount;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });

  return ranked.slice(0, maxFiles).map(({ _hasDirectUnit, _symbolCount, ...pub }) => pub);
}

function sanitizeContextPack(rawPack: Record<string, unknown>) {
  const pack = rawPack as {
    schemaVersion?: number;
    projectId?: string;
    originalQuery?: string;
    projectIndexRevision?: number;
    graphRevision?: number;
    tokenBudget?: number;
    estimatedTokenCount?: number;
    units?: Array<Record<string, unknown>>;
    relationships?: Array<Record<string, unknown>>;
    excerpts?: Array<Record<string, unknown>>;
    citations?: Array<Record<string, unknown>>;
    omittedItems?: Array<Record<string, unknown>>;
    warnings?: string[];
    truncationMetadata?: Record<string, unknown>;
    redactionSummary?: Record<string, unknown>;
    cacheHit?: boolean;
    durationMs?: number;
  };

  const units = (pack.units ?? []).map((u) => ({
    unitId: u.unitId,
    unitType: u.unitType,
    entityType: u.entityType,
    entityId: u.entityId,
    title: u.title,
    relativePath: u.relativePath,
    fileId: u.fileId,
    lineRange: u.lineRange,
    summaryText: typeof u.summaryText === "string" ? sanitizeSummaryText(u.summaryText, 240) : "",
    relevanceScore: u.relevanceScore,
    relevanceReasons: u.relevanceReasons,
  }));

  const excerpts = (pack.excerpts ?? []).map((e) => ({
    excerptId: e.excerptId,
    fileId: e.fileId,
    relativePath: e.relativePath,
    kind: e.kind,
    startLine: e.startLine,
    endLine: e.endLine,
    text: e.text,
    estimatedTokens: e.estimatedTokens,
    stale: e.stale,
    redaction: e.redaction,
  }));

  const relevantFiles = deriveRelevantFiles(
    units,
    units.filter((u) => u.unitType === "symbol"),
    excerpts,
    MAX_RELEVANT_FILES
  );

  return {
    schemaVersion: pack.schemaVersion,
    projectId: pack.projectId,
    originalQuery: pack.originalQuery,
    projectIndexRevision: pack.projectIndexRevision,
    graphRevision: pack.graphRevision,
    tokenBudget: pack.tokenBudget,
    estimatedTokenCount: pack.estimatedTokenCount,
    relevantFiles,
    units,
    relationships: (pack.relationships ?? []).slice(0, 24).map((r) => ({
      fromNodeId: r.fromNodeId,
      toNodeId: r.toNodeId,
      edgeType: r.edgeType,
      sourceSpecifier: r.sourceSpecifier,
      resolutionStatus: r.resolutionStatus,
    })),
    excerpts,
    citations: (pack.citations ?? []).map((c) => ({
      entityType: c.entityType,
      entityId: c.entityId,
      relativePath: c.relativePath,
      startLine: c.startLine,
      endLine: c.endLine,
    })),
    omittedItems: (pack.omittedItems ?? []).slice(0, 8),
    warnings: pack.warnings ?? [],
    truncationMetadata: pack.truncationMetadata,
    redactionSummary: pack.redactionSummary,
    cacheHit: pack.cacheHit,
    durationMs: pack.durationMs,
  };
}

function matchesSymbolKindFilter(actualKind: string, requestedKind: string): boolean {
  if (requestedKind === "function") {
    return (
      actualKind === "function" ||
      actualKind === "arrow_function" ||
      actualKind === "function_expression" ||
      actualKind === "method"
    );
  }
  return actualKind === requestedKind;
}

function summarizeSymbolRecord(
  sym: StoredSymbolRecord,
  fileInfo?: { relativePath: string; language: string | null; fileRole: string | null }
) {
  return {
    symbolId: sym.symbolId,
    fileId: sym.fileId,
    relativePath: fileInfo?.relativePath ?? null,
    name: sym.name,
    qualifiedName: sym.qualifiedName,
    kind: sym.kind,
    semanticRole: sym.semanticRole,
    language: sym.language,
    lineRange: { startLine: sym.startLine, endLine: sym.endLine },
    isExported: sym.isExported,
    isDefaultExport: sym.isDefaultExport,
    isAsync: sym.isAsync,
    visibility: sym.visibility,
    matchTier: sym.matchTier ?? null,
  };
}

async function resolveFileIdRelativePathMap(
  canonicalRoot: string,
  fileIds: number[]
): Promise<Map<number, { relativePath: string; language: string | null; fileRole: string | null }>> {
  const uniqueIds = Array.from(new Set(fileIds.filter((id) => Number.isInteger(id) && id > 0)));
  const out = new Map<number, { relativePath: string; language: string | null; fileRole: string | null }>();

  await Promise.all(
    uniqueIds.map(async (fid) => {
      const gNode = await getGraphNode(canonicalRoot, makeFileNodeId(fid));
      if (gNode?.relativePath && !isSensitivePath(gNode.relativePath)) {
        out.set(fid, {
          relativePath: gNode.relativePath,
          language: gNode.language,
          fileRole: gNode.fileRole,
        });
        return;
      }
      const kUnits = await getKnowledgeUnitsByEntity(canonicalRoot, "file", String(fid));
      const unitWithPath = kUnits.find((u) => u.relativePath && !isSensitivePath(u.relativePath));
      if (unitWithPath?.relativePath) {
        out.set(fid, {
          relativePath: unitWithPath.relativePath,
          language: null,
          fileRole: null,
        });
      }
    })
  );

  return out;
}

async function resolveTargetFile(
  resolved: ResolvedProject,
  args: { relativePath?: string; fileId?: number }
): Promise<StoredFileRecord> {
  if (args.relativePath !== undefined) {
    const cleanRel = normalizeAndValidateRelativePath(resolved.canonicalRoot, args.relativePath);
    const fileRec = await getFileByPath(resolved.canonicalRoot, cleanRel);
    if (!fileRec) {
      throw new LocalApiError(
        "EXCERPT_UNAVAILABLE",
        `File '${cleanRel}' is not present in the indexed project inventory.`
      );
    }
    return fileRec;
  }

  if (args.fileId !== undefined) {
    if (!Number.isInteger(args.fileId) || args.fileId <= 0) {
      throw new LocalApiError("INVALID_INPUT", "fileId must be a positive integer.");
    }
    const node = await getGraphNode(resolved.canonicalRoot, makeFileNodeId(args.fileId));
    if (!node?.relativePath) {
      throw new LocalApiError("EXCERPT_UNAVAILABLE", `Indexed file id '${args.fileId}' was not found.`);
    }
    const cleanRel = normalizeAndValidateRelativePath(resolved.canonicalRoot, node.relativePath);
    const fileRec = await getFileByPath(resolved.canonicalRoot, cleanRel);
    if (!fileRec) {
      throw new LocalApiError(
        "EXCERPT_UNAVAILABLE",
        `File '${cleanRel}' is no longer present in the indexed project inventory.`
      );
    }
    return fileRec;
  }

  throw new LocalApiError("INVALID_INPUT", "Either relativePath or fileId must be provided.");
}

export class ProjectQueryService {
  constructor(private readonly lifecycle: ProjectLifecycleController) {}

  public async getStatus(projectId?: string): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, projectId);
    const pipelineStatus = resolved.pipelineStatus;

    let storageSummary: Record<string, unknown> | null = null;
    let graphSummary: Record<string, unknown> | null = null;
    let knowledgeSummary: Record<string, unknown> | null = null;

    if (resolved.summary.status !== "unavailable") {
      const [storageStats, graphStats, knowledgeStats] = await Promise.all([
        getStorageStats(resolved.canonicalRoot).catch(() => null),
        getGraphStats(resolved.canonicalRoot).catch(() => null),
        getKnowledgeIndexStats(resolved.canonicalRoot).catch(() => null),
      ]);

      if (storageStats) {
        storageSummary = {
          schemaVersion: storageStats.schemaVersion,
          fileCount: storageStats.fileCount,
          classificationCount: storageStats.classificationCount,
          parseResultCount: storageStats.parseResultCount,
          symbolCount: storageStats.symbolCount,
          importCount: storageStats.importCount,
          exportCount: storageStats.exportCount,
          dependencyCount: storageStats.dependencyCount,
          externalDependencyCount: storageStats.externalDependencyCount,
          unresolvedDependencyCount: storageStats.unresolvedDependencyCount,
          knowledgeUnitCount: storageStats.knowledgeUnitCount,
        };
      }

      if (graphStats) {
        graphSummary = {
          totalNodeCount: graphStats.totalNodeCount,
          totalEdgeCount: graphStats.totalEdgeCount,
          fileNodeCount: graphStats.fileNodeCount,
          symbolNodeCount: graphStats.symbolNodeCount,
          externalPackageNodeCount: graphStats.externalPackageNodeCount,
        };
      }

      if (knowledgeStats) {
        knowledgeSummary = {
          totalUnits: knowledgeStats.totalUnits,
          trackedFiles: knowledgeStats.trackedFiles,
          fts5Enabled: knowledgeStats.fts5Enabled,
          byType: knowledgeStats.byType,
        };
      }
    }

    const stages = pipelineStatus
      ? Object.fromEntries(
          Object.entries(pipelineStatus.stages).map(([id, diag]) => [
            id,
            {
              ready: diag.outputRevision > 0 || diag.status === "completed",
              status: diag.status,
              inputRevision: diag.inputRevision,
              outputRevision: diag.outputRevision,
              completedAtMs: diag.completedAtMs,
              invalidationReason: diag.invalidationReason,
              hasError: Boolean(diag.lastError),
            },
          ])
        )
      : null;

    const indexingSnapshot = this.lifecycle.pipelineManager.getProjectIndexingSnapshot(
      resolved.canonicalRoot
    );

    return {
      serverAvailable: true,
      project: resolved.summary,
      indexingSnapshot,
      pipeline: pipelineStatus
        ? {
            currentRevision: pipelineStatus.currentRevision,
            paused: pipelineStatus.paused,
            closing: pipelineStatus.closing,
            lastCompletedStage: pipelineStatus.lastCompletedStage,
            pendingJobs: pipelineStatus.pendingJobs,
            activeJobs: pipelineStatus.activeJobs,
            failedJobs: pipelineStatus.failedJobs,
            staleStages: pipelineStatus.staleStages,
            stages,
          }
        : null,
      storage: storageSummary,
      graph: graphSummary,
      knowledge: knowledgeSummary,
    };
  }

  public async getOverview(
    options: { projectId?: string; maxTokens?: number },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, KNOWLEDGE_INDEX_STAGE_ID]);
    const svc = this.lifecycle.getKnowledgeService(resolved.canonicalRoot);
    const pack = await svc.getProjectOverview({
      maxTokens: options.maxTokens ?? 2500,
      signal,
    });
    return {
      project: resolved.summary,
      overview: sanitizeContextPack(pack as unknown as Record<string, unknown>),
    };
  }

  public async searchKnowledge(
    options: {
      projectId?: string;
      query: string;
      unitTypes?: KnowledgeUnitType[];
      language?: string;
      fileRole?: string;
      limit?: number;
      includeGraphExpansion?: boolean;
      includeDocs?: boolean;
      includePackages?: boolean;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, KNOWLEDGE_INDEX_STAGE_ID]);
    const svc = this.lifecycle.getKnowledgeService(resolved.canonicalRoot);

    const requestLimit = options.limit ?? 20;
    const result = await svc.searchProjectKnowledge(options.query, {
      unitTypes: options.unitTypes,
      limit:
        options.language || options.fileRole
          ? Math.min(50, requestLimit * 2)
          : requestLimit,
      includeGraphExpansion: options.includeGraphExpansion ?? true,
      includeDocumentation: options.includeDocs ?? true,
      includePackages: options.includePackages ?? true,
      signal,
    });

    let candidates = result.candidates;
    if (options.language || options.fileRole) {
      const fIds = Array.from(
        new Set(
          candidates
            .map((c) => c.unit.fileId)
            .filter((id): id is number => id !== null && id > 0)
        )
      );
      const clsRows =
        fIds.length > 0
          ? await getClassificationsByFileIds(resolved.canonicalRoot, fIds).catch(() => [])
          : [];
      const clsById = new Map(clsRows.map((c) => [c.fileId, c]));
      const wantLang = options.language?.toLowerCase();
      const wantRole = options.fileRole?.toLowerCase();

      candidates = candidates.filter((c) => {
        if (!c.unit.fileId) return false;
        const cls = clsById.get(c.unit.fileId);
        if (!cls) return false;
        if (wantLang && cls.language.toLowerCase() !== wantLang) return false;
        if (wantRole && cls.fileRole.toLowerCase() !== wantRole) return false;
        return true;
      });
    }

    const bounded = candidates.slice(0, requestLimit);

    return {
      project: resolved.summary,
      originalQuery: result.originalQuery,
      normalizedQuery: result.normalizedQuery,
      fts5Enabled: result.fts5Enabled,
      totalCandidates: bounded.length,
      cacheHit: result.cacheHit,
      durationMs: result.durationMs,
      candidates: bounded.map((cand) => ({
        unitId: cand.unit.unitId,
        unitType: cand.unit.unitType,
        entityType: cand.unit.entityType,
        entityId: cand.unit.entityId,
        title: cand.unit.title,
        relativePath: cand.unit.relativePath,
        fileId: cand.unit.fileId,
        symbolId: cand.unit.entityType === "symbol" ? cand.unit.entityId : null,
        summaryText: sanitizeSummaryText(cand.unit.summaryText, 360),
        relevanceScore: cand.relevanceScore,
        relevanceReasons: cand.relevanceReasons,
      })),
    };
  }

  public async buildContext(
    options: {
      projectId?: string;
      query: string;
      focusPaths?: string[];
      focusSymbols?: string[];
      maxTokens?: number;
      maxFiles?: number;
      maxSymbols?: number;
      maxExcerpts?: number;
      maxDocExcerpts?: number;
      maxGraphDepth?: number;
      unitTypes?: KnowledgeUnitType[];
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, KNOWLEDGE_INDEX_STAGE_ID]);

    const validatedFocusPaths: string[] = [];
    for (const fp of options.focusPaths ?? []) {
      validatedFocusPaths.push(normalizeAndValidateRelativePath(resolved.canonicalRoot, fp));
    }
    const cleanFocusSymbols = (options.focusSymbols ?? [])
      .map((s) => s.trim())
      .filter(Boolean);

    const svc = this.lifecycle.getKnowledgeService(resolved.canonicalRoot);
    const pack = await svc.buildProjectContext(options.query.trim(), {
      focusPaths: validatedFocusPaths,
      focusSymbols: cleanFocusSymbols,
      maxTokens: options.maxTokens ?? 4000,
      maxFiles: options.maxFiles,
      maxSymbols: options.maxSymbols,
      maxExcerpts: options.maxExcerpts,
      maxDocExcerpts: options.maxDocExcerpts,
      maxGraphDepth: options.maxGraphDepth,
      unitTypes: options.unitTypes,
      signal,
    });

    return {
      project: resolved.summary,
      focusPaths: validatedFocusPaths,
      focusSymbols: cleanFocusSymbols,
      contextPack: sanitizeContextPack(pack as unknown as Record<string, unknown>),
    };
  }

  public async getSymbolContext(
    options: {
      projectId?: string;
      symbolId: string;
      maxTokens?: number;
      maxExcerpts?: number;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [
      PROJECT_DISCOVERY_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      KNOWLEDGE_INDEX_STAGE_ID,
    ]);

    const cleanId = options.symbolId.trim();
    if (!cleanId) {
      throw new LocalApiError("INVALID_INPUT", "symbolId must be non-empty.");
    }

    const sym = await getSymbolById(resolved.canonicalRoot, cleanId);
    if (!sym) {
      throw new LocalApiError("EXCERPT_UNAVAILABLE", `Symbol '${cleanId}' was not found in index.`);
    }

    const pathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, [sym.fileId]);
    const declInfo = pathMap.get(sym.fileId);
    if (declInfo && isSensitivePath(declInfo.relativePath)) {
      throw new LocalApiError("ACCESS_DENIED", "Access to symbols inside sensitive paths is blocked.");
    }

    const graphSvc = this.lifecycle.getProjectGraph(resolved.canonicalRoot);
    const knowledgeSvc = this.lifecycle.getKnowledgeService(resolved.canonicalRoot);
    const [pack, relatedFiles] = await Promise.all([
      knowledgeSvc.getSymbolContext(sym.symbolId, {
        maxTokens: options.maxTokens ?? 3500,
        maxExcerpts: options.maxExcerpts ?? 6,
        signal,
      }),
      graphSvc.getFilesRelatedToSymbol(sym.symbolId, 20),
    ]);

    return {
      project: resolved.summary,
      symbol: summarizeSymbolRecord(sym, declInfo),
      relatedFiles: relatedFiles
        .filter((r) => !r.fileNode.relativePath || !isSensitivePath(r.fileNode.relativePath))
        .map((r) => ({
          relationKind: r.relationKind,
          fileId: r.fileNode.fileId,
          relativePath: r.fileNode.relativePath,
          language: r.fileNode.language,
          fileRole: r.fileNode.fileRole,
        })),
      contextPack: sanitizeContextPack(pack as unknown as Record<string, unknown>),
    };
  }

  public async findSymbols(options: {
    projectId?: string;
    query?: string;
    exact?: boolean;
    kind?: string;
    semanticRole?: string;
    exportedOnly?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, SYMBOL_INDEX_STAGE_ID]);

    const cleanQuery = options.query?.trim() ?? "";
    if (!cleanQuery && !options.kind && !options.semanticRole) {
      throw new LocalApiError(
        "INVALID_INPUT",
        "Provide at least one filter: query, kind, or semanticRole."
      );
    }

    const effectiveLimit = Math.max(1, Math.min(1000, options.limit ?? 25));
    const nativeLimit = Math.min(1000, effectiveLimit + 10);
    let records: StoredSymbolRecord[] = [];
    if (cleanQuery) {
      records = await findSymbolsByName(resolved.canonicalRoot, {
        name: cleanQuery,
        exact: options.exact ?? false,
        kind: options.kind,
        semanticRole: options.semanticRole,
        exportedOnly: options.exportedOnly ? true : undefined,
        limit: nativeLimit,
      });
    } else if (options.kind === "function") {
      const perKind = await Promise.all(
        (["function", "arrow_function", "method"] as const).map((k) =>
          listSymbolsByKind(resolved.canonicalRoot, {
            kind: k,
            semanticRole: options.semanticRole,
            exportedOnly: options.exportedOnly ? true : undefined,
            limit: nativeLimit,
            offset: 0,
          })
        )
      );
      records = perKind.flat().sort((a, b) => {
        if (a.isExported !== b.isExported) return a.isExported ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } else {
      records = await listSymbolsByKind(resolved.canonicalRoot, {
        kind: options.kind ?? "function",
        semanticRole: options.semanticRole,
        exportedOnly: options.exportedOnly ? true : undefined,
        limit: nativeLimit,
        offset: 0,
      });
    }

    const filtered = records.filter((rec) => {
      if (options.kind && !matchesSymbolKindFilter(rec.kind, options.kind)) return false;
      if (options.semanticRole && rec.semanticRole !== options.semanticRole) return false;
      if (options.exportedOnly && !rec.isExported) return false;
      return true;
    });

    const pathMap = await resolveFileIdRelativePathMap(
      resolved.canonicalRoot,
      filtered.map((r) => r.fileId)
    );

    const visible = filtered
      .filter((r) => {
        const info = pathMap.get(r.fileId);
        return !info || !isSensitivePath(info.relativePath);
      })
      .slice(0, effectiveLimit)
      .map((r) => summarizeSymbolRecord(r, pathMap.get(r.fileId)));

    let availableKinds: string[] | undefined;
    if (visible.length === 0 && options.kind && cleanQuery) {
      const unfiltered = await findSymbolsByName(resolved.canonicalRoot, {
        name: cleanQuery,
        exact: options.exact ?? false,
        semanticRole: options.semanticRole,
        exportedOnly: options.exportedOnly ? true : undefined,
        limit: 100,
      });
      const unfilteredPaths = await resolveFileIdRelativePathMap(
        resolved.canonicalRoot,
        unfiltered.map((r) => r.fileId)
      );
      const kindSet = new Set<string>();
      for (const r of unfiltered) {
        const info = unfilteredPaths.get(r.fileId);
        if (!info || !isSensitivePath(info.relativePath)) {
          kindSet.add(r.kind);
        }
      }
      availableKinds = Array.from(kindSet).sort();
    }

    return {
      project: resolved.summary,
      totalMatched: visible.length,
      matches: visible,
      ...(availableKinds ? { availableKinds } : {}),
    };
  }

  public async getFileContext(
    options: {
      projectId?: string;
      fileId?: number;
      relativePath?: string;
      maxTokens?: number;
      maxSymbols?: number;
      maxExcerpts?: number;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, KNOWLEDGE_INDEX_STAGE_ID]);

    const fileRec = await resolveTargetFile(resolved, {
      fileId: options.fileId,
      relativePath: options.relativePath,
    });
    if (isSensitivePath(fileRec.relativePath)) {
      throw new LocalApiError("ACCESS_DENIED", "Access to sensitive/secret file paths is blocked.");
    }

    const knowledgeSvc = this.lifecycle.getKnowledgeService(resolved.canonicalRoot);
    const [classifications, symbols, imports, exportsList, pack] = await Promise.all([
      getClassificationsByFileIds(resolved.canonicalRoot, [fileRec.fileId]).catch(() => []),
      getSymbolsByFileId(resolved.canonicalRoot, fileRec.fileId, {
        limit: options.maxSymbols ?? 40,
        offset: 0,
      }).catch(() => []),
      getImportsByFileId(resolved.canonicalRoot, fileRec.fileId, { limit: 60, offset: 0 }).catch(
        () => []
      ),
      getExportsByFileId(resolved.canonicalRoot, fileRec.fileId, { limit: 60, offset: 0 }).catch(
        () => []
      ),
      knowledgeSvc.getFileContext(fileRec.fileId, {
        maxTokens: options.maxTokens ?? 3500,
        maxSymbols: options.maxSymbols ?? 24,
        maxExcerpts: options.maxExcerpts ?? 4,
        signal,
      }),
    ]);

    const cls = classifications[0] ?? null;
    if (cls && isSensitivePath(fileRec.relativePath, cls.artifactKind)) {
      throw new LocalApiError(
        "ACCESS_DENIED",
        "Access to sensitive environment/credential configuration is blocked."
      );
    }

    return {
      project: resolved.summary,
      file: {
        fileId: fileRec.fileId,
        relativePath: fileRec.relativePath,
        sizeBytes: fileRec.sizeBytes,
        extension: fileRec.extension,
        classification: cls
          ? {
              language: cls.language,
              artifactKind: cls.artifactKind,
              fileRole: cls.fileRole,
              isTest: cls.isTest,
            }
          : null,
      },
      symbols: symbols.map((s) =>
        summarizeSymbolRecord(s, {
          relativePath: fileRec.relativePath,
          language: s.language,
          fileRole: cls?.fileRole ?? null,
        })
      ),
      imports: imports.map((imp) => ({
        sourceSpecifier: imp.sourceSpecifier,
        importKind: imp.importKind,
        importedName: imp.importedName,
        localName: imp.localName,
        isTypeOnly: imp.isTypeOnly,
        startLine: imp.startLine,
      })),
      exports: exportsList.map((exp) => ({
        exportedName: exp.exportedName,
        localName: exp.localName,
        exportKind: exp.exportKind,
        sourceSpecifier: exp.sourceSpecifier,
        isTypeOnly: exp.isTypeOnly,
        startLine: exp.startLine,
      })),
      contextPack: sanitizeContextPack(pack as unknown as Record<string, unknown>),
    };
  }

  public async getFileDependencies(options: {
    projectId?: string;
    fileId: number;
    includeTypeOnly?: boolean;
    includeUnresolved?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, DEPENDENCY_INDEX_STAGE_ID]);

    const fileRec = await resolveTargetFile(resolved, { fileId: options.fileId });
    const deps: StoredDependencyRecord[] = await getFileDependencies(
      resolved.canonicalRoot,
      fileRec.fileId,
      {
        includeTypeOnly: options.includeTypeOnly ?? true,
        limit: options.limit ?? 100,
        offset: 0,
      }
    );

    const filtered =
      options.includeUnresolved === false
        ? deps.filter((d) => d.resolutionStatus !== "unresolved")
        : deps;

    const targetIds = filtered
      .map((d) => d.targetFileId)
      .filter((id): id is number => id !== null && id > 0);
    const targetPathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, targetIds);

    return {
      project: resolved.summary,
      file: { fileId: fileRec.fileId, relativePath: fileRec.relativePath },
      totalCount: filtered.length,
      dependencies: filtered
        .filter((d) => {
          if (!d.targetFileId) return true;
          const info = targetPathMap.get(d.targetFileId);
          return !info || !isSensitivePath(info.relativePath);
        })
        .map((d) => ({
          dependencyId: d.dependencyId,
          sourceSpecifier: d.sourceSpecifier,
          dependencyKind: d.dependencyKind,
          resolutionStatus: d.resolutionStatus,
          isTypeOnly: d.isTypeOnly,
          importedName: d.importedName,
          localName: d.localName,
          targetFileId: d.targetFileId,
          targetRelativePath: d.targetFileId
            ? (targetPathMap.get(d.targetFileId)?.relativePath ?? null)
            : null,
          resolvedPackageName: d.resolvedPackageName,
          resolvedSubpath: d.resolvedSubpath,
          startLine: d.startLine,
          diagnostic: d.diagnostic,
        })),
    };
  }

  public async getFileDependents(options: {
    projectId?: string;
    fileId: number;
    includeTypeOnly?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [PROJECT_DISCOVERY_STAGE_ID, DEPENDENCY_INDEX_STAGE_ID]);

    const fileRec = await resolveTargetFile(resolved, { fileId: options.fileId });
    const dependents: StoredDependencyRecord[] = await getFileDependents(
      resolved.canonicalRoot,
      fileRec.fileId,
      {
        includeTypeOnly: options.includeTypeOnly ?? true,
        limit: options.limit ?? 100,
        offset: 0,
      }
    );

    const importerMap = await resolveFileIdRelativePathMap(
      resolved.canonicalRoot,
      dependents.map((d) => d.importerFileId)
    );

    const visible = dependents.filter((d) => {
      const info = importerMap.get(d.importerFileId);
      return !info || !isSensitivePath(info.relativePath);
    });

    return {
      project: resolved.summary,
      targetFile: { fileId: fileRec.fileId, relativePath: fileRec.relativePath },
      totalCount: visible.length,
      dependents: visible.map((d) => ({
        dependencyId: d.dependencyId,
        importerFileId: d.importerFileId,
        importerRelativePath: importerMap.get(d.importerFileId)?.relativePath ?? null,
        sourceSpecifier: d.sourceSpecifier,
        dependencyKind: d.dependencyKind,
        isTypeOnly: d.isTypeOnly,
        importedName: d.importedName,
        localName: d.localName,
        startLine: d.startLine,
      })),
    };
  }

  public async traceGraphPath(options: {
    projectId?: string;
    fromPath?: string;
    toPath?: string;
    fromSymbol?: string;
    toSymbol?: string;
    fromFileId?: number;
    toFileId?: number;
    fromNodeId?: string;
    toNodeId?: string;
    maxDepth?: number;
    direction?: "outgoing" | "both";
    edgeTypes?: Array<(typeof import("./skillTypes").GRAPH_EDGE_TYPES)[number]>;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [
      PROJECT_DISCOVERY_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      PROJECT_GRAPH_STAGE_ID,
    ]);

    const resolveSymbolEndpoint = async (rawSymbol: string, label: string): Promise<string> => {
      const cleanSym = rawSymbol.trim();
      let matches = await findSymbolsByName(resolved.canonicalRoot, {
        name: cleanSym,
        exact: true,
        limit: 10,
      });
      if (matches.length === 0) {
        matches = await findSymbolsByName(resolved.canonicalRoot, {
          name: cleanSym,
          exact: false,
          limit: 10,
        });
      }
      if (matches.length === 0) {
        throw new LocalApiError(
          "EXCERPT_UNAVAILABLE",
          `${label} symbol '${cleanSym}' was not found in index.`
        );
      }
      const preferred =
        matches.find((m) => m.isExported && m.name === cleanSym) ??
        matches.find((m) => m.isExported) ??
        matches[0]!;
      const pathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, [preferred.fileId]);
      const fileInfo = pathMap.get(preferred.fileId);
      if (fileInfo && isSensitivePath(fileInfo.relativePath)) {
        throw new LocalApiError("ACCESS_DENIED", `Access to ${label} sensitive symbol is blocked.`);
      }
      const symNode = await getGraphNode(resolved.canonicalRoot, makeSymbolNodeId(preferred.symbolId));
      return symNode ? symNode.nodeId : makeFileNodeId(preferred.fileId);
    };

    const resolveEndpoint = async (
      rawPath: string | undefined,
      rawFileId: number | undefined,
      rawNodeId: string | undefined,
      rawSymbol: string | undefined,
      label: string
    ): Promise<string> => {
      if (rawNodeId?.trim()) {
        const cleanNode = rawNodeId.trim();
        const gNode = await getGraphNode(resolved.canonicalRoot, cleanNode);
        if (!gNode) {
          throw new LocalApiError("EXCERPT_UNAVAILABLE", `${label} node '${cleanNode}' not found.`);
        }
        if (gNode.relativePath && isSensitivePath(gNode.relativePath)) {
          throw new LocalApiError("ACCESS_DENIED", `Access to ${label} sensitive node is blocked.`);
        }
        return gNode.nodeId;
      }
      if (rawFileId !== undefined) {
        const fileRec = await resolveTargetFile(resolved, { fileId: rawFileId });
        return makeFileNodeId(fileRec.fileId);
      }
      if (rawPath?.trim()) {
        const cleanRel = normalizeAndValidateRelativePath(resolved.canonicalRoot, rawPath);
        const fileRec = await getFileByPath(resolved.canonicalRoot, cleanRel);
        if (!fileRec) {
          throw new LocalApiError("EXCERPT_UNAVAILABLE", `${label} file '${cleanRel}' not indexed.`);
        }
        return makeFileNodeId(fileRec.fileId);
      }
      if (rawSymbol?.trim()) {
        return resolveSymbolEndpoint(rawSymbol, label);
      }
      throw new LocalApiError(
        "INVALID_INPUT",
        `Provide ${label}Path, ${label}Symbol, ${label}FileId, or ${label}NodeId.`
      );
    };

    const [fromNode, toNode] = await Promise.all([
      resolveEndpoint(options.fromPath, options.fromFileId, options.fromNodeId, options.fromSymbol, "from"),
      resolveEndpoint(options.toPath, options.toFileId, options.toNodeId, options.toSymbol, "to"),
    ]);

    const involvesSymbolNode = fromNode.startsWith("sym:") || toNode.startsWith("sym:");
    const graphSvc = this.lifecycle.getProjectGraph(resolved.canonicalRoot);
    const pathResult = await graphSvc.findPath({
      fromNodeId: fromNode,
      toNodeId: toNode,
      maxDepth: options.maxDepth ?? (involvesSymbolNode ? 5 : 4),
      direction: options.direction ?? (involvesSymbolNode ? "both" : "outgoing"),
      edgeTypes:
        options.edgeTypes ??
        (involvesSymbolNode
          ? [
              "imports_module",
              "reexports_module",
              "depends_on_package",
              "declares_symbol",
              "imports_symbol",
            ]
          : ["imports_module", "reexports_module", "depends_on_package"]),
      maxVisitedNodes: 500,
    });

    return {
      project: resolved.summary,
      found: pathResult.found,
      fromNodeId: pathResult.fromNodeId,
      toNodeId: pathResult.toNodeId,
      hopCount: pathResult.hopCount,
      visitedCount: pathResult.visitedCount,
      truncated: pathResult.truncated,
      durationMs: pathResult.durationMs,
      nodes: pathResult.nodes
        .filter((n) => !n.relativePath || !isSensitivePath(n.relativePath))
        .map((n) => ({
          nodeId: n.nodeId,
          nodeType: n.nodeType,
          entityId: n.entityId,
          label: n.label,
          relativePath: n.relativePath,
        })),
      edges: pathResult.edges.map((e) => ({
        edgeId: e.edgeId,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        edgeType: e.edgeType,
        sourceSpecifier: e.sourceSpecifier,
        startLine: e.startLine,
      })),
    };
  }

  public async getGraphNeighbors(options: {
    projectId?: string;
    symbol?: string;
    nodeId?: string;
    fileId?: number;
    relativePath?: string;
    direction?: "outgoing" | "incoming" | "both";
    depth?: number;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    assertProjectIndexReady(resolved, [
      PROJECT_DISCOVERY_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      PROJECT_GRAPH_STAGE_ID,
    ]);

    let rootNodeId: string | null = null;
    let resolvedSymbol: Record<string, unknown> | null = null;
    let declaringFileId: number | null = null;

    if (options.nodeId?.trim()) {
      const gNode = await getGraphNode(resolved.canonicalRoot, options.nodeId.trim());
      if (!gNode) {
        throw new LocalApiError("EXCERPT_UNAVAILABLE", `Graph node '${options.nodeId}' not found.`);
      }
      if (gNode.relativePath && isSensitivePath(gNode.relativePath)) {
        throw new LocalApiError("ACCESS_DENIED", "Access to sensitive graph node is blocked.");
      }
      rootNodeId = gNode.nodeId;
      declaringFileId = gNode.fileId;
    } else if (options.fileId !== undefined || options.relativePath?.trim()) {
      const fileRec = await resolveTargetFile(resolved, {
        fileId: options.fileId,
        relativePath: options.relativePath?.trim(),
      });
      rootNodeId = makeFileNodeId(fileRec.fileId);
      declaringFileId = fileRec.fileId;
    } else if (options.symbol?.trim()) {
      const cleanSym = options.symbol.trim();
      let matches = await findSymbolsByName(resolved.canonicalRoot, {
        name: cleanSym,
        exact: true,
        limit: 10,
      });
      if (matches.length === 0) {
        matches = await findSymbolsByName(resolved.canonicalRoot, {
          name: cleanSym,
          exact: false,
          limit: 10,
        });
      }
      if (matches.length === 0) {
        throw new LocalApiError("EXCERPT_UNAVAILABLE", `Symbol '${cleanSym}' was not found in index.`);
      }
      const primary =
        matches.find((m) => m.isExported && m.name === cleanSym) ??
        matches.find((m) => m.isExported) ??
        matches[0]!;
      const pathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, [primary.fileId]);
      const fileInfo = pathMap.get(primary.fileId);
      if (fileInfo && isSensitivePath(fileInfo.relativePath)) {
        throw new LocalApiError("ACCESS_DENIED", "Access to symbols inside sensitive paths is blocked.");
      }
      resolvedSymbol = summarizeSymbolRecord(primary, fileInfo);
      declaringFileId = primary.fileId;
      // Use declaring file node so Rust graph neighborhood returns file + module import/dependent edges cleanly
      rootNodeId = makeFileNodeId(primary.fileId);
    } else {
      throw new LocalApiError(
        "INVALID_INPUT",
        "Provide --symbol, --path, --file-id, or --node-id."
      );
    }

    const direction = options.direction ?? "outgoing";
    const depth = options.depth ?? 1;
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const graphSvc = this.lifecycle.getProjectGraph(resolved.canonicalRoot);

    const neighborhood = await graphSvc.getNeighborhood({
      rootNodeId,
      direction,
      depth,
      maxNodes: limit,
      maxEdges: Math.min(200, limit * 4),
    });

    const visibleNodes = neighborhood.nodes
      .filter((n) => !n.relativePath || !isSensitivePath(n.relativePath))
      .slice(0, limit)
      .map((n) => ({
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        entityId: n.entityId,
        label: n.label,
        relativePath: n.relativePath,
        language: n.language,
        fileRole: n.fileRole,
        symbolKind: n.symbolKind,
        semanticRole: n.semanticRole,
        isExported: n.isExported,
        packageName: n.packageName,
      }));

    const visibleNodeIds = new Set(visibleNodes.map((n) => n.nodeId));
    const visibleEdges = neighborhood.edges
      .filter(
        (e) =>
          visibleNodeIds.has(e.fromNodeId) &&
          (!e.toNodeId || visibleNodeIds.has(e.toNodeId))
      )
      .slice(0, 150)
      .map((e) => ({
        edgeId: e.edgeId,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        edgeType: e.edgeType,
        sourceSpecifier: e.sourceSpecifier,
        resolutionStatus: e.resolutionStatus,
        isTypeOnly: e.isTypeOnly,
        startLine: e.startLine,
      }));

    return {
      project: resolved.summary,
      rootNodeId,
      declaringFileId,
      symbol: resolvedSymbol,
      direction,
      depth,
      truncated: neighborhood.truncated,
      nodes: visibleNodes,
      edges: visibleEdges,
    };
  }

  public getRuntimeNetworkEvents(options: {
    projectId?: string;
    method?: string;
    status?: string;
    state?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Record<string, unknown> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = getRuntimeConnectionSummary(runtimeIds);
    const queried = queryRetainedRuntimeNetworkEvents(runtimeIds, {
      method: options.method,
      status: options.status,
      state: options.state,
      search: options.search,
      limit: options.limit,
      offset: options.offset,
    });

    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      totalMatched: queried.totalMatched,
      returnedCount: queried.returnedCount,
      limit: Math.max(1, Math.min(100, options.limit ?? 25)),
      offset: Math.max(0, options.offset ?? 0),
      items: queried.items,
    };
  }

  public getRuntimeConsoleEvents(options: {
    projectId?: string;
    level?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Record<string, unknown> {
    const resolved = resolveRegisteredProject(this.lifecycle, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = getRuntimeConnectionSummary(runtimeIds);
    const queried = queryRetainedRuntimeConsoleEvents(runtimeIds, {
      level: options.level,
      search: options.search,
      limit: options.limit,
      offset: options.offset,
    });

    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      totalMatched: queried.totalMatched,
      returnedCount: queried.returnedCount,
      limit: Math.max(1, Math.min(100, options.limit ?? 25)),
      offset: Math.max(0, options.offset ?? 0),
      items: queried.items,
    };
  }
}
