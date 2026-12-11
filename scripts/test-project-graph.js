/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  ProjectLifecycleController,
  PROJECT_GRAPH_STAGE_ID,
  PROJECT_GRAPH_STAGE_VERSION,
  createProjectGraphStage,
  createProjectGraphQueryService,
  makeProjectNodeId,
  makeDirectoryNodeId,
  makeFileNodeId,
  makeSymbolNodeId,
  makePackageNodeId,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p6-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function writeFileSyncEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

async function testIncrementalImporterCursorExhaustion() {
  const stage = createProjectGraphStage({ batchSize: 500 });
  const importerIds = Array.from({ length: 2_001 }, (_, index) => index + 2);
  const targetCursors = [];
  const syncedIds = [];
  const result = await stage.execute({
    signal: new AbortController().signal,
    previousCheckpointMeta: JSON.stringify({ graphVersion: PROJECT_GRAPH_STAGE_VERSION }),
    invalidationScope: {
      fullReset: false,
      affectedPaths: ["src/shared.ts"],
      renames: [],
    },
    resourceBudget: { maxBatchSize: 500 },
    inputRevision: 2,
    reportProgress() {},
    storage: {
      async getFilesByPaths() {
        return { records: [{ fileId: 1 }], missingPaths: [] };
      },
      async findImportersByTargetFileIds(_ids, limit, afterImporterFileId = 0) {
        targetCursors.push(afterImporterFileId);
        return importerIds.filter((id) => id > afterImporterFileId).slice(0, limit);
      },
      async findImportersByCandidatePaths() {
        return [];
      },
      async syncGraphFileStatesBatch(ids) {
        syncedIds.push(...ids);
        return { inserted: 0, updated: ids.length, unchanged: 0, deletedStale: 0, processed: ids.length };
      },
      async getGraphStats() {
        return { totalNodeCount: 0, totalEdgeCount: 0, unresolvedDependencyCount: 0 };
      },
      async verifyProjectGraph() {
        return { valid: true };
      },
    },
  });
  assert.deepEqual(targetCursors, [0, 1_001, 2_001]);
  assert.equal(new Set(syncedIds).size, 2_002);
  assert.equal(result.metrics.processed, 2_002);
}

async function waitFor(predicate, timeoutMs = 20000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

async function dispatchChangeAndWait(controller, canonicalRoot, changes, stageId) {
  const before = controller.pipelineManager.getProjectPipelineStatus(canonicalRoot);
  const revision = before.currentRevision + 1;
  const revisioned = changes.map((change) => ({ ...change, revision }));
  await controller.watcherAdapter.recordChanges(canonicalRoot, revisioned, revision);
  await controller.watcherAdapter.flushProject(canonicalRoot);
  await waitFor(() => {
    const stage = controller.pipelineManager.getStageStatus(canonicalRoot, stageId);
    return stage?.status === "completed" && stage.outputRevision >= revision;
  });
  await controller.pipelineManager.waitForProjectIdle(canonicalRoot);
  return revision;
}

async function testFullGraphPipelineAndQueries() {
  const tmp = makeTempDir("queries");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "graph-test-app", dependencies: { react: "^19.0.0" } }, null, 2)
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: { "@core/*": ["src/core/*"] },
        },
      },
      null,
      2
    )
  );
  writeFileSyncEnsure(path.join(projectRoot, "README.md"), "# Graph Test App\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/service.ts"),
    [
      "export class DataService {",
      "  run(): number {",
      "    return 42;",
      "  }",
      "}",
      "export const helperVal = 1;",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/index.ts"),
    "export { DataService } from './service';\nexport * from './cycleB';\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/cycleA.ts"),
    "import { cycleB } from './cycleB';\nexport const cycleA = () => cycleB();\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/cycleB.ts"),
    "import { cycleA } from './cycleA';\nexport const cycleB = () => cycleA();\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/app.ts"),
    [
      "import React from 'react';",
      "import type { DataService as DataServiceType } from './core/service';",
      "import { DataService } from './core/service';",
      "import { cycleA } from '@core/cycleA';",
      "import { nope } from './does-not-exist';",
      "export function main() {",
      "  return [React, DataService, cycleA, nope] as unknown as DataServiceType;",
      "}",
    ].join("\n")
  );
  writeFileSyncEnsure(path.join(projectRoot, "src/isolated.ts"), "export const lonely = true;\n");

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;

    const status = await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    assert.equal(status.stages[PROJECT_GRAPH_STAGE_ID].status, "completed");

    const graph = controller.getProjectGraph(projectRoot);
    const projectId = status.projectId;

    // 1. Project & Directory & File & Package deterministic IDs
    const projNode = await graph.getNode(makeProjectNodeId(projectId));
    assert.ok(projNode);
    assert.equal(projNode.nodeType, "project");
    assert.ok(!projNode.nodeId.includes(projectRoot), "Node IDs must not expose absolute paths");

    const coreDirNode = await graph.getNode(makeDirectoryNodeId(projectId, "src/core"));
    assert.ok(coreDirNode);
    assert.equal(coreDirNode.nodeType, "directory");
    assert.equal(coreDirNode.relativePath, "src/core");

    const coreDirByEntity = await graph.getNodeByEntity("directory", "src/core");
    assert.deepEqual(coreDirByEntity, coreDirNode);

    const reactPkgNode = await graph.getNode(makePackageNodeId(projectId, "react"));
    assert.ok(reactPkgNode);
    assert.equal(reactPkgNode.nodeType, "external_package");
    assert.equal(reactPkgNode.packageName, "react");

    const appFile = await core.getFileByPath(handle.canonicalRoot, "src/app.ts");
    const serviceFile = await core.getFileByPath(handle.canonicalRoot, "src/core/service.ts");
    const cycleAFile = await core.getFileByPath(handle.canonicalRoot, "src/core/cycleA.ts");
    const cycleBFile = await core.getFileByPath(handle.canonicalRoot, "src/core/cycleB.ts");
    const isolatedFile = await core.getFileByPath(handle.canonicalRoot, "src/isolated.ts");
    const readmeFile = await core.getFileByPath(handle.canonicalRoot, "README.md");
    assert.ok(appFile && serviceFile && cycleAFile && cycleBFile && isolatedFile && readmeFile);

    const appFileNode = await graph.getNode(makeFileNodeId(appFile.fileId));
    assert.ok(appFileNode);
    assert.equal(appFileNode.nodeType, "file");
    assert.equal(appFileNode.relativePath, "src/app.ts");

    // 2. Symbols & Nested contains_symbol
    const serviceSymbols = await graph.getSymbolsInFile(serviceFile.fileId);
    const dataServiceSym = serviceSymbols.find((s) => s.label === "DataService");
    const runMethodSym = serviceSymbols.find((s) => s.label === "run");
    assert.ok(dataServiceSym && runMethodSym);
    const classOut = await graph.getOutgoingEdges(dataServiceSym.nodeId, {
      edgeTypes: ["contains_symbol"],
    });
    assert.equal(classOut.length, 1);
    assert.equal(classOut[0].toNodeId, runMethodSym.nodeId);

    // 3. Imports: internal, package, alias, type-only filter, unambiguous imports_symbol, reexports
    const appOutAll = await graph.getOutgoingEdges(appFileNode.nodeId);
    assert.ok(
      appOutAll.some((e) => e.edgeType === "imports_module" && e.toNodeId === makeFileNodeId(serviceFile.fileId))
    );
    assert.ok(
      appOutAll.some((e) => e.edgeType === "imports_module" && e.toNodeId === makeFileNodeId(cycleAFile.fileId))
    );
    assert.ok(
      appOutAll.some((e) => e.edgeType === "depends_on_package" && e.toNodeId === reactPkgNode.nodeId)
    );
    assert.ok(
      appOutAll.some((e) => e.edgeType === "imports_symbol" && e.toNodeId === dataServiceSym.nodeId)
    );
    // Unresolved must NOT appear by default or create fake file nodes
    assert.ok(!appOutAll.some((e) => e.edgeType === "unresolved_dependency"));

    const appOutNonType = await graph.getOutgoingEdges(appFileNode.nodeId, {
      includeTypeOnly: false,
      edgeTypes: ["imports_module"],
    });
    assert.ok(appOutNonType.every((e) => !e.isTypeOnly));

    const indexFile = await core.getFileByPath(handle.canonicalRoot, "src/core/index.ts");
    const indexOut = await graph.getOutgoingEdges(makeFileNodeId(indexFile.fileId), {
      edgeTypes: ["reexports_module"],
    });
    assert.equal(indexOut.length, 2);

    // 4. Explicit unresolved dependencies (no fake file nodes)
    const unresolved = await graph.listUnresolvedDependencies({ fileId: appFile.fileId });
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].sourceSpecifier, "./does-not-exist");

    // 5. Cycle-safe Bounded BFS neighborhood & truncation caps
    const cycBfs = await graph.getNeighborhood({
      rootNodeId: makeFileNodeId(cycleAFile.fileId),
      depth: 10, // hard-clamped to 5 cleanly
      direction: "outgoing",
      edgeTypes: ["imports_module"],
    });
    assert.equal(cycBfs.depth, 5);
    assert.equal(cycBfs.nodes.length, 2);

    const cappedBfs = await graph.getNeighborhood({
      rootNodeId: projNode.nodeId,
      depth: 5,
      maxNodes: 3,
    });
    assert.equal(cappedBfs.truncated, true);
    assert.ok(cappedBfs.nodes.length <= 3);

    // 6. Path finding (file -> transitive cycle -> symbol)
    const pathRes = await graph.findPath({
      fromNodeId: appFileNode.nodeId,
      toNodeId: makeSymbolNodeId(runMethodSym.entityId),
      maxDepth: 5,
      direction: "outgoing",
    });
    assert.equal(pathRes.found, true);
    assert.equal(pathRes.nodes[0].nodeId, appFileNode.nodeId);
    assert.equal(pathRes.nodes[pathRes.nodes.length - 1].nodeId, runMethodSym.nodeId);

    // 7. Stats, Isolated files, High-degree nodes, Related files for symbol
    const stats = await graph.getStats();
    assert.equal(stats.projectNodeCount, 1);
    assert.ok(stats.directoryNodeCount >= 2);
    assert.equal(stats.fileNodeCount, 9);
    assert.equal(stats.externalPackageNodeCount, 1);
    assert.equal(stats.unresolvedDependencyCount, 1);
    assert.equal(stats.trackedFileStateCount, stats.directoryNodeCount + stats.fileNodeCount);

    const isolated = await graph.listIsolatedFiles();
    assert.ok(isolated.some((n) => n.relativePath === "src/isolated.ts"));
    assert.ok(isolated.some((n) => n.relativePath === "README.md"));

    const highDeg = await graph.listHighDegreeNodes({ limit: 5 });
    assert.ok(highDeg.length > 0);
    assert.ok(highDeg[0].totalDegree >= highDeg[highDeg.length - 1].totalDegree);

    const relSym = await graph.getFilesRelatedToSymbol(dataServiceSym.entityId);
    assert.ok(relSym.some((r) => r.relationKind === "declaring_file" && r.fileNode.fileId === serviceFile.fileId));
    assert.ok(relSym.some((r) => r.relationKind === "direct_importer" && r.fileNode.fileId === appFile.fileId));

    const verify = await graph.verify(PROJECT_GRAPH_STAGE_VERSION);
    assert.equal(verify.valid, true);

    await handle.close();

    // 8. Restart persistence & deterministic identity preservation
    const controller2 = new ProjectLifecycleController();
    try {
      const handle2 = await controller2.openProject(projectRoot, undefined, { dataDir });
      await handle2.startupPromise;
      const st2 = await controller2.pipelineManager.waitForProjectIdle(handle2.canonicalRoot);
      assert.equal(st2.stages[PROJECT_GRAPH_STAGE_ID].status, "completed");
      const graph2 = controller2.getProjectGraph(projectRoot);
      const serviceSyms2 = await graph2.getSymbolsInFile(serviceFile.fileId);
      const dataServiceSym2 = serviceSyms2.find((s) => s.label === "DataService");
      assert.equal(dataServiceSym2.nodeId, dataServiceSym.nodeId);
      assert.equal(
        (await graph2.getNode(coreDirNode.nodeId)).nodeId,
        coreDirNode.nodeId
      );
      await handle2.close();
    } finally {
      await controller2.shutdown();
    }
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testIncrementalUpdatesAndLifecycle() {
  const tmp = makeTempDir("incremental");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  writeFileSyncEnsure(path.join(projectRoot, "package.json"), JSON.stringify({ name: "inc-app" }));
  writeFileSyncEnsure(path.join(projectRoot, "README.md"), "# Initial README\n");
  writeFileSyncEnsure(path.join(projectRoot, "src/b.ts"), "export function greet() { return 'hi'; }\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/a.ts"),
    "import { greet } from './b';\nimport { aliasFn } from '@u/alias';\nexport const out = [greet, aliasFn];\n"
  );

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);

    const graph = controller.getProjectGraph(projectRoot);
    const fileA = await core.getFileByPath(handle.canonicalRoot, "src/a.ts");
    const fileB = await core.getFileByPath(handle.canonicalRoot, "src/b.ts");
    const prevStats = await graph.getStats();
    assert.equal(prevStats.unresolvedDependencyCount, 1);

    // 1. Modify unrelated README.md -> graph nodes/edges untouched
    writeFileSyncEnsure(path.join(projectRoot, "README.md"), "# Updated README\nExtra text.\n");
    await new Promise((r) => setTimeout(r, 350));
    await controller.watcherAdapter.flushProject(handle.canonicalRoot).catch(() => {});
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const afterReadmeStats = await graph.getStats();
    assert.equal(afterReadmeStats.totalEdgeCount, prevStats.totalEdgeCount);
    assert.equal(afterReadmeStats.totalNodeCount, prevStats.totalNodeCount);

    // 2. Add file & edit tsconfig.json -> alias dependency resolves!
    writeFileSyncEnsure(
      path.join(projectRoot, "src/utils/alias.ts"),
      "export function aliasFn() { return 1; }\n"
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@u/*": ["src/utils/*"] } } })
    );
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [
        { kind: "add", path: "src/utils/alias.ts", isDir: false },
        { kind: "change", path: "tsconfig.json", isDir: false },
      ],
      PROJECT_GRAPH_STAGE_ID
    );
    await waitFor(async () => {
      const pg = controller.pipelineManager.getStageStatus(
        handle.canonicalRoot,
        PROJECT_GRAPH_STAGE_ID
      );
      if (!pg || pg.status !== "completed") return false;
      const unresolved = await graph.listUnresolvedDependencies({ fileId: fileA.fileId });
      return unresolved.length === 0;
    });

    const aliasFile = await core.getFileByPath(handle.canonicalRoot, "src/utils/alias.ts");
    assert.ok(aliasFile);
    const aEdges = await graph.getOutgoingEdges(makeFileNodeId(fileA.fileId), {
      edgeTypes: ["imports_module"],
    });
    assert.ok(aEdges.some((e) => e.toNodeId === makeFileNodeId(aliasFile.fileId)));

    // 3. Live FS rename src/b.ts -> src/b_moved.ts updates graph topology cleanly
    fs.renameSync(path.join(projectRoot, "src/b.ts"), path.join(projectRoot, "src/b_moved.ts"));
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "rename", oldPath: "src/b.ts", path: "src/b_moved.ts", isDir: false }],
      PROJECT_GRAPH_STAGE_ID
    );
    await waitFor(async () => {
      const oldNode = await graph.getNodeByEntity("file", "src/b.ts");
      const newNode = await graph.getNodeByEntity("file", "src/b_moved.ts");
      return oldNode === null && newNode !== null;
    });

    // 4. Delete src/utils/alias.ts -> file removed from graph, @u/alias unresolved reappears cleanly, verify passes
    fs.unlinkSync(path.join(projectRoot, "src/utils/alias.ts"));
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "unlink", path: "src/utils/alias.ts", isDir: false }],
      PROJECT_GRAPH_STAGE_ID
    );
    await waitFor(async () => {
      const node = await graph.getNode(makeFileNodeId(aliasFile.fileId));
      const unresolved = await graph.listUnresolvedDependencies({ fileId: fileA.fileId });
      return (
        node === null &&
        unresolved.some((u) => u.sourceSpecifier === "@u/alias") &&
        unresolved.some((u) => u.sourceSpecifier === "./b")
      );
    });

    const verifyAfter = await graph.verify(PROJECT_GRAPH_STAGE_VERSION);
    assert.equal(verifyAfter.valid, true);
    await handle.close();

    // 5. Explicit pipeline rename event preserves file:<id> & updates graph node label/path cleanly
    await controller.pipelineManager.startProjectIndexing(handle.canonicalRoot, { dataDir });
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const movedBefore = await core.getFileByPath(handle.canonicalRoot, "src/b_moved.ts");
    assert.ok(movedBefore);
    fs.renameSync(
      path.join(projectRoot, "src/b_moved.ts"),
      path.join(projectRoot, "src/b_final.ts")
    );
    await controller.pipelineManager.invalidateFromChange(handle.canonicalRoot, [
      { kind: "rename", oldPath: "src/b_moved.ts", path: "src/b_final.ts", revision: 999 },
    ]);
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const finalNode = await controller
      .getProjectGraph(projectRoot)
      .getNode(makeFileNodeId(movedBefore.fileId));
    assert.ok(finalNode);
    assert.equal(finalNode.relativePath, "src/b_final.ts");
    assert.equal(finalNode.fileId, movedBefore.fileId);
    assert.ok(fileB);
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testSelfRepositoryGraph() {
  const repoRoot = path.resolve(__dirname, "..");
  const dataDir = makeTempDir("self");
  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(repoRoot, undefined, { dataDir });
    await handle.startupPromise;
    const stSelf = await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    assert.equal(stSelf.stages[PROJECT_GRAPH_STAGE_ID].status, "completed");

    const graph = createProjectGraphQueryService(handle.canonicalRoot);
    const stats = await graph.getStats();
    const verify = await graph.verify(PROJECT_GRAPH_STAGE_VERSION);
    assert.equal(verify.valid, true);
    assert.ok(stats.fileNodeCount > 50);
    assert.ok(stats.symbolNodeCount > 100);
    assert.ok(stats.importsModuleEdgeCount > 50);
    console.log("Self repo graph stats:", JSON.stringify({
      files: stats.fileNodeCount,
      dirs: stats.directoryNodeCount,
      symbols: stats.symbolNodeCount,
      pkgs: stats.externalPackageNodeCount,
      importsModule: stats.importsModuleEdgeCount,
      importsSymbol: stats.importsSymbolEdgeCount,
      dependsOnPackage: stats.dependsOnPackageEdgeCount,
      unresolved: stats.unresolvedDependencyCount,
      valid: verify.valid,
    }));
    await handle.close();
  } finally {
    await controller.shutdown();
    rmSafe(dataDir);
  }
}

(async () => {
  await testIncrementalImporterCursorExhaustion();
  console.log("PASS testIncrementalImporterCursorExhaustion");
  await testFullGraphPipelineAndQueries();
  console.log("PASS testFullGraphPipelineAndQueries");
  await testIncrementalUpdatesAndLifecycle();
  console.log("PASS testIncrementalUpdatesAndLifecycle");
  await testSelfRepositoryGraph();
  console.log("PASS testSelfRepositoryGraph");
  console.log("ALL Phase 6 Project Graph integration tests PASSED");
})().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
