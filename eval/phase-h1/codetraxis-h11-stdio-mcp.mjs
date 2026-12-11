#!/usr/bin/env node
"use strict";

/**
 * CodeTraxis — Phase H.1.1 Authorized Read-Only Stdio MCP Bridge
 *
 * Bridges read-only CodeTraxis Navigation API endpoints strictly for ONE bound
 * disposable projectId over localhost (127.0.0.1) via the trace recorder proxy.
 * Zero mutations, zero credentials in logs, zero non-loopback requests.
 *
 * Env:
 *   CODETRAXIS_RETEST_PROXY_URL   (e.g. http://127.0.0.1:3445/api/navigation/v1)
 *   CODETRAXIS_RETEST_PROJECT_ID  (exact bound retest projectId)
 */

const baseUrl = (process.env.CODETRAXIS_RETEST_PROXY_URL || "").replace(/\/+$/, "");
const boundProjectId = (process.env.CODETRAXIS_RETEST_PROJECT_ID || "").trim();

if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/navigation\/v1$/.test(baseUrl) || !boundProjectId) {
  process.stderr.write(
    "codetraxis-h11-stdio-mcp requires CODETRAXIS_RETEST_PROXY_URL (http://127.0.0.1:<port>/api/navigation/v1) and CODETRAXIS_RETEST_PROJECT_ID.\n"
  );
  process.exit(2);
}

const TOOLS = [
  {
    name: "codetraxis_status",
    description: "Check isolated CodeTraxis H.1.1 index readiness and revision for the bound retest project.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "codetraxis_context",
    description: "Query CodeTraxis POST /context. Set view='navigation' for lightweight location maps, or omit view (ContextPack) with maxTokens/maxExcerpts for budgeted verified source excerpts and compact Axios transport evidence.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        view: { type: "string", enum: ["navigation"] },
        focusPaths: { type: "array", items: { type: "string" } },
        focusSymbols: { type: "array", items: { type: "string" } },
        maxTokens: { type: "integer", minimum: 400, maximum: 24000 },
        maxExcerpts: { type: "integer", minimum: 1, maximum: 24 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_continue",
    description: "Fetch the next page of deferred evidence using a continuation cursor from POST /context or a prior nextCursor.",
    inputSchema: {
      type: "object",
      properties: {
        cursor: { type: "string" },
        maxTokens: { type: "integer", minimum: 400, maximum: 24000 },
      },
      required: ["cursor"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_search",
    description: "Search indexed files and symbols via POST /search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        includeGraphExpansion: { type: "boolean" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_find_symbols",
    description: "Find symbol definitions by name via POST /symbols/find.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        exact: { type: "boolean" },
        kind: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_inspect_symbol",
    description: "Inspect a specific symbol by symbolId via GET /symbols/{symbolId}.",
    inputSchema: {
      type: "object",
      properties: {
        symbolId: { type: "string" },
        maxTokens: { type: "integer", minimum: 400, maximum: 24000 },
        maxExcerpts: { type: "integer", minimum: 1, maximum: 24 },
      },
      required: ["symbolId"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_symbol_references",
    description: "List indexed reference sites. Set includeSource to inspect verified call-site lines.",
    inputSchema: {
      type: "object",
      properties: {
        symbolId: { type: "string" },
        includeSource: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["symbolId"],
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_inspect_file",
    description: "Inspect a file's symbols, imports, exports, and excerpts via POST /files/context.",
    inputSchema: {
      type: "object",
      properties: {
        relativePath: { type: "string" },
        fileId: { type: "integer" },
        maxTokens: { type: "integer", minimum: 400, maximum: 24000 },
        maxExcerpts: { type: "integer", minimum: 1, maximum: 24 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_graph_path",
    description: "Find verified static graph paths between two nodes/files/symbols via POST /graph/path.",
    inputSchema: {
      type: "object",
      properties: {
        fromNodeId: { type: "string" },
        toNodeId: { type: "string" },
        fromPath: { type: "string" },
        toPath: { type: "string" },
        fromSymbol: { type: "string" },
        toSymbol: { type: "string" },
        direction: { type: "string", enum: ["outgoing", "incoming", "both"] },
        maxDepth: { type: "integer", minimum: 1, maximum: 6 },
        includeSource: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codetraxis_graph_neighbors",
    description: "Inspect static graph neighbors via POST /graph/neighbors.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        fileId: { type: "integer" },
        relativePath: { type: "string" },
        symbol: { type: "string" },
        direction: { type: "string", enum: ["outgoing", "incoming", "both"] },
        depth: { type: "integer", minimum: 1, maximum: 2 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
];

async function callProxy(method, subPath, body) {
  const url = `${baseUrl}${subPath}`;
  const resp = await fetch(url, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/json" } : {},
    body: method === "POST" ? JSON.stringify(body) : undefined,
    redirect: "error",
  });
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, text };
}

async function handleToolCall(name, args = {}) {
  const tool = TOOLS.find(tool => tool.name === name);
  if (tool && (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key)))) {
    return {ok: false, status: 400, text: JSON.stringify({error: {code: "INVALID_INPUT", message: "Unexpected tool arguments."}})};
  }
  switch (name) {
    case "codetraxis_status":
      return callProxy("GET", `/status?projectId=${encodeURIComponent(boundProjectId)}`);
    case "codetraxis_context":
      return callProxy("POST", "/context", { ...args, projectId: boundProjectId });
    case "codetraxis_continue":
      return callProxy("POST", "/context/continue", { ...args, projectId: boundProjectId });
    case "codetraxis_search":
      return callProxy("POST", "/search", { ...args, projectId: boundProjectId });
    case "codetraxis_find_symbols":
      return callProxy("POST", "/symbols/find", { ...args, projectId: boundProjectId });
    case "codetraxis_inspect_symbol": {
      const sid = String(args.symbolId || "").trim().replace(/^sym:/, "");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) {
        return { ok: false, status: 400, text: JSON.stringify({ error: { code: "INVALID_INPUT", message: "Invalid symbolId" } }) };
      }
      const qs = new URLSearchParams({ projectId: boundProjectId });
      if (args.maxTokens) qs.set("maxTokens", String(args.maxTokens));
      if (args.maxExcerpts) qs.set("maxExcerpts", String(args.maxExcerpts));
      return callProxy("GET", `/symbols/${sid}?${qs.toString()}`);
    }
    case "codetraxis_symbol_references": {
      const sid = String(args.symbolId || "").trim().replace(/^sym:/, "");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) {
        return { ok: false, status: 400, text: JSON.stringify({ error: { code: "INVALID_INPUT", message: "Invalid symbolId" } }) };
      }
      const qs = new URLSearchParams({ projectId: boundProjectId });
      if (args.includeSource === true) qs.set("includeSource", "true");
      if (args.limit) qs.set("limit", String(args.limit));
      return callProxy("GET", `/symbols/${sid}/references?${qs.toString()}`);
    }
    case "codetraxis_inspect_file":
      return callProxy("POST", "/files/context", { ...args, projectId: boundProjectId });
    case "codetraxis_graph_path":
      return callProxy("POST", "/graph/path", { ...args, projectId: boundProjectId });
    case "codetraxis_graph_neighbors":
      return callProxy("POST", "/graph/neighbors", { ...args, projectId: boundProjectId });
    default:
      return { ok: false, status: 404, text: JSON.stringify({ error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` } }) };
  }
}

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      continue;
    }
    const { id, method, params } = req;
    if (method === "initialize") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "codetraxis-h11-readonly-retest", version: "4.4.0" },
        },
      });
    } else if (method === "notifications/initialized") {
      // no response required
    } else if (method === "tools/list") {
      sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      handleToolCall(params?.name, params?.arguments)
        .then((res) => {
          sendMessage({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: res.text }],
              isError: !res.ok,
            },
          });
        })
        .catch((err) => {
          sendMessage({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: { code: "PROXY_ERROR", message: err.message } }) }],
              isError: true,
            },
          });
        });
    } else if (id !== undefined) {
      sendMessage({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }
});
