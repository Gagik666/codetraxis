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
  SOURCE_PARSING_STAGE_ID,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p55-bench-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function buildSampleProject(rootDir, eligibleCount) {
  for (let i = 0; i < eligibleCount; i += 1) {
    const dir = path.join(rootDir, `src/mod_${Math.floor(i / 50)}`);
    fs.mkdirSync(dir, { recursive: true });
    const kind = i % 4;
    if (kind === 0) {
      fs.writeFileSync(
        path.join(dir, `service_${i}.ts`),
        `import { helper_${i} } from "./helper_${i}";\nexport interface Item_${i} { readonly id: string; count: number; }\nexport class Service_${i} {\n  public async run(input: Item_${i}): Promise<number> {\n    return input.count + helper_${i}(${i});\n  }\n}\n`
      );
    } else if (kind === 1) {
      fs.writeFileSync(
        path.join(dir, `component_${i}.tsx`),
        `import React, { useMemo } from "react";\nexport const Widget_${i} = ({ title }: { title: string }) => {\n  const label = useMemo(() => title.toUpperCase(), [title]);\n  return <section data-id={${i}}><h3>{label}</h3></section>;\n};\n`
      );
    } else if (kind === 2) {
      fs.writeFileSync(
        path.join(dir, `helper_${i}.js`),
        `export function helper_${i}(val) {\n  return val * 2 + 1;\n}\n`
      );
    } else {
      fs.writeFileSync(
        path.join(dir, `panel_${i}.jsx`),
        `import React from "react";\nexport function Panel_${i}({ active }) {\n  return <div className={active ? "on" : "off"}>Item ${i}</div>;\n}\n`
      );
    }
  }

  const noiseCount = Math.max(20, Math.floor(eligibleCount * 0.05));
  fs.mkdirSync(path.join(rootDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "config"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "scripts"), { recursive: true });
  for (let j = 0; j < noiseCount; j += 1) {
    if (j % 3 === 0) {
      fs.writeFileSync(path.join(rootDir, `docs/note_${j}.md`), `# Note ${j}\n`);
    } else if (j % 3 === 1) {
      fs.writeFileSync(path.join(rootDir, `config/cfg_${j}.json`), `{"idx":${j}}\n`);
    } else {
      fs.writeFileSync(path.join(rootDir, `scripts/tool_${j}.py`), `def tool(): return ${j}\n`);
    }
  }
}

async function runScaleBenchmark(fileCount, dataDir) {
  const projectRoot = makeTempDir(`scale-${fileCount}`);
  try {
    buildSampleProject(projectRoot, fileCount);

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
    ]);

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const rssBefore = process.memoryUsage().rss;
    const t0 = performance.now();

    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await manager.waitForProjectIdle(projectRoot);

    const coldMs = performance.now() - t0;
    loopDelay.disable();
    const rssAfterCold = process.memoryUsage().rss;

    const parsingState = status.stages[SOURCE_PARSING_STAGE_ID];
    const meta = JSON.parse(parsingState.checkpointMeta || "{}");
    const stats = await core.getStorageStats(projectRoot);

    // Measure unchanged re-verification pass (hash check reuse without AST rewrite)
    const tReuse0 = performance.now();
    await manager.invalidateStage(
      projectRoot,
      SOURCE_PARSING_STAGE_ID,
      "bench-reuse",
      { fullReset: true, affectedPaths: [], reasons: ["bench-reuse"] },
      { autoSchedule: true }
    );
    const reuseStatus = await manager.waitForProjectIdle(projectRoot);
    const reuseMs = performance.now() - tReuse0;
    const reuseMeta = JSON.parse(reuseStatus.stages[SOURCE_PARSING_STAGE_ID].checkpointMeta || "{}");

    // Measure 10-file incremental edit
    const modEvents = [];
    for (let k = 0; k < 10; k += 1) {
      const rel = `src/mod_0/service_${k * 4}.ts`;
      const abs = path.join(projectRoot, rel);
      if (fs.existsSync(abs)) {
        fs.appendFileSync(abs, `\nexport const UPDATED_${k} = true;\n`);
        modEvents.push({ kind: "change", path: rel, revision: 2 });
      }
    }
    const tInc0 = performance.now();
    await manager.invalidateFromChange(projectRoot, modEvents);
    await manager.waitForProjectIdle(projectRoot);
    const incMs = performance.now() - tInc0;

    await manager.shutdownPipeline();

    return {
      eligibleFiles: fileCount,
      totalFilesDiscovered: stats.fileCount,
      parsedCompleted: meta.parsedCompleted,
      unsupported: meta.unsupported,
      coldTotalMs: Number(coldMs.toFixed(1)),
      filesPerSec: Number(((fileCount / coldMs) * 1000).toFixed(1)),
      reuseCheckMs: Number(reuseMs.toFixed(1)),
      reusedCached: reuseMeta.reusedCached,
      incremental10FilesMs: Number(incMs.toFixed(1)),
      astArtifactCount: stats.astArtifactCount,
      astStoredBytes: stats.astTotalBytes,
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
    const scales = [1000, 5000, 10000];
    const results = [];
    for (const s of scales) {
      const r = await runScaleBenchmark(s, dataDir);
      results.push(r);
      console.log(JSON.stringify(r));
    }
    console.log("\nBENCHMARK_SUMMARY_JSON=" + JSON.stringify(results));
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
