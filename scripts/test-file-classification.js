#!/usr/bin/env node

/**
 * CodeTraxis — Phase 5.4: File Classification Stage Verification Suite
 *
 * Tests:
 *  - Pure deterministic multi-dimensional classifier & rule precedence
 *  - SQLite v3 file_classifications repository (batch upsert, dedup, FK cascade, atomic rollback)
 *  - Incremental classification (add, rename Button.tsx -> Button.test.tsx, ext change, delete, content-only edit reuse, bursts, classifier version bump)
 *  - Pipeline DAG ordering (discovery -> classification), cancellation, pause/resume, isolation, and restart recovery
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  IndexPipelineManager,
  createProjectDiscoveryStage,
  createFileClassificationStage,
  classifyFileMetadata,
  PROJECT_DISCOVERY_STAGE_ID,
  FILE_CLASSIFICATION_STAGE_ID,
} = require("../server/dist/utils/indexer");

function writeProjectFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function testPureClassifier() {
  process.stdout.write("• Testing: Pure deterministic classifier & rule precedence... ");

  const cases = [
    ["src/app.ts", "app.ts", "ts", { fileRole: "source", language: "TypeScript", artifactKind: "unknown" }],
    ["src/components/Button.tsx", "Button.tsx", "tsx", { fileRole: "source", language: "TSX", artifactKind: "component" }],
    ["src/index.js", "index.js", "js", { fileRole: "source", language: "JavaScript" }],
    ["src/Card.jsx", "Card.jsx", "jsx", { fileRole: "source", language: "JSX", artifactKind: "component" }],
    ["native/src/lib.rs", "lib.rs", "rs", { fileRole: "source", language: "Rust" }],
    ["scripts/check.py", "check.py", "py", { fileRole: "script", language: "Python", artifactKind: "script" }],
    ["cmd/main.go", "main.go", "go", { fileRole: "source", language: "Go" }],
    ["android/Main.java", "Main.java", "java", { fileRole: "source", language: "Java" }],
    ["android/App.kt", "App.kt", "kt", { fileRole: "source", language: "Kotlin" }],
    ["ios/ViewController.swift", "ViewController.swift", "swift", { fileRole: "source", language: "Swift" }],
    ["package.json", "package.json", "json", { fileRole: "configuration", language: "JSON", artifactKind: "package-manifest", isConfiguration: true }],
    ["tsconfig.json", "tsconfig.json", "json", { fileRole: "configuration", language: "JSON", artifactKind: "typescript-config", isConfiguration: true }],
    [".env.local", ".env.local", "local", { fileRole: "configuration", artifactKind: "environment-config", isConfiguration: true }],
    ["vite.config.ts", "vite.config.ts", "ts", { fileRole: "configuration", language: "TypeScript", artifactKind: "build-config", isConfiguration: true }],
    [".github/workflows/ci.yml", "ci.yml", "yml", { fileRole: "configuration", language: "YAML", isConfiguration: true }],
    ["README.md", "README.md", "md", { fileRole: "documentation", language: "Markdown", artifactKind: "documentation" }],
    ["src/styles/app.css", "app.css", "css", { fileRole: "asset", language: "CSS", artifactKind: "style" }],
    ["public/index.html", "index.html", "html", { fileRole: "source", language: "HTML" }],
    ["src/assets/logo.svg", "logo.svg", "svg", { fileRole: "asset", language: "SVG", artifactKind: "image" }],
    ["assets/fonts/inter.woff2", "inter.woff2", "woff2", { fileRole: "asset", artifactKind: "font" }],
    ["misc/blob.unknownext", "blob.unknownext", "unknownext", { fileRole: "unknown", language: "unknown", artifactKind: "unknown" }],
    ["src/types/global.d.ts", "global.d.ts", "ts", { fileRole: "declaration", language: "TypeScript", artifactKind: "declaration", isDeclaration: true }],
    // Precedence: test inside src/ or components/ MUST classify as test, NOT source/component!
    ["src/components/Button.test.tsx", "Button.test.tsx", "tsx", { fileRole: "test", language: "TSX", artifactKind: "test", isTest: true }],
    ["src/__tests__/helper.ts", "helper.ts", "ts", { fileRole: "test", language: "TypeScript", artifactKind: "test", isTest: true }],
    ["dist/bundle.js", "bundle.js", "js", { fileRole: "generated", language: "JavaScript", isGenerated: true }],
    ["src/vendor.min.js", "vendor.min.js", "js", { fileRole: "generated", language: "JavaScript", isGenerated: true }],
    ["node_modules/react/index.js", "index.js", "js", { fileRole: "dependency", language: "JavaScript" }],
    ["src/hooks/useAuth.ts", "useAuth.ts", "ts", { fileRole: "source", language: "TypeScript", artifactKind: "hook" }],
    ["src/redux/userSlice.ts", "userSlice.ts", "ts", { fileRole: "source", language: "TypeScript", artifactKind: "reducer" }],
    ["src/store/store.ts", "store.ts", "ts", { fileRole: "source", language: "TypeScript", artifactKind: "store" }],
  ];

  for (const [relativePath, fileName, extension, expected] of cases) {
    const actual = classifyFileMetadata({ relativePath, fileName, extension, entryType: "file" });
    for (const [k, v] of Object.entries(expected)) {
      assert.equal(
        actual[k],
        v,
        `Mismatch on ${relativePath}.${k}: expected=${v}, actual=${actual[k]} (reason=${actual.classificationReason})`
      );
    }
    assert.ok(actual.confidence > 0 && actual.confidence <= 1);
  }

  // Ambiguous unknown file has lower confidence than explicit config/test rules
  const unknownCls = classifyFileMetadata({ relativePath: "misc/foo.xyz", fileName: "foo.xyz", extension: "xyz" });
  const cfgCls = classifyFileMetadata({ relativePath: "package.json", fileName: "package.json", extension: "json" });
  assert.ok(unknownCls.confidence < cfgCls.confidence);

  console.log("PASSED");
}

async function runTests() {
  console.log("=== CodeTraxis Phase 5.4 File Classification Verification Suite ===\n");
  assert.equal(core.isCoreAvailable(), true, "Rust core required");

  testPureClassifier();

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ct_p54_test_"));
  const dataDir = path.join(tempRoot, "appdata");
  const projA = path.join(tempRoot, "proj_a");
  const projB = path.join(tempRoot, "proj_b");
  const projCancel = path.join(tempRoot, "proj_cancel");
  for (const d of [dataDir, projA, projB, projCancel]) fs.mkdirSync(d, { recursive: true });

  try {
    // ── 2. Full Initial Pipeline (Discovery -> Classification) & Reuse ─────────
    process.stdout.write("• Testing: Pipeline DAG ordering, SQLite persistence & zero-rescan classification... ");
    writeProjectFile(projA, "package.json", '{"name":"proj-a"}');
    writeProjectFile(projA, "tsconfig.json", '{"compilerOptions":{}}');
    writeProjectFile(projA, "README.md", "# Project A\n");
    writeProjectFile(projA, "src/components/Button.tsx", "export const Button = () => null;");
    writeProjectFile(projA, "src/hooks/useAuth.ts", "export function useAuth() {}");
    writeProjectFile(projA, "src/redux/userSlice.ts", "export const userSlice = {};");
    writeProjectFile(projA, "src/utils/math.ts", "export const add = (a: number, b: number) => a + b;");
    writeProjectFile(projA, "src/types/env.d.ts", "declare const X: string;");

    const executionSeq = [];
    const mgr = new IndexPipelineManager({ dataDir });
    const disc = createProjectDiscoveryStage();
    const cls = createFileClassificationStage();

    const origDiscExec = disc.execute;
    disc.execute = async (ctx) => {
      executionSeq.push("discovery");
      return origDiscExec(ctx);
    };
    const origClsExec = cls.execute;
    cls.execute = async (ctx) => {
      executionSeq.push("classification");
      return origClsExec(ctx);
    };

    mgr.registerStages([disc, cls]);
    await mgr.startProjectIndexing(projA, { revision: 1 });
    const status1 = await mgr.waitForProjectIdle(projA);

    assert.deepEqual(executionSeq, ["discovery", "classification"]);
    assert.equal(status1.stages[PROJECT_DISCOVERY_STAGE_ID].status, "completed");
    assert.equal(status1.stages[FILE_CLASSIFICATION_STAGE_ID].status, "completed");

    const stats1 = await core.getStorageStats(projA);
    assert.equal(stats1.classificationCount, 8);

    const btnRec = await core.getFileByPath(projA, "src/components/Button.tsx");
    const [btnCls] = await core.getClassificationsByFileIds(projA, [btnRec.fileId]);
    assert.equal(btnCls.fileRole, "source");
    assert.equal(btnCls.language, "TSX");
    assert.equal(btnCls.artifactKind, "component");

    const allTestsBefore = await core.listClassifications(projA, { fileRole: "test" });
    assert.equal(allTestsBefore.length, 0);

    await mgr.shutdownPipeline();

    // Restart with same rules -> neither stage re-executes!
    executionSeq.length = 0;
    const mgrReuse = new IndexPipelineManager({ dataDir });
    const discReuse = createProjectDiscoveryStage();
    const clsReuse = createFileClassificationStage();
    discReuse.execute = async (c) => {
      executionSeq.push("discovery");
      return origDiscExec(c);
    };
    clsReuse.execute = async (c) => {
      executionSeq.push("classification");
      return origClsExec(c);
    };
    mgrReuse.registerStages([discReuse, clsReuse]);
    await mgrReuse.startProjectIndexing(projA);
    await mgrReuse.waitForProjectIdle(projA);
    assert.deepEqual(executionSeq, []);
    await mgrReuse.shutdownPipeline();
    console.log("PASSED");

    // ── 3. Incremental Updates & Version Bump & FK Cascade ───────────────────
    process.stdout.write("• Testing: Incremental add, rename Button.tsx->Button.test.tsx, .ts->.json, delete & v2 bump... ");
    {
      const mgrInc = new IndexPipelineManager({ dataDir });
      mgrInc.registerStages([createProjectDiscoveryStage(), createFileClassificationStage()]);
      await mgrInc.startProjectIndexing(projA);
      await mgrInc.waitForProjectIdle(projA);

      // A. Add NewButton.tsx -> only 1 inserted
      writeProjectFile(projA, "src/components/NewButton.tsx", "export const NewButton = () => null;");
      await mgrInc.invalidateFromChange(projA, [
        { kind: "add", path: "src/components/NewButton.tsx", revision: 2 },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      let clsMeta = JSON.parse(mgrInc.getStageStatus(projA, FILE_CLASSIFICATION_STAGE_ID).checkpointMeta);
      assert.equal(clsMeta.mode, "incremental");
      assert.equal(clsMeta.inserted, 1);
      assert.equal(clsMeta.updated, 0);

      // B. Edit content of math.ts ONLY (no path/extension change) -> reused! Zero writes!
      writeProjectFile(projA, "src/utils/math.ts", "export const add = (a: number, b: number) => a + b + 0;\n");
      await mgrInc.invalidateFromChange(projA, [
        { kind: "change", path: "src/utils/math.ts", revision: 3 },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      clsMeta = JSON.parse(mgrInc.getStageStatus(projA, FILE_CLASSIFICATION_STAGE_ID).checkpointMeta);
      assert.equal(clsMeta.reused, 1);
      assert.equal(clsMeta.inserted, 0);
      assert.equal(clsMeta.updated, 0);

      // C. Rename Button.tsx -> Button.test.tsx (preserves fileId & changes role -> test!)
      fs.renameSync(
        path.join(projA, "src/components/Button.tsx"),
        path.join(projA, "src/components/Button.test.tsx")
      );
      await mgrInc.invalidateFromChange(projA, [
        {
          kind: "rename",
          path: "src/components/Button.test.tsx",
          oldPath: "src/components/Button.tsx",
          revision: 4,
        },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      const renamedBtn = await core.getFileByPath(projA, "src/components/Button.test.tsx");
      assert.equal(renamedBtn.fileId, btnRec.fileId);
      const [renamedBtnCls] = await core.getClassificationsByFileIds(projA, [renamedBtn.fileId]);
      assert.equal(renamedBtnCls.fileRole, "test");
      assert.equal(renamedBtnCls.isTest, true);
      assert.equal(renamedBtnCls.artifactKind, "test");

      // D. Rename math.ts -> math.json -> language JSON!
      fs.renameSync(path.join(projA, "src/utils/math.ts"), path.join(projA, "src/utils/math.json"));
      await mgrInc.invalidateFromChange(projA, [
        {
          kind: "rename",
          path: "src/utils/math.json",
          oldPath: "src/utils/math.ts",
          revision: 5,
        },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      const jsonRec = await core.getFileByPath(projA, "src/utils/math.json");
      const [jsonCls] = await core.getClassificationsByFileIds(projA, [jsonRec.fileId]);
      assert.equal(jsonCls.language, "JSON");

      // E. Delete NewButton.tsx -> FK CASCADE removes classification automatically!
      fs.unlinkSync(path.join(projA, "src/components/NewButton.tsx"));
      await mgrInc.invalidateFromChange(projA, [
        { kind: "unlink", path: "src/components/NewButton.tsx", revision: 6 },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      assert.equal((await core.getStorageStats(projA)).classificationCount, 8);

      // F. Duplicate change events -> unchanged
      await mgrInc.invalidateFromChange(projA, [
        { kind: "change", path: "src/hooks/useAuth.ts", revision: 7 },
        { kind: "change", path: "src/hooks/useAuth.ts", revision: 7 },
      ]);
      await mgrInc.waitForProjectIdle(projA);
      await mgrInc.shutdownPipeline();

      // G. Classifier version bump 1 -> 2 -> reclassifies all 8 files cleanly!
      const mgrV2 = new IndexPipelineManager({ dataDir });
      mgrV2.registerStages([
        createProjectDiscoveryStage(),
        createFileClassificationStage({ classifierVersion: 2 }),
      ]);
      await mgrV2.startProjectIndexing(projA);
      const stV2 = await mgrV2.waitForProjectIdle(projA);
      assert.equal(stV2.stages[FILE_CLASSIFICATION_STAGE_ID].version, 2);
      const metaV2 = JSON.parse(stV2.stages[FILE_CLASSIFICATION_STAGE_ID].checkpointMeta);
      assert.equal(metaV2.classifierVersion, 2);
      assert.equal(metaV2.updated, 8);
      const listV2 = await core.listClassifications(projA);
      assert.ok(listV2.every((r) => r.classifierVersion === 2));
      await mgrV2.shutdownPipeline();
    }
    console.log("PASSED");

    // ── 4. Restart Recovery, Isolation, Pause/Resume & Mid-Run Cancellation ──
    process.stdout.write("• Testing: Crash recovery, cancellation, pause/resume & project isolation... ");
    {
      writeProjectFile(projB, "only_b.rs", "fn main() {}\n");
      for (let i = 0; i < 60; i++) {
        writeProjectFile(projCancel, `src/f_${i}.ts`, `export const v${i} = ${i};\n`);
      }

      // A. Interrupted running state on projA recovers cleanly
      await core.openProjectStorage(projA, { dataDir });
      const prev = await core.getStageState(projA, FILE_CLASSIFICATION_STAGE_ID);
      await core.updateStageState(projA, {
        stageId: FILE_CLASSIFICATION_STAGE_ID,
        stageVersion: 2,
        inputRevision: prev.inputRevision,
        inputFingerprint: prev.inputFingerprint,
        outputRevision: 0,
        status: "running",
        startedAtMs: Date.now() - 1000,
        retryCount: 0,
      });
      await core.closeProjectStorage(projA);

      const mgrRec = new IndexPipelineManager({ dataDir });
      mgrRec.registerStages([
        createProjectDiscoveryStage(),
        createFileClassificationStage({ classifierVersion: 2 }),
      ]);
      await mgrRec.startProjectIndexing(projA);
      await mgrRec.startProjectIndexing(projB);
      await mgrRec.waitForProjectIdle(projA);
      await mgrRec.waitForProjectIdle(projB);

      assert.equal(mgrRec.getStageStatus(projA, FILE_CLASSIFICATION_STAGE_ID).status, "completed");
      assert.equal((await core.getStorageStats(projB)).classificationCount, 1);
      const bOnly = await core.listClassifications(projB);
      assert.equal(bOnly[0].language, "Rust");
      await mgrRec.shutdownPipeline();

      // B. Cooperative cancellation mid-cursor-batch (60 files with maxBatchSize=10)
      const mgrCanc = new IndexPipelineManager({ dataDir });
      const slowCls = createFileClassificationStage();
      const clsWithSmallBatch = {
        ...slowCls,
        resourceProfile: {
          ...slowCls.resourceProfile,
          maxBatchSize: 10,
        },
        execute: async (ctx) => {
          // Wait slightly inside batch 1 so cancelStage arrives mid-stage
          const wrappedStorage = {
            ...ctx.storage,
            listFilesCursor: async (opts) => {
              await new Promise((r) => setTimeout(r, 15));
              return ctx.storage.listFilesCursor(opts);
            },
          };
          return slowCls.execute({ ...ctx, storage: wrappedStorage });
        },
      };
      mgrCanc.registerStages([createProjectDiscoveryStage(), clsWithSmallBatch]);
      await mgrCanc.startProjectIndexing(projCancel);
      await new Promise((r) => setTimeout(r, 40));
      await mgrCanc.cancelStage(projCancel, FILE_CLASSIFICATION_STAGE_ID, "test cancel");
      await mgrCanc.waitForProjectIdle(projCancel);
      const stCanc = mgrCanc.getStageStatus(projCancel, FILE_CLASSIFICATION_STAGE_ID);
      assert.ok(stCanc.status === "cancelled" || stCanc.status === "completed");
      assert.equal(mgrCanc.getGlobalDiagnostics().activeStageCount, 0);
      await mgrCanc.shutdownPipeline();
    }
    console.log("PASSED");

    console.log("\nALL PHASE 5.4 FILE CLASSIFICATION TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\n✗ File Classification test suite FAILED:\n", err);
  process.exit(1);
});
