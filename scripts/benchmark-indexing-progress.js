/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance, monitorEventLoopDelay } = require("node:perf_hooks");
const { createRequire } = require("node:module");

const {
  IndexPipelineManager,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  createDependencyIndexStage,
  createProjectGraphStage,
  createKnowledgeIndexStage,
} = require("../server/dist/utils/indexer");

const clientRequire = createRequire(path.resolve("client/package.json"));
const esbuild = clientRequire("esbuild");
const { configureStore } = clientRequire("@reduxjs/toolkit");

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function createSyntheticProject(rootDir, fileCount) {
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: `bench-${fileCount}`, version: "1.0.0", private: true })
  );
  fs.writeFileSync(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", strict: true } })
  );

  const buckets = 20;
  for (let b = 0; b < buckets; b++) {
    fs.mkdirSync(path.join(rootDir, "src", `mod_${b}`), { recursive: true });
  }

  for (let i = 0; i < fileCount; i++) {
    const b = i % buckets;
    const prev = Math.max(0, i - 1);
    const prevB = prev % buckets;
    const importLine =
      i > 0 && i % 2 === 0
        ? `import { fn_${prev} } from '../mod_${prevB}/file_${prev}';\n`
        : "";
    const callExpr = i > 0 && i % 2 === 0 ? `fn_${prev}(x)` : "x + 1";
    fs.writeFileSync(
      path.join(rootDir, "src", `mod_${b}`, `file_${i}.ts`),
      `${importLine}export function fn_${i}(x: number): number {\n  return ${callExpr};\n}\n`
    );
  }
}

function buildManager() {
  const pm = new IndexPipelineManager();
  pm.registerStages([
    createProjectDiscoveryStage(),
    createFileClassificationStage(),
    createSourceParsingStage(),
    createSymbolIndexStage(),
    createDependencyIndexStage(),
    createProjectGraphStage(),
    createKnowledgeIndexStage(),
  ]);
  return pm;
}

async function runSingleFixture(fileCount, withProgressStream, reduxTools) {
  const benchBase = path.resolve("node_modules/.cache/p9-bench-fixtures");
  fs.mkdirSync(benchBase, { recursive: true });
  const dir = fs.mkdtempSync(path.join(benchBase, `f-${fileCount}-`));
  const dataDir = `${dir}-data`;
  fs.mkdirSync(dataDir, { recursive: true });
  const canonicalDir = fs.realpathSync(dir);
  createSyntheticProject(canonicalDir, fileCount);

  const pm = buildManager();
  let eventCount = 0;
  let totalEventBytes = 0;
  let maxEventBytes = 0;
  let snapshotReadLatenciesMs = [];
  let unsub = null;

  const store = withProgressStream
    ? configureStore({ reducer: { indexingReducer: reduxTools.indexingReducer } })
    : null;
  let reduxDispatchUsTotal = 0;
  let reduxDispatchCount = 0;
  let reduxSelectedInit = false;

  if (withProgressStream) {
    unsub = pm.onLifecycleEvent((ev) => {
      eventCount++;
      const json = JSON.stringify(ev);
      const len = Buffer.byteLength(json, "utf8");
      totalEventBytes += len;
      if (len > maxEventBytes) maxEventBytes = len;

      const d0 = performance.now();
      if (!reduxSelectedInit && ev.snapshot) {
        reduxSelectedInit = true;
        store.dispatch(reduxTools.setSelectedIndexingProject(ev.projectId));
        store.dispatch(reduxTools.setIndexingSnapshot(ev.snapshot));
      } else {
        store.dispatch(reduxTools.applyIndexingEvent(ev));
      }
      reduxDispatchUsTotal += (performance.now() - d0) * 1000;
      reduxDispatchCount++;
    });
  }

  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();

  const rssBefore = process.memoryUsage().rss;
  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();

  try {
    await pm.startProjectIndexing(canonicalDir, {
      dataDir,
      runtimeProjectId: `bench_${fileCount}`,
      autoSchedule: true,
    });
    await pm.waitForProjectIdle(canonicalDir, 180000);
    const totalMs = performance.now() - t0;

    // Sample 25 real snapshot reads
    for (let i = 0; i < 25; i++) {
      const s0 = performance.now();
      const snap = pm.getProjectIndexingSnapshot(canonicalDir);
      const s1 = performance.now();
      if (!snap || snap.overallStatus !== "ready") {
        throw new Error(`Expected ready snapshot on bench_${fileCount}, got ${snap?.overallStatus}`);
      }
      snapshotReadLatenciesMs.push(s1 - s0);
    }

    eld.disable();
    const rssAfter = process.memoryUsage().rss;
    const heapAfter = process.memoryUsage().heapUsed;

    snapshotReadLatenciesMs.sort((a, b) => a - b);
    const snapAvgMs =
      snapshotReadLatenciesMs.reduce((a, b) => a + b, 0) / snapshotReadLatenciesMs.length;
    const snapP95Ms =
      snapshotReadLatenciesMs[Math.min(snapshotReadLatenciesMs.length - 1, Math.floor(snapshotReadLatenciesMs.length * 0.95))];

    return {
      files: fileCount,
      mode: withProgressStream ? "with_progress_telemetry" : "baseline_no_listener",
      totalMs: Number(totalMs.toFixed(1)),
      eventCount,
      eventsPerSec: totalMs > 0 ? Number(((eventCount * 1000) / totalMs).toFixed(1)) : 0,
      avgEventBytes: eventCount > 0 ? Math.round(totalEventBytes / eventCount) : 0,
      maxEventBytes,
      snapshotAvgMs: Number(snapAvgMs.toFixed(4)),
      snapshotP95Ms: Number(snapP95Ms.toFixed(4)),
      eventLoopP95Ms: Number((eld.percentile(95) / 1e6).toFixed(2)),
      eventLoopMaxMs: Number((eld.max / 1e6).toFixed(2)),
      reduxAvgDispatchUs:
        reduxDispatchCount > 0 ? Number((reduxDispatchUsTotal / reduxDispatchCount).toFixed(1)) : 0,
      rssMb: Number((rssAfter / (1024 * 1024)).toFixed(1)),
      heapDeltaMb: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(1)),
      rssDeltaMb: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(1)),
    };
  } finally {
    unsub?.();
    await pm.shutdownPipeline().catch(() => {});
    rmSafe(dir);
    rmSafe(dataDir);
  }
}

async function compileReduxSliceForBench() {
  const outDir = path.resolve("client/node_modules/.cache/p9-bench-slice");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: {
      indexingSlice: path.resolve("client/src/redux/indexingSlice/IndexingSlice.ts"),
    },
    outdir: outDir,
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["react", "react-redux", "@reduxjs/toolkit", "axios"],
  });
  const mod = clientRequire(path.join(outDir, "indexingSlice.js"));
  return {
    outDir,
    tools: {
      indexingReducer: mod.default,
      setSelectedIndexingProject: mod.setSelectedIndexingProject,
      setIndexingSnapshot: mod.setIndexingSnapshot,
      applyIndexingEvent: mod.applyIndexingEvent,
    },
  };
}

async function main() {
  const compiled = await compileReduxSliceForBench();
  const sizes = [200, 5000, 25000];
  const results = [];

  try {
    for (const size of sizes) {
      console.log(`Running Phase 9 benchmark baseline (no listener) for ${size} files...`);
      const base = await runSingleFixture(size, false, compiled.tools);
      results.push(base);

      console.log(`Running Phase 9 benchmark with live progress telemetry + Redux dispatch for ${size} files...`);
      const live = await runSingleFixture(size, true, compiled.tools);
      const overheadPct =
        base.totalMs > 0 ? Number((((live.totalMs - base.totalMs) / base.totalMs) * 100).toFixed(2)) : 0;
      live.overheadVsBaselinePct = overheadPct;
      results.push(live);
      console.log(JSON.stringify({ size, baselineMs: base.totalMs, liveMs: live.totalMs, overheadPct, live }));
    }

    const outJson =
      "/Users/garik/.gemini/antigravity/brain/c5faf287-0324-44a5-b651-2edfc181eca2/scratch/p9-benchmark-results.json";
    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    fs.writeFileSync(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
    console.log("Benchmark complete. Summary:");
    console.table(
      results.map((r) => ({
        files: r.files,
        mode: r.mode,
        totalMs: r.totalMs,
        overheadPct: r.overheadVsBaselinePct ?? "-",
        events: r.eventCount,
        "ev/s": r.eventsPerSec,
        avgBytes: r.avgEventBytes,
        snapAvgMs: r.snapshotAvgMs,
        loopP95Ms: r.eventLoopP95Ms,
        reduxUs: r.reduxAvgDispatchUs,
        rssMb: r.rssMb,
      }))
    );
  } finally {
    rmSafe(compiled.outDir);
  }
}

main().catch((err) => {
  console.error("BENCHMARK FAILED:", err);
  process.exit(1);
});
