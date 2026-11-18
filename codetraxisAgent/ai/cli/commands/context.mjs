import { callLocalApi } from "../apiClient.mjs";
import { parseCsvFlag, parsePositiveIntFlag, requireStringFlag } from "../config.mjs";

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

  const relevantFiles = units
    .filter((u) => u.unitType === "file" || u.unitType === "module")
    .map((u) => ({
      fileId: u.fileId ?? null,
      relativePath: u.relativePath ?? null,
      relevanceScore: u.relevanceScore ?? null,
      relevanceReasons: u.relevanceReasons ?? [],
      summary: u.summaryText ?? "",
    }));

  const relevantSymbols = units
    .filter((u) => u.unitType === "symbol")
    .map((u) => ({
      symbolId: u.entityId ?? null,
      name: u.title ?? null,
      relativePath: u.relativePath ?? null,
      lineRange: u.lineRange ?? null,
      relevanceScore: u.relevanceScore ?? null,
      relevanceReasons: u.relevanceReasons ?? [],
    }));

  const dependencies = Array.isArray(pack.relationships) ? pack.relationships : [];

  return {
    command: "context.build",
    data: {
      projectId: project.projectId ?? null,
      goal: taskQuery,
      context: {
        relevantFiles: compact ? relevantFiles.slice(0, 8) : relevantFiles,
        relevantSymbols: compact ? relevantSymbols.slice(0, 12) : relevantSymbols,
        graphRelationships: compact ? dependencies.slice(0, 10) : dependencies,
        excerpts: compact ? (pack.excerpts ?? []).slice(0, 4) : (pack.excerpts ?? []),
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
