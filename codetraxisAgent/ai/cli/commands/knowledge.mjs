import { callLocalApi } from "../apiClient.mjs";
import { parseCsvFlag, parsePositiveIntFlag, requireStringFlag } from "../config.mjs";

export async function runKnowledgeCommand({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact }) {
  if (subcommand && subcommand !== "search") {
    throw Object.assign(new Error(`Unknown knowledge subcommand '${subcommand}'. Expected: search.`), {
      code: "INVALID_ARGUMENTS",
    });
  }

  const rawQuery = flags.query ?? restArgs[0];
  const query = requireStringFlag(rawQuery, "knowledge search <query>");
  const limit = parsePositiveIntFlag(flags.limit, "limit") ?? (compact ? 10 : 15);
  const unitTypes = parseCsvFlag(flags.types);

  const raw = await callLocalApi(
    conn,
    "POST",
    "/search",
    {
      ...(projectId ? { projectId } : {}),
      query,
      ...(unitTypes ? { unitTypes } : {}),
      ...(typeof flags.language === "string" ? { language: flags.language.trim() } : {}),
      ...(typeof flags.role === "string" ? { fileRole: flags.role.trim() } : {}),
      limit,
    },
    timeoutMs
  );

  const project = raw.project || {};
  const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
  const explain = Boolean(flags.explain);

  return {
    command: "knowledge.search",
    data: {
      projectId: project.projectId ?? null,
      query: raw.originalQuery ?? query,
      totalCandidates: raw.totalCandidates ?? candidates.length,
      items: compact
        ? candidates.map((c) => ({
            unitType: c.unitType,
            title: c.title,
            relativePath: c.relativePath,
            lineRange: c.lineRange ?? null,
            symbolId: c.symbolId,
            relevanceScore: c.relevanceScore,
            ...(explain ? { relevanceReasons: c.relevanceReasons ?? [] } : {}),
          }))
        : candidates.map((c) => {
            if (explain || !c || typeof c !== "object") return c;
            const { relevanceReasons: _reasons, ...rest } = c;
            return rest;
          }),
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: project.revision ?? null,
        fts5Enabled: raw.fts5Enabled ?? null,
        cacheHit: raw.cacheHit ?? null,
      },
    },
  };
}
