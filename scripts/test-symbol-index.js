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
  PROJECT_DISCOVERY_STAGE_ID,
  FILE_CLASSIFICATION_STAGE_ID,
  SOURCE_PARSING_STAGE_ID,
  SYMBOL_INDEX_STAGE_ID,
  KNOWLEDGE_INDEX_STAGE_ID,
  decodeAstDocument,
} = require("../server/dist/utils/indexer");
const {
  extractReferencesFromAst,
  resolveExtractedReferences,
  InMemoryIncrementalReferenceEngine,
} = require("../server/dist/utils/indexer/symbols/referenceExtractor");
const {
  createReferenceIndexStage,
} = require("../server/dist/utils/indexer/stages/referenceIndexStage");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p56-${label}-`));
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

async function testAstExtractionAndReactHeuristics(dataDir) {
  process.stdout.write("1. Testing AST symbol extraction, scopes, modifiers, React/RN & negative cases... ");
  const projectRoot = makeTempDir("extract");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/domain/service.ts"),
      `
function entity() { return () => {}; }
export interface UserProfile {
  readonly id: string;
  load(): Promise<void>;
}
export type UserId = string;
export enum UserRole {
  Admin = "ADMIN",
  Guest = "GUEST",
}
export namespace DomainHelpers {
  export const DEFAULT_LIMIT = 25;
}
export function overloaded(x: string): string;
export function overloaded(x: number): number;
export function overloaded(x: string | number) { return x; }

@entity()
export abstract class BaseRepo {
  private readonly tag: string = "repo";
  protected static totalCount = 0;
  constructor(public rootId: string) {}
  get label() { return this.tag; }
  set label(v: string) {}
  public async fetchItem(itemId: string) {
    const result = itemId.trim();
    return result;
  }
}

export function useFormatter(raw: string) {
  return raw.trim().toUpperCase();
}
`
    );

    writeFileSyncEnsure(
      path.join(projectRoot, "src/ui/ProfileScreen.tsx"),
      `
import React, { useState, useEffect, type FC } from "react";
import { View, Text } from "react-native";

export function useAuthSession(tokenKey: string) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(Boolean(tokenKey));
  }, [tokenKey]);
  return ready;
}

export const ProfileCard = ({ title }: { title: string }) => {
  const ready = useAuthSession("auth");
  return <View><Text>{title}:{String(ready)}</Text></View>;
};

export class LegacyPanel extends React.Component<{ label: string }> {
  render() {
    return <View><Text>{this.props.label}</Text></View>;
  }
}

export default function (fallback: string) {
  return <Text>{fallback}</Text>;
}
`
    );

    // Malformed & unsupported files must not block extraction or produce fake empty symbol entries
    writeFileSyncEnsure(
      path.join(projectRoot, "src/broken.ts"),
      `export function broken( { return 1; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "scripts/job.py"),
      `def run(): return 1\n`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await manager.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "completed");

    const serviceRec = await core.getFileByPath(projectRoot, "src/domain/service.ts");
    const serviceSyms = await core.getSymbolsByFileId(projectRoot, serviceRec.fileId, { limit: 200 });
    const byQual = new Map();
    for (const s of serviceSyms) {
      if (!byQual.has(s.qualifiedName)) byQual.set(s.qualifiedName, []);
      byQual.get(s.qualifiedName).push(s);
    }

    assert.equal(byQual.get("UserProfile")?.[0]?.kind, "interface");
    assert.equal(byQual.get("UserProfile.id")?.[0]?.kind, "property");
    assert.equal(byQual.get("UserProfile.load")?.[0]?.kind, "method");
    assert.equal(byQual.get("UserId")?.[0]?.kind, "type_alias");
    assert.equal(byQual.get("UserRole")?.[0]?.kind, "enum");
    assert.equal(byQual.get("UserRole.Admin")?.[0]?.kind, "enum_member");
    assert.equal(byQual.get("DomainHelpers")?.[0]?.kind, "namespace");
    assert.equal(byQual.get("DomainHelpers.DEFAULT_LIMIT")?.[0]?.kind, "constant");
    assert.equal(byQual.get("overloaded")?.length, 3);

    const baseRepo = byQual.get("BaseRepo")?.[0];
    assert.equal(baseRepo?.kind, "class");
    assert.equal(baseRepo?.isAbstract, true);
    assert.equal(baseRepo?.isExported, true);

    const totalCount = byQual.get("BaseRepo.totalCount")?.[0];
    assert.equal(totalCount?.kind, "property");
    assert.equal(totalCount?.isStatic, true);
    assert.equal(totalCount?.visibility, "protected");

    assert.equal(byQual.get("BaseRepo.constructor")?.[0]?.kind, "constructor");
    assert.equal(byQual.get("BaseRepo.label")?.map((x) => x.kind).sort().join(","), "getter,setter");

    const fetchItem = byQual.get("BaseRepo.fetchItem")?.[0];
    assert.equal(fetchItem?.kind, "method");
    assert.equal(fetchItem?.isAsync, true);
    assert.equal(fetchItem?.visibility, "public");
    assert.equal(fetchItem?.parentSymbolId, baseRepo.symbolId);

    const fetchResult = byQual.get("BaseRepo.fetchItem.result")?.[0];
    assert.equal(fetchResult?.kind, "constant");
    assert.equal(fetchResult?.parentSymbolId, fetchItem.symbolId);

    // Conservative hook rule: `useFormatter` without React/hook evidence is NOT classified as custom_hook
    const useFmt = byQual.get("useFormatter")?.[0];
    assert.equal(useFmt?.kind, "function");
    assert.equal(useFmt?.semanticRole ?? null, null);

    // React / React Native assertions
    const uiRec = await core.getFileByPath(projectRoot, "src/ui/ProfileScreen.tsx");
    const uiSyms = await core.getSymbolsByFileId(projectRoot, uiRec.fileId, { limit: 200 });
    const uiByName = new Map(uiSyms.map((s) => [s.qualifiedName, s]));

    const authHook = uiByName.get("useAuthSession");
    assert.equal(authHook?.kind, "function");
    assert.equal(authHook?.semanticRole, "custom_hook");
    assert.ok((authHook?.semanticConfidence ?? 0) >= 0.7);
    assert.ok(authHook?.semanticEvidence?.includes("calls-react-hooks"));

    const cardComp = uiByName.get("ProfileCard");
    assert.equal(cardComp?.kind, "arrow_function");
    assert.equal(cardComp?.semanticRole, "component");
    assert.ok(cardComp?.semanticEvidence?.includes("rn-primitives"));

    const classComp = uiByName.get("LegacyPanel");
    assert.equal(classComp?.kind, "class");
    assert.equal(classComp?.semanticRole, "component");

    const anonDef = uiByName.get("default");
    assert.equal(anonDef?.kind, "function");
    assert.equal(anonDef?.isDefaultExport, true);
    assert.equal(anonDef?.semanticRole, "component");

    // Broken & unsupported files must have 0 symbols and must not be marked indexed in symbol_index_files
    const brokenRec = await core.getFileByPath(projectRoot, "src/broken.ts");
    const pyRec = await core.getFileByPath(projectRoot, "scripts/job.py");
    assert.equal((await core.getSymbolsByFileId(projectRoot, brokenRec.fileId)).length, 0);
    assert.equal((await core.getSymbolsByFileId(projectRoot, pyRec.fileId)).length, 0);
    const stats = await core.getStorageStats(projectRoot);
    assert.equal(stats.symbolIndexedFileCount, 2);

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testImportsExportsAndLinks(dataDir) {
  process.stdout.write("2. Testing import/export extraction, localSymbolId linking & unresolved specifiers... ");
  const projectRoot = makeTempDir("impexp");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/mod.ts"),
      `
import React, { useState as useLocalState, type FC } from "react";
import * as ApiNS from "../api/client";
import "./polyfills";
import type { Config } from "@acme/config";

const InternalHelper = () => 1;
class TargetDefault {}

export { InternalHelper as PublicHelper };
export { Something, type AliasType as RenamedType } from "./reexport-src";
export * from "./star-all";
export * as starAlias from "./star-alias";
export type { LocalOnlyType };
type LocalOnlyType = { ok: boolean };
export default TargetDefault;
`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    await manager.waitForProjectIdle(projectRoot);

    const modRec = await core.getFileByPath(projectRoot, "src/mod.ts");
    const imps = await core.getImportsByFileId(projectRoot, modRec.fileId, { limit: 100 });
    const exps = await core.getExportsByFileId(projectRoot, modRec.fileId, { limit: 100 });
    const syms = await core.getSymbolsByFileId(projectRoot, modRec.fileId, { limit: 100 });
    const symByName = new Map(syms.map((s) => [s.name, s]));

    assert.equal(imps.length, 6);
    assert.ok(imps.some((i) => i.sourceSpecifier === "react" && i.importKind === "default" && i.localName === "React"));
    assert.ok(imps.some((i) => i.sourceSpecifier === "react" && i.importKind === "named" && i.importedName === "useState" && i.localName === "useLocalState" && !i.isTypeOnly));
    assert.ok(imps.some((i) => i.sourceSpecifier === "react" && i.importKind === "named" && i.importedName === "FC" && i.isTypeOnly));
    assert.ok(imps.some((i) => i.sourceSpecifier === "../api/client" && i.importKind === "namespace" && i.localName === "ApiNS"));
    assert.ok(imps.some((i) => i.sourceSpecifier === "./polyfills" && i.importKind === "side_effect"));
    assert.ok(imps.some((i) => i.sourceSpecifier === "@acme/config" && i.importKind === "named" && i.isTypeOnly));

    const helperSym = symByName.get("InternalHelper");
    const targetSym = symByName.get("TargetDefault");
    assert.equal(helperSym?.isExported, true);
    assert.equal(targetSym?.isExported, true);
    assert.equal(targetSym?.isDefaultExport, true);

    assert.ok(exps.some((e) => e.exportKind === "named" && e.exportedName === "PublicHelper" && e.localSymbolId === helperSym.symbolId));
    assert.ok(exps.some((e) => e.exportKind === "default" && e.exportedName === "default" && e.localSymbolId === targetSym.symbolId));
    assert.ok(exps.some((e) => e.exportKind === "re_export" && e.sourceSpecifier === "./reexport-src" && e.exportedName === "RenamedType" && e.isTypeOnly));
    assert.ok(exps.some((e) => e.exportKind === "export_all" && e.sourceSpecifier === "./star-all"));
    assert.ok(exps.some((e) => e.exportKind === "export_all_as" && e.exportedName === "starAlias" && e.sourceSpecifier === "./star-alias"));

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testIdentitySearchPaginationAndIncremental(dataDir) {
  process.stdout.write("3. Testing symbol identity stability, search/pagination, rename/reuse, version bump & cascade... ");
  const projectA = makeTempDir("ident-a");
  const projectB = makeTempDir("ident-b");
  try {
    const file1 = path.join(projectA, "src/calc.ts");
    const file2 = path.join(projectA, "src/other.ts");
    writeFileSyncEnsure(file1, `export function compute(val: number) {\n  const inner = val + 1;\n  return inner;\n}\nconst arrowCompute = (x: number) => x + 1;\n`);
    writeFileSyncEnsure(file2, `export function compute(val: string) {\n  return val;\n}\n`);
    writeFileSyncEnsure(path.join(projectB, "src/iso.ts"), `export const isolatedSymbol = 1;\n`);

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await manager.startProjectIndexing(projectA, { revision: 1 });
    await manager.startProjectIndexing(projectB, { revision: 1 });
    await manager.waitForProjectIdle(projectA);
    await manager.waitForProjectIdle(projectB);

    // Project isolation + exact & prefix search + parent/child + pagination
    assert.equal((await core.findSymbolsByName(projectB, { name: "compute", exact: true })).length, 0);
    const allCompute = await core.findSymbolsByName(projectA, { name: "compute", exact: true });
    assert.equal(allCompute.length, 2);
    assert.notEqual(allCompute[0].symbolId, allCompute[1].symbolId);

    const prefixRes = await core.findSymbolsByName(projectA, { name: "comp", exact: false, limit: 1, offset: 0 });
    assert.equal(prefixRes.length, 1);
    assert.equal(prefixRes[0].matchTier, "prefix");
    const nocaseRes = await core.findSymbolsByName(projectA, { name: "COMPUTE", exact: false, exportedOnly: true, limit: 10 });
    assert.equal(nocaseRes.length, 2);
    assert.equal(nocaseRes[0].matchTier, "exact_nocase");
    const tokenFuncRes = await core.findSymbolsByName(projectA, { name: "compute", exact: false, kind: "function", limit: 10 });
    assert.ok(tokenFuncRes.some((s) => s.name === "arrowCompute" && s.matchTier === "token" && s.kind === "arrow_function"), "kind=function should match arrow_function");
    assert.equal(tokenFuncRes.filter((s) => s.matchTier === "exact_case").length, 2);
    const kindRes = await core.listSymbolsByKind(projectA, { kind: "function", exportedOnly: true });
    assert.equal(kindRes.length, 2);
    const expSyms = await core.listExportedSymbols(projectA);
    assert.equal(expSyms.length, 2);

    const rec1 = await core.getFileByPath(projectA, "src/calc.ts");
    const compute1 = allCompute.find((s) => s.fileId === rec1.fileId);
    const children1 = await core.getChildSymbols(projectA, compute1.symbolId);
    assert.equal(children1.length, 2); // param `val` + constant `inner`
    const innerSym = children1.find((c) => c.name === "inner");
    const parentBack = await core.getParentSymbol(projectA, innerSym.symbolId);
    assert.equal(parentBack?.symbolId, compute1.symbolId);

    // Insert 5 comment lines above declaration -> startLine moves, symbolId stays IDENTICAL!
    writeFileSyncEnsure(file1, `// 1\n// 2\n// 3\n// 4\n// 5\nexport function compute(val: number) {\n  const inner = val + 1;\n  return inner;\n}\n`);
    await manager.invalidateFromChange(projectA, [{ kind: "change", path: "src/calc.ts", revision: 2 }]);
    await manager.waitForProjectIdle(projectA);
    const computeAfterLines = (await core.getSymbolsByFileId(projectA, rec1.fileId)).find((s) => s.name === "compute");
    assert.equal(computeAfterLines?.startLine, 6);
    assert.equal(computeAfterLines?.symbolId, compute1.symbolId);

    // Rename file preserving fileId -> reuses AST AND preserves symbolId!
    fs.renameSync(file1, path.join(projectA, "src/calc_renamed.ts"));
    await manager.invalidateFromChange(projectA, [
      { kind: "rename", path: "src/calc_renamed.ts", oldPath: "src/calc.ts", revision: 3 },
    ]);
    await manager.waitForProjectIdle(projectA);
    const symMetaRename = JSON.parse(manager.getStageStatus(projectA, SYMBOL_INDEX_STAGE_ID).checkpointMeta);
    assert.equal(symMetaRename.filesReused, 1);
    assert.equal(symMetaRename.filesExtracted, 0);
    const renamedRec = await core.getFileByPath(projectA, "src/calc_renamed.ts");
    assert.equal(renamedRec.fileId, rec1.fileId);
    assert.equal((await core.getSymbolById(projectA, compute1.symbolId))?.fileId, rec1.fileId);

    // Rename declaration & move local into top-level -> new symbolIds!
    writeFileSyncEnsure(
      path.join(projectA, "src/calc_renamed.ts"),
      `export const inner = 99;\nexport function computeV2(val: number) {\n  return val;\n}\n`
    );
    await manager.invalidateFromChange(projectA, [{ kind: "change", path: "src/calc_renamed.ts", revision: 4 }]);
    await manager.waitForProjectIdle(projectA);
    assert.equal(await core.getSymbolById(projectA, compute1.symbolId), null);
    const movedInner = (await core.findSymbolsByName(projectA, { name: "inner", exact: true }))[0];
    assert.equal(movedInner.parentSymbolId ?? null, null);
    assert.notEqual(movedInner.symbolId, innerSym.symbolId);

    // Delete file -> cascade deletes symbols/imports/exports
    const oldFile2 = await core.getFileByPath(projectA, "src/other.ts");
    await fsp.unlink(file2);
    await manager.invalidateFromChange(projectA, [{ kind: "unlink", path: "src/other.ts", revision: 5 }]);
    await manager.waitForProjectIdle(projectA);
    assert.equal((await core.getSymbolsByFileId(projectA, oldFile2.fileId)).length, 0);

    // Transition calc_renamed.ts -> calc.d.ts removes symbol records cleanly!
    fs.renameSync(path.join(projectA, "src/calc_renamed.ts"), path.join(projectA, "src/calc.d.ts"));
    await manager.invalidateFromChange(projectA, [
      { kind: "rename", path: "src/calc.d.ts", oldPath: "src/calc_renamed.ts", revision: 6 },
    ]);
    await manager.waitForProjectIdle(projectA);
    assert.equal((await core.getSymbolsByFileId(projectA, renamedRec.fileId)).length, 0);

    await manager.shutdownPipeline();

    // Extractor version bump 1 -> 2 re-extracts WITHOUT running source-parsing again!
    writeFileSyncEnsure(path.join(projectA, "src/v2check.ts"), `export const versioned = 1;\n`);
    const mgrV1 = new IndexPipelineManager({ dataDir });
    mgrV1.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage({ extractorVersion: 1 }),
    ]);
    await mgrV1.startProjectIndexing(projectA, { revision: 7 });
    await mgrV1.waitForProjectIdle(projectA);
    await mgrV1.invalidateFromChange(projectA, [
      { kind: "add", path: "src/v2check.ts", revision: 8 },
    ]);
    await mgrV1.waitForProjectIdle(projectA);
    await mgrV1.shutdownPipeline();

    let parseExecuted = 0;
    const parseStage = createSourceParsingStage();
    const origParseExec = parseStage.execute.bind(parseStage);
    parseStage.execute = async (ctx) => {
      parseExecuted += 1;
      return origParseExec(ctx);
    };

    const mgrV2 = new IndexPipelineManager({ dataDir });
    mgrV2.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      parseStage,
      createSymbolIndexStage({ extractorVersion: 2 }),
    ]);
    await mgrV2.startProjectIndexing(projectA);
    await mgrV2.waitForProjectIdle(projectA);
    assert.equal(parseExecuted, 0);
    const v2Sym = (await core.findSymbolsByName(projectA, { name: "versioned", exact: true }))[0];
    assert.equal(v2Sym?.extractorVersion, 2);
    await mgrV2.shutdownPipeline();
  } finally {
    rmSafe(projectA);
    rmSafe(projectB);
  }
  console.log("OK");
}

async function testRecoveryCancellationAndLifecycle(dataDir) {
  process.stdout.write("4. Testing restart recovery, cancellation & ProjectLifecycleController watcher sync... ");
  const projectRoot = makeTempDir("life");
  try {
    writeFileSyncEnsure(path.join(projectRoot, "src/index.ts"), `export const boot = 1;\n`);

    // A. Interrupted `running` state recovery
    const mgr1 = new IndexPipelineManager({ dataDir });
    mgr1.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await mgr1.startProjectIndexing(projectRoot, { revision: 1 });
    await mgr1.waitForProjectIdle(projectRoot);
    await mgr1.shutdownPipeline();

    await core.openProjectStorage(projectRoot, { dataDir });
    const prev = await core.getStageState(projectRoot, SYMBOL_INDEX_STAGE_ID);
    await core.updateStageState(projectRoot, {
      stageId: SYMBOL_INDEX_STAGE_ID,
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
    assert.equal(status.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");
    assert.equal(status.stages[FILE_CLASSIFICATION_STAGE_ID].status, "completed");
    assert.equal(status.stages[SOURCE_PARSING_STAGE_ID].status, "completed");
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "completed");

    // Live edit updates symbol index automatically via watcher
    writeFileSyncEnsure(
      path.join(projectRoot, "src/index.ts"),
      `export const boot = 1;\nexport function addedLiveSymbol() { return 42; }\n`
    );
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const st = controller.pipelineManager.getStageStatus(canonicalRoot, SYMBOL_INDEX_STAGE_ID);
      if (st?.status !== "completed") return false;
      const found = await core.findSymbolsByName(canonicalRoot, { name: "addedLiveSymbol", exact: true });
      return found.length === 1;
    }, 10000, 80);

    await controller.shutdown();

    // B. Cancellation test on symbol-index
    for (let i = 0; i < 40; i += 1) {
      writeFileSyncEnsure(path.join(projectRoot, `src/many_${i}.ts`), `export const item_${i} = ${i};\n`);
    }
    const cancelMgr = new IndexPipelineManager({ dataDir });
    const symStage = createSymbolIndexStage({ batchSize: 5 });
    const wrappedSymStage = {
      ...symStage,
      execute: async (ctx) => {
        const wrappedStorage = {
          ...ctx.storage,
          listSymbolCandidatesCursor: async (opts) => {
            await new Promise((r) => setTimeout(r, 20));
            return ctx.storage.listSymbolCandidatesCursor(opts);
          },
        };
        return symStage.execute({ ...ctx, storage: wrappedStorage });
      },
    };
    cancelMgr.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      wrappedSymStage,
    ]);
    await cancelMgr.startProjectIndexing(projectRoot, { revision: 2 });
    await new Promise((r) => setTimeout(r, 120));
    await cancelMgr.cancelStage(projectRoot, SYMBOL_INDEX_STAGE_ID, "test-cancel");
    await cancelMgr.waitForProjectIdle(projectRoot);
    const stCanc = cancelMgr.getStageStatus(projectRoot, SYMBOL_INDEX_STAGE_ID);
    assert.ok(stCanc.status === "cancelled" || stCanc.status === "completed");
    assert.equal(cancelMgr.getGlobalDiagnostics().activeStageCount, 0);
    await cancelMgr.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testExportPropagationPatternsAndBarrels(dataDir) {
  process.stdout.write("5. Testing isExported propagation (export{}, export default{}, export const actions={}, barrel re-exports)... ");
  const projectRoot = makeTempDir("export-prop");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/sliceModule.ts"),
      `
function alphaNamed() { return 1; }
const betaNamed = 2;
const privateUnused = 99;

const { createRecord, deleteRecord } = makeStoreSlice();
function makeStoreSlice() {
  return { actions: { createRecord: () => {}, deleteRecord: () => {} } };
}
export const actions = { createRecord, deleteRecord };

const nestedFn = () => "ok";
const innerGroup = { nestedFn };
export const publicGroup = { innerGroup };

const defaultA = () => 10;
const defaultB = () => 20;
export { alphaNamed, betaNamed as renamedBeta };
export default { defaultA, aliasB: defaultB };
`
    );

    writeFileSyncEnsure(
      path.join(projectRoot, "src/barrelTarget.ts"),
      `
export const directExport = 1;
const barrelViaDefaultObj = () => "via-default-obj";
const barrelViaNamedReexport = () => "via-named";
const staysPrivate = () => "private";
export { barrelViaDefaultObj, barrelViaNamedReexport };
export function usedEverywhere() { return staysPrivate(); }
`
    );

    writeFileSyncEnsure(
      path.join(projectRoot, "src/barrelIndex.ts"),
      `
import { barrelViaDefaultObj } from "./barrelTarget";
export { barrelViaNamedReexport } from "./barrelTarget";
export default { barrelViaDefaultObj };
`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
      createReferenceIndexStage(),
      createProjectGraphStage(),
      createKnowledgeIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await manager.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[KNOWLEDGE_INDEX_STAGE_ID].status, "completed");

    const sliceRec = await core.getFileByPath(projectRoot, "src/sliceModule.ts");
    const sliceSyms = await core.getSymbolsByFileId(projectRoot, sliceRec.fileId, { limit: 100 });
    const sliceByName = new Map(
      sliceSyms.filter((s) => s.parentSymbolId === null).map((s) => [s.name, s])
    );

    assert.equal(sliceByName.get("alphaNamed")?.isExported, true);
    assert.equal(sliceByName.get("betaNamed")?.isExported, true);
    assert.equal(sliceByName.get("createRecord")?.isExported, true);
    assert.equal(sliceByName.get("deleteRecord")?.isExported, true);
    assert.equal(sliceByName.get("actions")?.isExported, true);
    assert.equal(sliceByName.get("nestedFn")?.isExported, true);
    assert.equal(sliceByName.get("innerGroup")?.isExported, true);
    assert.equal(sliceByName.get("publicGroup")?.isExported, true);
    assert.equal(sliceByName.get("defaultA")?.isExported, true);
    assert.equal(sliceByName.get("defaultB")?.isExported, true);
    assert.equal(sliceByName.get("privateUnused")?.isExported, false);

    // Barrel exports propagation into barrelIndex exports & target knowledge units
    const barrelRec = await core.getFileByPath(projectRoot, "src/barrelIndex.ts");
    const barrelExps = await core.getExportsByFileId(projectRoot, barrelRec.fileId, { limit: 100 });
    assert.ok(
      barrelExps.some((e) => e.localName === "barrelViaDefaultObj"),
      "barrelIndex should record re-exported imported identifier from export default { ... }"
    );

    const targetRec = await core.getFileByPath(projectRoot, "src/barrelTarget.ts");
    const targetSyms = await core.getSymbolsByFileId(projectRoot, targetRec.fileId, { limit: 100 });
    const privSym = targetSyms.find((s) => s.name === "staysPrivate");
    assert.equal(privSym?.isExported, false);
    const kuPrivate = await core.getKnowledgeUnitsByEntity(projectRoot, "symbol", privSym.symbolId);
    assert.equal(JSON.parse(kuPrivate[0].metadataJson).isExported, false);

    const viaObjSym = targetSyms.find((s) => s.name === "barrelViaDefaultObj");
    const kuViaObj = await core.getKnowledgeUnitsByEntity(projectRoot, "symbol", viaObjSym.symbolId);
    assert.equal(JSON.parse(kuViaObj[0].metadataJson).isExported, true);

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testInMemoryReferenceExtractionAndBarrels(dataDir) {
  process.stdout.write("6. Testing in-memory reference extraction (barrels, default objects, cycles, ambiguity & negatives)... ");
  const projectRoot = makeTempDir("ref-barrels");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx" } })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ name: "synthetic-ref-fixture", dependencies: { "ext-pkg": "^1.0.0" } })
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modAlpha/state.state.ts"),
      `const storeObj = {
  actions: { saveEntry: (v: string) => v },
  reducer: (s = 0) => s,
};
const { saveEntry } = storeObj.actions;
export const actions = { saveEntry };
export const reducer = storeObj.reducer;
export function helperAlpha() { return 1; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modAlpha/queries.query.ts"),
      `const findRecord = (id: string) => id;
export default {
  findRecord,
};
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modAlpha/index.ts"),
      `import { actions, reducer } from "./state.state";
import queries from "./queries.query";
export * as alphaNs from "./state.state";
export default { actions, reducer, queries };
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modBeta/service.ts"),
      `export function computeValue(x: number) { return x * 2; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modGamma/service.ts"),
      `export function computeValue(x: number) { return x * 3; }
export function sharedHelper() { return "gamma"; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/modGamma/peer.ts"),
      `export function sharedHelper() { return "peer"; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/ambigBarrel.ts"),
      `export * from "./modGamma/service";
export * from "./modGamma/peer";
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/cycleA.ts"),
      `export * from "./cycleB";
export { computeValue } from "./modBeta/service";
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/cycleB.ts"),
      `export * from "./cycleA";
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/hubBarrel.ts"),
      `import alphaMod, { alphaNs } from "./modAlpha";
import * as betaNs from "./modBeta/service";
const findViaAlias = alphaMod.queries.findRecord;
export { alphaMod, alphaNs, betaNs, findViaAlias };
export { computeValue as gammaCompute } from "./modGamma/service";
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/consumer.ts"),
      `import { alphaMod, alphaNs, betaNs, findViaAlias, gammaCompute } from "./hubBarrel";
import { sharedHelper } from "./ambigBarrel";
import { computeValue as cycCompute, missingCycle } from "./cycleA";
import extLib from "ext-pkg";

export function runAll(alphaModParam: any, dynKey: string) {
  const r1 = alphaMod.actions.saveEntry("ok");
  const r2 = alphaMod.queries.findRecord("k");
  const r3 = findViaAlias("k2");
  const r4 = alphaNs.helperAlpha();
  const r5 = betaNs.computeValue(2);
  const r6 = gammaCompute(3);
  const r7 = cycCompute(4);
  const amb = sharedHelper();
  const missCyclic = missingCycle();
  const dyn = (alphaMod.actions as any)[dynKey]("x");
  const nonExist = (alphaMod.actions as any).doesNotExist();
  const shadowed = alphaModParam.actions.saveEntry("bad");
  const extCall = extLib.run();
  const localObj = { get: () => 1 };
  const loc = localObj.get();
  const builtinVal = Math.round(1.5);
  return { r1, r2, r3, r4, r5, r6, r7, amb, missCyclic, dyn, nonExist, shadowed, extCall, loc, builtinVal };
}
`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    await manager.waitForProjectIdle(projectRoot);

    const allFiles = await core.listFilesCursor(projectRoot, { afterFileId: 0, limit: 500 });
    const filePathById = new Map();
    const fileIdByPath = new Map();
    const symbolsByFileId = new Map();
    const depsByImporterFileId = new Map();
    const exportsByFileId = new Map();
    const docsByFileId = new Map();

    for (const f of allFiles) {
      if (f.entryType !== "file") continue;
      filePathById.set(f.fileId, f.relativePath);
      fileIdByPath.set(f.relativePath, f.fileId);
      const [syms, deps, exps, art] = await Promise.all([
        core.getSymbolsByFileId(projectRoot, f.fileId, { limit: 200 }),
        core.getFileDependencies(projectRoot, f.fileId, { includeTypeOnly: true, limit: 200 }),
        core.getExportsByFileId(projectRoot, f.fileId, { limit: 200 }),
        core.getAstArtifactByFileId(projectRoot, f.fileId),
      ]);
      symbolsByFileId.set(f.fileId, syms);
      depsByImporterFileId.set(f.fileId, deps);
      exportsByFileId.set(f.fileId, exps);
      if (art) docsByFileId.set(f.fileId, decodeAstDocument(art.payload, art.compression));
    }

    const consumerId = fileIdByPath.get("src/consumer.ts");
    const refs = extractReferencesFromAst(
      docsByFileId.get(consumerId),
      consumerId,
      symbolsByFileId.get(consumerId)
    );
    const resolved = resolveExtractedReferences(refs, {
      symbolsByFileId,
      depsByImporterFileId,
      exportsByFileId,
      docsByFileId,
      filePathById,
      fileIdByPath,
    });

    const findRef = (sourceName, qualifierName) =>
      resolved.find((r) => r.sourceName === sourceName && (qualifierName === undefined || r.qualifierName === qualifierName));

    // Nested default-object & compound stem (.state, .query) through barrel
    const saveRef = findRef("saveEntry", "alphaMod.actions");
    assert.equal(saveRef?.status, "resolved");
    assert.equal(filePathById.get(saveRef?.targetFileId), "src/modAlpha/state.state.ts");

    const findRecRef = findRef("findRecord", "alphaMod.queries");
    assert.equal(findRecRef?.status, "resolved");
    assert.equal(filePathById.get(findRecRef?.targetFileId), "src/modAlpha/queries.query.ts");

    // Alias chain through barrel (`const findViaAlias = alphaMod.queries.findRecord`)
    const aliasRef = findRef("findViaAlias", null);
    assert.equal(aliasRef?.status, "resolved");
    assert.equal(filePathById.get(aliasRef?.targetFileId), "src/modAlpha/queries.query.ts");
    assert.equal(aliasRef?.targetSymbolName, "findRecord");

    // `export * as ns` + `import * as ns` namespace calls + same-named disambiguation
    const nsAlpha = findRef("helperAlpha", "alphaNs");
    assert.equal(nsAlpha?.status, "resolved");
    assert.equal(filePathById.get(nsAlpha?.targetFileId), "src/modAlpha/state.state.ts");

    const nsBeta = findRef("computeValue", "betaNs");
    assert.equal(nsBeta?.status, "resolved");
    assert.equal(filePathById.get(nsBeta?.targetFileId), "src/modBeta/service.ts");

    const aliasedGamma = findRef("gammaCompute", null);
    assert.equal(aliasedGamma?.status, "resolved");
    assert.equal(filePathById.get(aliasedGamma?.targetFileId), "src/modGamma/service.ts");

    // Cyclic barrel termination + positive hit through cycleA -> modBeta
    const cycPos = findRef("cycCompute", null);
    assert.equal(cycPos?.status, "resolved");
    assert.equal(filePathById.get(cycPos?.targetFileId), "src/modBeta/service.ts");

    const cycMiss = findRef("missingCycle", null);
    assert.equal(cycMiss?.status, "unresolved");

    // Ambiguous `export *` must NOT silently pick a single target
    const ambRef = findRef("sharedHelper", null);
    assert.equal(ambRef?.status, "ambiguous");
    assert.equal(ambRef?.targetSymbolId, null);

    // Nonexistent static object property & dynamic computed property must stay unresolved
    assert.equal(findRef("doesNotExist", "alphaMod.actions")?.status, "unresolved");
    assert.equal(resolved.some((r) => r.sourceName === "dynKey" && r.status === "resolved"), false);

    // Negative / shadowed / local-obj / external / builtin calls must stay unresolved
    const shadowedRef = findRef("saveEntry", "alphaModParam.actions");
    assert.equal(shadowedRef?.status, "unresolved");
    assert.equal(findRef("run", "extLib")?.status, "unresolved");
    assert.equal(findRef("get", "localObj")?.status, "unresolved");
    assert.equal(findRef("round", "Math")?.status, "unresolved");

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testRelationshipSemanticsAndCallbackClassification(dataDir) {
  process.stdout.write(
    "Test 7: Relationship semantics audit (binds_handler vs calls_symbol vs renders_component vs dispatches_thunk + 4 callback target classes)... "
  );
  const projectRoot = makeTempDir("project-rel-semantics");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/handlers.ts"),
      `export function handleSubmit() { return true; }
export const renderItem = () => null;
export const handleInlineSubmit = () => 1;
export const getHandler = () => () => {};
export function fetchData() { return () => Promise.resolve(); }
export const selectItems = (s: any) => s.items;
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/components.tsx"),
      `import React from "react";
export function HomeScreen() { return <div />; }
export function Button(_props: { onPress?: any; renderItem?: any; component?: any }) { return <button />; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/types.ts"),
      `export interface PropSignatures {
  onTypeSig: () => void;
}
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/dupA.ts"),
      `export function dupHandler() { return 1; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/dupB.ts"),
      `export function dupHandler() { return 2; }
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/dupBarrel.ts"),
      `export * from "./dupA";
export * from "./dupB";
`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/screen.tsx"),
      `import React from "react";
import { useDispatch, useSelector } from "react-redux";
import { handleSubmit, renderItem, handleInlineSubmit, getHandler, fetchData, selectItems } from "./handlers";
import { HomeScreen, Button } from "./components";
import type { PropSignatures } from "./types";
import { dupHandler } from "./dupBarrel";

interface ScreenProps {
  onPress: () => void;
  onSigOnly?: () => void;
}

export function ProfileScreen({ onPress }: ScreenProps) {
  const dispatch = useDispatch();
  const items = useSelector(selectItems);
  const localImpl = () => {
    dispatch(fetchData());
  };
  const varCb = getHandler();

  return (
    <>
      <HomeScreen />
      <Button onPress={handleSubmit} />
      <Button renderItem={renderItem} />
      <Button component={HomeScreen} />
      <Button onPress={() => handleInlineSubmit()} />
      <Button onPress={localImpl} />
      <Button onPress={onPress} />
      <Button onPress={varCb} />
      <Button onPress={dupHandler} />
      <Button onPress={unknownMissingCb} />
      <Button onPress={onSigOnly} />
    </>
  );
}
`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    await manager.waitForProjectIdle(projectRoot);

    const allFiles = await core.listFilesCursor(projectRoot, { afterFileId: 0, limit: 500 });
    const filePathById = new Map();
    const fileIdByPath = new Map();
    const symbolsByFileId = new Map();
    const depsByImporterFileId = new Map();
    const exportsByFileId = new Map();
    const docsByFileId = new Map();

    for (const f of allFiles) {
      if (f.entryType !== "file") continue;
      filePathById.set(f.fileId, f.relativePath);
      fileIdByPath.set(f.relativePath, f.fileId);
      const [syms, deps, exps, art] = await Promise.all([
        core.getSymbolsByFileId(projectRoot, f.fileId, { limit: 200 }),
        core.getFileDependencies(projectRoot, f.fileId, { includeTypeOnly: true, limit: 200 }),
        core.getExportsByFileId(projectRoot, f.fileId, { limit: 200 }),
        core.getAstArtifactByFileId(projectRoot, f.fileId),
      ]);
      symbolsByFileId.set(f.fileId, syms);
      depsByImporterFileId.set(f.fileId, deps);
      exportsByFileId.set(f.fileId, exps);
      if (art) docsByFileId.set(f.fileId, decodeAstDocument(art.payload, art.compression));
    }

    const screenId = fileIdByPath.get("src/screen.tsx");
    const refs = extractReferencesFromAst(
      docsByFileId.get(screenId),
      screenId,
      symbolsByFileId.get(screenId)
    );
    const resolved = resolveExtractedReferences(refs, {
      symbolsByFileId,
      depsByImporterFileId,
      exportsByFileId,
      docsByFileId,
      filePathById,
      fileIdByPath,
    });

    const findBySourceAndKind = (sourceName, refKind) =>
      resolved.filter((r) => r.sourceName === sourceName && (!refKind || r.refKind === refKind));

    // 1. `<Button onPress={handleSubmit} />` MUST be binds_handler, NEVER calls_symbol
    assert.equal(findBySourceAndKind("handleSubmit", "calls_symbol").length, 0);
    const bindSubmit = findBySourceAndKind("handleSubmit", "binds_handler")[0];
    assert.ok(bindSubmit);
    assert.equal(bindSubmit.status, "resolved");
    assert.equal(bindSubmit.targetResolutionKind, "function_implementation");
    assert.equal(filePathById.get(bindSubmit.targetFileId), "src/handlers.ts");

    // 2. `renderItem={renderItem}` MUST be binds_handler resolving to function_implementation
    const bindRender = findBySourceAndKind("renderItem", "binds_handler")[0];
    assert.ok(bindRender);
    assert.equal(bindRender.status, "resolved");
    assert.equal(bindRender.targetResolutionKind, "function_implementation");

    // 3. `component={HomeScreen}` MUST be references_symbol (NOT calls_symbol, NOT binds_handler)
    //    and `<HomeScreen />` MUST be renders_component
    assert.equal(findBySourceAndKind("HomeScreen", "calls_symbol").length, 0);
    assert.equal(findBySourceAndKind("HomeScreen", "binds_handler").length, 0);
    assert.equal(findBySourceAndKind("HomeScreen", "references_symbol").length, 1);
    assert.equal(findBySourceAndKind("HomeScreen", "renders_component").length, 1);

    // 4. Inline arrow `onPress={() => handleInlineSubmit()}` emits BOTH:
    //    - a `binds_handler` edge linking `onPress` to the anonymous inline callback (`inline_callback`, NO invented named symbol), AND
    //    - an actual `calls_symbol` edge for the inner syntactic invocation `handleInlineSubmit()`
    assert.equal(findBySourceAndKind("handleInlineSubmit", "calls_symbol").length, 1);
    assert.equal(findBySourceAndKind("handleInlineSubmit", "binds_handler").length, 0);
    assert.equal(findBySourceAndKind("handleInlineSubmit", "calls_symbol")[0].targetResolutionKind, "function_implementation");
    const inlineBind = findBySourceAndKind("onPress", "binds_handler").find(
      (r) => r.provenance === "jsx_inline_callback"
    );
    assert.ok(inlineBind, "Expected inline JSX callback binds_handler relationship for onPress");
    assert.equal(inlineBind.callbackPropName, "onPress");
    assert.equal(inlineBind.status, "unresolved");
    assert.equal(inlineBind.targetResolutionKind, "inline_callback");
    assert.equal(inlineBind.targetSymbolId, null);
    assert.equal(
      (symbolsByFileId.get(screenId) || []).some((s) => s.name.includes("inline") || s.name.includes("anonymous")),
      false,
      "Must NOT invent a named symbol node for an anonymous inline JSX callback"
    );

    // 5. `useSelector(selectItems)` -> references_symbol for selectItems; `dispatch(fetchData())` -> dispatches_thunk
    assert.equal(findBySourceAndKind("selectItems", "references_symbol").length, 1);
    assert.equal(findBySourceAndKind("selectItems", "calls_symbol").length, 0);
    assert.equal(findBySourceAndKind("fetchData", "dispatches_thunk").length, 1);
    assert.equal(findBySourceAndKind("fetchData", "calls_symbol").length, 0);
    assert.equal(findBySourceAndKind("dispatch", "calls_symbol").length, 0);

    // 6. All callback binding target resolution categories
    // (a) Local arrow function inside component -> function_implementation
    const bindLocalImpl = findBySourceAndKind("localImpl", "binds_handler")[0];
    assert.equal(bindLocalImpl?.status, "resolved");
    assert.equal(bindLocalImpl?.targetResolutionKind, "function_implementation");

    // (b) Destructured prop `{ onPress }: ScreenProps` & local `varCb = getHandler()` -> local_variable (NOT resolved to ScreenProps.onPress!)
    const bindDestructuredProp = findBySourceAndKind("onPress", "binds_handler").find(
      (r) => r.provenance === "jsx_callback"
    );
    assert.equal(bindDestructuredProp?.status, "unresolved");
    assert.equal(bindDestructuredProp?.targetResolutionKind, "local_variable");

    const bindVarCb = findBySourceAndKind("varCb", "binds_handler")[0];
    assert.equal(bindVarCb?.status, "unresolved");
    assert.equal(bindVarCb?.targetResolutionKind, "local_variable");

    // (c) TS interface property signature `onSigOnly` -> type_signature (never falsely resolved)
    const bindTypeSig = findBySourceAndKind("onSigOnly", "binds_handler")[0];
    assert.equal(bindTypeSig?.status, "unresolved");
    assert.equal(bindTypeSig?.targetResolutionKind, "type_signature");

    // (d) Unresolved & ambiguous callback targets -> unresolved_or_ambiguous
    const bindMissing = findBySourceAndKind("unknownMissingCb", "binds_handler")[0];
    assert.equal(bindMissing?.status, "unresolved");
    assert.equal(bindMissing?.targetResolutionKind, "unresolved_or_ambiguous");

    const bindDup = findBySourceAndKind("dupHandler", "binds_handler")[0];
    assert.equal(bindDup?.status, "ambiguous");
    assert.equal(bindDup?.targetResolutionKind, "unresolved_or_ambiguous");

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testInMemoryIncrementalReferenceEngine(dataDir) {
  process.stdout.write(
    "Test 8: Incremental in-memory reference resolution (caller edit, target rename, export surface change, barrel edit, delete dep, ambiguous export *)... "
  );
  const projectRoot = makeTempDir("project-incr-ref");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/targetA.ts"),
      `export function computePrice(n: number) { return n * 2; }\nexport function helperExtra() { return 1; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/targetB.ts"),
      `export function formatLabel(v: string) { return v.trim(); }\nexport default function defaultAction(x: number) { return x + 1; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/dupSource.ts"),
      `export function computePrice(n: number) { return n * 99; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/barrel.ts"),
      `export * from "./targetA";\nexport { formatLabel } from "./targetB";\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/consumerA.ts"),
      `import { computePrice, formatLabel } from "./barrel";\nexport function runA() { return formatLabel(String(computePrice(5))); }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/consumerB.ts"),
      `import defaultAction from "./targetB";\nexport function runB() { return defaultAction(10); }\n`
    );
    writeFileSyncEnsure(path.join(projectRoot, "src/unrelated.ts"), `export function u() { return 1; }\n`);

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    await manager.waitForProjectIdle(projectRoot);

    const loadSnap = async () => {
      const allFiles = await core.listFilesCursor(projectRoot, { afterFileId: 0, limit: 200 });
      const filePathById = new Map();
      const fileIdByPath = new Map();
      const symbolsByFileId = new Map();
      const depsByImporterFileId = new Map();
      const exportsByFileId = new Map();
      const docsByFileId = new Map();
      for (const f of allFiles) {
        if (f.entryType !== "file") continue;
        filePathById.set(f.fileId, f.relativePath);
        fileIdByPath.set(f.relativePath, f.fileId);
        const [syms, deps, exps, art] = await Promise.all([
          core.getSymbolsByFileId(projectRoot, f.fileId, { limit: 200 }),
          core.getFileDependencies(projectRoot, f.fileId, { includeTypeOnly: true, limit: 200 }),
          core.getExportsByFileId(projectRoot, f.fileId, { limit: 200 }),
          core.getAstArtifactByFileId(projectRoot, f.fileId),
        ]);
        symbolsByFileId.set(f.fileId, syms);
        depsByImporterFileId.set(f.fileId, deps);
        exportsByFileId.set(f.fileId, exps);
        if (art) docsByFileId.set(f.fileId, decodeAstDocument(art.payload, art.compression));
      }
      return { filePathById, fileIdByPath, symbolsByFileId, depsByImporterFileId, exportsByFileId, docsByFileId };
    };

    let rev = 2;
    const syncAndLoad = async (rel) => {
      await manager.invalidateFromChange(projectRoot, [{ kind: "change", path: rel, revision: rev++ }]);
      await manager.waitForProjectIdle(projectRoot);
      return loadSnap();
    };

    const snap0 = await loadSnap();
    const engine = new InMemoryIncrementalReferenceEngine(snap0);
    const fid = (rel) => snap0.fileIdByPath.get(rel);
    const findEdge = (fId, sym) => engine.getResolvedForFile(fId).find((r) => r.sourceName === sym);
    const cA = fid("src/consumerA.ts");
    const cB = fid("src/consumerB.ts");
    const tA = fid("src/targetA.ts");
    const tB = fid("src/targetB.ts");
    const br = fid("src/barrel.ts");

    // 1. Edit caller outgoing ref
    writeFileSyncEnsure(
      path.join(projectRoot, "src/consumerA.ts"),
      `import { computePrice, formatLabel, helperExtra } from "./barrel";\nexport function runA() { return formatLabel(String(computePrice(5) + helperExtra())); }\n`
    );
    const s1 = await syncAndLoad("src/consumerA.ts");
    const m1 = engine.applyFileUpdate({ fileId: cA, doc: s1.docsByFileId.get(cA), symbols: s1.symbolsByFileId.get(cA), deps: s1.depsByImporterFileId.get(cA), exports: s1.exportsByFileId.get(cA) });
    assert.equal(m1.reResolvedFiles, 1);
    assert.equal(findEdge(cA, "helperExtra")?.status, "resolved");

    // 2. Rename target symbol
    writeFileSyncEnsure(
      path.join(projectRoot, "src/targetA.ts"),
      `export function computePrice(n: number) { return n * 2; }\nexport function helperRenamed() { return 1; }\n`
    );
    const s2 = await syncAndLoad("src/targetA.ts");
    engine.applyFileUpdate({ fileId: tA, doc: s2.docsByFileId.get(tA), symbols: s2.symbolsByFileId.get(tA), deps: s2.depsByImporterFileId.get(tA), exports: s2.exportsByFileId.get(tA) });
    assert.equal(findEdge(cA, "helperExtra")?.status, "unresolved");
    assert.equal(findEdge(cA, "computePrice")?.status, "resolved");

    // 3. Change export surface (default -> named)
    writeFileSyncEnsure(
      path.join(projectRoot, "src/targetB.ts"),
      `export function formatLabel(v: string) { return v.trim(); }\nexport function namedOnly(x: number) { return x + 1; }\n`
    );
    const s3 = await syncAndLoad("src/targetB.ts");
    engine.applyFileUpdate({ fileId: tB, doc: s3.docsByFileId.get(tB), symbols: s3.symbolsByFileId.get(tB), deps: s3.depsByImporterFileId.get(tB), exports: s3.exportsByFileId.get(tB) });
    assert.equal(findEdge(cB, "defaultAction")?.status, "unresolved");

    // 4. Modify barrel re-export
    writeFileSyncEnsure(path.join(projectRoot, "src/barrel.ts"), `export * from "./targetA";\n`);
    const s4 = await syncAndLoad("src/barrel.ts");
    engine.applyFileUpdate({ fileId: br, doc: s4.docsByFileId.get(br), symbols: s4.symbolsByFileId.get(br), deps: s4.depsByImporterFileId.get(br), exports: s4.exportsByFileId.get(br) });
    assert.equal(findEdge(cA, "formatLabel")?.status, "unresolved");

    // 6. Duplicate under export * -> ambiguous
    writeFileSyncEnsure(path.join(projectRoot, "src/barrel.ts"), `export * from "./targetA";\nexport * from "./dupSource";\n`);
    const s5 = await syncAndLoad("src/barrel.ts");
    engine.applyFileUpdate({ fileId: br, doc: s5.docsByFileId.get(br), symbols: s5.symbolsByFileId.get(br), deps: s5.depsByImporterFileId.get(br), exports: s5.exportsByFileId.get(br) });
    assert.equal(findEdge(cA, "computePrice")?.status, "ambiguous");

    // 5. Delete dependency -> unresolved
    engine.applyFileDelete(br);
    assert.equal(findEdge(cA, "computePrice")?.status, "unresolved");

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testExtractorV3LexicalAndNestedSemantics(dataDir) {
  process.stdout.write(
    "Test 9: Extractor v3 lexical identity, exact local references, nested objects & wrappers... "
  );
  const projectRoot = makeTempDir("extractor-v3");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/semantic.tsx"),
      `import React, { forwardRef, memo } from "react";
import { createAsyncThunk, createSlice } from "@reduxjs/toolkit";

function consume(input: unknown) { return input; }
function getVersion() { return Promise.resolve("1"); }
export function scoped() {
  let value = 1;
  consume(value);
  {
    let value = 2;
    consume(value);
    return value;
  }
  try { consume(value); } catch (error) { consume(error); }
  for (const item of [1]) { consume(item); }
  [1].map(() => { const local = 1; return local; });
  [2].map(() => { const local = 2; return local; });
  return value;
}

export const endpointConfig = {
  api: { version: "/api/version/" },
  handlers: { save() { return true; } },
};
export const MemoScreen = memo(() => <div />);
export const RefScreen = forwardRef((_props, _ref) => <div />);
export const getVersionThunk = createAsyncThunk("start/version", async () => {
  const response = await getVersion();
  return response;
});
export const slice = createSlice({
  name: "sample",
  initialState: { count: 0 },
  reducers: { increment(state) { state.count += 1; } },
});
`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
      createDependencyIndexStage(),
      createReferenceIndexStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const pipelineStatus = await manager.waitForProjectIdle(projectRoot);
    assert.equal(
      pipelineStatus.stages["reference-index"]?.status,
      "completed",
      pipelineStatus.stages["reference-index"]?.lastError ?? "Reference Index did not complete"
    );

    const file = await core.getFileByPath(projectRoot, "src/semantic.tsx");
    const symbols = await core.getSymbolsByFileId(projectRoot, file.fileId, { limit: 500 });
    const artifact = await core.getAstArtifactByFileId(projectRoot, file.fileId);
    assert.ok(artifact);
    const doc = decodeAstDocument(artifact.payload, artifact.compression);

    const values = symbols.filter((symbol) => symbol.name === "value");
    const locals = symbols.filter((symbol) => symbol.name === "local");
    assert.equal(values.length, 2, "outer and block bindings must both be indexed");
    assert.equal(new Set(values.map((symbol) => symbol.symbolId)).size, 2);
    assert.equal(locals.length, 2, "anonymous callbacks must own distinct local identities");
    assert.equal(new Set(locals.map((symbol) => symbol.symbolId)).size, 2);

    const scoped = symbols.find((symbol) => symbol.name === "scoped");
    assert.ok(scoped);
    for (const symbol of [...values, ...locals]) {
      assert.equal(symbol.parentSymbolId, scoped.symbolId);
    }
    assert.equal(symbols.filter((symbol) => symbol.name === "error").length, 1);
    assert.equal(symbols.filter((symbol) => symbol.name === "item").length, 1);
    const thunk = symbols.find((symbol) => symbol.name === "getVersionThunk");
    const response = symbols.find((symbol) => symbol.name === "response");
    assert.ok(thunk && response);
    assert.equal(response.parentSymbolId, thunk.symbolId);

    const refs = extractReferencesFromAst(doc, file.fileId, symbols);
    const resolved = resolveExtractedReferences(refs, {
      symbolsByFileId: new Map([[file.fileId, symbols]]),
      depsByImporterFileId: new Map([[file.fileId, []]]),
      exportsByFileId: new Map([[file.fileId, []]]),
      docsByFileId: new Map([[file.fileId, doc]]),
    });
    const valueRefs = resolved.filter(
      (reference) => reference.sourceName === "value" && reference.status === "resolved"
    );
    assert.ok(valueRefs.length >= 4, "call arguments and return reads must be retained");
    assert.equal(
      new Set(valueRefs.map((reference) => reference.targetSymbolId)).size,
      2,
      "nested and outer value reads must resolve to different declarations"
    );
    for (const reference of valueRefs) {
      assert.equal(reference.reason, "resolved_lexical");
    }
    for (const name of ["error", "item", "local"]) {
      const matching = resolved.filter(
        (reference) => reference.sourceName === name && reference.status === "resolved"
      );
      assert.ok(matching.length > 0, `${name} reads must resolve lexically`);
      assert.ok(matching.every((reference) => reference.reason === "resolved_lexical"));
    }
    const getVersionCall = resolved.find(
      (reference) =>
        reference.sourceName === "getVersion" && reference.refKind === "calls_symbol"
    );
    assert.equal(getVersionCall?.status, "resolved");
    assert.equal(getVersionCall?.targetSymbolName, "getVersion");
    const persistedRefs = await core.queryOutgoingReferences(projectRoot, file.fileId, {
      limit: 500,
    });
    const persistedValueTargets = new Set(
      persistedRefs
        .filter(
          (reference) =>
            reference.sourceName === "value" && reference.resolutionStatus === "resolved"
        )
        .map((reference) => reference.targetSymbolId)
    );
    assert.equal(
      persistedValueTargets.size,
      2,
      `Reference Index must persist both exact lexical targets; stored=${JSON.stringify(
        persistedRefs.map((reference) => ({
          sourceName: reference.sourceName,
          status: reference.resolutionStatus,
          target: reference.targetSymbolId,
          reason: reference.resolutionReason,
        }))
      )}`
    );
    assert.ok(
      persistedRefs.some(
        (reference) =>
          reference.sourceName === "value" && reference.provenance === "ident_read"
      ),
      "return reads must preserve ident_read provenance"
    );
    assert.ok(
      persistedRefs.some(
        (reference) =>
          reference.sourceName === "value" && reference.provenance === "ident_arg"
      ),
      "call-argument reads must preserve ident_arg provenance"
    );

    const propertyNames = new Set(
      symbols.filter((symbol) => symbol.kind === "property" || symbol.kind === "method")
        .map((symbol) => symbol.qualifiedName)
    );
    assert.ok(propertyNames.has("endpointConfig.api"));
    assert.ok(propertyNames.has("endpointConfig.api.version"));
    assert.ok(propertyNames.has("endpointConfig.handlers.save"));
    assert.ok(
      propertyNames.has("slice.reducers.increment"),
      `missing nested Redux member; extracted: ${Array.from(propertyNames).sort().join(", ")}`
    );
    assert.equal(symbols.find((symbol) => symbol.name === "MemoScreen")?.semanticRole, "component");
    assert.equal(symbols.find((symbol) => symbol.name === "RefScreen")?.semanticRole, "component");

    const firstIds = symbols.map((symbol) => symbol.symbolId).sort();
    await manager.invalidateStage(
      projectRoot,
      SYMBOL_INDEX_STAGE_ID,
      "determinism check",
      { fullReset: true, affectedPaths: [], reasons: ["determinism check"] },
      { autoSchedule: true }
    );
    await manager.waitForProjectIdle(projectRoot);
    const secondIds = (await core.getSymbolsByFileId(projectRoot, file.fileId, { limit: 500 }))
      .map((symbol) => symbol.symbolId)
      .sort();
    assert.deepEqual(secondIds, firstIds, "unchanged source must keep stable symbol IDs");
    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function main() {
  const dataDir = makeTempDir("appdata");
  try {
    if (process.env.CODETRAXIS_TEST_EXTRACTOR_V3_ONLY === "1") {
      await testExtractorV3LexicalAndNestedSemantics(dataDir);
      return;
    }
    await testAstExtractionAndReactHeuristics(dataDir);
    await testImportsExportsAndLinks(dataDir);
    await testIdentitySearchPaginationAndIncremental(dataDir);
    await testRecoveryCancellationAndLifecycle(dataDir);
    await testExportPropagationPatternsAndBarrels(dataDir);
    await testInMemoryReferenceExtractionAndBarrels(dataDir);
    await testRelationshipSemanticsAndCallbackClassification(dataDir);
    await testInMemoryIncrementalReferenceEngine(dataDir);
    await testExtractorV3LexicalAndNestedSemantics(dataDir);
    console.log("\nALL PHASE 5.6 SYMBOL INDEX TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
