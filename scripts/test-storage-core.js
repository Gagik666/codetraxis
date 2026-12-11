#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.1: Rust Index Storage Core Integration & Crash Recovery Suite
 *
 * Tests:
 *  - Section 10: Project Inventory integration (197 discovered project files, deduplication,
 *                metadata preservation, rename, delete, reopen isolation).
 *  - Section 11: Lifecycle, atomic rollback, multi-project isolation, path safety,
 *                WAL checkpoint, integrity_check, FTS5 runtime check, and forced SIGKILL crash recovery.
 *  - Event loop safety: verifies async NAPI tasks do not block Node.js timers.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const core = require("../server/dist/native/codetraxisCore");

// ── Child Crash Worker Mode ───────────────────────────────────────────────────
if (process.argv.includes("--child-crash-worker")) {
  (async () => {
    const idx = process.argv.indexOf("--child-crash-worker");
    const projectRoot = process.argv[idx + 1];
    const dataDir = process.argv[idx + 2];

    await core.openProjectStorage(projectRoot, { dataDir });

    const makeBatch = (batchId, count) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const rel = `crash/batch_${batchId}/file_${i}.ts`;
        out.push({
          relativePath: rel,
          fileName: `file_${i}.ts`,
          parentDir: `crash/batch_${batchId}`,
          extension: "ts",
          entryType: "file",
          sizeBytes: 128 + i,
          modifiedMs: 1700000000000 + batchId,
          contentHash: `h_${batchId}_${i}`,
          lastObservedRevision: batchId,
        });
      }
      return out;
    };

    // Commit two baseline batches of 100 files (= 200 files guaranteed committed)
    await core.upsertFilesBatch(projectRoot, makeBatch(1, 100));
    await core.upsertFilesBatch(projectRoot, makeBatch(2, 100));
    process.stdout.write("COMMITTED_200\n");

    // Keep writing 100-row atomic batches until SIGKILL arrives
    let b = 3;
    while (b < 2000) {
      await core.upsertFilesBatch(projectRoot, makeBatch(b, 100));
      b++;
    }
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  runSuite().catch((err) => {
    console.error("\n✗ Storage Core test suite FAILED:\n", err);
    process.exit(1);
  });
}

function loadDiscoveryFiles(inventoryPath) {
  if (inventoryPath && fs.existsSync(inventoryPath)) {
    const raw = JSON.parse(fs.readFileSync(inventoryPath, "utf8"));
    const rows = [];
    for (const [category, items] of Object.entries(raw.filesByCategory || {})) {
      for (const item of items) {
        const relPath = item.path;
        const parsed = path.posix.parse(relPath);
        rows.push({
          relativePath: relPath,
          fileName: parsed.base,
          parentDir: parsed.dir,
          extension: parsed.ext ? parsed.ext.slice(1).toLowerCase() : "",
          entryType: "file",
          sizeBytes: Number(item.size || 0),
          modifiedMs: 1731740000000,
          contentHash: `inv_${category}_${rows.length}`,
          lastObservedRevision: 1,
        });
      }
    }
    if (rows.length > 0) {
      return { source: inventoryPath, files: rows };
    }
  }

  // Fallback self-contained fixture if run without Phase 5.0 inventory artifact
  const fallback = [];
  for (let i = 0; i < 197; i++) {
    const ext = i % 3 === 0 ? "ts" : i % 3 === 1 ? "tsx" : "rs";
    const dir = `src/mod_${Math.floor(i / 20)}`;
    const fileName = `item_${i}.${ext}`;
    fallback.push({
      relativePath: `${dir}/${fileName}`,
      fileName,
      parentDir: dir,
      extension: ext,
      entryType: "file",
      sizeBytes: 256 + i * 17,
      modifiedMs: 1731740000000,
      contentHash: `fallback_${i}`,
      lastObservedRevision: 1,
    });
  }
  return { source: "built-in-197-fixture", files: fallback };
}

function parseInventoryArg() {
  const argIdx = process.argv.indexOf("--inventory");
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    return process.argv[argIdx + 1];
  }
  return process.env.CODETRAXIS_INVENTORY_PATH || null;
}

async function runSuite() {
  console.log("=== CodeTraxis Phase 5.1 Storage Core Integration & Crash Recovery Suite ===\n");
  assert.equal(core.isCoreAvailable(), true, "Rust core must be available");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis_p51_suite_"));
  const dataDir = path.join(tempRoot, "appdata");
  const projectA = path.join(tempRoot, "proj_a");
  const projectB = path.join(tempRoot, "proj_b");
  const projectCrash = path.join(tempRoot, "proj_crash");

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  fs.mkdirSync(projectCrash, { recursive: true });

  // Place real user file in projectA to prove storage operations never modify/delete target files
  const userKeepFile = path.join(projectA, "user_source.ts");
  fs.writeFileSync(userKeepFile, "export const original = 42;\n");

  try {
    // 1. Path safety: reject placing DB inside target project root
    process.stdout.write("• Testing: Path containment & watcher isolation guard... ");
    const insideDir = path.join(projectA, ".codetraxis");
    fs.mkdirSync(insideDir, { recursive: true });
    await assert.rejects(
      () => core.openProjectStorage(projectA, { dataDir: insideDir }),
      /Unsafe storage database path|cannot reside inside|cannot be located inside/i
    );
    console.log("PASSED");

    // 2. Open Project A + verify WAL / FTS5 / Schema v1 / DB outside project root
    process.stdout.write("• Testing: New database initialization & schema/FTS5 verification... ");
    const infoA = await core.openProjectStorage(projectA, {
      dataDir,
      synchronousMode: "normal",
      cacheMaxEntries: 120,
      cacheMaxBytes: 512 * 1024,
    });
    assert.equal(infoA.reopened, false);
    assert.equal(infoA.schemaVersion, 12);
    assert.equal(infoA.fts5Available, true);
    assert.equal(infoA.synchronousMode, "normal");
    assert.equal(path.dirname(path.dirname(path.dirname(infoA.dbPath))), dataDir);
    assert.equal(infoA.dbPath.startsWith(projectA), false);

    // Idempotent second open while already open
    const infoA2 = await core.openProjectStorage(projectA, { dataDir });
    assert.equal(infoA2.reopened, true);
    assert.equal(infoA2.projectId, infoA.projectId);
    console.log(`PASSED (${infoA.sqliteVersion})`);

    // 3. Initial project inventory import
    const { source, files: inventoryFiles } = loadDiscoveryFiles(parseInventoryArg());
    process.stdout.write(
      `• Testing: Inventory batch import (${inventoryFiles.length} files from ${path.basename(source)})... `
    );
    const up1 = await core.upsertFilesBatch(projectA, inventoryFiles);
    assert.equal(up1.inserted, inventoryFiles.length);
    assert.equal(up1.updated, 0);
    assert.equal(up1.unchanged, 0);

    // Duplicate re-insert => 100% unchanged no-op, zero duplicates
    const upDup = await core.upsertFilesBatch(projectA, inventoryFiles);
    assert.equal(upDup.inserted, 0);
    assert.equal(upDup.updated, 0);
    assert.equal(upDup.unchanged, inventoryFiles.length);

    const statsAfterInv = await core.getStorageStats(projectA);
    assert.equal(statsAfterInv.fileCount, inventoryFiles.length);
    console.log("PASSED");

    // 4. Verify sample metadata, directory/extension indexes, cache hit/miss, rename, delete
    process.stdout.write("• Testing: Lookups, RAM cache invalidation, rename & delete... ");
    const sample = inventoryFiles[0];
    const missLookup = await core.getFileByPath(projectA, sample.relativePath);
    assert.ok(missLookup);
    assert.equal(missLookup.sizeBytes, sample.sizeBytes);
    assert.equal(missLookup.extension, sample.extension);

    const hitBatch = await core.getFilesByPaths(projectA, [sample.relativePath, "does/not/exist.ts"]);
    assert.equal(hitBatch.records.length, 1);
    assert.equal(hitBatch.cacheHits, 1);
    assert.equal(hitBatch.dbHits, 0);
    assert.deepEqual(hitBatch.missingPaths, ["does/not/exist.ts"]);

    // Update invalidates cache immediately (no stale record returned)
    const updatedSize = sample.sizeBytes + 777;
    const upOne = await core.upsertFilesBatch(projectA, [
      { ...sample, sizeBytes: updatedSize, lastObservedRevision: 2 },
    ]);
    assert.equal(upOne.updated, 1);
    const afterUpdate = await core.getFileByPath(projectA, sample.relativePath);
    assert.equal(afterUpdate.sizeBytes, updatedSize);
    assert.equal(afterUpdate.fileId, missLookup.fileId);

    // Rename preserves fileId and clears old cache entry
    const renamedPath = "moved_for_test/renamed_entry.ts";
    const moved = await core.renameStoredFile(
      projectA,
      sample.relativePath,
      renamedPath,
      "renamed_entry.ts",
      "moved_for_test",
      ".TS",
      3
    );
    assert.ok(moved);
    assert.equal(moved.fileId, missLookup.fileId);
    assert.equal(moved.extension, "ts");
    assert.equal(await core.getFileByPath(projectA, sample.relativePath), null);

    const byDir = await core.getFilesByDirectory(projectA, "moved_for_test");
    assert.equal(byDir.length, 1);
    assert.equal(byDir[0].relativePath, renamedPath);

    const byExt = await core.getFilesByExtension(projectA, ".ts");
    assert.ok(byExt.some((r) => r.relativePath === renamedPath));

    // Delete removes stale entry cleanly
    const delRes = await core.deleteFilesBatch(projectA, [renamedPath, "ghost/missing.ts"]);
    assert.equal(delRes.deleted, 1);
    assert.equal(delRes.notFound, 1);
    assert.equal(await core.getFileByPath(projectA, renamedPath), null);
    console.log("PASSED");

    // 5. Failed batch atomic rollback + input validation
    process.stdout.write("• Testing: Atomic transaction rollback on invalid batch item... ");
    const beforeCount = (await core.getStorageStats(projectA)).fileCount;
    await assert.rejects(
      () =>
        core.upsertFilesBatch(projectA, [
          {
            relativePath: "rollback/valid_before_bad.ts",
            fileName: "valid_before_bad.ts",
            parentDir: "rollback",
            extension: "ts",
            entryType: "file",
            sizeBytes: 100,
            modifiedMs: Date.now(),
            contentHash: null,
            lastObservedRevision: 4,
          },
          {
            relativePath: "../escape.ts",
            fileName: "escape.ts",
            parentDir: "..",
            extension: "ts",
            entryType: "file",
            sizeBytes: 100,
            modifiedMs: Date.now(),
            contentHash: null,
            lastObservedRevision: 4,
          },
        ]),
      /Invalid relative file path/i
    );
    assert.equal(await core.getFileByPath(projectA, "rollback/valid_before_bad.ts"), null);
    assert.equal((await core.getStorageStats(projectA)).fileCount, beforeCount);
    console.log("PASSED");

    // 6. Stage state & multi-project isolation
    process.stdout.write("• Testing: Stage state persistence & multi-project isolation... ");
    const stageRec = await core.updateStageState(projectA, {
      stageId: "discovery",
      stageVersion: 1,
      inputRevision: 1,
      outputRevision: 1,
      status: "completed",
      startedAtMs: 1000,
      completedAtMs: 1016,
      errorInfo: null,
      invalidationReason: null,
    });
    assert.equal(stageRec.status, "completed");
    assert.equal((await core.getStageState(projectA, "discovery")).outputRevision, 1);
    assert.equal((await core.listStageStates(projectA)).length, 1);

    const infoB = await core.openProjectStorage(projectB, { dataDir });
    assert.notEqual(infoB.projectId, infoA.projectId);
    assert.equal((await core.getStorageStats(projectB)).fileCount, 0);
    assert.equal((await core.listStageStates(projectB)).length, 0);

    // Closing A must leave B unaffected
    assert.equal(await core.closeProjectStorage(projectA), true);
    await assert.rejects(() => core.getStorageStats(projectA), /not currently open/i);
    const upB = await core.upsertFilesBatch(projectB, [
      {
        relativePath: "b/index.ts",
        fileName: "index.ts",
        parentDir: "b",
        extension: "ts",
        entryType: "file",
        sizeBytes: 64,
        modifiedMs: Date.now(),
        contentHash: "b1",
        lastObservedRevision: 1,
      },
    ]);
    assert.equal(upB.inserted, 1);
    console.log("PASSED");

    // 7. Reopen existing DB & verify persistence + integrity + WAL checkpoint
    process.stdout.write("• Testing: Reopen persistence, integrity check & WAL checkpoint... ");
    const reopenedA = await core.openProjectStorage(projectA, { dataDir });
    assert.equal(reopenedA.reopened, true);
    const verifyA = await core.verifyProjectStorage(projectA);
    assert.equal(verifyA.ok, true);
    assert.equal(verifyA.integrityCheck.toLowerCase(), "ok");
    assert.equal(verifyA.journalMode.toLowerCase(), "wal");
    assert.equal(verifyA.fts5Available, true);

    const cpA = await core.checkpointProjectStorage(projectA, "truncate");
    assert.equal(cpA.busy, 0);
    assert.equal(cpA.walBytesAfter, 0);
    console.log("PASSED");

    // 8. Event-loop non-blocking verification (Node timer ticks fire during batched NAPI write)
    process.stdout.write("• Testing: Node.js event loop stays responsive during NAPI AsyncTask... ");
    let timerTicks = 0;
    const ticker = setInterval(() => {
      timerTicks++;
    }, 2);
    const synthetic = [];
    for (let i = 0; i < 4000; i++) {
      synthetic.push({
        relativePath: `perf/dir_${i % 20}/file_${i}.ts`,
        fileName: `file_${i}.ts`,
        parentDir: `perf/dir_${i % 20}`,
        extension: "ts",
        entryType: "file",
        sizeBytes: 512,
        modifiedMs: 1731740000000,
        contentHash: `hash_${i}`,
        lastObservedRevision: 10,
      });
    }
    const batchPromise = core.upsertFilesBatch(projectA, synthetic);
    await new Promise((r) => setTimeout(r, 1));
    await batchPromise;
    clearInterval(ticker);
    assert.ok(timerTicks >= 1, `Expected event loop timer ticks >= 1, got ${timerTicks}`);
    console.log(`PASSED (ticks=${timerTicks})`);

    // 9. Remove Project A index safely without deleting source files or touching Project B
    process.stdout.write("• Testing: Remove Project A index leaves source files & Project B safe... ");
    const rmA = await core.removeProjectStorage(projectA, dataDir);
    assert.equal(rmA.removed, true);
    assert.equal(fs.existsSync(userKeepFile), true, "User source file must never be deleted");
    assert.equal((await core.getStorageStats(projectB)).fileCount, 1);
    assert.equal(await core.closeAllProjectStorages(), 1);
    console.log("PASSED");

    // 10. Forced SIGKILL crash recovery test in separate child process
    process.stdout.write("• Testing: Forced process termination (SIGKILL) recovery & atomicity... ");
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [__filename, "--child-crash-worker", projectCrash, dataDir],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      let killed = false;
      let errBuf = "";
      child.stderr.on("data", (d) => {
        errBuf += d.toString();
      });
      child.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        if (!killed && text.includes("COMMITTED_200")) {
          // Let child actively churn more committed/in-flight transactions before hard SIGKILL
          setTimeout(() => {
            if (!killed) {
              killed = true;
              try {
                process.kill(child.pid, "SIGKILL");
              } catch (_) {}
            }
          }, 30);
        }
      });

      child.on("exit", (code, signal) => {
        if (!killed && code !== 0) {
          reject(new Error(`Crash child exited unexpectedly (${code}, ${signal}): ${errBuf}`));
          return;
        }
        resolve();
      });
    });

    const recovered = await core.openProjectStorage(projectCrash, { dataDir });
    assert.equal(recovered.reopened, true);
    const verifyCrash = await core.verifyProjectStorage(projectCrash);
    assert.equal(verifyCrash.ok, true, "Recovered DB failed PRAGMA integrity_check");
    assert.equal(verifyCrash.integrityCheck.toLowerCase(), "ok");

    const crashStats = await core.getStorageStats(projectCrash);
    assert.ok(
      crashStats.fileCount >= 200,
      `Expected >= 200 committed rows after crash, got ${crashStats.fileCount}`
    );
    assert.equal(
      crashStats.fileCount % 100,
      0,
      `Atomic 100-row batches violated after SIGKILL crash: count=${crashStats.fileCount}`
    );

    const cpCrash = await core.checkpointProjectStorage(projectCrash, "truncate");
    assert.equal(cpCrash.busy, 0);
    await core.closeAllProjectStorages();
    console.log(
      `PASSED (recovered ${crashStats.fileCount} rows cleanly in atomic batches, integrity=ok)`
    );

    console.log("\nALL STORAGE CORE INTEGRATION & CRASH RECOVERY TESTS PASSED!");
  } finally {
    try {
      await core.closeAllProjectStorages();
    } catch (_) {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
