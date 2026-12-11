import {
  inferHttpRequestTargets,
  isGenericIdentifierToken,
  isNumericOnlyToken,
  isSpecificIdentifierShape,
  normalizeSearchQuery,
} from "./tokenizer";

export const TASK_PLANNER_VERSION = 2;

export const EVIDENCE_FACETS = [
  "identity",
  "definition",
  "implementation",
  "usages",
  "direct_callers",
  "upward_call_chain",
  "dependencies",
  "dependents",
  "tests",
  "configuration",
  "errors",
  "static_evidence",
  "runtime_evidence",
  "trigger_conditions",
] as const;

export type EvidenceFacet = (typeof EVIDENCE_FACETS)[number];

export type TaskTargetKind =
  | "symbol"
  | "file"
  | "literal"
  | "http_endpoint"
  | "free_text";

export type TaskLaneName =
  | "focus_anchors"
  | "literal"
  | "knowledge"
  | "references"
  | "graph"
  | "documentation"
  | "runtime";

export type StructuralRole =
  | "ui"
  | "service"
  | "state"
  | "persistence"
  | "interceptor"
  | "navigation"
  | "error_handling"
  | "test";

export type RequestedRelationshipKind =
  | "flow_trace"
  | "callers"
  | "origin"
  | "consumers"
  | "dependents"
  | "dependencies"
  | "impact"
  | "state_transition"
  | "trigger_conditions";

export interface StructuredTaskTarget {
  kind: TaskTargetKind;
  value: string;
  method?: string;
}

export interface StructuredTaskRequest {
  targets?: StructuredTaskTarget[];
  facets?: EvidenceFacet[];
  excludeFacets?: EvidenceFacet[];
  includePaths?: string[];
  excludePaths?: string[];
  includeRuntime?: boolean;
}

export interface PlannedTaskTarget {
  targetId: string;
  kind: TaskTargetKind;
  value: string;
  method?: string;
  source: "structured" | "focus_path" | "focus_symbol" | "http_inference" | "query_fallback";
  originalAnchor: string;
  occurrence: number;
  ambiguity: "unknown" | "possible";
}

export interface TaskPlanLane {
  lane: TaskLaneName;
  requiredFor: EvidenceFacet[];
  prerequisites: string[];
  stopConditions: string[];
  optional: boolean;
}

export interface TaskConceptGroup {
  concept: string;
  terms: string[];
  weight: number;
  source: "identifier" | "operation" | "concept" | "literal";
}

export interface TaskDecomposition {
  isNaturalLanguageTask: boolean;
  projectOverview: boolean;
  entities: string[];
  literals: string[];
  operations: string[];
  roles: StructuralRole[];
  relationships: RequestedRelationshipKind[];
  conceptGroups: TaskConceptGroup[];
  exactLookupTerms: string[];
  unresolvedSemantics: string[];
}

export interface TaskPlan {
  plannerVersion: number;
  ruleProvenance: string[];
  originalTask: string;
  originalAnchors: string[];
  targets: PlannedTaskTarget[];
  requestedFacets: EvidenceFacet[];
  unsupportedFacets: Array<{ facet: EvidenceFacet; reason: string }>;
  constraints: {
    includePaths: string[];
    excludePaths: string[];
    excludedFacets: EvidenceFacet[];
  };
  lanes: TaskPlanLane[];
  inference: {
    scope: "structured" | "structural_only";
    unclassifiedFreeForm: boolean;
  };
  decomposition: TaskDecomposition;
}

export interface CreateTaskPlanInput {
  query?: string;
  structured?: StructuredTaskRequest;
  focusPaths?: string[];
  focusSymbols?: string[];
  runtimeRequested?: boolean;
}

const FACET_LANES: Record<EvidenceFacet, TaskLaneName[]> = {
  identity: ["knowledge"],
  definition: ["knowledge"],
  implementation: ["knowledge"],
  usages: ["references", "graph"],
  direct_callers: ["references", "graph"],
  upward_call_chain: ["references", "graph"],
  dependencies: ["graph"],
  dependents: ["graph"],
  tests: ["knowledge", "documentation"],
  configuration: ["knowledge", "documentation"],
  errors: ["knowledge"],
  static_evidence: ["knowledge"],
  runtime_evidence: ["runtime"],
  trigger_conditions: ["knowledge", "references"],
};

const PARTIAL_FACETS = new Map<EvidenceFacet, string>([
  ["trigger_conditions", "verified structural ancestry only; CFG reachability is unavailable"],
]);

const OPERATION_CANONICAL_MAP: Record<string, string[]> = {
  login: ["login", "signin", "auth"],
  signin: ["signin", "login", "auth"],
  logout: ["logout", "signout", "auth"],
  signout: ["signout", "logout", "auth"],
  authenticate: ["authenticate", "auth", "login"],
  authentication: ["authentication", "auth", "login"],
  auth: ["auth", "login"],
  refresh: ["refresh", "renew"],
  renew: ["renew", "refresh"],
  renewing: ["renew", "refresh"],
  submit: ["submit", "post", "send"],
  submission: ["submit", "post", "send"],
  send: ["send", "post", "dispatch"],
  sending: ["send", "post", "dispatch"],
  upload: ["upload", "post"],
  uploading: ["upload", "post"],
  verify: ["verify", "validate", "check"],
  verification: ["verify", "validate", "check"],
  validate: ["validate", "verify"],
  validation: ["validate", "verify"],
  persist: ["persist", "store", "storage", "save"],
  persistence: ["persist", "store", "storage", "save"],
  storage: ["storage", "store", "persist"],
  store: ["store", "storage", "persist"],
  dispatch: ["dispatch", "thunk"],
  create: ["create", "post", "add"],
  delete: ["delete", "remove"],
  remove: ["remove", "delete"],
  fetch: ["fetch", "get", "load"],
  sync: ["sync", "refresh"],
  retry: ["retry", "refresh"],
  redirect: ["redirect", "navigate"],
  navigate: ["navigate", "route"],
  navigation: ["navigation", "navigate", "route"],
  subscribe: ["subscribe", "subscription"],
  subscription: ["subscription", "subscribe"],
  purchase: ["purchase", "payment", "receipt"],
  payment: ["payment", "pay", "checkout", "billing"],
  payments: ["payment", "pay", "checkout", "billing"],
  checkout: ["checkout", "payment"],
  connect: ["connect", "link"],
  disconnect: ["disconnect", "unlink"],
  expire: ["expire", "expired", "refresh"],
  expired: ["expired", "expire", "refresh"],
  record: ["record", "recording", "audio", "voice"],
  recording: ["recording", "record", "audio", "voice"],

  reaction: ["reaction", "like", "feedback"],
  feedback: ["feedback", "reaction", "like"],
  unlock: ["unlock", "paywall", "subscription"],
  paywall: ["paywall", "subscription", "purchase"],
  block: ["block", "guard", "paywall"],
  blocks: ["block", "guard", "paywall"],
  receipt: ["receipt", "purchase", "verify"],
  appointment: ["appointment", "calendar", "schedule"],
  appointments: ["appointment", "calendar", "schedule"],
  calendar: ["calendar", "appointment", "schedule"],
  profile: ["profile", "account", "user"],
  session: ["session", "token", "auth"],
  token: ["token", "auth", "session"],
  tokens: ["token", "auth", "session"],
  unauthorized: ["unauthorized", "auth", "token"],
  credential: ["credential", "token", "auth"],
  credentials: ["credential", "token", "auth"],
  stored: ["store", "storage", "persist"],
  schedule: ["schedule", "calendar"],
  booking: ["booking", "calendar", "appointment"],
  bookings: ["booking", "calendar", "appointment"],
  membership: ["membership", "subscription", "plan"],
  audio: ["audio", "voice", "record"],
  voice: ["voice", "audio", "record"],
  password: ["password", "auth", "register"],
  registration: ["registration", "register", "auth"],
  register: ["register", "registration", "auth"],
  filter: ["filter", "search", "query"],
};

const ROLE_KEYWORDS: Array<{ role: StructuralRole; tokens: string[] }> = [
  {
    role: "ui",
    tokens: [
      "ui", "screen", "screens", "page", "pages", "view", "views", "component",
      "components", "modal", "dialog", "button", "form", "input", "tab", "tabs",
      "widget", "banner", "toast", "paywall", "overlay", "tapping", "click", "submit", "submission",
    ],
  },
  {
    role: "service",
    tokens: [
      "service", "services", "client", "api", "http", "axios", "fetch", "request",
      "endpoint", "endpoints", "gateway", "repository", "adapter", "sdk", "post", "get", "put", "patch", "delete",
    ],
  },
  {
    role: "state",
    tokens: [
      "state", "store", "slice", "slices", "reducer", "reducers", "thunk", "thunks",
      "redux", "action", "actions", "selector", "selectors", "context", "hook", "hooks",
      "cache", "status", "profile",
    ],
  },
  {
    role: "persistence",
    tokens: [
      "persist", "persistence", "storage", "store", "token", "tokens", "cookie",
      "keychain", "secure", "asyncstorage", "localstorage", "database", "sqlite", "session",
    ],
  },
  {
    role: "interceptor",
    tokens: [
      "interceptor", "interceptors", "middleware", "guard", "guards", "handler",
      "handlers", "listener", "webhook", "401", "403", "unauthorized",
    ],
  },
  {
    role: "navigation",
    tokens: ["route", "routes", "router", "navigation", "navigator", "redirect", "deeplink"],
  },
  {
    role: "error_handling",
    tokens: [
      "error", "errors", "fail", "fails", "failed", "failure", "exception", "retry",
      "fallback", "timeout", "expired", "unauthorized", "forbidden", "401", "403", "404", "500",
    ],
  },
  {
    role: "test",
    tokens: ["test", "tests", "spec", "mock", "fixture", "e2e"],
  },
];

const RELATIONSHIP_PATTERNS: Array<{ kind: RequestedRelationshipKind; regex: RegExp }> = [
  { kind: "flow_trace", regex: /\b(trace|flow|from\s+.+\s+through|how\s+does\s+.+\s+work|end[- ]to[- ]end|pipeline|lifecycle)\b/i },
  { kind: "callers", regex: /\b(caller|callers|who\s+calls|invokes|invoked\s+by|called\s+by)\b/i },
  { kind: "origin", regex: /\b(origin|where\s+is\s+.+\s+defined|source\s+of|definition)\b/i },
  { kind: "consumers", regex: /\b(consumer|consumers|consuming|usage|usages|used\s+by|reads|reading)\b/i },
  { kind: "dependents", regex: /\b(dependent|dependents|downstream|affected)\b/i },
  { kind: "dependencies", regex: /\b(dependenc(?:y|ies)|imports|upstream)\b/i },
  { kind: "impact", regex: /\b(impact|blast\s+radius|what\s+breaks|changing)\b/i },
  { kind: "state_transition", regex: /\b(update|updates|updater|updaters|transition|mutation|persist|persistence|reset|clear)\b/i },
  { kind: "trigger_conditions", regex: /\b(trigger|when\s+does|condition|guard|blocks|unlock)\b/i },
];

const PROSE_NON_CONCEPT_WORDS = new Set([
  "a", "across", "active", "after", "all", "an", "and", "any", "are", "as", "at",
  "automatic", "be", "before", "between", "both", "but", "by", "call", "calls",
  "can", "code", "completing", "concurrent", "conflating", "consuming", "direct",
  "do", "does", "down", "during", "each", "empty", "file", "files", "find", "flow",
  "for", "from", "function", "functions", "get", "has", "have", "how", "if",
  "immediately", "in", "into", "is", "it", "its", "just", "like", "make",
  "marking", "method", "mobile", "monthly", "more", "most", "new", "no", "not",
  "of", "on", "only", "open", "opening", "opens", "or", "other", "out", "over",
  "parsed", "path", "related", "run", "same", "set", "setting", "should", "show",
  "shows", "some", "stale", "such", "symbol", "symbols", "tapping", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "through",
  "thumbs", "to", "trace", "under", "unrelated", "up", "update", "updates", "use",
  "used", "using", "via", "was", "were", "what", "when", "where", "which", "while",
  "explain", "complete", "major", "important", "implementation", "cite", "exact", "project-relative", "end-to-end",
  "who", "why", "will", "wipe", "with", "without", "yes",
]);

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function addTarget(
  out: PlannedTaskTarget[],
  kind: TaskTargetKind,
  value: string,
  source: PlannedTaskTarget["source"],
  originalAnchor: string,
  method?: string
): void {
  const occurrence =
    out.filter((item) => item.kind === kind && item.value === value && item.method === method)
      .length + 1;
  out.push({
    targetId: `target-${out.length + 1}`,
    kind,
    value,
    method,
    source,
    originalAnchor,
    occurrence,
    ambiguity: "unknown",
  });
}

function stemGeneralToken(word: string): string | null {
  const w = word.toLowerCase();
  if (w.length < 5) return null;
  if (w.endsWith("ies") && w.length >= 6) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ing") && w.length >= 7) return w.slice(0, -3);
  if (w.endsWith("tion") && w.length >= 8) return w.slice(0, -4);
  if (w.endsWith("ment") && w.length >= 8) return w.slice(0, -4);
  if (w.endsWith("es") && w.length >= 6 && /(ches|shes|xes|zes|ses)$/.test(w)) {
    return w.slice(0, -2);
  }
  if (w.endsWith("s") && !w.endsWith("ss") && w.length >= 5) return w.slice(0, -1);
  if (w.endsWith("ed") && w.length >= 7 && !/[aeiou][bcdfghjklmnpqrstvwxyz]ed$/.test(w)) {
    return w.slice(0, -2);
  }
  return null;
}

function extractExplicitEntities(query: string, quotedIdentifiers: string[]): string[] {
  const entities: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const trimmed = val.trim().replace(/[.,;:!?)]+$/, "");
    if (!trimmed || trimmed.length < 2) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    entities.push(trimmed);
  };

  for (const q of quotedIdentifiers) {
    if (!q.startsWith("/")) push(q);
  }

  // File paths (e.g., src/auth/login.ts, LoginScreen.tsx, axios.ts)
  const filePathRe = /\b(?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|rs|py|go|json|ya?ml|md)\b/gi;
  for (const m of query.matchAll(filePathRe)) {
    push(m[0]!);
  }

  // CamelCase, PascalCase, snake_case, dot.qualified identifiers
  const rawWords = query
    .replace(/[“”"'`?![\](){},;]+/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
  for (const word of rawWords) {
    if (word.startsWith("/") || /^https?:\/\//i.test(word)) continue;
    if (isNumericOnlyToken(word)) continue;
    if (isSpecificIdentifierShape(word) && !["end-to-end", "project-relative"].includes(word.toLowerCase())) {
      push(word);
    }
  }

  return entities.slice(0, 8);
}

function extractTaskLiterals(query: string, quotedIdentifiers: string[]): string[] {
  const literals: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    literals.push(clean);
  };

  for (const q of quotedIdentifiers) {
    push(q);
  }

  // Standalone endpoint paths like /api/auth/login or /v1/users
  const pathRe = /(?:^|[\s(])(\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%{}-]{2,})/g;
  for (const m of query.matchAll(pathRe)) {
    const cleaned = m[1]!.replace(/[.,;:!?)]+$/, "");
    if (cleaned.length >= 3 && !cleaned.startsWith("//")) {
      push(cleaned);
    }
  }

  // HTTP status code literals (e.g., 401, 403, 404, 500) in HTTP/auth/error contexts
  const hasHttpOrErrorContext = /\b(http|status|response|error|auth|token|refresh|retry|interceptor|axios|fetch|unauthorized|forbidden|expired|session|api|endpoint)\b/i.test(
    query
  );
  if (hasHttpOrErrorContext) {
    for (const m of query.matchAll(/\b(401|403|404|409|422|429|500|502|503)\b/g)) {
      push(m[1]!);
    }
  }

  return literals.slice(0, 8);
}

export function decomposeTaskQuery(
  query: string,
  targets: PlannedTaskTarget[],
  structured?: StructuredTaskRequest
): TaskDecomposition {
  const norm = normalizeSearchQuery(query);
  const words = norm.rawTokens.filter(Boolean);
  const hasExplicitNonFreeTargets = targets.some(
    (t) => t.kind !== "free_text" && t.source !== "query_fallback"
  );
  const isSingleTokenLookup =
    words.length <= 1 ||
    (words.length === 2 && norm.quotedIdentifiers.length > 0);
  const isNaturalLanguageTask =
    !structured?.targets?.length &&
    !isSingleTokenLookup &&
    words.length >= 3 &&
    targets.some((t) => t.kind === "free_text");

  const entities = extractExplicitEntities(query, norm.quotedIdentifiers);
  const literals = extractTaskLiterals(query, norm.quotedIdentifiers);

  const lowerTokens = norm.meaningfulTokens.map((t) => t.toLowerCase());
  const lowerTokenSet = new Set(lowerTokens.flatMap(token => token.split(/[^a-z0-9]+/)));

  const operations: string[] = [];
  const opSeen = new Set<string>();
  for (const tok of lowerTokens) {
    if (OPERATION_CANONICAL_MAP[tok]) {
      const canonical = OPERATION_CANONICAL_MAP[tok]![0]!;
      if (!opSeen.has(canonical)) {
        opSeen.add(canonical);
        operations.push(canonical);
      }
    }
  }

  const roles: StructuralRole[] = [];
  for (const entry of ROLE_KEYWORDS) {
    if (entry.tokens.some((kw) => lowerTokenSet.has(kw))) {
      roles.push(entry.role);
    }
  }

  const relationships: RequestedRelationshipKind[] = [];
  for (const pat of RELATIONSHIP_PATTERNS) {
    if (pat.regex.test(query)) {
      relationships.push(pat.kind);
    }
  }

  const conceptGroups: TaskConceptGroup[] = [];
  const conceptSeen = new Set<string>();
  const addConcept = (
    concept: string,
    terms: string[],
    weight: number,
    source: TaskConceptGroup["source"]
  ) => {
    const key = concept.toLowerCase();
    if (!key || conceptSeen.has(key)) return;
    const cleanTerms = unique(
      terms
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2 && !isNumericOnlyToken(t) && !PROSE_NON_CONCEPT_WORDS.has(t))
    ).slice(0, 5);
    if (cleanTerms.length === 0) return;
    conceptSeen.add(key);
    conceptGroups.push({ concept: key, terms: cleanTerms, weight, source });
  };

  // 1. Explicit entities get highest concept priority
  for (const entity of entities) {
    const subParts = entity
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[/_.\-:]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 2 && !PROSE_NON_CONCEPT_WORDS.has(p));
    addConcept(entity.toLowerCase(), [entity.toLowerCase(), ...subParts], 1.0, "identifier");
  }

  // 2. Domain operations & salient nouns (preserve query order, prioritize non-generic nouns)
  for (const tok of lowerTokens) {
    if (tok.length < 3 || isNumericOnlyToken(tok)) continue;
    if (PROSE_NON_CONCEPT_WORDS.has(tok)) continue;
    if (tok.startsWith("/")) continue;

    const opVariants = OPERATION_CANONICAL_MAP[tok];
    if (opVariants) {
      addConcept(opVariants[0]!, [tok, ...opVariants], 0.9, "operation");
      continue;
    }

    if (isGenericIdentifierToken(tok)) continue;

    const stemmed = stemGeneralToken(tok);
    const terms = stemmed && stemmed !== tok ? [tok, stemmed] : [tok];
    addConcept(tok, terms, 0.75, "concept");
  }

  // Sort by weight descending (explicit identifiers > canonical operations > general concepts), preserving query order within ties
  conceptGroups.sort((a, b) => b.weight - a.weight);

  // Keep bounded to 8 highest-signal concept groups
  const boundedConcepts = conceptGroups.slice(0, 8);

  // Determine exactLookupTerms:
  // - For non-NL tasks (exact lookup, structured targets, single-token queries): preserve all raw/quoted tokens.
  // - For NL tasks: ONLY include explicit entities, quoted identifiers, and non-generic specific tokens (never generic words or bare numbers).
  let exactLookupTerms: string[];
  if (!isNaturalLanguageTask || hasExplicitNonFreeTargets) {
    exactLookupTerms = unique([...norm.quotedIdentifiers, ...norm.rawTokens]).slice(0, 12);
  } else {
    const specificTerms: string[] = [...norm.quotedIdentifiers, ...entities];
    for (const raw of norm.rawTokens) {
      const lower = raw.toLowerCase();
      if (isNumericOnlyToken(lower)) continue;
      if (PROSE_NON_CONCEPT_WORDS.has(lower) || isGenericIdentifierToken(lower)) continue;
      if (isSpecificIdentifierShape(raw) || lower.length >= 5) {
        specificTerms.push(raw);
      }
    }
    exactLookupTerms = unique(specificTerms).slice(0, 10);
  }

  const unresolvedSemantics: string[] = [];
  if (isNaturalLanguageTask && entities.length === 0 && literals.length === 0) {
    unresolvedSemantics.push("no_explicit_symbol_or_literal_anchor");
  }
  if (relationships.includes("flow_trace") && boundedConcepts.length < 2) {
    unresolvedSemantics.push("under_specified_flow_stages");
  }

  return {
    isNaturalLanguageTask,
    projectOverview: isNaturalLanguageTask && /\b(architecture|project overview|repository overview|application entry points?)\b/i.test(query),
    entities,
    literals,
    operations,
    roles,
    relationships,
    conceptGroups: boundedConcepts,
    exactLookupTerms,
    unresolvedSemantics,
  };
}

/**
 * Pure, deterministic planning.
 * Preserves exact structured/HTTP/focus targets and deterministically decomposes
 * natural-language tasks into entities, operations, structural roles, and concept groups.
 */
export function createTaskPlan(input: CreateTaskPlanInput): TaskPlan {
  const query = input.query ?? "";
  const structured = input.structured;
  const targets: PlannedTaskTarget[] = [];
  const anchors: string[] = [];

  for (const target of structured?.targets ?? []) {
    anchors.push(target.value);
    addTarget(targets, target.kind, target.value, "structured", target.value, target.method);
  }
  for (const value of input.focusPaths ?? []) {
    anchors.push(value);
    addTarget(targets, "file", value, "focus_path", value);
  }
  for (const value of input.focusSymbols ?? []) {
    anchors.push(value);
    addTarget(targets, "symbol", value, "focus_symbol", value);
  }

  if (!structured?.targets?.length) {
    const rawHttpAnchors = Array.from(
      query.matchAll(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\S+/giu)
    ).map((match) => match[0]!);
    let httpIndex = 0;
    for (const target of inferHttpRequestTargets(query)) {
      const anchor = rawHttpAnchors[httpIndex++] ?? `${target.method} ${target.endpointPath}`;
      anchors.push(anchor);
      addTarget(
        targets,
        "http_endpoint",
        target.endpointPath,
        "http_inference",
        anchor,
        target.method
      );
    }
  }

  if (targets.length === 0) {
    anchors.push(query);
    addTarget(targets, "free_text", query, "query_fallback", query);
  }

  for (const target of targets) {
    if (
      targets.filter(
        (item) =>
          item.kind === target.kind &&
          item.value === target.value &&
          item.method === target.method
      ).length > 1
    ) {
      target.ambiguity = "possible";
    }
  }

  const decomposition = decomposeTaskQuery(query, targets, structured);

  const fallback: EvidenceFacet[] = [
    "identity",
    "definition",
    "implementation",
    "usages",
    "direct_callers",
    "upward_call_chain",
    "dependencies",
    "dependents",
    "tests",
    "configuration",
    "errors",
    "static_evidence",
  ];
  const requested = unique<EvidenceFacet>([
    ...(structured?.facets?.length ? structured.facets : fallback),
    ...(structured?.includeRuntime || input.runtimeRequested ? (["runtime_evidence"] as const) : []),
  ]);
  const excluded = unique<EvidenceFacet>(structured?.excludeFacets ?? []);
  const facets = requested.filter((facet) => !excluded.includes(facet));
  const unsupported = facets.flatMap((facet) =>
    PARTIAL_FACETS.has(facet) ? [{ facet, reason: PARTIAL_FACETS.get(facet)! }] : []
  );

  const laneSet = new Set<TaskLaneName>();
  if (
    (input.focusPaths?.length ?? 0) + (input.focusSymbols?.length ?? 0) > 0 ||
    targets.some(
      (target) =>
        target.source === "structured" && (target.kind === "file" || target.kind === "symbol")
    )
  ) {
    laneSet.add("focus_anchors");
  }
  if (targets.some((target) => target.kind === "literal" || target.kind === "http_endpoint")) {
    laneSet.add("literal");
  }
  if (targets.some((target) => target.kind === "http_endpoint")) {
    laneSet.add("references");
  }
  for (const facet of facets) {
    for (const lane of FACET_LANES[facet]) {
      laneSet.add(lane);
    }
  }
  if (laneSet.has("references") || laneSet.has("graph") || laneSet.has("documentation")) {
    laneSet.add("knowledge");
  }

  const order: TaskLaneName[] = [
    "focus_anchors",
    "literal",
    "knowledge",
    "references",
    "graph",
    "documentation",
    "runtime",
  ];
  const lanes: TaskPlanLane[] = order
    .filter((lane) => laneSet.has(lane))
    .map((lane) => ({
      lane,
      requiredFor: facets.filter((facet) => FACET_LANES[facet].includes(lane)),
      prerequisites:
        lane === "literal"
          ? ["literal-index:ready-or-legacy-fallback"]
          : lane === "references"
            ? ["reference-index:current"]
            : lane === "graph"
              ? ["project-graph:current"]
              : lane === "runtime"
                ? ["runtime-agent:available"]
                : ["knowledge-index:current"],
      stopConditions: ["cancelled", "snapshot_changed", "lane_complete", "bounded_limit_reported"],
      optional: lane === "runtime" && !facets.includes("runtime_evidence"),
    }));

  const ruleProvenance: string[] = [
    structured ? "structured-task-v1" : "conservative-fallback-v1",
    targets.some((t) => t.source === "http_inference")
      ? "http-structural-inference-v1"
      : decomposition.conceptGroups.length > 0
        ? "deterministic-task-decomposition-v2"
        : "no-natural-language-inference",
  ];

  return {
    plannerVersion: TASK_PLANNER_VERSION,
    ruleProvenance,
    originalTask: query,
    originalAnchors: anchors,
    targets,
    requestedFacets: facets,
    unsupportedFacets: unsupported,
    constraints: {
      includePaths: [...(structured?.includePaths ?? [])],
      excludePaths: [...(structured?.excludePaths ?? [])],
      excludedFacets: excluded,
    },
    lanes,
    inference: {
      scope: structured ? "structured" : "structural_only",
      unclassifiedFreeForm: !structured && targets.some((target) => target.kind === "free_text"),
    },
    decomposition,
  };
}
