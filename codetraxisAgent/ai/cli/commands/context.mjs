import { callLocalApi } from "../apiClient.mjs";
import { parseCsvFlag, parsePositiveIntFlag, requireStringFlag } from "../config.mjs";

// Fixed ranking constants for Commit b1 (relevantFiles derivation & top-8 cap):
// - Cap at 8 files to align with compact agent budgets and top-8 evaluation.
// - Reward multi-symbol files (+12 per additional matched symbol, max 4 bonuses = +48)
//   without allowing huge barrel files to overwhelm focused single-symbol handlers.
// - Add +10 when backed by a verified non-documentation source excerpt.
export const MAX_RELEVANT_FILES = 8;
export const ADDITIONAL_SYMBOL_FILE_BONUS = 12;
export const MAX_EXTRA_SYMBOL_BONUSES = 4;
export const SOURCE_EXCERPT_FILE_BONUS = 10;

export function deriveRelevantFiles(
  units,
  relevantSymbols,
  excerpts,
  maxFiles = MAX_RELEVANT_FILES
) {
  const byPath = new Map();

  const ensureEntry = (relativePath, fileId) => {
    const cleanPath = typeof relativePath === "string" ? relativePath.trim() : "";
    if (!cleanPath) return null;
    let entry = byPath.get(cleanPath);
    if (!entry) {
      entry = {
        fileId: fileId ?? null,
        relativePath: cleanPath,
        hasDirectUnit: false,
        baseScore: 0,
        symbolScores: [],
        hasSourceExcerpt: false,
        reasons: new Set(),
        summary: "",
      };
      byPath.set(cleanPath, entry);
    } else if (entry.fileId == null && fileId != null) {
      entry.fileId = fileId;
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
      entry.summary = u.summaryText;
    }
    for (const reason of u.relevanceReasons ?? []) {
      entry.reasons.add(reason);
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

export async function runContextCommand({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact }) {
  if (subcommand && subcommand !== "build") {
    throw Object.assign(new Error(`Unknown context subcommand '${subcommand}'. Expected: build.`), {
      code: "INVALID_ARGUMENTS",
    });
  }

  const rawTask = flags.task ?? flags.query ?? restArgs[0];
  const taskQuery = requireStringFlag(rawTask, "--task <description>");

  const maxTokens =
    parsePositiveIntFlag(flags["max-tokens"], "max-tokens") ?? (compact ? 2000 : 4000);
  const maxGraphDepth = parsePositiveIntFlag(flags.depth, "depth");
  const focusPaths = parseCsvFlag(flags["focus-paths"]);
  const focusSymbols = parseCsvFlag(flags["focus-symbols"]);
  const unitTypes = parseCsvFlag(flags.types);

  const raw = await callLocalApi(
    conn,
    "POST",
    "/context",
    {
      ...(projectId ? { projectId } : {}),
      query: taskQuery,
      ...(focusPaths ? { focusPaths } : {}),
      ...(focusSymbols ? { focusSymbols } : {}),
      maxTokens,
      ...(maxGraphDepth ? { maxGraphDepth } : {}),
      ...(unitTypes ? { unitTypes } : {}),
    },
    timeoutMs
  );

  const project = raw.project || {};
  const pack = raw.contextPack || {};
  const units = Array.isArray(pack.units) ? pack.units : [];

  const relevantSymbols = units
    .filter((u) => u.unitType === "symbol")
    .map((u) => ({
      symbolId: u.entityId ?? null,
      name: u.title ?? null,
      fileId: u.fileId ?? null,
      relativePath: u.relativePath ?? null,
      lineRange: u.lineRange ?? null,
      relevanceScore: u.relevanceScore ?? null,
      relevanceReasons: u.relevanceReasons ?? [],
    }));

  const dependencies = Array.isArray(pack.relationships) ? pack.relationships : [];
  const rawExcerpts = Array.isArray(pack.excerpts) ? pack.excerpts : [];
  const emittedSymbols = compact ? relevantSymbols.slice(0, 12) : relevantSymbols;
  const emittedExcerpts = compact ? rawExcerpts.slice(0, 4) : rawExcerpts;
  const relevantFiles = deriveRelevantFiles(units, emittedSymbols, emittedExcerpts, MAX_RELEVANT_FILES);

  return {
    command: "context.build",
    data: {
      projectId: project.projectId ?? null,
      goal: taskQuery,
      context: {
        relevantFiles,
        relevantSymbols: emittedSymbols.map(({ fileId: _fileId, ...rest }) => rest),
        graphRelationships: compact ? dependencies.slice(0, 10) : dependencies,
        excerpts: emittedExcerpts,
        citations: pack.citations ?? [],
        ...(compact
          ? {}
          : {
              otherUnits: units.filter(
                (u) => u.unitType !== "file" && u.unitType !== "module" && u.unitType !== "symbol"
              ),
              warnings: pack.warnings ?? [],
              redactionSummary: pack.redactionSummary ?? null,
            }),
      },
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: pack.projectIndexRevision ?? project.revision ?? null,
        graphRevision: pack.graphRevision ?? null,
        stale: Boolean(project.stale),
        tokenBudget: pack.tokenBudget ?? maxTokens,
        estimatedTokens: pack.estimatedTokenCount ?? null,
        cacheHit: pack.cacheHit ?? null,
      },
    },
  };
}
