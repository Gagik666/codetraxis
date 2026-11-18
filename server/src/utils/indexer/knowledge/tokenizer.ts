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
 * Provider-neutral heuristic token estimator (chars / 4).
 * Explicitly marked as approximate (`isExact = false`).
 */
export class ApproxCharTokenCounter implements TokenCounter {
  public readonly name = "heuristic_chars_div_4";
  public readonly isExact = false;

  public countTokens(text: string): number {
    if (!text) return 0;
    return Math.max(1, Math.ceil(text.length / 4));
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

function escapeFtsToken(token: string): string {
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
      .split(/[/_.\-:]+/)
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
