#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase A.2 Index Publication Integrity Regression Suite
 *
 * Verifies:
 * 1. Queries during publication gaps (invalidateFromChange, invalidateStage, executeJob
 *    start/supersede) are rejected with zero SQLite writes during the query itself.
 * 2. Overlapping invalidations keep the barrier held until all transitions settle and
 *    prevent stale out-of-order commits from overwriting newer state.
 * 3. Persistence failures fail closed (publicationUncertain) until recovery/re-publication.
 * 4. Paused indexing with stale knowledge rejects knowledge-dependent queries (no
 *    staleKnowledgeFallback), while preserving narrow upstream queries.
 * 5. Partial pipeline completion preserves narrow coherent queries (without cross-stage
 *    graph/knowledge reads) while rejecting endpoints dependent on stale downstream stages.
 * 6. DAG revision incoherence (upstream outputRevision > downstream outputRevision) is rejected.
 * 7. Unaffected incremental stages legitimately retaining older outputRevision < currentRevision
 *    are accepted across all endpoints once affected stages publish coherently.
 *
 * Set CODETRAXIS_SERVER_DIST to test an isolated build directory without touching
 * production server/dist artifacts.
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const serverDist = process.env.CODETRAXIS_SERVER_DIST
  ? path.resolve(process.env.CODETRAXIS_SERVER_DIST)
  : path.resolve(__dirname, "../server/dist");

const core = require(path.join(serverDist, "native/codetraxisCore.js"));
const {
  ContextQueryKernel,
  assertProjectIndexReady,
} = require(path.join(serverDist, "skills/projectQueryService.js"));
const { IndexPipelineManager } = require(path.join(serverDist, "utils/indexer/indexPipelineManager.js"));
const { ProjectGraphQueryService } = require(path.join(serverDist, "utils/indexer/graph/projectGraphQuery.js"));
const { ProjectKnowledgeService } = require(path.join(serverDist, "utils/indexer/knowledge/contextBuilder.js"));

function sha256(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function makeStage(id, dependencies, opts = {}) {
  return {
    id,
    version: 1,
    priority: opts.priority ?? 10,
    dependencies,
    invalidationPolicy: opts.invalidationPolicy ?? {
      matchesChange: ({ change }) => {
        if (change.path === "tsconfig.json") {
          return opts.watchTsconfig
            ? { invalidate: true, reason: "tsconfig_changed", affectedPaths: ["tsconfig.json"] }
            : { invalidate: false };
        }
        return {
          invalidate: true,
          reason: `changed:${change.path ?? "any"}`,
          affectedPaths: change.path ? [change.path] : [],
        };
      },
    },
    async execute(ctx) {
      if (opts.onExecute) {
        await opts.onExecute(ctx);
      }
      return {
        outputRevision: ctx.inputRevision,
        metrics: { processedItems: 1 },
      };
    },
  };
}

async function waitForAllCompleted(pipeline, canonicalRoot) {
  for (let i = 0; i < 200; i++) {
    const st = pipeline.getProjectPipelineStatus(canonicalRoot);
    if (
      !st.publicationBlocked &&
      Object.values(st.stages).every(
        (s) => s.status === "completed" && !s.transitioning && !s.publicationUncertain
      )
    ) {
      return st;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for all stages to complete");
}

async function waitForStageStatus(pipeline, canonicalRoot, stageId, expectedStatus) {
  for (let i = 0; i < 200; i++) {
    const st = pipeline.getProjectPipelineStatus(canonicalRoot);
    const diag = st.stages[stageId];
    if (diag && diag.status === expectedStatus && !diag.transitioning) {
      return st;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${stageId} to reach ${expectedStatus}`);
}

async function main() {
  assert.equal(core.isCoreAvailable(), true, "Rust core required");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase-a2-"));
  const root = path.join(tmpBase, "proj");
  const dataDir = path.join(tmpBase, "data");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const aContent = `export function targetFn() {\n  return "/api/phase-a2-v1";\n}\n`;
  const bContent = `import { targetFn } from "./a";\nexport function callerFn() {\n  return targetFn();\n}\n`;
  fs.writeFileSync(path.join(root, "src/a.ts"), aContent);
  fs.writeFileSync(path.join(root, "src/b.ts"), bContent);
  fs.writeFileSync(path.join(root, "tsconfig.json"), `{"compilerOptions":{}}\n`);

  const hashA = sha256(aContent);
  const hashB = sha256(bContent);
  const statA = fs.statSync(path.join(root, "src/a.ts"));
  const statB = fs.statSync(path.join(root, "src/b.ts"));

  let canonicalRoot = null;
  const pipeline = new IndexPipelineManager({ dataDir });
  pipeline.registerStages([
    makeStage("project-discovery", [], { priority: 100 }),
    makeStage("file-classification", ["project-discovery"], { priority: 90 }),
    makeStage("source-parsing", ["project-discovery", "file-classification"], { priority: 80 }),
    makeStage("symbol-index", ["source-parsing"], { priority: 70 }),
    makeStage("literal-index", ["symbol-index"], { priority: 45 }),
    makeStage("dependency-index", ["symbol-index"], { priority: 60, watchTsconfig: true }),
    makeStage("reference-index", ["dependency-index"], { priority: 50 }),
    makeStage("project-graph", ["dependency-index", "reference-index"], { priority: 40 }),
    makeStage("knowledge-index", ["project-graph"], { priority: 30 }),
  ]);

  try {
    const initStatus = await pipeline.startProjectIndexing(root, { autoSchedule: false });
    canonicalRoot = initStatus.canonicalRoot;
    const projectId = initStatus.projectId;

    // Seed coherent SQLite index data
    await core.upsertFilesBatch(canonicalRoot, [
      {
        relativePath: "src/a.ts",
        fileName: "a.ts",
        parentDir: "src",
        extension: "ts",
        entryType: "file",
        sizeBytes: statA.size,
        modifiedMs: Math.trunc(statA.mtimeMs),
        contentHash: hashA,
        lastObservedRevision: 1,
      },
      {
        relativePath: "src/b.ts",
        fileName: "b.ts",
        parentDir: "src",
        extension: "ts",
        entryType: "file",
        sizeBytes: statB.size,
        modifiedMs: Math.trunc(statB.mtimeMs),
        contentHash: hashB,
        lastObservedRevision: 1,
      },
    ]);
    const fileA = await core.getFileByPath(canonicalRoot, "src/a.ts");
    const fileB = await core.getFileByPath(canonicalRoot, "src/b.ts");

    await core.upsertClassificationsBatch(canonicalRoot, [
      {
        fileId: fileA.fileId,
        classifierVersion: 1,
        fileRole: "source",
        language: "typescript",
        artifactKind: "source_code",
        isGenerated: false,
        isDeclaration: false,
        isTest: false,
        isConfiguration: false,
        confidence: 1.0,
        classificationReason: "test",
        inputFingerprint: "cls_1",
      },
      {
        fileId: fileB.fileId,
        classifierVersion: 1,
        fileRole: "source",
        language: "typescript",
        artifactKind: "source_code",
        isGenerated: false,
        isDeclaration: false,
        isTest: false,
        isConfiguration: false,
        confidence: 1.0,
        classificationReason: "test",
        inputFingerprint: "cls_1",
      },
    ]);

    await core.upsertParseResultsBatch(canonicalRoot, [
      {
        fileId: fileA.fileId,
        parserId: "babel",
        parserVersion: "1",
        parserConfigFingerprint: "cfg",
        astNormalizationVersion: 1,
        language: "typescript",
        status: "completed",
        contentHash: hashA,
        fileSizeBytes: statA.size,
        modifiedMs: Math.trunc(statA.mtimeMs),
        parseFingerprint: "pf_a_1",
        diagnosticsJson: null,
        diagnosticsCount: 0,
        nodeCount: 10,
        parseDurationMs: 1.0,
        astArtifact: {
          astFormat: "normalized-ast-v1",
          astNormalizationVersion: 1,
          compression: "none",
          uncompressedBytes: 2,
          nodeCount: 10,
          payload: Buffer.from("{}"),
        },
      },
      {
        fileId: fileB.fileId,
        parserId: "babel",
        parserVersion: "1",
        parserConfigFingerprint: "cfg",
        astNormalizationVersion: 1,
        language: "typescript",
        status: "completed",
        contentHash: hashB,
        fileSizeBytes: statB.size,
        modifiedMs: Math.trunc(statB.mtimeMs),
        parseFingerprint: "pf_b_1",
        diagnosticsJson: null,
        diagnosticsCount: 0,
        nodeCount: 12,
        parseDurationMs: 1.0,
        astArtifact: {
          astFormat: "normalized-ast-v1",
          astNormalizationVersion: 1,
          compression: "none",
          uncompressedBytes: 2,
          nodeCount: 12,
          payload: Buffer.from("{}"),
        },
      },
    ]);

    await core.replaceFileSymbolsBatch(canonicalRoot, [
      {
        fileId: fileA.fileId,
        parseFingerprint: "pf_a_1",
        extractorVersion: 1,
        inputFingerprint: "sym_1",
        symbols: [
          {
            symbolId: "sym_target_1",
            parentSymbolId: null,
            name: "targetFn",
            qualifiedName: "targetFn",
            kind: "function",
            semanticRole: null,
            semanticConfidence: null,
            semanticEvidence: null,
            language: "typescript",
            startOffset: 0,
            endOffset: aContent.length,
            startLine: 1,
            startColumn: 0,
            endLine: 3,
            endColumn: 1,
            isExported: true,
            isDefaultExport: false,
            isAsync: false,
            isStatic: false,
            isAbstract: false,
            visibility: null,
            confidence: 1.0,
          },
        ],
        imports: [],
        exports: [
          {
            exportId: "exp_a_1",
            exportedName: "targetFn",
            localName: "targetFn",
            localSymbolId: "sym_target_1",
            sourceSpecifier: null,
            exportKind: "named",
            isTypeOnly: false,
            startOffset: 0,
            endOffset: aContent.length,
            startLine: 1,
            startColumn: 0,
            endLine: 3,
            endColumn: 1,
          },
        ],
      },
      {
        fileId: fileB.fileId,
        parseFingerprint: "pf_b_1",
        extractorVersion: 1,
        inputFingerprint: "sym_1",
        symbols: [
          {
            symbolId: "sym_caller_1",
            parentSymbolId: null,
            name: "callerFn",
            qualifiedName: "callerFn",
            kind: "function",
            semanticRole: null,
            semanticConfidence: null,
            semanticEvidence: null,
            language: "typescript",
            startOffset: 32,
            endOffset: bContent.length,
            startLine: 2,
            startColumn: 0,
            endLine: 4,
            endColumn: 1,
            isExported: true,
            isDefaultExport: false,
            isAsync: false,
            isStatic: false,
            isAbstract: false,
            visibility: null,
            confidence: 1.0,
          },
        ],
        imports: [],
        exports: [],
      },
    ]);

    await core.replaceFileDependenciesBatch(canonicalRoot, [
      {
        fileId: fileB.fileId,
        symbolInputFingerprint: "sym_1",
        configFingerprint: "cfg_1",
        resolverVersion: 1,
        inputFingerprint: "dep_1",
        dependencies: [
          {
            dependencyId: "dep_b_to_a_1",
            targetFileId: fileA.fileId,
            sourceSpecifier: "./a",
            dependencyKind: "static_import",
            resolutionStatus: "resolved_internal",
            resolutionMode: "relative",
            isTypeOnly: false,
            importedName: "targetFn",
            localName: "targetFn",
            sourceExportName: "targetFn",
            startOffset: 0,
            endOffset: 31,
            startLine: 1,
            startColumn: 0,
            endLine: 1,
            endColumn: 31,
            resolvedPackageName: null,
            resolvedSubpath: null,
            diagnostic: null,
            candidatePaths: [],
          },
        ],
      },
    ]);

    await core.replaceFileReferencesBatch(canonicalRoot, [
      {
        fileId: fileB.fileId,
        parseFingerprint: "pf_b_1",
        exportSurfaceFingerprint: "esf_1",
        extractorVersion: 1,
        resolverVersion: 1,
        indexStatus: "indexed",
        references: [
          {
            referenceId: "ref_b_calls_a_1",
            fromSymbolId: "sym_caller_1",
            fromSymbolName: "callerFn",
            fromSymbolLine: 2,
            targetFileId: fileA.fileId,
            targetSymbolId: "sym_target_1",
            targetSymbolName: "targetFn",
            refKind: "calls_symbol",
            resolutionStatus: "resolved",
            targetResolutionKind: "function_implementation",
            provenance: "call_expr",
            confidence: 0.95,
            resolutionReason: "imported_call",
            sourceName: "targetFn",
            isShadowedRoot: false,
            candidateCount: 1,
            startOffset: 68,
            endOffset: 78,
            line: 3,
            sourceParseFingerprint: "pf_b_1",
          },
        ],
      },
    ]);

    await core.replaceFileLiteralsBatch(canonicalRoot, [
      {
        fileId: fileA.fileId,
        parseFingerprint: "pf_a_1",
        extractorVersion: 1,
        generationRevision: 1,
        indexStatus: "indexed",
        literals: [
          {
            literalId: "lit_a_1",
            ownerSymbolId: "sym_target_1",
            literalKind: "string",
            rawValue: '"/api/phase-a2-v1"',
            decodedValue: "/api/phase-a2-v1",
            canonicalAlias: "api_phase_a2_v1",
            regexpFlags: null,
            isDynamicFragment: false,
            startOffset: 36,
            endOffset: 54,
            startLine: 2,
            startColumn: 9,
            endLine: 2,
            endColumn: 27,
          },
        ],
      },
    ]);

    await core.upsertKnowledgeUnitsBatch(canonicalRoot, [fileA.fileId, fileB.fileId], [
      {
        unitId: `file:${fileA.fileId}`,
        unitType: "file",
        entityType: "file",
        entityId: String(fileA.fileId),
        fileId: fileA.fileId,
        title: "src/a.ts",
        relativePath: "src/a.ts",
        searchableText: "src/a.ts targetFn phase a2 v1",
        summaryText: "File src/a.ts exporting targetFn",
        metadataJson: JSON.stringify({ language: "typescript", fileRole: "source" }),
        sourceRefJson: JSON.stringify({ fileId: fileA.fileId, relativePath: "src/a.ts" }),
        knowledgeVersion: 1,
        inputFingerprint: "ku_1",
      },
      {
        unitId: "symbol:sym_target_1",
        unitType: "symbol",
        entityType: "symbol",
        entityId: "sym_target_1",
        fileId: fileA.fileId,
        title: "targetFn",
        relativePath: "src/a.ts",
        searchableText: "targetFn function src/a.ts phase a2",
        summaryText: "Exported function targetFn returning /api/phase-a2-v1",
        metadataJson: JSON.stringify({ kind: "function", isExported: true, startLine: 1, endLine: 3 }),
        sourceRefJson: JSON.stringify({ fileId: fileA.fileId, relativePath: "src/a.ts", startLine: 1, endLine: 3 }),
        knowledgeVersion: 1,
        inputFingerprint: "ku_1",
      },
      {
        unitId: `file:${fileB.fileId}`,
        unitType: "file",
        entityType: "file",
        entityId: String(fileB.fileId),
        fileId: fileB.fileId,
        title: "src/b.ts",
        relativePath: "src/b.ts",
        searchableText: "src/b.ts callerFn calls targetFn",
        summaryText: "File src/b.ts calling targetFn",
        metadataJson: JSON.stringify({ language: "typescript", fileRole: "source" }),
        sourceRefJson: JSON.stringify({ fileId: fileB.fileId, relativePath: "src/b.ts" }),
        knowledgeVersion: 1,
        inputFingerprint: "ku_1",
      },
    ]);

    // Complete all stages at rev 1
    await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
    await pipeline.startStage(canonicalRoot, "literal-index", { includeDependencies: true });
    await waitForAllCompleted(pipeline, canonicalRoot);

    const host = {
      binding: {
        listProjects: () => [{ projectId, runtimeProjectId: projectId, projectName: "proj", canonicalRoot }],
      },
      index: {
        getKnowledgeService: (r) => new ProjectKnowledgeService(r, pipeline),
        getProjectGraph: (r) => new ProjectGraphQueryService(r),
      },
      generation: {
        getProjectPipelineStatus: (r) => pipeline.getProjectPipelineStatus(r),
        getProjectIndexingSnapshot: () => null,
      },
      sourceVerification: {
        strategy: "indexed-hash-and-reread",
        sensitivePathFiltering: true,
      },
    };
    const kernel = new ContextQueryKernel(host);

    // -------------------------------------------------------------------------
    // TEST 1: Publication gap during invalidateFromChange (ZERO writes during query)
    // -------------------------------------------------------------------------
    {
      const repo = pipeline.repository;
      const origSaveBatch = repo.saveStageStatesBatch.bind(repo);
      let releasePub;
      let enteredGap;
      const gapEntered = new Promise((res) => { enteredGap = res; });
      const pubGate = new Promise((res) => { releasePub = res; });

      repo.saveStageStatesBatch = async (...args) => {
        const saved = await origSaveBatch(...args);
        enteredGap();
        await pubGate;
        return saved;
      };

      const invPromise = pipeline.invalidateFromChange(
        canonicalRoot,
        [{ kind: "change", path: "src/a.ts" }],
        { autoSchedule: false }
      );
      await gapEntered;

      const epochBefore = core.getStorageWriteEpoch(canonicalRoot);
      await assert.rejects(
        () => kernel.findLiteralLocations({ projectId, query: "/api/phase-a2-v1" }),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY" && err.retryable === true && /transitioning/.test(err.message),
        "Query during invalidateFromChange publication gap must reject"
      );
      await assert.rejects(
        () => kernel.findSymbols({ projectId, query: "targetFn" }),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY" && /transitioning/.test(err.message)
      );
      await assert.rejects(
        () => kernel.buildContext({ projectId, query: "targetFn" }),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY" && /transitioning/.test(err.message)
      );
      const epochAfter = core.getStorageWriteEpoch(canonicalRoot);
      assert.equal(epochAfter - epochBefore, 0, "Zero SQLite writes occurred during the gap queries");

      repo.saveStageStatesBatch = origSaveBatch;
      releasePub();
      await invPromise;
      console.log("[PASS] 1. Publication gap during invalidateFromChange blocks queries with zero writes");
    }

    // Re-complete all stages coherently at rev 2
    await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
    await pipeline.startStage(canonicalRoot, "literal-index", { includeDependencies: true });
    await waitForAllCompleted(pipeline, canonicalRoot);

    // -------------------------------------------------------------------------
    // TEST 2: Overlapping invalidations keep barrier held & prevent stale overwrite
    // -------------------------------------------------------------------------
    {
      const repo = pipeline.repository;
      const origSaveBatch = repo.saveStageStatesBatch.bind(repo);
      let callCount = 0;
      let releaseFirst;
      let releaseSecond;
      let firstEntered;
      let secondEntered;
      const firstReady = new Promise((res) => { firstEntered = res; });
      const secondReady = new Promise((res) => { secondEntered = res; });
      const gateFirst = new Promise((res) => { releaseFirst = res; });
      const gateSecond = new Promise((res) => { releaseSecond = res; });

      repo.saveStageStatesBatch = async (...args) => {
        callCount++;
        const myCall = callCount;
        const saved = await origSaveBatch(...args);
        if (myCall === 1) {
          firstEntered();
          await gateFirst;
        } else if (myCall === 2) {
          secondEntered();
          await gateSecond;
        }
        return saved;
      };

      const inv1 = pipeline.invalidateFromChange(
        canonicalRoot,
        [{ kind: "change", path: "src/a.ts" }],
        { autoSchedule: false }
      );
      await firstReady;

      const inv2 = pipeline.invalidateFromChange(
        canonicalRoot,
        [{ kind: "change", path: "src/b.ts" }],
        { autoSchedule: false }
      );
      await secondReady;

      // Release #2 FIRST so #1 finishes out-of-order while #2 is already committed
      releaseSecond();
      await inv2;

      // Barrier MUST STILL BE HELD because #1 is still in flight!
      const midStatus = pipeline.getProjectPipelineStatus(canonicalRoot);
      assert.equal(midStatus.stages["project-discovery"].transitioning, true, "Barrier must remain active while overlapping transition #1 is still in flight");
      await assert.rejects(
        () => kernel.findSymbols({ projectId, query: "targetFn" }),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY"
      );

      // Now release #1 (stale generation) — must NOT overwrite #2's invalidationReason
      repo.saveStageStatesBatch = origSaveBatch;
      releaseFirst();
      await inv1;

      const settledStatus = pipeline.getProjectPipelineStatus(canonicalRoot);
      assert.equal(settledStatus.stages["project-discovery"].transitioning, false);
      assert.equal(settledStatus.stages["project-discovery"].status, "stale");
      assert.match(
        settledStatus.stages["project-discovery"].invalidationReason ?? "",
        /src\/b\.ts/,
        "Out-of-order overlapping invalidation #1 must not overwrite #2's newer state"
      );
      console.log("[PASS] 2. Overlapping invalidations hold barrier and prevent stale out-of-order overwrites");
    }

    // Re-complete all stages coherently
    await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
    await pipeline.startStage(canonicalRoot, "literal-index", { includeDependencies: true });
    await waitForAllCompleted(pipeline, canonicalRoot);

    // -------------------------------------------------------------------------
    // TEST 3: Persistence failure fails closed (publicationUncertain) and recovers
    // -------------------------------------------------------------------------
    {
      const repo = pipeline.repository;
      const origSaveBatch = repo.saveStageStatesBatch.bind(repo);
      repo.saveStageStatesBatch = async () => {
        throw new Error("Simulated SQLite persistence failure during invalidation");
      };

      await assert.rejects(
        () =>
          pipeline.invalidateFromChange(
            canonicalRoot,
            [{ kind: "change", path: "src/a.ts" }],
            { autoSchedule: false }
          ),
        /Simulated SQLite persistence failure/
      );
      repo.saveStageStatesBatch = origSaveBatch;

      const uncertainStatus = pipeline.getProjectPipelineStatus(canonicalRoot);
      assert.equal(uncertainStatus.publicationBlocked, true);
      assert.equal(uncertainStatus.stages["project-discovery"].publicationUncertain, true);

      // Even with zero writes during query, queries MUST fail closed!
      const epochBefore = core.getStorageWriteEpoch(canonicalRoot);
      await assert.rejects(
        () => kernel.findSymbols({ projectId, query: "targetFn" }),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY" && /publication_uncertain/.test(err.message),
        "Persistence failure must fail closed until recovered"
      );
      assert.equal(core.getStorageWriteEpoch(canonicalRoot) - epochBefore, 0);

      // Recovery reconciles and clears uncertainty
      await pipeline.recoverProjectState(canonicalRoot);
      await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
      await pipeline.startStage(canonicalRoot, "literal-index", { includeDependencies: true });
      await waitForAllCompleted(pipeline, canonicalRoot);

      const recovered = await kernel.findSymbols({ projectId, query: "targetFn" });
      assert.equal(recovered.matches.length, 1);
      console.log("[PASS] 3. Persistence failure fails closed (publicationUncertain) and recovers cleanly");
    }

    // -------------------------------------------------------------------------
    // TEST 4: Paused indexing with stale knowledge rejects knowledge queries,
    //         while preserving narrow non-knowledge queries
    // -------------------------------------------------------------------------
    {
      pipeline.pauseProjectIndexing(canonicalRoot);
      await pipeline.invalidateStage(
        canonicalRoot,
        "knowledge-index",
        "simulated_stale_knowledge",
        undefined,
        { autoSchedule: false }
      );

      const epochBefore = core.getStorageWriteEpoch(canonicalRoot);
      for (const [name, fn] of [
        ["buildContext", () => kernel.buildContext({ projectId, query: "targetFn" })],
        ["navigate", () => kernel.navigate({ projectId, query: "targetFn" })],
        ["getOverview", () => kernel.getOverview({ projectId })],
        ["searchKnowledge", () => kernel.searchKnowledge({ projectId, query: "targetFn" })],
        ["getFileContext", () => kernel.getFileContext({ projectId, fileId: fileA.fileId })],
        ["getSymbolContext", () => kernel.getSymbolContext({ projectId, symbolId: "sym_target_1" })],
      ]) {
        await assert.rejects(
          fn,
          (err) => err?.code === "PROJECT_INDEX_NOT_READY" && err.retryable === true,
          `${name} must reject paused + stale knowledge-index`
        );
      }

      // Narrow queries that do NOT depend on knowledge-index MUST still work coherently!
      const symRes = await kernel.findSymbols({ projectId, query: "targetFn" });
      assert.equal(symRes.matches.length, 1);
      assert.equal(symRes.matches[0].relativePath, "src/a.ts");
      const litRes = await kernel.findLiteralLocations({ projectId, query: "/api/phase-a2-v1" });
      assert.equal(litRes.matches.length, 1);
      const depRes = await kernel.getFileDependencies({ projectId, fileId: fileB.fileId });
      assert.equal(depRes.dependencies.length, 1);
      assert.equal(core.getStorageWriteEpoch(canonicalRoot) - epochBefore, 0);

      pipeline.resumeProjectIndexing(canonicalRoot);
      await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
      await waitForAllCompleted(pipeline, canonicalRoot);
      console.log("[PASS] 4. Paused + stale knowledge rejected on knowledge queries while narrow queries remain coherent");
    }

    // -------------------------------------------------------------------------
    // TEST 5: Partial pipeline completion (upstream rev N, downstream stale at rev N-1)
    // -------------------------------------------------------------------------
    {
      await pipeline.invalidateFromChange(
        canonicalRoot,
        [{ kind: "change", path: "src/a.ts" }],
        { autoSchedule: false }
      );
      await pipeline.startStage(canonicalRoot, "symbol-index", { includeDependencies: true });
      await waitForStageStatus(pipeline, canonicalRoot, "symbol-index", "completed");

      const st = pipeline.getProjectPipelineStatus(canonicalRoot);
      assert.equal(st.stages["symbol-index"].status, "completed");
      assert.equal(st.stages["dependency-index"].status, "stale");
      assert.equal(st.stages["project-graph"].status, "stale");
      assert.equal(st.stages["knowledge-index"].status, "stale");

      // Narrow symbol search (reads ONLY files + file_classifications + symbols) succeeds cleanly!
      const symRes = await kernel.findSymbols({ projectId, query: "targetFn" });
      assert.equal(symRes.matches.length, 1);
      assert.equal(symRes.matches[0].relativePath, "src/a.ts");

      // Downstream-dependent endpoints MUST reject!
      for (const [name, fn] of [
        ["getFileDependencies", () => kernel.getFileDependencies({ projectId, fileId: fileB.fileId })],
        ["findSymbolReferences", () => kernel.findSymbolReferences({ projectId, symbolId: "sym_target_1" })],
        ["getGraphNeighbors", () => kernel.getGraphNeighbors({ projectId, fileId: fileB.fileId })],
        ["findLiteralLocations", () => kernel.findLiteralLocations({ projectId, query: "/api/phase-a2-v1" })],
        ["buildContext", () => kernel.buildContext({ projectId, query: "targetFn" })],
      ]) {
        await assert.rejects(
          fn,
          (err) => err?.code === "PROJECT_INDEX_NOT_READY",
          `${name} must reject when required downstream stage is stale`
        );
      }

      // Complete remaining stages cleanly
      await pipeline.startStage(canonicalRoot, "knowledge-index", { includeDependencies: true });
      await pipeline.startStage(canonicalRoot, "literal-index", { includeDependencies: true });
      await waitForAllCompleted(pipeline, canonicalRoot);
      console.log("[PASS] 5. Partial pipeline preserves narrow upstream queries and rejects stale downstream queries");
    }

    // -------------------------------------------------------------------------
    // TEST 6: DAG revision incoherence (upstream outputRevision > downstream outputRevision)
    // -------------------------------------------------------------------------
    {
      const coherentStatus = pipeline.getProjectPipelineStatus(canonicalRoot);
      const skewedStatus = {
        ...coherentStatus,
        stages: {
          ...coherentStatus.stages,
          "symbol-index": {
            ...coherentStatus.stages["symbol-index"],
            outputRevision: coherentStatus.stages["symbol-index"].outputRevision + 5,
          },
        },
      };
      assert.throws(
        () =>
          assertProjectIndexReady(
            {
              descriptor: host.binding.listProjects()[0],
              canonicalRoot,
              projectId,
              pipelineStatus: skewedStatus,
              summary: { projectId, projectName: "proj", revision: skewedStatus.currentRevision, ready: true, status: "ready", stale: false, staleStages: [], failedStages: [] },
            },
            ["project-discovery", "file-classification", "dependency-index"]
          ),
        (err) => err?.code === "PROJECT_INDEX_NOT_READY" && /revision coherence/.test(err.message),
        "Downstream stage with older outputRevision than completed upstream prerequisite must be rejected"
      );
      console.log("[PASS] 6. DAG revision incoherence (upstream > downstream outputRevision) rejected");
    }

    // -------------------------------------------------------------------------
    // TEST 7: Unaffected incremental stages legitimately retaining older outputRevision < currentRevision
    // -------------------------------------------------------------------------
    {
      const beforeTsconfig = pipeline.getProjectPipelineStatus(canonicalRoot);
      const revBefore = beforeTsconfig.currentRevision;
      assert.equal(beforeTsconfig.stages["symbol-index"].outputRevision, revBefore);

      // tsconfig.json invalidates ONLY dependency-index..knowledge-index, leaving
      // project-discovery, file-classification, source-parsing, symbol-index, literal-index
      // legitimately at outputRevision = revBefore < currentRevision = revBefore + 1!
      await pipeline.invalidateFromChange(
        canonicalRoot,
        [{ kind: "change", path: "tsconfig.json" }],
        { autoSchedule: true }
      );
      const afterTsconfig = await waitForAllCompleted(pipeline, canonicalRoot);

      assert.equal(afterTsconfig.currentRevision, revBefore + 1);
      assert.equal(
        afterTsconfig.stages["symbol-index"].outputRevision,
        revBefore,
        "Unaffected symbol-index must retain older outputRevision"
      );
      assert.equal(
        afterTsconfig.stages["literal-index"].outputRevision,
        revBefore,
        "Unaffected literal-index must retain older outputRevision"
      );
      assert.equal(
        afterTsconfig.stages["dependency-index"].outputRevision,
        revBefore + 1,
        "Affected dependency-index must advance to new revision"
      );
      assert.equal(
        afterTsconfig.stages["knowledge-index"].outputRevision,
        revBefore + 1,
        "Affected knowledge-index must advance to new revision"
      );

      // ALL queries MUST succeed cleanly under this valid incremental state!
      const symRes = await kernel.findSymbols({ projectId, query: "targetFn" });
      const litRes = await kernel.findLiteralLocations({ projectId, query: "/api/phase-a2-v1" });
      const depRes = await kernel.getFileDependencies({ projectId, fileId: fileB.fileId });
      const graphRes = await kernel.getGraphNeighbors({ projectId, fileId: fileB.fileId });
      const ctxRes = await kernel.buildContext({ projectId, query: "targetFn" });
      const navRes = await kernel.navigate({ projectId, query: "targetFn" });

      assert.equal(symRes.matches.length, 1);
      assert.equal(litRes.matches.length, 1);
      assert.equal(depRes.dependencies.length, 1);
      assert.ok(graphRes.nodes.length >= 1);
      assert.ok(ctxRes.contextPack);
      assert.ok(navRes.project);
      console.log("[PASS] 7. Unaffected incremental stages retaining older outputRevision < currentRevision work across all endpoints");
    }

    console.log("PASS: Phase A.2 index publication integrity regression suite passed (all 7 scenarios)");
  } finally {
    if (canonicalRoot) {
      await pipeline.closeProject(canonicalRoot).catch(() => {});
    }
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
