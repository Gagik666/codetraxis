import type { NormalizedQuery, TokenCounter } from "./knowledgeTypes";

const QUERY_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "do",
  "does",
  "for",
  "from",
  "how",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

/**
 * Provider-neutral heuristic token estimator (serialized UTF-8 bytes / 4).
 * Explicitly marked as approximate (`isExact = false`).
 */
export class ApproxCharTokenCounter implements TokenCounter {
  public readonly name = "heuristic_utf8_bytes_div_4";
  public readonly isExact = false;

  public countTokens(text: string): number {
    if (!text) return 0;
    return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
  }
}

/**
 * Splits camelCase, PascalCase, snake_case, kebab-case, dot and path identifiers
 * into searchable space-separated subtokens while preserving original tokens.
 */
export function expandIdentifierTokens(input: string): string {
  if (!input) return "";
  const separated = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[/_.\-:\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!separated || separated === input.trim()) {
    return input.trim();
  }
  return `${input.trim()} ${separated.toLowerCase()}`;
}

/**
 * Derives a bounded conventional symbol-name hint from an explicit HTTP method + path.
 * The hint is only a retrieval candidate; callers must verify it against Symbol Index
 * before using it as a focus anchor.
 */
export function inferHttpRequestSymbolHint(rawQuery: string): string | null {
  return inferHttpRequestTargets(rawQuery)[0]?.symbolHint ?? null;
}

export interface HttpRequestTargetHint {
  method: string;
  endpointPath: string;
  symbolHint: string;
}

/**
 * Extracts at most four distinct method/path targets. A single explicit path may
 * be shared by a bounded list of methods ("GET and PUT ... /path"). Multiple
 * explicit method/path pairs remain paired and are never cross-multiplied.
 */
export function inferHttpRequestTargets(rawQuery: string): HttpRequestTargetHint[] {
  const query = rawQuery ?? "";
  const pairRe = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^\s/]+)?(\/[\p{L}\p{N}._~!$&'()*+,;=:@%/?#{}-]+)/giu;
  const pairs: Array<{ method: string; endpoint: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(query)) !== null && pairs.length < 4) {
    pairs.push({ method: match[1]!, endpoint: match[2]!, index: match.index });
  }

  const allPaths = Array.from(query.matchAll(/(?:https?:\/\/[^\s/]+)?(\/[\p{L}\p{N}._~!$&'()*+,;=:@%/?#{}-]+)/giu));
  const uniquePaths = new Set(allPaths.map((item) => normalizeCapturedEndpoint(query, item[1]!, item.index ?? 0)));
  const methods = Array.from(query.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\b/gi)).map((item) => item[1]!);
  const rawTargets = pairs.map((pair) => ({ method: pair.method, endpoint: pair.endpoint, index: pair.index }));
  if (uniquePaths.size === 1 && methods.length > rawTargets.length) {
    const endpoint = allPaths[0]?.[1];
    const index = allPaths[0]?.index ?? 0;
    if (endpoint) {
      for (const method of methods) rawTargets.push({ method, endpoint, index });
    }
  }

  const targets: HttpRequestTargetHint[] = [];
  const seen = new Set<string>();
  for (const target of rawTargets) {
    const inferred = inferTarget(target.method, normalizeCapturedEndpoint(query, target.endpoint, target.index));
    if (!inferred) continue;
    const key = `${inferred.method}:${inferred.endpointPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(inferred);
    if (targets.length >= 4) break;
  }
  return targets;
}

function normalizeCapturedEndpoint(query: string, endpoint: string, matchIndex: number): string {
  let capturedEndpoint = endpoint.replace(/[.,]+$/, "");
  const prefix = query.slice(0, Math.max(0, matchIndex)).trimEnd();
  const surroundingCloser = prefix.endsWith("(") ? ")" : prefix.endsWith("[") ? "]" : prefix.endsWith("{") ? "}" : null;
  if (surroundingCloser && capturedEndpoint.endsWith(surroundingCloser)) capturedEndpoint = capturedEndpoint.slice(0, -1);
  return capturedEndpoint;
}

function inferTarget(rawMethod: string, capturedEndpoint: string): HttpRequestTargetHint | null {
  const method = rawMethod.toLowerCase();

  let pathname: string;
  try {
    const parsed = new URL(capturedEndpoint, "http://codetraxis.local");
    if (/%(?![0-9A-Fa-f]{2})/.test(capturedEndpoint)) return null;
    const withoutOrigin = /^https?:\/\//i.test(capturedEndpoint)
      ? capturedEndpoint.slice(capturedEndpoint.indexOf("/", capturedEndpoint.indexOf("://") + 3))
      : capturedEndpoint;
    pathname = (withoutOrigin || parsed.pathname).split(/[?#]/, 1)[0] || "/";
  } catch {
    return null;
  }
  const segments = pathname
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  const tail = [...segments].reverse().find((segment) => !/^[:{][^}\s]+}?$/.test(segment));
  if (!tail || /^v\d+$/i.test(tail)) return null;

  const words = tail
    .split(/[^\p{L}\p{N}]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length === 0) return null;

  const pascalTail = words
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");
  return { method: method.toUpperCase(), endpointPath: pathname, symbolHint: `${method}${pascalTail}` };
}

const GENERIC_IDENTIFIER_TOKENS = new Set([
  "a", "across", "active", "add", "after", "all", "an", "and", "any", "api", "app", "are",
  "arg", "args", "as", "at", "base", "be", "before", "body", "button", "by", "call", "callback",
  "caller", "callers", "calls", "check", "class", "client", "code", "component", "components",
  "config", "consumer", "consumers", "context", "core", "ctx", "data", "dir", "direct", "do",
  "does", "during", "empty", "endpoint", "endpoints", "err", "error", "errors", "event",
  "events", "fail", "failed", "fails", "field", "file", "files", "find", "first", "flag",
  "flow", "fn", "for", "form", "from", "func", "function", "functions", "get", "handle",
  "handler", "has", "how", "id", "ids", "in", "index", "info", "init", "input", "into", "is",
  "it", "item", "items", "key", "keys", "kind", "last", "list", "load", "main", "message",
  "messages", "meta", "method", "mock", "modal", "mode", "module", "name", "new", "next", "no",
  "node", "not", "of", "on", "open", "opens", "option", "options", "opts", "or", "origin",
  "page", "param", "params", "path", "prev", "props", "query", "read", "reducer", "reducers",
  "related", "req", "request", "res", "response", "responses", "result", "results", "root",
  "route", "router", "run", "save", "screen", "screens", "selector", "selectors", "send",
  "sending", "server", "service", "services", "set", "show", "shows", "size", "slice", "spec",
  "state", "status", "store", "test", "tests", "text", "that", "the", "this", "through",
  "thunk", "thunks", "to", "token", "trace", "type", "ui", "update", "updates", "uri", "url",
  "use", "user", "users", "util", "utils", "valid", "value", "values", "via", "view", "was",
  "what", "when", "where", "which", "who", "why", "with", "without", "yes",
]);

export function isNumericOnlyToken(token: string): boolean {
  const trimmed = (token ?? "").trim();
  return trimmed.length > 0 && /^\d+$/.test(trimmed);
}

export function isGenericIdentifierToken(token: string): boolean {
  const lower = (token ?? "").trim().toLowerCase();
  if (!lower) return true;
  if (lower.length <= 2) return true;
  if (isNumericOnlyToken(lower)) return true;
  return GENERIC_IDENTIFIER_TOKENS.has(lower);
}

export function isSpecificIdentifierShape(token: string): boolean {
  const trimmed = (token ?? "").trim();
  if (trimmed.length < 3) return false;
  // camelCase or PascalCase with internal uppercase transition (e.g. postLogin, LoginScreen, tokenStore)
  if (/[a-z][A-Z]/.test(trimmed)) return true;
  // snake_case or kebab-case identifier (e.g. refresh_token, halper-response)
  if (/^[A-Za-z_][A-Za-z0-9_]*_[A-Za-z0-9_]+$/.test(trimmed)) return true;
  if (/^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9-]+$/.test(trimmed)) return true;
  // dot-qualified symbol/file reference (e.g. axios.interceptors, authService.ts)
  if (/^[A-Za-z_][\w-]*\.[A-Za-z_][\w.-]*$/.test(trimmed)) return true;
  // ALL_CAPS constant with underscore (e.g. AUTH_TOKEN)
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(trimmed)) return true;
  return false;
}

export function escapeFtsToken(token: string): string {
  const safe = token.replace(/"/g, "");
  return `"${safe}"`;
}

/**
 * Normalizes a developer search query deterministically without altering intent.
 */
export function normalizeSearchQuery(rawQuery: string): NormalizedQuery {
  const originalQuery = rawQuery ?? "";
  const quotedIdentifiers: string[] = [];
  const quoteRe = /"([^"]+)"|'([^']+)'|`([^`]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = quoteRe.exec(originalQuery)) !== null) {
    const q = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (q) quotedIdentifiers.push(q);
  }

  const normalizedText = originalQuery
    .replace(/\\/g, "/")
    .replace(/[“”"'`?![\](){},;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const rawTokens = Array.from(
    new Set(
      normalizedText
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    )
  );

  const meaningfulRaw = rawTokens.filter((t) => !QUERY_STOP_WORDS.has(t.toLowerCase()));
  const effectiveRaw = meaningfulRaw.length > 0 ? meaningfulRaw : rawTokens;

  const expandedSet = new Set<string>();
  for (const tok of effectiveRaw) {
    expandedSet.add(tok.toLowerCase());
    const subParts = tok
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[\s/_.\-:]+/)
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length >= 2 && !QUERY_STOP_WORDS.has(p));
    for (const p of subParts) {
      expandedSet.add(p);
    }
  }

  const meaningfulTokens = effectiveRaw.map((t) => t.toLowerCase());
  const expandedTokens = Array.from(expandedSet).slice(0, 12);
  const ftsParts = expandedTokens
    .filter((t) => /^[a-z0-9_$]{2,}$/i.test(t))
    .map((t) => `${escapeFtsToken(t)}*`);
  const ftsQuery = ftsParts.join(" OR ");

  return {
    originalQuery,
    normalizedText,
    quotedIdentifiers,
    rawTokens,
    meaningfulTokens,
    expandedTokens,
    ftsQuery,
  };
}
