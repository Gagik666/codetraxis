import { focusedEvidence } from "./focusedInspection";
import type { InspectionFocus } from "./skillTypes";
import { randomUUID } from "node:crypto";
import { fitNavigationPage } from "./navigationBudget";
import { inspectTarget, previewContinuation, type DeferredEvidence } from "../utils/indexer/knowledge/evidenceContinuation";
import { EvidencePages, focusedByteLimit } from "./evidencePages";
import fs from "node:fs";
import path from "node:path";
import { assertSingleGraphSelector, normalizeGraphNodeId } from "./graphIdentifiers";
import { verifyRelationshipSites } from "../utils/indexer/knowledge/relationshipVerification";
import type {
  ContextEvidenceCoverage,
  ContextRelationshipEntry,
} from "../utils/indexer/knowledge/knowledgeTypes";
import {
  compactObligationsForEnvelope,
  computeTaskSufficiency,
} from "../utils/indexer/knowledge/evidenceObligations";
import { ContextSourceReadCache, readVerifiedRedactedExcerpt } from "../utils/indexer/knowledge/sourceExcerptReader";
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
  getParseResultsByFileIds,
  getStorageStats,
  getStorageWriteEpoch,
  getSymbolById,
  getSymbolsByFileId,
  isCoreAvailable,
  listFilesCursor,
  listSymbolsByKind,
  queryIncomingReferencesBySymbol,
  searchLiteralsPage,
  type KnowledgeUnitType,
  type GraphNode,
  type StoredDependencyRecord,
  type StoredFileRecord,
  type StoredSymbolRecord,
} from "../native/codetraxisCore";
import {
  makeFileNodeId,
  makeSymbolNodeId,
} from "../utils/indexer/graph/projectGraphQuery";
import {
  ADDITIONAL_SYMBOL_FILE_BONUS,
  deriveRelevantFiles,
  MAX_EXTRA_SYMBOL_BONUSES,
  MAX_RELEVANT_FILES,
  sanitizeSummaryText,
  SOURCE_EXCERPT_FILE_BONUS,
  type DerivedRelevantFile,
} from "../utils/indexer/knowledge/relevantFiles";
import {
  getProjectCallSiteCaptureMode,
  getRuntimeConnectionSummary,
  queryRetainedRuntimeConsoleEvents,
  queryRetainedRuntimeErrorEvents,
  queryRetainedRuntimeNetworkEvents,
  setProjectCallSiteCaptureMode,
  type CallSiteCaptureMode,
  type RetainedRuntimeMeta,
} from "../utils/agent/debugHub";
import { selectTaskAwareRuntimeEvidence } from "./runtimeContextSelector";
import { buildRuntimeGraphOverlay } from "./runtimeGraphOverlay";
import { ApproxCharTokenCounter } from "../utils/indexer/knowledge/tokenizer";
import { SourceSnapshotChangedError } from "../utils/indexer/knowledge/sourceExcerptReader";
import { ContextBudgetTooSmallError, selectBudgetedAgentEvidence } from "../utils/indexer/knowledge/budgetedEvidenceSelector";
import type {
  OpenProjectDescriptor,
  ProjectLifecycleController,
} from "../utils/indexer/projectLifecycle";
import type { ProjectPipelineStatus } from "../utils/indexer/stageTypes";
import { DEPENDENCY_INDEX_STAGE_ID } from "../utils/indexer/stages/dependencyIndexStage";
import { FILE_CLASSIFICATION_STAGE_ID } from "../utils/indexer/stages/fileClassificationStage";
import { KNOWLEDGE_INDEX_STAGE_ID } from "../utils/indexer/stages/knowledgeIndexStage";
import { PROJECT_DISCOVERY_STAGE_ID } from "../utils/indexer/stages/projectDiscoveryStage";
import { PROJECT_GRAPH_STAGE_ID } from "../utils/indexer/stages/projectGraphStage";
import { REFERENCE_INDEX_STAGE_ID } from "../utils/indexer/stages/referenceIndexStage";
import { SOURCE_PARSING_STAGE_ID } from "../utils/indexer/stages/sourceParsingStage";
import { SYMBOL_INDEX_STAGE_ID } from "../utils/indexer/stages/symbolIndexStage";
import { LITERAL_INDEX_STAGE_ID } from "../utils/indexer/stages/literalIndexStage";
import { isSensitivePath } from "../utils/security/secretRedactor";
import type { StructuredTaskRequest, TaskPlan } from "../utils/indexer/knowledge/taskPlanner";
import {
  classifyArtifactCategory,
  isExecutableSymbolRecord,
  rankRelationshipsForTask,
  SEMANTIC_EDGE_TYPE_SET,
} from "../utils/indexer/knowledge/semanticRanking";
import {
  isGenericIdentifierToken,
  isNumericOnlyToken,
} from "../utils/indexer/knowledge/tokenizer";
import { LocalApiError, type ProjectHealthSummary } from "./skillTypes";
import type {
  ContextQueryKernelHost,
  RuntimeEvidenceAccess,
} from "./contextQueryKernelHost";

export interface ResolvedProject {
  descriptor: OpenProjectDescriptor;
  canonicalRoot: string;
  projectId: string | null;
  pipelineStatus: ProjectPipelineStatus | null;
  summary: ProjectHealthSummary;
}

const VALID_PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CONTEXTPACK_REQUIRED_STAGES = [
  PROJECT_DISCOVERY_STAGE_ID,
  FILE_CLASSIFICATION_STAGE_ID,
  SOURCE_PARSING_STAGE_ID,
  SYMBOL_INDEX_STAGE_ID,
  LITERAL_INDEX_STAGE_ID,
  DEPENDENCY_INDEX_STAGE_ID,
  REFERENCE_INDEX_STAGE_ID,
  PROJECT_GRAPH_STAGE_ID,
  KNOWLEDGE_INDEX_STAGE_ID,
];
export function contextPackRequiredStages(resolved: ResolvedProject): string[] {
  return resolved.pipelineStatus?.stages[LITERAL_INDEX_STAGE_ID]
    ? [...CONTEXTPACK_REQUIRED_STAGES]
    : CONTEXTPACK_REQUIRED_STAGES.filter((stage) => stage !== LITERAL_INDEX_STAGE_ID);
}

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
  const staleStages = stageList
    .filter((s) => s.status === "stale" || s.publicationUncertain === true)
    .map((s) => s.stageId);
  const failedStages = stageList.filter((s) => s.status === "failed").map((s) => s.stageId);
  const runningOrQueued = stageList.some(
    (s) =>
      s.status === "running" ||
      s.status === "queued" ||
      s.status === "pending" ||
      s.transitioning === true
  );
  const completedCount = stageList.filter((s) => s.status === "completed").length;
  const knowledgeStage = pipelineStatus.stages[KNOWLEDGE_INDEX_STAGE_ID];
  const knowledgeCompleted =
    knowledgeStage?.status === "completed" &&
    knowledgeStage.transitioning !== true &&
    knowledgeStage.publicationUncertain !== true;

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
    ready: status === "ready",
    status,
    stale: staleStages.length > 0,
    staleStages,
    failedStages,
  };
}

export function resolveRegisteredProject(
  access: ContextQueryKernelHost | ProjectLifecycleController,
  requestedProjectId?: string
): ResolvedProject {
  const host: ContextQueryKernelHost = "binding" in access
    ? access
    : createLifecycleQueryHost(access);
  const openProjects = host.binding.listProjects();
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
      pipelineStatus = host.generation.getProjectPipelineStatus(selected.canonicalRoot);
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

const CANONICAL_STAGE_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  [PROJECT_DISCOVERY_STAGE_ID]: [],
  [FILE_CLASSIFICATION_STAGE_ID]: [PROJECT_DISCOVERY_STAGE_ID],
  [SOURCE_PARSING_STAGE_ID]: [PROJECT_DISCOVERY_STAGE_ID, FILE_CLASSIFICATION_STAGE_ID],
  [SYMBOL_INDEX_STAGE_ID]: [SOURCE_PARSING_STAGE_ID],
  [LITERAL_INDEX_STAGE_ID]: [SYMBOL_INDEX_STAGE_ID],
  [DEPENDENCY_INDEX_STAGE_ID]: [SYMBOL_INDEX_STAGE_ID],
  [REFERENCE_INDEX_STAGE_ID]: [DEPENDENCY_INDEX_STAGE_ID],
  [PROJECT_GRAPH_STAGE_ID]: [DEPENDENCY_INDEX_STAGE_ID, REFERENCE_INDEX_STAGE_ID],
  [KNOWLEDGE_INDEX_STAGE_ID]: [PROJECT_GRAPH_STAGE_ID],
};

function expandRequiredStageDependencies(
  pipelineStatus: ProjectPipelineStatus,
  requiredStages: readonly string[]
): { effectiveStages: string[]; edges: Array<{ stageId: string; depId: string }> } {
  const visited = new Set<string>();
  const ordered: string[] = [];
  const edges: Array<{ stageId: string; depId: string }> = [];

  const visit = (stageId: string, explicit: boolean) => {
    if (visited.has(stageId)) return;
    const diag = pipelineStatus.stages[stageId];
    if (!diag && !explicit) return;
    visited.add(stageId);

    const declaredDeps = diag?.dependencies;
    const deps =
      declaredDeps !== undefined
        ? declaredDeps
        : (CANONICAL_STAGE_DEPENDENCIES[stageId] ?? []).filter(
            (depId) => depId in pipelineStatus.stages
          );

    for (const depId of deps) {
      edges.push({ stageId, depId });
      visit(depId, declaredDeps !== undefined);
    }
    ordered.push(stageId);
  };

  for (const stageId of requiredStages) {
    visit(stageId, true);
  }
  return { effectiveStages: ordered, edges };
}

export function assertProjectIndexReady(
  resolved: ResolvedProject,
  requiredStages: string[] = [PROJECT_DISCOVERY_STAGE_ID]
): string {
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

  const { effectiveStages, edges } = expandRequiredStageDependencies(
    resolved.pipelineStatus,
    requiredStages
  );

  const missingOrUnbuilt: Array<{ stageId: string; status: string }> = [];
  for (const stageId of effectiveStages) {
    const diag = resolved.pipelineStatus.stages[stageId];
    if (!diag) {
      missingOrUnbuilt.push({ stageId, status: "unregistered" });
      continue;
    }
    if (diag.publicationUncertain === true) {
      missingOrUnbuilt.push({ stageId, status: "publication_uncertain" });
      continue;
    }
    if (diag.transitioning === true) {
      missingOrUnbuilt.push({ stageId, status: "transitioning" });
      continue;
    }
    if (diag.status !== "completed" || diag.outputRevision <= 0) {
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

  // Validate DAG revision coherence: an unaffected stage may legitimately retain an
  // older outputRevision < currentRevision, but a downstream stage must never lag behind
  // an upstream prerequisite that has already published a newer outputRevision.
  const incoherentEdges: Array<{
    stageId: string;
    outputRevision: number;
    dependencyStageId: string;
    dependencyOutputRevision: number;
  }> = [];
  for (const { stageId, depId } of edges) {
    const diag = resolved.pipelineStatus.stages[stageId];
    const depDiag = resolved.pipelineStatus.stages[depId];
    if (diag && depDiag && depDiag.outputRevision > diag.outputRevision) {
      incoherentEdges.push({
        stageId,
        outputRevision: diag.outputRevision,
        dependencyStageId: depId,
        dependencyOutputRevision: depDiag.outputRevision,
      });
    }
  }

  if (incoherentEdges.length > 0) {
    throw new LocalApiError(
      "PROJECT_INDEX_NOT_READY",
      `Required project index stages are out of revision coherence: ${incoherentEdges
        .map(
          (e) =>
            `${e.stageId}(rev ${e.outputRevision}) < ${e.dependencyStageId}(rev ${e.dependencyOutputRevision})`
        )
        .join(", ")}.`,
      {
        retryable: true,
        details: { project: resolved.summary, incoherentEdges },
      }
    );
  }

  const storageWriteEpoch = getStorageWriteEpoch(resolved.canonicalRoot);
  if (storageWriteEpoch === null) {
    throw new LocalApiError("PROJECT_INDEX_NOT_READY", "Storage write epoch unavailable. Check the loaded native addon.", { retryable: true });
  }
  if (storageWriteEpoch !== null && storageWriteEpoch % 2 !== 0) {
    throw new LocalApiError(
      "PROJECT_INDEX_NOT_READY",
      "Project index write commit is currently in progress.",
      {
        retryable: true,
        details: { project: resolved.summary, storageWriteEpoch },
      }
    );
  }

  return JSON.stringify({
    currentRevision: resolved.pipelineStatus.currentRevision,
    storageWriteEpoch,
    stages: effectiveStages.map((stageId) => {
      const diag = resolved.pipelineStatus!.stages[stageId]!;
      return {
        stageId,
        version: diag.version,
        inputRevision: diag.inputRevision,
        inputFingerprint: diag.inputFingerprint,
        outputRevision: diag.outputRevision,
      };
    }),
  });
}

function readLiveProjectConsistency(
  host: ContextQueryKernelHost,
  resolved: ResolvedProject,
  requiredStages: string[]
): string {
  let pipelineStatus: ProjectPipelineStatus | null = null;
  try {
    pipelineStatus = host.generation.getProjectPipelineStatus(resolved.canonicalRoot);
  } catch {
    pipelineStatus = null;
  }
  return assertProjectIndexReady(
    {
      ...resolved,
      pipelineStatus,
      summary: buildProjectHealthSummary(resolved.descriptor, pipelineStatus),
    },
    requiredStages
  );
}

function assertConsistencyUnchanged(
  host: ContextQueryKernelHost,
  resolved: ResolvedProject,
  requiredStages: string[],
  before: string,
  operation: string
): void {
  const after = readLiveProjectConsistency(host, resolved, requiredStages);
  if (after !== before) {
    throw new LocalApiError(
      "PROJECT_INDEX_NOT_READY",
      `Project index changed while ${operation} was being assembled.`,
      { retryable: true, details: { projectId: resolved.projectId, consistencyBefore: before, consistencyAfter: after } }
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

export {
  ADDITIONAL_SYMBOL_FILE_BONUS,
  deriveRelevantFiles,
  MAX_EXTRA_SYMBOL_BONUSES,
  MAX_RELEVANT_FILES,
  SOURCE_EXCERPT_FILE_BONUS,
  type DerivedRelevantFile,
};

function sanitizeContextPack(rawPack: Record<string, unknown>) {
  const pack = rawPack as {
    schemaVersion?: number;
    projectId?: string;
    originalQuery?: string;
    taskPlan?: Record<string, unknown>;
    taskPlanExecution?: Record<string, unknown>;
    projectIndexRevision?: number;
    graphRevision?: number;
    tokenBudget?: number;
    estimatedTokenCount?: number;
    tokenEstimator?: Record<string, unknown>;
    relevantFiles?: DerivedRelevantFile[];
    units?: Array<Record<string, unknown>>;
    relationships?: Array<Record<string, unknown>>;
    graphEvidence?: Array<Record<string, unknown>>;
    graphEvidenceDroppedCounts?: Record<string, number>;
    tokenBreakdown?: Record<string, unknown>;
    agentVisiblePayloadEstimate?: Record<string, unknown>;
    budgetSelection?: Record<string, unknown>;
    excerpts?: Array<Record<string, unknown>>;
    citations?: Array<Record<string, unknown>>;
    omittedItems?: Array<Record<string, unknown>>;
    warnings?: string[];
    truncationMetadata?: Record<string, unknown>;
    evidenceCoverage?: Record<string, unknown>;
    structuralSlices?: Array<Record<string, unknown>>;
    structuralSliceCoverage?: Record<string, unknown>;
    structuralSliceMetrics?: Record<string, unknown>;
    frameworkEvidence?: Record<string, unknown>;
    frameworkEvidenceAdapters?: Array<Record<string, unknown>>;
    suggestedNextQuery?: Record<string, unknown>;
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
    associatedSymbolIds: e.associatedSymbolIds,
    evidenceProvenance: e.evidenceProvenance,
    text: e.text,
    estimatedTokens: e.estimatedTokens,
    sourceFingerprint: e.sourceFingerprint,
    stale: e.stale,
    redaction: e.redaction,
  }));

  const relevantFiles = Array.isArray(pack.relevantFiles)
    ? pack.relevantFiles
        .filter((f) => f && typeof f.relativePath === "string" && !isSensitivePath(f.relativePath))
        .slice(0, MAX_RELEVANT_FILES)
    : deriveRelevantFiles(
        units,
        units.filter((u) => u.unitType === "symbol"),
        excerpts,
        MAX_RELEVANT_FILES
      );

  return {
    schemaVersion: pack.schemaVersion,
    projectId: pack.projectId,
    originalQuery: pack.originalQuery,
    taskPlan: pack.taskPlan,
    taskPlanExecution: pack.taskPlanExecution,
    projectIndexRevision: pack.projectIndexRevision,
    graphRevision: pack.graphRevision,
    tokenBudget: pack.tokenBudget,
    estimatedTokenCount: pack.estimatedTokenCount,
    tokenEstimator: pack.tokenEstimator,
    relevantFiles,
    units,
    relationships: (pack.relationships ?? []).map((r) => ({
      edgeId: r.edgeId,
      fromNodeId: r.fromNodeId,
      toNodeId: r.toNodeId,
      edgeType: r.edgeType,
      sourceRecordId: r.sourceRecordId,
      sourceSpecifier: r.sourceSpecifier,
      resolutionStatus: r.resolutionStatus,
      diagnostic: r.diagnostic,
      ...(r.verifiedSite ? {verifiedSite: r.verifiedSite} : {}),
    })),
    excerpts,
    citations: (pack.citations ?? []).map((c) => ({
      citationId: c.citationId,
      entityType: c.entityType,
      entityId: c.entityId,
      relativePath: c.relativePath,
      fileId: c.fileId,
      startLine: c.startLine,
      endLine: c.endLine,
      sourceFingerprint: c.sourceFingerprint,
    })),
    omittedItems: pack.omittedItems ?? [],
    warnings: pack.warnings ?? [],
    truncationMetadata: pack.truncationMetadata,
    evidenceCoverage: pack.evidenceCoverage,
    structuralSlices: pack.structuralSlices,
    structuralSliceCoverage: pack.structuralSliceCoverage,
    structuralSliceMetrics: pack.structuralSliceMetrics,
    frameworkEvidence: pack.frameworkEvidence,
    frameworkEvidenceAdapters: pack.frameworkEvidenceAdapters,
    suggestedNextQuery: pack.suggestedNextQuery,
    redactionSummary: pack.redactionSummary,
    cacheHit: pack.cacheHit,
    durationMs: pack.durationMs,
    ...(pack.graphEvidence !== undefined ? { graphEvidence: pack.graphEvidence } : {}),
    ...(pack.graphEvidenceDroppedCounts !== undefined
      ? { graphEvidenceDroppedCounts: pack.graphEvidenceDroppedCounts }
      : {}),
    ...(pack.tokenBreakdown !== undefined ? { tokenBreakdown: pack.tokenBreakdown } : {}),
    ...(pack.agentVisiblePayloadEstimate !== undefined
      ? { agentVisiblePayloadEstimate: pack.agentVisiblePayloadEstimate }
      : {}),
    ...(pack.budgetSelection !== undefined ? { budgetSelection: pack.budgetSelection } : {}),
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
  if (!uniqueIds.length) return out;
  const classifications = await getClassificationsByFileIds(canonicalRoot, uniqueIds);
  const clsById = new Map(classifications.map((row) => [row.fileId, row]));

  await Promise.all(
    uniqueIds.map(async (fid) => {
      const rows = await listFilesCursor(canonicalRoot, { afterFileId: fid - 1, limit: 1 });
      const fileRec = rows[0];
      if (!fileRec || fileRec.fileId !== fid) return;
      const cls = clsById.get(fid);
      if (!isSensitivePath(fileRec.relativePath, cls?.artifactKind)) {
        out.set(fid, {
          relativePath: fileRec.relativePath,
          language: cls?.language ?? null,
          fileRole: cls?.fileRole ?? null,
        });
      }
    })
  );

  return out;
}

async function visibleGraphNodes(root: string, nodes: GraphNode[]): Promise<GraphNode[]> {
  const ids = [...new Set(nodes.flatMap(node => node.fileId == null ? [] : [node.fileId]))];
  const rows = ids.length ? await getClassificationsByFileIds(root, ids) : [];
  const kinds = new Map(rows.map(row => [row.fileId, row.artifactKind]));
  return nodes.filter(node => node.relativePath
    ? !isSensitivePath(node.relativePath, node.fileId == null ? undefined : kinds.get(node.fileId))
    : node.fileId == null);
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
    const rows = await listFilesCursor(resolved.canonicalRoot, {
      afterFileId: args.fileId - 1,
      limit: 1,
    });
    const fileRec = rows[0];
    if (!fileRec || fileRec.fileId !== args.fileId) {
      throw new LocalApiError("EXCERPT_UNAVAILABLE", `Indexed file id '${args.fileId}' was not found.`);
    }
    normalizeAndValidateRelativePath(resolved.canonicalRoot, fileRec.relativePath);
    return fileRec;
  }

  throw new LocalApiError("INVALID_INPUT", "Either relativePath or fileId must be provided.");
}

export class ContextQueryKernel {
  private readonly evidencePages = new EvidencePages();

  public async continueEvidence(options: { projectId: string; cursor: string; maxTokens?: number }, signal?: AbortSignal) {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const stages = contextPackRequiredStages(resolved);
    const before = assertProjectIndexReady(resolved, stages);
    const page = await this.evidencePages.read(options.cursor, options.projectId, before, resolved.canonicalRoot,
      options.maxTokens ?? 3500, signal, resolved.summary);
    assertConsistencyUnchanged(this.host, resolved, stages, before, "Continuation");
    return {project: resolved.summary, ...page};
  }

  constructor(private readonly host: ContextQueryKernelHost) {}

  private requireRuntime(): RuntimeEvidenceAccess {
    if (!this.host.runtime) {
      throw new LocalApiError(
        "RUNTIME_UNAVAILABLE",
        "Live runtime evidence is unavailable for this query host.",
        { retryable: false }
      );
    }
    return this.host.runtime;
  }

  public async getStatus(projectId?: string): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.host, projectId);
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
              ready: diag.status === "completed" && diag.outputRevision > 0,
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

    const indexingSnapshot = this.host.generation.getProjectIndexingSnapshot(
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      KNOWLEDGE_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);
    const svc = this.host.index.getKnowledgeService(resolved.canonicalRoot);
    const pack = await svc.getProjectOverview({
      maxTokens: options.maxTokens ?? 2500,
      signal,
    });
    const response = {
      project: resolved.summary,
      overview: sanitizeContextPack(pack as unknown as Record<string, unknown>),
    };
    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Knowledge overview");
    return response;
  }

  public async searchKnowledge(
    options: {
      projectId?: string;
      query: string;
      task?: StructuredTaskRequest;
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      KNOWLEDGE_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);
    const svc = this.host.index.getKnowledgeService(resolved.canonicalRoot);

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

    const response = {
      project: resolved.summary,
      originalQuery: result.originalQuery,
      normalizedQuery: result.normalizedQuery,
      fts5Enabled: result.fts5Enabled,
      totalCandidates: result.totalCandidates,
      totalCandidatesIsExact: result.totalCandidatesIsExact,
      returnedCandidates: bounded.length,
      hasMore: result.hasMore || candidates.length > bounded.length,
      truncated: result.truncated || candidates.length > bounded.length,
      truncationReason:
        result.truncationReason ??
        (candidates.length > bounded.length ? "requested_output_limit" : undefined),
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
    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Knowledge search");
    return response;
  }

  private async buildVerifiedSanitizedContext(
    options: Parameters<ContextQueryKernel["buildContext"]>[0],
    signal?: AbortSignal
  ) {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const consistencyStages = contextPackRequiredStages(resolved);
    const consistencyBefore = assertProjectIndexReady(resolved, consistencyStages);

    const validatedFocusPaths: string[] = [];
    for (const fp of options.focusPaths ?? []) {
      validatedFocusPaths.push(normalizeAndValidateRelativePath(resolved.canonicalRoot, fp));
    }
    const cleanFocusSymbols = (options.focusSymbols ?? [])
      .map((s) => s.trim())
      .filter(Boolean);
    const runtimeRequested = options.includeRuntime === true || options.task?.includeRuntime === true;
    const runtime = runtimeRequested ? this.requireRuntime() : undefined;
    const validatedTask = options.task
      ? {
          ...options.task,
          includePaths: options.task.includePaths?.map((value) =>
            normalizeAndValidateRelativePath(resolved.canonicalRoot, value)
          ),
          excludePaths: options.task.excludePaths?.map((value) =>
            normalizeAndValidateRelativePath(resolved.canonicalRoot, value)
          ),
          targets: options.task.targets?.map((target) =>
            target.kind === "file"
              ? { ...target, value: normalizeAndValidateRelativePath(resolved.canonicalRoot, target.value) }
              : target
          ),
          includeRuntime: runtimeRequested,
        }
      : runtimeRequested
        ? { includeRuntime: true }
        : undefined;

    const effectiveMaxTokens = options.maxTokens ?? 4000;
    const svc = this.host.index.getKnowledgeService(resolved.canonicalRoot);
    let pack;
    try {
      pack = await svc.buildProjectContext(options.query.trim(), {
        task: validatedTask,
        focusPaths: validatedFocusPaths,
        focusSymbols: cleanFocusSymbols,
        maxTokens: effectiveMaxTokens,
        maxFiles: options.maxFiles,
        maxSymbols: options.maxSymbols,
        maxExcerpts: options.maxExcerpts,
        maxDocExcerpts: options.maxDocExcerpts,
        maxGraphDepth: options.maxGraphDepth,
        unitTypes: options.unitTypes,
        deferTokenBudget: true,
        signal,
      });
    } catch (error) {
      if (error instanceof SourceSnapshotChangedError) {
        throw new LocalApiError(
          "SOURCE_SNAPSHOT_CHANGED",
          "Source files changed while ContextPack evidence was being assembled.",
          {
            retryable: true,
            details: { relativePaths: error.relativePaths },
          }
        );
      }
      throw error;
    }

    const sanitizedPack = sanitizeContextPack(pack as unknown as Record<string, unknown>);
    return {
      resolved,
      consistencyStages,
      consistencyBefore,
      validatedFocusPaths,
      cleanFocusSymbols,
      runtimeRequested,
      runtime,
      effectiveMaxTokens,
      rawPack: pack,
      sanitizedPack,
    };
  }

  public async buildContext(
    options: {
      projectId?: string;
      query: string;
      task?: StructuredTaskRequest;
      focusPaths?: string[];
      focusSymbols?: string[];
      maxTokens?: number;
      maxFiles?: number;
      maxSymbols?: number;
      maxExcerpts?: number;
      maxDocExcerpts?: number;
      maxGraphDepth?: number;
      unitTypes?: KnowledgeUnitType[];
      includeRuntime?: boolean;
      correlateRuntime?: boolean;
      runtimeStreamId?: string;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const {
      resolved,
      consistencyStages,
      consistencyBefore,
      validatedFocusPaths,
      cleanFocusSymbols,
      runtimeRequested,
      runtime,
      effectiveMaxTokens,
      rawPack: pack,
      sanitizedPack,
    } = await this.buildVerifiedSanitizedContext(options, signal);
    let runtimeEvidence: ReturnType<typeof selectTaskAwareRuntimeEvidence> | undefined;
    if (runtimeRequested) {
      const runtimeIds = [
        resolved.descriptor.runtimeProjectId,
        resolved.descriptor.projectId,
        resolved.projectId,
      ].filter((id): id is string => Boolean(id && id.trim()));
      runtimeEvidence = selectTaskAwareRuntimeEvidence({
        runtimeIds,
        query: options.query.trim(),
        staticPack: pack,
        maxTokens: effectiveMaxTokens,
        streamId: options.runtimeStreamId,
        preferCorrelatable: options.correlateRuntime === true,
        runtime,
      });
      if (runtimeEvidence && options.correlateRuntime === true && runtimeEvidence.items.length > 0) {
        const lookup = await this.loadFileLookup(resolved.canonicalRoot);
        const rawErrs = runtime!.queryErrors(runtimeIds, { streamId: options.runtimeStreamId, limit: 100 });
        const rawNets = runtime!.queryNetwork(runtimeIds, { streamId: options.runtimeStreamId, limit: 100 });
        const stackByEventId = new Map<string, string>();
        const metaByEventId = new Map<string, RetainedRuntimeMeta>();
        for (const r of rawErrs.items) {
          const e = r.error as Record<string, unknown> | undefined;
          if (typeof r.id === "string") {
            if (e && typeof e.stack === "string") stackByEventId.set(r.id, e.stack);
            if (r.runtimeMeta && typeof r.runtimeMeta === "object") {
              metaByEventId.set(r.id, r.runtimeMeta as RetainedRuntimeMeta);
            }
          }
        }
        for (const r of rawNets.items) {
          if (typeof r.id === "string") {
            if (typeof r.callSiteStack === "string") stackByEventId.set(r.id, r.callSiteStack);
            if (r.runtimeMeta && typeof r.runtimeMeta === "object") {
              metaByEventId.set(r.id, r.runtimeMeta as RetainedRuntimeMeta);
            }
          }
        }
        const counter = new ApproxCharTokenCounter();
        let usedTokens = runtimeEvidence.estimatedTokens;
        const enrichedItems = [];
        for (const item of runtimeEvidence.items) {
          const overlay = await buildRuntimeGraphOverlay({
            stack: stackByEventId.get(item.eventId) ?? item.stackPreview ?? null,
            canonicalRoot: resolved.canonicalRoot,
            fileIdByPath: lookup.fileIdByPath,
            knownRelativePaths: lookup.knownRelativePaths,
            runtimeMeta: metaByEventId.get(item.eventId) ?? null,
          });
          const withFull = { ...item, ...overlay };
          const fullDelta = counter.countTokens(JSON.stringify(withFull)) - counter.countTokens(JSON.stringify(item));
          if (usedTokens + fullDelta <= runtimeEvidence.budgetTokens) {
            usedTokens += Math.max(0, fullDelta);
            enrichedItems.push(withFull);
          } else {
            const withCompact = { ...item, overlayRelation: overlay.overlayRelation, correlation: overlay.correlation };
            const compactDelta = counter.countTokens(JSON.stringify(withCompact)) - counter.countTokens(JSON.stringify(item));
            if (usedTokens + compactDelta <= runtimeEvidence.budgetTokens) {
              usedTokens += Math.max(0, compactDelta);
              enrichedItems.push(withCompact);
            } else {
              enrichedItems.push(item);
            }
          }
        }
        runtimeEvidence = {
          ...runtimeEvidence,
          items: enrichedItems,
          estimatedTokens: usedTokens,
        };
      }
    }

    const taskExecution = sanitizedPack.taskPlanExecution as { lanes?:Array<{lane:string;status:string;calls:number;reason?:string}>;facets?:Array<{facet:string;status:string;reason?:string}>;totalCalls?:number } | undefined;
    const runtimeLane = taskExecution?.lanes?.find((lane) => lane.lane === "runtime");
    if (runtimeLane && runtimeRequested) {
      runtimeLane.status = runtimeEvidence ? "executed" : "skipped";
      runtimeLane.calls = 1;
      runtimeLane.reason = runtimeEvidence ? undefined : "runtime_evidence_unavailable";
      taskExecution!.totalCalls = (taskExecution!.totalCalls ?? 0) + 1;
      const runtimeFacet = taskExecution?.facets?.find((facet) => facet.facet === "runtime_evidence");
      if (runtimeFacet) {
        runtimeFacet.status = runtimeEvidence ? "attempted" : "not_attempted";
        runtimeFacet.reason = runtimeEvidence ? undefined : "runtime_evidence_unavailable";
      }
    }

    const consistencyAfter = readLiveProjectConsistency(
      this.host,
      resolved,
      consistencyStages
    );
    if (consistencyAfter !== consistencyBefore) {
      throw new LocalApiError(
        "PROJECT_INDEX_NOT_READY",
        "Project index changed while ContextPack evidence was being assembled.",
        {
          retryable: true,
          details: {
            projectId: resolved.projectId,
            consistencyBefore,
            consistencyAfter,
          },
        }
      );
    }

    let agentVisibleContextPack: Record<string, unknown> = {
      ...sanitizedPack,
      ...(runtimeEvidence ? { runtimeEvidence } : {}),
    };
    if (runtimeRequested && agentVisibleContextPack.evidenceCoverage && typeof agentVisibleContextPack.evidenceCoverage === "object") {
      const cov = structuredClone(agentVisibleContextPack.evidenceCoverage as ContextEvidenceCoverage);
      if (Array.isArray(cov.obligations)) {
        const runtimeItems = (runtimeEvidence?.items ?? []).filter(
          (item) => item.provenance === "runtime_observed"
        );
        for (const ob of cov.obligations) {
          if (ob.kind !== "runtime_observation") continue;
          if (runtimeItems.length > 0) {
            ob.status = "satisfied";
            ob.verification = "verified";
            ob.enumeration = "partial";
            ob.delivery = "delivered";
            ob.counts = {
              discovered: runtimeEvidence
                ? runtimeEvidence.selectedCount + runtimeEvidence.omittedCount
                : runtimeItems.length,
              verified: runtimeItems.length,
              delivered: runtimeItems.length,
              deferred: 0,
            };
            ob.evidenceIds = runtimeItems.map((item) => `runtime:${item.eventId}`);
            ob.reasons = [];
          } else {
            ob.status = "unsupported";
            ob.verification = "unsupported";
            ob.enumeration = "unsupported";
            ob.delivery = "none";
            ob.counts = { discovered: 0, verified: 0, delivered: 0, deferred: 0 };
            ob.evidenceIds = [];
            ob.reasons = ["runtime_not_observed"];
          }
        }
        cov.sufficiency = computeTaskSufficiency(cov.obligations);
        cov.status =
          cov.sufficiency.status === "sufficient" && cov.sufficiency.exhaustive
            ? "complete"
            : "partial";
        agentVisibleContextPack.evidenceCoverage = cov;
      }
    }
    const payloadCounter = new ApproxCharTokenCounter();
    try {
      const cursor = !runtimeRequested ? randomUUID() : undefined;
      const selection = selectBudgetedAgentEvidence(
        agentVisibleContextPack,
        effectiveMaxTokens,
        payloadCounter,
        signal,
        "estimated",
        cursor,
        {
          pageProject: resolved.projectId ? {projectId: resolved.projectId, summary: resolved.summary} : undefined,
          responseWrapper: (contextPack) => ({
            apiVersion: 1,
            project: resolved.summary,
            focusPaths: validatedFocusPaths,
            focusSymbols: cleanFocusSymbols,
            contextPack,
          }),
        }
      );
      agentVisibleContextPack = selection.pack;
      if (cursor && resolved.projectId && selection.deferred.length) {
        this.evidencePages.remember(cursor, resolved.projectId, consistencyBefore, selection.deferred);
      }
    } catch (error) {
      if (error instanceof ContextBudgetTooSmallError) {
        throw new LocalApiError(
          "BUDGET_EXCEEDED",
          error.message,
          {
            retryable: false,
            details: {
              requestedTokens: error.requestedTokens,
              minimumTokens: error.minimumTokens,
              largestEnvelopeFields: error.largestEnvelopeFields,
              reason: "context_budget_too_small",
            },
          }
        );
      }
      throw error;
    }

    return {
      project: resolved.summary,
      focusPaths: validatedFocusPaths,
      focusSymbols: cleanFocusSymbols,
      contextPack: agentVisibleContextPack,
    };
  }

  public async navigate(options: Parameters<ContextQueryKernel["buildContext"]>[0], signal?: AbortSignal) {
    const navMaxTokens = Math.min(options.maxTokens ?? 3_500, 4_000);
    const navMaxSymbols = Math.min(options.maxSymbols ?? 10, 12);
    const navMaxFiles = Math.min(options.maxFiles ?? 8, 8);
    const navMaxExcerpts = Math.min(options.maxExcerpts ?? 2, 3);
    const {
      resolved,
      consistencyStages,
      consistencyBefore,
      rawPack,
      sanitizedPack: pack,
    } = await this.buildVerifiedSanitizedContext({
      ...options,
      maxTokens: navMaxTokens,
      maxSymbols: navMaxSymbols,
      maxFiles: navMaxFiles,
      maxExcerpts: navMaxExcerpts,
      includeRuntime: false,
      task: options.task ? { ...options.task, includeRuntime: false } : undefined,
    }, signal);

    const consistencyAfter = readLiveProjectConsistency(
      this.host,
      resolved,
      consistencyStages
    );
    if (consistencyAfter !== consistencyBefore) {
      throw new LocalApiError(
        "PROJECT_INDEX_NOT_READY",
        "Project index changed while Navigate evidence was being assembled.",
        {
          retryable: true,
          details: {
            projectId: resolved.projectId,
            consistencyBefore,
            consistencyAfter,
          },
        }
      );
    }

    const taskPlan = pack.taskPlan as TaskPlan | undefined;
    const isNlTask = Boolean(taskPlan?.decomposition?.isNaturalLanguageTask);
    const requestedRelationships = taskPlan?.decomposition?.relationships ?? [];
    const files = (pack.relevantFiles ?? []).slice(0, navMaxFiles).map(file => ({...file}));
    const topFileSet = new Set(files.map((f) => f.relativePath));
    const topFiveFileSet = new Set(files.slice(0, 5).map((f) => f.relativePath));

    // Build symbol metadata lookup from verified rawPack units for entry-point suitability scoring
    const metaBySymbolId = new Map<string, Record<string, unknown>>();
    for (const u of rawPack.units ?? []) {
      if (u.entityType === "symbol" && u.metadata && typeof u.metadata === "object") {
        metaBySymbolId.set(u.entityId, u.metadata);
      }
    }

    const rawSymbols = pack.units
      .filter((unit) => unit.entityType === "symbol")
      .slice(0, navMaxSymbols)
      .map((unit) => ({
        symbolId: String(unit.entityId),
        fileId: typeof unit.fileId === "number" ? unit.fileId : null,
        name: String(unit.title),
        relativePath: typeof unit.relativePath === "string" ? unit.relativePath : null,
        lineRange: unit.lineRange ?? null,
        relevanceReasons: Array.isArray(unit.relevanceReasons)
          ? unit.relevanceReasons.map((r) => String(r))
          : [],
        _relevanceScore: typeof unit.relevanceScore === "number" ? unit.relevanceScore : 0,
      }));

    // Rank semantic relationships FIRST using task-relevant nodes so containment edges don't crowd Navigate
    const relevantNodeIds = new Set<string>();
    for (const f of files) {
      if (typeof f.fileId === "number") relevantNodeIds.add(`file:${f.fileId}`);
    }
    for (const s of rawSymbols) {
      relevantNodeIds.add(`sym:${s.symbolId}`);
      if (s.fileId !== null) relevantNodeIds.add(`file:${s.fileId}`);
    }
    // Evidence the Phase E.2 obligation model bound to REQUIRED obligations. Navigate never sheds
    // these before unrelated evidence, and ranks them first within its fixed list caps.
    const protectedEvidence = new Set<string>();
    for (const ob of Array.isArray(rawPack.evidenceCoverage?.obligations) ? rawPack.evidenceCoverage!.obligations : []) {
      if (ob.priority !== "required" || ob.verification !== "verified") continue;
      for (const key of ob.evidenceIds ?? []) protectedEvidence.add(key);
    }
    const excerptIdByRangeKey = new Map<string, string>();
    for (const excerpt of pack.excerpts) {
      if (
        !excerpt.stale &&
        typeof excerpt.sourceFingerprint === "string" &&
        excerpt.sourceFingerprint.length > 0 &&
        typeof excerpt.excerptId === "string" &&
        excerpt.excerptId
      ) {
        const key = `${Number(excerpt.fileId)}:${Number(excerpt.startLine)}:${Number(excerpt.endLine)}:${excerpt.sourceFingerprint}`;
        if (!excerptIdByRangeKey.has(key)) excerptIdByRangeKey.set(key, `excerpt:${excerpt.excerptId}`);
      }
    }
    const rankedRelationships = rankRelationshipsForTask(
      rawPack.relationships,
      relevantNodeIds,
      requestedRelationships,
      { allowContainmentFallback: true, maxContainmentFallback: 2 }
    );

    const semanticNodeIds = new Set<string>();
    for (const edge of rankedRelationships.slice(0, 12)) {
      if (SEMANTIC_EDGE_TYPE_SET.has(edge.edgeType)) {
        semanticNodeIds.add(edge.fromNodeId);
        if (edge.toNodeId) semanticNodeIds.add(edge.toNodeId);
      }
    }

    const rawSourceRanges = pack.excerpts
      .filter(
        (excerpt) =>
          !excerpt.stale &&
          typeof excerpt.sourceFingerprint === "string" &&
          excerpt.sourceFingerprint.length > 0
      )
      .map((excerpt) => ({
        fileId: Number(excerpt.fileId),
        relativePath: String(excerpt.relativePath),
        startLine: Number(excerpt.startLine),
        endLine: Number(excerpt.endLine),
        symbolIds: Array.isArray(excerpt.associatedSymbolIds)
          ? excerpt.associatedSymbolIds.map((id) => String(id))
          : [],
        sourceFingerprint: String(excerpt.sourceFingerprint),
        provenance: excerpt.evidenceProvenance,
      }));

    const verifiedIds = new Set(rawSourceRanges.flatMap((range) => range.symbolIds));

    // Score candidate symbols for entry-point suitability (prefer executable, exported, top-file, edge-linked, verified)
    const scoredEntryCandidates = rawSymbols.map((sym) => {
      const meta = metaBySymbolId.get(sym.symbolId) ?? {};
      const reasons = new Set(sym.relevanceReasons);
      const category = classifyArtifactCategory(sym.relativePath);
      const isExactPinned =
        reasons.has("focus_symbol_anchor") ||
        reasons.has("exact_symbol_name") ||
        reasons.has("literal_exact");

      let epScore = sym._relevanceScore;
      const isExecutable =
        reasons.has("executable_entry_point") || isExecutableSymbolRecord(sym.name, meta);
      if (isExecutable) epScore += 28;
      if (Boolean(meta.isExported)) epScore += 10;
      if (sym.relativePath && topFiveFileSet.has(sym.relativePath)) epScore += 18;
      else if (sym.relativePath && topFileSet.has(sym.relativePath)) epScore += 8;
      if (
        semanticNodeIds.has(`sym:${sym.symbolId}`) ||
        (sym.fileId !== null && semanticNodeIds.has(`file:${sym.fileId}`))
      ) {
        epScore += 14;
      }
      if (verifiedIds.has(sym.symbolId)) epScore += 12;

      if (isNlTask && !isExactPinned) {
        if (
          category === "generated_integration" ||
          category === "static_asset_or_icon" ||
          reasons.has("generated_artifact_demoted") ||
          reasons.has("non_code_asset_demoted")
        ) {
          epScore -= 120;
        }
        if (
          isNumericOnlyToken(sym.name) ||
          isGenericIdentifierToken(sym.name) ||
          reasons.has("generic_symbol_downweight") ||
          reasons.has("numeric_symbol_downweight")
        ) {
          epScore -= 100;
        }
        if (reasons.has("non_executable_symbol_demoted")) {
          epScore -= 45;
        }
      }

      return { sym, epScore };
    });

    scoredEntryCandidates.sort(
      (a, b) => b.epScore - a.epScore || a.sym.symbolId.localeCompare(b.sym.symbolId)
    );

    // Pick top 3 suggested entry points with file diversity (distinct files first when available)
    const pickedEntryPoints: typeof rawSymbols = [];
    const usedEpPaths = new Set<string>();
    for (const { sym } of scoredEntryCandidates) {
      if (pickedEntryPoints.length >= 3) break;
      const rel = sym.relativePath ?? "";
      if (rel && usedEpPaths.has(rel)) continue;
      pickedEntryPoints.push(sym);
      if (rel) usedEpPaths.add(rel);
    }
    for (const { sym } of scoredEntryCandidates) {
      if (pickedEntryPoints.length >= 3) break;
      if (pickedEntryPoints.includes(sym)) continue;
      pickedEntryPoints.push(sym);
    }

    const toPublicSymbol = ({ _relevanceScore: _s, ...pub }: (typeof rawSymbols)[number]) => pub;
    const symbols = rawSymbols.map(toPublicSymbol);
    const suggestedEntryPoints = pickedEntryPoints.map(toPublicSymbol);
    const suggestedEpIds = new Set(suggestedEntryPoints.map((ep) => ep.symbolId));

    // Order sourceRanges so ranges covering suggestedEntryPoints and top files appear first
    const orderedRanges = rawSourceRanges
      .slice()
      .sort((a, b) => {
        const aEp = a.symbolIds.some((id) => suggestedEpIds.has(id)) ? 1 : 0;
        const bEp = b.symbolIds.some((id) => suggestedEpIds.has(id)) ? 1 : 0;
        if (bEp !== aEp) return bEp - aEp;
        const aTop = topFiveFileSet.has(a.relativePath) ? 1 : 0;
        const bTop = topFiveFileSet.has(b.relativePath) ? 1 : 0;
        if (bTop !== aTop) return bTop - aTop;
        return a.relativePath.localeCompare(b.relativePath) || a.startLine - b.startLine;
      })
      ;
    // Required-obligation proof ranges beyond the cap ride along (bounded) instead of displacing
    // other ranges; the serialized budget still sheds unrelated evidence first.
    const rangeProtected = (range: (typeof orderedRanges)[number]) =>
      protectedEvidence.has(excerptIdByRangeKey.get(`${range.fileId}:${range.startLine}:${range.endLine}:${range.sourceFingerprint}`) ?? "");
    const baseRanges = orderedRanges.slice(0, navMaxExcerpts);
    const sourceRanges = [
      ...baseRanges,
      ...orderedRanges.slice(navMaxExcerpts).filter(rangeProtected).slice(0, 2),
    ];

    const allRelationships = rankedRelationships.map((edge) => ({
      edgeId: edge.edgeId,
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeType: edge.edgeType,
      resolutionStatus: edge.resolutionStatus,
      sourceRecordId: edge.sourceRecordId,
      verification: edge.verifiedSite ? "source_verified_static_reference" : "indexed_only",
      ...(edge.verifiedSite ? {verifiedSite: edge.verifiedSite} : {}),
    }));
    const extraProtectedEdges = allRelationships
      .slice(12)
      .filter((edge) => protectedEvidence.has(`edge:${edge.edgeId}`))
      .slice(0, 6);
    const relationships = [...allRelationships.slice(0, 12), ...extraProtectedEdges];
    const deferred: DeferredEvidence[] = [
      ...allRelationships.slice(12).filter(edge => !extraProtectedEdges.includes(edge)).map(item => ({kind: "relationships", item})),
      ...(pack.relevantFiles ?? []).slice(navMaxFiles).map(item => ({kind: "files", item: {...item}})),
      ...pack.units.filter(unit => unit.entityType === "symbol").slice(navMaxSymbols).map(item => ({kind: "symbols", item})),
      ...rawSourceRanges.filter(range => !sourceRanges.includes(range)).map(item => ({kind: "sourceRanges", item})),
      ...(pack.graphEvidence ?? []).slice(8).map(item => ({kind: "referenceSites", item})),
      ...pack.omittedItems.map(item => ({kind: "omission", item: { reason: item.reason, target: inspectTarget("", item) }})),
    ];

    const originalObligations = Array.isArray(rawPack.evidenceCoverage?.obligations)
      ? rawPack.evidenceCoverage!.obligations
      : undefined;
    const rawEvidenceCoverage = pack.evidenceCoverage as unknown as ContextEvidenceCoverage | undefined;
    const compactTaskEvidence = rawEvidenceCoverage
      ? {
          ...rawEvidenceCoverage,
          ...(Array.isArray(rawEvidenceCoverage.obligations)
            ? {
                obligations: compactObligationsForEnvelope(rawEvidenceCoverage.obligations),
              }
            : {}),
        }
      : undefined;

    const rawFramework = rawPack.frameworkEvidence;
    const transportEvidence =
      rawFramework?.detected && Array.isArray(rawFramework.evidence) && rawFramework.evidence.length > 0
        ? {
            adapterId: rawFramework.adapterId,
            adapterVersion: rawFramework.adapterVersion,
            executionSemantics: "static_conditional_not_observed_runtime",
            instances: rawFramework.instances.slice(0, 4).map((inst) => ({
              instanceId: inst.instanceId,
              identity: inst.identity,
              bindingNames: inst.bindingNames,
              ...(inst.allocationSite
                ? {
                    allocationSite: {
                      relativePath: inst.allocationSite.relativePath,
                      line: inst.allocationSite.line,
                    },
                  }
                : {}),
            })),
            linkedServiceCalls: rawFramework.evidence
              .filter((ev) => ev.kind === "service_transport_callsite")
              .slice(0, 4)
              .map((ev) => ({
                relativePath: ev.relativePath,
                line: ev.startLine,
                callerSymbol: ev.details.callerSymbol ?? null,
                method: ev.details.method ?? null,
                instanceName: ev.details.resolvedInstanceName ?? null,
                instanceFile: ev.details.resolvedInstanceFile ?? null,
                sourceFingerprint: ev.sourceFingerprint,
              })),
            interceptors: rawFramework.evidence
              .filter((ev) => ev.facet === "request_interceptors" || ev.facet === "response_interceptors")
              .slice(0, 4)
              .map((ev) => ({
                facet: ev.facet,
                kind: ev.kind,
                relativePath: ev.relativePath,
                startLine: ev.startLine,
                endLine: ev.endLine,
                conditional: ev.conditional,
                sourceFingerprint: ev.sourceFingerprint,
              })),
            retrySites: rawFramework.evidence
              .filter((ev) => ev.facet === "retry_calls")
              .slice(0, 4)
              .map((ev) => ({
                relativePath: ev.relativePath,
                startLine: ev.startLine,
                endLine: ev.endLine,
                method: ev.details.method ?? null,
                directCallable: Boolean(ev.details.directCallable),
                nestedCallback: Boolean(ev.details.nestedCallback),
                callbackChain: Array.isArray(ev.details.callbackChain) ? ev.details.callbackChain : [],
                conditional: ev.conditional,
                sourceFingerprint: ev.sourceFingerprint,
              })),
            note: "Static conditional transport/interceptor evidence only; runtime execution is not observed. Omit view:\"navigation\" (use ContextPack) for budgeted source excerpts.",
          }
        : undefined;

    const navResponse = {
      project: resolved.summary,
      navigation: {
        query: pack.originalQuery,
        revision: pack.projectIndexRevision,
        graphRevision: pack.graphRevision,
        files,
        symbols,
        suggestedEntryPoints,
        sourceRanges,
        relationships,
        ...(transportEvidence ? { transportEvidence } : {}),
        coverage: {
          status: sourceRanges.length
            ? "verified_ranges_available"
            : symbols.length || files.length
              ? "indexed_anchors_only"
              : "no_evidence_retrieved",
          verifiedRangeCount: sourceRanges.length,
          complete: "unknown",
          verifiedRelationshipCount: 0,
          runtimeBehavior: "not_observed",
          unresolvedSemantics: rawPack.taskPlanExecution?.unresolvedSemantics ?? [],
          ...(compactTaskEvidence?.sufficiency ? { sufficiency: compactTaskEvidence.sufficiency } : {}),
          ...(compactTaskEvidence ? { taskEvidence: compactTaskEvidence, taskEvidenceScope: "underlying_context_pack" } : {}),
        },
        ...(pack.graphEvidence?.length ? { referenceSites: pack.graphEvidence.slice(0, 8) } : {}),
        warnings: pack.warnings,
        truncation: pack.truncationMetadata,
        suggestedNextQuery: pack.suggestedNextQuery,
      },
    };

    const cursor = randomUUID();
    fitNavigationPage(navResponse, deferred, cursor, navMaxTokens, {
      obligations: originalObligations,
      excerptIdByRangeKey,
      protectedEvidence,
    });
    if (deferred.length && resolved.projectId) {
      this.evidencePages.remember(cursor, resolved.projectId, consistencyBefore, deferred);
    }

    return navResponse;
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      PROJECT_GRAPH_STAGE_ID,
      KNOWLEDGE_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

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
    if (!declInfo) {
      throw new LocalApiError("ACCESS_DENIED", "Access to symbols inside sensitive paths is blocked.");
    }

    const graphSvc = this.host.index.getProjectGraph(resolved.canonicalRoot);
    const knowledgeSvc = this.host.index.getKnowledgeService(resolved.canonicalRoot);
    const [pack, relatedFiles] = await Promise.all([
      knowledgeSvc.getSymbolContext(sym.symbolId, {
        maxTokens: options.maxTokens ?? 3500,
        maxExcerpts: options.maxExcerpts ?? 6,
        signal,
      }),
      graphSvc.getFilesRelatedToSymbol(sym.symbolId, 20),
    ]);

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Symbol context");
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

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
        return Boolean(info);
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
        if (info) {
          kindSet.add(r.kind);
        }
      }
      availableKinds = Array.from(kindSet).sort();
    }

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Symbol search");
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
      focus?: InspectionFocus;
      view?: "inventory" | "focused";
      fileId?: number;
      relativePath?: string;
      maxTokens?: number;
      maxSymbols?: number;
      maxExcerpts?: number;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    if (options.focus || options.view === "focused") {
      if (!options.focus || options.view === "inventory") throw new LocalApiError("INVALID_INPUT", "Focused inspection requires focus and a compatible view.");
      const stages = contextPackRequiredStages(resolved);
      const revision = assertProjectIndexReady(resolved, stages);
      const focus = options.focus;
      const symbol = focus.symbolId ? await getSymbolById(resolved.canonicalRoot, focus.symbolId.replace(/^sym:/, "")) : null;
      if (focus.symbolId && !symbol) throw new LocalApiError("EXCERPT_UNAVAILABLE", "Symbol unavailable.");
      if (options.fileId && options.relativePath) throw new LocalApiError("INVALID_INPUT", "Supply a single file selector.");
      const file = await resolveTargetFile(resolved, {relativePath:options.relativePath,
        fileId: options.fileId ?? (options.relativePath ? undefined : symbol?.fileId)});
      if (symbol && symbol.fileId !== file.fileId) throw new LocalApiError("INVALID_INPUT", "Symbol and file selectors disagree.");
      const limit = Math.min(focus.maxBytes ?? 8800, (options.maxTokens ?? 2200) * 4);
      const {items, unassessed, groups, anchors} = await focusedEvidence(resolved.canonicalRoot, file, focus, symbol, limit,
        id => this.findSymbolReferences({projectId:options.projectId,symbolId:id,includeSource:true,limit:3,redactBeforeSlicing:true},signal),
        ids => resolveFileIdRelativePathMap(resolved.canonicalRoot,ids), signal);
      assertConsistencyUnchanged(this.host,resolved,stages,revision,"Focused inspection");
      const id = randomUUID();
      type RequirementStatus = "supported" | "deferred" | "unverified";
      const result = {[focusedByteLimit]:limit, project:resolved.summary, complete:"unknown", unassessed, evidence:[] as DeferredEvidence[],
        requirements:undefined as Record<RequirementStatus,string[]> | undefined,
        requirementCounts:undefined as Record<RequirementStatus,number> | undefined,
        preview:undefined as ReturnType<typeof previewContinuation> | undefined,
        nextCursor:null as string | null};
      function updateRequirements() {
        if (!groups.size) return;
        const delivered = new Set(result.evidence);
        const state: Record<RequirementStatus,string[]> = {supported:[],deferred:[],unverified:[]};
        for (const [name, group] of groups) {
          const status = group.some(row => row.kind === "omission") ? "unverified"
            : group.every(row => delivered.has(row)) ? "supported" : "deferred";
          state[status].push(name);
        }
        if (Buffer.byteLength(JSON.stringify(state)) <= limit / 4) {
          result.requirements = state;
          result.requirementCounts = undefined;
        } else {
          result.requirements = undefined;
          result.requirementCounts = {supported:state.supported.length,deferred:state.deferred.length,unverified:state.unverified.length};
        }
      }
      const serializedBytes = () => Buffer.byteLength(JSON.stringify({apiVersion:1,...result}));
      updateRequirements();
      for (const item of items) {
        result.evidence.push(item);
        result.nextCursor = result.evidence.length < items.length ? id + ".0" : null;
        updateRequirements();
        if (serializedBytes() > limit) {
          result.evidence.pop();
          result.nextCursor = id + ".0";
          updateRequirements();
          break;
        }
      }
      if (result.nextCursor && resolved.projectId) {
        let remaining = items.slice(result.evidence.length);
        result.preview = previewContinuation(remaining,id,resolved.projectId,resolved.summary,limit/4,unassessed);
        while (result.evidence.length > 1 && serializedBytes() > limit) {
          result.evidence.pop();
          updateRequirements();
          remaining = items.slice(result.evidence.length);
          result.preview = previewContinuation(remaining,id,resolved.projectId,resolved.summary,limit/4,unassessed);
        }
        result.preview.maxTokens = Math.max(400,Math.ceil(limit/4));
        if (serializedBytes() > limit) delete result.preview;
        this.evidencePages.remember(id,resolved.projectId,revision,remaining,limit,anchors);
      }
      return result;
    }
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      KNOWLEDGE_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

    const fileRec = await resolveTargetFile(resolved, {
      fileId: options.fileId,
      relativePath: options.relativePath,
    });
    if (isSensitivePath(fileRec.relativePath)) {
      throw new LocalApiError("ACCESS_DENIED", "Access to sensitive/secret file paths is blocked.");
    }

    const knowledgeSvc = this.host.index.getKnowledgeService(resolved.canonicalRoot);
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

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "File context");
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

  public async findLiteralLocations(options: { projectId?: string; query: string; limit?: number }) {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const stages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      LITERAL_INDEX_STAGE_ID,
    ];
    const revision = assertProjectIndexReady(resolved, stages);
    const query = options.query.trim();
    if (!query) throw new LocalApiError("INVALID_INPUT", "Literal query cannot be blank.");
    const page = await searchLiteralsPage(resolved.canonicalRoot, { query, limit: options.limit ?? 20 });
    const classifications = await getClassificationsByFileIds(resolved.canonicalRoot, [...new Set(page.matches.map(row => row.fileId))]);
    const kinds = new Map(classifications.map(row => [row.fileId, row.artifactKind]));
    const matches = page.matches.filter(row => !isSensitivePath(row.relativePath, kinds.get(row.fileId))).map(row => ({
      fileId: row.fileId, relativePath: row.relativePath, symbolId: row.ownerSymbolId ?? null,
      startLine: row.startLine, endLine: row.endLine, matchType: row.matchType,
    }));
    assertConsistencyUnchanged(this.host, resolved, stages, revision, "Literal search");
    return { project: resolved.summary, matches, truncated: page.hasMore };
  }

  public async findSymbolReferences(options: { projectId?: string; symbolId: string; limit?: number; includeSource?: boolean; responseByteLimit?: number; redactBeforeSlicing?: boolean }, signal?: AbortSignal) {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const stages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      REFERENCE_INDEX_STAGE_ID,
    ];
    const revision = assertProjectIndexReady(resolved, stages);
    const root = resolved.canonicalRoot;
    const symbol = await getSymbolById(root, options.symbolId);
    if (!symbol) throw new LocalApiError("EXCERPT_UNAVAILABLE", "Symbol is not indexed.");
    const limit = options.limit ?? 20;
    const rows = await queryIncomingReferencesBySymbol(root, symbol.symbolId, { resolvedOnly: true, limit: limit + 1 });
    const ids = [...new Set([symbol.fileId, ...rows.map(row => row.fileId)])];
    const [paths, classifications] = await Promise.all([
      resolveFileIdRelativePathMap(root, ids), getClassificationsByFileIds(root, ids),
    ]);
    const kinds = new Map(classifications.map(row => [row.fileId, row.artifactKind]));
    const visiblePath = (id: number) => {
      const relativePath = paths.get(id)?.relativePath;
      return relativePath && !isSensitivePath(relativePath, kinds.get(id)) ? relativePath : undefined;
    };
    if (!visiblePath(symbol.fileId)) throw new LocalApiError("ACCESS_DENIED", "Symbol source is unavailable.");
    const references = rows.slice(0, limit).flatMap(row => {
      const relativePath = visiblePath(row.fileId);
      return relativePath ? [{
        referenceId: row.referenceId, fileId: row.fileId, relativePath, line: row.line,
        fromSymbolId: row.fromSymbolId, targetSymbolId: symbol.symbolId, refKind: row.refKind,
        provenance: row.provenance, confidence: row.confidence,
      }] : [];
    });
    const source = [];
    if (options.includeSource && references.length) {
      const cache = new ContextSourceReadCache();
      const storage = {
        getFileByPath: (file: string) => getFileByPath(root, file),
        getClassificationsByFileIds: (ids: number[]) => getClassificationsByFileIds(root, ids),
        getParseResultsByFileIds: (ids: number[]) => getParseResultsByFileIds(root, ids),
      };
      const candidates = references.slice(0, 3);
      const parses = await storage.getParseResultsByFileIds([...new Set(candidates.map(ref => ref.fileId))]);
      for (const ref of candidates) {
        signal?.throwIfAborted();
        const parse = parses.find(p => p.fileId === ref.fileId);
        const indexed = rows.find(row => row.referenceId === ref.referenceId);
        if (!parse?.contentHash || !indexed?.sourceParseFingerprint ||
            parse.parseFingerprint !== indexed.sourceParseFingerprint || ref.line < 1) continue;
        const excerpt = await readVerifiedRedactedExcerpt(root, storage, {
          fileId: ref.fileId, relativePath: ref.relativePath, expectedContentHash: parse.contentHash,
          kind: "source", startLine: options.redactBeforeSlicing ? ref.line : Math.max(1, ref.line - 1),
          endLine: options.redactBeforeSlicing ? ref.line : ref.line + 1,
          maxBytes: 256 * 1024, allowStaleFallback: false, redactBeforeSlicing:options.redactBeforeSlicing,
        }, undefined, cache);
        if (!excerpt.ok || excerpt.stale || excerpt.endLine < ref.line) continue;
        const sample = {referenceId: ref.referenceId, relativePath: ref.relativePath,
          startLine: excerpt.startLine, endLine: excerpt.endLine, text: excerpt.text,
          sourceFingerprint: excerpt.sourceFingerprint, redaction: excerpt.redaction};
        if (Buffer.byteLength(JSON.stringify(sample)) <= 2048) source.push(sample);
      }
      await cache.verifyReusedSources();
    }
    assertConsistencyUnchanged(this.host, resolved, stages, revision, "Symbol references");
    const result = {
      project: resolved.summary,
      references,
      ...(options.includeSource ? { source, referencesWithoutSource: references.length - source.length } : {}),
      truncated: rows.length > limit,
      ...(references.length === 0 ? { referenceScope: "visible_resolved_index_entries_only" } : {}),
    };
    if (options.responseByteLimit && source.length) {
      while (source.length && Buffer.byteLength(JSON.stringify({apiVersion: 1, ...result})) > options.responseByteLimit) {
        source.pop();
        result.referencesWithoutSource = references.length - source.length;
      }
    }
    return result;
  }

  public async getFileDependencies(options: {
    projectId?: string;
    fileId: number;
    includeTypeOnly?: boolean;
    includeUnresolved?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      DEPENDENCY_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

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

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "File dependencies");
    return {
      project: resolved.summary,
      file: { fileId: fileRec.fileId, relativePath: fileRec.relativePath },
      totalCount: filtered.length,
      dependencies: filtered
        .filter((d) => {
          if (!d.targetFileId) return true;
          const info = targetPathMap.get(d.targetFileId);
          return Boolean(info);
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      DEPENDENCY_INDEX_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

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
      return Boolean(info);
    });

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "File dependents");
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
    includeSource?: boolean;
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
  }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      REFERENCE_INDEX_STAGE_ID,
      PROJECT_GRAPH_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

    const resolveSymbolEndpoint = async (rawSymbol: string, label: string): Promise<string> => {
      const cleanSym = rawSymbol.trim();
      const matches = await findSymbolsByName(resolved.canonicalRoot, {
        name: cleanSym,
        exact: true,
        limit: 10,
      });
      if (matches.length === 0) {
        throw new LocalApiError(
          "EXCERPT_UNAVAILABLE",
          `${label} symbol '${cleanSym}' was not found in index.`
        );
      }
      if (matches.length > 1) {
        const pathMap = await resolveFileIdRelativePathMap(
          resolved.canonicalRoot,
          matches.map((m) => m.fileId)
        );
        throw new LocalApiError(
          "INVALID_INPUT",
          `${label} symbol '${cleanSym}' is ambiguous; use a stable sym:<symbolId> node identifier.`,
          {
            details: {
              candidates: matches.filter(m => {
                const info = pathMap.get(m.fileId);
                return info && !isSensitivePath(info.relativePath);
              }).map((m) => ({
                symbolId: m.symbolId,
                name: m.name,
                relativePath: pathMap.get(m.fileId)?.relativePath ?? null,
              })),
            },
          }
        );
      }
      const preferred =
        matches.find((m) => m.isExported && m.name === cleanSym) ??
        matches.find((m) => m.isExported) ??
        matches[0]!;
      const pathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, [preferred.fileId]);
      const fileInfo = pathMap.get(preferred.fileId);
      if (!fileInfo) {
        throw new LocalApiError("ACCESS_DENIED", `Access to ${label} sensitive symbol is blocked.`);
      }
      const symNode = await getGraphNode(resolved.canonicalRoot, makeSymbolNodeId(preferred.symbolId));
      if (!symNode) throw new LocalApiError("EXCERPT_UNAVAILABLE", `${label} symbol has no graph node.`);
      return symNode.nodeId;
    };

    const resolveEndpoint = async (
      rawPath: string | undefined,
      rawFileId: number | undefined,
      rawNodeId: string | undefined,
      rawSymbol: string | undefined,
      label: string
    ): Promise<string> => {
      assertSingleGraphSelector(rawPath, rawFileId, rawNodeId, rawSymbol);
      if (rawNodeId?.trim()) {
        const cleanNode = normalizeGraphNodeId(rawNodeId);
        const gNode = await getGraphNode(resolved.canonicalRoot, cleanNode);
        if (!gNode) {
          throw new LocalApiError("EXCERPT_UNAVAILABLE", `${label} node '${cleanNode}' not found.`);
        }
        if (!(await visibleGraphNodes(resolved.canonicalRoot, [gNode])).length) {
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
    const graphSvc = this.host.index.getProjectGraph(resolved.canonicalRoot);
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
              "calls_symbol",
              "references_symbol",
              "binds_handler",
              "renders_component",
              "dispatches_thunk",
            ]
          : ["imports_module", "reexports_module", "depends_on_package"]),
      maxVisitedNodes: 500,
    });

    const root = resolved.canonicalRoot;
    const nodes = await visibleGraphNodes(root, pathResult.nodes);
    const visibleIds = new Set(nodes.map(node => node.nodeId));
    const edges = pathResult.edges.filter(edge => visibleIds.has(edge.fromNodeId) &&
      (!edge.toNodeId || visibleIds.has(edge.toNodeId)));
    const checkedEdges: ContextRelationshipEntry[] = edges.map(edge => ({...edge}));
    const checks = new Map<string, ContextRelationshipEntry>();
    if (options.includeSource) {
      const cache = new ContextSourceReadCache();
      await verifyRelationshipSites(root, {
        getFileByPath: file => getFileByPath(root, file),
        getClassificationsByFileIds: ids => getClassificationsByFileIds(root, ids),
        getParseResultsByFileIds: ids => getParseResultsByFileIds(root, ids),
      }, cache, checkedEdges, 512 * 1024, signal);
      await cache.verifyReusedSources();
      for (const edge of checkedEdges) if (edge.verifiedSite) checks.set(edge.edgeId, edge);
    }
    const source = [];
    if (options.includeSource) {
      for (const edge of edges) {
        if (signal?.aborted || source.length >= 3) break;
        const node = nodes.find(candidate => candidate.nodeId === edge.fromNodeId);
        if (!node?.relativePath || node.fileId == null || !edge.startLine || edge.startLine < 1) continue;
        const excerpt = await readVerifiedRedactedExcerpt(root, {
          getFileByPath: relativePath => getFileByPath(root, relativePath),
          getClassificationsByFileIds: ids => getClassificationsByFileIds(root, ids),
          getParseResultsByFileIds: ids => getParseResultsByFileIds(root, ids),
        }, {
          fileId: node.fileId, relativePath: node.relativePath, kind: "source",
          startLine: Math.max(1, edge.startLine - 2), endLine: edge.startLine + 4,
          maxBytes: 256 * 1024, allowStaleFallback: false,
        });
        if (excerpt.ok && !excerpt.stale && Buffer.byteLength(excerpt.text, "utf8") <= 2_048) {
          source.push({
            edgeId: edge.edgeId, fileId: node.fileId, relativePath: node.relativePath,
            startLine: excerpt.startLine, endLine: excerpt.endLine, sourceFingerprint: excerpt.sourceFingerprint,
            text: excerpt.text, redaction: excerpt.redaction,
          });
        }
      }
    }
    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Graph path");
    return {
      project: resolved.summary,
      found: pathResult.found && nodes.length === pathResult.nodes.length,
      fromNodeId: pathResult.fromNodeId,
      toNodeId: pathResult.toNodeId,
      hopCount: nodes.length === pathResult.nodes.length ? pathResult.hopCount : null,
      visitedCount: pathResult.visitedCount,
      truncated: pathResult.truncated || nodes.length !== pathResult.nodes.length,
      durationMs: pathResult.durationMs,
      nodes: nodes
        .map((n) => ({
          nodeId: n.nodeId,
          nodeType: n.nodeType,
          entityId: n.entityId,
          label: n.label,
          relativePath: n.relativePath,
        })),
      edges: edges.map((e) => ({
        edgeId: e.edgeId,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        edgeType: e.edgeType,
        sourceSpecifier: e.sourceSpecifier,
        sourceRecordId: e.sourceRecordId,
        resolutionStatus: e.resolutionStatus,
        evidenceProvenance: e.evidenceProvenance,
        verification: checks.has(e.edgeId) ? "source_verified_static_reference" : "indexed_only",
        verifiedSite: checks.get(e.edgeId)?.verifiedSite,
        startLine: e.startLine,
      })),
      ...(options.includeSource ? {
        source,
        sourceCoverage: source.length === 0 ? "unavailable"
          : source.length === pathResult.edges.length && !pathResult.truncated ? "complete" : "partial",
      } : {}),
    };
  }

  private async findGraphSymbolsInFile(root: string, fileId: number, name: string) {
    const limit = 1_000;
    const records = await getSymbolsByFileId(root, fileId, { limit, offset: 0 });
    const matches = records.filter(record => record.name === name);
    if (records.length === limit && matches.length < 2) {
      throw new LocalApiError("INVALID_INPUT", "Name lookup exceeded the file symbol limit. Use the returned stable symbol ID.");
    }
    return matches.slice(0, 10);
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
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const requiredStages = [
      PROJECT_DISCOVERY_STAGE_ID,
      FILE_CLASSIFICATION_STAGE_ID,
      SYMBOL_INDEX_STAGE_ID,
      REFERENCE_INDEX_STAGE_ID,
      PROJECT_GRAPH_STAGE_ID,
    ];
    const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);

    let rootNodeId: string | null = null;
    let resolvedSymbol: Record<string, unknown> | null = null;
    let declaringFileId: number | null = null;

    assertSingleGraphSelector(options.nodeId, options.fileId, options.symbol, options.symbol === undefined ? options.relativePath : undefined);
    if (options.symbol !== undefined && options.relativePath !== undefined && !options.relativePath.trim()) {
      throw new LocalApiError("INVALID_INPUT", "Symbol disambiguation path must be non-empty.");
    }
    if (options.nodeId?.trim()) {
      const gNode = await getGraphNode(resolved.canonicalRoot, normalizeGraphNodeId(options.nodeId));
      if (!gNode) {
        throw new LocalApiError("EXCERPT_UNAVAILABLE", `Graph node '${options.nodeId}' not found.`);
      }
      if (!(await visibleGraphNodes(resolved.canonicalRoot, [gNode])).length) {
        throw new LocalApiError("ACCESS_DENIED", "Access to sensitive graph node is blocked.");
      }
      rootNodeId = gNode.nodeId;
      declaringFileId = gNode.fileId;
      if (gNode.nodeType === "symbol") {
        resolvedSymbol = {
          symbolId: gNode.entityId,
          name: gNode.label,
          relativePath: gNode.relativePath,
          fileId: gNode.fileId,
          kind: gNode.symbolKind,
        };
      }
    } else if (options.symbol?.trim()) {
      const cleanSym = options.symbol.trim();
      let disambiguatingFileId: number | null = null;
      if (options.relativePath?.trim()) {
        const cleanRel = normalizeAndValidateRelativePath(
          resolved.canonicalRoot,
          options.relativePath
        );
        const fileRec = await getFileByPath(resolved.canonicalRoot, cleanRel);
        if (!fileRec) {
          throw new LocalApiError("EXCERPT_UNAVAILABLE", `File '${cleanRel}' is not indexed.`);
        }
        disambiguatingFileId = fileRec.fileId;
      }

      const matches = disambiguatingFileId === null
        ? await findSymbolsByName(resolved.canonicalRoot, { name: cleanSym, exact: true, limit: 10 })
        : await this.findGraphSymbolsInFile(resolved.canonicalRoot, disambiguatingFileId, cleanSym);
      if (matches.length === 0) {
        const suffix = options.relativePath?.trim() ? ` in '${options.relativePath.trim()}'` : "";
        throw new LocalApiError("EXCERPT_UNAVAILABLE", `Symbol '${cleanSym}'${suffix} was not found in index.`);
      }
      if (matches.length > 1) {
        const pathMap = await resolveFileIdRelativePathMap(
          resolved.canonicalRoot,
          matches.map((m) => m.fileId)
        );
        throw new LocalApiError(
          "INVALID_INPUT",
          `Symbol '${cleanSym}' is ambiguous; pass --symbol-id <id> from symbols find, or combine --symbol with --path.`,
          {
            details: {
              candidates: matches.filter(m => {
                const info = pathMap.get(m.fileId);
                return info && !isSensitivePath(info.relativePath);
              }).map((m) => ({
                symbolId: m.symbolId,
                name: m.name,
                relativePath: pathMap.get(m.fileId)?.relativePath ?? null,
              })),
            },
          }
        );
      }
      const primary = matches[0]!;
      const pathMap = await resolveFileIdRelativePathMap(resolved.canonicalRoot, [primary.fileId]);
      const fileInfo = pathMap.get(primary.fileId);
      if (!fileInfo) {
        throw new LocalApiError("ACCESS_DENIED", "Access to symbols inside sensitive paths is blocked.");
      }
      resolvedSymbol = summarizeSymbolRecord(primary, fileInfo);
      declaringFileId = primary.fileId;
      rootNodeId = makeSymbolNodeId(primary.symbolId);
    } else if (options.fileId !== undefined || options.relativePath?.trim()) {
      const fileRec = await resolveTargetFile(resolved, {
        fileId: options.fileId,
        relativePath: options.relativePath?.trim(),
      });
      rootNodeId = makeFileNodeId(fileRec.fileId);
      declaringFileId = fileRec.fileId;
    } else {
      throw new LocalApiError(
        "INVALID_INPUT",
        "Provide --symbol, --symbol-id/--node-id, --path, or --file-id."
      );
    }

    const direction = options.direction ?? "outgoing";
    const depth = options.depth ?? 1;
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const graphSvc = this.host.index.getProjectGraph(resolved.canonicalRoot);

    const neighborhood = await graphSvc.getNeighborhood({
      rootNodeId,
      direction,
      depth,
      maxNodes: limit,
      maxEdges: Math.min(200, limit * 4),
    });

    const safeNodes = await visibleGraphNodes(resolved.canonicalRoot, neighborhood.nodes);
    if (!safeNodes.some(node => node.nodeId === rootNodeId) && neighborhood.nodes.some(node => node.nodeId === rootNodeId)) {
      throw new LocalApiError("ACCESS_DENIED", "Access to sensitive graph node is blocked.");
    }
    const visibleNodes = safeNodes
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

    assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Graph neighbors");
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

  private async loadFileLookup(canonicalRoot: string): Promise<{
    fileIdByPath: Map<string, number>;
    knownRelativePaths: Set<string>;
  }> {
    const fileIdByPath = new Map<string, number>();
    const knownRelativePaths = new Set<string>();
    let afterFileId = 0;
    for (;;) {
      const page = await listFilesCursor(canonicalRoot, { afterFileId, limit: 2000 });
      if (page.length === 0) break;
      for (const f of page) {
        if (f.entryType === "file") {
          knownRelativePaths.add(f.relativePath);
          fileIdByPath.set(f.relativePath, f.fileId);
        }
        if (f.fileId > afterFileId) afterFileId = f.fileId;
      }
      if (page.length < 2000) break;
    }
    return { fileIdByPath, knownRelativePaths };
  }

  public async getRuntimeNetworkEvents(options: {
    projectId?: string;
    method?: string;
    status?: string;
    state?: string;
    streamId?: string;
    search?: string;
    correlate?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<Record<string, unknown>> {
    const runtime = this.requireRuntime();
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = runtime.getConnectionSummary(runtimeIds);
    const queried = runtime.queryNetwork(runtimeIds, {
      method: options.method,
      status: options.status,
      state: options.state,
      streamId: options.streamId,
      search: options.search,
      limit: options.limit,
      offset: options.offset,
    });

    let items = queried.items;
    if (options.correlate === true) {
      const requiredStages = [
        PROJECT_DISCOVERY_STAGE_ID,
        FILE_CLASSIFICATION_STAGE_ID,
        SYMBOL_INDEX_STAGE_ID,
        REFERENCE_INDEX_STAGE_ID,
        PROJECT_GRAPH_STAGE_ID,
      ];
      const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);
      const lookup = await this.loadFileLookup(resolved.canonicalRoot);
      items = await Promise.all(
        items.map(async (it) => {
          const overlay = await buildRuntimeGraphOverlay({
            stack: typeof it.callSiteStack === "string" ? it.callSiteStack : null,
            canonicalRoot: resolved.canonicalRoot,
            fileIdByPath: lookup.fileIdByPath,
            knownRelativePaths: lookup.knownRelativePaths,
            runtimeMeta:
              it.runtimeMeta && typeof it.runtimeMeta === "object"
                ? (it.runtimeMeta as RetainedRuntimeMeta)
                : null,
          });
          return { ...it, ...overlay };
        })
      );
      assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Runtime network correlation");
    }

    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      totalMatched: queried.totalMatched,
      returnedCount: items.length,
      limit: Math.max(1, Math.min(100, options.limit ?? 25)),
      offset: Math.max(0, options.offset ?? 0),
      items,
    };
  }

  public getRuntimeConsoleEvents(options: {
    projectId?: string;
    level?: string;
    streamId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Record<string, unknown> {
    const runtime = this.requireRuntime();
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = runtime.getConnectionSummary(runtimeIds);
    const queried = runtime.queryConsole(runtimeIds, {
      level: options.level,
      streamId: options.streamId,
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

  public async getRuntimeErrorEvents(options: {
    projectId?: string;
    subtype?: string;
    streamId?: string;
    search?: string;
    correlate?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<Record<string, unknown>> {
    const runtime = this.requireRuntime();
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = runtime.getConnectionSummary(runtimeIds);
    const queried = runtime.queryErrors(runtimeIds, {
      subtype: options.subtype,
      streamId: options.streamId,
      search: options.search,
      limit: options.limit,
      offset: options.offset,
    });

    let items = queried.items;
    if (options.correlate === true) {
      const requiredStages = [
        PROJECT_DISCOVERY_STAGE_ID,
        FILE_CLASSIFICATION_STAGE_ID,
        SYMBOL_INDEX_STAGE_ID,
        REFERENCE_INDEX_STAGE_ID,
        PROJECT_GRAPH_STAGE_ID,
      ];
      const consistencyBefore = assertProjectIndexReady(resolved, requiredStages);
      const lookup = await this.loadFileLookup(resolved.canonicalRoot);
      items = await Promise.all(
        items.map(async (it) => {
          const errObj = it.error && typeof it.error === "object" ? (it.error as Record<string, unknown>) : null;
          const overlay = await buildRuntimeGraphOverlay({
            stack: errObj && typeof errObj.stack === "string" ? errObj.stack : null,
            canonicalRoot: resolved.canonicalRoot,
            fileIdByPath: lookup.fileIdByPath,
            knownRelativePaths: lookup.knownRelativePaths,
            runtimeMeta:
              it.runtimeMeta && typeof it.runtimeMeta === "object"
                ? (it.runtimeMeta as RetainedRuntimeMeta)
                : null,
          });
          return { ...it, ...overlay };
        })
      );
      assertConsistencyUnchanged(this.host, resolved, requiredStages, consistencyBefore, "Runtime error correlation");
    }

    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      totalMatched: queried.totalMatched,
      returnedCount: items.length,
      limit: Math.max(1, Math.min(100, options.limit ?? 25)),
      offset: Math.max(0, options.offset ?? 0),
      items,
    };
  }

  public getRuntimeCaptureConfig(projectId?: string): Record<string, unknown> {
    const runtime = this.requireRuntime();
    const resolved = resolveRegisteredProject(this.host, projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const conn = runtime.getConnectionSummary(runtimeIds);
    const callSiteStackMode = runtime.getCaptureMode(runtimeIds);
    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      captureCallSiteStackMode: callSiteStackMode,
      captureModeDeprecated: true,
      captureBehavior: "always_on_while_network_instrumentation_is_active",
    };
  }

  public setRuntimeCaptureConfig(options: {
    projectId?: string;
    captureCallSiteStackMode: CallSiteCaptureMode;
  }): Record<string, unknown> {
    const runtime = this.requireRuntime();
    const resolved = resolveRegisteredProject(this.host, options.projectId);
    const runtimeIds = [
      resolved.descriptor.runtimeProjectId,
      resolved.descriptor.projectId,
      resolved.projectId,
    ].filter((id): id is string => Boolean(id && id.trim()));
    const applied = runtime.setCaptureMode(runtimeIds, options.captureCallSiteStackMode);
    const conn = runtime.getConnectionSummary(runtimeIds);
    return {
      project: resolved.summary,
      agentConnected: conn.agentConnected,
      connectedAgents: conn.connectedAgents,
      captureCallSiteStackMode: applied.mode,
      requestedCaptureCallSiteStackMode: options.captureCallSiteStackMode,
      captureModeDeprecated: true,
      captureBehavior: "always_on_while_network_instrumentation_is_active",
      notifiedAgents: applied.notifiedAgents,
    };
  }
}

const serverRuntimeEvidence: RuntimeEvidenceAccess = {
  getConnectionSummary: getRuntimeConnectionSummary,
  queryNetwork: (projectIds, options) =>
    queryRetainedRuntimeNetworkEvents(
      projectIds,
      options as Parameters<typeof queryRetainedRuntimeNetworkEvents>[1]
    ),
  queryConsole: (projectIds, options) =>
    queryRetainedRuntimeConsoleEvents(
      projectIds,
      options as Parameters<typeof queryRetainedRuntimeConsoleEvents>[1]
    ),
  queryErrors: (projectIds, options) =>
    queryRetainedRuntimeErrorEvents(
      projectIds,
      options as Parameters<typeof queryRetainedRuntimeErrorEvents>[1]
    ),
  getCaptureMode: getProjectCallSiteCaptureMode,
  setCaptureMode: setProjectCallSiteCaptureMode,
};

export function createLifecycleQueryHost(
  lifecycle: ProjectLifecycleController
): ContextQueryKernelHost {
  return {
    binding: {
      listProjects: () => lifecycle.listOpenProjects(),
    },
    index: {
      getKnowledgeService: (canonicalRoot) => lifecycle.getKnowledgeService(canonicalRoot),
      getProjectGraph: (canonicalRoot) => lifecycle.getProjectGraph(canonicalRoot),
    },
    generation: {
      getProjectPipelineStatus: (canonicalRoot) =>
        lifecycle.pipelineManager.getProjectPipelineStatus(canonicalRoot),
      getProjectIndexingSnapshot: (canonicalRoot) =>
        lifecycle.pipelineManager.getProjectIndexingSnapshot(canonicalRoot),
    },
    sourceVerification: {
      strategy: "indexed-hash-and-reread",
      sensitivePathFiltering: true,
    },
    runtime: serverRuntimeEvidence,
  };
}

/** HTTP compatibility adapter; transports remain outside the shared kernel. */
export class ProjectQueryService extends ContextQueryKernel {
  constructor(lifecycle: ProjectLifecycleController) {
    super(createLifecycleQueryHost(lifecycle));
  }
}
