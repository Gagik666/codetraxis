import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "totalTokens"];
const CONVENTIONAL = new Set(["repo.search", "repo.read", "repo.list"]);
const CODETRAXIS = new Set(["codetraxis.context", "codetraxis.knowledge", "codetraxis.symbols", "codetraxis.graph"]);

export async function loadPreparedAssets() {
  const [manifest, taskSpec, gold, schedule] = await Promise.all([
    loadJson("manifest.json"), loadJson("tasks.json"), loadJson("ground-truth.json"), loadJson("schedule.json"),
  ]);
  return { manifest, taskSpec, gold, schedule };
}

export function createSchedule(taskIds, repetitions, seed) {
  const rows = [];
  for (const taskId of taskIds) {
    for (let repetition = 1; repetition <= repetitions; repetition += 1) {
      for (const arm of ["A", "B"]) {
        rows.push({ runId: `${taskId}-r${repetition}-${arm}`, taskId, repetition, arm });
      }
    }
  }
  const random = seededRandom(seed);
  for (let index = rows.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [rows[index], rows[swap]] = [rows[swap], rows[index]];
  }
  return rows.map((row, index) => ({ order: index + 1, ...row }));
}

export function validatePreparedAssets({ manifest, taskSpec, gold, schedule }) {
  assert.equal(taskSpec.tasks.length, 5);
  assert.equal(gold.tasks.length, 5);
  const taskIds = taskSpec.tasks.map((task) => task.id);
  assert.deepEqual(new Set(gold.tasks.map((task) => task.id)), new Set(taskIds));
  assert.equal(schedule.runs.length, 30);
  assert.deepEqual(schedule.runs, createSchedule(taskIds, 3, manifest.design.randomizationSeed));
  assert.equal(new Set(schedule.runs.map((run) => run.runId)).size, 30);
  for (const taskId of taskIds) {
    for (let repetition = 1; repetition <= 3; repetition += 1) {
      const pair = schedule.runs.filter((run) => run.taskId === taskId && run.repetition === repetition);
      assert.deepEqual(pair.map((run) => run.arm).sort(), ["A", "B"]);
    }
  }
  assert.equal(manifest.model.paidRunsAuthorized, false);
  assert.equal(manifest.telemetry.actualPerSessionUsageAvailable, false);
}

export function assertToolAllowed(arm, toolName) {
  const allowed = arm === "A" ? CONVENTIONAL : arm === "B" ? new Set([...CONVENTIONAL, ...CODETRAXIS]) : null;
  if (!allowed) throw new Error(`Unknown arm: ${arm}`);
  if (!allowed.has(toolName)) throw Object.assign(new Error(`TOOL_BLOCKED: ${toolName}`), { code: "TOOL_BLOCKED" });
}

export async function assertReadOnlyProjectPath(projectRoot, requestedPath) {
  const root = await realpath(projectRoot);
  const target = await realpath(path.resolve(root, requestedPath));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw Object.assign(new Error("PATH_OUTSIDE_PROJECT"), { code: "PATH_OUTSIDE_PROJECT" });
  }
  const info = await stat(target);
  if (!info.isFile() && !info.isDirectory()) throw new Error("Unsupported repository object");
  return target;
}

export function validateRunRecord(record, scheduledRun) {
  for (const field of ["runId", "taskId", "arm", "repositoryRevision", "snapshotSha256", "modelId"]) {
    if (record[field] == null || record[field] === "") throw new Error(`Missing run field: ${field}`);
  }
  for (const field of ["runId", "taskId", "arm", "repetition"]) assert.equal(record[field], scheduledRun[field]);
  assert.equal(record.status === "completed" || record.status === "failed", true);
  assert.equal(Array.isArray(record.toolCalls), true);
  for (const call of record.toolCalls) {
    assertToolAllowed(record.arm, call.tool);
    assert.equal(Number.isFinite(call.responseBytes) && call.responseBytes >= 0, true);
    assert.equal(typeof call.success, "boolean");
  }
  validateActualUsage(record.providerUsage);
  if (record.providerUsage?.source !== "provider") {
    for (const field of TOKEN_FIELDS) assert.equal(record.providerUsage?.[field] ?? null, null);
  }
  assert.notEqual(record.answer, undefined);
  return record;
}

export function validateActualUsage(usage = {}) {
  for (const field of TOKEN_FIELDS) {
    const value = usage[field];
    if (value != null && (!Number.isInteger(value) || value < 0)) throw new Error(`Invalid token field: ${field}`);
  }
  if (usage.source === "provider" && (usage.inputTokens == null || usage.outputTokens == null)) {
    throw new Error("Provider telemetry requires inputTokens and outputTokens");
  }
  // A provider total is retained verbatim. It is never reconstructed because provider
  // definitions for cache and reasoning categories differ and may overlap.
}

export function summarizeRun(record) {
  return {
    runId: record.runId,
    taskId: record.taskId,
    arm: record.arm,
    status: record.status,
    wallTimeMs: record.wallTimeMs ?? null,
    toolCallCount: record.toolCalls.length,
    failedCallCount: record.toolCalls.filter((call) => !call.success).length,
    directFileReads: record.toolCalls.filter((call) => call.tool === "repo.read").length,
    responseBytes: record.toolCalls.reduce((total, call) => total + call.responseBytes, 0),
    providerUsage: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, record.providerUsage?.[field] ?? null])),
    heuristicContextTokens: record.heuristicContextTokens ?? null,
    correctness: record.scores?.correctness ?? null,
    evidenceCompleteness: record.scores?.evidenceCompleteness ?? null,
    criticalErrors: record.scores?.criticalErrors ?? null,
  };
}

export function csvHeader() {
  return ["order", "runId", "taskId", "repetition", "arm", "repositoryRevision", "snapshotSha256", "provider", "modelId", "status", "inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "totalTokens", "wallTimeMs", "toolCalls", "failedCalls", "directFileReads", "responseBytes", "correctness", "evidenceCompleteness", "criticalErrors"].join(",");
}

export function runToCsv(scheduleRow, record = {}) {
  const summary = record.toolCalls ? summarizeRun(record) : {};
  const usage = summary.providerUsage ?? {};
  return [scheduleRow.order, scheduleRow.runId, scheduleRow.taskId, scheduleRow.repetition, scheduleRow.arm, record.repositoryRevision, record.snapshotSha256, record.provider, record.modelId, record.status ?? "planned", usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningTokens, usage.totalTokens, summary.wallTimeMs, summary.toolCallCount, summary.failedCallCount, summary.directFileReads, summary.responseBytes, summary.correctness, summary.evidenceCompleteness, Array.isArray(summary.criticalErrors) ? summary.criticalErrors.length : summary.criticalErrors].map(csvCell).join(",");
}

export async function snapshotDigest(root) {
  const { readdir, readFile: read } = await import("node:fs/promises");
  const hash = createHash("sha256");
  async function visit(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".env") continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(path.join(directory, entry.name), relative);
      else if (entry.isFile()) {
        hash.update(relative); hash.update("\0"); hash.update(await read(path.join(directory, entry.name))); hash.update("\0");
      }
    }
  }
  await visit(root);
  return hash.digest("hex");
}

async function loadJson(name) { return JSON.parse(await readFile(path.join(HERE, name), "utf8")); }
function csvCell(value) { if (value == null) return ""; const text = String(value); return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; }
function seededRandom(seed) {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 1;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assets = await loadPreparedAssets();
  validatePreparedAssets(assets);
  console.log(JSON.stringify({ ok: true, tasks: 5, sessions: 30, paidRunsLaunched: 0 }, null, 2));
}
