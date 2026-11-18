#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.3: Project Discovery Stage Benchmark (Real FS + Rust Scanner + SQLite)
 *
 * Benchmarks real end-to-end discovery across Small (100), Medium (1,000), and Large (5,000)
 * on-disk fixtures using /usr/bin/time -l isolated subprocesses for accurate Peak RSS.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { spawnSync } = require("node:child_process");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  WatcherInvalidationAdapter,
  createProjectDiscoveryStage,
  PROJECT_DISCOVERY_STAGE_ID,
} = require("../server/dist/utils/indexer");

function createDiskFixture(rootDir, fileCount) {
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, ".gitignore"), "*.log\ndist/\n");
  fs.mkdirSync(path.join(rootDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "dist", "ignored.js"), "console.log(0);");

  const exts = ["ts", "tsx", "js", "css", "json"];
  for (let i = 0; i < fileCount; i++) {
    const ext = exts[i % exts.length];
    const dir = path.join(rootDir, "src", `pkg_${Math.floor(i / 50)}`);
    if (i % 50 === 0) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `mod_${i}.${ext}`),
      `export const item_${i} = ${i};\n`
    );
  }
}

async function runWorker(fileCount) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `ct_p53_bench_${fileCount}_`));
  const projDir = path.join(base, "project");
  const dataDir = path.join(base, "appdata");
  fs.mkdirSync(dataDir, { recursive: true });

  createDiskFixture(projDir, fileCount);

  try {
    // 1. Measure standalone Rust scanner traversal latency
    const tScan0 = performance.now();
    const scanRes = await core.scanProject(projDir, { respectGitignore: true, includeEntries: true });
    const rustScannerOnlyMs = performance.now() - tScan0;

    // Track Node Event Loop lag during initial discovery & incremental ops
    const lagSamples = [];
    let nextExpected = performance.now() + 2;
    const lagTimer = setInterval(() => {
      const now = performance.now();
      lagSamples.push(Math.max(0, now - nextExpected));
      nextExpected = now + 2;
    }, 2);

    // 2. Measure initial discovery through real IndexPipelineManager + ProjectDiscoveryStage
    let persistOnlyMs = 0;
    const mgr = new IndexPipelineManager({ dataDir });
    const realStage = createProjectDiscoveryStage();
    const wrappedStage = {
      ...realStage,
      execute: async (ctx) => {
        const wrappedCtx = {
          ...ctx,
          storage: {
            ...ctx.storage,
            upsertFilesBatch: async (files) => {
              const t = performance.now();
              const res = await ctx.storage.upsertFilesBatch(files);
              persistOnlyMs += performance.now() - t;
              return res;
            },
            pruneFilesBeforeRevision: async (rev) => {
              const t = performance.now();
              const res = await ctx.storage.pruneFilesBeforeRevision(rev);
              persistOnlyMs += performance.now() - t;
              return res;
            },
          },
        };
        return realStage.execute(wrappedCtx);
      },
    };
    mgr.registerStage(wrappedStage);

    const tInit0 = performance.now();
    await mgr.startProjectIndexing(projDir, { revision: 1 });
    await mgr.waitForProjectIdle(projDir, 30_000);
    const initialDiscoveryMs = performance.now() - tInit0;
    const initialSqliteMs = persistOnlyMs;

    // 3. Measure incremental 1-file update
    fs.writeFileSync(path.join(projDir, "src/pkg_0/mod_0.ts"), "export const updated = true;\n");
    const tSingle0 = performance.now();
    await mgr.invalidateFromChange(projDir, [
      { kind: "change", path: "src/pkg_0/mod_0.ts", revision: 2 },
    ]);
    await mgr.waitForProjectIdle(projDir, 15_000);
    const incrementalSingleFileMs = performance.now() - tSingle0;

    // 4. Measure incremental burst (100 changed files) coalesced via WatcherInvalidationAdapter
    const adapter = new WatcherInvalidationAdapter(mgr, { coalesceMs: 0, autoSchedule: true });
    const burst = [];
    const burstCount = Math.min(100, fileCount);
    for (let i = 0; i < burstCount; i++) {
      const p = `src/pkg_${Math.floor(i / 50)}/mod_${i}.${["ts", "tsx", "js", "css", "json"][i % 5]}`;
      fs.writeFileSync(path.join(projDir, p), `export const burst_${i} = 1;\n`);
      burst.push({ kind: "change", path: p, revision: 3 });
    }
    const tBurst0 = performance.now();
    await adapter.recordChanges(projDir, burst, 3);
    await mgr.waitForProjectIdle(projDir, 20_000);
    const incrementalBurstMs = performance.now() - tBurst0;

    // 5. Measure explicit full rescan time
    const tRescan0 = performance.now();
    await mgr.invalidateFromChange(projDir, [{ kind: "rescan", path: "", revision: 4 }]);
    await mgr.waitForProjectIdle(projDir, 30_000);
    const fullRescanMs = performance.now() - tRescan0;

    await mgr.shutdownPipeline();

    // 6. Measure repeated unchanged discovery reopen (fingerprint reuse!)
    const mgrReopen = new IndexPipelineManager({ dataDir });
    mgrReopen.registerStage(createProjectDiscoveryStage());
    const tReopen0 = performance.now();
    await mgrReopen.startProjectIndexing(projDir);
    const stReopen = await mgrReopen.waitForProjectIdle(projDir, 15_000);
    const unchangedReopenMs = performance.now() - tReopen0;
    const reopenedStatus = stReopen.stages[PROJECT_DISCOVERY_STAGE_ID].status;
    await mgrReopen.shutdownPipeline();

    clearInterval(lagTimer);
    lagSamples.sort((a, b) => a - b);
    const eventLoopP95LagMs =
      lagSamples.length > 0 ? lagSamples[Math.floor(lagSamples.length * 0.95)] : 0;
    const eventLoopMaxLagMs = lagSamples.length > 0 ? lagSamples[lagSamples.length - 1] : 0;

    return {
      fileCount,
      discoveredEntries: scanRes.entries.length,
      rustScannerOnlyMs: Number(rustScannerOnlyMs.toFixed(2)),
      initialDiscoveryMs: Number(initialDiscoveryMs.toFixed(2)),
      sqlitePersistMs: Number(initialSqliteMs.toFixed(2)),
      incrementalSingleFileMs: Number(incrementalSingleFileMs.toFixed(2)),
      incrementalBurstCount: burstCount,
      incrementalBurstMs: Number(incrementalBurstMs.toFixed(2)),
      fullRescanMs: Number(fullRescanMs.toFixed(2)),
      incrementalVsRescanSpeedup: Number((fullRescanMs / Math.max(0.01, incrementalSingleFileMs)).toFixed(1)),
      unchangedReopenMs: Number(unchangedReopenMs.toFixed(2)),
      reopenedStatus,
      eventLoopP95LagMs: Number(eventLoopP95LagMs.toFixed(2)),
      eventLoopMaxLagMs: Number(eventLoopMaxLagMs.toFixed(2)),
    };
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function measureIsolated(fileCount) {
  const isDarwin = process.platform === "darwin";
  const bin = isDarwin ? "/usr/bin/time" : process.execPath;
  const args = isDarwin
    ? ["-l", process.execPath, __filename, "--worker", String(fileCount)]
    : [__filename, "--worker", String(fileCount)];
  const res = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`Worker failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout.trim());
  let peakRssMiB = null;
  let userCpuSec = null;
  let sysCpuSec = null;
  if (isDarwin && res.stderr) {
    const rssM = res.stderr.match(/(\d+)\s+maximum resident set size/);
    const cpuM = res.stderr.match(/([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/);
    if (rssM) peakRssMiB = Number((Number(rssM[1]) / (1024 * 1024)).toFixed(2));
    if (cpuM) {
      userCpuSec = Number(cpuM[2]);
      sysCpuSec = Number(cpuM[3]);
    }
  }
  return { ...parsed, peakRssMiB, userCpuSec, sysCpuSec };
}

if (process.argv.includes("--worker")) {
  const count = Number(process.argv[process.argv.indexOf("--worker") + 1]);
  runWorker(count)
    .then((r) => process.stdout.write(JSON.stringify(r) + "\n"))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;

  console.log("=== CodeTraxis Phase 5.3 Project Discovery Benchmark ===");
  const scales = [];
  for (const count of [100, 1000, 5000]) {
    console.log(`Benchmarking real on-disk discovery: ${count} files...`);
    scales.push(measureIsolated(count));
  }

  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    totalMemGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
    nodeVersion: process.version,
    scales,
  };

  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
}
