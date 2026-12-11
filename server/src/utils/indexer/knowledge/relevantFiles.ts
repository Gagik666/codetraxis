import {
  classifyArtifactCategory,
  inferStructuralRolesForCandidate,
} from "./semanticRanking";
import type { StructuralRole } from "./taskPlanner";

export const MAX_RELEVANT_FILES = 8;
export const ADDITIONAL_SYMBOL_FILE_BONUS = 12;
export const MAX_EXTRA_SYMBOL_BONUSES = 4;
export const NL_ADDITIONAL_SYMBOL_FILE_BONUS = 5;
export const NL_MAX_EXTRA_SYMBOL_BONUSES = 2;
export const SOURCE_EXCERPT_FILE_BONUS = 10;
export const VERIFIED_REL_PARTICIPATION_BONUS = 10;
export const MAX_VERIFIED_REL_BONUS = 22;

export interface RelevantFileRankingOptions {
  requestedRoles?: StructuralRole[];
  verifiedRelationshipCountsByFileId?: Map<number, number>;
  isNaturalLanguageTask?: boolean;
}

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
 * Derives and ranks top-N distinct file entries from ranked file/module/symbol knowledge units,
 * optional source excerpts, and verified relationship/role participation signals.
 * Deterministic tie-breaking by score DESC, direct unit presence, symbol hit count DESC, and relativePath ASC.
 */
export function deriveRelevantFiles(
  units: Array<Record<string, unknown>>,
  relevantSymbols: Array<Record<string, unknown>> = units.filter((u) => u?.unitType === "symbol"),
  excerpts: Array<Record<string, unknown>> = [],
  maxFiles = MAX_RELEVANT_FILES,
  rankingOptions?: RelevantFileRankingOptions
): DerivedRelevantFile[] {
  const isNl = Boolean(rankingOptions?.isNaturalLanguageTask);
  const requestedRoles = rankingOptions?.requestedRoles ?? [];
  const relCountsByFile = rankingOptions?.verifiedRelationshipCountsByFileId;

  const byPath = new Map<
    string,
    {
      fileId: number | null;
      relativePath: string;
      hasDirectUnit: boolean;
      baseScore: number;
      symbolScores: number[];
      nonDemotedSymbolCount: number;
      hasSourceExcerpt: boolean;
      hasExecutableSymbol: boolean;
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
        nonDemotedSymbolCount: 0,
        hasSourceExcerpt: false,
        hasExecutableSymbol: false,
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
    if (u?.unitType !== "file" && u?.unitType !== "module" && u?.unitType !== "documentation") continue;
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
    const symReasons = Array.isArray(sym.relevanceReasons) ? sym.relevanceReasons : [];
    const isDemotedMember = symReasons.includes("non_executable_symbol_demoted");
    entry.symbolScores.push(Number(sym.relevanceScore ?? 0));
    if (!isDemotedMember) {
      entry.nonDemotedSymbolCount++;
    }
    entry.reasons.add("declares_relevant_symbol");
    if (symReasons.length > 0) {
      for (const reason of symReasons) {
        if (reason === "executable_entry_point") {
          entry.hasExecutableSymbol = true;
          entry.reasons.add("executable_entry_point");
        }
        if (
          reason === "symbol_ref_caller" ||
          reason === "symbol_ref_neighbor" ||
          reason === "semantic_graph_neighbor" ||
          reason === "task_role_match" ||
          reason === "uncovered_role_expansion"
        ) {
          entry.reasons.add(reason);
        }
      }
    }
  }

  for (const exc of excerpts || []) {
    if (!exc || exc.kind === "documentation") continue;
    const entry = ensureEntry(exc.relativePath, exc.fileId);
    if (!entry) continue;
    entry.hasSourceExcerpt = true;
    entry.reasons.add("source_excerpt");
  }

  const extraSymBonus = isNl ? NL_ADDITIONAL_SYMBOL_FILE_BONUS : ADDITIONAL_SYMBOL_FILE_BONUS;
  const maxExtraSyms = isNl ? NL_MAX_EXTRA_SYMBOL_BONUSES : MAX_EXTRA_SYMBOL_BONUSES;

  const ranked = Array.from(byPath.values()).map((entry) => {
    const sortedSymScores = entry.symbolScores.slice().sort((a, b) => b - a);
    const bestSymbolScore = sortedSymScores[0] ?? 0;
    const extraCount = Math.min(maxExtraSyms, Math.max(0, entry.nonDemotedSymbolCount - 1));

    let relParticipationBonus = 0;
    if (relCountsByFile && entry.fileId != null) {
      const verifiedRelCount = relCountsByFile.get(entry.fileId) ?? 0;
      if (verifiedRelCount > 0) {
        relParticipationBonus = Math.min(
          MAX_VERIFIED_REL_BONUS,
          VERIFIED_REL_PARTICIPATION_BONUS + (verifiedRelCount - 1) * 4
        );
        entry.reasons.add("verified_relationship_participant");
      }
    }

    const derivedScore = Number(
      (
        Math.max(entry.baseScore, bestSymbolScore) +
        extraCount * extraSymBonus +
        (entry.hasSourceExcerpt ? SOURCE_EXCERPT_FILE_BONUS : 0) +
        relParticipationBonus
      ).toFixed(2)
    );
    const roles = inferStructuralRolesForCandidate(entry.relativePath, "", {});
    const category = classifyArtifactCategory(entry.relativePath);
    return {
      fileId: entry.fileId,
      relativePath: entry.relativePath,
      relevanceScore: derivedScore,
      relevanceReasons: Array.from(entry.reasons),
      summary: entry.summary,
      _hasDirectUnit: entry.hasDirectUnit,
      _symbolCount: sortedSymScores.length,
      _roles: roles,
      _category: category,
    };
  });

  ranked.sort((a, b) => {
    if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
    if (b._hasDirectUnit !== a._hasDirectUnit) return b._hasDirectUnit ? 1 : -1;
    if (b._symbolCount !== a._symbolCount) return b._symbolCount - a._symbolCount;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });

  // For multi-role natural-language tasks, preserve strong role coverage in the top-N file window
  // so one high-density role (e.g. many screens) does not crowd out verified service/state/persistence files.
  if (isNl && requestedRoles.length >= 2 && ranked.length > maxFiles && maxFiles >= 4) {
    const topScore = ranked[0]?.relevanceScore ?? 0;
    const minRoleCandidateScore = topScore * 0.45;
    const selected: typeof ranked = [];
    const selectedPaths = new Set<string>();
    const coveredRoles = new Set<StructuralRole>();

    const pick = (item: (typeof ranked)[number]) => {
      selected.push(item);
      selectedPaths.add(item.relativePath);
      for (const r of item._roles) coveredRoles.add(r);
    };

    // Always preserve top 3 overall
    for (const item of ranked.slice(0, Math.min(3, maxFiles))) {
      pick(item);
    }

    // Reserve up to 1 slot per uncovered requested role for strong code candidates
    for (const role of requestedRoles) {
      if (selected.length >= maxFiles) break;
      if (coveredRoles.has(role)) continue;
      const bestForRole = ranked.find(
        (item) =>
          !selectedPaths.has(item.relativePath) &&
          item._category === "code" &&
          item.relevanceScore >= minRoleCandidateScore &&
          item._roles.includes(role)
      );
      if (bestForRole) {
        pick(bestForRole);
      }
    }

    // Fill remaining slots in strict score order
    for (const item of ranked) {
      if (selected.length >= maxFiles) break;
      if (selectedPaths.has(item.relativePath)) continue;
      pick(item);
    }

    selected.sort((a, b) => {
      if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
      return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
    });

    return selected.map(({ _hasDirectUnit, _symbolCount, _roles, _category, ...pub }) => pub);
  }

  return ranked
    .slice(0, maxFiles)
    .map(({ _hasDirectUnit, _symbolCount, _roles, _category, ...pub }) => pub);
}
