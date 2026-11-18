#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.4: File Classification Stage Benchmark
 *
 * Benchmarks across 1,000, 5,000, 10,000, and 25,000 file metadata records
 * inside isolated /usr/bin/time -l subprocesses (Peak RSS, separated Read / CPU / Write,
 * Event Loop lag, single & burst incremental, version bump reclassification, and reuse).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { spawnSync } = require("node:child_process");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  FILE_CLASSIFICATION_STAGE_ID,
} = require("../server/dist/utils/indexer");

function generateSeedFiles(count, rev = 1) {
  const out = new Array(count);
  const dirs = ["src/components", "src/hooks", "src/utils", "src/redux", "tests", "scripts"];
  const exts = ["tsx", "ts", "ts", "ts", "test.ts", "js"];
  for (let i = 0; i < count; i++) {
    const dir = `${dirs[i % dirs.length]}/m_${Math.floor(i / 50)}`;
    const suffix = exts[i % exts.length];
    const name = suffix === "test.ts" ? `Item_${i}.test.ts` : `Item_${i}.${suffix}`;
    const ext = suffix === "test.ts" ? "ts" : suffix;
    out[i] = {
      relativePath: `${dir}/${name}`,
      fileName: name,
      parentDir: dir,
      extension: ext,
      entryType: "file",
      sizeBytes: 300 + (i % 4096),
      modifiedMs: 1731760000000,
      contentHash: null,
      lastObservedRevision: rev,
    };
  }
  return out;
}

async function runWorker(fileCount) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `ct_p54_bench_${fileCount}_`));
  const projDir = path.join(base, "project");
  const dataDir = path.join(base, "appdata");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    // Seed persisted discovery metadata directly via Phase 5.1 batch writer
    const seed = generateSeedFiles(fileCount, 1);
    await core.openProjectStorage(projDir, { dataDir });
    for (let off = 0; off < seed.length; off += 5000) {
      await core.upsertFilesBatch(projDir, seed.slice(off, off + 5000));
    }
    await core.updateStageState(projDir, {
      stageId: "project-discovery",
      stageVersion: 1,
      inputRevision: 1,
      inputFingerprint: "seeded",
      outputRevision: 1,
      status: "completed",
      startedAtMs: Date.now(),
      completedAtMs: Date.now(),
      retryCount: 0,
    });
    await core.closeProjectStorage(projDir);

    // Track Event Loop lag
    const lagSamples = [];
    let nextTick = performance.now() + 2;
    const lagTimer = setInterval(() => {
      const now = performance.now();
      lagSamples.push(Math.max(0, now - nextTick));
      nextTick = now + 2;
    }, 2);

    // Prepare discovery stage stub reusing seeded rev=1 + instrumentation around classification DB I/O
    const makeDiscSeedAware = () => {
      const real = createProjectDiscoveryStage();
      return {
        ...real,
        computeFingerprintInput: () => ({ seeded: true }),
      };
    };

    let readMs = 0;
    let writeMs = 0;
    const instrumentCls = (clsStage) => ({
      ...clsStage,
      execute: async (ctx) => {
        const wrapped = {
          ...ctx,
          storage: {
            ...ctx.storage,
            listFilesCursor: async (opts) => {
              const t = performance.now();
              const res = await ctx.storage.listFilesCursor(opts);
              readMs += performance.now() - t;
              return res;
            },
            getFilesByPaths: async (paths) => {
              const t = performance.now();
              const res = await ctx.storage.getFilesByPaths(paths);
              readMs += performance.now() - t;
              return res;
            },
            getClassificationsByFileIds: async (ids) => {
              const t = performance.now();
              const res = await ctx.storage.getClassificationsByFileIds(ids);
              readMs += performance.now() - t;
              return res;
            },
            upsertClassificationsBatch: async (recs) => {
              const t = performance.now();
              const res = await ctx.storage.upsertClassificationsBatch(recs);
              writeMs += performance.now() - t;
              return res;
            },
          },
        };
        return clsStage.execute(wrapped);
      },
    });

    // Fix seeded fingerprint in DB so discovery stage is cleanly reused (rev=1) on startup
    const mgr1 = new IndexPipelineManager({ dataDir });
    const disc1 = makeDiscSeedAware();
    const cls1 = instrumentCls(createFileClassificationStage());
    mgr1.registerStages([disc1, cls1]);

    // Pre-open to mark discovery fingerprint consistent with seeded dummy stub
    await mgr1.startProjectIndexing(projDir, { revision: 1, autoSchedule: false });
    const discFp = await mgr1.getRegisteredStages()[0].computeFingerprintInput({
      projectId: mgr1.getProjectPipelineStatus(projDir).projectId,
      canonicalRoot: projDir,
    });
    void discFp;
    await mgr1.invalidateStage(projDir, FILE_CLASSIFICATION_STAGE_ID, "initial bench");
    // Ensure discovery isn't re-scanning empty projDir over seeded records: run ONLY file-classification!
    await core.updateStageState(mgr1.getProjectPipelineStatus(projDir).canonicalRoot, {
      stageId: "project-discovery",
      stageVersion: 1,
      inputRevision: 1,
      inputFingerprint: mgr1.getProjectPipelineStatus(projDir).stages["project-discovery"].inputFingerprint,
      outputRevision: 1,
      status: "completed",
      startedAtMs: Date.now(),
      completedAtMs: Date.now(),
      retryCount: 0,
    });
    await mgr1.recoverProjectState(projDir);

    const tInit0 = performance.now();
    await mgr1.startStage(projDir, FILE_CLASSIFICATION_STAGE_ID);
    await mgr1.waitForProjectIdle(projDir, 60_000);
    const initialClassificationMs = performance.now() - tInit0;
    const sqliteReadMs = readMs;
    const sqliteWriteMs = writeMs;
    const classificationCpuMs = Math.max(0, initialClassificationMs - sqliteReadMs - sqliteWriteMs);

    // 2. Single-file incremental update (rename Item_0.tsx -> Item_0.test.tsx in DB + invalidate downstream)
    await core.renameStoredFile(
      projDir,
      seed[0].relativePath,
      "src/components/m_0/Item_0.test.tsx",
      "Item_0.test.tsx",
      "src/components/m_0",
      "tsx",
      2
    );
    const tSingle0 = performance.now();
    await mgr1.invalidateStage(
      projDir,
      FILE_CLASSIFICATION_STAGE_ID,
      "incremental single",
      {
        fullReset: false,
        affectedPaths: ["src/components/m_0/Item_0.test.tsx"],
        reasons: ["rename"],
      },
      { autoSchedule: true }
    );
    await mgr1.waitForProjectIdle(projDir, 15_000);
    const incrementalSingleFileMs = performance.now() - tSingle0;

    // 3. Burst incremental update (200 files changed)
    const burstPaths = [];
    for (let i = 1; i <= 200; i++) {
      const oldP = seed[i].relativePath;
      const newP = `${path.posix.dirname(oldP)}/Renamed_${i}.json`;
      await core.renameStoredFile(projDir, oldP, newP, `Renamed_${i}.json`, path.posix.dirname(oldP), "json", 3);
      burstPaths.push(newP);
    }
    const tBurst0 = performance.now();
    await mgr1.invalidateStage(
      projDir,
      FILE_CLASSIFICATION_STAGE_ID,
      "incremental burst",
      {
        fullReset: false,
        affectedPaths: burstPaths,
        reasons: ["burst 200"],
      },
      { autoSchedule: true }
    );
    await mgr1.waitForProjectIdle(projDir, 30_000);
    const incrementalBurst200Ms = performance.now() - tBurst0;

    await mgr1.shutdownPipeline();

    // 4. Classifier version bump v1 -> v2 reclassification
    const mgrV2 = new IndexPipelineManager({ dataDir });
    mgrV2.registerStages([
      makeDiscSeedAware(),
      createFileClassificationStage({ classifierVersion: 2 }),
    ]);
    const tBump0 = performance.now();
    await mgrV2.startProjectIndexing(projDir, { revision: 3, autoSchedule: false });
    // Keep discovery completed & bump classification v2
    await core.updateStageState(mgrV2.getProjectPipelineStatus(projDir).canonicalRoot, {
      stageId: "project-discovery",
      stageVersion: 1,
      inputRevision: 3,
      inputFingerprint: mgrV2.getProjectPipelineStatus(projDir).stages["project-discovery"].inputFingerprint,
      outputRevision: 3,
      status: "completed",
      startedAtMs: Date.now(),
      completedAtMs: Date.now(),
      retryCount: 0,
    });
    await mgrV2.recoverProjectState(projDir);
    await mgrV2.startStage(projDir, FILE_CLASSIFICATION_STAGE_ID);
    await mgrV2.waitForProjectIdle(projDir, 60_000);
    const versionBumpReclassifyMs = performance.now() - tBump0;
    await mgrV2.shutdownPipeline();

    // 5. Repeated unchanged run reuse
    const mgrReuse = new IndexPipelineManager({ dataDir });
    mgrReuse.registerStages([
      makeDiscSeedAware(),
      createFileClassificationStage({ classifierVersion: 2 }),
    ]);
    const tReuse0 = performance.now();
    await mgrReuse.startProjectIndexing(projDir, { autoSchedule: true });
    await mgrReuse.waitForProjectIdle(projDir, 15_000);
    const unchangedReopenMs = performance.now() - tReuse0;
    await mgrReuse.shutdownPipeline();

    clearInterval(lagTimer);
    lagSamples.sort((a, b) => a - b);

    return {
      fileCount,
      initialClassificationMs: Number(initialClassificationMs.toFixed(2)),
      sqliteReadMs: Number(sqliteReadMs.toFixed(2)),
      classificationCpuMs: Number(classificationCpuMs.toFixed(2)),
      sqliteWriteMs: Number(sqliteWriteMs.toFixed(2)),
      incrementalSingleFileMs: Number(incrementalSingleFileMs.toFixed(2)),
      incrementalVsFullSpeedup: Number(
        (initialClassificationMs / Math.max(0.01, incrementalSingleFileMs)).toFixed(1)
      ),
      incrementalBurst200Ms: Number(incrementalBurst200Ms.toFixed(2)),
      versionBumpReclassifyMs: Number(versionBumpReclassifyMs.toFixed(2)),
      unchangedReopenMs: Number(unchangedReopenMs.toFixed(2)),
      eventLoopP95LagMs: Number(
        (lagSamples.length ? lagSamples[Math.floor(lagSamples.length * 0.95)] : 0).toFixed(2)
      ),
      eventLoopMaxLagMs: Number(
        (lagSamples.length ? lagSamples[lagSamples.length - 1] : 0).toFixed(2)
      ),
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

  console.log("=== CodeTraxis Phase 5.4 File Classification Benchmark ===");
  const scales = [];
  for (const count of [1000, 5000, 10000, 25000]) {
    console.log(`Benchmarking SQLite-backed classification: ${count} files...`);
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
