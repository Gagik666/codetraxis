import { callLocalApi } from "../apiClient.mjs";
import { parseCsvFlag, parsePositiveIntFlag, requireStringFlag } from "../config.mjs";

const MAX_RELEVANT_FILES = 8;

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
  const explain = Boolean(flags.explain);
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
      ...(explain ? { relevanceReasons: u.relevanceReasons ?? [] } : {}),
    }));

  const dependencies = Array.isArray(pack.relationships) ? pack.relationships : [];
  const rawGraphEvidence = Array.isArray(pack.graphEvidence) ? pack.graphEvidence : null;
  const rawExcerpts = Array.isArray(pack.excerpts) ? pack.excerpts : [];
  const emittedSymbols = compact ? relevantSymbols.slice(0, 12) : relevantSymbols;
  const emittedExcerpts = compact ? rawExcerpts.slice(0, 4) : rawExcerpts;
  const emittedGraphEvidence = rawGraphEvidence
    ? (compact ? rawGraphEvidence.slice(0, 10) : rawGraphEvidence).map((g) => ({
        sourceFile: g.sourceFile,
        lineRange: g.lineRange,
        fromSymbol: g.fromSymbol,
        targetFile: g.targetFile,
        targetSymbol: g.targetSymbol,
        edgeType: g.edgeType,
        resolutionReason: g.resolutionReason,
        confidence: g.confidence,
        ...(compact ? {} : { targetSymbolId: g.targetSymbolId, hop: g.hop, selectionReason: g.selectionReason }),
      }))
    : null;
  const rawRelevantFiles = Array.isArray(pack.relevantFiles)
    ? pack.relevantFiles.slice(0, MAX_RELEVANT_FILES)
    : [];
  const relevantFiles = rawRelevantFiles.map((f) => {
    if (explain || !f || typeof f !== "object") return f;
    const { relevanceReasons: _reasons, ...rest } = f;
    return rest;
  });

  return {
    command: "context.build",
    data: {
      projectId: project.projectId ?? null,
      goal: taskQuery,
      context: {
        relevantFiles,
        relevantSymbols: emittedSymbols.map(({ fileId: _fileId, ...rest }) => rest),
        graphRelationships: compact ? dependencies.slice(0, 10) : dependencies,
        ...(emittedGraphEvidence !== null ? { graphEvidence: emittedGraphEvidence } : {}),
        excerpts: emittedExcerpts,
        ...(explain ? { citations: pack.citations ?? [] } : {}),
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
        ...(pack.tokenBreakdown ? { tokenBreakdown: pack.tokenBreakdown } : {}),
        ...(pack.graphEvidenceDroppedCounts ? { graphEvidenceDroppedCounts: pack.graphEvidenceDroppedCounts } : {}),
        cacheHit: pack.cacheHit ?? null,
      },
    },
  };
}
