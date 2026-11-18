/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance, monitorEventLoopDelay } = require("node:perf_hooks");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  createDependencyIndexStage,
  DEPENDENCY_INDEX_STAGE_ID,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p57-bench-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function buildRealisticProject(rootDir, count) {
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({
      name: "bench-monorepo",
      dependencies: {
        react: "^19.0.0",
        "@acme/ui": "^2.1.0",
      },
    })
  );
  fs.writeFileSync(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        moduleResolution: "bundler",
        baseUrl: ".",
        paths: { "@mod/*": ["src/*"] },
      },
    })
  );

  for (let i = 0; i < count; i += 1) {
    const bucket = Math.floor(i / 50);
    const dir = path.join(rootDir, `src/mod_${bucket}`);
    fs.mkdirSync(dir, { recursive: true });
    const nextIdx = (i + 1) % count;
    const nextBucket = Math.floor(nextIdx / 50);
    const kind = i % 4;
    if (kind === 0) {
      fs.writeFileSync(
        path.join(dir, `f_${i}.ts`),
        `import React from "react";\nimport { item_${nextIdx} } from "@mod/mod_${nextBucket}/f_${nextIdx}";\nimport fsNode from "node:fs";\nexport const item_${i} = { item_${nextIdx}, hasFs: Boolean(fsNode), r: Boolean(React) };\n`
      );
    } else if (kind === 1) {
      fs.writeFileSync(
        path.join(dir, `f_${i}.tsx`),
        `import React from "react";\nimport { Card } from "@acme/ui";\nimport { item_${nextIdx} } from "../mod_${nextBucket}/f_${nextIdx}";\nexport const item_${i} = () => <Card data={item_${nextIdx}} />;\n`
      );
    } else if (kind === 2) {
      fs.writeFileSync(
        path.join(dir, `f_${i}.ts`),
        `export { item_${nextIdx} } from "../mod_${nextBucket}/f_${nextIdx}";\nexport const item_${i} = ${i};\n`
      );
    } else {
      // Includes 1 intentional unresolved import every 20 files for unresolved query benchmark
      const missingLine =
        i % 20 === 3
          ? `import { ghost } from "./missing_${i}";\n`
          : "";
      fs.writeFileSync(
        path.join(dir, `f_${i}.ts`),
        `${missingLine}import { item_${nextIdx} } from "../mod_${nextBucket}/f_${nextIdx}";\nexport const item_${i} = item_${nextIdx};\n`
      );
    }
  }
}

async function runScaleBenchmark(fileCount, dataDir) {
  const projectRoot = makeTempDir(`scale-${fileCount}`);
  try {
    buildRealisticProject(projectRoot, fileCount);

    // Phase A: Run Discovery + Classification + Parsing + Symbol Index cleanly before timing Dependency Index
    const setupMgr = new IndexPipelineManager({ dataDir });
    setupMgr.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await setupMgr.startProjectIndexing(projectRoot, { revision: 1 });
    await setupMgr.waitForProjectIdle(projectRoot, 180_000);
    await setupMgr.shutdownPipeline();

    // Phase B: Cold Dependency Index execution (pure module resolution + persistence)
    const depMgr = new IndexPipelineManager({ dataDir });
    depMgr.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
    ]);

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const rssBefore = process.memoryUsage().rss;
    const tCold0 = performance.now();

    await depMgr.startProjectIndexing(projectRoot, { revision: 1 });
    const coldStatus = await depMgr.waitForProjectIdle(projectRoot, 180_000);

    const coldDepMs = performance.now() - tCold0;
    loopDelay.disable();
    const rssAfterCold = process.memoryUsage().rss;

    const depStageSt = coldStatus.stages[DEPENDENCY_INDEX_STAGE_ID];
    const coldMeta = JSON.parse(depStageSt.checkpointMeta || "{}");
    const stats = await core.getStorageStats(projectRoot);

    // Reverse dependency, unresolved & candidate lookups
    const sampleTarget = await core.getFileByPath(projectRoot, "src/mod_0/f_1.tsx");
    const tRev0 = performance.now();
    const dependents = await core.getFileDependents(projectRoot, sampleTarget.fileId, { limit: 100 });
    const reverseQueryMs = performance.now() - tRev0;

    const tUnres0 = performance.now();
    const unresolved = await core.listDependenciesByStatus(projectRoot, {
      status: "unresolved",
      limit: 200,
    });
    const unresolvedQueryMs = performance.now() - tUnres0;

    const tCand0 = performance.now();
    const candImporters = await core.findImportersByCandidatePaths(
      projectRoot,
      ["src/mod_0/f_1.tsx"],
      100
    );
    const candidateLookupMs = performance.now() - tCand0;

    // Unchanged full reuse pass
    const tReuse0 = performance.now();
    await depMgr.invalidateStage(
      projectRoot,
      DEPENDENCY_INDEX_STAGE_ID,
      "bench-reuse",
      { fullReset: true, affectedPaths: [], reasons: ["bench-reuse"] },
      { autoSchedule: true }
    );
    await depMgr.waitForProjectIdle(projectRoot, 180_000);
    const reuseMs = performance.now() - tReuse0;

    // Single importer update
    fs.appendFileSync(
      path.join(projectRoot, "src/mod_0/f_0.ts"),
      `\nexport const incMark = 1;\n`
    );
    const tImp0 = performance.now();
    await depMgr.invalidateFromChange(projectRoot, [
      { kind: "change", path: "src/mod_0/f_0.ts", revision: 2 },
    ]);
    await depMgr.waitForProjectIdle(projectRoot, 180_000);
    const singleImporterMs = performance.now() - tImp0;

    // Single target rename
    fs.renameSync(
      path.join(projectRoot, "src/mod_0/f_2.ts"),
      path.join(projectRoot, "src/mod_0/f_2_renamed.ts")
    );
    const tRen0 = performance.now();
    await depMgr.invalidateFromChange(projectRoot, [
      {
        kind: "rename",
        path: "src/mod_0/f_2_renamed.ts",
        oldPath: "src/mod_0/f_2.ts",
        revision: 3,
      },
    ]);
    await depMgr.waitForProjectIdle(projectRoot, 180_000);
    const targetRenameMs = performance.now() - tRen0;

    // 100-file burst update
    const burstEvents = [];
    for (let k = 0; k < 100; k += 1) {
      const idx = 10 + k * 4;
      if (idx >= fileCount) break;
      const rel = `src/mod_${Math.floor(idx / 50)}/f_${idx}.ts`;
      const abs = path.join(projectRoot, rel);
      if (fs.existsSync(abs)) {
        fs.appendFileSync(abs, `\nexport const burst_${k} = 1;\n`);
        burstEvents.push({ kind: "change", path: rel, revision: 4 });
      }
    }
    const tBurst0 = performance.now();
    await depMgr.invalidateFromChange(projectRoot, burstEvents);
    await depMgr.waitForProjectIdle(projectRoot, 180_000);
    const burst100Ms = performance.now() - tBurst0;

    // Config change invalidation (`tsconfig.json`)
    fs.writeFileSync(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          moduleResolution: "bundler",
          baseUrl: ".",
          paths: { "@mod/*": ["src/*"], "@extra/*": ["src/*"] },
        },
      })
    );
    const tCfg0 = performance.now();
    await depMgr.invalidateFromChange(projectRoot, [
      { kind: "change", path: "tsconfig.json", revision: 5 },
    ]);
    await depMgr.waitForProjectIdle(projectRoot, 180_000);
    const configChangeMs = performance.now() - tCfg0;

    await depMgr.shutdownPipeline();

    return {
      files: fileCount,
      dependencyCount: stats.dependencyCount,
      externalDependencyCount: stats.externalDependencyCount,
      unresolvedDependencyCount: stats.unresolvedDependencyCount,
      coldDepStageMs: Number(coldDepMs.toFixed(1)),
      filesPerSec: Number(((fileCount / coldDepMs) * 1000).toFixed(1)),
      reverseQueryMs: Number(reverseQueryMs.toFixed(2)),
      reverseHits: dependents.length,
      unresolvedQueryMs: Number(unresolvedQueryMs.toFixed(2)),
      unresolvedSampleHits: unresolved.length,
      candidateLookupMs: Number(candidateLookupMs.toFixed(2)),
      candidateHits: candImporters.length,
      unchangedReuseMs: Number(reuseMs.toFixed(1)),
      singleImporterMs: Number(singleImporterMs.toFixed(1)),
      targetRenameMs: Number(targetRenameMs.toFixed(1)),
      burst100Ms: Number(burst100Ms.toFixed(1)),
      configChangeMs: Number(configChangeMs.toFixed(1)),
      cacheHitsMetric: coldMeta.resolvedInternal + coldMeta.resolvedExternal,
      sqliteDbBytes: stats.dbBytes,
      rssDeltaMb: Number(((rssAfterCold - rssBefore) / (1024 * 1024)).toFixed(2)),
      eventLoopP95Ms: Number((loopDelay.percentile(95) / 1e6).toFixed(2)),
      eventLoopMaxMs: Number((loopDelay.max / 1e6).toFixed(2)),
    };
  } finally {
    rmSafe(projectRoot);
  }
}

async function main() {
  const dataDir = makeTempDir("appdata");
  try {
    const scales = [1000, 5000, 10000, 25000];
    const results = [];
    for (const s of scales) {
      const r = await runScaleBenchmark(s, dataDir);
      results.push(r);
      console.log(JSON.stringify(r));
    }
    console.log("\nBENCHMARK_DEPENDENCY_INDEX_JSON=" + JSON.stringify(results));
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
