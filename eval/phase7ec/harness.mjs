import { appendFile, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const CODETRAXIS_TOOL_PREFIX = "codetraxis.";
const CONVENTIONAL_TOOLS = new Set(["repo.search", "repo.read", "repo.list"]);
const CODETRAXIS_TOOLS = new Set([
  "codetraxis.context",
  "codetraxis.knowledge",
  "codetraxis.symbols",
  "codetraxis.graph",
]);

export function assertToolAllowed(group, toolName) {
  if (group === "A" && !CONVENTIONAL_TOOLS.has(toolName)) {
    throw Object.assign(new Error(`TOOL_BLOCKED: ${toolName} is unavailable to group A`), { code: "TOOL_BLOCKED" });
  }
  if ((group === "B0" || group === "B1") &&
      !CONVENTIONAL_TOOLS.has(toolName) && !CODETRAXIS_TOOLS.has(toolName)) {
    throw Object.assign(new Error(`TOOL_BLOCKED: ${toolName} is unavailable to group ${group}`), { code: "TOOL_BLOCKED" });
  }
  if (!group || !["A", "B0", "B1"].includes(group)) {
    throw new Error(`Unknown experiment group: ${group}`);
  }
}

export function classifyToolCall(group, toolName) {
  assertToolAllowed(group, toolName);
  return {
    kind: toolName.startsWith(CODETRAXIS_TOOL_PREFIX) ? "codetraxis" : "conventional",
    fallback: group !== "A" && CONVENTIONAL_TOOLS.has(toolName),
  };
}

export async function assertReadOnlyPath(projectRoot, requestedPath) {
  const root = await realpath(projectRoot);
  const target = await realpath(path.resolve(root, requestedPath));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw Object.assign(new Error("PATH_OUTSIDE_PROJECT"), { code: "PATH_OUTSIDE_PROJECT" });
  }
  const info = await stat(target);
  if (!info.isFile() && !info.isDirectory()) throw new Error("Unsupported repository object");
  return target;
}

export function aggregateProviderUsage(requests) {
  const fields = ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "totalTokens"];
  const result = Object.fromEntries(fields.map((field) => [field, 0]));
  const supported = Object.fromEntries(fields.map((field) => [field, true]));
  for (const request of requests) {
    const usage = request.usage ?? {};
    for (const field of fields) {
      if (!Number.isFinite(usage[field])) supported[field] = false;
      else result[field] += usage[field];
    }
  }
  for (const field of fields) if (!supported[field]) result[field] = null;
  return result;
}

export function summarizeTrace(events) {
  const requests = events.filter((event) => event.type === "model_response");
  const calls = events.filter((event) => event.type === "tool_result");
  return {
    modelRequests: requests.length,
    usage: aggregateProviderUsage(requests),
    toolCalls: calls.length,
    failedCalls: calls.filter((call) => call.success === false).length,
    fallbackCalls: calls.filter((call) => call.fallback === true).length,
    toolResponseBytes: calls.reduce((sum, call) => sum + (call.responseBytes ?? 0), 0),
    toolDurationMs: calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0),
  };
}

export function validateSessionIsolation(events) {
  const runIds = new Set(events.map((event) => event.runId).filter(Boolean));
  const taskIds = new Set(events.map((event) => event.taskId).filter(Boolean));
  const groups = new Set(events.map((event) => event.group).filter(Boolean));
  if (runIds.size !== 1 || taskIds.size !== 1 || groups.size !== 1) {
    throw Object.assign(new Error("SESSION_ISOLATION_VIOLATION"), { code: "SESSION_ISOLATION_VIOLATION" });
  }
}

export function scoreStructuredAnswer(answer, gold) {
  const fileScore = setRecall(answer.files, gold.expectedFiles);
  const symbolScore = setRecall(answer.symbols, gold.expectedSymbols);
  const callerScore = setRecall(answer.directCallers, gold.expectedDirectCallers ?? []);
  const edgeScore = edgeRecall(answer.edges, gold.expectedEdges ?? []);
  const unsupportedClaims = (answer.files ?? []).filter((file) => !(gold.expectedFiles ?? []).includes(file)).length;
  const dimensions = [fileScore, symbolScore];
  if ((gold.expectedDirectCallers ?? []).length) dimensions.push(callerScore);
  if ((gold.expectedEdges ?? []).length) dimensions.push(edgeScore);
  return {
    complete: dimensions.every((score) => score === 1) && unsupportedClaims === 0,
    fileRecall: fileScore,
    symbolRecall: symbolScore,
    callerRecall: callerScore,
    edgeRecall: edgeScore,
    unsupportedClaims,
    score: dimensions.reduce((sum, score) => sum + score, 0) / dimensions.length,
  };
}

export async function appendTraceEvent(tracePath, event) {
  const sanitized = sanitize(event);
  await appendFile(tracePath, `${JSON.stringify(sanitized)}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function loadJson(pathname) {
  return JSON.parse(await readFile(pathname, "utf8"));
}

export function validateManifest(manifest, dataset) {
  const ids = new Set(dataset.tasks.map((task) => task.id));
  if (manifest.dataset.taskIds.length !== 20) throw new Error("Phase 7E-C manifest must select exactly 20 tasks");
  if (new Set(manifest.dataset.taskIds).size !== 20) throw new Error("Task IDs must be unique");
  for (const id of manifest.dataset.taskIds) if (!ids.has(id)) throw new Error(`Unknown task ID: ${id}`);
  for (const task of dataset.tasks.filter((item) => manifest.dataset.taskIds.includes(item.id))) {
    for (const field of ["id", "prompt", "category", "expectedFiles", "expectedSymbols"]) {
      if (task[field] == null) throw new Error(`Task ${task.id} has no ${field}`);
    }
  }
}

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/authorization|api[-_]?key|secret|token$/i.test(key)) output[key] = "[REDACTED]";
    else output[key] = sanitize(item);
  }
  return output;
}

function setRecall(actual = [], expected = []) {
  if (!expected.length) return 1;
  const values = new Set(actual);
  return expected.filter((item) => values.has(item)).length / expected.length;
}

function edgeRecall(actual = [], expected = []) {
  if (!expected.length) return 1;
  const keys = new Set(actual.map(edgeKey));
  return expected.filter((edge) => keys.has(edgeKey(edge))).length / expected.length;
}

function edgeKey(edge) {
  return [edge.fromFile, edge.fromSymbol, edge.edgeType, edge.toFile, edge.toSymbol].join("\u0000");
}
