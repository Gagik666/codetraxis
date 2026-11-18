import { callLocalApi } from "../apiClient.mjs";
import { parsePositiveIntFlag, requireStringFlag } from "../config.mjs";
import { CliError } from "../errors.mjs";

export async function runGraphCommand({ subcommand, conn, projectId, flags, timeoutMs, compact }) {
  if (subcommand === "dependencies" || subcommand === "dependents") {
    const direction = subcommand === "dependencies" ? "outgoing" : "incoming";
    const symbol = typeof flags.symbol === "string" ? flags.symbol.trim() : undefined;
    const relativePath = typeof flags.path === "string" ? flags.path.trim() : undefined;
    const nodeId = typeof flags["node-id"] === "string" ? flags["node-id"].trim() : undefined;
    const fileId = parsePositiveIntFlag(flags["file-id"] ?? flags.id, "file-id");

    if (!symbol && !relativePath && !nodeId && !fileId) {
      throw new CliError(
        "INVALID_ARGUMENTS",
        `graph ${subcommand} requires --symbol <name>, --path <relativePath>, --file-id <id>, or --node-id <nodeId>.`
      );
    }

    const depth = parsePositiveIntFlag(flags.depth, "depth") ?? 1;
    const limit = parsePositiveIntFlag(flags.limit, "limit") ?? (compact ? 25 : 50);

    const raw = await callLocalApi(
      conn,
      "POST",
      "/graph/neighbors",
      {
        ...(projectId ? { projectId } : {}),
        ...(symbol ? { symbol } : {}),
        ...(relativePath ? { relativePath } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(fileId ? { fileId } : {}),
        direction,
        depth: Math.min(2, depth),
        limit,
      },
      timeoutMs
    );

    const project = raw.project || {};
    return {
      command: `graph.${subcommand}`,
      data: {
        projectId: project.projectId ?? null,
        rootNodeId: raw.rootNodeId ?? null,
        declaringFileId: raw.declaringFileId ?? null,
        symbol: raw.symbol ?? null,
        direction: raw.direction ?? direction,
        depth: raw.depth ?? depth,
        truncated: Boolean(raw.truncated),
        nodes: compact ? (raw.nodes ?? []).slice(0, 15) : (raw.nodes ?? []),
        edges: compact ? (raw.edges ?? []).slice(0, 20) : (raw.edges ?? []),
        metadata: {
          source: "codetraxis",
          indexed: Boolean(project.ready),
          revision: project.revision ?? null,
        },
      },
    };
  }

  if (subcommand === "path") {
    const fromVal = requireStringFlag(flags.from, "--from");
    const toVal = requireStringFlag(flags.to, "--to");
    const maxDepth = parsePositiveIntFlag(flags.depth, "depth");
    const direction = typeof flags.direction === "string" ? flags.direction.trim() : undefined;

    const classifyEndpoint = (val, prefix) => {
      if (/^(file|sym|dir|pkg|proj):/.test(val)) {
        return { [`${prefix}NodeId`]: val };
      }
      if (val.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(val)) {
        return { [`${prefix}Path`]: val };
      }
      return { [`${prefix}Symbol`]: val };
    };

    const raw = await callLocalApi(
      conn,
      "POST",
      "/graph/path",
      {
        ...(projectId ? { projectId } : {}),
        ...classifyEndpoint(fromVal, "from"),
        ...classifyEndpoint(toVal, "to"),
        ...(maxDepth ? { maxDepth } : {}),
        ...(direction ? { direction } : {}),
      },
      timeoutMs
    );

    const project = raw.project || {};
    return {
      command: "graph.path",
      data: {
        projectId: project.projectId ?? null,
        found: Boolean(raw.found),
        fromNodeId: raw.fromNodeId ?? null,
        toNodeId: raw.toNodeId ?? null,
        hopCount: raw.hopCount ?? null,
        visitedCount: raw.visitedCount ?? null,
        truncated: Boolean(raw.truncated),
        nodes: raw.nodes ?? [],
        edges: raw.edges ?? [],
        metadata: {
          source: "codetraxis",
          indexed: Boolean(project.ready),
          revision: project.revision ?? null,
        },
      },
    };
  }

  throw new CliError(
    "INVALID_ARGUMENTS",
    `Unknown graph subcommand '${subcommand || ""}'. Expected: dependencies, dependents, path.`
  );
}
