/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  ProjectLifecycleController,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  createDependencyIndexStage,
  SOURCE_PARSING_STAGE_ID,
  SYMBOL_INDEX_STAGE_ID,
  DEPENDENCY_INDEX_STAGE_ID,
  traceModuleDependencyChain,
  traceBarrelExportTargets,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p57-${label}-`));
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

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await predicate();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeAllStages(overrides = {}) {
  return [
    createProjectDiscoveryStage(),
    createFileClassificationStage(),
    overrides.parseStage ?? createSourceParsingStage(),
    overrides.symStage ?? createSymbolIndexStage(),
    overrides.depStage ?? createDependencyIndexStage(),
  ];
}

async function testInternalResolutionConfigAndDynamic(dataDir) {
  process.stdout.write("1. Testing internal resolution, tsconfig/jsconfig/extends, packages, barrels & dynamic/require... ");
  const projectRoot = makeTempDir("resolve");
  const outsideDir = makeTempDir("outside");
  try {
    // Package.json with workspaces, imports `#...`, external deps
    writeFileSyncEnsure(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        name: "app-root",
        type: "module",
        workspaces: ["packages/*"],
        imports: {
          "#internal/*": "./src/internal/*.ts",
        },
        dependencies: {
          react: "^19.0.0",
          "@gorhom/bottom-sheet": "^5.0.0",
          lodash: "^4.17.21",
        },
      })
    );

    // Base & extended tsconfig (plus a circular child tsconfig diagnostic check!)
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.base.json"),
      `{\n  // JSONC comment allowed\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": {\n      "@/*": ["src/*"],\n    },\n  }\n}\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: {
          moduleResolution: "bundler",
          rootDirs: ["src/platform-a", "src/platform-b"],
        },
      })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.cycle.json"),
      JSON.stringify({ extends: "./tsconfig.cycle.json" })
    );

    // Workspace internal package
    writeFileSyncEnsure(
      path.join(projectRoot, "packages/shared/package.json"),
      JSON.stringify({
        name: "@company/shared",
        exports: { ".": "./src/index.ts", "./math": "./src/math.ts" },
      })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "packages/shared/src/index.ts"),
      `export * from "./math";\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "packages/shared/src/math.ts"),
      `export const add = (a: number, b: number) => a + b;\n`
    );

    // Direct node_modules package.json with exports restriction check (no recursive scan!)
    writeFileSyncEnsure(
      path.join(projectRoot, "node_modules/pkg-with-exports/package.json"),
      JSON.stringify({
        name: "pkg-with-exports",
        exports: { ".": "./dist/index.js" },
      })
    );

    // Target modules (relative, extensionless, explicit .mts/.json, dir index, barrel chains, rootDirs ambiguity)
    writeFileSyncEnsure(path.join(projectRoot, "src/internal/env.ts"), `export const ENV = "dev";\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/data/config.json"), `{"ok":true}\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/esm/util.mts"), `export const u = 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/ui/Button.tsx"), `export function Button() { return null; }\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/ui/Card.tsx"), `export default function Card() { return null; }\n`);
    writeFileSyncEnsure(
      path.join(projectRoot, "src/ui/nested/index.ts"),
      `export { Button } from "../Button";\nexport { default as Card } from "../Card";\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/ui/barrel.ts"),
      `export * from "./nested";\n`
    );
    // Cyclic barrel test
    writeFileSyncEnsure(path.join(projectRoot, "src/ui/cycA.ts"), `export * from "./cycB"; export const aVal = 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/ui/cycB.ts"), `export * from "./cycA";\n`);

    // Ambiguous rootDirs pair: `src/platform-a/Panel.tsx` & `src/platform-b/Panel.tsx`
    writeFileSyncEnsure(path.join(projectRoot, "src/platform-a/Panel.tsx"), `export const Panel = () => null;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/platform-b/Panel.tsx"), `export const Panel = () => null;\n`);

    // Blocked symlink outside root
    const outsideTarget = path.join(outsideDir, "outside.ts");
    writeFileSyncEnsure(outsideTarget, `export const secret = 1;\n`);
    fs.mkdirSync(path.join(projectRoot, "src/links"), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(projectRoot, "src/links/out.ts"));

    // Main entry importing everything
    writeFileSyncEnsure(
      path.join(projectRoot, "src/entry.ts"),
      `
import React from "react";
import BottomSheet from "@gorhom/bottom-sheet";
import debounce from "lodash/debounce";
import fsNode from "node:fs";
import type { ConfigJson } from "@/data/config.json";
import { ENV } from "#internal/env";
import { add } from "@company/shared";
import { Button, Card } from "./ui/barrel";
import { u } from "./esm/util.mts";
import missingMod from "./does-not-exist";
import undeclaredPkg from "totally-missing-npm-pkg";
import blockedSub from "pkg-with-exports/private";
import outsideEsc from "../../outside/secret";
import symlinkEsc from "./links/out";
import remoteMod from "https://example.com/mod.js";
import "./esm/util.mts";

const cjs = require("./data/config.json");
const dynVar = getDynName();
const cjsDyn = require(dynVar);
export async function loadDynamic() {
  const m1 = await import("./ui/Button");
  const m2 = await import(dynVar);
  return [m1, m2, cjs, cjsDyn];
}
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/platform-a/consumer.ts"),
      `import { Panel } from "./Panel";\nexport { Panel };\n`
    );

    const mgr = new IndexPipelineManager({ dataDir });
    mgr.registerStages(makeAllStages());
    await mgr.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await mgr.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[DEPENDENCY_INDEX_STAGE_ID].status, "completed");

    // Verify circular tsconfig diagnostic was recorded without crashing
    const cfgState = await core.getDependencyConfigState(projectRoot);
    assert.ok(cfgState?.diagnosticsJson?.includes("tsconfig_circular_extends"));

    const entryRec = await core.getFileByPath(projectRoot, "src/entry.ts");
    const entryDeps = await core.getFileDependencies(projectRoot, entryRec.fileId, { limit: 100 });

    const bySpec = new Map();
    for (const d of entryDeps) {
      if (!bySpec.has(d.sourceSpecifier)) bySpec.set(d.sourceSpecifier, []);
      bySpec.get(d.sourceSpecifier).push(d);
    }

    assert.equal(bySpec.get("react")?.[0]?.resolutionStatus, "resolved_external");
    assert.equal(bySpec.get("@gorhom/bottom-sheet")?.[0]?.resolvedPackageName, "@gorhom/bottom-sheet");
    assert.equal(bySpec.get("lodash/debounce")?.[0]?.resolvedPackageName, "lodash");
    assert.equal(bySpec.get("lodash/debounce")?.[0]?.resolvedSubpath, "debounce");
    assert.equal(bySpec.get("node:fs")?.[0]?.resolvedPackageName, "node:fs");
    assert.equal(bySpec.get("@/data/config.json")?.[0]?.resolutionStatus, "resolved_internal");
    assert.equal(bySpec.get("@/data/config.json")?.[0]?.dependencyKind, "type_import");
    assert.equal(bySpec.get("#internal/env")?.[0]?.resolutionStatus, "resolved_internal");
    assert.equal(bySpec.get("#internal/env")?.[0]?.dependencyKind, "package_import");

    // Workspace internal resolution -> resolved_internal with targetFileId AND packageName
    const wsDep = bySpec.get("@company/shared")?.[0];
    assert.equal(wsDep?.resolutionStatus, "resolved_internal");
    assert.equal(wsDep?.resolvedPackageName, "@company/shared");
    assert.ok(wsDep?.targetFileId > 0);

    // Barrel + direct + .mts + require + dynamic
    assert.equal(bySpec.get("./ui/barrel")?.[0]?.resolutionStatus, "resolved_internal");
    assert.equal(bySpec.get("./esm/util.mts")?.[0]?.resolutionStatus, "resolved_internal");
    assert.ok(entryDeps.some((d) => d.sourceSpecifier === "./esm/util.mts" && d.dependencyKind === "side_effect_import"));
    assert.ok(entryDeps.some((d) => d.sourceSpecifier === "./data/config.json" && d.dependencyKind === "require" && d.resolutionStatus === "resolved_internal"));
    assert.ok(entryDeps.some((d) => d.sourceSpecifier === "./ui/Button" && d.dependencyKind === "dynamic_import" && d.resolutionStatus === "resolved_internal"));

    // Unresolved, blocked & unsupported assertions
    assert.equal(bySpec.get("./does-not-exist")?.[0]?.resolutionStatus, "unresolved");
    assert.equal(bySpec.get("totally-missing-npm-pkg")?.[0]?.resolutionStatus, "unresolved");
    assert.equal(bySpec.get("pkg-with-exports/private")?.[0]?.resolutionStatus, "blocked");
    assert.equal(bySpec.get("../../outside/secret")?.[0]?.resolutionStatus, "blocked");
    assert.equal(bySpec.get("./links/out")?.[0]?.resolutionStatus, "blocked");
    assert.equal(bySpec.get("https://example.com/mod.js")?.[0]?.resolutionStatus, "unsupported");
    assert.ok(entryDeps.some((d) => d.sourceSpecifier === "<dynamic>" && d.resolutionStatus === "unsupported"));

    // Ambiguous rootDirs check
    const consRec = await core.getFileByPath(projectRoot, "src/platform-a/consumer.ts");
    const consDeps = await core.getFileDependencies(projectRoot, consRec.fileId);
    assert.equal(consDeps[0]?.resolutionStatus, "ambiguous");

    // Multi-level barrel export tracer + cyclic barrel safety
    const barrelRec = await core.getFileByPath(projectRoot, "src/ui/barrel.ts");
    const facade = {
      getFileDependencies: (id, o) => core.getFileDependencies(projectRoot, id, o),
      getFileDependents: (id, o) => core.getFileDependents(projectRoot, id, o),
      getExportsByFileId: (id, o) => core.getExportsByFileId(projectRoot, id, o),
    };
    const barrelChain = await traceBarrelExportTargets(facade, barrelRec.fileId, { maxDepth: 6 });
    assert.ok(barrelChain.resolvedExports.some((e) => e.exportedName === "Button"));
    assert.ok(barrelChain.resolvedExports.some((e) => e.exportedName === "Card"));

    const cycARec = await core.getFileByPath(projectRoot, "src/ui/cycA.ts");
    const cycTrace = await traceModuleDependencyChain(facade, cycARec.fileId, { maxDepth: 10 });
    assert.equal(cycTrace.cycleDetected, true);

    await mgr.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
    rmSafe(outsideDir);
  }
  console.log("OK");
}

async function testIncrementalCandidateResolutionAndConfigUpdates(dataDir) {
  process.stdout.write("2. Testing incremental target add/delete/rename, ambiguity clear, tsconfig change, README skip & isolation... ");
  const projA = makeTempDir("inc-a");
  const projB = makeTempDir("inc-b");
  try {
    writeFileSyncEnsure(path.join(projA, "package.json"), JSON.stringify({ name: "inc-a", dependencies: {} }));
    writeFileSyncEnsure(
      path.join(projA, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@alias/*": ["src/v1/*"] },
          rootDirs: ["src/r1", "src/r2"],
        },
      })
    );
    writeFileSyncEnsure(
      path.join(projA, "src/importer.ts"),
      `import { u } from "./lateUtils";\nimport { a } from "@alias/item";\nimport { p } from "./r1/Shared";\nexport const x = [u, a, p];\n`
    );
    writeFileSyncEnsure(path.join(projA, "src/v1/item.ts"), `export const a = 1;\n`);
    writeFileSyncEnsure(path.join(projA, "src/v2/item.ts"), `export const a = 2;\n`);
    writeFileSyncEnsure(path.join(projA, "src/r1/Shared.ts"), `export const p = 1;\n`);
    writeFileSyncEnsure(path.join(projA, "src/r2/Shared.ts"), `export const p = 2;\n`);
    writeFileSyncEnsure(path.join(projA, "src/r1/bridge.ts"), `export { p } from "./Shared";\n`);
    writeFileSyncEnsure(path.join(projA, "README.md"), `# Docs v1\n`);
    writeFileSyncEnsure(path.join(projB, "src/onlyB.ts"), `export const onlyB = 1;\n`);

    let depExecCount = 0;
    const rawDep = createDependencyIndexStage();
    const countedDep = {
      ...rawDep,
      execute: async (ctx) => {
        depExecCount += 1;
        return rawDep.execute(ctx);
      },
    };

    const mgr = new IndexPipelineManager({ dataDir });
    mgr.registerStages(makeAllStages({ depStage: countedDep }));
    await mgr.startProjectIndexing(projA, { revision: 1 });
    await mgr.startProjectIndexing(projB, { revision: 1 });
    await mgr.waitForProjectIdle(projA);
    await mgr.waitForProjectIdle(projB);
    assert.equal(depExecCount, 2);

    const impRec = await core.getFileByPath(projA, "src/importer.ts");
    const bridgeRec = await core.getFileByPath(projA, "src/r1/bridge.ts");

    // Initially `./lateUtils` is unresolved and bridge's `./Shared` is ambiguous
    let impDeps = await core.getFileDependencies(projA, impRec.fileId);
    assert.equal(impDeps.find((d) => d.sourceSpecifier === "./lateUtils")?.resolutionStatus, "unresolved");
    assert.equal((await core.getFileDependencies(projA, bridgeRec.fileId))[0]?.resolutionStatus, "ambiguous");

    // 1. Add missing target `src/lateUtils.ts` -> ONLY affected importer resolves it automatically!
    writeFileSyncEnsure(path.join(projA, "src/lateUtils.ts"), `export const u = 99;\n`);
    await mgr.invalidateFromChange(projA, [{ kind: "add", path: "src/lateUtils.ts", revision: 2 }]);
    await mgr.waitForProjectIdle(projA);
    impDeps = await core.getFileDependencies(projA, impRec.fileId);
    const lateRec = await core.getFileByPath(projA, "src/lateUtils.ts");
    const resolvedLate = impDeps.find((d) => d.sourceSpecifier === "./lateUtils");
    assert.equal(resolvedLate?.resolutionStatus, "resolved_internal");
    assert.equal(resolvedLate?.targetFileId, lateRec.fileId);
    // Reverse dependency lookup confirms importer -> lateUtils
    assert.equal((await core.getFileDependents(projA, lateRec.fileId)).length, 1);

    // 2. Delete one ambiguous rootDirs candidate `src/r2/Shared.ts` -> bridge's `./Shared` resolves!
    await fsp.unlink(path.join(projA, "src/r2/Shared.ts"));
    await mgr.invalidateFromChange(projA, [{ kind: "unlink", path: "src/r2/Shared.ts", revision: 3 }]);
    await mgr.waitForProjectIdle(projA);
    const shared1Rec = await core.getFileByPath(projA, "src/r1/Shared.ts");
    const bridgeAfter = (await core.getFileDependencies(projA, bridgeRec.fileId))[0];
    assert.equal(bridgeAfter?.resolutionStatus, "resolved_internal");
    assert.equal(bridgeAfter?.targetFileId, shared1Rec.fileId);

    // 3. Rename `src/lateUtils.ts` -> `src/lateUtilsV2.ts` -> importer goes back to unresolved!
    fs.renameSync(path.join(projA, "src/lateUtils.ts"), path.join(projA, "src/lateUtilsV2.ts"));
    await mgr.invalidateFromChange(projA, [
      { kind: "rename", path: "src/lateUtilsV2.ts", oldPath: "src/lateUtils.ts", revision: 4 },
    ]);
    await mgr.waitForProjectIdle(projA);
    impDeps = await core.getFileDependencies(projA, impRec.fileId);
    assert.equal(impDeps.find((d) => d.sourceSpecifier === "./lateUtils")?.resolutionStatus, "unresolved");

    // 4. Unrelated README.md edit must resolve 0 files and 0 dependencies
    writeFileSyncEnsure(path.join(projA, "README.md"), `# Docs v2\n`);
    await mgr.invalidateFromChange(projA, [{ kind: "change", path: "README.md", revision: 5 }]);
    await mgr.waitForProjectIdle(projA);
    const readmeMeta = JSON.parse(
      mgr.getStageStatus(projA, DEPENDENCY_INDEX_STAGE_ID).checkpointMeta
    );
    assert.equal(readmeMeta.filesResolved, 0);
    assert.equal(readmeMeta.dependenciesTotal, 0);

    // 5. Change tsconfig.json paths `@alias/*` -> `src/v2/*` re-resolves `@alias/item` to v2/item.ts!
    writeFileSyncEnsure(
      path.join(projA, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@alias/*": ["src/v2/*"] },
          rootDirs: ["src/r1", "src/r2"],
        },
      })
    );
    await mgr.invalidateFromChange(projA, [{ kind: "change", path: "tsconfig.json", revision: 6 }]);
    await mgr.waitForProjectIdle(projA);
    const v2ItemRec = await core.getFileByPath(projA, "src/v2/item.ts");
    impDeps = await core.getFileDependencies(projA, impRec.fileId);
    assert.equal(impDeps.find((d) => d.sourceSpecifier === "@alias/item")?.targetFileId, v2ItemRec.fileId);

    // 6. Change package.json dependencies -> missing npm package becomes resolved_external!
    writeFileSyncEnsure(
      path.join(projA, "src/ext.ts"),
      `import foo from "newly-declared-pkg";\nexport { foo };\n`
    );
    await mgr.invalidateFromChange(projA, [{ kind: "add", path: "src/ext.ts", revision: 7 }]);
    await mgr.waitForProjectIdle(projA);
    const extRec = await core.getFileByPath(projA, "src/ext.ts");
    assert.equal((await core.getFileDependencies(projA, extRec.fileId))[0]?.resolutionStatus, "unresolved");

    writeFileSyncEnsure(
      path.join(projA, "package.json"),
      JSON.stringify({ name: "inc-a", dependencies: { "newly-declared-pkg": "^1.0.0" } })
    );
    await mgr.invalidateFromChange(projA, [{ kind: "change", path: "package.json", revision: 8 }]);
    await mgr.waitForProjectIdle(projA);
    assert.equal((await core.getFileDependencies(projA, extRec.fileId))[0]?.resolutionStatus, "resolved_external");

    // 7. Classifier exclusion (ext.ts -> ext.d.ts) cleans its outgoing dependencies!
    fs.renameSync(path.join(projA, "src/ext.ts"), path.join(projA, "src/ext.d.ts"));
    await mgr.invalidateFromChange(projA, [
      { kind: "rename", path: "src/ext.d.ts", oldPath: "src/ext.ts", revision: 9 },
    ]);
    await mgr.waitForProjectIdle(projA);
    assert.equal((await core.getFileDependencies(projA, extRec.fileId)).length, 0);

    // Project B isolation check
    assert.equal((await core.listDependenciesByStatus(projB, { status: "unresolved" })).length, 0);

    await mgr.shutdownPipeline();
  } finally {
    rmSafe(projA);
    rmSafe(projB);
  }
  console.log("OK");
}

async function testRecoveryCancellationAndLifecycle(dataDir) {
  process.stdout.write("3. Testing restart recovery, cancellation & ProjectLifecycleController watcher sync... ");
  const projectRoot = makeTempDir("life");
  try {
    writeFileSyncEnsure(path.join(projectRoot, "src/helper.ts"), `export const h = 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/index.ts"), `import { h } from "./helper";\nexport { h };\n`);

    // A. Interrupted `running` state recovery
    const mgr1 = new IndexPipelineManager({ dataDir });
    mgr1.registerStages(makeAllStages());
    await mgr1.startProjectIndexing(projectRoot, { revision: 1 });
    await mgr1.waitForProjectIdle(projectRoot);
    await mgr1.shutdownPipeline();

    await core.openProjectStorage(projectRoot, { dataDir });
    const prev = await core.getStageState(projectRoot, DEPENDENCY_INDEX_STAGE_ID);
    await core.updateStageState(projectRoot, {
      stageId: DEPENDENCY_INDEX_STAGE_ID,
      stageVersion: prev.stageVersion,
      inputRevision: prev.inputRevision,
      inputFingerprint: prev.inputFingerprint,
      outputRevision: 0,
      status: "running",
      startedAtMs: Date.now() - 1000,
      retryCount: 0,
    });
    await core.closeProjectStorage(projectRoot);

    const controller = new ProjectLifecycleController({ dataDir });
    const handle = await controller.openProject(projectRoot, undefined, { dataDir, debounceMs: 50 });
    const canonicalRoot = handle.canonicalRoot;
    await handle.startupPromise;
    const status = await controller.pipelineManager.waitForProjectIdle(canonicalRoot);
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "completed");
    assert.equal(status.stages[DEPENDENCY_INDEX_STAGE_ID].status, "completed");

    // Live file addition resolves previously missing import automatically via watcher
    writeFileSyncEnsure(
      path.join(projectRoot, "src/index.ts"),
      `import { h } from "./helper";\nimport { liveMod } from "./liveMod";\nexport { h, liveMod };\n`
    );
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const st = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
      if (st?.status !== "completed") return false;
      const unres = await core.listDependenciesByStatus(canonicalRoot, { status: "unresolved" });
      return unres.some((d) => d.sourceSpecifier === "./liveMod");
    }, 10000, 80);

    writeFileSyncEnsure(path.join(projectRoot, "src/liveMod.ts"), `export const liveMod = 2;\n`);
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const st = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
      if (st?.status !== "completed") return false;
      const unres = await core.listDependenciesByStatus(canonicalRoot, { status: "unresolved" });
      return unres.length === 0;
    }, 10000, 80);

    await controller.shutdown();

    // B. Cancellation check on dependency-index
    for (let i = 0; i < 40; i += 1) {
      writeFileSyncEnsure(
        path.join(projectRoot, `src/fan_${i}.ts`),
        `import { h } from "./helper";\nexport const v_${i} = h;\n`
      );
    }
    const cancelMgr = new IndexPipelineManager({ dataDir });
    const depStage = createDependencyIndexStage({ batchSize: 5 });
    const slowDep = {
      ...depStage,
      execute: async (ctx) => {
        const wrappedStorage = {
          ...ctx.storage,
          listDependencyCandidatesCursor: async (opts) => {
            await new Promise((r) => setTimeout(r, 20));
            return ctx.storage.listDependencyCandidatesCursor(opts);
          },
        };
        return depStage.execute({ ...ctx, storage: wrappedStorage });
      },
    };
    cancelMgr.registerStages(makeAllStages({ depStage: slowDep }));
    await cancelMgr.startProjectIndexing(projectRoot, { revision: 2 });
    await new Promise((r) => setTimeout(r, 150));
    await cancelMgr.cancelStage(projectRoot, DEPENDENCY_INDEX_STAGE_ID, "test-cancel");
    await cancelMgr.waitForProjectIdle(projectRoot);
    const stCanc = cancelMgr.getStageStatus(projectRoot, DEPENDENCY_INDEX_STAGE_ID);
    assert.ok(stCanc.status === "cancelled" || stCanc.status === "completed");
    assert.equal(cancelMgr.getGlobalDiagnostics().activeStageCount, 0);
    await cancelMgr.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function main() {
  const dataDir = makeTempDir("appdata");
  try {
    await testInternalResolutionConfigAndDynamic(dataDir);
    await testIncrementalCandidateResolutionAndConfigUpdates(dataDir);
    await testRecoveryCancellationAndLifecycle(dataDir);
    console.log("\nALL PHASE 5.7 DEPENDENCY INDEX TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
