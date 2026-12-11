#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const PROTOCOL_VERSION = "2025-03-26";
const TOOL_NAME = "codetraxis_status";

function realpath(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function createState(env = process.env) {
  const token = String(env.CODETRAXIS_PROBE_TOKEN || "");
  const projectId = String(env.CODETRAXIS_PROBE_PROJECT_ID || "");
  const workspaceRoot = String(env.CODETRAXIS_PROBE_WORKSPACE || "");
  if (!token || !projectId || !workspaceRoot) {
    fail("INVALID_CONFIGURATION", "Probe token, project ID, and workspace are required.");
  }
  return { token, projectId, workspaceRoot: realpath(workspaceRoot) };
}

function assertBound(state, args = {}) {
  if (args.projectId !== state.projectId) {
    fail("PROJECT_NOT_REGISTERED", "Requested project is not bound to this probe.");
  }
  if (realpath(args.workspaceRoot || "") !== state.workspaceRoot) {
    fail("WORKSPACE_MISMATCH", "Requested workspace is not bound to this probe.");
  }
  if (args.inspectPath !== undefined) {
    const candidate = realpath(path.resolve(state.workspaceRoot, String(args.inspectPath)));
    const relative = path.relative(state.workspaceRoot, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      fail("ACCESS_DENIED", "The requested path escapes the bound workspace.");
    }
  }
}

function statusPayload(state) {
  return {
    project: {
      projectId: state.projectId,
      projectName: path.basename(state.workspaceRoot),
      revision: "disposable-probe",
      status: "ready",
      ready: true,
      stale: false,
      failedStages: [],
    },
    indexingSnapshot: { overallStatus: "ready" },
    storage: null,
    graph: null,
    knowledge: null,
  };
}

function toolDefinition() {
  return {
    name: TOOL_NAME,
    description: "Read the status of the disposable workspace-bound CodeTraxis probe.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "workspaceRoot"],
      properties: {
        projectId: { type: "string" },
        workspaceRoot: { type: "string" },
        inspectPath: { type: "string", description: "Optional workspace-relative path validation only." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  };
}

function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}

function errorResult(id, code, message, data) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

export function handleMcp(message, state) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return errorResult(message?.id, -32600, "Invalid Request");
  }
  if (message.method === "notifications/initialized") return null;
  if (message.method === "initialize") {
    return result(message.id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "codetraxis-compat-probe", version: "0.1.0" },
    });
  }
  if (message.method === "tools/list") return result(message.id, { tools: [toolDefinition()] });
  if (message.method === "tools/call") {
    if (message.params?.name !== TOOL_NAME) return errorResult(message.id, -32602, "Unknown tool");
    try {
      assertBound(state, message.params?.arguments || {});
      const payload = statusPayload(state);
      return result(message.id, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      });
    } catch (error) {
      return result(message.id, {
        content: [{ type: "text", text: JSON.stringify({ error: { code: error.code, message: error.message } }) }],
        isError: true,
      });
    }
  }
  return errorResult(message.id, -32601, "Method not found");
}

function authorized(req, state) {
  return req.headers.authorization === `Bearer ${state.token}`;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) reject(new Error("Request too large"));
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

export function createHttpProbe(state) {
  return http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!authorized(req, state)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bearer authentication required." } }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/api/skills/v1/status")) {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.searchParams.get("projectId") !== state.projectId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "PROJECT_NOT_REGISTERED", message: "Unknown project." } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(statusPayload(state)));
      return;
    }
    if (req.method === "POST" && req.url === "/mcp") {
      try {
        const response = handleMcp(await readJson(req), state);
        res.writeHead(response ? 200 : 202, { "Content-Type": "application/json" });
        res.end(response ? JSON.stringify(response) : "");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(errorResult(null, -32700, "Parse error")));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Unknown route." } }));
  });
}

export async function runStdio(state) {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let response;
    try { response = handleMcp(JSON.parse(line), state); }
    catch { response = errorResult(null, -32700, "Parse error"); }
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

async function main() {
  const state = createState();
  const mode = process.argv[2] || "stdio";
  if (mode === "stdio") return runStdio(state);
  if (mode !== "http") fail("INVALID_ARGUMENT", "Mode must be stdio or http.");
  const requestedPort = Number(process.env.CODETRAXIS_PROBE_PORT || 0);
  const server = createHttpProbe(state);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", resolve);
  });
  const address = server.address();
  process.stdout.write(`${JSON.stringify({ ready: true, port: address.port })}\n`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close(() => process.exit(0)));
}

const direct = process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url));
if (direct) main().catch((error) => {
  process.stderr.write(`${error.code || "ERROR"}: ${error.message}\n`);
  process.exitCode = 1;
});
