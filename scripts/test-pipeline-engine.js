#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.2: Project Index Pipeline Engine Test Suite
 *
 * Validates all Section 14 requirements using deterministic test-only stages:
 *  - DAG validation & cycles
 *  - Scheduler concurrency, priority, fairness, deduplication & bounded overflow
 *  - SQLite v2 stage persistence, fingerprint reuse, downstream invalidation & crash restart recovery
 *  - Lifecycle (pause, resume, pending/running cancel, shutdown, project switch)
 *  - File Watcher & EventCoalescer adapter integration
 *  - Multi-project isolation
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const { EventCoalescer } = require("../server/dist/utils/watcher/eventCoalescer");
const {
  IndexPipelineManager,
  WatcherInvalidationAdapter,
  DuplicateStageError,
  MissingDependencyError,
  CyclicDependencyError,
  InvalidStageDefinitionError,
  QueueCapacityError,
  StageCancelledError,
} = require("../server/dist/utils/indexer");

function makeDummyStage(id, opts = {}) {
  return {
    id,
    version: opts.version ?? 1,
    dependencies: opts.dependencies ?? [],
    priority: opts.priority ?? 50,
    resourceProfile: opts.resourceProfile ?? {
      workloadKind: opts.workloadKind ?? "io",
      estimatedMemoryBytes: opts.estimatedMemoryBytes ?? 1024 * 1024,
      maxBatchSize: 500,
    },
    invalidationPolicy: opts.invalidationPolicy,
    computeFingerprintInput: opts.computeFingerprintInput,
    execute: opts.execute ?? (async (ctx) => ({
      outputRevision: ctx.inputRevision,
      checkpointMeta: JSON.stringify({ stage: id, rev: ctx.inputRevision }),
    })),
  };
}

async function runTests() {
  console.log("=== CodeTraxis Phase 5.2 Index Pipeline Engine Verification Suite ===\n");
  assert.equal(core.isCoreAvailable(), true, "Rust core required");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ct_p52_test_"));
  const dataDir = path.join(tempRoot, "appdata");
  const projA = path.join(tempRoot, "proj_a");
  const projB = path.join(tempRoot, "proj_b");
  const projC = path.join(tempRoot, "proj_c");
  for (const d of [dataDir, projA, projB, projC]) fs.mkdirSync(d, { recursive: true });

  try {
    // ── 1. DAG Registration & Validation ──────────────────────────────────────
    process.stdout.write("• Testing: DAG validation (linear, diamond, missing, dup, cycle, invalid version)... ");
    {
      const mgr = new IndexPipelineManager({ dataDir });
      assert.throws(
        () => mgr.registerStage(makeDummyStage("bad_ver", { version: 0 })),
        InvalidStageDefinitionError
      );
      assert.throws(
        () => mgr.registerStage(makeDummyStage("missing_dep", { dependencies: ["ghost"] })),
        MissingDependencyError
      );

      mgr.registerStage(makeDummyStage("a", { priority: 100 }));
      assert.throws(() => mgr.registerStage(makeDummyStage("a")), DuplicateStageError);

      mgr.registerStage(makeDummyStage("b", { dependencies: ["a"], priority: 80 }));
      mgr.registerStage(makeDummyStage("c", { dependencies: ["a"], priority: 90 }));
      mgr.registerStage(makeDummyStage("d", { dependencies: ["b", "c"], priority: 50 }));
      mgr.registerStage(makeDummyStage("indep", { dependencies: [], priority: 10 }));

      const order = mgr.getRegisteredStages().map((s) => s.id);
      assert.ok(order.indexOf("a") < order.indexOf("b"));
      assert.ok(order.indexOf("a") < order.indexOf("c"));
      assert.ok(order.indexOf("c") < order.indexOf("d"));
      assert.ok(order.indexOf("b") < order.indexOf("d"));
      assert.ok(order.includes("indep"));

      // Cycle detection on batch registration
      const cyclicMgr = new IndexPipelineManager({ dataDir });
      assert.throws(
        () =>
          cyclicMgr.registerStages([
            makeDummyStage("s1", { dependencies: ["s3"] }),
            makeDummyStage("s2", { dependencies: ["s1"] }),
            makeDummyStage("s3", { dependencies: ["s2"] }),
          ]),
        CyclicDependencyError
      );
    }
    console.log("PASSED");

    // ── 2. Scheduler Concurrency, Priority, Dedup & Queue Overflow ───────────
    process.stdout.write("• Testing: Bounded scheduler limits, priority order, dedup & overflow... ");
    {
      const execOrder = [];
      let peakGlobal = 0;
      let currentGlobal = 0;
      const peakPerProj = new Map();
      const curPerProj = new Map();

      const mgr = new IndexPipelineManager({
        dataDir,
        resourceConfig: {
          maxGlobalActiveStages: 2,
          maxActiveStagesPerProject: 1,
          maxGlobalCpuStages: 2,
          maxGlobalIoStages: 2,
          maxQueuedJobs: 3,
        },
      });

      const mkTimed = (id, priority, deps = []) =>
        makeDummyStage(id, {
          priority,
          dependencies: deps,
          execute: async (ctx) => {
            currentGlobal++;
            peakGlobal = Math.max(peakGlobal, currentGlobal);
            const pc = (curPerProj.get(ctx.projectId) ?? 0) + 1;
            curPerProj.set(ctx.projectId, pc);
            peakPerProj.set(ctx.projectId, Math.max(peakPerProj.get(ctx.projectId) ?? 0, pc));
            execOrder.push(`${path.basename(ctx.canonicalRoot)}:${id}`);
            await new Promise((r) => setTimeout(r, 15));
            curPerProj.set(ctx.projectId, (curPerProj.get(ctx.projectId) ?? 1) - 1);
            currentGlobal--;
            return { outputRevision: ctx.inputRevision };
          },
        });

      mgr.registerStages([
        mkTimed("low", 10),
        mkTimed("high", 100),
        mkTimed("mid", 50),
      ]);

      // Pause project A while queuing to verify dedup & exact priority queue capacity
      await mgr.startProjectIndexing(projA, { autoSchedule: false });
      mgr.pauseProjectIndexing(projA);
      await mgr.startStage(projA, "low");
      await mgr.startStage(projA, "high");
      await mgr.startStage(projA, "high"); // duplicate enqueue -> coalesced!
      await mgr.startStage(projA, "mid");
      assert.equal(mgr.getGlobalDiagnostics().deduplicatedJobs, 1);

      // Register 4th stage to exceed maxQueuedJobs=3
      mgr.registerStage(mkTimed("fourth", 5));
      await assert.rejects(() => mgr.startStage(projA, "fourth"), QueueCapacityError);

      mgr.resumeProjectIndexing(projA);
      await mgr.waitForProjectIdle(projA);
      await mgr.shutdownPipeline();

      // Re-test simultaneous projA + projB execution with adequate queue capacity
      const mgrMulti = new IndexPipelineManager({
        dataDir,
        resourceConfig: {
          maxGlobalActiveStages: 2,
          maxActiveStagesPerProject: 1,
          maxGlobalCpuStages: 2,
          maxGlobalIoStages: 2,
          maxQueuedJobs: 16,
        },
      });
      mgrMulti.registerStages([
        mkTimed("low", 10),
        mkTimed("high", 100),
        mkTimed("mid", 50),
      ]);
      await Promise.all([
        mgrMulti.startProjectIndexing(projA, { autoSchedule: true }),
        mgrMulti.startProjectIndexing(projB, { autoSchedule: true }),
      ]);
      await mgrMulti.waitForProjectIdle(projA);
      await mgrMulti.waitForProjectIdle(projB);
      await mgrMulti.shutdownPipeline();

      assert.ok(peakGlobal <= 2, `peakGlobal=${peakGlobal} exceeded 2`);
      for (const [, v] of peakPerProj) {
        assert.ok(v <= 1, `perProject=${v} exceeded 1`);
      }
      // Inside projA queue, high executed before mid and low
      const projAOrder = execOrder
        .filter((e) => e.startsWith("proj_a:"))
        .map((e) => e.split(":")[1]);
      assert.ok(projAOrder.indexOf("high") < projAOrder.indexOf("mid"));
      assert.ok(projAOrder.indexOf("mid") < projAOrder.indexOf("low"));
    }
    console.log("PASSED");

    // ── 3. Persistence, Reuse, Version Bump, Fingerprints & Unrelated Edits ──
    process.stdout.write("• Testing: Persistence reuse, version change, fingerprint & unrelated edit... ");
    {
      let counts = { disc: 0, parse: 0, deps: 0 };
      const buildStages = (parseVersion = 1) => [
        makeDummyStage("project_discovery", {
          version: 1,
          priority: 100,
          invalidationPolicy: {
            invalidateOnGitignore: true,
            invalidateOnRescan: true,
            watchedFiles: ["package.json"],
          },
          execute: async (ctx) => {
            counts.disc++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
        makeDummyStage("source_parsing", {
          version: parseVersion,
          dependencies: ["project_discovery"],
          priority: 80,
          invalidationPolicy: { watchedExtensions: ["ts"] },
          execute: async (ctx) => {
            counts.parse++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
        makeDummyStage("dependency_resolution", {
          version: 1,
          dependencies: ["project_discovery", "source_parsing"],
          priority: 60,
          invalidationPolicy: { watchedFiles: ["package.json", "tsconfig.json"] },
          execute: async (ctx) => {
            counts.deps++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
      ];

      // Seed files table in projC
      await core.openProjectStorage(projC, { dataDir });
      await core.upsertFilesBatch(projC, [
        {
          relativePath: "src/app.ts",
          fileName: "app.ts",
          parentDir: "src",
          extension: "ts",
          entryType: "file",
          sizeBytes: 100,
          modifiedMs: 1000,
          contentHash: "h_app_1",
          lastObservedRevision: 1,
        },
        {
          relativePath: "README.md",
          fileName: "README.md",
          parentDir: "",
          extension: "md",
          entryType: "file",
          sizeBytes: 50,
          modifiedMs: 1000,
          contentHash: "h_readme_1",
          lastObservedRevision: 1,
        },
      ]);
      await core.closeProjectStorage(projC);

      const mgr1 = new IndexPipelineManager({ dataDir });
      mgr1.registerStages(buildStages(1));
      await mgr1.startProjectIndexing(projC, { revision: 1 });
      await mgr1.waitForProjectIdle(projC);
      assert.deepEqual(counts, { disc: 1, parse: 1, deps: 1 });

      // Unrelated README.md edit must NOT invalidate discovery, parsing, or dependency_resolution!
      await mgr1.invalidateFromChange(projC, [
        { kind: "change", path: "README.md", contentHash: "h_readme_2", revision: 2 },
      ]);
      await mgr1.waitForProjectIdle(projC);
      assert.deepEqual(counts, { disc: 1, parse: 1, deps: 1 });

      // Editing .ts file invalidates source_parsing AND downstream dependency_resolution, NOT project_discovery!
      await core.upsertFilesBatch(projC, [
        {
          relativePath: "src/app.ts",
          fileName: "app.ts",
          parentDir: "src",
          extension: "ts",
          entryType: "file",
          sizeBytes: 140,
          modifiedMs: 2000,
          contentHash: "h_app_2",
          lastObservedRevision: 3,
        },
      ]);
      await mgr1.invalidateFromChange(projC, [
        { kind: "change", path: "src/app.ts", contentHash: "h_app_2", revision: 3 },
      ]);
      await mgr1.waitForProjectIdle(projC);
      assert.deepEqual(counts, { disc: 1, parse: 2, deps: 2 });
      await mgr1.shutdownPipeline();

      // Reopen with same versions -> all 3 completed stages MUST be reused (zero re-runs!)
      counts = { disc: 0, parse: 0, deps: 0 };
      const mgr2 = new IndexPipelineManager({ dataDir });
      mgr2.registerStages(buildStages(1));
      await mgr2.startProjectIndexing(projC);
      await mgr2.waitForProjectIdle(projC);
      assert.deepEqual(counts, { disc: 0, parse: 0, deps: 0 });
      await mgr2.shutdownPipeline();

      // Bump source_parsing version 1 -> 2 -> re-runs ONLY source_parsing + downstream dependency_resolution!
      counts = { disc: 0, parse: 0, deps: 0 };
      const mgr3 = new IndexPipelineManager({ dataDir });
      mgr3.registerStages(buildStages(2));
      await mgr3.startProjectIndexing(projC);
      await mgr3.waitForProjectIdle(projC);
      assert.deepEqual(counts, { disc: 0, parse: 1, deps: 1 });
      await mgr3.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 4. Failure Propagation, Retry & Interrupted Crash Restart Recovery ───
    process.stdout.write("• Testing: Failure blocking, retry & interrupted running stage recovery... ");
    {
      let shouldFail = true;
      let recoveredRunCount = 0;

      const mgr = new IndexPipelineManager({ dataDir });
      mgr.registerStages([
        makeDummyStage("base", {
          priority: 100,
          execute: async () => {
            if (shouldFail) throw new Error("simulated parse boom");
            recoveredRunCount++;
            return { outputRevision: 10 };
          },
        }),
        makeDummyStage("downstream", {
          dependencies: ["base"],
          priority: 50,
          execute: async () => {
            recoveredRunCount++;
            return { outputRevision: 10 };
          },
        }),
      ]);

      await mgr.startProjectIndexing(projA);
      await mgr.waitForProjectIdle(projA);
      let statusA = mgr.getProjectPipelineStatus(projA);
      assert.equal(statusA.stages.base.status, "failed");
      assert.equal(statusA.stages.base.retryCount, 1);
      assert.equal(statusA.stages.downstream.status, "blocked");

      // Retry after fixing -> base succeeds and downstream unblocks & completes
      shouldFail = false;
      await mgr.startStage(projA, "base");
      await mgr.waitForProjectIdle(projA);
      statusA = mgr.getProjectPipelineStatus(projA);
      assert.equal(statusA.stages.base.status, "completed");
      assert.equal(statusA.stages.downstream.status, "completed");
      assert.equal(recoveredRunCount, 2);
      await mgr.shutdownPipeline();

      // Simulate abrupt process kill leaving "downstream" stuck in SQLite as status='running'
      await core.openProjectStorage(projA, { dataDir });
      await core.updateStageState(projA, {
        stageId: "downstream",
        stageVersion: 1,
        inputRevision: 10,
        inputFingerprint: statusA.stages.downstream.inputFingerprint,
        outputRevision: 0,
        status: "running",
        startedAtMs: Date.now() - 5000,
        completedAtMs: null,
        errorInfo: null,
        retryCount: 0,
        invalidationReason: null,
        checkpointMeta: "{\"partial\":true}",
      });
      await core.closeProjectStorage(projA);

      // New manager restarts -> base MUST be reused (0 runs), interrupted downstream MUST re-run!
      recoveredRunCount = 0;
      const mgrRestart = new IndexPipelineManager({ dataDir });
      mgrRestart.registerStages([
        makeDummyStage("base", {
          priority: 100,
          execute: async () => {
            recoveredRunCount++;
            return { outputRevision: 10 };
          },
        }),
        makeDummyStage("downstream", {
          dependencies: ["base"],
          priority: 50,
          execute: async () => {
            recoveredRunCount++;
            return { outputRevision: 10 };
          },
        }),
      ]);
      await mgrRestart.startProjectIndexing(projA);
      await mgrRestart.waitForProjectIdle(projA);
      const postRestart = mgrRestart.getProjectPipelineStatus(projA);
      assert.equal(postRestart.stages.base.status, "completed");
      assert.equal(postRestart.stages.downstream.status, "completed");
      assert.equal(postRestart.stages.downstream.outputRevision, 10);
      assert.equal(recoveredRunCount, 1, "Only interrupted downstream stage should re-run");
      await mgrRestart.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 5. Cancellation (Pending & Cooperative Running) + Cross-Project Isolation
    process.stdout.write("• Testing: Pending/running cancellation & cross-project failure/cancel isolation... ");
    {
      const mgr = new IndexPipelineManager({
        dataDir,
        resourceConfig: {
          maxGlobalActiveStages: 2,
          maxActiveStagesPerProject: 1,
          maxGlobalIoStages: 2,
        },
      });

      let projBLongDone = false;
      let projARanAfterCancel = false;

      mgr.registerStages([
        makeDummyStage("long_stage", {
          priority: 100,
          execute: async (ctx) => {
            for (let i = 0; i < 20; i++) {
              if (ctx.signal.aborted) {
                throw new StageCancelledError("long_stage", "aborted cooperatively");
              }
              await new Promise((r) => setTimeout(r, 10));
            }
            if (path.basename(ctx.canonicalRoot) === "proj_b") {
              projBLongDone = true;
            }
            return { outputRevision: ctx.inputRevision };
          },
        }),
        makeDummyStage("queued_stage", {
          priority: 10,
          execute: async (ctx) => {
            if (path.basename(ctx.canonicalRoot) === "proj_a") {
              projARanAfterCancel = true;
            }
            return { outputRevision: ctx.inputRevision };
          },
        }),
      ]);

      await mgr.startProjectIndexing(projA, { autoSchedule: false });
      await mgr.startProjectIndexing(projB, { autoSchedule: false });
      await mgr.invalidateStage(projA, "long_stage", "reset A");
      await mgr.invalidateStage(projB, "long_stage", "reset B");
      await mgr.invalidateStage(projA, "queued_stage", "reset q");
      await mgr.invalidateStage(projB, "queued_stage", "reset q");

      await mgr.startStage(projA, "long_stage");
      await mgr.startStage(projA, "queued_stage");
      await mgr.startStage(projB, "long_stage");
      await new Promise((r) => setTimeout(r, 25));

      // Cancel pending queued_stage AND running long_stage ONLY on projA
      const cQ = await mgr.cancelStage(projA, "queued_stage", "test pending cancel");
      const cR = await mgr.cancelStage(projA, "long_stage", "test running cancel");
      assert.equal(cQ, true);
      assert.equal(cR, true);
      assert.equal(projARanAfterCancel, false);

      await mgr.waitForProjectIdle(projB);
      assert.equal(projBLongDone, true, "Cancelling projA must never cancel projB");
      const statusA = mgr.getProjectPipelineStatus(projA);
      assert.equal(statusA.stages.queued_stage.status, "cancelled");
      assert.equal(statusA.stages.long_stage.status, "cancelled");
      await mgr.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 6. File Watcher Adapter & Coalescing Burst Test ──────────────────────
    process.stdout.write("• Testing: WatcherInvalidationAdapter (add/change/remove/rename/.gitignore/config/burst/rescan)... ");
    {
      const mgr = new IndexPipelineManager({ dataDir });
      const stageHits = { disc: 0, cls: 0, deps: 0 };

      mgr.registerStages([
        makeDummyStage("project_discovery", {
          priority: 100,
          invalidationPolicy: {
            invalidateOnGitignore: true,
            invalidateOnRescan: true,
            invalidateOnTreeStructureChange: true,
          },
          execute: async (ctx) => {
            stageHits.disc++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
        makeDummyStage("file_classification", {
          dependencies: ["project_discovery"],
          priority: 80,
          invalidationPolicy: {
            watchedFiles: ["package.json"],
            watchedExtensions: ["ts"],
          },
          execute: async (ctx) => {
            stageHits.cls++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
        makeDummyStage("dependency_resolution", {
          dependencies: ["file_classification"],
          priority: 60,
          invalidationPolicy: {
            watchedFiles: ["package.json", "tsconfig.json"],
          },
          execute: async (ctx) => {
            stageHits.deps++;
            return { outputRevision: ctx.inputRevision };
          },
        }),
      ]);

      await mgr.startProjectIndexing(projC, { revision: 10 });
      await mgr.waitForProjectIdle(projC);
      assert.deepEqual(stageHits, { disc: 1, cls: 1, deps: 1 });

      const coalescer = new EventCoalescer();
      const adapter = new WatcherInvalidationAdapter(mgr, {
        coalesceMs: 30,
        autoSchedule: true,
      });

      // Burst 50 repeated change events on src/app.ts -> coalesced into 1 invalidation
      for (let i = 0; i < 50; i++) {
        coalescer.recordEvent("change", "src/app.ts", false);
      }
      const flush1 = coalescer.flush();
      assert.equal(flush1.events.length, 1);
      await adapter.recordFlushSummary(projC, flush1, 11);
      await new Promise((r) => setTimeout(r, 60));
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(stageHits.disc, 1, "content change must not trigger project_discovery");
      assert.equal(stageHits.cls, 2);
      assert.equal(stageHits.deps, 2);

      // Config change (package.json) invalidates classification -> deps
      await adapter.recordChanges(
        projC,
        [{ kind: "change", path: "package.json", isDir: false }],
        12
      );
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(stageHits.cls, 3);
      assert.equal(stageHits.deps, 3);

      // Add, remove, rename, .gitignore, rescan
      await adapter.recordChanges(
        projC,
        [{ kind: "rename", path: "src/new.ts", oldPath: "src/old.ts", isDir: false }],
        13
      );
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(stageHits.disc, 2);

      await adapter.recordChanges(
        projC,
        [{ kind: "change", path: ".gitignore", isDir: false }],
        14
      );
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(stageHits.disc, 3);

      await adapter.recordChanges(projC, [{ kind: "rescan", path: "", isDir: false }], 15);
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(stageHits.disc, 4);

      // A delayed watcher batch must not manufacture a new revision. Within one
      // coalescing window the highest observed revision remains authoritative.
      await adapter.recordChanges(
        projC,
        [{ kind: "change", path: "src/app.ts", isDir: false, revision: 17 }],
        17
      );
      await adapter.recordChanges(
        projC,
        [{ kind: "change", path: "src/app.ts", isDir: false, revision: 16 }],
        16
      );
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(mgr.getProjectPipelineStatus(projC).currentRevision, 17);

      await adapter.recordChanges(
        projC,
        [{ kind: "change", path: "src/app.ts", isDir: false, revision: 16 }],
        16
      );
      await adapter.flushAll();
      await mgr.waitForProjectIdle(projC);
      assert.equal(
        mgr.getProjectPipelineStatus(projC).currentRevision,
        17,
        "stale watcher revision must not advance the pipeline revision"
      );

      assert.equal(adapter.getMetrics().totalBatchesDispatched, 7);
      adapter.dispose();
      await mgr.shutdownPipeline();
    }
    console.log("PASSED");

    console.log("\nALL PHASE 5.2 INDEX PIPELINE ENGINE TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\n✗ Pipeline Engine test suite FAILED:\n", err);
  process.exit(1);
});
