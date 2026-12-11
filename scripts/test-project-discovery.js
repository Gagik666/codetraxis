#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.3: Project Discovery Stage Verification Suite
 *
 * Tests real ProjectDiscoveryStage + Rust scanner + SQLite Storage Core v2 + Watcher/Lifecycle:
 *  - Section 8 audits (registry, over-budget rejection, cancellation, pause safety, close cleanup)
 *  - Initial discovery (empty, nested, extensions, .gitignore, external symlinks, large batching)
 *  - Incremental discovery (add, change, unlink, rename, dir rename/delete, .gitignore edit, bursts, rescan)
 *  - Initial scan race condition (file created concurrently during openProject)
 *  - Restart reuse, interrupted recovery, multi-project isolation
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  ProjectLifecycleController,
  WatcherInvalidationAdapter,
  createProjectDiscoveryStage,
  PROJECT_DISCOVERY_STAGE_ID,
  ResourceBudgetError,
} = require("../server/dist/utils/indexer");

function writeProjectFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function runTests() {
  console.log("=== CodeTraxis Phase 5.3 Project Discovery Verification Suite ===\n");
  assert.equal(core.isCoreAvailable(), true, "Rust core required");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ct_p53_test_"));
  const dataDir = path.join(tempRoot, "appdata");
  const projEmpty = path.join(tempRoot, "proj_empty");
  const projReal = path.join(tempRoot, "proj_real");
  const projOutside = path.join(tempRoot, "outside_dir");
  const projLarge = path.join(tempRoot, "proj_large");
  const projIsoB = path.join(tempRoot, "proj_iso_b");
  const projLive = path.join(tempRoot, "proj_live_lifecycle");
  const projRestart = path.join(tempRoot, "proj_restart_reconcile");
  const projPartial = path.join(tempRoot, "proj_partial_scan");

  for (const d of [dataDir, projEmpty, projReal, projOutside, projLarge, projIsoB, projLive, projRestart, projPartial]) {
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    // ── 1. Section 8 Audit: Over-budget stage rejection (no infinite queue hang) ─
    process.stdout.write("• Testing: Section 8 audit — over-budget stage cannot get stuck queued... ");
    {
      const mgr = new IndexPipelineManager({
        dataDir,
        resourceConfig: { maxMemoryBudgetBytes: 4 * 1024 * 1024 },
      });
      mgr.registerStage({
        id: "huge-stage",
        version: 1,
        dependencies: [],
        priority: 50,
        resourceProfile: {
          workloadKind: "cpu",
          estimatedMemoryBytes: 32 * 1024 * 1024,
        },
        execute: async () => ({ outputRevision: 1 }),
      });

      await assert.rejects(
        () => mgr.startProjectIndexing(projEmpty, { autoSchedule: true }),
        ResourceBudgetError
      );
      const st = mgr.getProjectPipelineStatus(projEmpty);
      assert.equal(st.stages["huge-stage"].status, "failed");
      assert.equal(mgr.getGlobalDiagnostics().queuedStageCount, 0);
      await mgr.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 2. Empty project initial discovery ─────────────────────────────────────
    process.stdout.write("• Testing: Empty project initial discovery... ");
    {
      const mgr = new IndexPipelineManager({ dataDir });
      mgr.registerStage(createProjectDiscoveryStage());
      await mgr.startProjectIndexing(projEmpty, { revision: 1 });
      const st = await mgr.waitForProjectIdle(projEmpty);
      assert.equal(st.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");
      const dbStats = await core.getStorageStats(projEmpty);
      assert.equal(dbStats.fileCount, 0);
      await mgr.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 3. Initial discovery with nested dirs, extensions, gitignore & symlinks ─
    process.stdout.write("• Testing: Nested dirs, extensions, .gitignore, external symlinks & SQLite parity... ");
    writeProjectFile(projReal, ".gitignore", "*.log\ndist/\nignored_secret.txt\n");
    writeProjectFile(projReal, "src/app.tsx", "export const App = () => null;\n");
    writeProjectFile(projReal, "src/utils/math.ts", "export const add = (a: number, b: number) => a + b;\n");
    writeProjectFile(projReal, "README.md", "# Test Project\n");
    writeProjectFile(projReal, "node_modules/pkg/index.js", "module.exports = {};\n");
    writeProjectFile(projReal, ".git/HEAD", "ref: refs/heads/master\n");
    writeProjectFile(projReal, ".DS_Store", "junk\n");
    writeProjectFile(projReal, "dist/bundle.js", "console.log(1);\n");
    writeProjectFile(projReal, "debug.log", "ignored log\n");
    writeProjectFile(projReal, "ignored_secret.txt", "do not index\n");
    writeProjectFile(projOutside, "secret_outside.txt", "outside root secret\n");

    // Create symlink inside projReal pointing outside project root
    fs.symlinkSync(
      path.join(projOutside, "secret_outside.txt"),
      path.join(projReal, "src/escape_link.txt")
    );

    const scanRef = await core.scanProject(projReal, { respectGitignore: true, includeEntries: true });
    const expectedCount = scanRef.entries.length;
    assert.ok(expectedCount >= 5);

    {
      const mgr = new IndexPipelineManager({ dataDir });
      mgr.registerStage(createProjectDiscoveryStage());
      await mgr.startProjectIndexing(projReal, { revision: 1 });
      const status = await mgr.waitForProjectIdle(projReal);
      assert.equal(status.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");

      const stats = await core.getStorageStats(projReal);
      assert.equal(stats.fileCount, expectedCount);
      assert.equal(stats.dbPath.startsWith(projReal), false, "DB must stay outside target project");

      assert.ok(await core.getFileByPath(projReal, "src/app.tsx"));
      assert.ok(await core.getFileByPath(projReal, "src/utils/math.ts"));
      assert.equal((await core.getFileByPath(projReal, "src/utils/math.ts")).extension, "ts");
      assert.equal((await core.getFileByPath(projReal, "src")).entryType, "folder");

      // Ignored & external symlink entries must NOT exist in SQLite
      assert.equal(await core.getFileByPath(projReal, "node_modules/pkg/index.js"), null);
      assert.equal(await core.getFileByPath(projReal, ".git/HEAD"), null);
      assert.equal(await core.getFileByPath(projReal, "dist/bundle.js"), null);
      assert.equal(await core.getFileByPath(projReal, "debug.log"), null);
      assert.equal(await core.getFileByPath(projReal, "src/escape_link.txt"), null);

      await mgr.shutdownPipeline();

      // Reopen on restart -> stage MUST be reused without re-scanning!
      let executedAfterRestart = false;
      const stageReopen = createProjectDiscoveryStage();
      const origExec = stageReopen.execute;
      stageReopen.execute = async (ctx) => {
        executedAfterRestart = true;
        return origExec(ctx);
      };
      const mgr2 = new IndexPipelineManager({ dataDir });
      mgr2.registerStage(stageReopen);
      await mgr2.startProjectIndexing(projReal);
      await mgr2.waitForProjectIdle(projReal);
      assert.equal(executedAfterRestart, false, "Completed discovery must be reused after restart");
      assert.equal((await core.getStorageStats(projReal)).fileCount, expectedCount);
      await mgr2.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 4. Incremental updates: add, modify, delete, renames, dir ops, .gitignore, rescan ─
    process.stdout.write("• Testing: Incremental discovery (add/change/unlink/rename/dir/.gitignore/ignored/rescan)... ");
    {
      const mgr = new IndexPipelineManager({ dataDir });
      mgr.registerStage(createProjectDiscoveryStage());
      await mgr.startProjectIndexing(projReal);
      await mgr.waitForProjectIdle(projReal);

      // Pause does NOT corrupt running stage check + resume cleanly
      // Add new file
      writeProjectFile(projReal, "src/added.ts", "export const x = 1;\n");
      await mgr.invalidateFromChange(projReal, [{ kind: "add", path: "src/added.ts", revision: 2 }]);
      await mgr.waitForProjectIdle(projReal);
      let meta = JSON.parse(
        mgr.getStageStatus(projReal, PROJECT_DISCOVERY_STAGE_ID).checkpointMeta
      );
      assert.equal(meta.mode, "incremental");
      const addedRow = await core.getFileByPath(projReal, "src/added.ts");
      assert.ok(addedRow);

      // Modify file -> sizeBytes updated
      writeProjectFile(projReal, "src/added.ts", "export const x = 1234567890;\n");
      await mgr.invalidateFromChange(projReal, [{ kind: "change", path: "src/added.ts", revision: 3 }]);
      await mgr.waitForProjectIdle(projReal);
      const updatedRow = await core.getFileByPath(projReal, "src/added.ts");
      assert.equal(updatedRow.fileId, addedRow.fileId);
      assert.ok(updatedRow.sizeBytes > addedRow.sizeBytes);

      // Ignored event (dist/new.js) -> should NOT re-run discovery
      await mgr.invalidateFromChange(projReal, [{ kind: "add", path: "dist/new.js", revision: 4 }]);
      await mgr.waitForProjectIdle(projReal);
      assert.equal(mgr.getStageStatus(projReal, PROJECT_DISCOVERY_STAGE_ID).outputRevision, 3);

      // Rename file preserving fileId
      fs.renameSync(path.join(projReal, "src/added.ts"), path.join(projReal, "src/renamed.ts"));
      await mgr.invalidateFromChange(projReal, [
        { kind: "rename", path: "src/renamed.ts", oldPath: "src/added.ts", revision: 5 },
      ]);
      await mgr.waitForProjectIdle(projReal);
      const renamedRow = await core.getFileByPath(projReal, "src/renamed.ts");
      assert.ok(renamedRow);
      assert.equal(renamedRow.fileId, addedRow.fileId);
      assert.equal(await core.getFileByPath(projReal, "src/added.ts"), null);

      // Directory add + subtree discovery + directory rename + directory delete
      writeProjectFile(projReal, "src/feature/a.ts", "export const a = 1;\n");
      writeProjectFile(projReal, "src/feature/nested/b.ts", "export const b = 2;\n");
      await mgr.invalidateFromChange(projReal, [
        { kind: "addDir", path: "src/feature", isDir: true, revision: 6 },
      ]);
      await mgr.waitForProjectIdle(projReal);
      assert.ok(await core.getFileByPath(projReal, "src/feature/nested/b.ts"));

      fs.renameSync(path.join(projReal, "src/feature"), path.join(projReal, "src/feature_moved"));
      await mgr.invalidateFromChange(projReal, [
        {
          kind: "rename",
          path: "src/feature_moved",
          oldPath: "src/feature",
          isDir: true,
          revision: 7,
        },
      ]);
      await mgr.waitForProjectIdle(projReal);
      assert.equal(await core.getFileByPath(projReal, "src/feature/nested/b.ts"), null);
      assert.ok(await core.getFileByPath(projReal, "src/feature_moved/nested/b.ts"));

      fs.rmSync(path.join(projReal, "src/feature_moved"), { recursive: true, force: true });
      await mgr.invalidateFromChange(projReal, [
        { kind: "unlinkDir", path: "src/feature_moved", isDir: true, revision: 8 },
      ]);
      await mgr.waitForProjectIdle(projReal);
      assert.equal(await core.getFileByPath(projReal, "src/feature_moved/nested/b.ts"), null);

      // Delete renamed file
      fs.unlinkSync(path.join(projReal, "src/renamed.ts"));
      await mgr.invalidateFromChange(projReal, [{ kind: "unlink", path: "src/renamed.ts", revision: 9 }]);
      await mgr.waitForProjectIdle(projReal);
      assert.equal(await core.getFileByPath(projReal, "src/renamed.ts"), null);

      // Modify .gitignore -> triggers full rescan and prunes newly ignored files!
      writeProjectFile(projReal, "temp_file.tmp", "will be ignored soon");
      await mgr.invalidateFromChange(projReal, [{ kind: "add", path: "temp_file.tmp", revision: 10 }]);
      await mgr.waitForProjectIdle(projReal);
      assert.ok(await core.getFileByPath(projReal, "temp_file.tmp"));

      writeProjectFile(projReal, ".gitignore", "*.log\ndist/\nignored_secret.txt\n*.tmp\n");
      await mgr.invalidateFromChange(projReal, [{ kind: "change", path: ".gitignore", revision: 11 }]);
      await mgr.waitForProjectIdle(projReal);
      meta = JSON.parse(
        mgr.getStageStatus(projReal, PROJECT_DISCOVERY_STAGE_ID).checkpointMeta
      );
      assert.equal(meta.mode, "full_scan");
      assert.equal(await core.getFileByPath(projReal, "temp_file.tmp"), null);

      // Duplicate & rescan events
      await mgr.invalidateFromChange(projReal, [
        { kind: "change", path: "src/app.tsx", revision: 12 },
        { kind: "change", path: "src/app.tsx", revision: 12 },
      ]);
      await mgr.waitForProjectIdle(projReal);
      await mgr.invalidateFromChange(projReal, [{ kind: "rescan", path: "", revision: 13 }]);
      await mgr.waitForProjectIdle(projReal);
      assert.equal(mgr.getStageStatus(projReal, PROJECT_DISCOVERY_STAGE_ID).status, "completed");

      await mgr.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 5. Large project inventory (> maxBatchSize) & burst escalation + pause/cancel ─
    process.stdout.write("• Testing: Large project (2,500 files), burst > scope limit, pause & crash recovery... ");
    {
      for (let i = 0; i < 2500; i++) {
        writeProjectFile(
          projLarge,
          `pkg/m_${Math.floor(i / 50)}/f_${i}.ts`,
          `export const v${i} = ${i};\n`
        );
      }

      const mgr = new IndexPipelineManager({ dataDir });
      mgr.registerStage(createProjectDiscoveryStage());
      await mgr.startProjectIndexing(projLarge, { revision: 1 });
      const st = await mgr.waitForProjectIdle(projLarge, 15_000);
      assert.equal(st.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");

      const scanLarge = await core.scanProject(projLarge, { includeEntries: true });
      const dbStats = await core.getStorageStats(projLarge);
      assert.equal(dbStats.fileCount, scanLarge.entries.length);

      // Pause does not corrupt an active/running stage: start burst, pause, verify clean completion
      const adapter = new WatcherInvalidationAdapter(mgr, { coalesceMs: 10, autoSchedule: true });
      const burst = [];
      for (let i = 0; i < 120; i++) {
        burst.push({ kind: "change", path: `pkg/m_0/f_${i % 50}.ts`, revision: 2 });
      }
      await adapter.recordChanges(projLarge, burst, 2);
      await adapter.flushAll();
      mgr.pauseProjectIndexing(projLarge);
      await mgr.waitForProjectIdle(projLarge);
      mgr.resumeProjectIndexing(projLarge);
      await mgr.waitForProjectIdle(projLarge);
      assert.equal(
        mgr.getStageStatus(projLarge, PROJECT_DISCOVERY_STAGE_ID).status,
        "completed"
      );

      // Isolate second project cleanly
      writeProjectFile(projIsoB, "only_b.ts", "export const b = 1;\n");
      await mgr.startProjectIndexing(projIsoB, { revision: 1 });
      await mgr.waitForProjectIdle(projIsoB);
      assert.equal(await core.getFileByPath(projIsoB, "pkg/m_0/f_0.ts"), null);
      assert.ok(await core.getFileByPath(projIsoB, "only_b.ts"));
      await mgr.shutdownPipeline();

      // Simulate interrupted crash leaving project-discovery in status='running'
      await core.openProjectStorage(projIsoB, { dataDir });
      const oldState = await core.getStageState(projIsoB, PROJECT_DISCOVERY_STAGE_ID);
      await core.updateStageState(projIsoB, {
        stageId: PROJECT_DISCOVERY_STAGE_ID,
        stageVersion: oldState.stageVersion,
        inputRevision: oldState.inputRevision,
        inputFingerprint: oldState.inputFingerprint,
        outputRevision: 0,
        status: "running",
        startedAtMs: Date.now() - 2000,
        retryCount: 0,
      });
      await core.closeProjectStorage(projIsoB);

      const mgrRec = new IndexPipelineManager({ dataDir });
      mgrRec.registerStage(createProjectDiscoveryStage());
      await mgrRec.startProjectIndexing(projIsoB);
      await mgrRec.waitForProjectIdle(projIsoB);
      assert.equal(
        mgrRec.getStageStatus(projIsoB, PROJECT_DISCOVERY_STAGE_ID).status,
        "completed"
      );
      assert.equal((await core.getStorageStats(projIsoB)).fileCount, 1);
      await mgrRec.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 6. Production LifecycleController + Live Watcher + Initial Scan Race ─
    process.stdout.write("• Testing: ProjectLifecycleController live watcher & initial scan race recovery... ");
    {
      writeProjectFile(projLive, "src/initial.ts", "export const init = true;\n");
      const lifecycle = new ProjectLifecycleController();

      // Open project and concurrently write a new file right during initial scan/startup
      const handle = await lifecycle.openProject(projLive, undefined, {
        dataDir,
        debounceMs: 50,
      });

      writeProjectFile(projLive, "src/raced_during_startup.ts", "export const raced = 1;\n");
      await handle.startupPromise;

      // Give watcher debounce (50ms) + adapter coalesce (100ms) time to settle cleanly
      await new Promise((r) => setTimeout(r, 400));
      await lifecycle.watcherAdapter.flushProject(handle.canonicalRoot);
      await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);

      assert.ok(await core.getFileByPath(handle.canonicalRoot, "src/initial.ts"));
      assert.ok(
        await core.getFileByPath(handle.canonicalRoot, "src/raced_during_startup.ts"),
        "File written concurrently during initial discovery must not be lost"
      );

      // Post-startup live file edit detected automatically by Rust watcher -> incremental discovery
      writeProjectFile(projLive, "src/live_added.ts", "export const live = 2;\n");
      await new Promise((r) => setTimeout(r, 450));
      await lifecycle.watcherAdapter.flushProject(handle.canonicalRoot);
      await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
      assert.ok(await core.getFileByPath(handle.canonicalRoot, "src/live_added.ts"));

      await handle.close();
      await lifecycle.shutdown();
    }
    console.log("PASSED");

    // ── 7. Offline restart reconciliation and unchanged reuse ─────────────────
    process.stdout.write("• Testing: Offline same-metadata modify/add/delete reconciliation and no-change reuse... ");
    {
      writeProjectFile(projRestart, "src/modified.ts", "export const alpha = 1;\n");
      writeProjectFile(projRestart, "src/deleted.ts", "export const removed = true;\n");

      const first = new ProjectLifecycleController({ dataDir });
      const firstHandle = await first.openProject(projRestart, undefined, { dataDir });
      await firstHandle.startupPromise;
      await first.pipelineManager.waitForProjectIdle(firstHandle.canonicalRoot);
      const beforeModified = await core.getFileByPath(
        firstHandle.canonicalRoot,
        "src/modified.ts"
      );
      assert.ok(beforeModified?.contentHash, "Initial discovery must persist a content hash");
      assert.equal(
        (await core.findSymbolsByName(firstHandle.canonicalRoot, { name: "alpha", exact: true }))
          .length,
        1
      );
      await firstHandle.close();
      await first.shutdown();

      const modifiedPath = path.join(projRestart, "src/modified.ts");
      const originalStat = fs.statSync(modifiedPath);
      writeProjectFile(projRestart, "src/modified.ts", "export const bravo = 2;\n");
      fs.utimesSync(modifiedPath, originalStat.atime, originalStat.mtime);
      const restoredStat = fs.statSync(modifiedPath);
      assert.equal(restoredStat.size, originalStat.size, "Fixture must preserve file size");
      assert.equal(
        Math.round(restoredStat.mtimeMs),
        Math.round(originalStat.mtimeMs),
        "Fixture must restore file mtime"
      );
      writeProjectFile(projRestart, "src/added.ts", "export const added = true;\n");
      fs.unlinkSync(path.join(projRestart, "src/deleted.ts"));

      const second = new ProjectLifecycleController({ dataDir });
      const secondHandle = await second.openProject(projRestart, undefined, { dataDir });
      await secondHandle.startupPromise;
      await second.pipelineManager.waitForProjectIdle(secondHandle.canonicalRoot);

      const modified = await core.getFileByPath(secondHandle.canonicalRoot, "src/modified.ts");
      const added = await core.getFileByPath(secondHandle.canonicalRoot, "src/added.ts");
      const deleted = await core.getFileByPath(secondHandle.canonicalRoot, "src/deleted.ts");
      assert.ok(modified);
      assert.notEqual(
        modified.contentHash,
        beforeModified.contentHash,
        "Same-size/same-mtime offline edit must update the persisted content hash"
      );
      assert.ok(added);
      assert.equal(deleted, null);
      assert.equal(
        (await core.findSymbolsByName(secondHandle.canonicalRoot, { name: "alpha", exact: true }))
          .length,
        0,
        "Stale symbols from offline content must be removed"
      );
      assert.equal(
        (await core.findSymbolsByName(secondHandle.canonicalRoot, { name: "bravo", exact: true }))
          .length,
        1,
        "Current symbols from offline content must be indexed"
      );
      const reconciledState = await core.getStageState(
        secondHandle.canonicalRoot,
        PROJECT_DISCOVERY_STAGE_ID
      );
      await secondHandle.close();
      await second.shutdown();

      const third = new ProjectLifecycleController({ dataDir });
      const thirdHandle = await third.openProject(projRestart, undefined, { dataDir });
      await thirdHandle.startupPromise;
      await third.pipelineManager.waitForProjectIdle(thirdHandle.canonicalRoot);
      const reusedState = await core.getStageState(
        thirdHandle.canonicalRoot,
        PROJECT_DISCOVERY_STAGE_ID
      );
      assert.equal(reusedState.completedAtMs, reconciledState.completedAtMs);
      await thirdHandle.close();
      await third.shutdown();
    }
    console.log("PASSED");

    if (process.platform !== "win32") {
      process.stdout.write("• Testing: Partial scan preserves evidence and recovers after access restoration... ");
      writeProjectFile(projPartial, "visible.ts", "export const visible = true;\n");
      writeProjectFile(projPartial, "private/hidden.ts", "export const hidden = true;\n");

      const initial = new ProjectLifecycleController({ dataDir });
      const initialHandle = await initial.openProject(projPartial, undefined, { dataDir });
      await initialHandle.startupPromise;
      await initial.pipelineManager.waitForProjectIdle(initialHandle.canonicalRoot);
      await initialHandle.close();
      await initial.shutdown();

      const privateDir = path.join(projPartial, "private");
      fs.chmodSync(privateDir, 0o000);
      const partial = new ProjectLifecycleController({ dataDir });
      try {
        const partialHandle = await partial.openProject(projPartial, undefined, { dataDir });
        await partialHandle.startupPromise;
        await partial.pipelineManager.waitForProjectIdle(partialHandle.canonicalRoot);
        assert.ok(
          await core.getFileByPath(partialHandle.canonicalRoot, "private/hidden.ts"),
          "Incomplete scan must preserve previously indexed evidence"
        );
        assert.equal(
          partial.pipelineManager.getStageStatus(
            partialHandle.canonicalRoot,
            PROJECT_DISCOVERY_STAGE_ID
          ).status,
          "stale"
        );

        fs.chmodSync(privateDir, 0o700);
        const resync = await partialHandle.watcherHandle.getEngine().performFullResync(
          "permission restored"
        );
        await partial.pipelineManager.invalidateFromChange(
          partialHandle.canonicalRoot,
          [{ kind: "rescan", path: "", isDir: false, revision: resync.revision }],
          { revision: resync.revision, autoSchedule: true }
        );
        await partial.pipelineManager.waitForProjectIdle(partialHandle.canonicalRoot);
        assert.equal(
          partial.pipelineManager.getStageStatus(
            partialHandle.canonicalRoot,
            PROJECT_DISCOVERY_STAGE_ID
          ).status,
          "completed"
        );
        await partialHandle.close();
      } finally {
        fs.chmodSync(privateDir, 0o700);
        await partial.shutdown();
      }
      console.log("PASSED");
    }

    console.log("\nALL PHASE 5.3 PROJECT DISCOVERY TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\n✗ Project Discovery test suite FAILED:\n", err);
  process.exit(1);
});
