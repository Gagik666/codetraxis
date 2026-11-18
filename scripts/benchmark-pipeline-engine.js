#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.2: Pipeline Engine Performance Validation (Benchmark-only stages)
 *
 * Measures scheduler overhead, SQLite v2 stage-state persistence, deterministic
 * fingerprint calculation, invalidation burst coalescing, recovery time, RAM, and
 * Node.js event-loop responsiveness across 100 / 1,000 / 10,000 files & 2 projects.
 *
 * Uses lightweight benchmark-only stages without AST parsing or symbol extraction.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  WatcherInvalidationAdapter,
  computeStageInputFingerprint,
  createEmptyInvalidationScope,
} = require("../server/dist/utils/indexer");

function makeFiles(count, rev = 1) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const ext = i % 4 === 0 ? "ts" : i % 4 === 1 ? "tsx" : i % 4 === 2 ? "js" : "json";
    const dir = `src/mod_${Math.floor(i / 50)}`;
    const name = `file_${i}.${ext}`;
    out[i] = {
      relativePath: `${dir}/${name}`,
      fileName: name,
      parentDir: dir,
      extension: ext,
      entryType: "file",
      sizeBytes: 256 + (i % 4096),
      modifiedMs: 1731760000000,
      contentHash: `h_${i}_${rev}`,
      lastObservedRevision: rev,
    };
  }
  return out;
}

function registerBenchmarkDag(mgr, hashSampleSize = 0, samplePaths = []) {
  const mk = (id, deps, priority, kind) => ({
    id,
    version: 1,
    dependencies: deps,
    priority,
    resourceProfile: { workloadKind: kind, estimatedMemoryBytes: 4 * 1024 * 1024, maxBatchSize: 2000 },
    invalidationPolicy: {
      invalidateOnGitignore: id === "project_discovery",
      invalidateOnRescan: id === "project_discovery",
      watchedFiles: id === "dependency_resolution" ? ["package.json", "tsconfig.json"] : [],
      watchedExtensions: id === "source_parsing" || id === "file_classification" ? ["ts", "tsx", "js"] : [],
    },
    computeFingerprintInput:
      hashSampleSize > 0 && id === "source_parsing"
        ? async () => ({ sampleCount: hashSampleSize })
        : undefined,
    execute: async (ctx) => {
      if (samplePaths.length > 0 && id === "file_classification") {
        // Exercise bounded metadata lookup from Storage Core without duplicating raw files
        for (let off = 0; off < samplePaths.length; off += 2000) {
          await ctx.storage.getFilesByPaths(samplePaths.slice(off, off + 2000));
        }
      }
      return {
        outputRevision: ctx.inputRevision,
        checkpointMeta: JSON.stringify({ id, processed: samplePaths.length }),
      };
    },
  });

  mgr.registerStages([
    mk("project_discovery", [], 100, "io"),
    mk("file_classification", ["project_discovery"], 90, "mixed"),
    mk("source_parsing", ["file_classification"], 80, "cpu"),
    mk("symbol_extraction", ["source_parsing"], 70, "cpu"),
    mk("dependency_resolution", ["project_discovery", "source_parsing"], 60, "mixed"),
    mk("relationship_index", ["symbol_extraction", "dependency_resolution"], 50, "io"),
  ]);
}

async function measureScale(fileCount, tempRoot) {
  const dataDir = path.join(tempRoot, `data_${fileCount}`);
  const projDir = path.join(tempRoot, `proj_${fileCount}`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const seed = makeFiles(fileCount, 1);
  const paths = seed.map((s) => s.relativePath);
  await core.openProjectStorage(projDir, { dataDir });
  for (let off = 0; off < seed.length; off += 5000) {
    await core.upsertFilesBatch(projDir, seed.slice(off, off + 5000));
  }
  await core.closeProjectStorage(projDir);

  const mgr = new IndexPipelineManager({ dataDir });
  registerBenchmarkDag(mgr, Math.min(fileCount, 5000), paths);

  // Track Node.js event-loop timer responsiveness during pipeline run
  const lagSamples = [];
  let expectedTick = performance.now() + 2;
  const lagTimer = setInterval(() => {
    const now = performance.now();
    lagSamples.push(Math.max(0, now - expectedTick));
    expectedTick = now + 2;
  }, 2);

  const tStart = performance.now();
  await mgr.startProjectIndexing(projDir, { revision: 1 });
  await mgr.waitForProjectIdle(projDir);
  const fullDagMs = performance.now() - tStart;

  // Measure fingerprint calculation overhead for relevantFileHashes map of `fileCount`
  const hashMap = new Map();
  for (const f of seed) hashMap.set(f.relativePath, f.contentHash);
  const tFp = performance.now();
  await computeStageInputFingerprint(mgr.getRegisteredStages()[2], {
    projectId: "bench",
    canonicalRoot: projDir,
    inputRevision: 1,
    upstreamOutputs: new Map(),
    relevantFileHashes: hashMap,
    invalidationScope: createEmptyInvalidationScope(),
  });
  const fingerprintMs = performance.now() - tFp;

  // Measure SQLite stage state lookup & update latency
  const tStateRead = performance.now();
  await mgr.repository.listStageStates(mgr.getProjectPipelineStatus(projDir).canonicalRoot);
  const stateLookupMs = performance.now() - tStateRead;

  const tStateWrite = performance.now();
  await mgr.repository.saveStageState(mgr.getProjectPipelineStatus(projDir).canonicalRoot, {
    stageId: "relationship_index",
    stageVersion: 1,
    inputRevision: 1,
    inputFingerprint: "bench_fp",
    outputRevision: 1,
    status: "completed",
    retryCount: 0,
  });
  const stateWriteMs = performance.now() - tStateWrite;

  // Measure burst invalidation (2,500 events coalesced via WatcherInvalidationAdapter)
  const adapter = new WatcherInvalidationAdapter(mgr, { coalesceMs: 0, autoSchedule: true });
  const burst = [];
  for (let i = 0; i < 2500; i++) {
    burst.push({ kind: "change", path: paths[i % paths.length], isDir: false, revision: 2 });
  }
  const tBurst = performance.now();
  await adapter.recordChanges(projDir, burst, 2);
  await mgr.waitForProjectIdle(projDir);
  const burstInvalidateAndRunMs = performance.now() - tBurst;

  await mgr.shutdownPipeline();

  // Measure crash restart recovery time (reopening with interrupted running stage)
  await core.openProjectStorage(projDir, { dataDir });
  await core.updateStageState(projDir, {
    stageId: "relationship_index",
    stageVersion: 1,
    inputRevision: 2,
    inputFingerprint: "stale_fp",
    outputRevision: 1,
    status: "running",
    startedAtMs: Date.now() - 1000,
    retryCount: 0,
  });
  await core.closeProjectStorage(projDir);

  const mgrRecover = new IndexPipelineManager({ dataDir });
  registerBenchmarkDag(mgrRecover, 0, []);
  const tRec = performance.now();
  await mgrRecover.startProjectIndexing(projDir, { autoSchedule: false });
  const recoverMs = performance.now() - tRec;
  await mgrRecover.shutdownPipeline();

  clearInterval(lagTimer);
  const sortedLag = [...lagSamples].sort((a, b) => a - b);
  const maxLagMs = sortedLag.length > 0 ? sortedLag[sortedLag.length - 1] : 0;
  const p95LagMs = sortedLag.length > 0 ? sortedLag[Math.floor(sortedLag.length * 0.95)] : 0;

  return {
    fileCount,
    fullDag6StagesMs: Number(fullDagMs.toFixed(2)),
    fingerprintCalcMs: Number(fingerprintMs.toFixed(3)),
    sqliteStageListMs: Number(stateLookupMs.toFixed(3)),
    sqliteStageWriteMs: Number(stateWriteMs.toFixed(3)),
    burst2500InvalidateMs: Number(burstInvalidateAndRunMs.toFixed(2)),
    recoveryTimeMs: Number(recoverMs.toFixed(2)),
    eventLoopP95LagMs: Number(p95LagMs.toFixed(2)),
    eventLoopMaxLagMs: Number(maxLagMs.toFixed(2)),
    rssMiB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
  };
}

async function runMultiProjectBench(tempRoot) {
  const dataDir = path.join(tempRoot, "data_multi");
  const p1 = path.join(tempRoot, "multi_1");
  const p2 = path.join(tempRoot, "multi_2");
  for (const d of [dataDir, p1, p2]) fs.mkdirSync(d, { recursive: true });

  const mgr = new IndexPipelineManager({
    dataDir,
    resourceConfig: { maxGlobalActiveStages: 2, maxActiveStagesPerProject: 1 },
  });
  registerBenchmarkDag(mgr, 0, []);

  const t0 = performance.now();
  await Promise.all([
    mgr.startProjectIndexing(p1, { revision: 1 }),
    mgr.startProjectIndexing(p2, { revision: 1 }),
  ]);
  await Promise.all([mgr.waitForProjectIdle(p1), mgr.waitForProjectIdle(p2)]);
  const elapsedMs = performance.now() - t0;
  const diag = mgr.getGlobalDiagnostics();
  await mgr.shutdownPipeline();

  return {
    projects: 2,
    stagesPerProject: 6,
    totalStagesExecuted: 12,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    finalQueueSize: diag.queuedStageCount,
    storageOpsActive: diag.storageOperationsInProgress,
  };
}

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;

  console.log("=== CodeTraxis Phase 5.2 Pipeline Engine Benchmark ===");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ct_p52_bench_"));

  try {
    const scales = [];
    for (const count of [100, 1000, 10000]) {
      console.log(`Benchmarking pipeline scale: ${count} file metadata records...`);
      scales.push(await measureScale(count, tempRoot));
    }

    console.log("Benchmarking concurrent 2-project DAG orchestration...");
    const multiProject = await runMultiProjectBench(tempRoot);

    const report = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      scales,
      multiProject,
    };

    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
