/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  AST_FORMAT_ID,
  AST_NORMALIZATION_VERSION,
  BabelParserAdapter,
  IndexPipelineManager,
  ParserAdapterRegistry,
  createFileClassificationStage,
  createProjectDiscoveryStage,
  createSourceParsingStage,
  createSymbolIndexStage,
  encodeAstDocument,
  SYMBOL_INDEX_STAGE_ID,
} = require("../server/dist/utils/indexer");
const {
  createReferenceIndexStage,
} = require("../server/dist/utils/indexer/stages/referenceIndexStage");
const {
  extractReferencesFromAst,
} = require("../server/dist/utils/indexer/symbols/referenceExtractor");
const {
  extractSymbolsFromAst,
} = require("../server/dist/utils/indexer/symbols/symbolExtractor");

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-ast-fix-${label}-`));
}

function remove(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function parseRecord(parsed) {
  return {
    fileId: 1,
    projectId: "project",
    parserId: "babel",
    parserVersion: parsed.parserVersion,
    parserConfigFingerprint: parsed.parserConfigFingerprint,
    astNormalizationVersion: AST_NORMALIZATION_VERSION,
    language: "typescript",
    status: "completed",
    contentHash: parsed.astDocument.sourceContentHash,
    fileSizeBytes: 10,
    modifiedMs: 1,
    parseFingerprint: "parse-fingerprint",
    diagnosticsJson: null,
    diagnosticsCount: 0,
    nodeCount: parsed.nodeCount,
    parseDurationMs: 1,
    parsedAtMs: 1,
  };
}

function artifact(encoded) {
  return {
    fileId: 1,
    projectId: "project",
    astFormat: encoded.astFormat,
    astNormalizationVersion: encoded.astNormalizationVersion,
    compression: encoded.compression,
    uncompressedBytes: encoded.uncompressedBytes,
    storedBytes: encoded.buffer.length,
    nodeCount: encoded.nodeCount,
    payload: encoded.buffer,
    updatedAtMs: 1,
  };
}

async function runReferenceValidation(currentArtifact) {
  const adapter = new BabelParserAdapter();
  const parsed = adapter.parse({
    relativePath: "src/empty.ts",
    language: "typescript",
    sourceText: "export const value = 1;",
  });
  assert.equal(parsed.status, "completed");
  const storedParse = parseRecord(parsed);
  let replaceCalls = 0;
  const storage = {
    listParseResults: async () => [storedParse],
    listReferenceIndexFiles: async () => [{
      fileId: 1,
      parseFingerprint: storedParse.parseFingerprint,
      exportSurfaceFingerprint: "surface",
      extractorVersion: 2,
      resolverVersion: 2,
      indexStatus: "indexed",
    }],
    deleteReferencesByFileIds: async () => ({ deleted: 0 }),
    getAstArtifactByFileId: async () => currentArtifact.value,
    replaceFileReferencesBatch: async () => {
      replaceCalls += 1;
      return { referencesPersisted: 0, noiseSkipped: 0 };
    },
  };
  const stage = createReferenceIndexStage();
  const context = {
    projectId: "project",
    canonicalRoot: "/tmp/project",
    inputRevision: 1,
    inputFingerprint: "input",
    previousOutputRevision: 1,
    previousCheckpointMeta: null,
    invalidationScope: { fullReset: false, affectedPaths: [], reasons: [], renames: [] },
    upstreamOutputs: new Map(),
    signal: new AbortController().signal,
    resourceBudget: { workloadKind: "cpu", estimatedMemoryBytes: 1, maxBatchSize: 100, maxConcurrentStorageOps: 1 },
    reportProgress: () => {},
    storage,
  };
  return { stage, context, parsed, storedParse, getReplaceCalls: () => replaceCalls };
}

async function testReferenceDecodeSafety() {
  process.stdout.write("1. AST decode safety and recovery... ");
  const adapter = new BabelParserAdapter();
  const parsed = adapter.parse({ relativePath: "src/empty.ts", language: "typescript", sourceText: "export const value = 1;" });
  const valid = artifact(encodeAstDocument(parsed.astDocument));
  const current = { value: valid };
  const fixture = await runReferenceValidation(current);

  await fixture.stage.execute(fixture.context);
  assert.equal(fixture.getReplaceCalls(), 0, "valid zero-reference state must remain reusable");

  for (const invalid of [
    null,
    { ...valid, payload: Buffer.from("not-deflate") },
    { ...valid, compression: "none", payload: Buffer.from(JSON.stringify({
      schemaVersion: AST_NORMALIZATION_VERSION,
      astFormat: AST_FORMAT_ID,
      parserId: "babel",
      parserVersion: "7.29.2",
      language: "typescript",
      sourceType: "module",
      nodeCount: valid.nodeCount,
      root: {},
    })) },
  ]) {
    current.value = invalid;
    await assert.rejects(() => fixture.stage.execute(fixture.context), /Required AST/);
    assert.equal(fixture.getReplaceCalls(), 0, "invalid AST must not replace existing references");
  }

  current.value = valid;
  await fixture.stage.execute(fixture.context);
  console.log("OK");
}

function testEffectiveFingerprints() {
  process.stdout.write("2. Path-sensitive parser fingerprints... ");
  const adapter = new BabelParserAdapter();
  const fp = (file) => adapter.getConfigFingerprint("javascript", file);
  assert.notEqual(fp("src/a.js"), fp("src/a.mjs"));
  assert.notEqual(fp("src/a.js"), fp("src/a.cjs"));
  assert.notEqual(fp("src/a.mjs"), fp("src/a.cjs"));
  assert.equal(fp("src/a.js"), fp("renamed/b.js"));
  assert.equal(fp("src/a.js"), fp("src/a.js"));
  assert.equal(adapter.parse({ relativePath: "a.js", language: "javascript", sourceText: "export const A = () => <A />;" }).status, "completed");
  assert.equal(adapter.parse({ relativePath: "a.mjs", language: "javascript", sourceText: "export const A = () => <A />;" }).status, "syntax_error");
  assert.equal(adapter.parse({ relativePath: "a.ts", language: "typescript", sourceText: "export const n: number = 1;" }).status, "completed");
  assert.equal(adapter.parse({ relativePath: "a.tsx", language: "tsx", sourceText: "export const A = () => <A />;" }).status, "completed");
  console.log("OK");
}

async function testInternalFailureClassification() {
  process.stdout.write("3. Internal parser failure classification and recovery... ");
  const project = tempDir("internal");
  const dataDir = tempDir("data");
  try {
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(project, "src/a.ts"), "export const a = 1;\n");
    const base = new BabelParserAdapter();
    let fail = true;
    const adapter = {
      parserId: base.parserId,
      parserVersion: base.parserVersion,
      astNormalizationVersion: base.astNormalizationVersion,
      supportedLanguages: base.supportedLanguages,
      getConfigFingerprint: (language, relativePath) => base.getConfigFingerprint(language, relativePath),
      supports: (language) => base.supports(language),
      parse: (input) => fail ? {
        status: "failed",
        parserId: base.parserId,
        parserVersion: base.parserVersion,
        parserConfigFingerprint: base.getConfigFingerprint(input.language, input.relativePath),
        astNormalizationVersion: base.astNormalizationVersion,
        language: input.language,
        durationMs: 0,
        nodeCount: 0,
        diagnostics: [{ severity: "error", message: "internal", line: 0, column: 0, offset: null }],
        astDocument: null,
      } : base.parse(input),
    };
    const registry = new ParserAdapterRegistry();
    registry.register(adapter);
    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([createProjectDiscoveryStage(), createFileClassificationStage(), createSourceParsingStage({ registry })]);
    await manager.startProjectIndexing(project, { revision: 1 });
    let status = await manager.waitForProjectIdle(project);
    assert.equal(status.stages["source-parsing"].status, "failed");
    assert.match(status.stages["source-parsing"].lastError, /Internal parser failure/);
    fail = false;
    await manager.invalidateStage(project, "source-parsing", "recovery", { fullReset: true, affectedPaths: [], reasons: ["recovery"] }, { autoSchedule: true });
    status = await manager.waitForProjectIdle(project);
    assert.equal(status.stages["source-parsing"].status, "completed");
    await manager.shutdownPipeline();
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    remove(project);
    remove(dataDir);
  }
  console.log("OK");
}

function testSemanticNormalization() {
  process.stdout.write("4. Semantic normalization fidelity... ");
  const adapter = new BabelParserAdapter();
  const longName = `property_${"x".repeat(240)}`;
  const longSpecifier = `./${"module_".repeat(30)}target`;
  const source = `
    import { target as alias } from ${JSON.stringify(longSpecifier)};
    export const endpointMap = { ${JSON.stringify(longName)}: "/api/example/" };
    export function invoke() { alias(); return endpointMap[${JSON.stringify(longName)}](); }
    export const template = \`prefix-\${alias}-suffix\`;
    export const matcher = /hello+/gi;
  `;
  const parsed = adapter.parse({ relativePath: "src/semantic.ts", language: "typescript", sourceText: source });
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.astDocument.schemaVersion, AST_NORMALIZATION_VERSION);
  assert.equal(parsed.astDocument.astFormat, AST_FORMAT_ID);
  const stack = [parsed.astDocument.root];
  let sawLongName = false;
  let sawLongSpecifier = false;
  let sawTemplate = false;
  let sawRegex = false;
  while (stack.length) {
    const node = stack.pop();
    if (node.n === longName) sawLongName = true;
    if (node.n === longSpecifier) sawLongSpecifier = true;
    if (node.t === "TemplateElement" && typeof node.v?.raw === "string") sawTemplate = true;
    if (node.t === "RegExpLiteral" && node.v?.pattern === "hello+" && node.v?.flags === "gi") sawRegex = true;
    for (const child of node.c ?? []) stack.push(child);
  }
  assert.ok(sawLongName && sawLongSpecifier && sawTemplate && sawRegex);

  const extracted = extractSymbolsFromAst(parsed.astDocument, "project", 1);
  assert.ok(extracted.imports.some((item) => item.sourceSpecifier === longSpecifier));
  assert.ok(extracted.symbols.some((item) => item.name === longName));
  const refs = extractReferencesFromAst(parsed.astDocument, 1, []);
  assert.ok(refs.some((item) => item.sourceName === longName && item.qualifierName === "endpointMap"));

  const oldV1 = { ...parsed.astDocument, schemaVersion: 1, astFormat: "normalized-ast-v1" };
  assert.throws(() => require("../server/dist/utils/indexer").decodeAstDocument(Buffer.from(JSON.stringify(oldV1)), "none"), /Incompatible normalized AST/);
  console.log("OK");
}

async function testSymbolIndexArtifactFailurePreservesState() {
  process.stdout.write("5. Symbol index artifact failure preserves committed state... ");
  const project = tempDir("symbol-artifact");
  const dataDir = tempDir("symbol-data");
  let manager;
  try {
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(project, "src/service.ts"),
      "export function stableSymbol() { return 1; }\n"
    );

    manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
      createSymbolIndexStage(),
    ]);
    await manager.startProjectIndexing(project, { revision: 1 });
    let status = await manager.waitForProjectIdle(project);
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "completed");

    const file = await core.getFileByPath(project, "src/service.ts");
    const before = await core.getSymbolsByFileId(project, file.fileId, { limit: 100 });
    const stableBefore = before.find((symbol) => symbol.name === "stableSymbol");
    assert.ok(stableBefore, "baseline symbol must exist before artifact corruption");

    const [parseResult] = await core.getParseResultsByFileIds(project, [file.fileId]);
    const validArtifact = await core.getAstArtifactByFileId(project, file.fileId);
    assert.ok(parseResult && validArtifact, "completed parse and artifact must exist");
    const toParseInput = (astArtifact) => ({
      fileId: parseResult.fileId,
      parserId: parseResult.parserId,
      parserVersion: parseResult.parserVersion,
      parserConfigFingerprint: parseResult.parserConfigFingerprint,
      astNormalizationVersion: parseResult.astNormalizationVersion,
      language: parseResult.language,
      status: parseResult.status,
      contentHash: parseResult.contentHash,
      fileSizeBytes: parseResult.fileSizeBytes,
      modifiedMs: parseResult.modifiedMs,
      parseFingerprint: parseResult.parseFingerprint,
      diagnosticsJson: parseResult.diagnosticsJson,
      diagnosticsCount: parseResult.diagnosticsCount,
      nodeCount: parseResult.nodeCount,
      parseDurationMs: parseResult.parseDurationMs,
      astArtifact,
    });

    await core.upsertParseResultsBatch(project, [toParseInput({
      astFormat: validArtifact.astFormat,
      astNormalizationVersion: validArtifact.astNormalizationVersion,
      compression: "none",
      uncompressedBytes: 12,
      nodeCount: validArtifact.nodeCount,
      payload: Buffer.from("not-valid-ast"),
    })]);
    await manager.invalidateStage(
      project,
      SYMBOL_INDEX_STAGE_ID,
      "corrupt artifact fixture",
      { fullReset: true, affectedPaths: [], reasons: ["corrupt artifact fixture"] },
      { autoSchedule: true }
    );
    status = await manager.waitForProjectIdle(project);
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "stale");
    assert.match(status.stages[SYMBOL_INDEX_STAGE_ID].lastError, /Required AST|Invalid|decode/i);
    assert.equal(status.staleStages, 1, "incomplete artifact must keep the index non-ready");

    const afterFailure = await core.getSymbolsByFileId(project, file.fileId, { limit: 100 });
    const stableAfterFailure = afterFailure.find((symbol) => symbol.name === "stableSymbol");
    assert.equal(
      stableAfterFailure?.symbolId,
      stableBefore.symbolId,
      "failed extraction must preserve the previously committed symbol"
    );

    await core.upsertParseResultsBatch(project, [toParseInput({
      astFormat: validArtifact.astFormat,
      astNormalizationVersion: validArtifact.astNormalizationVersion,
      compression: validArtifact.compression,
      uncompressedBytes: validArtifact.uncompressedBytes,
      nodeCount: validArtifact.nodeCount,
      payload: validArtifact.payload,
    })]);
    await manager.invalidateStage(
      project,
      SYMBOL_INDEX_STAGE_ID,
      "restore valid artifact",
      { fullReset: true, affectedPaths: [], reasons: ["restore valid artifact"] },
      { autoSchedule: true }
    );
    status = await manager.waitForProjectIdle(project);
    assert.equal(status.stages[SYMBOL_INDEX_STAGE_ID].status, "completed");
    assert.equal(status.staleStages, 0);
    const recovered = await core.getSymbolsByFileId(project, file.fileId, { limit: 100 });
    assert.ok(recovered.some((symbol) => symbol.name === "stableSymbol"));
  } finally {
    if (manager) await manager.shutdownPipeline().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    remove(project);
    remove(dataDir);
  }
  console.log("OK");
}

async function main() {
  await testReferenceDecodeSafety();
  testEffectiveFingerprints();
  await testInternalFailureClassification();
  testSemanticNormalization();
  await testSymbolIndexArtifactFailurePreservesState();
  console.log("ALL PARSING/AST CORRECTNESS TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
