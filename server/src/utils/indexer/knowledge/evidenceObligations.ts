import type {
  ContextEvidenceTargetCoverage,
  ContextPack,
  ContextRelationshipEntry,
  ContextUnitEntry,
  EvidenceDeliveryStatus,
  EvidenceEnumerationStatus,
  EvidenceObligationCoverage,
  EvidenceObligationKind,
  EvidenceObligationPriority,
  EvidenceObligationStatus,
  OmittedContextItem,
  RuntimeEvidenceSection,
  SourceExcerptEntry,
  TaskStoppingReason,
  TaskSufficiencyStatus,
  TaskSufficiencySummary,
} from "./knowledgeTypes";
import type { FrameworkEvidencePack } from "./adapters/adapterCore";
import type { TaskPlan } from "./taskPlanner";
import type { VerifiedStructuralSlice } from "./structuralSlice";

export interface PlannedEvidenceObligation {
  obligationId: string;
  kind: EvidenceObligationKind;
  priority: EvidenceObligationPriority;
  targetId?: string;
  targetKind?: "symbol" | "file" | "http_endpoint" | "literal" | "entity" | "overview" | "runtime";
  targetLabel?: string;
  httpMethod?: string;
  pathTargets?: Array<{ targetId?: string; kind: "symbol" | "file" | "http_endpoint" | "literal" | "entity"; value: string; method?: string }>;
  minHops?: number;
  requiresExhaustiveEnumeration?: boolean;
  triggerConditionsRequested?: boolean;
}

export interface EvaluateTaskObligationsInput {
  taskPlan: TaskPlan;
  units: ContextUnitEntry[];
  relevantFiles: Array<{ fileId: number | null; relativePath: string }>;
  relationships: ContextRelationshipEntry[];
  excerpts: SourceExcerptEntry[];
  omittedItems: OmittedContextItem[];
  warnings: string[];
  endpointTargets?: ContextEvidenceTargetCoverage[];
  structuralSlices?: VerifiedStructuralSlice[];
  frameworkEvidence?: FrameworkEvidencePack;
  frameworkEvidenceAdapters?: FrameworkEvidencePack[];
  runtimeEvidence?: RuntimeEvidenceSection;
  runtimeRequested?: boolean;
}

interface ResolvedTargetMatch {
  symbolIds: string[];
  symbolSpans: Array<{ symbolId: string; fileId: number; startLine: number; endLine: number }>;
  fileIds: number[];
  relativePaths: string[];
  unitIds: string[];
  ambiguous: boolean;
  reasons: string[];
}

const INCOMING_USAGE_EDGE_TYPES = new Set([
  "calls_symbol",
  "dispatches_thunk",
  "references_symbol",
  "binds_handler",
  "renders_component",
  "imports_symbol",
  "imports_module",
  "reexports_module",
]);

const OUTGOING_EFFECT_EDGE_TYPES = new Set([
  "calls_symbol",
  "dispatches_thunk",
  "references_symbol",
  "binds_handler",
  "renders_component",
  "imports_symbol",
  "imports_module",
  "reexports_module",
  "depends_on_package",
]);

const STATE_TRANSITION_EDGE_TYPES = new Set([
  "calls_symbol",
  "dispatches_thunk",
  "references_symbol",
  "binds_handler",
]);

const ARCHITECTURE_EDGE_TYPES = new Set([
  "imports_module",
  "reexports_module",
  "imports_symbol",
  "calls_symbol",
  "dispatches_thunk",
  "renders_component",
  "binds_handler",
]);

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function basenameOf(p: string): string {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function looksLikeFilePath(value: string): boolean {
  return (
    value.includes("/") ||
    /\.(?:tsx?|jsx?|mjs|cjs|rs|py|go|json|ya?ml|md|css|scss|html)$/i.test(value)
  );
}

function isSimpleSymbolQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 80) return false;
  return /^[A-Za-z_$][\w$.-]*$/.test(trimmed);
}

/**
 * Pure, deterministic derivation of generic task-relative evidence obligations
 * from the existing TaskPlan (targets, facets, decomposition, unsupportedFacets).
 */
export function deriveTaskEvidenceObligations(
  taskPlan: TaskPlan,
  options?: { runtimeRequested?: boolean }
): PlannedEvidenceObligation[] {
  const obligations: PlannedEvidenceObligation[] = [];
  const isStructured = taskPlan.inference.scope === "structured";
  const facets = new Set(taskPlan.requestedFacets);
  const rels = new Set(taskPlan.decomposition.relationships);
  const isOverview = Boolean(taskPlan.decomposition.projectOverview);
  const runtimeRequested =
    Boolean(options?.runtimeRequested) || facets.has("runtime_evidence");

  const hasExplicitFacet = (facet: string): boolean => isStructured && facets.has(facet as never);

  // 1. Collect normalized explicit targets (structured/focus/HTTP first, then decomposed entities, then single-token lookup)
  type TargetSpec = {
    targetId?: string;
    kind: "symbol" | "file" | "http_endpoint" | "literal" | "entity";
    value: string;
    method?: string;
    fromStructuredOrFocus: boolean;
  };
  const targetSpecs: TargetSpec[] = [];
  const seenKeys = new Set<string>();
  const pushTarget = (spec: TargetSpec) => {
    const clean = spec.value.trim();
    if (!clean) return;
    const key = `${spec.kind}:${spec.method ?? ""}:${clean.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    targetSpecs.push({ ...spec, value: clean });
  };

  for (const t of taskPlan.targets) {
    if (t.kind === "free_text") continue;
    pushTarget({
      targetId: t.targetId,
      kind: t.kind,
      value: t.value,
      method: t.method,
      fromStructuredOrFocus:
        t.source === "structured" || t.source === "focus_path" || t.source === "focus_symbol",
    });
  }

  if (targetSpecs.length === 0) {
    for (const entity of taskPlan.decomposition.entities) {
      pushTarget({
        kind: looksLikeFilePath(entity) ? "file" : "symbol",
        value: entity,
        fromStructuredOrFocus: false,
      });
    }
  }

  if (
    targetSpecs.length === 0 &&
    !taskPlan.decomposition.isNaturalLanguageTask &&
    !isOverview &&
    (isSimpleSymbolQuery(taskPlan.originalTask) || looksLikeFilePath(taskPlan.originalTask.trim()))
  ) {
    const val = taskPlan.originalTask.trim();
    pushTarget({
      kind: looksLikeFilePath(val) ? "file" : "symbol",
      value: val,
      fromStructuredOrFocus: false,
    });
  }

  const boundedTargets = targetSpecs.slice(0, 4);
  const wantsFlowPath =
    rels.has("flow_trace") ||
    hasExplicitFacet("upward_call_chain") ||
    (boundedTargets.length >= 2 &&
      (rels.has("callers") || rels.has("consumers") || rels.has("dependents") || rels.has("dependencies")));
  const wantsIncomingUsages =
    rels.has("callers") ||
    rels.has("consumers") ||
    rels.has("dependents") ||
    rels.has("impact") ||
    hasExplicitFacet("direct_callers") ||
    hasExplicitFacet("upward_call_chain") ||
    hasExplicitFacet("usages") ||
    hasExplicitFacet("dependents") ||
    boundedTargets.some((t) => t.kind === "http_endpoint");
  const wantsOutgoingEffects =
    rels.has("dependencies") || hasExplicitFacet("dependencies");
  const wantsTriggerConditions =
    rels.has("trigger_conditions") ||
    facets.has("trigger_conditions") ||
    taskPlan.unsupportedFacets.some((u) => u.facet === "trigger_conditions");
  const wantsStateTransition = rels.has("state_transition") || wantsTriggerConditions;
  const wantsSourceProof =
    !isStructured ||
    facets.has("definition") ||
    facets.has("implementation") ||
    facets.has("static_evidence") ||
    facets.has("identity");

  // 2. Entity identity & source proof obligations for explicit targets
  boundedTargets.forEach((target, index) => {
    const label = target.method ? `${target.method} ${target.value}` : target.value;
    const identityPriority: EvidenceObligationPriority =
      target.fromStructuredOrFocus || index < 2 ? "required" : "optional";
    obligations.push({
      obligationId: `ob:identity:${index + 1}`,
      kind: "entity_identity",
      priority: identityPriority,
      targetId: target.targetId,
      targetKind: target.kind,
      targetLabel: label,
      httpMethod: target.method,
    });

    if (wantsSourceProof) {
      const sourcePriority: EvidenceObligationPriority =
        target.fromStructuredOrFocus ||
        (!wantsFlowPath && index < 2) ||
        (wantsFlowPath && index === 0)
          ? "required"
          : "optional";
      obligations.push({
        obligationId: `ob:source:${index + 1}`,
        kind: "source_proof",
        priority: sourcePriority,
        targetId: target.targetId,
        targetKind: target.kind,
        targetLabel: label,
        httpMethod: target.method,
      });
    }
  });

  // 3. Architecture overview obligation
  if (isOverview) {
    obligations.push({
      obligationId: "ob:architecture:1",
      kind: "architecture_structure",
      priority: "required",
      targetKind: "overview",
      targetLabel: "repository_architecture",
    });
    if (!obligations.some((ob) => ob.kind === "source_proof")) {
      obligations.push({
        obligationId: "ob:source:overview",
        kind: "source_proof",
        priority: "required",
        targetKind: "overview",
        targetLabel: "architecture_entry_points",
      });
    }
    obligations.push({
      obligationId: "ob:path:architecture",
      kind: "relationship_path",
      priority: "optional",
      targetKind: "overview",
      targetLabel: "inter_module_relationships",
      minHops: 1,
    });
  } else if (taskPlan.decomposition.roles.length >= 2 && boundedTargets.length === 0) {
    obligations.push({
      obligationId: "ob:architecture:roles",
      kind: "architecture_structure",
      priority: "optional",
      targetKind: "overview",
      targetLabel: taskPlan.decomposition.roles.slice(0, 3).join("+"),
    });
  }

  // 4. Relationship path obligation (multi-hop flow trace or explicit upward call chain)
  if (wantsFlowPath) {
    const pathTargets = boundedTargets.map((t) => ({
      targetId: t.targetId,
      kind: t.kind,
      value: t.value,
      method: t.method,
    }));
    const requiredPath =
      rels.has("flow_trace") || hasExplicitFacet("upward_call_chain");
    obligations.push({
      obligationId: "ob:path:1",
      kind: "relationship_path",
      priority: requiredPath ? "required" : "optional",
      targetLabel:
        pathTargets.length > 0
          ? pathTargets.map((t) => (t.method ? `${t.method} ${t.value}` : t.value)).join(" -> ")
          : "task_relationship_path",
      pathTargets,
      minHops: pathTargets.length >= 2 ? pathTargets.length - 1 : rels.has("flow_trace") ? 2 : 1,
    });
  }

  // 5. Incoming usages obligation (callers, consumers, dependents, impact, HTTP endpoint callers)
  if (wantsIncomingUsages) {
    const usageTargets = boundedTargets.length > 0 ? boundedTargets.slice(0, 2) : [undefined];
    const exhaustiveNeeded =
      rels.has("impact") ||
      rels.has("callers") ||
      rels.has("consumers") ||
      rels.has("dependents") ||
      hasExplicitFacet("direct_callers") ||
      hasExplicitFacet("usages") ||
      hasExplicitFacet("dependents");
    usageTargets.forEach((target, idx) => {
      const label = target
        ? target.method
          ? `${target.method} ${target.value}`
          : target.value
        : "incoming_usages";
      obligations.push({
        obligationId: `ob:incoming:${idx + 1}`,
        kind: "incoming_usages",
        priority: idx === 0 || target?.fromStructuredOrFocus ? "required" : "optional",
        targetId: target?.targetId,
        targetKind: target?.kind,
        targetLabel: label,
        httpMethod: target?.method,
        requiresExhaustiveEnumeration: exhaustiveNeeded,
      });
    });
  }

  // 6. Outgoing effects obligation (dependencies or optional flow step)
  if (wantsOutgoingEffects || (rels.has("flow_trace") && boundedTargets.length > 0)) {
    const primary = boundedTargets[0];
    obligations.push({
      obligationId: "ob:outgoing:1",
      kind: "outgoing_effects",
      priority: wantsOutgoingEffects ? "required" : "optional",
      targetId: primary?.targetId,
      targetKind: primary?.kind,
      targetLabel: primary
        ? primary.method
          ? `${primary.method} ${primary.value}`
          : primary.value
        : "outgoing_effects",
      httpMethod: primary?.method,
    });
  }

  // 7. State/data transition & trigger condition obligation
  if (wantsStateTransition) {
    const primary = boundedTargets[0];
    obligations.push({
      obligationId: "ob:state:1",
      kind: "state_transition",
      priority: "required",
      targetId: primary?.targetId,
      targetKind: primary?.kind,
      targetLabel: primary
        ? primary.method
          ? `${primary.method} ${primary.value}`
          : primary.value
        : wantsTriggerConditions
          ? "trigger_conditions"
          : "state_transition",
      httpMethod: primary?.method,
      triggerConditionsRequested: wantsTriggerConditions,
    });
  }

  // 8. Runtime observation obligation (only when runtime_evidence is requested)
  if (runtimeRequested) {
    obligations.push({
      obligationId: "ob:runtime:1",
      kind: "runtime_observation",
      priority: "required",
      targetKind: "runtime",
      targetLabel: "runtime_evidence",
    });
  }

  // 9. Fallback for unclassified free-form tasks with no explicit targets or overview
  if (obligations.length === 0) {
    obligations.push(
      {
        obligationId: "ob:identity:fallback",
        kind: "entity_identity",
        priority: "required",
        targetKind: "entity",
        targetLabel: "query_anchor",
      },
      {
        obligationId: "ob:source:fallback",
        kind: "source_proof",
        priority: "required",
        targetKind: "entity",
        targetLabel: "query_anchor",
      }
    );
  }

  return obligations;
}

function extractSymbolSpans(
  units: ContextUnitEntry[]
): Array<{ symbolId: string; fileId: number; startLine: number; endLine: number }> {
  const out: Array<{ symbolId: string; fileId: number; startLine: number; endLine: number }> = [];
  for (const u of units) {
    if (u.entityType !== "symbol" || u.fileId === null) continue;
    const startLine = u.lineRange?.startLine;
    const endLine = u.lineRange?.endLine;
    if (
      typeof startLine === "number" &&
      typeof endLine === "number" &&
      startLine > 0 &&
      endLine >= startLine
    ) {
      out.push({ symbolId: u.entityId, fileId: u.fileId, startLine, endLine });
    }
  }
  return out;
}

function resolveTargetIdentities(
  spec: {
    kind?: PlannedEvidenceObligation["targetKind"];
    value: string;
    method?: string;
  },
  input: EvaluateTaskObligationsInput,
  constrainedPaths: ReadonlySet<string>
): ResolvedTargetMatch {
  const value = spec.value.trim();
  const normValue = normalizePath(value);
  const symbolUnits = input.units.filter((u) => u.entityType === "symbol");
  const fileUnits = input.units.filter((u) => u.entityType === "file");

  if (spec.kind === "http_endpoint") {
    const endpointMatches = (input.endpointTargets ?? []).filter(
      (t) =>
        (!spec.method || t.method.toUpperCase() === spec.method.toUpperCase()) &&
        t.endpointPath === value
    );
    const ambiguousWarning = input.warnings.some(
      (w) =>
        w.startsWith(`endpoint_literal_handler_ambiguous:${spec.method ?? ""}:${value}:`) ||
        w.startsWith("endpoint_literal_handler_ambiguous:")
    );
    const symbolIds = unique(endpointMatches.map((t) => t.symbolId));
    const matchedUnits = symbolUnits.filter((u) => symbolIds.includes(u.entityId));
    const fileIds = unique(
      matchedUnits.map((u) => (u.fileId !== null ? String(u.fileId) : ""))
    ).map(Number);
    const relativePaths = unique(
      matchedUnits.map((u) => u.relativePath ?? "").filter(Boolean)
    );
    const ambiguous = ambiguousWarning || symbolIds.length > 1;
    return {
      symbolIds,
      symbolSpans: extractSymbolSpans(matchedUnits),
      fileIds,
      relativePaths,
      unitIds: matchedUnits.map((u) => u.unitId),
      ambiguous,
      reasons: ambiguous ? ["ambiguous_target"] : [],
    };
  }

  if (spec.kind === "file" || looksLikeFilePath(value)) {
    const exactFileUnits = fileUnits.filter(
      (u) => u.relativePath && normalizePath(u.relativePath) === normValue
    );
    const exactRelevant = input.relevantFiles.filter(
      (f) => normalizePath(f.relativePath) === normValue
    );
    if (exactFileUnits.length > 0 || exactRelevant.length > 0) {
      const paths = unique([
        ...exactFileUnits.map((u) => u.relativePath ?? ""),
        ...exactRelevant.map((f) => f.relativePath),
      ]);
      const fileIds = unique([
        ...exactFileUnits.map((u) => (u.fileId !== null ? String(u.fileId) : "")),
        ...exactRelevant.map((f) => (f.fileId !== null ? String(f.fileId) : "")),
      ]).map(Number);
      const declaredSymbols = symbolUnits.filter(
        (u) =>
          (u.fileId !== null && fileIds.includes(u.fileId)) ||
          (u.relativePath !== null && paths.includes(u.relativePath))
      );
      return {
        symbolIds: unique(declaredSymbols.map((u) => u.entityId)),
        symbolSpans: extractSymbolSpans(declaredSymbols),
        fileIds,
        relativePaths: paths,
        unitIds: unique(exactFileUnits.map((u) => u.unitId)),
        ambiguous: false,
        reasons: [],
      };
    }

    // Basename match when no directory separator was provided
    if (!normValue.includes("/")) {
      const baseFiles = input.relevantFiles.filter(
        (f) => basenameOf(f.relativePath).toLowerCase() === normValue.toLowerCase()
      );
      const baseUnits = fileUnits.filter(
        (u) => u.relativePath && basenameOf(u.relativePath).toLowerCase() === normValue.toLowerCase()
      );
      const distinctPaths = unique([
        ...baseFiles.map((f) => normalizePath(f.relativePath)),
        ...baseUnits.map((u) => normalizePath(u.relativePath ?? "")),
      ]);
      const fileIds = unique([
        ...baseFiles.map((f) => (f.fileId !== null ? String(f.fileId) : "")),
        ...baseUnits.map((u) => (u.fileId !== null ? String(u.fileId) : "")),
      ]).map(Number);
      const ambiguous = distinctPaths.length > 1;
      const baseSymbols = symbolUnits.filter(
        (u) => u.relativePath && distinctPaths.includes(normalizePath(u.relativePath))
      );
      return {
        symbolIds: unique(baseSymbols.map((u) => u.entityId)),
        symbolSpans: extractSymbolSpans(baseSymbols),
        fileIds,
        relativePaths: distinctPaths,
        unitIds: unique(baseUnits.map((u) => u.unitId)),
        ambiguous,
        reasons: ambiguous ? ["ambiguous_target"] : [],
      };
    }

    return {
      symbolIds: [],
      symbolSpans: [],
      fileIds: [],
      relativePaths: [],
      unitIds: [],
      ambiguous: false,
      reasons: [],
    };
  }

  // Symbol or entity exact identity matching (NEVER fuzzy keyword scoring)
  const exactIdMatches = symbolUnits.filter((u) => u.entityId === value);
  if (exactIdMatches.length > 0) {
    return {
      symbolIds: unique(exactIdMatches.map((u) => u.entityId)),
      symbolSpans: extractSymbolSpans(exactIdMatches),
      fileIds: unique(
        exactIdMatches.map((u) => (u.fileId !== null ? String(u.fileId) : ""))
      ).map(Number),
      relativePaths: unique(exactIdMatches.map((u) => u.relativePath ?? "").filter(Boolean)),
      unitIds: unique(exactIdMatches.map((u) => u.unitId)),
      ambiguous: false,
      reasons: [],
    };
  }

  let exactNameMatches = symbolUnits.filter((u) => {
    if (u.title === value) return true;
    const qn = typeof u.metadata?.qualifiedName === "string" ? u.metadata.qualifiedName : "";
    return qn === value;
  });

  if (constrainedPaths.size > 0 && exactNameMatches.length > 1) {
    const narrowed = exactNameMatches.filter(
      (u) => u.relativePath && constrainedPaths.has(normalizePath(u.relativePath))
    );
    if (narrowed.length > 0) exactNameMatches = narrowed;
  }

  const narrowedByPath =
    constrainedPaths.size > 0 && exactNameMatches.length === 1;
  const warningAmbiguous =
    !narrowedByPath &&
    input.warnings.some(
      (w) =>
        w.startsWith(`focus_symbol_ambiguous:${value}:`) ||
        w.startsWith(`structural_slice_target_ambiguous:`)
    );
  const reasonAmbiguous =
    !narrowedByPath && exactNameMatches.some((u) => u.relevanceReasons.includes("ambiguous"));
  const distinctSymbolIds = unique(exactNameMatches.map((u) => u.entityId));
  const distinctFiles = unique(
    exactNameMatches.map((u) => u.relativePath ?? "").filter(Boolean)
  );
  const ambiguous =
    warningAmbiguous ||
    (distinctSymbolIds.length > 1 && (distinctFiles.length > 1 || reasonAmbiguous));

  return {
    symbolIds: distinctSymbolIds,
    symbolSpans: extractSymbolSpans(exactNameMatches),
    fileIds: unique(
      exactNameMatches.map((u) => (u.fileId !== null ? String(u.fileId) : ""))
    ).map(Number),
    relativePaths: distinctFiles,
    unitIds: unique(exactNameMatches.map((u) => u.unitId)),
    ambiguous,
    reasons: ambiguous ? ["ambiguous_target"] : [],
  };
}

function collectTruncationSignals(input: EvaluateTaskObligationsInput) {
  const omissionReasons = new Set(input.omittedItems.map((o) => o.reason));
  const warnings = input.warnings;

  const filesOrSymbolsTruncated =
    omissionReasons.has("max_files_limit_reached") ||
    omissionReasons.has("max_symbols_limit_reached") ||
    omissionReasons.has("knowledge_search_source_truncated") ||
    omissionReasons.has("knowledge_search_candidate_limit") ||
    warnings.some(
      (w) =>
        w.startsWith("knowledge_search_truncated:") ||
        w.startsWith("literal_search_truncated:") ||
        w.startsWith("focus_anchor_limit_reached:") ||
        w.startsWith("task_lane_truncated:") ||
        w.startsWith("endpoint_literal_candidates_truncated:")
    );

  const excerptsTruncated =
    omissionReasons.has("max_excerpts_limit_reached") ||
    omissionReasons.has("max_bytes_read_limit_reached") ||
    omissionReasons.has("max_doc_excerpts_limit_reached") ||
    Array.from(omissionReasons).some((r) => r.includes("token_budget"));

  const edgesTruncated =
    omissionReasons.has("max_graph_edges_limit_reached") ||
    omissionReasons.has("graph_neighborhood_truncated") ||
    warnings.some(
      (w) =>
        w.startsWith("graph_expansion_truncated:") ||
        w.startsWith("graph_edges_truncated:")
    );

  const staleWarning = warnings.some(
    (w) => w.startsWith("stale_") || w.includes("reference_index_not_current")
  );

  return {
    filesOrSymbolsTruncated,
    excerptsTruncated,
    edgesTruncated,
    staleWarning,
  };
}

function evaluateVerifiedPathConnectivity(
  verifiedEdges: ContextRelationshipEntry[],
  targetNodeSets: Array<Set<string>>,
  minHops: number
): {
  connectedAll: boolean;
  touchedEdges: ContextRelationshipEntry[];
  maxObservedHops: number;
  directionMismatch: boolean;
} {
  if (verifiedEdges.length === 0) {
    return { connectedAll: false, touchedEdges: [], maxObservedHops: 0, directionMismatch: false };
  }

  type Step = { next: string; edge: ContextRelationshipEntry };
  const forward = new Map<string, Step[]>();
  const undirected = new Map<string, Step[]>();
  const push = (m: Map<string, Step[]>, a: string, step: Step) => {
    const list = m.get(a);
    if (list) list.push(step);
    else m.set(a, [step]);
  };
  // Deterministic ordering of adjacency by edge id.
  const sortedEdges = [...verifiedEdges].sort((x, y) => x.edgeId.localeCompare(y.edgeId));
  for (const edge of sortedEdges) {
    if (!edge.toNodeId) continue;
    push(forward, edge.fromNodeId, { next: edge.toNodeId, edge });
    push(undirected, edge.fromNodeId, { next: edge.toNodeId, edge });
    push(undirected, edge.toNodeId, { next: edge.fromNodeId, edge });
  }

  const shortestPath = (
    adj: Map<string, Step[]>,
    startSet: Set<string>,
    goalSet: Set<string>
  ): ContextRelationshipEntry[] | null => {
    if (startSet.size === 0 || goalSet.size === 0) return null;
    const visited = new Set<string>(startSet);
    const queue: Array<{ node: string; edges: ContextRelationshipEntry[] }> = [];
    for (const s of [...startSet].sort()) queue.push({ node: s, edges: [] });
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.edges.length >= 6) continue;
      for (const step of adj.get(cur.node) ?? []) {
        const nextEdges = [...cur.edges, step.edge];
        if (goalSet.has(step.next)) return nextEdges;
        if (!visited.has(step.next)) {
          visited.add(step.next);
          queue.push({ node: step.next, edges: nextEdges });
        }
      }
    }
    return null;
  };

  if (targetNodeSets.length >= 2) {
    // Explicit multi-anchor path: anchors are an ORDERED chain following the requested direction.
    // Every consecutive pair must be joined by a directed verified path (from anchor i to anchor i+1).
    const pathEdges = new Map<string, ContextRelationshipEntry>();
    let connectedSegments = 0;
    let directionMismatch = false;
    for (let i = 0; i + 1 < targetNodeSets.length; i++) {
      const seg = shortestPath(forward, targetNodeSets[i]!, targetNodeSets[i + 1]!);
      if (!seg || seg.length === 0) {
        if (shortestPath(undirected, targetNodeSets[i]!, targetNodeSets[i + 1]!)) {
          directionMismatch = true;
        }
        break; // Only a contiguous connected prefix counts as useful partial evidence.
      }
      connectedSegments++;
      for (const e of seg) pathEdges.set(e.edgeId, e);
    }
    const edges = Array.from(pathEdges.values());
    return {
      connectedAll:
        connectedSegments === targetNodeSets.length - 1 && edges.length >= Math.max(1, minHops),
      touchedEdges: edges,
      maxObservedHops: edges.length,
      directionMismatch,
    };
  }

  // Single or untargeted anchor: report ONE deepest verified chain (<= 4 hops), so completeness
  // requires proof of exactly the reported chain edges rather than every nearby edge.
  const roots = targetNodeSets.length === 1 ? [...targetNodeSets[0]!].sort() : [...undirected.keys()].sort();
  let best: ContextRelationshipEntry[] = [];
  for (const root of roots.slice(0, 8)) {
    const visited = new Set<string>([root]);
    const queue: Array<{ node: string; edges: ContextRelationshipEntry[] }> = [{ node: root, edges: [] }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.edges.length > best.length) best = cur.edges;
      if (cur.edges.length >= 4) continue;
      for (const step of undirected.get(cur.node) ?? []) {
        if (!visited.has(step.next)) {
          visited.add(step.next);
          queue.push({ node: step.next, edges: [...cur.edges, step.edge] });
        }
      }
    }
  }
  return {
    connectedAll: best.length >= Math.max(1, minHops),
    touchedEdges: best,
    maxObservedHops: best.length,
    directionMismatch: false,
  };
}

/**
 * Computes task-relative sufficiency strictly from evaluated obligations.
 * Never claims global project completeness (`scope: "task_plan"`).
 */
export function computeTaskSufficiency(
  obligations: EvidenceObligationCoverage[]
): TaskSufficiencySummary {
  const required = obligations.filter((o) => o.priority === "required");
  const optional = obligations.filter((o) => o.priority === "optional");

  const isObligationSatisfied = (o: EvidenceObligationCoverage): boolean =>
    o.status === "satisfied" &&
    o.verification === "verified" &&
    (o.delivery === "delivered" || o.delivery === "partial");

  const requiredSatisfied = required.filter(isObligationSatisfied).length;
  const optionalSatisfied = optional.filter(isObligationSatisfied).length;
  const unsatisfiedRequired = required.filter((o) => !isObligationSatisfied(o));

  const blockingReasons = unique(
    unsatisfiedRequired.flatMap((o) => o.reasons)
  ).slice(0, 6);

  const hasStale = unsatisfiedRequired.some(
    (o) => o.status === "stale" || o.verification === "stale" || o.enumeration === "stale"
  );
  const hasAmbiguous = unsatisfiedRequired.some(
    (o) => o.status === "ambiguous" || o.verification === "ambiguous"
  );
  const hasUnsupported = unsatisfiedRequired.some(
    (o) =>
      o.status === "unsupported" ||
      o.verification === "unsupported" ||
      (o.enumeration === "unsupported" && o.status !== "satisfied")
  );
  const hasDeferred = unsatisfiedRequired.some(
    (o) =>
      o.delivery === "deferred" ||
      o.reasons.includes("deferred_to_continuation") ||
      o.reasons.includes("partially_deferred_to_continuation")
  );
  const hasTruncated = unsatisfiedRequired.some(
    (o) =>
      o.status === "truncated" ||
      o.reasons.includes("resource_limit_reached") ||
      o.reasons.includes("enumeration_truncated_by_resource_limit")
  );

  let status: TaskSufficiencyStatus;
  if (required.length > 0 && requiredSatisfied === required.length) {
    status = "sufficient";
  } else if (
    requiredSatisfied === 0 &&
    !unsatisfiedRequired.some((o) => o.verification === "verified" && o.delivery !== "none") &&
    (hasStale || hasAmbiguous || hasUnsupported)
  ) {
    status = "blocked";
  } else if (
    requiredSatisfied > 0 ||
    unsatisfiedRequired.some((o) => o.status === "partial" || o.verification === "verified")
  ) {
    status = "partially_sufficient";
  } else {
    status = "insufficient";
  }

  let stoppingReason: TaskStoppingReason;
  if (status === "sufficient") {
    stoppingReason = "required_obligations_satisfied";
  } else if (hasStale) {
    stoppingReason = "stale_index_or_source";
  } else if (hasAmbiguous) {
    stoppingReason = "ambiguous_target";
  } else if (hasUnsupported) {
    stoppingReason = "unsupported_semantics";
  } else if (hasDeferred) {
    stoppingReason = "deferred_to_continuation";
  } else if (hasTruncated) {
    stoppingReason = "resource_limit_reached";
  } else {
    stoppingReason = "missing_evidence";
  }

  const exhaustive =
    required.length > 0 &&
    requiredSatisfied === required.length &&
    required.every((o) => o.enumeration === "exhausted") &&
    !obligations.some((o) => o.delivery === "deferred" || o.delivery === "partial");

  return {
    scope: "task_plan",
    status,
    exhaustive,
    requiredSatisfied,
    requiredTotal: required.length,
    optionalSatisfied,
    optionalTotal: optional.length,
    stoppingReason,
    blockingReasons,
  };
}

/**
 * Evaluates derived TaskPlan obligations strictly against exact identities and verified evidence.
 * Candidate scores and fuzzy keyword matches are never treated as verification.
 */
export function evaluateTaskEvidenceObligations(
  input: EvaluateTaskObligationsInput
): {
  obligations: EvidenceObligationCoverage[];
  sufficiency: TaskSufficiencySummary;
} {
  const planned = deriveTaskEvidenceObligations(input.taskPlan, {
    runtimeRequested: input.runtimeRequested,
  });
  const trunc = collectTruncationSignals(input);

  // Explicit file constraints from taskPlan (for disambiguating symbol targets when a file is also specified)
  const constrainedPaths = new Set<string>(
    [
      ...input.taskPlan.constraints.includePaths,
      ...input.taskPlan.targets
        .filter((t) => t.kind === "file")
        .map((t) => t.value),
    ].map(normalizePath)
  );

  const verifiedExcerpts = input.excerpts.filter(
    (e) => !e.stale && typeof e.sourceFingerprint === "string" && e.sourceFingerprint.length > 0
  );
  const staleExcerpts = input.excerpts.filter((e) => e.stale === true);
  const verifiedRelationships = input.relationships.filter((r) => Boolean(r.verifiedSite));

  const targetCache = new Map<string, ResolvedTargetMatch>();
  const getTargetMatch = (
    kind: PlannedEvidenceObligation["targetKind"],
    value: string | undefined,
    method?: string
  ): ResolvedTargetMatch | null => {
    if (!value || kind === "overview" || kind === "runtime" || value === "query_anchor") {
      return null;
    }
    const key = `${kind ?? "entity"}:${method ?? ""}:${value}`;
    let hit = targetCache.get(key);
    if (!hit) {
      hit = resolveTargetIdentities({ kind, value, method }, input, constrainedPaths);
      targetCache.set(key, hit);
    }
    return hit;
  };

  const evaluated: EvidenceObligationCoverage[] = planned.map((plan) => {
    const rawTargetValue =
      plan.httpMethod && plan.targetLabel?.startsWith(`${plan.httpMethod} `)
        ? plan.targetLabel.slice(plan.httpMethod.length + 1)
        : plan.targetLabel;
    const resolved = getTargetMatch(plan.targetKind, rawTargetValue, plan.httpMethod);

    // 1. ENTITY IDENTITY
    if (plan.kind === "entity_identity") {
      if (resolved) {
        const entityIds = unique([
          ...resolved.symbolIds.map((id) => `sym:${id}`),
          ...(resolved.symbolIds.length === 0 ? resolved.fileIds.map((id) => `file:${id}`) : []),
        ]);
        const unitEvidenceIds = resolved.unitIds.map((id) => `unit:${id}`);
        if (resolved.ambiguous) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            ...(entityIds.length ? { resolvedEntityIds: entityIds.slice(0, 6) } : {}),
            status: "ambiguous",
            verification: "ambiguous",
            enumeration: trunc.filesOrSymbolsTruncated ? "partial" : "exhausted",
            delivery: unitEvidenceIds.length > 0 ? "delivered" : "none",
            counts: {
              discovered: entityIds.length,
              verified: 0,
              delivered: 0,
              deferred: 0,
            },
            ...(unitEvidenceIds.length ? { evidenceIds: unitEvidenceIds } : {}),
            reasons: ["ambiguous_target"],
          };
        }
        if (entityIds.length > 0) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            resolvedEntityIds: entityIds.slice(0, 6),
            status: "satisfied",
            verification: "verified",
            enumeration: trunc.filesOrSymbolsTruncated ? "partial" : "exhausted",
            delivery: "delivered",
            counts: {
              discovered: entityIds.length,
              verified: entityIds.length,
              delivered: entityIds.length,
              deferred: 0,
            },
            evidenceIds: entityIds,
            reasons: [],
          };
        }
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: trunc.filesOrSymbolsTruncated ? "truncated" : "missing",
          verification: "none",
          enumeration: trunc.filesOrSymbolsTruncated ? "partial" : "exhausted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: trunc.filesOrSymbolsTruncated
            ? ["target_not_resolved", "resource_limit_reached"]
            : ["target_not_resolved"],
        };
      }

      // Generic anchor (unclassified free-form query with no explicit target)
      const anchorUnits = input.units.filter(
        (u) => u.entityType === "symbol" || u.entityType === "file"
      );
      const anchorEntityIds = unique(
        anchorUnits.map((u) =>
          u.entityType === "symbol" ? `sym:${u.entityId}` : u.fileId !== null ? `file:${u.fileId}` : `unit:${u.unitId}`
        )
      );
      const count = anchorEntityIds.length;
      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: count > 0 ? "satisfied" : trunc.filesOrSymbolsTruncated ? "truncated" : "missing",
        verification: count > 0 ? "verified" : "none",
        enumeration: "partial",
        delivery: count > 0 ? "delivered" : "none",
        counts: { discovered: count, verified: count, delivered: count, deferred: 0 },
        evidenceIds: anchorEntityIds,
        reasons: count > 0 ? [] : ["no_matching_entities"],
      };
    }

    // 2. SOURCE PROOF
    if (plan.kind === "source_proof") {
      if (resolved) {
        if (resolved.ambiguous) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: "ambiguous",
            verification: "ambiguous",
            enumeration: trunc.excerptsTruncated ? "partial" : "exhausted",
            delivery: "none",
            counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
            reasons: ["ambiguous_target"],
          };
        }
        if (resolved.symbolIds.length === 0 && resolved.fileIds.length === 0 && resolved.relativePaths.length === 0) {
          // Strict check: verified excerpts for UNRELATED symbols/files MUST NOT satisfy this obligation!
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: trunc.filesOrSymbolsTruncated || trunc.excerptsTruncated ? "truncated" : "missing",
            verification: "none",
            enumeration: trunc.filesOrSymbolsTruncated || trunc.excerptsTruncated ? "partial" : "exhausted",
            delivery: "none",
            counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
            reasons: ["target_not_resolved"],
          };
        }

        const symSet = new Set(resolved.symbolIds);
        const fileIdSet = new Set(resolved.fileIds);
        const pathSet = new Set(resolved.relativePaths.map(normalizePath));
        const isFileTarget = plan.targetKind === "file";

        const matchesExcerpt = (ex: SourceExcerptEntry): boolean => {
          if (!isFileTarget && symSet.size > 0) {
            if (ex.associatedSymbolIds.some((id) => symSet.has(id))) return true;
            return resolved.symbolSpans.some(
              (span) =>
                span.fileId === ex.fileId &&
                ex.startLine <= span.startLine &&
                ex.endLine >= span.endLine
            );
          }
          return (
            fileIdSet.has(ex.fileId) ||
            pathSet.has(normalizePath(ex.relativePath)) ||
            ex.associatedSymbolIds.some((id) => symSet.has(id))
          );
        };

        const matchedVerified = verifiedExcerpts.filter(matchesExcerpt);
        const matchedStale = staleExcerpts.filter(matchesExcerpt);

        if (matchedVerified.length > 0) {
          const ids = matchedVerified.map((e) => `excerpt:${e.excerptId}`);
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: matchedStale.length > 0 ? "stale" : "satisfied",
            verification: "verified",
            enumeration: trunc.excerptsTruncated ? "partial" : "exhausted",
            delivery: "delivered",
            counts: {
              discovered: matchedVerified.length + matchedStale.length,
              verified: matchedVerified.length,
              delivered: matchedVerified.length,
              deferred: 0,
            },
            evidenceIds: ids,
            reasons: matchedStale.length > 0 ? ["stale_source_or_index"] : [],
          };
        }

        if (matchedStale.length > 0 || trunc.staleWarning) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: "stale",
            verification: "stale",
            enumeration: "stale",
            delivery: "none",
            counts: { discovered: matchedStale.length, verified: 0, delivered: 0, deferred: 0 },
            reasons: ["stale_source_or_index"],
          };
        }

        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: trunc.excerptsTruncated ? "truncated" : "missing",
          verification: "none",
          enumeration: trunc.excerptsTruncated ? "partial" : "exhausted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: trunc.excerptsTruncated
            ? ["no_verified_source_proof", "resource_limit_reached"]
            : ["no_verified_source_proof"],
        };
      }

      // Overview or generic anchor source proof
      if (verifiedExcerpts.length > 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "satisfied",
          verification: "verified",
          enumeration: "partial",
          delivery: "delivered",
          counts: {
            discovered: verifiedExcerpts.length + staleExcerpts.length,
            verified: verifiedExcerpts.length,
            delivered: verifiedExcerpts.length,
            deferred: 0,
          },
          evidenceIds: verifiedExcerpts.map((e) => `excerpt:${e.excerptId}`),
          reasons: [],
        };
      }
      if (staleExcerpts.length > 0 || trunc.staleWarning) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "stale",
          verification: "stale",
          enumeration: "stale",
          delivery: "none",
          counts: { discovered: staleExcerpts.length, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["stale_source_or_index"],
        };
      }
      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: trunc.excerptsTruncated ? "truncated" : "missing",
        verification: "none",
        enumeration: trunc.excerptsTruncated ? "partial" : "not_attempted",
        delivery: "none",
        counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
        reasons: trunc.excerptsTruncated
          ? ["no_verified_source_proof", "resource_limit_reached"]
          : ["no_verified_source_proof"],
      };
    }

    // 3. RELATIONSHIP PATH
    if (plan.kind === "relationship_path") {
      const pathTargets = plan.pathTargets ?? [];
      const targetNodeSets: Array<Set<string>> = [];
      let anyAmbiguous = false;
      let unresolvedCount = 0;

      for (const pt of pathTargets) {
        const m = getTargetMatch(pt.kind, pt.value, pt.method);
        if (!m) continue;
        if (m.ambiguous) anyAmbiguous = true;
        const nodes = new Set<string>();
        for (const sid of m.symbolIds) nodes.add(`sym:${sid}`);
        if (pt.kind === "file") {
          for (const fid of m.fileIds) nodes.add(`file:${fid}`);
        }
        if (nodes.size === 0) {
          unresolvedCount++;
        } else {
          targetNodeSets.push(nodes);
        }
      }

      if (anyAmbiguous && targetNodeSets.length === 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "ambiguous",
          verification: "ambiguous",
          enumeration: trunc.edgesTruncated ? "partial" : "not_attempted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["ambiguous_target"],
        };
      }

      // If explicit path targets were given and NONE resolved, unrelated verified edges MUST NOT satisfy!
      if (pathTargets.length > 0 && targetNodeSets.length === 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: trunc.edgesTruncated ? "truncated" : "missing",
          verification: "none",
          enumeration: trunc.edgesTruncated ? "partial" : "exhausted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["target_not_resolved"],
        };
      }

      const pathEval = evaluateVerifiedPathConnectivity(
        verifiedRelationships,
        targetNodeSets,
        plan.minHops ?? 1
      );
      const unverifiedCandidateCount = input.relationships.filter(
        (r) => !r.verifiedSite && r.resolutionStatus === "resolved"
      ).length;
      const enumeration: EvidenceEnumerationStatus =
        trunc.staleWarning
          ? "stale"
          : trunc.edgesTruncated || unverifiedCandidateCount > 0 || pathTargets.length === 0
            ? "partial"
            : "exhausted";

      const edgeIds = pathEval.touchedEdges.map((e) => `edge:${e.edgeId}`);

      if (pathEval.connectedAll && unresolvedCount === 0 && !anyAmbiguous) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "satisfied",
          verification: "verified",
          enumeration,
          delivery: "delivered",
          counts: {
            discovered: pathEval.touchedEdges.length + unverifiedCandidateCount,
            verified: pathEval.touchedEdges.length,
            delivered: pathEval.touchedEdges.length,
            deferred: 0,
          },
          evidenceIds: edgeIds,
          reasons: [],
        };
      }

      if (pathEval.touchedEdges.length > 0) {
        const reasons = ["partial_path_only"];
        if (anyAmbiguous) reasons.push("ambiguous_target");
        if (pathEval.directionMismatch) reasons.push("path_direction_mismatch");
        if (unresolvedCount > 0) reasons.push("unresolved_path_endpoint");
        if (trunc.edgesTruncated) reasons.push("resource_limit_reached");
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "partial",
          verification: "verified",
          enumeration,
          delivery: "delivered",
          counts: {
            discovered: pathEval.touchedEdges.length + unverifiedCandidateCount,
            verified: pathEval.touchedEdges.length,
            delivered: pathEval.touchedEdges.length,
            deferred: 0,
          },
          evidenceIds: edgeIds,
          reasons,
        };
      }

      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: anyAmbiguous ? "ambiguous" : trunc.edgesTruncated ? "truncated" : "missing",
        verification: anyAmbiguous ? "ambiguous" : "none",
        enumeration,
        delivery: "none",
        counts: { discovered: unverifiedCandidateCount, verified: 0, delivered: 0, deferred: 0 },
        reasons: unique([
          anyAmbiguous ? "ambiguous_target" : "no_verified_relationship_path",
          ...(pathEval.directionMismatch ? ["path_direction_mismatch"] : []),
          ...(trunc.edgesTruncated ? ["resource_limit_reached"] : []),
        ]),
      };
    }

    // 4. INCOMING USAGES
    if (plan.kind === "incoming_usages") {
      if (resolved?.ambiguous) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "ambiguous",
          verification: "ambiguous",
          enumeration: trunc.edgesTruncated ? "partial" : "not_attempted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["ambiguous_target"],
        };
      }

      if (resolved && resolved.symbolIds.length === 0 && resolved.fileIds.length === 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: trunc.filesOrSymbolsTruncated || trunc.edgesTruncated ? "truncated" : "missing",
          verification: "none",
          enumeration: trunc.filesOrSymbolsTruncated || trunc.edgesTruncated ? "partial" : "exhausted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["target_not_resolved"],
        };
      }

      const targetNodes = new Set<string>();
      if (resolved) {
        for (const sid of resolved.symbolIds) targetNodes.add(`sym:${sid}`);
        if (plan.targetKind === "file" || resolved.symbolIds.length === 0) {
          for (const fid of resolved.fileIds) targetNodes.add(`file:${fid}`);
        }
      }

      const matchingAll = input.relationships.filter(
        (r) =>
          INCOMING_USAGE_EDGE_TYPES.has(r.edgeType) &&
          r.toNodeId !== null &&
          (targetNodes.size === 0 || targetNodes.has(r.toNodeId))
      );
      const matchingVerified = matchingAll.filter((r) => Boolean(r.verifiedSite));
      const matchingAmbiguous = matchingAll.filter((r) => r.resolutionStatus === "ambiguous");
      const matchingUnverifiedResolved = matchingAll.filter(
        (r) => !r.verifiedSite && r.resolutionStatus === "resolved"
      );

      // Check if endpoint target coverage explicitly tracked incoming enumeration status
      const endpointCov = resolved
        ? (input.endpointTargets ?? []).find((t) => resolved.symbolIds.includes(t.symbolId))
        : undefined;
      const endpointEnumStatus = endpointCov?.facets?.directCallers?.enumeration?.status;

      const isStale = trunc.staleWarning || endpointEnumStatus === "stale";
      const isTruncated =
        trunc.edgesTruncated ||
        endpointEnumStatus === "partial" ||
        matchingUnverifiedResolved.length > 0;
      const enumeration: EvidenceEnumerationStatus = isStale
        ? "stale"
        : isTruncated
          ? "partial"
          : endpointEnumStatus === "exhausted" || resolved !== null
            ? "exhausted"
            : "partial";

      const evidenceIds = matchingVerified.map((r) => `edge:${r.edgeId}`);

      if (matchingVerified.length > 0) {
        const status: EvidenceObligationStatus = isStale
          ? "stale"
          : plan.requiresExhaustiveEnumeration && isTruncated
            ? "truncated"
            : "satisfied";
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status,
          verification: "verified",
          enumeration,
          delivery: "delivered",
          counts: {
            discovered: matchingAll.length,
            verified: matchingVerified.length,
            delivered: matchingVerified.length,
            deferred: 0,
          },
          evidenceIds,
          reasons: unique([
            ...(isStale ? ["stale_source_or_index"] : []),
            ...(plan.requiresExhaustiveEnumeration && isTruncated
              ? ["enumeration_truncated_by_resource_limit"]
              : []),
          ]),
        };
      }

      if (isStale) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "stale",
          verification: "stale",
          enumeration: "stale",
          delivery: "none",
          counts: { discovered: matchingAll.length, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["stale_source_or_index"],
        };
      }

      if (matchingAmbiguous.length > 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "ambiguous",
          verification: "ambiguous",
          enumeration,
          delivery: "none",
          counts: { discovered: matchingAll.length, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["ambiguous_references"],
        };
      }

      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetId ? { targetId: plan.targetId } : {}),
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: isTruncated ? "truncated" : "missing",
        verification: "none",
        enumeration,
        delivery: "none",
        counts: { discovered: matchingAll.length, verified: 0, delivered: 0, deferred: 0 },
        reasons: isTruncated
          ? ["no_verified_incoming_usages", "resource_limit_reached"]
          : ["no_verified_incoming_usages"],
      };
    }

    // 5. OUTGOING EFFECTS
    if (plan.kind === "outgoing_effects") {
      if (resolved?.ambiguous) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "ambiguous",
          verification: "ambiguous",
          enumeration: trunc.edgesTruncated ? "partial" : "not_attempted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["ambiguous_target"],
        };
      }

      if (resolved && resolved.symbolIds.length === 0 && resolved.fileIds.length === 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: trunc.edgesTruncated ? "truncated" : "missing",
          verification: "none",
          enumeration: trunc.edgesTruncated ? "partial" : "exhausted",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["target_not_resolved"],
        };
      }

      const sourceNodes = new Set<string>();
      if (resolved) {
        for (const sid of resolved.symbolIds) sourceNodes.add(`sym:${sid}`);
        if (plan.targetKind === "file" || resolved.symbolIds.length === 0) {
          for (const fid of resolved.fileIds) sourceNodes.add(`file:${fid}`);
        }
      }

      const matchingAll = input.relationships.filter(
        (r) =>
          OUTGOING_EFFECT_EDGE_TYPES.has(r.edgeType) &&
          (sourceNodes.size === 0 || sourceNodes.has(r.fromNodeId))
      );
      const matchingVerified = matchingAll.filter((r) => Boolean(r.verifiedSite));
      const matchingUnverifiedResolved = matchingAll.filter(
        (r) => !r.verifiedSite && r.resolutionStatus === "resolved"
      );
      const enumeration: EvidenceEnumerationStatus = trunc.staleWarning
        ? "stale"
        : trunc.edgesTruncated || matchingUnverifiedResolved.length > 0
          ? "partial"
          : "exhausted";

      if (matchingVerified.length > 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "satisfied",
          verification: "verified",
          enumeration,
          delivery: "delivered",
          counts: {
            discovered: matchingAll.length,
            verified: matchingVerified.length,
            delivered: matchingVerified.length,
            deferred: 0,
          },
          evidenceIds: matchingVerified.map((r) => `edge:${r.edgeId}`),
          reasons: [],
        };
      }

      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetId ? { targetId: plan.targetId } : {}),
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: trunc.edgesTruncated ? "truncated" : "missing",
        verification: "none",
        enumeration,
        delivery: "none",
        counts: { discovered: matchingAll.length, verified: 0, delivered: 0, deferred: 0 },
        reasons: trunc.edgesTruncated
          ? ["no_verified_outgoing_effects", "resource_limit_reached"]
          : ["no_verified_outgoing_effects"],
      };
    }

    // 6. STATE / DATA TRANSITIONS & TRIGGER CONDITIONS
    if (plan.kind === "state_transition") {
      const symSet = new Set(resolved?.symbolIds ?? []);
      const fileIdSet = new Set(resolved?.fileIds ?? []);
      const verifiedSlices = (input.structuralSlices ?? []).filter(
        (s) => s.status === "verified" && Boolean(s.sourceFingerprint)
      );
      const staleSlices = (input.structuralSlices ?? []).filter((s) => s.status === "stale");
      const allFw = [
        ...(input.frameworkEvidence ? [input.frameworkEvidence] : []),
        ...(input.frameworkEvidenceAdapters ?? []),
      ];
      const verifiedFwEvidence = allFw.flatMap((pack) =>
        pack.evidence.filter((ev) => Boolean(ev.sourceFingerprint))
      );

      // If trigger_conditions (CFG / reaching definitions) was requested, static structural slices
      // are strictly partial only and NEVER prove complete trigger reachability.
      if (plan.triggerConditionsRequested) {
        const evidenceIds = [
          ...verifiedSlices.map((s) => `structural:${s.referenceId}`),
          ...verifiedFwEvidence.map((ev) => `framework:${ev.evidenceId}`),
        ];
        if (staleSlices.length > 0 && evidenceIds.length === 0) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: "stale",
            verification: "stale",
            enumeration: "stale",
            delivery: "none",
            counts: { discovered: staleSlices.length, verified: 0, delivered: 0, deferred: 0 },
            reasons: ["stale_source_or_index", "trigger_conditions_cfg_unsupported"],
          };
        }
        if (evidenceIds.length > 0) {
          return {
            obligationId: plan.obligationId,
            kind: plan.kind,
            priority: plan.priority,
            ...(plan.targetId ? { targetId: plan.targetId } : {}),
            ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
            status: "partial",
            verification: "verified",
            enumeration: "unsupported",
            delivery: "delivered",
            counts: {
              discovered: verifiedSlices.length + verifiedFwEvidence.length,
              verified: verifiedSlices.length + verifiedFwEvidence.length,
              delivered: verifiedSlices.length + verifiedFwEvidence.length,
              deferred: 0,
            },
            evidenceIds,
            reasons: ["static_structural_only_cfg_unsupported"],
          };
        }
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "unsupported",
          verification: "unsupported",
          enumeration: "unsupported",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["trigger_conditions_cfg_unsupported"],
        };
      }

      // General state/data transition obligation: check verified edges/excerpts bound to resolved target
      if (resolved?.ambiguous) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "ambiguous",
          verification: "ambiguous",
          enumeration: "partial",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["ambiguous_target"],
        };
      }
      if (resolved && symSet.size === 0 && fileIdSet.size === 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetId ? { targetId: plan.targetId } : {}),
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "missing",
          verification: "none",
          enumeration: "partial",
          delivery: "none",
          counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
          reasons: ["target_not_resolved"],
        };
      }

      const targetNodes = new Set<string>([
        ...Array.from(symSet).map((id) => `sym:${id}`),
        ...Array.from(fileIdSet).map((id) => `file:${id}`),
      ]);
      const matchingEdges = verifiedRelationships.filter(
        (r) =>
          STATE_TRANSITION_EDGE_TYPES.has(r.edgeType) &&
          (targetNodes.size === 0 ||
            targetNodes.has(r.fromNodeId) ||
            (r.toNodeId !== null && targetNodes.has(r.toNodeId)))
      );
      const matchingExcerpts = verifiedExcerpts.filter(
        (e) =>
          targetNodes.size === 0 ||
          e.associatedSymbolIds.some((id) => symSet.has(id)) ||
          fileIdSet.has(e.fileId)
      );
      const verifiedTotal = matchingEdges.length + matchingExcerpts.length;
      const evidenceIds = [
        ...matchingEdges.map((e) => `edge:${e.edgeId}`),
        ...matchingExcerpts.map((e) => `excerpt:${e.excerptId}`),
      ];
      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetId ? { targetId: plan.targetId } : {}),
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: verifiedTotal > 0 ? "satisfied" : trunc.edgesTruncated || trunc.excerptsTruncated ? "truncated" : "missing",
        verification: verifiedTotal > 0 ? "verified" : "none",
        enumeration: "partial",
        delivery: verifiedTotal > 0 ? "delivered" : "none",
        counts: {
          discovered: verifiedTotal,
          verified: verifiedTotal,
          delivered: verifiedTotal,
          deferred: 0,
        },
        ...(evidenceIds.length ? { evidenceIds } : {}),
        reasons: verifiedTotal > 0 ? [] : ["no_verified_state_transition_evidence"],
      };
    }

    // 7. ARCHITECTURE STRUCTURE
    if (plan.kind === "architecture_structure") {
      const distinctVerifiedFiles = unique(verifiedExcerpts.map((e) => e.relativePath));
      const archEdges = verifiedRelationships.filter((r) => ARCHITECTURE_EDGE_TYPES.has(r.edgeType));
      const verifiedEvidenceIds = [
        ...verifiedExcerpts.map((e) => `excerpt:${e.excerptId}`),
        ...archEdges.map((e) => `edge:${e.edgeId}`),
      ];
      const hasMultiModuleStructure =
        distinctVerifiedFiles.length >= 2 ||
        (distinctVerifiedFiles.length >= 1 && archEdges.length >= 1);
      const verifiedCount = verifiedExcerpts.length + archEdges.length;

      if (hasMultiModuleStructure) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "satisfied",
          verification: "verified",
          // Architecture overview is strictly task-scoped, never globally exhaustive
          enumeration: "partial",
          delivery: "delivered",
          counts: {
            discovered: verifiedCount + input.relevantFiles.length,
            verified: verifiedCount,
            delivered: verifiedCount,
            deferred: 0,
          },
          evidenceIds: verifiedEvidenceIds,
          reasons: [],
        };
      }

      if (verifiedCount > 0) {
        return {
          obligationId: plan.obligationId,
          kind: plan.kind,
          priority: plan.priority,
          ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
          status: "partial",
          verification: "verified",
          enumeration: "partial",
          delivery: "delivered",
          counts: {
            discovered: verifiedCount + input.relevantFiles.length,
            verified: verifiedCount,
            delivered: verifiedCount,
            deferred: 0,
          },
          evidenceIds: verifiedEvidenceIds,
          reasons: ["single_module_structure_only"],
        };
      }

      return {
        obligationId: plan.obligationId,
        kind: plan.kind,
        priority: plan.priority,
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: trunc.filesOrSymbolsTruncated || trunc.excerptsTruncated ? "truncated" : "missing",
        verification: "none",
        enumeration: "partial",
        delivery: "none",
        counts: { discovered: input.relevantFiles.length, verified: 0, delivered: 0, deferred: 0 },
        reasons: ["no_verified_architecture_evidence"],
      };
    }

    // 8. RUNTIME OBSERVATION
    const runtimeItems = (input.runtimeEvidence?.items ?? []).filter(
      (item) => item.provenance === "runtime_observed"
    );
    if (runtimeItems.length > 0) {
      return {
        obligationId: plan.obligationId,
        kind: "runtime_observation",
        priority: plan.priority,
        ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
        status: "satisfied",
        verification: "verified",
        enumeration: "partial",
        delivery: "delivered",
        counts: {
          discovered: input.runtimeEvidence
            ? input.runtimeEvidence.selectedCount + input.runtimeEvidence.omittedCount
            : runtimeItems.length,
          verified: runtimeItems.length,
          delivered: runtimeItems.length,
          deferred: 0,
        },
        evidenceIds: runtimeItems.map((i) => `runtime:${i.eventId}`),
        reasons: [],
      };
    }

    return {
      obligationId: plan.obligationId,
      kind: "runtime_observation",
      priority: plan.priority,
      ...(plan.targetLabel ? { targetLabel: plan.targetLabel } : {}),
      status: "unsupported",
      verification: "unsupported",
      enumeration: "unsupported",
      delivery: "none",
      counts: { discovered: 0, verified: 0, delivered: 0, deferred: 0 },
      reasons: ["runtime_not_observed"],
    };
  });

  for (const ob of evaluated) {
    if (ob.verification !== "verified" || !ob.evidenceIds?.length) continue;
    const distinct = [...new Set(ob.evidenceIds)];
    const duplicates = ob.evidenceIds.length - distinct.length;
    ob.evidenceIds = distinct;
    ob.counts.verified -= duplicates;
    ob.counts.delivered -= duplicates;
  }
  const sufficiency = computeTaskSufficiency(evaluated);
  return { obligations: evaluated, sufficiency };
}

/**
 * Updates obligation delivery state independently from verification and enumeration
 * after serialized budgeting or navigation paging selects a subset of evidence.
 */
export function reconcileObligationsWithDelivery(
  sourceObligations: EvidenceObligationCoverage[],
  deliveredEvidenceIds: ReadonlySet<string>,
  options?: {
    hasSerializedOmissions?: boolean;
    stripInternalIds?: boolean;
  }
): {
  obligations: EvidenceObligationCoverage[];
  sufficiency: TaskSufficiencySummary;
} {
  const stripInternalIds = options?.stripInternalIds ?? false;
  const updated: EvidenceObligationCoverage[] = sourceObligations.map((ob) => {
    const next: EvidenceObligationCoverage = {
      ...ob,
      counts: { ...ob.counts },
      reasons: [...ob.reasons],
    };

    const trackedIds = [...new Set(ob.evidenceIds ?? [])];
    if (ob.verification === "verified" && trackedIds.length > 0) {
      const deliveredTracked = trackedIds.filter((id) => deliveredEvidenceIds.has(id)).length;
      const totalVerified = Math.max(ob.counts.verified, trackedIds.length);
      // Preserve exact delivery counts for tracked verified items (and scale conservatively if more existed)
      const deferredTracked = Math.max(0, trackedIds.length - deliveredTracked);
      const delivered = Math.min(totalVerified, deliveredTracked);
      const deferred = Math.max(deferredTracked, Math.max(0, totalVerified - delivered));

      next.counts.delivered = delivered;
      next.counts.deferred = deferred;

      let delivery: EvidenceDeliveryStatus;
      if (delivered === 0 && totalVerified > 0) {
        delivery = "deferred";
      } else if (deferred > 0) {
        delivery = "partial";
      } else {
        delivery = "delivered";
      }
      next.delivery = delivery;

      if (delivery === "deferred") {
        if (next.status === "satisfied") {
          next.status = "partial";
        }
        if (!next.reasons.includes("deferred_to_continuation")) {
          next.reasons.push("deferred_to_continuation");
        }
      } else if (delivery === "partial") {
        if (
          next.status === "satisfied" &&
          (next.kind === "incoming_usages" ||
            next.kind === "outgoing_effects" ||
            next.kind === "relationship_path" ||
            next.kind === "architecture_structure")
        ) {
          next.status = "partial";
        }
        if (!next.reasons.includes("partially_deferred_to_continuation")) {
          next.reasons.push("partially_deferred_to_continuation");
        }
      }
    } else if (
      ob.verification === "verified" &&
      ob.counts.verified > 0 &&
      options?.hasSerializedOmissions &&
      ob.kind === "entity_identity" &&
      trackedIds.length === 0
    ) {
      // Identity resolved without unit evidenceIds remains delivered via relevantFiles/pack anchor
      next.delivery = ob.delivery;
    }

    if (stripInternalIds) {
      delete next.evidenceIds;
      delete next.resolvedEntityIds;
    }
    return next;
  });

  return {
    obligations: updated,
    sufficiency: computeTaskSufficiency(updated),
  };
}

/**
 * Strips internal tracking IDs from obligations for compact agent-facing serialization.
 */
export function compactObligationsForEnvelope(
  obligations: EvidenceObligationCoverage[]
): EvidenceObligationCoverage[] {
  return obligations.map((ob) => {
    const compact: EvidenceObligationCoverage = {
      obligationId: ob.obligationId,
      kind: ob.kind,
      priority: ob.priority,
      ...(ob.targetId ? { targetId: ob.targetId } : {}),
      ...(ob.targetLabel ? { targetLabel: ob.targetLabel } : {}),
      status: ob.status,
      verification: ob.verification,
      enumeration: ob.enumeration,
      delivery: ob.delivery,
      counts: { ...ob.counts },
      reasons: [...ob.reasons],
    };
    return compact;
  });
}

/**
 * Collects canonical delivered evidence IDs from a serialized/sanitized ContextPack.
 */
export function collectDeliveredPackEvidenceIds(pack: Partial<ContextPack> & Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const arr = (v: unknown): Array<Record<string, unknown>> =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object")) : [];

  for (const u of arr(pack.units)) {
    if (typeof u.unitId === "string" && u.unitId) ids.add(`unit:${u.unitId}`);
    if (u.entityType === "symbol" && typeof u.entityId === "string" && u.entityId) {
      ids.add(`sym:${u.entityId}`);
    }
    if (typeof u.fileId === "number") {
      ids.add(`file:${u.fileId}`);
    }
  }
  for (const f of arr(pack.relevantFiles)) {
    if (typeof f.fileId === "number") {
      ids.add(`file:${f.fileId}`);
    }
  }
  for (const e of arr(pack.excerpts)) {
    if (
      e.stale !== true &&
      typeof e.sourceFingerprint === "string" &&
      e.sourceFingerprint.length > 0 &&
      typeof e.excerptId === "string" &&
      e.excerptId
    ) {
      ids.add(`excerpt:${e.excerptId}`);
      if (typeof e.fileId === "number") ids.add(`file:${e.fileId}`);
      if (Array.isArray(e.associatedSymbolIds)) {
        for (const sid of e.associatedSymbolIds) {
          if (typeof sid === "string" && sid) ids.add(`sym:${sid}`);
        }
      }
    }
  }
  for (const r of arr(pack.relationships)) {
    if (r.verifiedSite && typeof r.edgeId === "string" && r.edgeId) {
      ids.add(`edge:${r.edgeId}`);
      if (typeof r.fromNodeId === "string" && r.fromNodeId) ids.add(r.fromNodeId);
      if (typeof r.toNodeId === "string" && r.toNodeId) ids.add(r.toNodeId);
    }
  }
  for (const s of arr(pack.structuralSlices)) {
    if (s.status === "verified" && typeof s.referenceId === "string" && s.referenceId) {
      ids.add(`structural:${s.referenceId}`);
    }
  }
  const collectAdapter = (adapter: unknown) => {
    if (!adapter || typeof adapter !== "object") return;
    for (const ev of arr((adapter as Record<string, unknown>).evidence)) {
      if (typeof ev.sourceFingerprint === "string" && ev.sourceFingerprint && typeof ev.evidenceId === "string") {
        ids.add(`framework:${ev.evidenceId}`);
      }
    }
  };
  collectAdapter(pack.frameworkEvidence);
  for (const a of arr(pack.frameworkEvidenceAdapters)) collectAdapter(a);
  const runtime = pack.runtimeEvidence as Record<string, unknown> | undefined;
  for (const item of arr(runtime?.items)) {
    if (item.provenance === "runtime_observed" && typeof item.eventId === "string") {
      ids.add(`runtime:${item.eventId}`);
    }
  }
  return ids;
}
