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

export function sanitizeSummaryText(text: string, maxLen = 360): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 3)}...`;
}

/**
 * Derives and ranks top-N distinct file entries from ranked file/module/symbol knowledge units
 * and optional source excerpts. Deterministic tie-breaking by score DESC, direct unit presence,
 * symbol hit count DESC, and relativePath ASC.
 */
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
