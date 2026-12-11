/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const {
  listStageStates,
  getStageState,
  updateStageState,
} = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  ProjectLifecycleController,
  ProjectIndexingStatusService,
  IndexingStatusError,
  StageCancelledError,
  validateRegisteredProjectIdParam,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  createDependencyIndexStage,
  createProjectGraphStage,
  createKnowledgeIndexStage,
  CANONICAL_STAGE_ORDER,
  STAGE_DISPLAY_NAMES,
  deriveOverallProjectStatus,
  normalizeProgressCounters,
  sanitizeIndexingMessage,
  buildStageStatusSnapshot,
  buildProjectIndexingSnapshot,
  PROJECT_DISCOVERY_STAGE_ID,
  FILE_CLASSIFICATION_STAGE_ID,
  SOURCE_PARSING_STAGE_ID,
  SYMBOL_INDEX_STAGE_ID,
  DEPENDENCY_INDEX_STAGE_ID,
  PROJECT_GRAPH_STAGE_ID,
  KNOWLEDGE_INDEX_STAGE_ID,
} = require("../server/dist/utils/indexer");
const { createLiteralIndexStage, LITERAL_INDEX_STAGE_ID } = require("../server/dist/utils/indexer/stages/literalIndexStage");
const { createIndexingRoutes } = require("../server/dist/routes/indexing.route");

const TEST_CACHE_ROOT = path.resolve("node_modules/.cache/p9-lifecycle-tests");
const TEST_DATA_DIR = path.join(TEST_CACHE_ROOT, "data");

function makeTempDir(label) {
  fs.mkdirSync(TEST_CACHE_ROOT, { recursive: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_CACHE_ROOT, `proj-${label}-`));
}

function makeLifecycle(extra = {}) {
  return new ProjectLifecycleController({ dataDir: TEST_DATA_DIR, ...extra });
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCondition(fn, timeoutMs = 20000, intervalMs = 40, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

async function startTestHttpServer(lifecycle) {
  const app = express();
  app.use(express.json());
  app.use("/api/projects", createIndexingRoutes(lifecycle));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Connects to SSE endpoint cleanly over node:http so connections can be torn down deterministically.
 */
function openSseStream(url) {
  const received = [];
  let closed = false;
  let req = null;
  let resRef = null;
  let buffer = "";
  const waiters = [];

  function notifyWaiters() {
    while (waiters.length > 0) {
      const w = waiters[0];
      const matchIdx = received.findIndex(w.predicate);
      if (matchIdx >= 0) {
        waiters.shift();
        w.resolve(received[matchIdx]);
      } else {
        break;
      }
    }
  }

  function processChunk(chunk) {
    buffer += chunk;
    let sepIdx;
    while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      if (!block.trim() || block.startsWith(":")) continue;

      let eventType = "message";
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length > 0) {
        try {
          const parsed = JSON.parse(dataLines.join("\n"));
          received.push({ sseEvent: eventType, payload: parsed });
          notifyWaiters();
        } catch {
          // ignore malformed test line
        }
      }
    }
  }

  const connectedPromise = new Promise((resolve, reject) => {
    req = http.get(url, (res) => {
      resRef = res;
      if (res.statusCode !== 200) {
        reject(new Error(`SSE HTTP ${res.statusCode}`));
        return;
      }
      res.setEncoding("utf8");
      res.on("data", processChunk);
      res.on("end", () => {
        closed = true;
      });
      resolve();
    });
    req.on("error", (err) => {
      if (!closed) reject(err);
    });
  });

  return {
    connectedPromise,
    received,
    waitForEvent(predicate, timeoutMs = 15000) {
      const existing = received.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out waiting for SSE event. Received types: ${received
                .map((e) => e.payload?.type || e.sseEvent)
                .join(", ")}`
            )
          );
        }, timeoutMs);
        const entry = {
          predicate,
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
        };
        waiters.push(entry);
      });
    },
    close() {
      closed = true;
      try {
        resRef?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.destroy();
      } catch {
        // ignore
      }
    },
  };
}

function createSampleTsReactProject(rootDir) {
  writeFileEnsure(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: "sample-p9-app", private: true, version: "1.0.0" }, null, 2)
  );
  writeFileEnsure(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2020",
          module: "ESNext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          strict: true,
        },
      },
      null,
      2
    )
  );
  writeFileEnsure(path.join(rootDir, ".gitignore"), "node_modules/\ndist/\n.codetraxis/\n");
  writeFileEnsure(path.join(rootDir, "README.md"), "# Sample App\nInitial docs.\n");
  writeFileEnsure(
    path.join(rootDir, "src/utils/math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n"
  );
  writeFileEnsure(
    path.join(rootDir, "src/services/calculator.ts"),
    "import { add, mul } from '../utils/math';\nexport function computeTotal(x: number, y: number): number {\n  return add(x, mul(y, 2));\n}\n"
  );
  writeFileEnsure(
    path.join(rootDir, "src/App.tsx"),
    "import React from 'react';\nimport { computeTotal } from './services/calculator';\nexport function App() {\n  const total = computeTotal(3, 4);\n  return <div>{total}</div>;\n}\n"
  );
}

async function runUnitTests() {
  console.log("[1/5] Unit tests: helpers, normalization, sanitization, overall status derivation...");

  assert.deepEqual(CANONICAL_STAGE_ORDER, [
    PROJECT_DISCOVERY_STAGE_ID,
    FILE_CLASSIFICATION_STAGE_ID,
    SOURCE_PARSING_STAGE_ID,
    SYMBOL_INDEX_STAGE_ID,
    LITERAL_INDEX_STAGE_ID,
    DEPENDENCY_INDEX_STAGE_ID,
    PROJECT_GRAPH_STAGE_ID,
    KNOWLEDGE_INDEX_STAGE_ID,
  ]);
  for (const id of CANONICAL_STAGE_ORDER) {
    assert.ok(STAGE_DISPLAY_NAMES[id], `Missing display name for ${id}`);
  }

  // Sanitization
  const sanitized = sanitizeIndexingMessage(
    "Failed reading /Users/alice/projects/app/secret.ts with Bearer tok_secret_12345 and sk_live_abcdefghijklmnop\n  at stackFrame (/Users/alice/x.ts:1:1)",
    "/Users/alice/projects/app"
  );
  assert.ok(sanitized);
  assert.ok(!sanitized.includes("tok_secret_12345"), "Bearer token must be redacted");
  assert.ok(!sanitized.includes("sk_live_abcdefghijklmnop"), "API secret must be redacted");
  assert.ok(!sanitized.includes("stackFrame"), "Stack trace line 2 must be stripped");
  assert.ok(sanitized.includes("<project>/secret.ts"), "Canonical root replaced with <project>");
  assert.ok(sanitized.includes("Bearer [REDACTED]"));

  const homeSanitized = sanitizeIndexingMessage("Permission denied at /Users/alice/private.key");
  assert.ok(homeSanitized.includes("~/private.key"));

  const longSanitized = sanitizeIndexingMessage("A".repeat(400));
  assert.equal(longSanitized.length, 260);
  assert.ok(longSanitized.endsWith("..."));

  // Counter normalization & honest indeterminate progress
  const indeterminate = normalizeProgressCounters({
    processedItems: 42,
    totalItems: null,
    phase: "scanning",
  });
  assert.equal(indeterminate.processedItems, 42);
  assert.equal(indeterminate.totalItems, null);
  assert.equal(indeterminate.progressPercent, null, "Unknown total must preserve null progressPercent");

  const determinate = normalizeProgressCounters({
    processedItems: 50,
    totalItems: 200,
    createdItems: 10,
    updatedItems: 20,
    deletedItems: 5,
    reusedItems: 100,
    skippedItems: 15,
    failedItems: 1,
    warningsCount: 2,
    phase: "parsing",
    message: "Parsing AST",
  });
  assert.equal(determinate.progressPercent, 25);
  assert.equal(determinate.createdItems, 10);
  assert.equal(determinate.updatedItems, 20);
  assert.equal(determinate.deletedItems, 5);
  assert.equal(determinate.reusedItems, 100);
  assert.equal(determinate.skippedItems, 15);
  assert.equal(determinate.failedItems, 1);
  assert.equal(determinate.warningsCount, 2);

  // Derive all 8 overall project statuses cleanly
  assert.equal(deriveOverallProjectStatus({ closing: true, stages: [{ status: "completed" }], isInitialIndexing: false }), "stopped");
  assert.equal(deriveOverallProjectStatus({ closing: false, stages: [], isInitialIndexing: true }), "initializing");
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "running" }, { status: "pending" }],
      isInitialIndexing: true,
    }),
    "indexing"
  );
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "running" }, { status: "stale" }],
      isInitialIndexing: false,
    }),
    "updating"
  );
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "completed" }],
      isInitialIndexing: false,
    }),
    "ready"
  );
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "stale" }],
      isInitialIndexing: false,
    }),
    "stale"
  );
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "cancelled" }, { status: "blocked" }],
      isInitialIndexing: false,
    }),
    "partially_ready"
  );
  assert.equal(
    deriveOverallProjectStatus({
      closing: false,
      stages: [{ status: "completed" }, { status: "failed" }, { status: "blocked" }],
      isInitialIndexing: true,
    }),
    "failed"
  );

  // Build snapshot ordering & metrics
  const mockDiag = (stageId, status, extra = {}) => ({
    stageId,
    version: 1,
    dependencies: [],
    status,
    inputRevision: 1,
    outputRevision: status === "completed" ? 1 : 0,
    startedAtMs: 1000,
    updatedAtMs: 1050,
    completedAtMs: status === "completed" ? 1050 : null,
    retryCount: 0,
    lastError: null,
    invalidationReason: null,
    checkpointMeta: JSON.stringify({ processedItems: 5, totalItems: 5 }),
    ...extra,
  });

  const sSnap = buildStageStatusSnapshot({
    stageId: SOURCE_PARSING_STAGE_ID,
    order: 2,
    diag: mockDiag(SOURCE_PARSING_STAGE_ID, "completed", {
      lastError: null,
      checkpointMeta: JSON.stringify({ processedItems: 8, totalItems: null }),
    }),
    canonicalRoot: "/tmp/p9",
  });
  assert.equal(sSnap.progress.totalItems, 8, "Completed unknown-total fills known processed total");
  assert.equal(sSnap.progress.progressPercent, 100);

  const pSnap = buildProjectIndexingSnapshot({
    projectId: "proj_1",
    storageProjectId: "proj_1",
    canonicalRoot: "/tmp/p9",
    projectName: "p9",
    pipelineStatus: {
      canonicalRoot: "/tmp/p9",
      projectId: "proj_1",
      runtimeProjectId: "proj_1",
      currentRevision: 3,
      closing: false,
      runningStages: [],
      queuedStages: [],
      stages: {
        [KNOWLEDGE_INDEX_STAGE_ID]: mockDiag(KNOWLEDGE_INDEX_STAGE_ID, "blocked"),
        [PROJECT_DISCOVERY_STAGE_ID]: mockDiag(PROJECT_DISCOVERY_STAGE_ID, "completed"),
        [FILE_CLASSIFICATION_STAGE_ID]: mockDiag(FILE_CLASSIFICATION_STAGE_ID, "completed"),
        [SOURCE_PARSING_STAGE_ID]: mockDiag(SOURCE_PARSING_STAGE_ID, "failed", {
          lastError: "Fatal AST failure at /tmp/p9/bad.ts",
        }),
        [SYMBOL_INDEX_STAGE_ID]: mockDiag(SYMBOL_INDEX_STAGE_ID, "blocked"),
        [LITERAL_INDEX_STAGE_ID]: mockDiag(LITERAL_INDEX_STAGE_ID, "blocked"),
        [DEPENDENCY_INDEX_STAGE_ID]: mockDiag(DEPENDENCY_INDEX_STAGE_ID, "blocked"),
        [PROJECT_GRAPH_STAGE_ID]: mockDiag(PROJECT_GRAPH_STAGE_ID, "blocked"),
      },
    },
    eventSequence: 9,
    isInitialIndexing: true,
    reusedExistingIndex: false,
    recoveredFromInterruption: false,
    startedAtMs: 1000,
    readyAtMs: null,
  });
  assert.deepEqual(
    pSnap.stages.map((s) => s.stageId),
    CANONICAL_STAGE_ORDER
  );
  assert.equal(pSnap.overallStatus, "failed");
  assert.equal(pSnap.completedStages, 2);
  assert.equal(pSnap.totalStages, 8);
  assert.equal(pSnap.errors.length, 1);
  assert.ok(pSnap.errors[0].message.includes("<project>/bad.ts"));

  // Validate projectId guard
  assert.equal(validateRegisteredProjectIdParam("abc_123-xyz.01"), "abc_123-xyz.01");
  assert.throws(() => validateRegisteredProjectIdParam(""), (e) => e instanceof IndexingStatusError && e.statusCode === 400);
  assert.throws(() => validateRegisteredProjectIdParam("../etc"), (e) => e instanceof IndexingStatusError && e.statusCode === 400);
  assert.throws(() => validateRegisteredProjectIdParam("bad$id"), (e) => e instanceof IndexingStatusError && e.statusCode === 400);
}

async function runFirstOpenAndPersistenceTests() {
  console.log("[2/5] Integration tests: empty project, TS+React full indexing, SSE stream, SQLite parity, restart reuse & interrupted recovery...");

  // 2A. Empty project
  const emptyDir = makeTempDir("empty");
  let lifecycle = makeLifecycle();
  let srv = await startTestHttpServer(lifecycle);
  try {
    const handle = await lifecycle.openProject(emptyDir);
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 15000);

    const activeRes = await fetch(`${srv.baseUrl}/api/projects/active`);
    assert.equal(activeRes.status, 200);
    const activeJson = await activeRes.json();
    assert.equal(activeJson.projects.length, 1);
    const projectId = activeJson.activeProjectId;

    const statusRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}/indexing/status`);
    assert.equal(statusRes.status, 200);
    const snap = await statusRes.json();
    assert.equal(snap.overallStatus, "ready");
    assert.equal(snap.completedStages, 7);
    assert.equal(snap.totalStages, 7);
    assert.equal(snap.stages.every((s) => s.status === "completed"), true);
    assert.ok(typeof snap.readyAt === "number" && snap.readyAt > 0);
  } finally {
    await lifecycle.shutdown();
    await srv.close();
    rmSafe(emptyDir);
  }

  // 2B. Sample TS + React first open -> live SSE events -> SQLite parity -> restart reuse -> interrupted crash recovery
  const projDir = makeTempDir("sample");
  createSampleTsReactProject(projDir);
  let savedStorageId = null;

  lifecycle = makeLifecycle();
  srv = await startTestHttpServer(lifecycle);
  let sse = null;
  try {
    // 404 / 400 validation before open
    const notFoundRes = await fetch(`${srv.baseUrl}/api/projects/does_not_exist/indexing/status`);
    assert.equal(notFoundRes.status, 404);
    const badIdRes = await fetch(`${srv.baseUrl}/api/projects/bad%24id/indexing/status`);
    assert.equal(badIdRes.status, 400);

    const collectedEvents = [];
    const unsub = lifecycle.pipelineManager.onLifecycleEvent((ev) => {
      collectedEvents.push(ev);
    });

    const handle = await lifecycle.openProject(projDir);
    const activeJson = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    const projectId = activeJson.activeProjectId;
    savedStorageId = activeJson.projects[0].storageProjectId;

    sse = openSseStream(`${srv.baseUrl}/api/projects/${projectId}/indexing/events`);
    await sse.connectedPromise;
    await sse.waitForEvent((e) => e.sseEvent === "indexing_snapshot" || e.payload?.type === "indexing_snapshot");
    await sse.waitForEvent((e) => e.payload?.type === "indexing_ready", 20000);
    unsub();

    // Verify monotonic eventSequence
    for (let i = 1; i < collectedEvents.length; i++) {
      assert.ok(
        collectedEvents[i].eventSequence > collectedEvents[i - 1].eventSequence,
        `Non-monotonic eventSequence: ${collectedEvents[i - 1].eventSequence} -> ${collectedEvents[i].eventSequence}`
      );
    }

    const snap = await (await fetch(`${srv.baseUrl}/api/projects/${projectId}/indexing/status`)).json();
    assert.equal(snap.overallStatus, "ready");
    assert.equal(snap.completedStages, 7);
    assert.deepEqual(snap.stages.map((s) => s.stageId), CANONICAL_STAGE_ORDER);
    assert.ok(snap.stages[0].progress.processedItems >= 5, "Project Discovery should process files");
    assert.ok(snap.stages[2].progress.processedItems >= 3, "Source Parsing should parse TS/TSX files");

    // Verify SQLite parity with Rust SQLite storage core
    const dbStates = await listStageStates(handle.canonicalRoot);
    assert.equal(dbStates.length, 7);
    for (const dbState of dbStates) {
      assert.equal(dbState.status, "completed");
      const uiStage = snap.stages.find((s) => s.stageId === dbState.stageId);
      assert.ok(uiStage, `Missing stage ${dbState.stageId} in snapshot`);
      assert.equal(uiStage.status, dbState.status);
    }

    // Retry on completed stage must return 409 STAGE_NOT_RETRYABLE
    const retryRes = await fetch(
      `${srv.baseUrl}/api/projects/${projectId}/indexing/stages/${SOURCE_PARSING_STAGE_ID}/retry`,
      { method: "POST" }
    );
    assert.equal(retryRes.status, 409);

    sse.close();
    sse = null;
    await lifecycle.shutdown();
    await srv.close();

    // 2C. Restart reuse test
    lifecycle = makeLifecycle();
    srv = await startTestHttpServer(lifecycle);
    const handle2 = await lifecycle.openProject(projDir);
    await handle2.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle2.canonicalRoot, 15000);

    const active2 = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    const snap2 = await (
      await fetch(`${srv.baseUrl}/api/projects/${active2.activeProjectId}/indexing/status`)
    ).json();
    assert.equal(snap2.overallStatus, "ready");
    assert.equal(snap2.reusedExistingIndex, true, "Reopening persisted index should flag reusedExistingIndex");
    assert.ok(
      snap2.stages.some((s) => s.reusedOnRestart),
      "At least one unchanged stage should report reusedOnRestart"
    );

    // 2D. Simulate interrupted running stage before restart -> crash recovery
    const canonicalProjDir = fs.realpathSync(projDir);
    const prevRec = await getStageState(canonicalProjDir, SYMBOL_INDEX_STAGE_ID);
    assert.ok(prevRec, "Expected persisted stage record for symbol-index");
    await updateStageState(canonicalProjDir, {
      ...prevRec,
      status: "running",
      completedAtMs: null,
    });

    await lifecycle.shutdown();
    await srv.close();

    lifecycle = makeLifecycle();
    srv = await startTestHttpServer(lifecycle);
    const handle3 = await lifecycle.openProject(projDir);
    await handle3.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle3.canonicalRoot, 15000);

    const active3 = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    const snap3 = await (
      await fetch(`${srv.baseUrl}/api/projects/${active3.activeProjectId}/indexing/status`)
    ).json();
    assert.equal(snap3.overallStatus, "ready");
    assert.equal(snap3.recoveredFromInterruption, true, "Crash recovery must surface recoveredFromInterruption");
    const symStage3 = snap3.stages.find((s) => s.stageId === SYMBOL_INDEX_STAGE_ID);
    assert.equal(symStage3.status, "completed");
    assert.equal(symStage3.recoveredFromCrash, false, "Completed stage clears active crash flag while project retains recoveredFromInterruption");
  } finally {
    sse?.close();
    await lifecycle.shutdown().catch(() => {});
    await srv.close().catch(() => {});
    rmSafe(projDir);
  }
}

async function runIncrementalWatcherAndSyntaxTests() {
  console.log("[3/5] Integration tests: 1-file edit, add/delete/rename, README skip optimization, .gitignore update, syntax warning non-fatal...");

  const projDir = makeTempDir("incremental");
  createSampleTsReactProject(projDir);
  const lifecycle = makeLifecycle();
  const srv = await startTestHttpServer(lifecycle);
  let sse = null;

  try {
    const handle = await lifecycle.openProject(projDir);
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 15000);

    const activeJson = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    const projectId = activeJson.activeProjectId;

    sse = openSseStream(`${srv.baseUrl}/api/projects/${projectId}/indexing/events`);
    await sse.connectedPromise;
    await sse.waitForEvent((e) => e.sseEvent === "indexing_snapshot");

    // 3A. 1-file TS edit -> updating -> ready
    const revBeforeEdit = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot).revision;
    writeFileEnsure(
      path.join(projDir, "src/utils/math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n"
    );
    await waitForCondition(async () => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > revBeforeEdit && s.overallStatus === "ready";
    }, 15000, 50, "TS 1-file incremental update ready");

    await sse.waitForEvent((e) => e.payload?.type === "stage_stale");
    await sse.waitForEvent((e) => e.payload?.type === "indexing_updated");

    // 3B. Add, rename, delete file
    const addedPath = path.join(projDir, "src/utils/tempHelper.ts");
    const renamedPath = path.join(projDir, "src/utils/renamedHelper.ts");
    const revBeforeAdd = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot).revision;
    writeFileEnsure(addedPath, "export const TEMP_FLAG = true;\n");
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > revBeforeAdd && s.overallStatus === "ready";
    }, 15000, 50, "file add ready");

    const revBeforeRename = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot).revision;
    fs.renameSync(addedPath, renamedPath);
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > revBeforeRename && s.overallStatus === "ready";
    }, 15000, 50, "file rename ready");

    const revBeforeDelete = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot).revision;
    fs.unlinkSync(renamedPath);
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > revBeforeDelete && s.overallStatus === "ready";
    }, 15000, 50, "file delete ready");

    // 3C. README-only edit skips source AST parsing & graph edge rebuilds
    const beforeReadme = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
    writeFileEnsure(path.join(projDir, "README.md"), "# Sample App\nUpdated docs line.\n");
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > beforeReadme.revision && s.overallStatus === "ready";
    }, 15000, 50, "README edit settled");
    const afterReadme = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
    const parseAfterReadme = afterReadme.stages.find((s) => s.stageId === SOURCE_PARSING_STAGE_ID);
    const graphAfterReadme = afterReadme.stages.find((s) => s.stageId === PROJECT_GRAPH_STAGE_ID);
    assert.equal(parseAfterReadme.progress.createdItems, 0, "README edit must not parse AST files");
    assert.equal(graphAfterReadme.progress.createdItems, 0, "README edit must not insert graph entities");
    assert.equal(graphAfterReadme.progress.updatedItems, 0, "README edit must not update graph entities");

    // 3D. .gitignore edit triggers safe incremental pipeline update -> ready
    const beforeIgnore = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
    writeFileEnsure(path.join(projDir, ".gitignore"), "node_modules/\ndist/\n.codetraxis/\n*.log\n");
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      return s && s.revision > beforeIgnore.revision && s.overallStatus === "ready";
    }, 15000, 50, ".gitignore update settled");
    await sleep(300);
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 15000);

    // 3E. Syntax error in 1 TS file surfaces warning/failedItem WITHOUT crashing overall project
    const beforeBroken = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
    writeFileEnsure(path.join(projDir, "src/broken.ts"), "export function broken( { return ;;; }\n");
    await waitForCondition(() => {
      const s = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
      const parseSt = s?.stages?.find((st) => st.stageId === SOURCE_PARSING_STAGE_ID);
      return (
        s &&
        s.revision > beforeBroken.revision &&
        s.overallStatus === "ready" &&
        (parseSt?.progress?.failedItems ?? 0) >= 1
      );
    }, 15000, 50, "syntax error non-fatal completion");

    const afterBroken = lifecycle.pipelineManager.getProjectIndexingSnapshot(handle.canonicalRoot);
    const parseStage = afterBroken.stages.find((s) => s.stageId === SOURCE_PARSING_STAGE_ID);
    assert.equal(afterBroken.overallStatus, "ready", "Single syntax error must NOT fail whole project");
    assert.ok(
      parseStage.progress.failedItems >= 1 || parseStage.progress.warningsCount >= 1 || afterBroken.warnings.length >= 1,
      "Syntax error in broken.ts should surface warning/failed item count"
    );
  } finally {
    sse?.close();
    await lifecycle.shutdown().catch(() => {});
    await srv.close().catch(() => {});
    rmSafe(projDir);
  }
}

async function runFailureRetryCancellationMultiProjectAndCloseTests() {
  console.log("[4/5] Integration tests: injected failure -> blocked -> retry recovery, cancellation, multi-project isolation, close stopped event...");

  const projA = makeTempDir("multi-a");
  const projB = makeTempDir("multi-b");
  createSampleTsReactProject(projA);
  createSampleTsReactProject(projB);

  const lifecycle = makeLifecycle();
  const srv = await startTestHttpServer(lifecycle);

  try {
    // 4A. Switching active watched project + concurrent multi-project IndexPipelineManager isolation
    const handleA = await lifecycle.openProject(projA);
    await handleA.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handleA.canonicalRoot, 15000);
    const activeA = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    assert.equal(activeA.projects.length, 1);
    const idA = activeA.activeProjectId;

    // Opening projB switches the active watcher project cleanly without leaving projA active in watcher
    const handleB = await lifecycle.openProject(projB);
    await handleB.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handleB.canonicalRoot, 15000);

    const activeList = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    assert.equal(activeList.projects.length, 1);
    const idB = activeList.activeProjectId;
    assert.equal(activeList.projects[0].projectName, path.basename(projB));

    // Also verify IndexPipelineManager manages projA and projB concurrently with strict snapshot/event isolation
    await lifecycle.pipelineManager.startProjectIndexing(handleA.canonicalRoot, {
      runtimeProjectId: `${idA}-iso`,
      autoSchedule: true,
    });
    await lifecycle.pipelineManager.waitForProjectIdle(handleA.canonicalRoot, 15000);
    const isoSnapA = lifecycle.pipelineManager.getProjectIndexingSnapshot(handleA.canonicalRoot);
    const isoSnapB = lifecycle.pipelineManager.getProjectIndexingSnapshot(handleB.canonicalRoot);
    assert.equal(isoSnapA.overallStatus, "ready");
    assert.equal(isoSnapB.overallStatus, "ready");
    assert.notEqual(isoSnapA.projectId, isoSnapB.projectId);

    // 4B. Test stage failure + downstream blocked cascade + safe retry on real IndexPipelineManager + real HTTP routes
    const failProjDir = makeTempDir("fail-retry");
    createSampleTsReactProject(failProjDir);
    const canonicalFailDir = fs.realpathSync(failProjDir);
    let shouldFail = true;
    const baseGraphStage = createProjectGraphStage();
    const failPm = new IndexPipelineManager({ dataDir: TEST_DATA_DIR });
    failPm.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createLiteralIndexStage(),
      createDependencyIndexStage(),
      {
        ...baseGraphStage,
        version: 99,
        async execute(ctx) {
          ctx.reportProgress({ processedItems: 1, totalItems: 2, phase: "custom-check" });
          if (shouldFail) {
            throw new Error(`Simulated failure with Bearer secret_xyz at ${failProjDir}/file.ts`);
          }
          ctx.reportProgress({ processedItems: 2, totalItems: 2, phase: "done" });
          return {
            outputRevision: ctx.inputRevision,
            metrics: { processedItems: 2, totalItems: 2 },
            checkpointMeta: JSON.stringify({ processedItems: 2, totalItems: 2, phase: "done" }),
          };
        },
      },
      createKnowledgeIndexStage(),
    ]);

    const fakeLifecycle = {
      pipelineManager: failPm,
      listOpenProjects() {
        try {
          const st = failPm.getProjectPipelineStatus(canonicalFailDir);
          return [
            {
              projectRoot: failProjDir,
              canonicalRoot: canonicalFailDir,
              projectName: path.basename(failProjDir),
              projectId: st.projectId,
              runtimeProjectId: st.runtimeProjectId ?? st.projectId,
            },
          ];
        } catch {
          return [];
        }
      },
    };

    const customSrv = await startTestHttpServer(fakeLifecycle);
    try {
      await failPm.startProjectIndexing(canonicalFailDir, {
        runtimeProjectId: "fail_retry_proj",
        autoSchedule: true,
      });
      await failPm.waitForProjectIdle(canonicalFailDir, 15000);

      const failActive = await (await fetch(`${customSrv.baseUrl}/api/projects/active`)).json();
      const failId = failActive.activeProjectId;

      const failedSnap = await (
        await fetch(`${customSrv.baseUrl}/api/projects/${failId}/indexing/status`)
      ).json();
      assert.equal(failedSnap.overallStatus, "failed");
      const gStage = failedSnap.stages.find((s) => s.stageId === PROJECT_GRAPH_STAGE_ID);
      const kBlockedStage = failedSnap.stages.find((s) => s.stageId === KNOWLEDGE_INDEX_STAGE_ID);
      assert.equal(gStage.status, "failed");
      assert.equal(kBlockedStage.status, "blocked", "Downstream dependent stage must become blocked on upstream failure");
      assert.ok(gStage.errorSummary.includes("Bearer [REDACTED]"));
      assert.ok(!gStage.errorSummary.includes("secret_xyz"));

      // Upstream discovery outputRevision remains unchanged on retry
      const discRevBefore = failedSnap.stages.find((s) => s.stageId === PROJECT_DISCOVERY_STAGE_ID).outputRevision;
      shouldFail = false;

      const retryRes = await fetch(
        `${customSrv.baseUrl}/api/projects/${failId}/indexing/stages/${PROJECT_GRAPH_STAGE_ID}/retry`,
        { method: "POST" }
      );
      assert.equal(retryRes.status, 200);

      await failPm.waitForProjectIdle(canonicalFailDir, 15000);
      const recoveredSnap = await (
        await fetch(`${customSrv.baseUrl}/api/projects/${failId}/indexing/status`)
      ).json();
      assert.equal(recoveredSnap.overallStatus, "ready");
      assert.equal(
        recoveredSnap.stages.find((s) => s.stageId === KNOWLEDGE_INDEX_STAGE_ID).status,
        "completed",
        "Downstream knowledge-index completes after upstream retry"
      );
      assert.equal(
        recoveredSnap.stages.find((s) => s.stageId === PROJECT_DISCOVERY_STAGE_ID).outputRevision,
        discRevBefore,
        "Retry must NOT reset or rescan valid upstream discovery stage"
      );
    } finally {
      await failPm.shutdownPipeline().catch(() => {});
      await customSrv.close().catch(() => {});
      rmSafe(failProjDir);
    }

    // 4C. Cancellation test while a stage is running
    const cancelProjDir = makeTempDir("cancel");
    createSampleTsReactProject(cancelProjDir);
    const canonicalCancelDir = fs.realpathSync(cancelProjDir);
    let holdResolve;
    const slowPromise = new Promise((r) => {
      holdResolve = r;
    });
    const baseKnStage = createKnowledgeIndexStage();
    const cancelPm = new IndexPipelineManager({ dataDir: TEST_DATA_DIR });
    cancelPm.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createLiteralIndexStage(),
      createDependencyIndexStage(),
      createProjectGraphStage(),
      {
        ...baseKnStage,
        version: 100,
        async execute(ctx) {
          ctx.reportProgress({ processedItems: 1, totalItems: 10, phase: "building" });
          await Promise.race([
            slowPromise,
            new Promise((resolve) => {
              ctx.signal.addEventListener("abort", resolve, { once: true });
            }),
          ]);
          if (ctx.signal.aborted) {
            throw new StageCancelledError(KNOWLEDGE_INDEX_STAGE_ID, "Cancelled by caller");
          }
          return { outputRevision: ctx.inputRevision, metrics: { processedItems: 10, totalItems: 10 } };
        },
      },
    ]);
    try {
      const startPromise = cancelPm.startProjectIndexing(canonicalCancelDir, {
        runtimeProjectId: "cancel_proj",
        autoSchedule: true,
      });
      await waitForCondition(() => {
        try {
          const st = cancelPm.getProjectIndexingSnapshot(canonicalCancelDir);
          return st?.stages.find((s) => s.stageId === KNOWLEDGE_INDEX_STAGE_ID)?.status === "running";
        } catch {
          return false;
        }
      }, 15000, 25, "knowledge stage running before cancel");

      const cancelled = await cancelPm.cancelStage(
        canonicalCancelDir,
        KNOWLEDGE_INDEX_STAGE_ID,
        "Cancelled by caller"
      );
      assert.equal(cancelled, true);
      holdResolve();
      await startPromise.catch(() => null);
      await cancelPm.waitForProjectIdle(canonicalCancelDir, 8000);
      const cancelledSnap = cancelPm.getProjectIndexingSnapshot(canonicalCancelDir);
      const knSnap = cancelledSnap.stages.find((s) => s.stageId === KNOWLEDGE_INDEX_STAGE_ID);
      assert.equal(knSnap.status, "cancelled");
      assert.equal(cancelledSnap.overallStatus, "partially_ready");
    } finally {
      holdResolve?.();
      await cancelPm.shutdownPipeline().catch(() => {});
      rmSafe(cancelProjDir);
    }

    // 4D. Project close emits indexing_stopped cleanly
    let stoppedEvent = null;
    const unsubStop = lifecycle.pipelineManager.onLifecycleEvent((ev) => {
      if (
        ev.type === "indexing_stopped" &&
        ev.snapshot?.projectName === path.basename(projB)
      ) {
        stoppedEvent = ev;
      }
    });
    await handleB.close();
    unsubStop();
    assert.ok(stoppedEvent, "Closing a project must emit indexing_stopped lifecycle event");

    const afterCloseActive = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();
    assert.equal(afterCloseActive.projects.length, 0);
  } finally {
    await lifecycle.shutdown().catch(() => {});
    await srv.close().catch(() => {});
    rmSafe(projA);
    rmSafe(projB);
  }
}

async function runListenerCleanupCheck() {
  console.log("[5/5] Verification: ProjectIndexingStatusService SSE subscriber cleanup on disconnect...");
  const projDir = makeTempDir("sse-cleanup");
  createSampleTsReactProject(projDir);
  const lifecycle = makeLifecycle();
  const srv = await startTestHttpServer(lifecycle);
  try {
    const handle = await lifecycle.openProject(projDir);
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 15000);
    const active = await (await fetch(`${srv.baseUrl}/api/projects/active`)).json();

    const s1 = openSseStream(`${srv.baseUrl}/api/projects/${active.activeProjectId}/indexing/events`);
    await s1.connectedPromise;
    await s1.waitForEvent((e) => e.sseEvent === "indexing_snapshot");
    s1.close();
    await sleep(80);
    // Verify service still accepts reconnect cleanly
    const s2 = openSseStream(`${srv.baseUrl}/api/projects/${active.activeProjectId}/indexing/events`);
    await s2.connectedPromise;
    const snapEv = await s2.waitForEvent((e) => e.sseEvent === "indexing_snapshot");
    assert.equal(snapEv.payload.snapshot.overallStatus, "ready");
    s2.close();
  } finally {
    await lifecycle.shutdown().catch(() => {});
    await srv.close().catch(() => {});
    rmSafe(projDir);
  }
}

async function main() {
  try {
    await runUnitTests();
    await runFirstOpenAndPersistenceTests();
    await runIncrementalWatcherAndSyntaxTests();
    await runFailureRetryCancellationMultiProjectAndCloseTests();
    await runListenerCleanupCheck();
    console.log("ALL Phase 9 backend indexing lifecycle unit & integration tests PASSED.");
  } finally {
    rmSafe(TEST_CACHE_ROOT);
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
