import { callLocalApi } from "../apiClient.mjs";
import { parsePositiveIntFlag } from "../config.mjs";
import { CliError } from "../errors.mjs";

export async function runSymbolsCommand({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact }) {
  const op = subcommand || "find";

  if (op === "find") {
    const query = typeof (flags.query ?? flags.name ?? restArgs[0]) === "string"
      ? String(flags.query ?? flags.name ?? restArgs[0]).trim()
      : undefined;
    const kind = typeof flags.kind === "string" ? flags.kind.trim() : undefined;
    const semanticRole = typeof flags.role === "string" ? flags.role.trim() : undefined;
    if (!query && !kind && !semanticRole) {
      throw new CliError(
        "INVALID_ARGUMENTS",
        "symbols find requires a query (<name> or --query), --kind, or --role."
      );
    }
    const limit = parsePositiveIntFlag(flags.limit, "limit") ?? (compact ? 15 : 25);
    const raw = await callLocalApi(
      conn,
      "POST",
      "/symbols/find",
      {
        ...(projectId ? { projectId } : {}),
        ...(query ? { query } : {}),
        ...(kind ? { kind } : {}),
        ...(semanticRole ? { semanticRole } : {}),
        exportedOnly: Boolean(flags["exported-only"]),
        exact: Boolean(flags.exact),
        limit,
      },
      timeoutMs
    );
    const project = raw.project || {};
    return {
      command: "symbols.find",
      data: {
        projectId: project.projectId ?? null,
        totalMatched: raw.totalMatched ?? 0,
        matches: raw.matches ?? [],
        ...(Array.isArray(raw.availableKinds) ? { availableKinds: raw.availableKinds } : {}),
        metadata: {
          source: "codetraxis",
          indexed: Boolean(project.ready),
          revision: project.revision ?? null,
        },
      },
    };
  }

  if (op === "context") {
    const target = typeof (flags.id ?? flags.name ?? flags.symbol ?? restArgs[0]) === "string"
      ? String(flags.id ?? flags.name ?? flags.symbol ?? restArgs[0]).trim()
      : "";
    if (!target) {
      throw new CliError("INVALID_ARGUMENTS", "symbols context requires <nameOrId> or --id <symbolId>.");
    }

    let symbolId = typeof flags.id === "string" ? flags.id.trim() : "";
    if (!symbolId) {
      if (target.startsWith("sym:")) {
        symbolId = target.slice(4);
      } else if (target.includes("::")) {
        symbolId = target;
      } else {
        const lookup = await callLocalApi(
          conn,
          "POST",
          "/symbols/find",
          {
            ...(projectId ? { projectId } : {}),
            query: target,
            exact: true,
            limit: 10,
          },
          timeoutMs
        );
        let candidates = Array.isArray(lookup.matches) ? lookup.matches : [];
        if (candidates.length === 0) {
          const fuzzy = await callLocalApi(
            conn,
            "POST",
            "/symbols/find",
            {
              ...(projectId ? { projectId } : {}),
              query: target,
              exact: false,
              limit: 10,
            },
            timeoutMs
          );
          candidates = Array.isArray(fuzzy.matches) ? fuzzy.matches : [];
        }
        if (candidates.length === 0) {
          throw new CliError("EXCERPT_UNAVAILABLE", `Symbol '${target}' was not found in index.`);
        }
        const preferred =
          candidates.find((c) => c.isExported && c.name === target) ??
          candidates.find((c) => c.isExported) ??
          candidates[0];
        symbolId = preferred.symbolId;
      }
    }

    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    const maxTokens = parsePositiveIntFlag(flags["max-tokens"], "max-tokens") ?? (compact ? 1800 : 3500);
    params.set("maxTokens", String(maxTokens));

    const raw = await callLocalApi(
      conn,
      "GET",
      `/symbols/${encodeURIComponent(symbolId)}?${params.toString()}`,
      undefined,
      timeoutMs
    );
    const project = raw.project || {};
    const pack = raw.contextPack || {};
    const explain = Boolean(flags.explain);
    return {
      command: "symbols.context",
      data: {
        projectId: project.projectId ?? null,
        symbol: raw.symbol ?? null,
        relatedFiles: raw.relatedFiles ?? [],
        excerpts: compact ? (pack.excerpts ?? []).slice(0, 3) : (pack.excerpts ?? []),
        ...(explain ? { citations: pack.citations ?? [] } : {}),
        metadata: {
          source: "codetraxis",
          indexed: Boolean(project.ready),
          revision: project.revision ?? null,
          estimatedTokens: pack.estimatedTokenCount ?? null,
        },
      },
    };
  }

  throw new CliError(
    "INVALID_ARGUMENTS",
    `Unknown symbols subcommand '${op}'. Expected: find, context.`
  );
}
