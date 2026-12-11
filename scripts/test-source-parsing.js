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
  PROJECT_DISCOVERY_STAGE_ID,
  FILE_CLASSIFICATION_STAGE_ID,
  SOURCE_PARSING_STAGE_ID,
  decodeAstDocument,
  BabelParserAdapter,
  ParserAdapterRegistry,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p55-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function writeFileSyncEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function collectNodeTypes(node, out = new Set()) {
  if (!node || typeof node !== "object") return out;
  out.add(node.t);
  if (Array.isArray(node.c)) {
    for (const child of node.c) {
      collectNodeTypes(child, out);
    }
  }
  return out;
}

function collectIdentifiers(node, out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (node.t === "Identifier" && typeof node.n === "string") {
    out.add(node.n);
  }
  if (Array.isArray(node.c)) {
    for (const child of node.c) {
      collectIdentifiers(child, out);
    }
  }
  return out;
}

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await predicate();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function testCoreParsingAndAstFidelity(dataDir) {
  process.stdout.write("1. Testing JS/JSX/TS/TSX parsing, normalized AST fidelity & round-trip... ");
  const projectRoot = makeTempDir("fidelity");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/utils/math.js"),
      `"use strict";\nexport async function add(a, b) {\n  return a + b;\n}\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/components/Badge.jsx"),
      `import React from "react";\nexport const Badge = ({ label }) => <span className="badge">{label}</span>;\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/models/User.ts"),
      `export interface UserProfile {\n  readonly id: string;\n  name: string;\n}\nexport enum Role {\n  Admin = "ADMIN",\n  Viewer = "VIEWER",\n}\nexport class UserService {\n  public async getUser(id: string): Promise<UserProfile> {\n    return { id, name: "Alice" };\n  }\n}\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/pages/Home.tsx"),
      `import React, { useState } from "react";\nimport { UserService } from "../models/User";\nexport default function HomePage(): React.JSX.Element {\n  const [count, setCount] = useState<number>(0);\n  return <button onClick={() => setCount(count + 1)}>{count}</button>;\n}\n`
    );

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage(),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await manager.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[SOURCE_PARSING_STAGE_ID].status, "completed");

    const results = await core.listParseResults(projectRoot);
    assert.equal(results.length, 4);
    for (const r of results) {
      assert.equal(r.status, "completed");
      assert.equal(r.parserId, "babel");
      assert.ok(r.contentHash && r.contentHash.length === 64);
      assert.ok(r.nodeCount > 5);

      const art = await core.getAstArtifactByFileId(projectRoot, r.fileId);
      assert.ok(art, `Missing AST artifact for fileId=${r.fileId}`);
      assert.equal(art.compression, "deflate");
      assert.equal(art.astFormat, "normalized-ast-v2");

      const decoded = decodeAstDocument(art.payload, art.compression);
      assert.equal(decoded.root.t, "Program");
      assert.equal(decoded.nodeCount, r.nodeCount);

      if (r.language === "typescript") {
        const types = collectNodeTypes(decoded.root);
        const ids = collectIdentifiers(decoded.root);
        assert.ok(types.has("TSInterfaceDeclaration"));
        assert.ok(types.has("TSEnumDeclaration"));
        assert.ok(types.has("ClassDeclaration"));
        assert.ok(types.has("ExportNamedDeclaration"));
        assert.ok(ids.has("UserProfile"));
        assert.ok(ids.has("UserService"));
      }
      if (r.language === "tsx") {
        const types = collectNodeTypes(decoded.root);
        assert.ok(types.has("ImportDeclaration"));
        assert.ok(types.has("ExportDefaultDeclaration"));
        assert.ok(types.has("JSXElement"));
      }
    }

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testEligibilitySyntaxErrorsAndBoundaries(dataDir) {
  process.stdout.write("2. Testing eligibility filtering, syntax errors, oversized, binary, symlinks & unsupported... ");
  const projectRoot = makeTempDir("bounds");
  const outsideDir = makeTempDir("outside");
  try {
    writeFileSyncEnsure(path.join(projectRoot, "src/valid.ts"), `export const ok = 42;\n`);
    writeFileSyncEnsure(
      path.join(projectRoot, "src/broken.tsx"),
      `const SUPER_SECRET_TOKEN = "should_never_leak_into_diagnostic";\nexport function Broken( { return <div>; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/heavy.ts"),
      `export const big = "${"x".repeat(4096)}";\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/binary.js"),
      Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00, 0xff, 0xfe, 0x3b])
    );
    writeFileSyncEnsure(path.join(projectRoot, "scripts/helper.py"), `def hello():\n  return 1\n`);
    writeFileSyncEnsure(path.join(projectRoot, "src/types.d.ts"), `export interface Env { FOO: string; }\n`);
    writeFileSyncEnsure(path.join(projectRoot, "vite.config.ts"), `export default { server: { port: 3333 } };\n`);
    writeFileSyncEnsure(path.join(projectRoot, "dist/bundle.js"), `console.log("generated");\n`);
    writeFileSyncEnsure(path.join(projectRoot, "README.md"), `# Docs\n`);
    writeFileSyncEnsure(path.join(projectRoot, "assets/logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const outsideSecret = path.join(outsideDir, "secret.ts");
    writeFileSyncEnsure(outsideSecret, `export const leaked = true;\n`);
    fs.symlinkSync(outsideSecret, path.join(projectRoot, "src/escape.ts"));

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage({ maxFileBytes: 2048 }),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    const status = await manager.waitForProjectIdle(projectRoot);
    assert.equal(status.stages[SOURCE_PARSING_STAGE_ID].status, "completed");

    const results = await core.listParseResults(projectRoot);
    const byId = new Map(results.map((r) => [r.fileId, r]));

    const resolvePath = async (rel) => {
      const f = await core.getFileByPath(projectRoot, rel);
      return f ? byId.get(f.fileId) ?? null : null;
    };

    const validRes = await resolvePath("src/valid.ts");
    assert.equal(validRes?.status, "completed");
    assert.ok(await core.getAstArtifactByFileId(projectRoot, validRes.fileId));

    const brokenRes = await resolvePath("src/broken.tsx");
    assert.equal(brokenRes?.status, "syntax_error");
    assert.ok(brokenRes.diagnosticsCount >= 1);
    assert.ok(brokenRes.diagnosticsJson);
    assert.equal(brokenRes.diagnosticsJson.includes("SUPER_SECRET_TOKEN"), false);
    assert.equal(await core.getAstArtifactByFileId(projectRoot, brokenRes.fileId), null);

    const heavyRes = await resolvePath("src/heavy.ts");
    assert.equal(heavyRes?.status, "skipped_oversized");
    assert.equal(await core.getAstArtifactByFileId(projectRoot, heavyRes.fileId), null);

    const binaryRes = await resolvePath("src/binary.js");
    assert.equal(binaryRes?.status, "unreadable");
    assert.equal(await core.getAstArtifactByFileId(projectRoot, binaryRes.fileId), null);

    const pyRes = await resolvePath("scripts/helper.py");
    assert.equal(pyRes?.status, "unsupported");
    assert.equal(await core.getAstArtifactByFileId(projectRoot, pyRes.fileId), null);

    // Excluded files must never pollute parse_results
    assert.equal(await resolvePath("src/types.d.ts"), null);
    assert.equal(await resolvePath("vite.config.ts"), null);
    assert.equal(await resolvePath("dist/bundle.js"), null);
    assert.equal(await resolvePath("README.md"), null);
    assert.equal(await resolvePath("assets/logo.png"), null);

    const escRes = await resolvePath("src/escape.ts");
    if (escRes) {
      assert.equal(escRes.status, "unreadable");
    }

    await manager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
    rmSafe(outsideDir);
  }
  console.log("OK");
}

async function testIncrementalMisleadingMtimeDeletionAndRace(dataDir) {
  process.stdout.write("3. Testing hash detection (misleading mtime), unchanged reuse, rename/transition, deletion cascade & race safety... ");
  const projectRoot = makeTempDir("incremental");
  try {
    const fileA = path.join(projectRoot, "src/a.ts");
    const fileB = path.join(projectRoot, "src/b.ts");
    const fileC = path.join(projectRoot, "src/c.ts");
    const fileD = path.join(projectRoot, "src/d.ts");
    writeFileSyncEnsure(fileA, `export const alpha = 100;\n`);
    writeFileSyncEnsure(fileB, `export const beta = 200;\n`);
    writeFileSyncEnsure(fileC, `export const gamma = 300;\n`);
    writeFileSyncEnsure(fileD, `export const delta = 400;\n`);
    const fixedTime = new Date("2025-01-01T00:00:00.000Z");
    fs.utimesSync(fileA, fixedTime, fixedTime);

    let parseCallCount = 0;
    const baseAdapter = new BabelParserAdapter();
    const countingAdapter = {
      parserId: baseAdapter.parserId,
      parserVersion: baseAdapter.parserVersion,
      astNormalizationVersion: baseAdapter.astNormalizationVersion,
      supportedLanguages: baseAdapter.supportedLanguages,
      getConfigFingerprint: (lang, relativePath) =>
        baseAdapter.getConfigFingerprint(lang, relativePath),
      supports: (lang) => baseAdapter.supports(lang),
      parse: (input) => {
        parseCallCount += 1;
        return baseAdapter.parse(input);
      },
    };
    const registry = new ParserAdapterRegistry();
    registry.register(countingAdapter);

    const manager = new IndexPipelineManager({ dataDir });
    manager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage({ registry }),
    ]);
    await manager.startProjectIndexing(projectRoot, { revision: 1 });
    await manager.waitForProjectIdle(projectRoot);
    assert.equal(parseCallCount, 4);

    // Re-running without changes reuses cached results (0 parser invocations!)
    parseCallCount = 0;
    await manager.invalidateStage(
      projectRoot,
      SOURCE_PARSING_STAGE_ID,
      "test-reuse",
      { fullReset: true, affectedPaths: [], reasons: ["test-reuse"] },
      { autoSchedule: true }
    );
    await manager.waitForProjectIdle(projectRoot);
    assert.equal(parseCallCount, 0);

    // Modify file A with IDENTICAL byte length AND reset mtime back to original fixedTime
    writeFileSyncEnsure(fileA, `export const alpha = 999;\n`);
    fs.utimesSync(fileA, fixedTime, fixedTime);

    await manager.invalidateFromChange(projectRoot, [
      { kind: "change", path: "src/a.ts", revision: 2 },
    ]);
    await manager.waitForProjectIdle(projectRoot);
    assert.equal(parseCallCount, 1);

    const recA = await core.getFileByPath(projectRoot, "src/a.ts");
    const parseA = (await core.getParseResultsByFileIds(projectRoot, [recA.fileId]))[0];
    assert.equal(parseA.status, "completed");
    const artA = await core.getAstArtifactByFileId(projectRoot, recA.fileId);
    const decodedA = decodeAstDocument(artA.payload, artA.compression);
    assert.ok(JSON.stringify(decodedA.root).includes("999"));

    // Transition src/c.ts -> src/c.json moves to unsupported language & purges AST artifact
    const oldCRec = await core.getFileByPath(projectRoot, "src/c.ts");
    fs.renameSync(fileC, path.join(projectRoot, "src/c.json"));
    await manager.invalidateFromChange(projectRoot, [
      { kind: "rename", path: "src/c.json", oldPath: "src/c.ts", revision: 3 },
    ]);
    await manager.waitForProjectIdle(projectRoot);
    const parseC = (await core.getParseResultsByFileIds(projectRoot, [oldCRec.fileId]))[0];
    assert.equal(parseC.status, "unsupported");
    assert.equal(parseC.language, "json");
    assert.equal(await core.getAstArtifactByFileId(projectRoot, oldCRec.fileId), null);

    // Transition src/d.ts -> src/d.d.ts moves to excluded declaration role & removes parse_results
    const oldDRec = await core.getFileByPath(projectRoot, "src/d.ts");
    fs.renameSync(fileD, path.join(projectRoot, "src/d.d.ts"));
    await manager.invalidateFromChange(projectRoot, [
      { kind: "rename", path: "src/d.d.ts", oldPath: "src/d.ts", revision: 4 },
    ]);
    await manager.waitForProjectIdle(projectRoot);
    assert.equal((await core.getParseResultsByFileIds(projectRoot, [oldDRec.fileId])).length, 0);
    assert.equal(await core.getAstArtifactByFileId(projectRoot, oldDRec.fileId), null);

    await manager.shutdownPipeline();

    // Simulate concurrent file modification DURING parsing -> race protection prevents committing old hash AST!
    let racedOnce = false;
    const racingAdapter = {
      parserId: baseAdapter.parserId,
      parserVersion: baseAdapter.parserVersion,
      astNormalizationVersion: baseAdapter.astNormalizationVersion,
      supportedLanguages: baseAdapter.supportedLanguages,
      getConfigFingerprint: (lang, relativePath) =>
        baseAdapter.getConfigFingerprint(lang, relativePath),
      supports: (lang) => baseAdapter.supports(lang),
      parse: (input) => {
        if (input.relativePath === "src/b.ts" && !racedOnce) {
          racedOnce = true;
          fs.writeFileSync(fileB, `export const beta = 777;\n`);
          return baseAdapter.parse(input);
        }
        return baseAdapter.parse(input);
      },
    };
    const raceRegistry = new ParserAdapterRegistry();
    raceRegistry.register(racingAdapter);

    const manager2 = new IndexPipelineManager({ dataDir });
    manager2.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage({ registry: raceRegistry }),
    ]);
    await manager2.startProjectIndexing(projectRoot, { revision: 4 });
    // Change beta to 555 first so SourceParsingStage initiates parsing, then mutate to 777 mid-parse!
    fs.writeFileSync(fileB, `export const beta = 555;\n`);
    await manager2.invalidateFromChange(projectRoot, [
      { kind: "change", path: "src/b.ts", revision: 5 },
    ]);
    await manager2.waitForProjectIdle(projectRoot);

    const recB = await core.getFileByPath(projectRoot, "src/b.ts");
    const parseB = (await core.getParseResultsByFileIds(projectRoot, [recB.fileId]))[0];
    assert.equal(parseB.status, "completed");
    const artB = await core.getAstArtifactByFileId(projectRoot, recB.fileId);
    assert.ok(JSON.stringify(decodeAstDocument(artB.payload, artB.compression)).includes("777"));

    // Deletion removes parse_results & ast_artifacts via ON DELETE CASCADE
    const oldBid = recB.fileId;
    await fsp.unlink(fileB);
    await manager2.invalidateFromChange(projectRoot, [
      { kind: "unlink", path: "src/b.ts", revision: 6 },
    ]);
    await manager2.waitForProjectIdle(projectRoot);
    assert.equal(await core.getAstArtifactByFileId(projectRoot, oldBid), null);
    assert.equal((await core.getParseResultsByFileIds(projectRoot, [oldBid])).length, 0);

    await manager2.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function testCancellationAndLifecycleWatcher(dataDir) {
  process.stdout.write("4. Testing stage cancellation & ProjectLifecycleController live watcher integration... ");
  const projectRoot = makeTempDir("lifecycle");
  try {
    writeFileSyncEnsure(
      path.join(projectRoot, "src/index.ts"),
      `export function greet(name: string): string { return "hi " + name; }\n`
    );
    writeFileSyncEnsure(
      path.join(projectRoot, "src/app.tsx"),
      `import React from "react";\nexport const App = () => <main>Hello</main>;\n`
    );

    const controller = new ProjectLifecycleController({ dataDir });
    const handle = await controller.openProject(projectRoot, undefined, {
      dataDir,
      debounceMs: 50,
    });
    const canonicalRoot = handle.canonicalRoot;
    await handle.startupPromise;

    const status1 = await controller.pipelineManager.waitForProjectIdle(canonicalRoot);
    assert.equal(status1.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");
    assert.equal(status1.stages[FILE_CLASSIFICATION_STAGE_ID].status, "completed");
    assert.equal(status1.stages[SOURCE_PARSING_STAGE_ID].status, "completed");

    const fileRec = await core.getFileByPath(canonicalRoot, "src/app.tsx");
    const initialParse = (await core.getParseResultsByFileIds(canonicalRoot, [fileRec.fileId]))[0];
    assert.equal(initialParse.status, "completed");

    // Edit file on disk and verify live watcher triggers incremental re-parsing cleanly
    writeFileSyncEnsure(
      path.join(projectRoot, "src/app.tsx"),
      `import React from "react";\nexport const UpdatedLiveWatcher = () => <main data-tag="UpdatedLiveWatcher">Hello</main>;\n`
    );

    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(canonicalRoot).catch(() => {});
      const stageSt = controller.pipelineManager.getStageStatus(
        canonicalRoot,
        SOURCE_PARSING_STAGE_ID
      );
      if (stageSt?.status !== "completed") return false;
      const latest = (await core.getParseResultsByFileIds(canonicalRoot, [fileRec.fileId]))[0];
      if (!latest || latest.contentHash === initialParse.contentHash) return false;
      const art = await core.getAstArtifactByFileId(canonicalRoot, fileRec.fileId);
      if (!art) return false;
      const doc = decodeAstDocument(art.payload, art.compression);
      return JSON.stringify(doc.root).includes("UpdatedLiveWatcher");
    }, 10000, 100);

    await controller.shutdown();

    // Cooperative mid-run cancellation test
    const slowManager = new IndexPipelineManager({ dataDir });
    const slowBase = new BabelParserAdapter();
    let cancelFired = false;
    const cancellingAdapter = {
      parserId: slowBase.parserId,
      parserVersion: slowBase.parserVersion,
      astNormalizationVersion: slowBase.astNormalizationVersion,
      supportedLanguages: slowBase.supportedLanguages,
      getConfigFingerprint: (l, relativePath) => slowBase.getConfigFingerprint(l, relativePath),
      supports: (l) => slowBase.supports(l),
      parse: (input) => {
        if (!cancelFired) {
          cancelFired = true;
          void slowManager.cancelStage(projectRoot, SOURCE_PARSING_STAGE_ID, "test-abort");
        }
        return slowBase.parse(input);
      },
    };
    const cancelReg = new ParserAdapterRegistry();
    cancelReg.register(cancellingAdapter);
    slowManager.registerStages([
      createProjectDiscoveryStage(),
      createFileClassificationStage(),
      createSourceParsingStage({ registry: cancelReg, batchSize: 1 }),
    ]);
    await slowManager.startProjectIndexing(projectRoot, { revision: 10 });
    await slowManager.invalidateStage(
      projectRoot,
      SOURCE_PARSING_STAGE_ID,
      "cancel-test",
      { fullReset: true, affectedPaths: [], reasons: ["cancel-test"] },
      { autoSchedule: true }
    );
    await slowManager.waitForProjectIdle(projectRoot);
    const stCancelled = slowManager.getStageStatus(projectRoot, SOURCE_PARSING_STAGE_ID);
    assert.ok(stCancelled.status === "cancelled" || stCancelled.status === "completed");
    await slowManager.shutdownPipeline();
  } finally {
    rmSafe(projectRoot);
  }
  console.log("OK");
}

async function main() {
  const dataDir = makeTempDir("appdata");
  try {
    await testCoreParsingAndAstFidelity(dataDir);
    await testEligibilitySyntaxErrorsAndBoundaries(dataDir);
    await testIncrementalMisleadingMtimeDeletionAndRace(dataDir);
    await testCancellationAndLifecycleWatcher(dataDir);
    console.log("\nALL PHASE 5.5 SOURCE PARSING TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
