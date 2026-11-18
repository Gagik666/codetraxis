#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.1: Storage Core Benchmark Harness (Isolated Subprocess per Scale)
 *
 * Benchmarks actual NAPI-RS AsyncTask production Storage Core (`codetraxisCore.js`)
 * using /usr/bin/time -l on macOS for exact isolated Peak RSS & CPU measurements.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { spawnSync } = require("node:child_process");

const core = require("../server/dist/native/codetraxisCore");

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(4));
}

function summarizeUs(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    count: sorted.length,
    medianUs: Number((percentile(sorted, 50) * 1000).toFixed(2)),
    p95Us: Number((percentile(sorted, 95) * 1000).toFixed(2)),
    p99Us: Number((percentile(sorted, 99) * 1000).toFixed(2)),
  };
}

function generateSyntheticBatch(startIdx, count, revision) {
  const out = new Array(count);
  const exts = ["ts", "tsx", "js", "rs", "json", "css"];
  for (let idx = 0; idx < count; idx++) {
    const i = startIdx + idx;
    const ext = exts[i % exts.length];
    const dir = `src/mod_${Math.floor(i / 25)}`;
    const name = `file_${i}.${ext}`;
    out[idx] = {
      relativePath: `${dir}/${name}`,
      fileName: name,
      parentDir: dir,
      extension: ext,
      entryType: "file",
      sizeBytes: 256 + ((i * 37) % 16384),
      modifiedMs: 1731740000000 + revision,
      contentHash: `h_${i}_${revision}`,
      lastObservedRevision: revision,
    };
  }
  return out;
}

function loadInventoryRows(inventoryPath) {
  if (!inventoryPath || !fs.existsSync(inventoryPath)) {
    return generateSyntheticBatch(0, 197, 1);
  }
  const raw = JSON.parse(fs.readFileSync(inventoryPath, "utf8"));
  const out = [];
  for (const [category, items] of Object.entries(raw.filesByCategory || {})) {
    for (const item of items) {
      const p = path.posix.parse(item.path);
      out.push({
        relativePath: item.path,
        fileName: p.base,
        parentDir: p.dir,
        extension: p.ext ? p.ext.slice(1).toLowerCase() : "",
        entryType: "file",
        sizeBytes: Number(item.size || 0),
        modifiedMs: 1731740000000,
        contentHash: `inv_${category}_${out.length}`,
        lastObservedRevision: 1,
      });
    }
  }
  return out;
}

async function runScaleWorker(scaleName, totalRecords, syncMode, batchSize, inventoryPath) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `ct_p51_bench_${scaleName}_`));
  const projectRoot = path.join(baseDir, "project");
  const dataDir = path.join(baseDir, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    await core.openProjectStorage(projectRoot, {
      dataDir,
      synchronousMode: syncMode,
      maxReaders: 4,
      cacheMaxEntries: 2000,
      cacheMaxBytes: 1024 * 1024,
    });

    // Build dataset up to totalRecords
    let allPaths = [];
    let t0 = performance.now();
    if (scaleName === "real") {
      const realRows = loadInventoryRows(inventoryPath);
      allPaths = realRows.map((r) => r.relativePath);
      await core.upsertFilesBatch(projectRoot, realRows);
    } else {
      for (let offset = 0; offset < totalRecords; offset += batchSize) {
        const n = Math.min(batchSize, totalRecords - offset);
        const batch = generateSyntheticBatch(offset, n, 1);
        for (const r of batch) allPaths.push(r.relativePath);
        await core.upsertFilesBatch(projectRoot, batch);
      }
    }
    const insertMs = performance.now() - t0;
    const countActual = allPaths.length;

    // Repeated 1% update validation (re-validating Phase 5.0 0.07 ms with TX commit + NAPI async)
    const update1Count = Math.max(1, Math.floor(countActual * 0.01));
    const updateSample = [];
    for (let i = 0; i < update1Count; i++) {
      const rel = allPaths[i % countActual];
      const p = path.posix.parse(rel);
      updateSample.push({
        relativePath: rel,
        fileName: p.base,
        parentDir: p.dir,
        extension: p.ext ? p.ext.slice(1).toLowerCase() : "",
        entryType: "file",
        sizeBytes: 9000 + i,
        modifiedMs: 1731750000000,
        contentHash: `upd_${i}`,
        lastObservedRevision: 2,
      });
    }

    // Also measure incremental 1% updates repeated 10x across batches (when <= 10k) to capture median/p95
    const updLatenciesMs = [];
    const updRuns = countActual <= 100_000 ? 10 : 3;
    for (let run = 0; run < updRuns; run++) {
      const payload = updateSample.map((item, k) => ({
        ...item,
        sizeBytes: 9000 + run * 100 + k,
        lastObservedRevision: 3 + run,
      }));
      const ts = performance.now();
      for (let off = 0; off < payload.length; off += batchSize) {
        await core.upsertFilesBatch(projectRoot, payload.slice(off, off + batchSize));
      }
      updLatenciesMs.push(performance.now() - ts);
    }

    // Full / re-upsert batch (50% unchanged, 50% updated) for 1k slice
    const upsertSliceSize = Math.min(1000, countActual);
    const upsertSlice = [];
    for (let i = 0; i < upsertSliceSize; i++) {
      const rel = allPaths[i];
      const p = path.posix.parse(rel);
      upsertSlice.push({
        relativePath: rel,
        fileName: p.base,
        parentDir: p.dir,
        extension: p.ext ? p.ext.slice(1).toLowerCase() : "",
        entryType: "file",
        sizeBytes: i % 2 === 0 ? 4444 : 9000 + i,
        modifiedMs: 1731760000000,
        contentHash: `up_${i}`,
        lastObservedRevision: 20,
      });
    }
    const tsUpsert = performance.now();
    await core.upsertFilesBatch(projectRoot, upsertSlice);
    const batchUpsert1kMs = performance.now() - tsUpsert;

    // Delete 1% stale records
    const deleteCount = Math.max(1, Math.min(10_000, Math.floor(countActual * 0.01)));
    const delPaths = allPaths.slice(countActual - deleteCount);
    const tsDel = performance.now();
    await core.deleteFilesBatch(projectRoot, delPaths);
    const deleteStaleMs = performance.now() - tsDel;

    // Single file DB miss lookup (distinct uncached paths so every call hits SQLite WAL reader pool)
    const missIters = Math.min(200, Math.max(50, countActual - deleteCount));
    const dbMissLatencies = [];
    const stride = Math.max(1, Math.floor((countActual - deleteCount) / missIters));
    const missTargetPaths = [];
    for (let i = 0; i < missIters; i++) {
      missTargetPaths.push(allPaths[(i * stride) % (countActual - deleteCount)]);
    }
    // Warm reader pool once cleanly
    await core.getFileByPath(projectRoot, allPaths[0]);
    for (const target of missTargetPaths) {
      // Pick distinct tail range not touched by warm-up
      const ts = performance.now();
      await core.getFileByPath(projectRoot, target);
      dbMissLatencies.push(performance.now() - ts);
    }

    // Re-read first 50 paths repeated -> pure RAM Cache hit
    const hotPaths = missTargetPaths.slice(0, Math.min(50, missTargetPaths.length));
    for (const hp of hotPaths) await core.getFileByPath(projectRoot, hp);
    const cacheHitLatencies = [];
    for (let r = 0; r < 200; r++) {
      const hp = hotPaths[r % hotPaths.length];
      const ts = performance.now();
      await core.getFileByPath(projectRoot, hp);
      cacheHitLatencies.push(performance.now() - ts);
    }

    // Batch file lookup (100 paths) - DB miss then Cache hit
    const batchLookupPaths = allPaths.slice(50, 50 + Math.min(100, countActual - deleteCount - 50));
    const tBatchMiss = performance.now();
    const bl1 = await core.getFilesByPaths(projectRoot, batchLookupPaths);
    const batchLookupMissMs = performance.now() - tBatchMiss;

    const tBatchHit = performance.now();
    const bl2 = await core.getFilesByPaths(projectRoot, batchLookupPaths);
    const batchLookupHitMs = performance.now() - tBatchHit;

    // Concurrent readers during indexing write batches (1 writer + 4 async readers)
    const tConc = performance.now();
    let concWriteCount = 0;
    let concReadCount = 0;
    const concWriter = (async () => {
      for (let b = 0; b < 5; b++) {
        await core.upsertFilesBatch(
          projectRoot,
          generateSyntheticBatch(totalRecords + 10_000 + b * 100, 100, 99 + b)
        );
        concWriteCount += 100;
      }
    })();
    const concReaders = Array.from({ length: 4 }, (_, rIdx) =>
      (async () => {
        for (let iter = 0; iter < 40; iter++) {
          const p = allPaths[(rIdx * 13 + iter) % (countActual - deleteCount)];
          await core.getFileByPath(projectRoot, p);
          concReadCount++;
        }
      })()
    );
    await Promise.all([concWriter, ...concReaders]);
    const concurrentTotalMs = performance.now() - tConc;

    const statsBeforeCp = await core.getStorageStats(projectRoot);
    const cpRes = await core.checkpointProjectStorage(projectRoot, "truncate");
    const statsAfterCp = await core.getStorageStats(projectRoot);

    const tClose = performance.now();
    await core.closeProjectStorage(projectRoot);
    const closeMs = performance.now() - tClose;

    const tReopen = performance.now();
    await core.openProjectStorage(projectRoot, { dataDir, synchronousMode: syncMode });
    const reopenMs = performance.now() - tReopen;
    await core.closeProjectStorage(projectRoot);

    return {
      scale: scaleName,
      syncMode,
      batchSize,
      totalRecords: countActual,
      insertMs: Number(insertMs.toFixed(2)),
      insertThroughputRecPerSec: Math.round((countActual / insertMs) * 1000),
      update1PctCount: update1Count,
      update1PctMedianMs: Number(percentile([...updLatenciesMs].sort((a, b) => a - b), 50).toFixed(3)),
      update1PctP95Ms: Number(percentile([...updLatenciesMs].sort((a, b) => a - b), 95).toFixed(3)),
      batchUpsert1kMs: Number(batchUpsert1kMs.toFixed(3)),
      deleteStaleCount: deleteCount,
      deleteStaleMs: Number(deleteStaleMs.toFixed(3)),
      singleLookupDbMiss: summarizeUs(dbMissLatencies),
      singleLookupCacheHit: summarizeUs(cacheHitLatencies),
      batchLookup100MissMs: Number(batchLookupMissMs.toFixed(3)),
      batchLookup100DbHits: bl1.dbHits,
      batchLookup100HitMs: Number(batchLookupHitMs.toFixed(3)),
      batchLookup100CacheHits: bl2.cacheHits,
      concurrent: {
        writes: concWriteCount,
        reads: concReadCount,
        totalMs: Number(concurrentTotalMs.toFixed(2)),
      },
      checkpointMs: Number(cpRes.durationMs.toFixed(3)),
      walBytesBeforeCp: cpRes.walBytesBefore,
      walBytesAfterCp: cpRes.walBytesAfter,
      dbBytes: statsAfterCp.dbBytes,
      cacheEntries: statsBeforeCp.cacheEntries,
      cacheBytes: statsBeforeCp.cacheBytes,
      cacheHits: statsBeforeCp.cacheHits,
      cacheMisses: statsBeforeCp.cacheMisses,
      closeMs: Number(closeMs.toFixed(3)),
      reopenMs: Number(reopenMs.toFixed(3)),
    };
  } finally {
    try {
      await core.closeAllProjectStorages();
    } catch (_) {}
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function runBatchSizeStudy(syncMode) {
  const sizes = [100, 500, 1000, 5000, 10000];
  const results = [];
  for (const batchSize of sizes) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `ct_p51_bs_${batchSize}_`));
    const projectRoot = path.join(baseDir, "project");
    const dataDir = path.join(baseDir, "appdata");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      await core.openProjectStorage(projectRoot, { dataDir, synchronousMode: syncMode });
      const total = 20_000;
      const t0 = performance.now();
      for (let off = 0; off < total; off += batchSize) {
        await core.upsertFilesBatch(
          projectRoot,
          generateSyntheticBatch(off, Math.min(batchSize, total - off), 1)
        );
      }
      const elapsedMs = performance.now() - t0;
      results.push({
        batchSize,
        syncMode,
        totalRecords: total,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        recPerSec: Math.round((total / elapsedMs) * 1000),
      });
      await core.closeProjectStorage(projectRoot);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  }
  return results;
}

function measureIsolatedSubprocess(args) {
  const isDarwin = process.platform === "darwin";
  const bin = isDarwin ? "/usr/bin/time" : process.execPath;
  const cmdArgs = isDarwin ? ["-l", process.execPath, __filename, ...args] : [__filename, ...args];
  const res = spawnSync(bin, cmdArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`Subprocess failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout.trim());
  let peakRssBytes = null;
  let userSec = null;
  let sysSec = null;
  if (isDarwin && res.stderr) {
    const rssMatch = res.stderr.match(/(\d+)\s+maximum resident set size/);
    const timeMatch = res.stderr.match(/([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/);
    if (rssMatch) peakRssBytes = Number(rssMatch[1]);
    if (timeMatch) {
      userSec = Number(timeMatch[2]);
      sysSec = Number(timeMatch[3]);
    }
  }
  if (Array.isArray(parsed)) {
    return {
      rows: parsed,
      peakRssMiB: peakRssBytes !== null ? Number((peakRssBytes / (1024 * 1024)).toFixed(2)) : null,
      userCpuSec: userSec,
      sysCpuSec: sysSec,
    };
  }
  return {
    ...parsed,
    peakRssMiB: peakRssBytes !== null ? Number((peakRssBytes / (1024 * 1024)).toFixed(2)) : null,
    userCpuSec: userSec,
    sysCpuSec: sysSec,
  };
}

if (process.argv.includes("--worker-scale")) {
  const i = process.argv.indexOf("--worker-scale");
  const scaleName = process.argv[i + 1];
  const count = Number(process.argv[i + 2]);
  const syncMode = process.argv[i + 3];
  const batchSize = Number(process.argv[i + 4]);
  const invPath = process.argv[i + 5] || "";
  runScaleWorker(scaleName, count, syncMode, batchSize, invPath)
    .then((res) => {
      process.stdout.write(JSON.stringify(res) + "\n");
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else if (process.argv.includes("--worker-batch-study")) {
  const syncMode = process.argv[process.argv.indexOf("--worker-batch-study") + 1] || "normal";
  runBatchSizeStudy(syncMode)
    .then((res) => {
      process.stdout.write(JSON.stringify(res) + "\n");
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else {
  const invIdx = process.argv.indexOf("--inventory");
  const invPath = invIdx !== -1 ? process.argv[invIdx + 1] : "";
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;
  const skip1M = process.argv.includes("--skip-1m");

  console.log("=== CodeTraxis Phase 5.1 Storage Core Benchmark Suite ===");

  const batchStudyNormal = measureIsolatedSubprocess(["--worker-batch-study", "normal"]);
  const batchStudyFull = measureIsolatedSubprocess(["--worker-batch-study", "full"]);

  const scales = [
    ["real", 197, "normal", 5000],
    ["10k", 10000, "normal", 5000],
    ["10k_full_sync", 10000, "full", 5000],
    ["100k", 100000, "normal", 5000],
  ];
  if (!skip1M) {
    scales.push(["1m", 1000000, "normal", 10000]);
  }

  const scaleResults = [];
  for (const [name, count, syncMode, batchSize] of scales) {
    console.log(`Running isolated benchmark: ${name} (records=${count}, sync=${syncMode}, batch=${batchSize})...`);
    const r = measureIsolatedSubprocess([
      "--worker-scale",
      name,
      String(count),
      syncMode,
      String(batchSize),
      invPath,
    ]);
    scaleResults.push(r);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    batchSizeStudy: {
      normal: batchStudyNormal,
      full: batchStudyFull,
    },
    scales: scaleResults,
  };

  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`Saved benchmark JSON to: ${outPath}`);
  }
  console.log(JSON.stringify(report, null, 2));
}
