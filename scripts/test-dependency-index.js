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
  createProjectGraphStage,
  createKnowledgeIndexStage,
  createProjectKnowledgeService,
  SOURCE_PARSING_STAGE_ID,
  SYMBOL_INDEX_STAGE_ID,
  DEPENDENCY_INDEX_STAGE_ID,
  traceModuleDependencyChain,
  traceBarrelExportTargets,
} = require("../server/dist/utils/indexer");
const {
  createReferenceIndexStage,
} = require("../server/dist/utils/indexer/stages/referenceIndexStage");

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
    writeFileSyncEnsure(
      path.join(projectRoot, "src/runtime-package/package.json"),
      JSON.stringify({ types: "./index.d.ts", main: "./index.js" })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/runtime-package/index.d.ts"),
      `export declare const runtimeValue: string;\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/runtime-package/index.js"),
      `export const runtimeValue = "runtime";\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/types-only-package/package.json"),
      JSON.stringify({ types: "./index.d.ts" })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/types-only-package/index.d.ts"),
      `export declare const declarationOnly: string;\n`
    );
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
import { runtimeValue } from "./runtime-package";
import type { runtimeValue as RuntimeValueType } from "./runtime-package";
import { declarationOnly } from "./types-only-package";
import type { declarationOnly as DeclarationOnlyType } from "./types-only-package";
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
    const runtimePackageDeps = bySpec.get("./runtime-package") ?? [];
    const runtimeTarget = await core.getFileByPath(projectRoot, "src/runtime-package/index.js");
    const typeTarget = await core.getFileByPath(projectRoot, "src/runtime-package/index.d.ts");
    assert.equal(runtimePackageDeps.find((d) => !d.isTypeOnly)?.targetFileId, runtimeTarget.fileId);
    assert.equal(runtimePackageDeps.find((d) => d.isTypeOnly)?.targetFileId, typeTarget.fileId);
    const typesOnlyDeps = bySpec.get("./types-only-package") ?? [];
    assert.equal(typesOnlyDeps.find((d) => !d.isTypeOnly)?.resolutionStatus, "unresolved");
    const declarationOnlyTarget = await core.getFileByPath(projectRoot, "src/types-only-package/index.d.ts");
    assert.equal(typesOnlyDeps.find((d) => d.isTypeOnly)?.targetFileId, declarationOnlyTarget.fileId);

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

async function testDeclarationPagination(dataDir) {
  process.stdout.write("1b. Testing exhaustive import/export pagination beyond 2,000 declarations... ");
  const projectRoot = makeTempDir("declaration-pages");
  try {
    writeFileSyncEnsure(path.join(projectRoot, "package.json"), JSON.stringify({ name: "declaration-pages" }));
    const declarations = Array.from(
      { length: 2005 },
      (_, index) => `import "./missing-${String(index).padStart(4, "0")}";`
    );
    declarations.push(`import type { MissingType } from "./missing-type";`);
    declarations.push(`export { missingValue } from "./missing-export";`);
    declarations.push(`export const lazy = () => import("./missing-dynamic");`);
    writeFileSyncEnsure(path.join(projectRoot, "src/many.ts"), `${declarations.join("\n")}\n`);

    const mgr = new IndexPipelineManager({ dataDir });
    mgr.registerStages(makeAllStages());
    await mgr.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await mgr.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[DEPENDENCY_INDEX_STAGE_ID].status, "completed");

    const file = await core.getFileByPath(projectRoot, "src/many.ts");
    const importPages = [];
    for (let offset = 0;; offset += 1000) {
      const page = await core.getImportsByFileId(projectRoot, file.fileId, { limit: 1000, offset });
      importPages.push(...page);
      if (page.length < 1000) break;
    }
    const exportPages = [];
    for (let offset = 0;; offset += 1000) {
      const page = await core.getExportsByFileId(projectRoot, file.fileId, { limit: 1000, offset });
      exportPages.push(...page);
      if (page.length < 1000) break;
    }
    const counts = await core.getDependencyCounts(projectRoot, file.fileId);
    assert.equal(importPages.length, 2007);
    assert.equal(exportPages.filter((record) => record.sourceSpecifier === "./missing-export").length, 1);
    assert.equal(counts.total, 2008);
    assert.equal(counts.unresolved, 2008);
    assert.equal(new Set(importPages.map((record) => record.importId)).size, importPages.length);
    await mgr.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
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
    writeFileSyncEnsure(path.join(projA, "src/v1/user.ts"), `export function getUser() { return "v1"; }\n`);
    writeFileSyncEnsure(path.join(projA, "src/v2/user.ts"), `export function getUser() { return "v2"; }\n`);
    writeFileSyncEnsure(
      path.join(projA, "src/user-runner.ts"),
      `import { getUser } from "@alias/user";\nexport function runUser() { return getUser(); }\n`
    );
    writeFileSyncEnsure(path.join(projA, "src/r1/Shared.ts"), `export const p = 1;\n`);
    writeFileSyncEnsure(path.join(projA, "src/r2/Shared.ts"), `export const p = 2;\n`);
    writeFileSyncEnsure(path.join(projA, "src/r1/bridge.ts"), `export { p } from "./Shared";\n`);
    writeFileSyncEnsure(path.join(projA, "README.md"), `# Docs v1\n`);
    writeFileSyncEnsure(path.join(projA, "src/dir-target/value.ts"), `export const value = 1;\n`);
    writeFileSyncEnsure(
      path.join(projA, "src/dir-importer.ts"),
      `import { value } from "./dir-target/value"; export { value };\n`
    );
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
    mgr.registerStages([
      ...makeAllStages({ depStage: countedDep }),
      createReferenceIndexStage(),
      createProjectGraphStage(),
      createKnowledgeIndexStage(),
    ]);
    await mgr.startProjectIndexing(projA, { revision: 1 });
    await mgr.startProjectIndexing(projB, { revision: 1 });
    await mgr.waitForProjectIdle(projA);
    await mgr.waitForProjectIdle(projB);
    assert.equal(depExecCount, 2);

    const impRec = await core.getFileByPath(projA, "src/importer.ts");
    const bridgeRec = await core.getFileByPath(projA, "src/r1/bridge.ts");
    const userRunnerRec = await core.getFileByPath(projA, "src/user-runner.ts");
    const v1UserRec = await core.getFileByPath(projA, "src/v1/user.ts");
    const v2UserRec = await core.getFileByPath(projA, "src/v2/user.ts");
    const v1GetUser = (await core.findSymbolsByName(projA, { name: "getUser", exact: true, limit: 10 }))
      .find((symbol) => symbol.fileId === v1UserRec.fileId);
    const v2GetUser = (await core.findSymbolsByName(projA, { name: "getUser", exact: true, limit: 10 }))
      .find((symbol) => symbol.fileId === v2UserRec.fileId);
    assert.ok(v1GetUser && v2GetUser);
    const runUser = (await core.findSymbolsByName(projA, { name: "runUser", exact: true, limit: 10 }))[0];
    assert.ok(runUser);
    const knowledge = createProjectKnowledgeService(projA, mgr);
    const initialContentHash = userRunnerRec.contentHash;
    const initialParse = (await core.getParseResultsByFileIds(projA, [userRunnerRec.fileId]))[0];
    let userRefs = await core.queryOutgoingReferences(projA, userRunnerRec.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    const initialGetUserRef = userRefs.find((reference) => reference.sourceName === "getUser");
    assert.equal(initialGetUserRef?.targetSymbolId, v1GetUser.symbolId);
    assert.equal(initialGetUserRef?.fromSymbolId, runUser.symbolId);
    assert.equal(initialGetUserRef?.resolutionStatus, "resolved");
    assert.equal(initialGetUserRef?.provenance, "call_expr");
    const initialReferenceId = initialGetUserRef.referenceId;
    const initialGraph = await core.getGraphEdges(projA, `sym:${runUser.symbolId}`, {
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      limit: 20,
    });
    assert.ok(initialGraph.some((edge) => edge.toNodeId === `sym:${v1GetUser.symbolId}`));
    const v1Context = await knowledge.buildProjectContext("runUser getUser", { maxTokens: 4000 });
    assert.ok(v1Context.excerpts.some((excerpt) => excerpt.relativePath === "src/v1/user.ts"));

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
    assert.equal(
      (await core.getFileDependencies(projA, userRunnerRec.fileId))
        .find((dependency) => dependency.sourceSpecifier === "@alias/user")?.targetFileId,
      v2UserRec.fileId
    );
    const parseAfterRetarget = (await core.getParseResultsByFileIds(projA, [userRunnerRec.fileId]))[0];
    assert.equal(parseAfterRetarget.parseFingerprint, initialParse.parseFingerprint);
    assert.equal((await core.getFileByPath(projA, "src/user-runner.ts")).contentHash, initialContentHash);
    userRefs = await core.queryOutgoingReferences(projA, userRunnerRec.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    assert.equal(userRefs.find((reference) => reference.sourceName === "getUser")?.targetSymbolId, v2GetUser.symbolId);
    assert.ok(!userRefs.some((reference) => reference.targetSymbolId === v1GetUser.symbolId));
    assert.equal((await core.getReferenceIndexFile(projA, userRunnerRec.fileId)).indexStatus, "indexed");
    const graphEdges = await core.getGraphEdges(projA, `sym:${runUser.symbolId}`, {
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      limit: 20,
    });
    assert.ok(graphEdges.some((edge) => edge.toNodeId === `sym:${v2GetUser.symbolId}`));
    assert.ok(!graphEdges.some((edge) => edge.toNodeId === `sym:${v1GetUser.symbolId}`));
    const v2Context = await knowledge.buildProjectContext("runUser getUser", { maxTokens: 4000 });
    assert.ok(v2Context.excerpts.some((excerpt) => excerpt.relativePath === "src/v2/user.ts"));
    assert.ok(v2Context.relationships.some((relationship) =>
      relationship.fromNodeId === `sym:${runUser.symbolId}` &&
      relationship.toNodeId === `sym:${v2GetUser.symbolId}` &&
      relationship.edgeType === "calls_symbol"
    ));
    assert.ok(!v2Context.relationships.some((relationship) =>
      relationship.fromNodeId === `sym:${runUser.symbolId}` &&
      relationship.toNodeId === `sym:${v1GetUser.symbolId}` &&
      relationship.edgeType === "calls_symbol"
    ));

    // Retarget back without touching the importer: references, graph, and ContextPack follow v1 again.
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
    await mgr.invalidateFromChange(projA, [{ kind: "change", path: "tsconfig.json", revision: 7 }]);
    await mgr.waitForProjectIdle(projA);
    userRefs = await core.queryOutgoingReferences(projA, userRunnerRec.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    assert.equal(userRefs.find((reference) => reference.sourceName === "getUser")?.targetSymbolId, v1GetUser.symbolId);
    assert.ok(!userRefs.some((reference) => reference.targetSymbolId === v2GetUser.symbolId));
    assert.equal(userRefs.filter((reference) => reference.referenceId === initialReferenceId).length, 1);
    const restoredGraph = await core.getGraphEdges(projA, `sym:${runUser.symbolId}`, {
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      limit: 20,
    });
    assert.ok(restoredGraph.some((edge) => edge.toNodeId === `sym:${v1GetUser.symbolId}`));
    assert.ok(!restoredGraph.some((edge) => edge.toNodeId === `sym:${v2GetUser.symbolId}`));
    const restoredContext = await knowledge.buildProjectContext("runUser getUser", { maxTokens: 4000 });
    assert.ok(restoredContext.excerpts.some((excerpt) => excerpt.relativePath === "src/v1/user.ts"));
    assert.ok(restoredContext.relationships.some((relationship) =>
      relationship.fromNodeId === `sym:${runUser.symbolId}` &&
      relationship.toNodeId === `sym:${v1GetUser.symbolId}` &&
      relationship.edgeType === "calls_symbol"
    ));
    assert.ok(!restoredContext.relationships.some((relationship) =>
      relationship.fromNodeId === `sym:${runUser.symbolId}` &&
      relationship.toNodeId === `sym:${v2GetUser.symbolId}` &&
      relationship.edgeType === "calls_symbol"
    ));

    // 6. Change package.json dependencies -> missing npm package becomes resolved_external!
    writeFileSyncEnsure(
      path.join(projA, "src/ext.ts"),
      `import foo from "newly-declared-pkg";\nexport { foo };\n`
    );
    await mgr.invalidateFromChange(projA, [{ kind: "add", path: "src/ext.ts", revision: 8 }]);
    await mgr.waitForProjectIdle(projA);
    const extRec = await core.getFileByPath(projA, "src/ext.ts");
    assert.equal((await core.getFileDependencies(projA, extRec.fileId))[0]?.resolutionStatus, "unresolved");

    writeFileSyncEnsure(
      path.join(projA, "package.json"),
      JSON.stringify({ name: "inc-a", dependencies: { "newly-declared-pkg": "^1.0.0" } })
    );
    await mgr.invalidateFromChange(projA, [{ kind: "change", path: "package.json", revision: 9 }]);
    await mgr.waitForProjectIdle(projA);
    assert.equal((await core.getFileDependencies(projA, extRec.fileId))[0]?.resolutionStatus, "resolved_external");

    // 7. Classifier exclusion (ext.ts -> ext.d.ts) cleans its outgoing dependencies!
    fs.renameSync(path.join(projA, "src/ext.ts"), path.join(projA, "src/ext.d.ts"));
    await mgr.invalidateFromChange(projA, [
      { kind: "rename", path: "src/ext.d.ts", oldPath: "src/ext.ts", revision: 10 },
    ]);
    await mgr.waitForProjectIdle(projA);
    assert.equal((await core.getFileDependencies(projA, extRec.fileId)).length, 0);

    // 8. A directory-only rename forces safe reconciliation of all descendants/importers.
    fs.renameSync(path.join(projA, "src/dir-target"), path.join(projA, "src/dir-target-renamed"));
    await mgr.invalidateFromChange(projA, [{
      kind: "rename",
      path: "src/dir-target-renamed",
      oldPath: "src/dir-target",
      isDir: true,
      revision: 11,
    }]);
    await mgr.waitForProjectIdle(projA);
    assert.equal(await core.getFileByPath(projA, "src/dir-target/value.ts"), null);
    assert.ok(await core.getFileByPath(projA, "src/dir-target-renamed/value.ts"));
    const dirImporter = await core.getFileByPath(projA, "src/dir-importer.ts");
    const dirDependency = (await core.getFileDependencies(projA, dirImporter.fileId))[0];
    assert.equal(dirDependency.resolutionStatus, "unresolved");
    assert.equal(dirDependency.targetFileId == null, true);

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
    writeFileSyncEnsure(path.join(projectRoot, "src/services/user.ts"), `export const user = "user";\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/services/nested/detail.ts"), `export const detail = "detail";\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/services/index.ts"), `export * from "./user";\nexport * from "./nested/detail";\n`);
    writeFileSyncEnsure(
      path.join(projectRoot, "src/app.ts"),
      `import { user, detail } from "./services";\nexport const app = user + detail;\n`
    );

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

    const appFile = await core.getFileByPath(canonicalRoot, "src/app.ts");
    const servicesFile = await core.getFileByPath(canonicalRoot, "src/services/index.ts");
    assert.ok((await core.getFileDependencies(canonicalRoot, appFile.fileId)).some(
      (dependency) => dependency.targetFileId === servicesFile.fileId
    ));

    // Real native directory rename: descendants disappear and the external importer becomes unresolved.
    fs.renameSync(path.join(projectRoot, "src/services"), path.join(projectRoot, "src/api"));
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const st = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
      if (st?.status !== "completed") return false;
      const oldTarget = await core.getFileByPath(canonicalRoot, "src/services/index.ts");
      const renamedTarget = await core.getFileByPath(canonicalRoot, "src/api/index.ts");
      const dependency = (await core.getFileDependencies(canonicalRoot, appFile.fileId))[0];
      return oldTarget === null && renamedTarget != null &&
        dependency?.resolutionStatus === "unresolved" && dependency?.targetFileId == null;
    }, 10000, 80);

    // Real native directory delete: all nested descendants leave the current inventory.
    fs.rmSync(path.join(projectRoot, "src/api"), { recursive: true });
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const st = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
      if (st?.status !== "completed") return false;
      return (await core.getFileByPath(canonicalRoot, "src/api/nested/detail.ts")) === null;
    }, 10000, 80);
    const deletedDependency = (await core.getFileDependencies(canonicalRoot, appFile.fileId))[0];
    assert.equal(deletedDependency.resolutionStatus, "unresolved");
    assert.equal(deletedDependency.targetFileId == null, true);

    // Re-creation at the expected path resolves the previously unresolved barrel import.
    writeFileSyncEnsure(path.join(projectRoot, "src/services/user.ts"), `export const user = "user-v2";\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/services/nested/detail.ts"), `export const detail = "detail-v2";\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/services/index.ts"), `export * from "./user";\nexport * from "./nested/detail";\n`);
    try {
      await waitFor(async () => {
        await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
        const st = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
        if (st?.status !== "completed") return false;
        const recreatedTarget = await core.getFileByPath(canonicalRoot, "src/services/index.ts");
        const dependency = (await core.getFileDependencies(canonicalRoot, appFile.fileId))[0];
        return recreatedTarget != null && dependency?.resolutionStatus === "resolved_internal" &&
          dependency?.targetFileId === recreatedTarget.fileId;
      }, 10000, 80);
    } catch (error) {
      const recreatedTarget = await core.getFileByPath(canonicalRoot, "src/services/index.ts");
      const dependencies = await core.getFileDependencies(canonicalRoot, appFile.fileId);
      const stage = controller.pipelineManager.getStageStatus(canonicalRoot, DEPENDENCY_INDEX_STAGE_ID);
      throw new Error(`directory recreation failed: ${JSON.stringify({ recreatedTarget, dependencies, stage })}`, { cause: error });
    }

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

async function testCompoundExtensionSpecifierResolution(dataDir) {
  process.stdout.write("4. Testing recognized-extension resolution for compound stems (.slice, .selectors, .styles, v2.client)... ");
  const projectRoot = makeTempDir("compound-exts");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx" } })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/domain.slice.ts"),
      `export const sliceValue = 1;\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/domain.selectors.ts"),
      `export const selectDomainValue = () => 1;\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/panel.styles.tsx"),
      `export const panelStyles = {};\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/v2.client/index.ts"),
      `export const clientReady = true;\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/meta.json"),
      `{"ok":true}\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/theme.css"),
      `.box { color: red; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/literal.custom"),
      `raw custom content\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/entry.ts"),
      `import { sliceValue } from "./domain.slice";
import { selectDomainValue } from "./domain.selectors";
import { panelStyles } from "./panel.styles";
import { clientReady } from "../v2.client";
import meta from "./meta.json";
import "./theme.css";
import "./literal.custom";
import "./missing.slice";
export const combined = { sliceValue, selectDomainValue, panelStyles, clientReady, meta };
`
    );

    const mgr = new IndexPipelineManager({ dataDir });
    mgr.registerStages(makeAllStages());
    await mgr.startProjectIndexing(projectRoot, { revision: 1 });
    await mgr.waitForProjectIdle(projectRoot);

    const entryFile = await core.getFileByPath(projectRoot, "src/feature/entry.ts");
    const deps = await core.getFileDependencies(projectRoot, entryFile.fileId, {
      includeTypeOnly: true,
      limit: 50,
    });
    const bySpec = new Map(deps.map((d) => [d.sourceSpecifier, d]));

    const expectResolved = async (spec, expectedRel) => {
      const d = bySpec.get(spec);
      assert.ok(d, `Expected dep for ${spec}`);
      assert.equal(d.resolutionStatus, "resolved_internal", `Expected ${spec} to be resolved_internal, got ${d.resolutionStatus} (${d.diagnostic})`);
      const target = await core.getFileByPath(projectRoot, expectedRel);
      assert.equal(d.targetFileId, target?.fileId);
    };

    await expectResolved("./domain.slice", "src/feature/domain.slice.ts");
    await expectResolved("./domain.selectors", "src/feature/domain.selectors.ts");
    await expectResolved("./panel.styles", "src/feature/panel.styles.tsx");
    await expectResolved("../v2.client", "src/v2.client/index.ts");
    await expectResolved("./meta.json", "src/feature/meta.json");
    await expectResolved("./theme.css", "src/feature/theme.css");
    await expectResolved("./literal.custom", "src/feature/literal.custom");

    const missing = bySpec.get("./missing.slice");
    assert.equal(missing?.resolutionStatus, "unresolved");

    await mgr.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testResolverV2UpgradeSafety() {
  process.stdout.write(
    "5. Testing Module Resolver v2 upgrade safety on copied v1 SQLite database (stale detection, compound re-resolution, zero upstream re-index)... "
  );
  const projectRoot = makeTempDir("v2-upgrade-proj");
  const dataDirV1 = makeTempDir("v2-upgrade-db-v1");
  const dataDirV2 = makeTempDir("v2-upgrade-db-v2");
  rmSafe(dataDirV2);

  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext" } })
    );
    writeFileSyncEnsure(path.join(projectRoot, "README.md"), "# Sample\n");
    writeFileSyncEnsure(path.join(projectRoot, "src/feature/alpha.ts"), `export const alpha = 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/feature/beta.ts"), `import { alpha } from "./alpha";\nexport const beta = alpha + 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/feature/domain.slice.ts"), `export const sliceVal = 1;\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/feature/domain.selectors.ts"), `export const selectVal = () => 2;\n`);
    writeFileSyncEnsure(
      path.join(projectRoot, "src/feature/entry.ts"),
      `import { alpha } from "./alpha";\nimport { sliceVal } from "./domain.slice";\nimport { selectVal } from "./domain.selectors";\nexport const out = alpha + sliceVal + selectVal();\n`
    );

    // 1. Index project in DB v1 under resolverVersion = 1
    const mgrV1 = new IndexPipelineManager({ dataDir: dataDirV1 });
    mgrV1.registerStages(makeAllStages({ depStage: createDependencyIndexStage({ resolverVersion: 1 }) }));
    await mgrV1.startProjectIndexing(projectRoot, { revision: 1 });
    await mgrV1.waitForProjectIdle(projectRoot);

    // Simulate v1 unresolved compound-extension rows saved under resolverVersion = 1
    const candsV1 = await core.listDependencyCandidatesCursor(projectRoot, { afterFileId: 0, limit: 100 });
    const entryRec = await core.getFileByPath(projectRoot, "src/feature/entry.ts");
    const entryCand = candsV1.find((c) => c.fileId === entryRec.fileId);
    const oldEntryDeps = await core.getFileDependencies(projectRoot, entryRec.fileId, { includeTypeOnly: true, limit: 50 });
    const simulatedV1Deps = oldEntryDeps.map((d) => {
      const isCompound = d.sourceSpecifier.includes(".slice") || d.sourceSpecifier.includes(".selectors");
      return {
        dependencyId: d.dependencyId,
        dependencyKind: d.dependencyKind,
        sourceSpecifier: d.sourceSpecifier,
        targetFileId: isCompound ? undefined : d.targetFileId ?? undefined,
        importedName: d.importedName ?? undefined,
        localName: d.localName ?? undefined,
        sourceExportName: d.sourceExportName ?? undefined,
        isTypeOnly: d.isTypeOnly,
        resolutionMode: d.resolutionMode,
        resolutionStatus: isCompound ? "unresolved" : d.resolutionStatus,
        diagnostic: isCompound ? "simulated_v1_unresolved_compound_stem" : d.diagnostic ?? undefined,
        startOffset: d.startOffset ?? 0,
        endOffset: d.endOffset ?? 0,
        startLine: d.startLine ?? 1,
        startColumn: d.startColumn ?? 0,
        endLine: d.endLine ?? 1,
        endColumn: d.endColumn ?? 0,
        candidatePaths: d.candidatePaths ?? [],
      };
    });
    await core.replaceFileDependenciesBatch(projectRoot, [
      {
        fileId: entryRec.fileId,
        symbolInputFingerprint: entryCand.symbolInputFingerprint,
        configFingerprint: entryCand.indexedConfigFingerprint,
        resolverVersion: 1,
        inputFingerprint: "v1-simulated-fp",
        dependencies: simulatedV1Deps,
      },
    ]);
    await mgrV1.shutdownPipeline();
    await core.closeAllProjectStorages();

    // 2. Copy the v1 SQLite database directory cleanly and open with the current resolver.
    fs.cpSync(dataDirV1, dataDirV2, { recursive: true });

    let parseResV2 = null;
    let symResV2 = null;
    let depResV2 = null;
    const rawParse = createSourceParsingStage();
    const rawSym = createSymbolIndexStage();
    const rawDep = createDependencyIndexStage();
    const mgrV2 = new IndexPipelineManager({ dataDir: dataDirV2 });
    mgrV2.registerStages(
      makeAllStages({
        parseStage: { ...rawParse, execute: async (c) => { parseResV2 = await rawParse.execute(c); return parseResV2; } },
        symStage: { ...rawSym, execute: async (c) => { symResV2 = await rawSym.execute(c); return symResV2; } },
        depStage: { ...rawDep, execute: async (c) => { depResV2 = await rawDep.execute(c); return depResV2; } },
      })
    );
    await core.openProjectStorage(projectRoot, { dataDir: dataDirV2 });
    const preUpgradeCands = await core.listDependencyCandidatesCursor(projectRoot, { afterFileId: 0, limit: 100 });
    assert.equal(preUpgradeCands.find((c) => c.fileId === entryRec.fileId)?.indexedResolverVersion, 1);
    const preUpgradeDeps = await core.getFileDependencies(projectRoot, entryRec.fileId, { includeTypeOnly: true, limit: 50 });
    assert.equal(
      preUpgradeDeps.filter((d) => d.resolutionStatus === "unresolved").length,
      2,
      "Copied v1 database must contain stale unresolved compound dependencies before upgrade"
    );
    await mgrV2.startProjectIndexing(projectRoot, { revision: 1 });
    await mgrV2.waitForProjectIdle(projectRoot);

    // Verify zero unnecessary upstream re-indexing (source-parsing & symbol-index reuse all files without re-parsing!)
    assert.equal(parseResV2?.metrics?.reusedCached >= 5, true, `Expected all source files reused on v2 upgrade, got ${JSON.stringify(parseResV2?.metrics)}`);
    assert.equal(parseResV2?.metrics?.parsedOk ?? 0, 0);
    assert.equal(symResV2?.metrics?.filesExtracted ?? -1, 0, `Expected 0 files re-extracted on v2 upgrade, got ${JSON.stringify(symResV2?.metrics)}`);
    assert.equal(symResV2?.metrics?.filesReused >= 5, true);
    assert.ok((depResV2?.metrics?.filesResolved ?? 0) >= 5, `Expected stale v1 dependency records to re-resolve, got ${JSON.stringify(depResV2?.metrics)}`);
    assert.equal(JSON.parse(mgrV2.getStageStatus(projectRoot, DEPENDENCY_INDEX_STAGE_ID).checkpointMeta).resolverVersion, 3);

    // Verify all candidates upgraded cleanly to the current resolver version.
    const candsV2 = await core.listDependencyCandidatesCursor(projectRoot, { afterFileId: 0, limit: 100 });
    for (const c of candsV2) {
      if (c.parseStatus === "completed" && c.symbolInputFingerprint) {
        assert.equal(c.indexedResolverVersion, 3, `Expected ${c.relativePath} indexedResolverVersion === 3`);
      }
    }

    // Verify compound extension specifiers re-resolved accurately and beta/README stayed intact
    const entryDepsV2 = await core.getFileDependencies(projectRoot, entryRec.fileId, { includeTypeOnly: true, limit: 50 });
    const bySpec = new Map(entryDepsV2.map((d) => [d.sourceSpecifier, d]));
    const sliceRec = await core.getFileByPath(projectRoot, "src/feature/domain.slice.ts");
    const selRec = await core.getFileByPath(projectRoot, "src/feature/domain.selectors.ts");
    assert.equal(bySpec.get("./domain.slice")?.resolutionStatus, "resolved_internal");
    assert.equal(bySpec.get("./domain.slice")?.targetFileId, sliceRec.fileId);
    assert.equal(bySpec.get("./domain.selectors")?.resolutionStatus, "resolved_internal");
    assert.equal(bySpec.get("./domain.selectors")?.targetFileId, selRec.fileId);
    assert.equal(entryDepsV2.length, 3);
    assert.equal(entryDepsV2.every((d) => d.resolutionStatus === "resolved_internal"), true);

    const betaRec = await core.getFileByPath(projectRoot, "src/feature/beta.ts");
    const betaDepsV2 = await core.getFileDependencies(projectRoot, betaRec.fileId, { includeTypeOnly: true, limit: 50 });
    assert.equal(betaDepsV2.length, 1);
    assert.equal(betaDepsV2[0].resolutionStatus, "resolved_internal");

    await mgrV2.shutdownPipeline();
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(projectRoot);
    rmSafe(dataDirV1);
    rmSafe(dataDirV2);
  }
  console.log("OK");
}

async function testReverseImporterPagination() {
  process.stdout.write("6. Testing reverse-importer cursor pagination beyond 2,000 importers... ");
  const projectRoot = makeTempDir("reverse-pages-project");
  const dataDir = makeTempDir("reverse-pages-data");
  try {
    await core.openProjectStorage(projectRoot, { dataDir });
    const files = [{
      relativePath: "src/target.ts", fileName: "target.ts", parentDir: "src",
      extension: "ts", entryType: "file", sizeBytes: 1, modifiedMs: 1,
      contentHash: "target", lastObservedRevision: 1,
    }];
    for (let index = 0; index < 2005; index++) {
      files.push({
        relativePath: `src/importer-${index}.ts`, fileName: `importer-${index}.ts`,
        parentDir: "src", extension: "ts", entryType: "file", sizeBytes: 1,
        modifiedMs: 1, contentHash: `importer-${index}`, lastObservedRevision: 1,
      });
    }
    for (let offset = 0; offset < files.length; offset += 1000) {
      await core.upsertFilesBatch(projectRoot, files.slice(offset, offset + 1000));
    }
    const target = await core.getFileByPath(projectRoot, "src/target.ts");
    const storedFiles = [];
    let afterFileId = 0;
    for (;;) {
      const page = await core.listFilesCursor(projectRoot, { afterFileId, limit: 1000, entryType: "file" });
      storedFiles.push(...page);
      if (page.length < 1000) break;
      afterFileId = page[page.length - 1].fileId;
    }
    const bundles = storedFiles.filter((file) => file.fileId !== target.fileId).map((file, index) => ({
      fileId: file.fileId,
      symbolInputFingerprint: `symbol-${index}`,
      configFingerprint: "config",
      resolverVersion: 3,
      inputFingerprint: `dependency-${index}`,
      dependencies: [{
        dependencyId: `dep-${index}`, targetFileId: target.fileId,
        sourceSpecifier: "./target", dependencyKind: "static_import",
        resolutionStatus: "resolved_internal", resolutionMode: "ts_bundler",
        isTypeOnly: false, importedName: "value", localName: "value",
        startOffset: index, endOffset: index + 1, startLine: 1, startColumn: 0,
        endLine: 1, endColumn: 1, candidatePaths: ["src/target.ts"],
      }],
    }));
    for (let offset = 0; offset < bundles.length; offset += 1000) {
      await core.replaceFileDependenciesBatch(projectRoot, bundles.slice(offset, offset + 1000));
    }
    const collect = async (query) => {
      const ids = [];
      let cursor = 0;
      for (;;) {
        const page = await query(cursor);
        ids.push(...page);
        if (page.length < 1000) break;
        cursor = page[page.length - 1];
      }
      return ids;
    };
    const byTarget = await collect((cursor) =>
      core.findImportersByTargetFileIds(projectRoot, [target.fileId], 1000, cursor)
    );
    const byCandidate = await collect((cursor) =>
      core.findImportersByCandidatePaths(projectRoot, ["src/target.ts"], 1000, cursor)
    );
    assert.equal(byTarget.length, 2005);
    assert.equal(byCandidate.length, 2005);
    assert.equal(new Set(byTarget).size, 2005);
    assert.deepEqual(byCandidate, byTarget);
  } finally {
    await core.closeProjectStorage(projectRoot).catch(() => {});
    rmSafe(projectRoot);
    rmSafe(dataDir);
  }
  console.log("OK");
}

async function main() {
  const dataDir = makeTempDir("appdata");
  try {
    if (process.env.CODETRAXIS_DEP_TEST_SECTION === "incremental") {
      await testIncrementalCandidateResolutionAndConfigUpdates(dataDir);
      return;
    }
    await testInternalResolutionConfigAndDynamic(dataDir);
    await testDeclarationPagination(dataDir);
    await testIncrementalCandidateResolutionAndConfigUpdates(dataDir);
    await testCompoundExtensionSpecifierResolution(dataDir);
    await testResolverV2UpgradeSafety();
    await testReverseImporterPagination();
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
