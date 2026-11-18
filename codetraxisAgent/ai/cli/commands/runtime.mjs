import { callLocalApi } from "../apiClient.mjs";
import { parseNonNegativeIntFlag, parsePositiveIntFlag } from "../config.mjs";
import { CliError } from "../errors.mjs";

export async function runRuntimeCommand({ subcommand, conn, projectId, flags, timeoutMs, compact }) {
  const limit = parsePositiveIntFlag(flags.limit, "limit") ?? (compact ? 10 : 25);
  const offset = parseNonNegativeIntFlag(flags.offset, "offset") ?? 0;

  if (subcommand === "network") {
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (typeof flags.method === "string" && flags.method.trim()) params.set("method", flags.method.trim());
    if (typeof flags.status === "string" && flags.status.trim()) params.set("status", flags.status.trim());
    if (typeof flags.state === "string" && flags.state.trim()) params.set("state", flags.state.trim());
    if (typeof flags.search === "string" && flags.search.trim()) params.set("search", flags.search.trim());
    params.set("limit", String(limit));
    params.set("offset", String(offset));

    const raw = await callLocalApi(conn, "GET", `/runtime/network?${params.toString()}`, undefined, timeoutMs);
    const project = raw.project || {};
    return {
      command: "runtime.network",
      data: {
        projectId: project.projectId ?? null,
        agentConnected: Boolean(raw.agentConnected),
        totalMatched: raw.totalMatched ?? 0,
        returnedCount: raw.returnedCount ?? 0,
        limit: raw.limit ?? limit,
        offset: raw.offset ?? offset,
        items: compact
          ? (raw.items ?? []).map((it) => ({
              id: it.id,
              method: it.method,
              url: it.url,
              status: it.status,
              state: it.state,
              durationMs: it.durationMs,
              timestamp: it.timestamp,
            }))
          : (raw.items ?? []),
        metadata: {
          source: "codetraxis-runtime",
          indexed: Boolean(project.ready),
        },
      },
    };
  }

  if (subcommand === "console") {
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (typeof flags.level === "string" && flags.level.trim()) params.set("level", flags.level.trim());
    if (typeof flags.search === "string" && flags.search.trim()) params.set("search", flags.search.trim());
    params.set("limit", String(limit));
    params.set("offset", String(offset));

    const raw = await callLocalApi(conn, "GET", `/runtime/console?${params.toString()}`, undefined, timeoutMs);
    const project = raw.project || {};
    return {
      command: "runtime.console",
      data: {
        projectId: project.projectId ?? null,
        agentConnected: Boolean(raw.agentConnected),
        totalMatched: raw.totalMatched ?? 0,
        returnedCount: raw.returnedCount ?? 0,
        limit: raw.limit ?? limit,
        offset: raw.offset ?? offset,
        items: raw.items ?? [],
        metadata: {
          source: "codetraxis-runtime",
          indexed: Boolean(project.ready),
        },
      },
    };
  }

  throw new CliError(
    "INVALID_ARGUMENTS",
    `Unknown runtime subcommand '${subcommand || ""}'. Expected: network, console.`
  );
}
