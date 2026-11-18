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
  SYMBOL_INDEX_STAGE_ID,
  decodeAstDocument,
  extractSymbolsFromAst,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p56-bench-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function buildVariedProject(rootDir, count) {
  for (let i = 0; i < count; i += 1) {
    const dir = path.join(rootDir, `src/mod_${Math.floor(i / 50)}`);
    fs.mkdirSync(dir, { recursive: true });
    const kind = i % 5;
    if (kind === 0) {
      // Utility module
      fs.writeFileSync(
        path.join(dir, `util_${i}.ts`),
        `export const VERSION_${i} = ${i};\nexport function compute_${i}(a: number, b: number) {\n  const sum = a + b;\n  return sum;\n}\nexport type Result_${i} = { value: number };\n`
      );
    } else if (kind === 1) {
      // React / RN component
      fs.writeFileSync(
        path.join(dir, `Card_${i}.tsx`),
        `import React, { useMemo } from "react";\nimport { View, Text } from "react-native";\nexport interface CardProps_${i} { title: string; }\nexport const Card_${i} = ({ title }: CardProps_${i}) => {\n  const upper = useMemo(() => title.toUpperCase(), [title]);\n  return <View><Text>{upper}</Text></View>;\n};\n`
      );
    } else if (kind === 2) {
      // Custom hook
      fs.writeFileSync(
        path.join(dir, `useData_${i}.ts`),
        `import { useState, useEffect } from "react";\nexport function useData_${i}(key: string) {\n  const [val, setVal] = useState(key);\n  useEffect(() => { setVal(key); }, [key]);\n  return val;\n}\n`
      );
    } else if (kind === 3) {
      // Class with members & nested function
      fs.writeFileSync(
        path.join(dir, `Repo_${i}.ts`),
        `import type { Result_${i - 3 >= 0 ? i - 3 : i} } from "./util_${i - 3 >= 0 ? i - 3 : i}";\nexport class Repo_${i} {\n  private readonly id = ${i};\n  public async load(arg: string) {\n    const trimmed = arg.trim();\n    function innerNorm(v: string) { return v; }\n    return innerNorm(trimmed);\n  }\n}\n`
      );
    } else {
      // Extensive barrel exports & re-exports
      fs.writeFileSync(
        path.join(dir, `index_${i}.ts`),
        `export * from "./util_${i - 4 >= 0 ? i - 4 : i}";\nexport { Card_${i - 3 >= 0 ? i - 3 : i} } from "./Card_${i - 3 >= 0 ? i - 3 : i}";\n`
      );
    }
  }
}

async function runBenchmark(fileCount, dataDir) {
  const projectRoot = makeTempDir(`scale-${fileCount}`);
  try {
    buildVariedProject(projectRoot, fileCount);

    // Phase A: Discovery + Classification + Parsing ONLY (isolated from Symbol Index measurement)
    const parseMgr = new IndexPipelineManager({ dataDir });
    parseMgr.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
    ]);
    await parseMgr.startProjectIndexing(projectRoot, { revision: 1 });
    await parseMgr.waitForProjectIdle(projectRoot, 120_000);

    // Detailed isolated phase timings on sample subset (up to 1,000 files) for breakdown reporting
    const sampleCandidates = await core.listSymbolCandidatesCursor(projectRoot, { limit: 1000 });
    let artifactReadMs = 0;
    let decompressMs = 0;
    let extractMs = 0;
    const sampleBundles = [];

    for (const c of sampleCandidates) {
      const tRead0 = performance.now();
      const art = await core.getAstArtifactByFileId(projectRoot, c.fileId);
      artifactReadMs += performance.now() - tRead0;
      if (!art) continue;

      const tDec0 = performance.now();
      const doc = decodeAstDocument(art.payload, art.compression);
      decompressMs += performance.now() - tDec0;

      const tExt0 = performance.now();
      const res = extractSymbolsFromAst(doc, "bench", c.fileId);
      extractMs += performance.now() - tExt0;
      sampleBundles.push(res);
    }
    void sampleBundles;
    await parseMgr.shutdownPipeline();

    // Phase B: Pure Symbol Index stage run (cold symbol extraction + SQLite persistence)
    const symMgr = new IndexPipelineManager({ dataDir });
    symMgr.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const rssBefore = process.memoryUsage().rss;
    const tCold0 = performance.now();

    await symMgr.startProjectIndexing(projectRoot, { revision: 1 });
    const statusCold = await symMgr.waitForProjectIdle(projectRoot, 120_000);

    const coldSymbolMs = performance.now() - tCold0;
    loopDelay.disable();
    const rssAfterCold = process.memoryUsage().rss;

    const coldMeta = JSON.parse(statusCold.stages[SYMBOL_INDEX_STAGE_ID].checkpointMeta || "{}");
    const stats = await core.getStorageStats(projectRoot);

    // Search latencies (exact + prefix)
    const tExact0 = performance.now();
    const exactHits = await core.findSymbolsByName(projectRoot, {
      name: `Card_${Math.min(fileCount - 4, 1)}`,
      exact: true,
      limit: 50,
    });
    const exactSearchMs = performance.now() - tExact0;

    const tPrefix0 = performance.now();
    const prefixHits = await core.findSymbolsByName(projectRoot, {
      name: "Card_",
      exact: false,
      limit: 50,
    });
    const prefixSearchMs = performance.now() - tPrefix0;

    // Unchanged full reuse pass
    const tReuse0 = performance.now();
    await symMgr.invalidateStage(
      projectRoot,
      SYMBOL_INDEX_STAGE_ID,
      "bench-reuse",
      { fullReset: true, affectedPaths: [], reasons: ["bench-reuse"] },
      { autoSchedule: true }
    );
    const reuseStatus = await symMgr.waitForProjectIdle(projectRoot);
    const reuseMs = performance.now() - tReuse0;
    const reuseMeta = JSON.parse(reuseStatus.stages[SYMBOL_INDEX_STAGE_ID].checkpointMeta || "{}");

    // 1-file incremental update (parse + symbol index)
    const oneRel = `src/mod_0/util_0.ts`;
    fs.appendFileSync(path.join(projectRoot, oneRel), `\nexport const oneInc = 1;\n`);
    const tOne0 = performance.now();
    await symMgr.invalidateFromChange(projectRoot, [{ kind: "change", path: oneRel, revision: 2 }]);
    await symMgr.waitForProjectIdle(projectRoot);
    const oneFileUpdateMs = performance.now() - tOne0;

    // 100-file burst update
    const burstEvents = [];
    for (let k = 0; k < 100; k += 1) {
      const idx = k * 5;
      if (idx >= fileCount) break;
      const rel = `src/mod_${Math.floor(idx / 50)}/util_${idx}.ts`;
      const abs = path.join(projectRoot, rel);
      if (fs.existsSync(abs)) {
        fs.appendFileSync(abs, `\nexport const burst_${k} = ${k};\n`);
        burstEvents.push({ kind: "change", path: rel, revision: 3 });
      }
    }
    const tBurst0 = performance.now();
    await symMgr.invalidateFromChange(projectRoot, burstEvents);
    await symMgr.waitForProjectIdle(projectRoot);
    const burst100Ms = performance.now() - tBurst0;

    await symMgr.shutdownPipeline();

    return {
      files: fileCount,
      symbolCount: stats.symbolCount,
      importCount: stats.importCount,
      exportCount: stats.exportCount,
      coldSymbolStageMs: Number(coldSymbolMs.toFixed(1)),
      filesPerSec: Number(((fileCount / coldSymbolMs) * 1000).toFixed(1)),
      sampleSizeForBreakdown: sampleCandidates.length,
      sampleAstReadMs: Number(artifactReadMs.toFixed(1)),
      sampleDecompressMs: Number(decompressMs.toFixed(1)),
      sampleTraverseExtractMs: Number(extractMs.toFixed(1)),
      exactSearchMs: Number(exactSearchMs.toFixed(2)),
      exactHitsCount: exactHits.length,
      prefixSearchMs: Number(prefixSearchMs.toFixed(2)),
      prefixHitsCount: prefixHits.length,
      unchangedReuseMs: Number(reuseMs.toFixed(1)),
      reusedFiles: reuseMeta.filesReused,
      oneFileIncMs: Number(oneFileUpdateMs.toFixed(1)),
      burst100Ms: Number(burst100Ms.toFixed(1)),
      astStoredBytes: stats.astTotalBytes,
      sqliteDbBytes: stats.dbBytes,
      extractedSymbolsReported: coldMeta.symbolsExtracted,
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
      const r = await runBenchmark(s, dataDir);
      results.push(r);
      console.log(JSON.stringify(r));
    }
    console.log("\nBENCHMARK_SYMBOL_INDEX_JSON=" + JSON.stringify(results));
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
