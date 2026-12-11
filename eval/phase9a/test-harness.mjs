import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertToolAllowed,
  assertReadOnlyProjectPath,
  csvHeader,
  loadPreparedAssets,
  runToCsv,
  snapshotDigest,
  summarizeRun,
  validatePreparedAssets,
  validateRunRecord,
} from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const assets = await loadPreparedAssets();
validatePreparedAssets(assets);

assert.throws(() => assertToolAllowed("A", "codetraxis.context"), { code: "TOOL_BLOCKED" });
assert.doesNotThrow(() => assertToolAllowed("A", "repo.read"));
assert.doesNotThrow(() => assertToolAllowed("B", "codetraxis.context"));

const workspace = path.resolve(here, assets.manifest.repository.workspace);
await assertReadOnlyProjectPath(workspace, "src");
await assert.rejects(assertReadOnlyProjectPath(workspace, "../../phase9a/ground-truth.json"), { code: "PATH_OUTSIDE_PROJECT" });
for (const injected of [".agents", ".cursor", "AGENTS.md", "GEMINI.md", "ground-truth.json"]) {
  await assert.rejects(readFile(path.join(workspace, injected)), undefined, `Arm A fixture unexpectedly exposes ${injected}`);
}
for (const rubric of assets.gold.tasks) {
  for (const anchor of rubric.anchors) {
    const source = await readFile(path.join(workspace, anchor.file), "utf8");
    assert.ok(source.includes(anchor.text), `${rubric.id}: missing verified anchor ${anchor.file} :: ${anchor.text}`);
  }
}

const digest = await snapshotDigest(workspace);
assert.match(digest, /^[a-f0-9]{64}$/);
assert.equal(digest, assets.manifest.repository.fixtureSnapshotSha256);
const scheduled = assets.schedule.runs[0];
const synthetic = {
  ...scheduled,
  repositoryRevision: assets.manifest.repository.codeTraxisRevision,
  snapshotSha256: digest,
  provider: "synthetic",
  modelId: "synthetic",
  status: "completed",
  wallTimeMs: 20,
  toolCalls: [{ tool: "repo.read", success: true, responseBytes: 100, durationMs: 2 }],
  providerUsage: { source: "unavailable", inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null, totalTokens: null },
  heuristicContextTokens: 25,
  answer: { text: "synthetic" },
  scores: { correctness: 1, evidenceCompleteness: 1, criticalErrors: [] },
};
validateRunRecord(synthetic, scheduled);
assert.deepEqual(summarizeRun(synthetic).providerUsage, { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null, totalTokens: null });
assert.equal(runToCsv(scheduled, synthetic).split(",").length, csvHeader().split(",").length);
assert.throws(() => validateRunRecord({ ...synthetic, providerUsage: { source: "provider", inputTokens: 10, outputTokens: null } }, scheduled));
assert.throws(() => validateRunRecord({ ...synthetic, toolCalls: [{ tool: "codetraxis.context", success: true, responseBytes: 1 }] }, scheduled), { code: "TOOL_BLOCKED" });

console.log(JSON.stringify({ ok: true, tasks: 5, sessions: 30, groundTruthAnchors: assets.gold.tasks.reduce((sum, task) => sum + task.anchors.length, 0), snapshotSha256: digest, paidRunsLaunched: 0 }, null, 2));
