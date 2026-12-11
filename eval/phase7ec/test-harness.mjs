import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  aggregateProviderUsage,
  appendTraceEvent,
  assertReadOnlyPath,
  assertToolAllowed,
  classifyToolCall,
  loadJson,
  scoreStructuredAnswer,
  summarizeTrace,
  validateManifest,
  validateSessionIsolation,
} from "./harness.mjs";

const here = new URL(".", import.meta.url);
const manifest = await loadJson(new URL("manifest.json", here));
const dataset = await loadJson(new URL(manifest.dataset.source, here));
validateManifest(manifest, dataset);

assert.doesNotThrow(() => assertToolAllowed("A", "repo.search"));
assert.throws(() => assertToolAllowed("A", "codetraxis.context"), { code: "TOOL_BLOCKED" });
assert.throws(() => assertToolAllowed("A", "shell.exec"), { code: "TOOL_BLOCKED" });
assert.deepEqual(classifyToolCall("B0", "repo.read"), { kind: "conventional", fallback: true });
assert.deepEqual(classifyToolCall("B1", "codetraxis.context"), { kind: "codetraxis", fallback: false });
assert.throws(() => assertToolAllowed("B1", "shell.exec"), { code: "TOOL_BLOCKED" });

await assertReadOnlyPath(manifest.repository.root, "src");
await assert.rejects(assertReadOnlyPath(manifest.repository.root, "../"), { code: "PATH_OUTSIDE_PROJECT" });

const requests = [
  { usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningTokens: 5, totalTokens: 125 } },
  { usage: { inputTokens: 40, outputTokens: 10, cachedInputTokens: 0, reasoningTokens: 2, totalTokens: 52 } },
];
assert.deepEqual(aggregateProviderUsage(requests), {
  inputTokens: 140,
  outputTokens: 30,
  cachedInputTokens: 30,
  reasoningTokens: 7,
  totalTokens: 177,
});
assert.equal(aggregateProviderUsage([{ usage: { inputTokens: 1 } }]).totalTokens, null);

const identity = { runId: "synthetic-b1-001", taskId: manifest.dataset.taskIds[0], group: "B1" };
const events = [
  { ...identity, type: "model_response", usage: requests[0].usage },
  { ...identity, type: "tool_result", tool: "codetraxis.context", success: true, fallback: false, responseBytes: 7680, durationMs: 75 },
  { ...identity, type: "tool_result", tool: "repo.read", success: false, fallback: true, responseBytes: 120, durationMs: 3 },
  { ...identity, type: "model_response", usage: requests[1].usage },
];
assert.doesNotThrow(() => validateSessionIsolation(events));
assert.throws(
  () => validateSessionIsolation([...events, { ...identity, runId: "another-run", type: "model_response" }]),
  { code: "SESSION_ISOLATION_VIOLATION" },
);
assert.deepEqual(summarizeTrace(events), {
  modelRequests: 2,
  usage: aggregateProviderUsage(requests),
  toolCalls: 2,
  failedCalls: 1,
  fallbackCalls: 1,
  toolResponseBytes: 7800,
  toolDurationMs: 78,
});

const temp = await mkdtemp(path.join(os.tmpdir(), "codetraxis-phase7ec-"));
const trace = path.join(temp, "synthetic.jsonl");
await appendTraceEvent(trace, { type: "model_request", apiKey: "do-not-log", body: { task: "safe" } });
const line = JSON.parse((await readFile(trace, "utf8")).trim());
assert.equal(line.apiKey, "[REDACTED]");

const gold = dataset.tasks.find((task) => task.id === manifest.dataset.taskIds[0]);
const perfect = scoreStructuredAnswer({
  files: gold.expectedFiles,
  symbols: gold.expectedSymbols,
  directCallers: gold.expectedDirectCallers,
  edges: gold.expectedEdges,
}, gold);
assert.equal(perfect.complete, true);
assert.equal(perfect.score, 1);
assert.deepEqual(scoreStructuredAnswer({ files: [], symbols: [] }, gold), scoreStructuredAnswer({ files: [], symbols: [] }, gold));

console.log(JSON.stringify({
  ok: true,
  stage: "offline_harness_validation",
  tasks: manifest.dataset.taskIds.length,
  gatewayIsolation: "PASS",
  pathIsolation: "PASS",
  usageAggregation: "PASS",
  traceSanitization: "PASS",
  sessionIsolation: "PASS",
  deterministicScoring: "PASS",
  syntheticSummary: summarizeTrace(events),
}, null, 2));
