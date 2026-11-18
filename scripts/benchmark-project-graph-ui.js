/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createRequire } = require("node:module");

const {
  IndexPipelineManager,
  ProjectGraphHttpService,
  createProjectGraphQueryService,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  createDependencyIndexStage,
  createProjectGraphStage,
  createKnowledgeIndexStage,
  makeFileNodeId,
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

/**
 * Generates realistic multi-symbol modules (~5 nodes and ~8 edges per file)
 * so 25,000 files scales closely to ~125,000+ nodes and ~200,000+ edges.
 */
function createGraphBenchmarkProject(rootDir, fileCount) {
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: `bench-graph-${fileCount}`, version: "1.0.0", dependencies: { react: "^19.0.0" } })
  );
  fs.writeFileSync(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", strict: true } })
  );

  const dirs = 25;
  for (let d = 0; d < dirs; d++) {
    fs.mkdirSync(path.join(rootDir, "src", `mod_${d}`), { recursive: true });
  }

  for (let i = 0; i < fileCount; i++) {
    const d = i % dirs;
    const prev1 = Math.max(0, i - 1);
    const prev2 = Math.max(0, i - 3);
    const pkgImport = i % 5 === 0 ? "import { useMemo } from 'react';\n" : "";
    const imp1 = i > 0 ? `import { fn_${prev1}, helper_${prev1} } from '../mod_${prev1 % dirs}/file_${prev1}';\n` : "";
    const imp2 = i > 3 ? `import type { Cfg_${prev2} } from '../mod_${prev2 % dirs}/file_${prev2}';\n` : "";
    const bodyCall = i > 0 ? `fn_${prev1}(x) + helper_${prev1}(x)` : "x + 1";
    const typeRef = i > 3 ? `Cfg_${prev2}` : "number";

    const code =
      `${pkgImport}${imp1}${imp2}` +
      `export interface Cfg_${i} { id: number; }\n` +
      `export function helper_${i}(x: number): number { return x * 2; }\n` +
      `export function fn_${i}(x: number, _c?: ${typeRef}): number { return ${bodyCall}; }\n` +
      `export const CONST_${i} = ${i};\n`;

    fs.writeFileSync(path.join(rootDir, "src", `mod_${d}`, `file_${i}.ts`), code);
  }
}

async function compileClientGraphModules() {
  const outDir = path.resolve("client/node_modules/.cache/p10-bench-client");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: {
      graphSlice: path.resolve("client/src/redux/graphSlice/GraphSlice.ts"),
      layoutEngine: path.resolve(
        "client/src/components/home/debugPanel/components/ProjectGraph/layout/graphLayoutEngine.ts"
      ),
    },
    outdir: outDir,
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["react", "react-redux", "@reduxjs/toolkit", "axios"],
  });

  const graphSliceMod = clientRequire(path.join(outDir, "graphSlice.js"));
  const layoutMod = clientRequire(path.join(outDir, "layoutEngine.js"));
  return { outDir, graphSliceMod, layoutMod };
}

async function benchmarkFixture(fileCount, clientMods) {
  const benchRoot = path.resolve("node_modules/.cache/p10-bench-fixtures");
  fs.mkdirSync(benchRoot, { recursive: true });
  const projDir = fs.mkdtempSync(path.join(benchRoot, `g-${fileCount}-`));
  const canonicalRoot = fs.realpathSync(projDir);
  const dataDir = `${projDir}-data`;
  fs.mkdirSync(dataDir, { recursive: true });

  createGraphBenchmarkProject(canonicalRoot, fileCount);

  const pm = new IndexPipelineManager({ dataDir });
  pm.registerStages([
    createProjectDiscoveryStage(),
    createFileClassificationStage(),
    createSourceParsingStage(),
    createSymbolIndexStage(),
    createDependencyIndexStage(),
    createProjectGraphStage(),
    createKnowledgeIndexStage(),
  ]);

  const fakeLifecycle = {
    pipelineManager: pm,
    getProjectGraph(rootDir) {
      return createProjectGraphQueryService(rootDir);
    },
    listOpenProjects() {
      try {
        const st = pm.getProjectPipelineStatus(canonicalRoot);
        return [
          {
            projectRoot: canonicalRoot,
            canonicalRoot,
            projectName: path.basename(canonicalRoot),
            projectId: st.projectId,
            runtimeProjectId: st.runtimeProjectId ?? st.projectId,
          },
        ];
      } catch {
        return [];
      }
    },
  };

  try {
    await pm.startProjectIndexing(canonicalRoot, {
      dataDir,
      runtimeProjectId: `bench_g_${fileCount}`,
      autoSchedule: true,
    });
    await pm.waitForProjectIdle(canonicalRoot, 300000);

    const svc = new ProjectGraphHttpService(fakeLifecycle);
    const projectId = `bench_g_${fileCount}`;

    const tOv0 = performance.now();
    const overview = await svc.getOverview(projectId, { maxNodes: 120, maxEdges: 400 });
    const overviewMs = performance.now() - tOv0;

    // Redux merge + selector + layout timings
    const store = configureStore({
      reducer: { graphReducer: clientMods.graphSliceMod.default },
    });
    store.dispatch(clientMods.graphSliceMod.setActiveGraphProject(projectId));

    const tMerge0 = performance.now();
    store.dispatch(
      clientMods.graphSliceMod.setGraphOverviewLoaded({
        projectId,
        storageProjectId: overview.storageProjectId,
        projectName: overview.projectName,
        graphRevision: overview.graphRevision,
        graphStatus: overview.graphStatus,
        stale: overview.stale,
        rootNodeId: overview.rootNodeId,
        nodes: overview.nodes,
        edges: overview.edges,
        unresolvedDependencies: overview.unresolvedDependencies,
        stats: overview.stats,
        truncated: overview.truncated,
        truncationReason: overview.truncationReason,
      })
    );
    const overviewMergeMs = performance.now() - tMerge0;

    const layoutInputNodes = overview.nodes.map((n) => ({
      nodeId: n.nodeId,
      nodeType: n.nodeType,
      label: n.label,
      parentDir: n.parentDir,
      relativePath: n.relativePath,
    }));
    const layoutInputEdges = overview.edges.map((e) => ({
      fromNodeId: e.fromNodeId,
      toNodeId: e.toNodeId,
      edgeType: e.edgeType,
    }));

    const tLayFlow0 = performance.now();
    const posFlow = clientMods.layoutMod.computeGraphLayout({
      nodes: layoutInputNodes,
      edges: layoutInputEdges,
      mode: "dependency_flow",
      existingPositions: {},
      rootNodeId: overview.rootNodeId,
    });
    const layoutFlowMs = performance.now() - tLayFlow0;

    const tLayForce0 = performance.now();
    clientMods.layoutMod.computeGraphLayout({
      nodes: layoutInputNodes,
      edges: layoutInputEdges,
      mode: "force",
      existingPositions: {},
      rootNodeId: overview.rootNodeId,
    });
    const layoutForceMs = performance.now() - tLayForce0;

    store.dispatch(
      clientMods.graphSliceMod.setGraphPositions({ projectId, positions: posFlow })
    );

    // Search benchmark
    const targetFileQuery = `file_${Math.floor(fileCount / 2)}`;
    const tSearch0 = performance.now();
    const searchRes = await svc.searchNodes(projectId, { query: targetFileQuery, limit: 25 });
    const searchMs = performance.now() - tSearch0;
    const hitNodeId =
      searchRes.items[0]?.node.nodeId ??
      overview.nodes.find((n) => n.nodeType === "file")?.nodeId ??
      overview.rootNodeId;

    // Neighborhood expand + Redux merge + incremental layout
    const tNb0 = performance.now();
    const nb = await svc.getNeighborhood(projectId, {
      nodeId: hitNodeId,
      depth: 1,
      direction: "both",
      maxNodes: 80,
      maxEdges: 250,
    });
    const neighborhoodQueryMs = performance.now() - tNb0;

    const tNbMerge0 = performance.now();
    store.dispatch(
      clientMods.graphSliceMod.mergeNeighborhoodLoaded({
        projectId,
        rootNodeId: hitNodeId,
        graphRevision: nb.graphRevision,
        graphStatus: nb.graphStatus,
        stale: nb.stale,
        nodes: nb.nodes,
        edges: nb.edges,
        truncated: nb.truncated,
        truncationReason: nb.truncationReason,
      })
    );
    const neighborhoodMergeMs = performance.now() - tNbMerge0;

    // Selection + filter change + collapse timings
    const tSel0 = performance.now();
    store.dispatch(clientMods.graphSliceMod.selectGraphNode({ projectId, nodeId: hitNodeId }));
    const selectionMs = performance.now() - tSel0;

    const tFilt0 = performance.now();
    store.dispatch(
      clientMods.graphSliceMod.setGraphFilters({
        projectId,
        filters: { nodeTypes: ["file", "external_package"] },
      })
    );
    const filterChangeMs = performance.now() - tFilt0;
    store.dispatch(clientMods.graphSliceMod.resetGraphFilters(projectId));

    const tColl0 = performance.now();
    store.dispatch(clientMods.graphSliceMod.collapseGraphNode({ projectId, nodeId: hitNodeId }));
    const collapseMs = performance.now() - tColl0;

    // Path tracing across nearby chain file_10 -> file_7 (3 steps via reverse/forward)
    const fileNodes = overview.nodes.filter((n) => n.nodeType === "file" && n.fileId !== null);
    let pathTraceMs = 0;
    let pathFound = false;
    if (fileNodes.length >= 2) {
      const fromId = fileNodes[0].nodeId;
      const toId = makeFileNodeId(fileNodes[0].fileId > 3 ? fileNodes[0].fileId - 3 : fileNodes[fileNodes.length - 1].fileId);
      const tPath0 = performance.now();
      const pathRes = await svc.tracePath(projectId, {
        fromNodeId: fromId,
        toNodeId: toId,
        maxDepth: 5,
        direction: "both",
      });
      pathTraceMs = performance.now() - tPath0;
      pathFound = pathRes.found;
    }

    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

    return {
      files: fileCount,
      totalGraphNodes: overview.stats.totalNodeCount,
      totalGraphEdges: overview.stats.totalEdgeCount,
      loadedNodes: overview.nodes.length,
      loadedEdges: overview.edges.length,
      overviewQueryMs: Number(overviewMs.toFixed(2)),
      overviewMergeMs: Number(overviewMergeMs.toFixed(2)),
      layoutFlowMs: Number(layoutFlowMs.toFixed(2)),
      layoutForceMs: Number(layoutForceMs.toFixed(2)),
      neighborhoodQueryMs: Number(neighborhoodQueryMs.toFixed(2)),
      neighborhoodMergeMs: Number(neighborhoodMergeMs.toFixed(2)),
      searchMs: Number(searchMs.toFixed(2)),
      pathTraceMs: Number(pathTraceMs.toFixed(2)),
      pathFound,
      selectionMs: Number(selectionMs.toFixed(3)),
      filterChangeMs: Number(filterChangeMs.toFixed(3)),
      collapseMs: Number(collapseMs.toFixed(3)),
      rssMb,
    };
  } finally {
    await pm.shutdownPipeline().catch(() => {});
    rmSafe(projDir);
    rmSafe(dataDir);
  }
}

async function main() {
  const clientMods = await compileClientGraphModules();
  const sizes = [1000, 5000, 10000, 25000];
  const results = [];

  try {
    for (const s of sizes) {
      console.log(`Running Phase 10 Graph UI/API benchmark for ${s} files...`);
      const row = await benchmarkFixture(s, clientMods);
      results.push(row);
      console.log(JSON.stringify(row));
    }

    const outJson =
      "/Users/garik/.gemini/antigravity/brain/c5faf287-0324-44a5-b651-2edfc181eca2/scratch/p10-benchmark-results.json";
    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    fs.writeFileSync(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
    console.table(results);
  } finally {
    rmSafe(clientMods.outDir);
    rmSafe(path.resolve("node_modules/.cache/p10-bench-fixtures"));
  }
}

main().catch((err) => {
  console.error("BENCHMARK FAILED:", err);
  process.exit(1);
});
