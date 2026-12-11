import type {
  ContextRelationshipEntry,
  KnowledgeSearchCandidate,
  RelevanceReason,
} from "./knowledgeTypes";
import type {
  RequestedRelationshipKind,
  StructuralRole,
  TaskDecomposition,
} from "./taskPlanner";
import { isGenericIdentifierToken, isNumericOnlyToken } from "./tokenizer";

export type ArtifactCategory =
  | "code"
  | "generated_integration"
  | "static_asset_or_icon"
  | "style_or_theme"
  | "declaration_only"
  | "test_or_fixture";

export const SEMANTIC_WORKFLOW_EDGE_TYPES = [
  "dispatches_thunk",
  "calls_symbol",
  "binds_handler",
  "renders_component",
  "references_symbol",
  "imports_symbol",
  "imports_module",
  "reexports_module",
] as const;

export const CONTAINMENT_EDGE_TYPES = new Set<string>([
  "contains_file",
  "contains_symbol",
  "declares_symbol",
]);

export const SEMANTIC_EDGE_TYPE_SET = new Set<string>(SEMANTIC_WORKFLOW_EDGE_TYPES);

const EXECUTABLE_SYMBOL_KINDS = new Set([
  "function",
  "method",
  "class",
  "component",
  "hook",
  "arrow_function",
]);

const PASSIVE_TYPE_SYMBOL_KINDS = new Set([
  "interface",
  "type_alias",
  "enum",
]);

const LOW_VALUE_MEMBER_KINDS = new Set([
  "parameter",
  "property",
  "enum_member",
]);

export function queryExplicitlyMentionsGeneratedIntegration(query: string): boolean {
  return /\b(codetraxis|codetraxisagent|generated|__generated__|codegen|auto[- ]?generated|dist\/)\b/i.test(
    query
  );
}

export function queryExplicitlyMentionsAssetsOrIcons(query: string): boolean {
  return /\b(icon|icons|svg|png|jpg|jpeg|webp|image|images|asset|assets|font|fonts|maestro|yaml|yml|plist|firebase|google-services)\b/i.test(
    query
  );
}

export function queryExplicitlyMentionsTypes(query: string): boolean {
  return /\b(type|types|interface|interfaces|schema|schemas|dto|dtos|props|enum|enums|model|models|typedef)\b/i.test(
    query
  );
}

export function queryExplicitlyMentionsTests(query: string): boolean {
  return /\b(test|tests|spec|specs|jest|vitest|mocha|cypress|playwright|mock|mocks|fixture|fixtures|snapshot|snapshots)\b/i.test(
    query
  );
}

export function queryExplicitlyMentionsConstants(query: string): boolean {
  return /\b(constant|constants|const|config|configs|option|options|enum|redact|header|headers|endpoint|endpoints|url|urls)\b/i.test(
    query
  );
}

export function queryExplicitlyMentionsStyles(query: string): boolean {
  return /\b(style|styles|styling|css|scss|less|theme|themes|color|colors|palette)\b/i.test(query);
}

export function isCallerOrImpactIntent(relationships: RequestedRelationshipKind[]): boolean {
  const wantsIncoming =
    relationships.includes("callers") ||
    relationships.includes("consumers") ||
    relationships.includes("impact") ||
    relationships.includes("dependents");
  const wantsFlowOrDeps =
    relationships.includes("flow_trace") || relationships.includes("dependencies");
  return relationships.includes("dependents") || (wantsIncoming && !wantsFlowOrDeps);
}

export function classifyArtifactCategory(relativePath: string | null | undefined): ArtifactCategory {
  const rel = (relativePath ?? "").replace(/\\/g, "/").trim();
  if (!rel) return "code";
  const lower = rel.toLowerCase();

  if (
    lower.startsWith("codetraxisagent/") ||
    lower.includes("/codetraxisagent/") ||
    lower.startsWith("generated/") ||
    lower.includes("/generated/") ||
    lower.includes("/__generated__/") ||
    /\.(?:gen|generated)\.[a-z0-9]+$/i.test(lower)
  ) {
    return "generated_integration";
  }

  if (
    /(^|\/)(?:__tests__|__mocks__|__snapshots__|tests?|specs?|fixtures?)(\/|$)/i.test(lower) ||
    /\.(?:test|spec|snap)\.[^/]+$/i.test(lower)
  ) {
    return "test_or_fixture";
  }

  if (
    /\.(?:png|jpe?g|svg|gif|webp|ico|ttf|otf|woff2?|ya?ml|plist)$/i.test(lower) ||
    /(^|\/)assets\/(?:icons?|images?|fonts?)\//i.test(lower) ||
    /(^|\/)icons\/[^/]+$/i.test(lower) ||
    /icon\.(?:tsx?|jsx?)$/i.test(lower) ||
    /(^|\/)google-services\.json$/i.test(lower) ||
    /(^|\/)maestro\//i.test(lower)
  ) {
    return "static_asset_or_icon";
  }

  if (
    /\.(?:css|scss|sass|less)$/i.test(lower) ||
    /(^|\/)(?:styles?|themes?|colors?)\.(?:tsx?|jsx?)$/i.test(lower) ||
    /(^|\/)constants\/colors\//i.test(lower)
  ) {
    return "style_or_theme";
  }

  if (lower.endsWith(".d.ts") || /(^|\/)types\.tsx?$/i.test(lower)) {
    return "declaration_only";
  }

  return "code";
}

export function inferStructuralRolesForCandidate(
  relativePath: string | null | undefined,
  title: string,
  meta: Record<string, unknown>
): StructuralRole[] {
  const roles = new Set<StructuralRole>();
  const lowerPath = (relativePath ?? "").replace(/\\/g, "/").toLowerCase();
  const lowerTitle = title.toLowerCase();
  const semanticRole = typeof meta.semanticRole === "string" ? meta.semanticRole.toLowerCase() : "";
  const artifactCategory = classifyArtifactCategory(relativePath);

  if (artifactCategory === "test_or_fixture") {
    roles.add("test");
  }

  if (artifactCategory !== "static_asset_or_icon" && artifactCategory !== "generated_integration") {
    if (
      /(^|\/)(screens?|pages?|views?|components?|modals?|sheets?|forms?|ui|widgets?|dialogs?)(\/|$)/i.test(lowerPath) ||
      semanticRole === "component" ||
      (/\.(tsx|jsx)$/.test(lowerPath) && !/(^|\/)(assets|icons|styles|constants)\//i.test(lowerPath))
    ) {
      roles.add("ui");
    }
  }

  if (
    /(^|\/)(services?|apis?|endpoints?|clients?|axios|http|requests?|repositories?|gateways?|adapters?|sdk|network|transport)(\/|\.)/i.test(
      lowerPath
    ) ||
    /^(get|post|put|patch|delete|fetch|request|send|upload|verify|submit|refresh)[A-Z]/.test(title) ||
    /(service|client|endpoint|endpoints|api)$/i.test(lowerTitle)
  ) {
    roles.add("service");
  }

  if (
    /(^|\/)(redux|store|stores|slices?|reducers?|thunks?|asyncthunk|state|atoms?|context|hooks?|selectors?|providers?)(\/|\.)/i.test(
      lowerPath
    ) ||
    /(thunk|slice|reducer|selector|store|context)$/i.test(lowerTitle) ||
    /^(use|set|update|reset|clear)[A-Z]/.test(title) ||
    semanticRole === "hook"
  ) {
    roles.add("state");
  }

  if (
    /(^|\/)(storage|tokenstore|asyncstorage|localstorage|keychain|cache|session|persist|database|db|sqlite|credentials?)(\/|\.)/i.test(
      lowerPath
    ) ||
    /(token|storage|persist|cache|session|credential)/i.test(lowerTitle)
  ) {
    roles.add("persistence");
  }

  if (
    /(^|\/)(interceptors?|middleware|guards?|axios|http)(\/|\.)/i.test(lowerPath) ||
    /(interceptor|middleware|guard|retry|refresh)/i.test(lowerTitle)
  ) {
    roles.add("interceptor");
  }

  if (
    /(^|\/)(navigation|navigations|router|routes|navigator)(\/|\.)/i.test(lowerPath) ||
    /(navigator|router|route)$/i.test(lowerTitle)
  ) {
    roles.add("navigation");
  }

  if (
    /(^|\/)(error|errors|retry|fallback|handlers?)(\/|\.)/i.test(lowerPath) ||
    /(error|retry|fallback|handle[A-Z])/i.test(title)
  ) {
    roles.add("error_handling");
  }

  return Array.from(roles);
}

export function isExecutableSymbolRecord(
  title: string,
  meta: Record<string, unknown>
): boolean {
  const kind = typeof meta.kind === "string" ? meta.kind.toLowerCase() : "";
  const semanticRole = typeof meta.semanticRole === "string" ? meta.semanticRole.toLowerCase() : "";

  if (EXECUTABLE_SYMBOL_KINDS.has(kind)) return true;
  if (semanticRole === "component" || semanticRole === "hook" || semanticRole === "handler") {
    return true;
  }
  if (PASSIVE_TYPE_SYMBOL_KINDS.has(kind) || LOW_VALUE_MEMBER_KINDS.has(kind)) {
    return false;
  }

  // Exported arrow functions / thunks / slices / services / axios instances are often indexed as "variable" or "constant"
  if ((kind === "variable" || kind === "constant") && Boolean(meta.isExported)) {
    // Pure UPPER_SNAKE_CASE constants are usually passive configuration/lookup tables
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(title)) {
      return false;
    }
    // Single-letter or generic/numeric variables are not meaningful entry points
    if (title.length < 3 || isGenericIdentifierToken(title) || isNumericOnlyToken(title)) {
      return false;
    }
    return true;
  }

  return false;
}

export function isPassiveUpperConstant(title: string, meta: Record<string, unknown>): boolean {
  const kind = typeof meta.kind === "string" ? meta.kind.toLowerCase() : "";
  return (kind === "variable" || kind === "constant") && /^[A-Z][A-Z0-9_]{3,}$/.test(title);
}

function splitIdentifierTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function symbolTitleMatchesQuery(
  title: string,
  query: string,
  decomposition: TaskDecomposition
): boolean {
  const titleLower = title.trim().toLowerCase();
  if (!titleLower) return false;
  const queryParts = splitIdentifierTokens(query);
  const queryTerms = new Set<string>(queryParts);
  for (const term of decomposition.exactLookupTerms) {
    const lower = term.trim().toLowerCase();
    if (lower) {
      queryTerms.add(lower);
      for (const p of splitIdentifierTokens(lower)) queryTerms.add(p);
    }
  }
  for (const group of decomposition.conceptGroups) {
    for (const term of group.terms) {
      const lower = term.trim().toLowerCase();
      if (lower) queryTerms.add(lower);
    }
  }
  if (queryTerms.has(titleLower)) return true;
  const titleParts = splitIdentifierTokens(title);
  for (const part of titleParts) {
    if (part.length < 3) continue;
    if (queryTerms.has(part)) return true;
    for (const qt of queryTerms) {
      if (qt.length >= 4 && (part.startsWith(qt) || qt.startsWith(part))) {
        return true;
      }
    }
  }
  return false;
}

export function applyPhase10cCandidateRanking(
  cand: KnowledgeSearchCandidate,
  query: string,
  decomposition: TaskDecomposition,
  meta: Record<string, unknown>
): KnowledgeSearchCandidate {
  if (cand.isAnchor) return cand;

  const isNl = decomposition.isNaturalLanguageTask;
  const relPath = cand.unit.relativePath ?? "";
  const title = cand.unit.title;
  const category = classifyArtifactCategory(relPath);
  const reasons = new Set<RelevanceReason>(cand.relevanceReasons);
  let score = cand.relevanceScore;
  let structuralDelta = 0;

  // 1. Demote generated integration, static assets/icons, declarations, and tests in NL queries
  //    unless the user explicitly referenced that artifact category or matched exact path/title.
  const hasExactAnchorReason =
    reasons.has("exact_relative_path") ||
    reasons.has("exact_file_name") ||
    reasons.has("focus_path_anchor") ||
    reasons.has("focus_symbol_anchor") ||
    reasons.has("literal_exact") ||
    reasons.has("literal_decoded");

  if (isNl && !hasExactAnchorReason) {
    if (category === "generated_integration" && !queryExplicitlyMentionsGeneratedIntegration(query)) {
      score *= 0.2;
      reasons.add("generated_artifact_demoted");
    } else if (category === "static_asset_or_icon" && !queryExplicitlyMentionsAssetsOrIcons(query)) {
      score *= 0.25;
      reasons.add("non_code_asset_demoted");
    } else if (category === "style_or_theme" && !queryExplicitlyMentionsStyles(query)) {
      score *= 0.45;
      reasons.add("non_code_asset_demoted");
    } else if (category === "test_or_fixture" && !queryExplicitlyMentionsTests(query)) {
      score *= 0.35;
      reasons.add("test_file_demoted");
    } else if (category === "declaration_only" && !queryExplicitlyMentionsTypes(query)) {
      score *= 0.65;
    }
  }

  // A domain term in the implementing filename is stronger evidence of topic
  // than the same term in a consumer's imports or a shared directory name.
  if (isNl && category === "code") {
    const filename = relPath.split("/").pop() ?? "";
    const nameParts = filename.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
    const operationMatch = decomposition.conceptGroups.some(group =>
      group.source === "operation" && group.terms.some(term => nameParts.includes(term)));
    if (operationMatch) {
      score += 32;
      structuralDelta += 32;
      reasons.add("path_concept_match");
    }
    if (decomposition.projectOverview && cand.unit.entityType === "file") {
      const projectDocument = /^(?:readme\.md|package\.json)$/i.test(relPath);
      const entryModule = /^(?:main|index|app|server)\.[cm]?[jt]sx?$/i.test(filename) &&
        (Number(meta.dependencyCount) > 0 || (Array.isArray(meta.internalImports) && meta.internalImports.length > 0));
      if (projectDocument || entryModule) {
        score += 80;
        structuralDelta += 80;
        reasons.add("project_overview");
      }
    }
  }

  // 2. Symbol executability & entry-point preference in NL / multi-word tasks
  //    (never breaks exact lookup or legitimate local-symbol retrieval when the symbol name is queried)
  const queryWordCount = query.trim().split(/\s+/).filter(Boolean).length;
  const queryWholeTokens = new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter(Boolean)
  );
  const exactNameMentioned =
    reasons.has("exact_symbol_name") ||
    hasExactAnchorReason ||
    queryWholeTokens.has(title.trim().toLowerCase());

  if ((isNl || queryWordCount >= 2) && cand.unit.unitType === "symbol" && !exactNameMentioned) {
    const kind = typeof meta.kind === "string" ? meta.kind.toLowerCase() : "";
    const isExported = Boolean(meta.isExported);
    const wantsTypes = queryExplicitlyMentionsTypes(query);
    const wantsConstants = queryExplicitlyMentionsConstants(query);

    if (isExecutableSymbolRecord(title, meta)) {
      if (isNl) {
        if (isExported && category === "code") {
          const boost = 14;
          score += boost;
          structuralDelta += boost;
          reasons.add("executable_entry_point");
        } else if (category === "code") {
          const boost = 4;
          score += boost;
          structuralDelta += boost;
        }
      }
    } else if (LOW_VALUE_MEMBER_KINDS.has(kind)) {
      const titleMatches = symbolTitleMatchesQuery(title, query, decomposition);
      if (!titleMatches) {
        // Local parameter/property matched purely via enclosing file path/summary, not its own name
        score *= 0.18;
        reasons.add("non_executable_symbol_demoted");
      } else if (isNl) {
        // Preserve Phase F mild demotion for partial-token property matches in broad NL queries
        score *= 0.35;
        reasons.add("non_executable_symbol_demoted");
      }
    } else if (isNl && PASSIVE_TYPE_SYMBOL_KINDS.has(kind) && !wantsTypes) {
      score *= 0.52;
      reasons.add("non_executable_symbol_demoted");
    } else if (isNl && isPassiveUpperConstant(title, meta) && !wantsConstants) {
      score *= 0.58;
      reasons.add("non_executable_symbol_demoted");
    }
  }

  // 3. Task-role participation bonus (only when candidate is real code and already has concept/lexical/graph signal)
  if (isNl && category === "code" && decomposition.roles.length > 0 && score >= 15) {
    const candRoles = inferStructuralRolesForCandidate(relPath, title, meta);
    const matchedRoles = candRoles.filter((r) => decomposition.roles.includes(r));
    if (matchedRoles.length > 0) {
      const hasConceptOrGraphSignal =
        reasons.has("concept_conjunction_match") ||
        reasons.has("multi_lane_corroborated") ||
        reasons.has("path_concept_match") ||
        reasons.has("exact_symbol_name") ||
        reasons.has("literal_exact") ||
        reasons.has("literal_decoded") ||
        reasons.has("symbol_ref_caller") ||
        reasons.has("symbol_ref_neighbor") ||
        reasons.has("direct_dependency") ||
        reasons.has("imported_by") ||
        reasons.has("fts_bm25_match");
      if (hasConceptOrGraphSignal) {
        const roleBonus = Math.min(20, 12 + (matchedRoles.length - 1) * 6);
        score += roleBonus;
        structuralDelta += roleBonus;
        reasons.add("task_role_match");
      }
    }
  }

  return {
    ...cand,
    relevanceScore: Number(score.toFixed(2)),
    relevanceReasons: Array.from(reasons),
    scoreBreakdown: {
      ...cand.scoreBreakdown,
      structuralScore: Number((cand.scoreBreakdown.structuralScore + structuralDelta).toFixed(2)),
    },
  };
}

export function isEligibleGraphAnchor(
  cand: KnowledgeSearchCandidate,
  query: string,
  decomposition: TaskDecomposition,
  meta: Record<string, unknown>
): boolean {
  if (cand.isAnchor) return true;
  if (!decomposition.isNaturalLanguageTask) return true;

  const relPath = cand.unit.relativePath ?? "";
  const category = classifyArtifactCategory(relPath);
  if (category === "generated_integration" && !queryExplicitlyMentionsGeneratedIntegration(query)) {
    return false;
  }
  if (category === "static_asset_or_icon" && !queryExplicitlyMentionsAssetsOrIcons(query)) {
    return false;
  }
  if (category === "test_or_fixture" && !queryExplicitlyMentionsTests(query)) {
    return false;
  }

  if (cand.unit.unitType === "symbol") {
    if (isNumericOnlyToken(cand.unit.title) || isGenericIdentifierToken(cand.unit.title)) {
      return false;
    }
    const kind = typeof meta.kind === "string" ? meta.kind.toLowerCase() : "";
    if (LOW_VALUE_MEMBER_KINDS.has(kind)) {
      return false;
    }
  }

  return true;
}

/**
 * Selects up to `maxAnchors` diverse, high-confidence anchors for semantic graph expansion.
 * Prefers distinct files and distinct requested structural roles so expansion covers the full workflow.
 */
export function selectValidatedGraphAnchors(
  candidates: KnowledgeSearchCandidate[],
  query: string,
  decomposition: TaskDecomposition,
  safeParseMeta: (raw: string) => Record<string, unknown>,
  maxAnchors = 5
): {
  anchors: KnowledgeSearchCandidate[];
  coveredRoles: Set<StructuralRole>;
} {
  const sorted = candidates
    .slice()
    .sort((a, b) => b.relevanceScore - a.relevanceScore || a.unit.unitId.localeCompare(b.unit.unitId));

  const eligible = sorted.filter((c) =>
    isEligibleGraphAnchor(c, query, decomposition, safeParseMeta(c.unit.metadataJson))
  );
  const pool = eligible.length > 0 ? eligible : sorted.slice(0, maxAnchors);

  const chosen: KnowledgeSearchCandidate[] = [];
  const usedFileIds = new Set<number>();
  const coveredRoles = new Set<StructuralRole>();

  // First pass: pick top distinct-file anchors, favoring executable symbols / corroborated files
  for (const cand of pool) {
    if (chosen.length >= maxAnchors) break;
    if (cand.unit.fileId != null && usedFileIds.has(cand.unit.fileId)) continue;
    const meta = safeParseMeta(cand.unit.metadataJson);
    const roles = inferStructuralRolesForCandidate(cand.unit.relativePath, cand.unit.title, meta);
    const addsNewRole = roles.some((r) => decomposition.roles.includes(r) && !coveredRoles.has(r));

    if (chosen.length < 3 || addsNewRole || cand.isAnchor) {
      chosen.push(cand);
      if (cand.unit.fileId != null) usedFileIds.add(cand.unit.fileId);
      for (const r of roles) coveredRoles.add(r);
    }
  }

  // Second pass: fill remaining anchor slots with top distinct-file eligible candidates
  for (const cand of pool) {
    if (chosen.length >= maxAnchors) break;
    if (chosen.includes(cand)) continue;
    if (cand.unit.fileId != null && usedFileIds.has(cand.unit.fileId)) continue;
    chosen.push(cand);
    if (cand.unit.fileId != null) usedFileIds.add(cand.unit.fileId);
    const meta = safeParseMeta(cand.unit.metadataJson);
    for (const r of inferStructuralRolesForCandidate(cand.unit.relativePath, cand.unit.title, meta)) {
      coveredRoles.add(r);
    }
  }

  return { anchors: chosen, coveredRoles };
}

export function scoreSemanticRelationshipEdge(
  edge: Pick<ContextRelationshipEntry, "edgeType" | "fromNodeId" | "toNodeId" | "resolutionStatus">,
  relevantNodeIds: Set<string>,
  requestedRelationships: RequestedRelationshipKind[]
): number {
  let base: number;
  switch (edge.edgeType) {
    case "dispatches_thunk":
      base = 100;
      break;
    case "calls_symbol":
      base = 96;
      break;
    case "binds_handler":
      base = 92;
      break;
    case "renders_component":
      base = 88;
      break;
    case "references_symbol":
      base = 82;
      break;
    case "imports_symbol":
      base = 74;
      break;
    case "imports_module":
      base = 62;
      break;
    case "reexports_module":
      base = 56;
      break;
    case "depends_on_package":
      base = 20;
      break;
    case "declares_symbol":
    case "contains_symbol":
    case "contains_file":
      base = 8;
      break;
    default:
      base = 25;
      break;
  }

  // Task relationship alignment bonuses
  if (
    requestedRelationships.includes("callers") ||
    requestedRelationships.includes("impact") ||
    requestedRelationships.includes("origin")
  ) {
    if (
      edge.edgeType === "calls_symbol" ||
      edge.edgeType === "dispatches_thunk" ||
      edge.edgeType === "references_symbol" ||
      edge.edgeType === "binds_handler"
    ) {
      base += 14;
    }
  }
  if (
    requestedRelationships.includes("dependencies") ||
    requestedRelationships.includes("dependents")
  ) {
    if (
      edge.edgeType === "imports_symbol" ||
      edge.edgeType === "imports_module" ||
      edge.edgeType === "reexports_module"
    ) {
      base += 12;
    }
  }
  if (
    requestedRelationships.includes("flow_trace") ||
    requestedRelationships.includes("state_transition")
  ) {
    if (
      edge.edgeType === "dispatches_thunk" ||
      edge.edgeType === "calls_symbol" ||
      edge.edgeType === "binds_handler" ||
      edge.edgeType === "renders_component"
    ) {
      base += 12;
    }
  }

  // Coherent workflow edge bonus when BOTH endpoints are in the task's relevant set
  const fromRelevant = relevantNodeIds.has(edge.fromNodeId);
  const toRelevant = Boolean(edge.toNodeId && relevantNodeIds.has(edge.toNodeId));
  if (fromRelevant && toRelevant && SEMANTIC_EDGE_TYPE_SET.has(edge.edgeType)) {
    base += 30;
  } else if ((fromRelevant || toRelevant) && SEMANTIC_EDGE_TYPE_SET.has(edge.edgeType)) {
    base += 8;
  }

  if (edge.resolutionStatus === "resolved" || edge.resolutionStatus === null) {
    base += 6;
  } else if (edge.resolutionStatus === "unresolved") {
    base -= 10;
  }

  return base;
}

export function rankRelationshipsForTask<
  T extends Pick<ContextRelationshipEntry, "edgeId" | "edgeType" | "fromNodeId" | "toNodeId" | "resolutionStatus">
>(
  edges: T[],
  relevantNodeIds: Set<string>,
  requestedRelationships: RequestedRelationshipKind[],
  options?: { allowContainmentFallback?: boolean; maxContainmentFallback?: number }
): T[] {
  const semanticEdges: Array<{ edge: T; score: number }> = [];
  const otherEdges: Array<{ edge: T; score: number }> = [];
  const containmentEdges: Array<{ edge: T; score: number }> = [];

  for (const edge of edges) {
    const score = scoreSemanticRelationshipEdge(edge, relevantNodeIds, requestedRelationships);
    if (SEMANTIC_EDGE_TYPE_SET.has(edge.edgeType)) {
      semanticEdges.push({ edge, score });
    } else if (CONTAINMENT_EDGE_TYPES.has(edge.edgeType)) {
      containmentEdges.push({ edge, score });
    } else {
      otherEdges.push({ edge, score });
    }
  }

  const cmp = (a: { edge: T; score: number }, b: { edge: T; score: number }) =>
    b.score - a.score || a.edge.edgeId.localeCompare(b.edge.edgeId);

  semanticEdges.sort(cmp);
  otherEdges.sort(cmp);
  containmentEdges.sort(cmp);

  const ordered = [
    ...semanticEdges.map((x) => x.edge),
    ...otherEdges.map((x) => x.edge),
  ];

  // Only include containment/declaration edges as a tiny fallback when no semantic edges exist
  const allowFallback = options?.allowContainmentFallback ?? true;
  const maxFallback = options?.maxContainmentFallback ?? 2;
  if (allowFallback && semanticEdges.length === 0 && containmentEdges.length > 0) {
    ordered.push(...containmentEdges.slice(0, maxFallback).map((x) => x.edge));
  }

  return ordered;
}
