#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase A.1 Query Consistency Regression Suite
 *
 * Verifies:
 * 1. All 15 index-reading ContextQueryKernel endpoints succeed when idle.
 * 2. Deterministic mid-flight SQLite writes (without pipeline stage status change)
 *    are rejected with retryable PROJECT_INDEX_NOT_READY across all read endpoints.
 * 3. Mid-flight currentRevision advances (with unchanged stage tuples) are rejected.
 * 4. EvidencePages continuation stays bound to revision + storageWriteEpoch and
 *    preserves source fingerprint verification (SOURCE_SNAPSHOT_CHANGED).
 * 5. Single-call multi-statement literal search never returns torn COUNT(*) vs rows.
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
const { ContextQueryKernel } = require(path.join(serverDist, "skills/projectQueryService.js"));
const { ProjectGraphQueryService } = require(path.join(serverDist, "utils/indexer/graph/projectGraphQuery.js"));
const { ProjectKnowledgeService } = require(path.join(serverDist, "utils/indexer/knowledge/contextBuilder.js"));

function sha256(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function makeStageStatus(projectId, canonicalRoot, rev, overrides = {}) {
  const stages = {};
  const stageIds = [
    "project-discovery",
    "file-classification",
    "source-parsing",
    "symbol-index",
    "literal-index",
    "dependency-index",
    "reference-index",
    "project-graph",
    "knowledge-index",
  ];
  for (const stageId of stageIds) {
    stages[stageId] = {
      stageId,
      version: 1,
      status: "completed",
      inputRevision: rev,
      inputFingerprint: `fp_rev_${rev}`,
      outputRevision: rev,
      retryCount: 0,
      startedAtMs: 1000,
      completedAtMs: 1100,
      updatedAtMs: 1100,
      lastError: null,
      invalidationReason: null,
      checkpointMeta: null,
      ...(overrides[stageId] || {}),
    };
  }
  return {
    projectId,
    canonicalRoot,
    currentRevision: rev,
    paused: false,
    closing: false,
    lastCompletedStage: "knowledge-index",
    pendingJobs: 0,
    activeJobs: 0,
    failedJobs: 0,
    staleStages: [],
    stages,
  };
}

async function seedProject(root, dataDir) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const aContent = `export function targetFn() {\n  return "/api/token-v1";\n}\n`;
  const bContent = `import { targetFn } from "./a";\nexport function callerFn() {\n  return targetFn();\n}\n`;
  fs.writeFileSync(path.join(root, "src/a.ts"), aContent);
  fs.writeFileSync(path.join(root, "src/b.ts"), bContent);

  const hashA = sha256(aContent);
  const hashB = sha256(bContent);
  const statA = fs.statSync(path.join(root, "src/a.ts"));
  const statB = fs.statSync(path.join(root, "src/b.ts"));

  const info = await core.openProjectStorage(root, { dataDir });
  const canonicalRoot = info.canonicalRoot;
  const projectId = info.projectId;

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
      inputFingerprint: "cls_v1",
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
      inputFingerprint: "cls_v1",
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
      parseFingerprint: `pf_a_${hashA.slice(0, 8)}`,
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
      parseFingerprint: `pf_b_${hashB.slice(0, 8)}`,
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
      parseFingerprint: `pf_a_${hashA.slice(0, 8)}`,
      extractorVersion: 1,
      inputFingerprint: "sym_v1",
      symbols: [
        {
          symbolId: "sym_target_v1",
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
          localSymbolId: "sym_target_v1",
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
      parseFingerprint: `pf_b_${hashB.slice(0, 8)}`,
      extractorVersion: 1,
      inputFingerprint: "sym_v1",
      symbols: [
        {
          symbolId: "sym_caller_v1",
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
      imports: [
        {
          importId: "imp_b_1",
          sourceSpecifier: "./a",
          importKind: "named",
          importedName: "targetFn",
          localName: "targetFn",
          isTypeOnly: false,
          startOffset: 0,
          endOffset: 31,
          startLine: 1,
          startColumn: 0,
          endLine: 1,
          endColumn: 31,
        },
      ],
      exports: [],
    },
  ]);

  await core.replaceFileDependenciesBatch(canonicalRoot, [
    {
      fileId: fileB.fileId,
      symbolInputFingerprint: "sym_v1",
      configFingerprint: "cfg_v1",
      resolverVersion: 1,
      inputFingerprint: "dep_v1",
      dependencies: [
        {
          dependencyId: "dep_b_to_a_v1",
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
      parseFingerprint: `pf_b_${hashB.slice(0, 8)}`,
      exportSurfaceFingerprint: "esf_v1",
      extractorVersion: 1,
      resolverVersion: 1,
      indexStatus: "indexed",
      references: [
        {
          referenceId: "ref_b_calls_a_1",
          fromSymbolId: "sym_caller_v1",
          fromSymbolName: "callerFn",
          fromSymbolLine: 2,
          targetFileId: fileA.fileId,
          targetSymbolId: "sym_target_v1",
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
          sourceParseFingerprint: `pf_b_${hashB.slice(0, 8)}`,
        },
      ],
    },
  ]);

  await core.replaceFileLiteralsBatch(canonicalRoot, [
    {
      fileId: fileA.fileId,
      parseFingerprint: `pf_a_${hashA.slice(0, 8)}`,
      extractorVersion: 1,
      generationRevision: 1,
      indexStatus: "indexed",
      literals: [
        {
          literalId: "lit_a_v1",
          ownerSymbolId: "sym_target_v1",
          literalKind: "string",
          rawValue: '"/api/token-v1"',
          decodedValue: "/api/token-v1",
          canonicalAlias: "api_token_v1",
          regexpFlags: null,
          isDynamicFragment: false,
          startOffset: 36,
          endOffset: 51,
          startLine: 2,
          startColumn: 9,
          endLine: 2,
          endColumn: 24,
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
      searchableText: "src/a.ts targetFn api token v1",
      summaryText: "File src/a.ts exporting targetFn",
      metadataJson: JSON.stringify({ language: "typescript", fileRole: "source" }),
      sourceRefJson: JSON.stringify({ fileId: fileA.fileId, relativePath: "src/a.ts" }),
      knowledgeVersion: 1,
      inputFingerprint: "ku_v1",
    },
    {
      unitId: "symbol:sym_target_v1",
      unitType: "symbol",
      entityType: "symbol",
      entityId: "sym_target_v1",
      fileId: fileA.fileId,
      title: "targetFn",
      relativePath: "src/a.ts",
      searchableText: "targetFn function src/a.ts api token",
      summaryText: "Exported function targetFn returning /api/token-v1",
      metadataJson: JSON.stringify({ kind: "function", isExported: true, startLine: 1, endLine: 3 }),
      sourceRefJson: JSON.stringify({ fileId: fileA.fileId, relativePath: "src/a.ts", startLine: 1, endLine: 3 }),
      knowledgeVersion: 1,
      inputFingerprint: "ku_v1",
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
      inputFingerprint: "ku_v1",
    },
  ]);

  return { info, canonicalRoot, projectId, fileA, fileB };
}

async function assertRejectsConcurrentWrite(label, runQuery, performWrite) {
  let rejected = 0;
  for (let i = 0; i < 15; i++) {
    const epochStart = core.getStorageWriteEpoch(performWrite.canonicalRoot);
    const pQuery = runQuery();
    const pWrite = performWrite(i);
    let queryErr = null;
    try {
      await pQuery;
    } catch (err) {
      queryErr = err;
    }
    await pWrite;
    const epochEnd = core.getStorageWriteEpoch(performWrite.canonicalRoot);
    if (queryErr) {
      assert.equal(queryErr.code, "PROJECT_INDEX_NOT_READY", `${label}: unexpected error code ${queryErr.code}`);
      assert.equal(queryErr.retryable, true, `${label}: error must be retryable`);
      rejected++;
    }
    assert.ok(epochEnd > epochStart, `${label}: write must advance storageWriteEpoch`);
  }
  assert.ok(rejected > 0, `${label}: must reject concurrent SQLite writes via storageWriteEpoch`);
}

async function main() {
  assert.equal(core.isCoreAvailable(), true, "Rust core required");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase-a1-reg-"));
  const root = path.join(tmpBase, "proj");
  const dataDir = path.join(tmpBase, "data");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  let canonicalRoot = null;
  try {
    const seeded = await seedProject(root, dataDir);
    canonicalRoot = seeded.canonicalRoot;
    const { projectId, fileA, fileB } = seeded;
    const liveRevision = 1;
    let writeSeq = 0;
    let pendingMidFlightHook = null;

    const mutateClassificationOnly = async (tag) => {
      writeSeq++;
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
          classificationReason: `mid_flight_${tag}_${writeSeq}`,
          inputFingerprint: `cls_mf_${writeSeq}`,
        },
      ]);
    };
    mutateClassificationOnly.canonicalRoot = canonicalRoot;

    const host = {
      binding: {
        listProjects: () => [{ projectId, runtimeProjectId: projectId, projectName: "proj", canonicalRoot }],
      },
      index: {
        getKnowledgeService: (r) => {
          const svc = new ProjectKnowledgeService(r, {
            getProjectPipelineStatus: () => makeStageStatus(projectId, canonicalRoot, liveRevision),
          });
          return new Proxy(svc, {
            get(target, prop, receiver) {
              const orig = Reflect.get(target, prop, receiver);
              if (typeof orig !== "function") return orig;
              return async function (...args) {
                if (pendingMidFlightHook) {
                  const hook = pendingMidFlightHook;
                  pendingMidFlightHook = null;
                  await hook();
                }
                return orig.apply(target, args);
              };
            },
          });
        },
        getProjectGraph: (r) => {
          const g = new ProjectGraphQueryService(r);
          return new Proxy(g, {
            get(target, prop, receiver) {
              const orig = Reflect.get(target, prop, receiver);
              if (typeof orig !== "function") return orig;
              return async function (...args) {
                if (pendingMidFlightHook) {
                  const hook = pendingMidFlightHook;
                  pendingMidFlightHook = null;
                  await hook();
                }
                return orig.apply(target, args);
              };
            },
          });
        },
      },
      generation: {
        getProjectPipelineStatus: () => makeStageStatus(projectId, canonicalRoot, liveRevision),
        getProjectIndexingSnapshot: () => null,
      },
      sourceVerification: {
        strategy: "indexed-hash-and-reread",
        sensitivePathFiltering: true,
      },
      runtime: {
        getConnectionSummary: () => ({ agentConnected: true, connectedAgents: 1, connectedViewers: 0, retainedEvents: 1, retainedBytes: 100 }),
        queryNetwork: () => ({ totalMatched: 1, returnedCount: 1, items: [{ id: "net1", method: "GET", url: "/api/token-v1", callSiteStack: "at targetFn (src/a.ts:2:3)" }] }),
        queryConsole: () => ({ totalMatched: 0, returnedCount: 0, items: [] }),
        queryErrors: () => ({ totalMatched: 1, returnedCount: 1, items: [{ id: "err1", error: { message: "boom", stack: "Error: boom\n    at targetFn (src/a.ts:2:3)" } }] }),
        getCaptureMode: () => "all",
        setCaptureMode: (_ids, mode) => ({ mode, notifiedAgents: 1 }),
      },
    };

    const kernel = new ContextQueryKernel(host);

    const idleEndpoints = [
      ["getOverview", () => kernel.getOverview({ projectId })],
      ["searchKnowledge", () => kernel.searchKnowledge({ projectId, query: "targetFn" })],
      ["buildContext", () => kernel.buildContext({ projectId, query: "targetFn" })],
      ["navigate", () => kernel.navigate({ projectId, query: "targetFn" })],
      ["getSymbolContext", () => kernel.getSymbolContext({ projectId, symbolId: "sym_target_v1" })],
      ["findSymbols", () => kernel.findSymbols({ projectId, query: "targetFn" })],
      ["getFileContext", () => kernel.getFileContext({ projectId, fileId: fileA.fileId })],
      ["findLiteralLocations", () => kernel.findLiteralLocations({ projectId, query: "/api/token-v1" })],
      ["findSymbolReferences", () => kernel.findSymbolReferences({ projectId, symbolId: "sym_target_v1" })],
      ["getFileDependencies", () => kernel.getFileDependencies({ projectId, fileId: fileB.fileId })],
      ["getFileDependents", () => kernel.getFileDependents({ projectId, fileId: fileA.fileId })],
      ["traceGraphPath", () => kernel.traceGraphPath({ projectId, fromPath: "src/b.ts", toPath: "src/a.ts" })],
      ["getGraphNeighbors", () => kernel.getGraphNeighbors({ projectId, fileId: fileB.fileId })],
      ["getRuntimeNetworkEvents(correlate)", () => kernel.getRuntimeNetworkEvents({ projectId, correlate: true })],
      ["getRuntimeErrorEvents(correlate)", () => kernel.getRuntimeErrorEvents({ projectId, correlate: true })],
    ];
    for (const [name, fn] of idleEndpoints) {
      const res = await fn();
      assert.ok(res && res.project, `Idle endpoint ${name} should succeed`);
    }

    const hookedEndpoints = [
      ["getOverview", () => kernel.getOverview({ projectId })],
      ["searchKnowledge", () => kernel.searchKnowledge({ projectId, query: "targetFn" })],
      ["buildContext", () => kernel.buildContext({ projectId, query: "targetFn" })],
      ["navigate", () => kernel.navigate({ projectId, query: "targetFn" })],
      ["getSymbolContext", () => kernel.getSymbolContext({ projectId, symbolId: "sym_target_v1" })],
      ["getFileContext", () => kernel.getFileContext({ projectId, fileId: fileA.fileId })],
      ["traceGraphPath", () => kernel.traceGraphPath({ projectId, fromPath: "src/b.ts", toPath: "src/a.ts" })],
      ["getGraphNeighbors", () => kernel.getGraphNeighbors({ projectId, fileId: fileB.fileId })],
    ];
    for (const [name, fn] of hookedEndpoints) {
      pendingMidFlightHook = () => mutateClassificationOnly(name);
      await assert.rejects(
        fn,
        (err) => err && err.code === "PROJECT_INDEX_NOT_READY" && err.retryable === true,
        `Hooked mid-flight SQLite write must reject ${name}`
      );
      assert.equal(pendingMidFlightHook, null);
    }

    const directEndpoints = [
      ["findSymbols", () => kernel.findSymbols({ projectId, query: "targetFn" })],
      ["findLiteralLocations", () => kernel.findLiteralLocations({ projectId, query: "/api/token-v1" })],
      ["findSymbolReferences", () => kernel.findSymbolReferences({ projectId, symbolId: "sym_target_v1" })],
      ["getFileDependencies", () => kernel.getFileDependencies({ projectId, fileId: fileB.fileId })],
      ["getFileDependents", () => kernel.getFileDependents({ projectId, fileId: fileA.fileId })],
      ["getRuntimeNetworkEvents(correlate)", () => kernel.getRuntimeNetworkEvents({ projectId, correlate: true })],
      ["getRuntimeErrorEvents(correlate)", () => kernel.getRuntimeErrorEvents({ projectId, correlate: true })],
    ];
    for (const [name, fn] of directEndpoints) {
      let statusCalls = 0;
      const origGetStatus = host.generation.getProjectPipelineStatus;
      host.generation.getProjectPipelineStatus = () => {
        statusCalls++;
        const rev = statusCalls >= 2 ? liveRevision + 1 : liveRevision;
        return makeStageStatus(projectId, canonicalRoot, rev, {
          "project-discovery": { inputRevision: liveRevision, outputRevision: liveRevision },
          "file-classification": { inputRevision: liveRevision, outputRevision: liveRevision },
          "source-parsing": { inputRevision: liveRevision, outputRevision: liveRevision },
          "symbol-index": { inputRevision: liveRevision, outputRevision: liveRevision },
          "literal-index": { inputRevision: liveRevision, outputRevision: liveRevision },
          "dependency-index": { inputRevision: liveRevision, outputRevision: liveRevision },
          "reference-index": { inputRevision: liveRevision, outputRevision: liveRevision },
          "project-graph": { inputRevision: liveRevision, outputRevision: liveRevision },
          "knowledge-index": { inputRevision: liveRevision, outputRevision: liveRevision },
        });
      };
      try {
        await assert.rejects(
          fn,
          (err) => err && err.code === "PROJECT_INDEX_NOT_READY" && err.retryable === true,
          `Post-read revision fence must reject ${name}`
        );
        assert.ok(statusCalls >= 2);
      } finally {
        host.generation.getProjectPipelineStatus = origGetStatus;
      }
      await assertRejectsConcurrentWrite(name, fn, mutateClassificationOnly);
    }

    // Continuation binding + source fingerprint preservation
    const beforeToken = JSON.stringify({
      currentRevision: liveRevision,
      storageWriteEpoch: core.getStorageWriteEpoch(canonicalRoot),
      stages: [
        "project-discovery",
        "file-classification",
        "source-parsing",
        "symbol-index",
        "literal-index",
        "dependency-index",
        "reference-index",
        "project-graph",
        "knowledge-index",
      ].map((stageId) => ({
        stageId,
        version: 1,
        inputRevision: liveRevision,
        inputFingerprint: `fp_rev_${liveRevision}`,
        outputRevision: liveRevision,
      })),
    });
    const hashA = sha256(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"));
    kernel.evidencePages.remember("cont-1", projectId, beforeToken, [
      {
        kind: "excerpt",
        item: {
          relativePath: "src/a.ts",
          sourceFingerprint: hashA,
          text: 'export function targetFn() { return "/api/token-v1"; }',
        },
      },
    ]);
    const contOk = await kernel.continueEvidence({ projectId, cursor: "cont-1.0" });
    assert.equal(contOk.evidence.length, 1);

    const origA = fs.readFileSync(path.join(root, "src/a.ts"), "utf8");
    fs.writeFileSync(path.join(root, "src/a.ts"), origA + "// edited\n");
    await assert.rejects(
      () => kernel.continueEvidence({ projectId, cursor: "cont-1.0" }),
      (err) => err && err.code === "SOURCE_SNAPSHOT_CHANGED" && err.retryable === true
    );
    fs.writeFileSync(path.join(root, "src/a.ts"), origA);

    await mutateClassificationOnly("continuation_invalidation");
    await assert.rejects(
      () => kernel.continueEvidence({ projectId, cursor: "cont-1.0" }),
      (err) => err && err.code === "PROJECT_INDEX_NOT_READY"
    );

    // Single-call multi-statement atomicity
    let tornCount = 0;
    let stop = false;
    const writerLoop = (async () => {
      let toggle = false;
      while (!stop) {
        toggle = !toggle;
        const count = toggle ? 1 : 25;
        const literals = [];
        for (let k = 0; k < count; k++) {
          literals.push({
            literalId: `lit_reg_${k}`,
            ownerSymbolId: "sym_target_v1",
            literalKind: "string",
            rawValue: '"/api/reg-atomic"',
            decodedValue: "/api/reg-atomic",
            canonicalAlias: "api_reg_atomic",
            regexpFlags: null,
            isDynamicFragment: false,
            startOffset: k * 20,
            endOffset: k * 20 + 16,
            startLine: k + 1,
            startColumn: 0,
            endLine: k + 1,
            endColumn: 16,
          });
        }
        await core.replaceFileLiteralsBatch(canonicalRoot, [
          {
            fileId: fileA.fileId,
            parseFingerprint: "pf_reg",
            extractorVersion: 1,
            generationRevision: 1,
            indexStatus: "indexed",
            literals,
          },
        ]);
      }
    })();

    for (let r = 0; r < 300; r++) {
      const page = await core.searchLiteralsPage(canonicalRoot, {
        query: "/api/reg-atomic",
        limit: 50,
      });
      if (!page.hasMore && page.totalMatched !== page.matches.length) {
        tornCount++;
      }
    }
    stop = true;
    await writerLoop;
    assert.equal(tornCount, 0, "searchLiteralsPage must never return torn pages");

    console.log("PASS: Phase A.1 query consistency regression suite passed (15 endpoints, continuation, single-call atomicity)");
  } finally {
    if (canonicalRoot) {
      await core.closeProjectStorage(canonicalRoot).catch(() => {});
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
