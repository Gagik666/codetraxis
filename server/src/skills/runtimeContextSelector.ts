import {
  queryRetainedRuntimeConsoleEvents,
  queryRetainedRuntimeErrorEvents,
  queryRetainedRuntimeNetworkEvents,
} from "../utils/agent/debugHub";
import { ApproxCharTokenCounter } from "../utils/indexer/knowledge/tokenizer";
import type {
  ContextPack,
  RuntimeEvidenceItem,
  RuntimeEvidenceSection,
} from "../utils/indexer/knowledge/knowledgeTypes";
import { redactSensitiveText } from "../utils/security/secretRedactor";
import type { RuntimeEvidenceAccess } from "./contextQueryKernelHost";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
  "which", "why", "how", "does", "did", "are", "was", "were", "has", "have",
  "had", "not", "but", "into", "after", "before", "about", "find", "trace",
  "check", "investigate", "debug", "fix", "issue", "bug", "problem", "error",
  "errors", "fail", "fails", "failed", "failure", "sometimes", "always",
]);

// Generic symptom words that appear across unrelated subsystems (billing, telemetry, charts).
// When the task query contains domain-specific terms, generic symptom words alone must not select an event.
const GENERIC_SYMPTOM_TERMS = new Set([
  "timeout", "unauthorized", "forbidden", "network", "request", "response",
  "status", "server", "client", "exception", "rejected", "unknown", "internal",
]);

const MAX_RUNTIME_BUDGET_RATIO = 0.15;
const MAX_SELECTED_ITEMS = 8;
const MAX_CANDIDATES_PER_SOURCE = 100;
const MAX_CONSOLE_CANDIDATES = 50;

function tokenizeTerms(text: string, preserveHyphens = false): string[] {
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const splitter = preserveHyphens ? /[^a-z0-9_-]+/ : /[^a-z0-9_]+/;
  const raw = splitCamel
    .toLowerCase()
    .split(splitter)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return Array.from(new Set(raw));
}

function scrubPreview(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const scrubbed = redactSensitiveText(value.trim()).text;
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen - 3)}...` : scrubbed;
}

function sanitizeStackPreview(stack: unknown): string | undefined {
  if (typeof stack !== "string" || !stack.trim()) return undefined;
  const lines = stack
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(0, 3);
  if (lines.length === 0) return undefined;
  return scrubPreview(lines.join("\n"), 320);
}

function sanitizeUrlForContext(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  let cleaned = rawUrl.trim();
  try {
    const u = new URL(cleaned);
    u.username = "";
    u.password = "";
    const keptParams: string[] = [];
    u.searchParams.forEach((_, k) => keptParams.push(k));
    // Keep only pathname + param key names (omit raw query values for conservative privacy)
    const qs = keptParams.length > 0 ? `?${keptParams.map((k) => `${k}=...`).join("&")}` : "";
    cleaned = `${u.origin}${u.pathname}${qs}`;
  } catch {
    const qIdx = cleaned.indexOf("?");
    if (qIdx >= 0) cleaned = cleaned.slice(0, qIdx);
  }
  return scrubPreview(cleaned, 240);
}

function sanitizeRuntimeSourceLocation(
  raw: unknown,
  allowedProjectIds: Set<string>
): RuntimeEvidenceItem["sourceLocation"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.projectId !== "string" || !allowedProjectIds.has(value.projectId) ||
    typeof value.relativePath !== "string" || !value.relativePath.trim() ||
    value.relativePath.startsWith("/") || value.relativePath.split(/[\\/]+/).includes("..") ||
    typeof value.line !== "number" || !Number.isInteger(value.line) || value.line < 1 ||
    typeof value.column !== "number" || !Number.isInteger(value.column) || value.column < 1 ||
    typeof value.resolution !== "string"
  ) return undefined;
  return {
    projectId: value.projectId,
    relativePath: value.relativePath.replace(/\\/g, "/").slice(0, 512),
    line: value.line,
    column: value.column,
    ...(typeof value.functionName === "string" && value.functionName.trim()
      ? { functionName: value.functionName.trim().slice(0, 160) }
      : {}),
    resolution: value.resolution.slice(0, 48),
    provenance: "runtime_correlated",
  };
}

interface CandidateScored {
  item: RuntimeEvidenceItem;
  score: number;
  legacyScore: number;
  arrivalSeq: number;
  exactEndpointMatch: boolean;
  explicitFailureIntent: boolean;
  isFailure: boolean;
  hasCallSiteStack: boolean;
}

export interface RuntimeRankingDiagnostic {
  eventId: string;
  legacyScore: number;
  score: number;
  exactEndpointMatch: boolean;
  explicitFailureIntent: boolean;
  isFailure: boolean;
  hasCallSiteStack: boolean;
}

interface EndpointIntent {
  method: string;
  normalizedPath: string;
  explicitFailureIntent: boolean;
}

const EXACT_ENDPOINT_MATCH_BONUS = 80;
const EXPLICIT_FAILURE_INTENT_BONUS = 100;

function normalizeEndpointPath(raw: string): string | null {
  try {
    const parsed = new URL(raw, "http://codetraxis.local");
    let normalized = parsed.pathname.replace(/\/{2,}/g, "/");
    if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
    return normalized.toLowerCase();
  } catch {
    return null;
  }
}

function extractEndpointIntent(query: string): EndpointIntent | null {
  const match = /\b(GET|POST|PUT|PATCH|DELETE)\s+((?:https?:\/\/[^\s/]+)?\/[^\s,)]+)/i.exec(query);
  if (!match) return null;
  const normalizedPath = normalizeEndpointPath(match[2]!);
  if (!normalizedPath) return null;
  const explicitFailureIntent =
    /\b(?:error|errors|fail|fails|failed|failing|failure|unsuccessful|5xx)\b/i.test(query) ||
    /\b(?:http|status)\s*5\d\d\b/i.test(query);
  return {
    method: match[1]!.toUpperCase(),
    normalizedPath,
    explicitFailureIntent,
  };
}

export function selectTaskAwareRuntimeEvidence(params: {
  runtimeIds: string[];
  query: string;
  staticPack: ContextPack;
  maxTokens: number;
  streamId?: string;
  preferCorrelatable?: boolean;
  rankingDiagnostics?: RuntimeRankingDiagnostic[];
  runtime?: Pick<RuntimeEvidenceAccess, "queryNetwork" | "queryConsole" | "queryErrors">;
}): RuntimeEvidenceSection | undefined {
  const {
    runtimeIds,
    query,
    staticPack,
    maxTokens,
    streamId,
    preferCorrelatable = false,
    rankingDiagnostics,
    runtime,
  } = params;
  const queryNetwork = runtime?.queryNetwork ?? queryRetainedRuntimeNetworkEvents;
  const queryErrors = runtime?.queryErrors ?? queryRetainedRuntimeErrorEvents;
  const queryConsole = runtime?.queryConsole ?? queryRetainedRuntimeConsoleEvents;
  const counter = new ApproxCharTokenCounter();
  const endpointIntent = extractEndpointIntent(query);
  const allowedRuntimeProjectIds = new Set(runtimeIds);

  const staticTokens = staticPack.estimatedTokenCount ?? 0;
  const residualBudget = Math.max(0, maxTokens - staticTokens);
  const maxRuntimeBudget = Math.floor(maxTokens * MAX_RUNTIME_BUDGET_RATIO);
  const runtimeTokenBudget = Math.min(residualBudget, maxRuntimeBudget);

  if (runtimeTokenBudget < 40) {
    return undefined;
  }

  const queryTerms = tokenizeTerms(query);
  const contextTerms = new Set<string>();
  for (const rf of staticPack.relevantFiles ?? []) {
    for (const t of tokenizeTerms(rf.relativePath)) contextTerms.add(t);
  }
  for (const u of staticPack.units ?? []) {
    if (u.unitType === "symbol" && u.title) {
      for (const t of tokenizeTerms(u.title)) contextTerms.add(t);
    }
  }

  const targetedNetRes = endpointIntent ? queryNetwork(runtimeIds, {
    streamId,
    method: endpointIntent.method,
    search: endpointIntent.normalizedPath,
    limit: MAX_CANDIDATES_PER_SOURCE,
  }) : null;
  const broadNetRes = queryNetwork(runtimeIds, {
    streamId,
    limit: MAX_CANDIDATES_PER_SOURCE,
  });
  const networkItems = new Map<string, (typeof broadNetRes.items)[number]>();
  for (const raw of targetedNetRes?.items ?? []) {
    networkItems.set(typeof raw.id === "string" ? raw.id : JSON.stringify(raw), raw);
  }
  for (const raw of broadNetRes.items) {
    networkItems.set(typeof raw.id === "string" ? raw.id : JSON.stringify(raw), raw);
  }
  const errRes = queryErrors(runtimeIds, {
    streamId,
    limit: MAX_CANDIDATES_PER_SOURCE,
  });
  const conErrRes = queryConsole(runtimeIds, {
    level: "error",
    streamId,
    limit: MAX_CONSOLE_CANDIDATES,
  });
  const conWarnRes = queryConsole(runtimeIds, {
    level: "warn",
    streamId,
    limit: MAX_CONSOLE_CANDIDATES,
  });

  const allRaw = [
    ...[...networkItems.values()].map((raw) => ({ kind: "network" as const, raw })),
    ...errRes.items.map((raw) => ({ kind: "error" as const, raw })),
    ...conErrRes.items.map((raw) => ({ kind: "console" as const, raw })),
    ...conWarnRes.items.map((raw) => ({ kind: "console" as const, raw })),
  ];
  const sourceRows: RuntimeEvidenceSection["sourceQueryTruncation"]["sources"] = [
    {
      source: "network",
      totalMatched: broadNetRes.totalMatched,
      evaluated: networkItems.size,
      truncated: broadNetRes.totalMatched > networkItems.size,
    },
    { source: "error", totalMatched: errRes.totalMatched, evaluated: errRes.returnedCount, truncated: errRes.totalMatched > errRes.returnedCount },
    { source: "console_error", totalMatched: conErrRes.totalMatched, evaluated: conErrRes.returnedCount, truncated: conErrRes.totalMatched > conErrRes.returnedCount },
    { source: "console_warn", totalMatched: conWarnRes.totalMatched, evaluated: conWarnRes.returnedCount, truncated: conWarnRes.totalMatched > conWarnRes.returnedCount },
  ];
  const omittedBeforeRanking = sourceRows.reduce(
    (sum, row) => sum + Math.max(0, row.totalMatched - row.evaluated),
    0
  );
  const sourceQueryTruncation = {
    truncated: omittedBeforeRanking > 0,
    omittedBeforeRanking,
    sources: sourceRows,
  };

  if (allRaw.length === 0) {
    return {
      enabled: true,
      items: [],
      selectedCount: 0,
      omittedCount: 0,
      estimatedTokens: 0,
      budgetTokens: runtimeTokenBudget,
      tokenEstimator: "approx-char-4",
      sourceQueryTruncation,
    };
  }

  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const entry of allRaw) {
    const ts = typeof entry.raw.timestamp === "number" ? entry.raw.timestamp : 0;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  const tsSpan = Math.max(1, maxTs - minTs);

  const scored: CandidateScored[] = [];

  for (const entry of allRaw) {
    const r = entry.raw;
    const ts = typeof r.timestamp === "number" ? r.timestamp : 0;
    const arrivalSeq = typeof r.serverArrivalSequence === "number" ? r.serverArrivalSequence : 0;
    const recencyBonus = ((ts - minTs) / tsSpan) * 5;

    let baseScore = 0;
    let hay = "";
    let item: RuntimeEvidenceItem;
    let isFailure = false;
    let hasCallSiteStack = false;
    let exactEndpointMatch = false;

    if (entry.kind === "network") {
      const tState = typeof r.transportState === "string" ? r.transportState : (typeof r.state === "string" ? r.state : null);
      const hOutcome = typeof r.httpOutcome === "string" ? r.httpOutcome : null;
      const hStatus = typeof r.httpStatus === "number" ? r.httpStatus : (typeof r.status === "number" ? r.status : null);
      isFailure =
        tState === "error" ||
        tState === "aborted" ||
        hOutcome === "failure" ||
        (hStatus !== null && hStatus >= 400);

      hasCallSiteStack = typeof r.callSiteStack === "string" && Boolean(r.callSiteStack.trim());
      baseScore = isFailure ? 40 : 5;
      if (preferCorrelatable && hasCallSiteStack) {
        baseScore += 12;
      }
      const safeUrl = sanitizeUrlForContext(r.url);
      const errSum = r.errorSummary && typeof r.errorSummary === "object"
        ? (r.errorSummary as Record<string, unknown>)
        : null;
      const errMsg = errSum ? scrubPreview(errSum.message, 200) : undefined;
      const errName = errSum ? scrubPreview(errSum.name, 80) : undefined;
      const method = typeof r.method === "string" ? r.method : "GET";
      const sourceLocation = sanitizeRuntimeSourceLocation(r.sourceLocation, allowedRuntimeProjectIds);
      const eventPath = typeof r.url === "string" ? normalizeEndpointPath(r.url) : null;
      exactEndpointMatch = Boolean(
        endpointIntent &&
          eventPath === endpointIntent.normalizedPath &&
          method.toUpperCase() === endpointIntent.method
      );

      hay = `${method} ${safeUrl ?? ""} ${hStatus ?? ""} ${errName ?? ""} ${errMsg ?? ""}`.toLowerCase();

      item = {
        eventId: typeof r.id === "string" ? r.id : `net_${arrivalSeq}`,
        eventType: "network",
        timestamp: ts,
        streamId: typeof r.streamId === "string" ? r.streamId : null,
        sequence: typeof r.sequence === "number" ? r.sequence : null,
        severity: isFailure ? "error" : "info",
        provenance: "runtime_observed",
        transport: typeof r.transport === "string" ? r.transport : null,
        method,
        url: safeUrl,
        transportState: tState,
        httpStatus: hStatus,
        httpOutcome: hOutcome,
        durationMs: typeof r.durationMs === "number" ? r.durationMs : null,
        ...(errName ? { errorName: errName } : {}),
        ...(errMsg ? { message: errMsg } : {}),
        ...(sourceLocation ? { sourceLocation } : {}),
      };
    } else if (entry.kind === "error") {
      baseScore = 38;
      const errObj = r.error && typeof r.error === "object" ? (r.error as Record<string, unknown>) : {};
      const errName = scrubPreview(errObj.name ?? "Error", 80);
      const msg = scrubPreview(errObj.message, 320);
      const stackPreview = sanitizeStackPreview(errObj.stack);
      const subtype = typeof r.subtype === "string" ? r.subtype : "uncaught_exception";

      hay = `${subtype} ${errName ?? ""} ${msg ?? ""} ${stackPreview ?? ""}`.toLowerCase();

      item = {
        eventId: typeof r.id === "string" ? r.id : `err_${arrivalSeq}`,
        eventType: "error",
        subtype,
        timestamp: ts,
        streamId: typeof r.streamId === "string" ? r.streamId : null,
        sequence: typeof r.sequence === "number" ? r.sequence : null,
        severity: r.isFatal === true ? "fatal" : "error",
        provenance: "runtime_observed",
        errorName: errName,
        message: msg,
        ...(stackPreview ? { stackPreview } : {}),
      };
    } else {
      const level = typeof r.level === "string" ? r.level : "log";
      if (level !== "error" && level !== "warn") continue;
      baseScore = level === "error" ? 32 : 18;
      const msg = scrubPreview(r.messagePreview, 320);
      hay = `${level} ${msg ?? ""}`.toLowerCase();

      item = {
        eventId: typeof r.id === "string" ? r.id : `con_${arrivalSeq}`,
        eventType: "console",
        timestamp: ts,
        streamId: typeof r.streamId === "string" ? r.streamId : null,
        sequence: typeof r.sequence === "number" ? r.sequence : null,
        severity: level === "error" ? "error" : "warn",
        provenance: "runtime_observed",
        level,
        message: msg,
      };
    }

    const hayTokens = new Set(
      entry.kind === "network"
        ? [...tokenizeTerms(hay, true), ...tokenizeTerms(hay, false)]
        : tokenizeTerms(hay)
    );
    const domainQueryTerms = queryTerms.filter((t) => !GENERIC_SYMPTOM_TERMS.has(t));
    let domainQueryMatchCount = 0;
    let genericQueryMatchCount = 0;
    for (const term of queryTerms) {
      const matched =
        hayTokens.has(term) ||
        (entry.kind !== "network" && term.length >= 5 && hay.includes(term));
      if (!matched) continue;
      if (GENERIC_SYMPTOM_TERMS.has(term)) genericQueryMatchCount += 1;
      else domainQueryMatchCount += 1;
    }
    let ctxMatchCount = 0;
    for (const term of contextTerms) {
      if (
        term.length >= 4 &&
        !GENERIC_SYMPTOM_TERMS.has(term) &&
        (hayTokens.has(term) || (entry.kind !== "network" && term.length >= 5 && hay.includes(term)))
      ) {
        ctxMatchCount += 1;
      }
    }

    const hasDomainAnchor = domainQueryMatchCount > 0 || ctxMatchCount > 0;
    // Strict relevance gate: when query has domain-specific terms, require at least one domain/context match
    if (domainQueryTerms.length > 0) {
      if (!hasDomainAnchor) continue;
    } else if (genericQueryMatchCount === 0 && ctxMatchCount === 0) {
      continue;
    }

    // Also exclude successful 2xx/3xx requests unless they match at least one domain query term
    if (item.eventType === "network" && item.severity === "info" && domainQueryMatchCount === 0) {
      continue;
    }

    const legacyRelevanceScore =
      baseScore +
      Math.min(75, domainQueryMatchCount * 25) +
      Math.min(10, genericQueryMatchCount * 3) +
      Math.min(30, ctxMatchCount * 10) +
      recencyBonus;
    const endpointPriorityBonus = exactEndpointMatch ? EXACT_ENDPOINT_MATCH_BONUS : 0;
    const failureIntentBonus = endpointIntent?.explicitFailureIntent && isFailure
      ? EXPLICIT_FAILURE_INTENT_BONUS
      : 0;
    const relevanceScore = legacyRelevanceScore + endpointPriorityBonus + failureIntentBonus;

    scored.push({
      item,
      score: Number(relevanceScore.toFixed(2)),
      legacyScore: Number(legacyRelevanceScore.toFixed(2)),
      arrivalSeq,
      exactEndpointMatch,
      explicitFailureIntent: endpointIntent?.explicitFailureIntent ?? false,
      isFailure,
      hasCallSiteStack,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.item.timestamp - a.item.timestamp ||
      b.arrivalSeq - a.arrivalSeq ||
      a.item.eventId.localeCompare(b.item.eventId)
  );

  if (rankingDiagnostics) {
    rankingDiagnostics.push(
      ...scored.map((candidate) => ({
        eventId: candidate.item.eventId,
        legacyScore: candidate.legacyScore,
        score: candidate.score,
        exactEndpointMatch: candidate.exactEndpointMatch,
        explicitFailureIntent: candidate.explicitFailureIntent,
        isFailure: candidate.isFailure,
        hasCallSiteStack: candidate.hasCallSiteStack,
      }))
    );
  }

  const selected: RuntimeEvidenceItem[] = [];
  let usedTokens = 0;
  let omittedCount = omittedBeforeRanking;

  for (const cand of scored) {
    if (selected.length >= MAX_SELECTED_ITEMS) {
      omittedCount += 1;
      continue;
    }
    const est = counter.countTokens(JSON.stringify(cand.item));
    if (usedTokens + est > runtimeTokenBudget) {
      omittedCount += 1;
      continue;
    }
    usedTokens += est;
    selected.push(cand.item);
  }

  return {
    enabled: true,
    items: selected,
    selectedCount: selected.length,
    omittedCount,
    estimatedTokens: usedTokens,
    budgetTokens: runtimeTokenBudget,
    tokenEstimator: "approx-char-4",
    sourceQueryTruncation,
  };
}
