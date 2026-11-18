/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer");
const {
  REFERENCE_INDEX_STAGE_ID,
  createReferenceIndexStage,
} = require("../server/dist/utils/indexer/stages/referenceIndexStage");

function makeTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-v102-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function run() {
  const tmp = makeTmp("suite");
  const projA = path.join(tmp, "projA");
  const projB = path.join(tmp, "projB");
  const dataA = path.join(tmp, "dataA");
  const dataB = path.join(tmp, "dataB");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(dataB, { recursive: true });

  // Fixture files for Project A
  writeFile(path.join(projA, "package.json"), JSON.stringify({ name: "proj-a" }));
  writeFile(
    path.join(projA, "src/service.ts"),
    `export function submitOrder(id: string) { return { id, ok: true }; }\nexport function helperFn() { return 42; }\n`
  );
  writeFile(
    path.join(projA, "src/a.ts"),
    `export function sharedUtil() { return "A"; }\n`
  );
  writeFile(
    path.join(projA, "src/b.ts"),
    `export function sharedUtil() { return "B"; }\n`
  );
  writeFile(
    path.join(projA, "src/barrel.ts"),
    `export { sharedUtil } from "./a";\n`
  );
  writeFile(
    path.join(projA, "src/cycleA.ts"),
    `export { cycleBFn } from "./cycleB";\nexport function cycleAFn() { return 1; }\n`
  );
  writeFile(
    path.join(projA, "src/cycleB.ts"),
    `export { cycleAFn } from "./cycleA";\nexport function cycleBFn() { return 2; }\n`
  );
  writeFile(
    path.join(projA, "src/caller.tsx"),
    `import { submitOrder, helperFn } from "./service";\n` +
      `import { sharedUtil } from "./barrel";\n` +
      `import { cycleAFn } from "./cycleA";\n` +
      `export function ActionButton() {\n` +
      `  const onPress = () => {\n` +
      `    submitOrder("123");\n` +
      `    helperFn();\n` +
      `    sharedUtil();\n` +
      `    cycleAFn();\n` +
      `  };\n` +
      `  return <button onClick={onPress}>Go</button>;\n` +
      `}\n`
  );

  // Fixture files for Project B (isolation test)
  writeFile(path.join(projB, "package.json"), JSON.stringify({ name: "proj-b" }));
  writeFile(
    path.join(projB, "src/onlyB.ts"),
    `export function onlyInB() { return 99; }\n`
  );

  const lifecycle = new ProjectLifecycleController();

  const triggerAndWait = async (root, opts = {}) => {
    if (opts.triggerPaths && opts.triggerPaths.length > 0) {
      await lifecycle.pipelineManager.invalidateFromChange(
        root,
        opts.triggerPaths.map((p) => ({
          kind: opts.changeKind || "change",
          path: p,
        }))
      );
    } else if (opts.force) {
      await lifecycle.pipelineManager.invalidateStage(
        root,
        REFERENCE_INDEX_STAGE_ID,
        opts.reason || "test_force"
      );
      await lifecycle.pipelineManager.startProjectIndexing(root, {
        dataDir: opts.dataDir,
        autoSchedule: true,
      });
    }
    await lifecycle.pipelineManager.waitForProjectIdle(root, 25000);
    const refStage = lifecycle.pipelineManager.getStageStatus(root, REFERENCE_INDEX_STAGE_ID);
    const metrics = refStage?.checkpointMeta ? JSON.parse(refStage.checkpointMeta) : {};
    return { refStage, metrics };
  };

  try {
    const handleA = await lifecycle.openProject(projA, undefined, { dataDir: dataA });
    const handleB = await lifecycle.openProject(projB, undefined, { dataDir: dataB });
    await handleA.startupPromise;
    await handleB.startupPromise;

    // 1. Initial full reference indexing
    process.stdout.write("1. Initial full reference indexing... ");
    const r1 = await triggerAndWait(handleA.canonicalRoot);
    assert.equal(r1.refStage.status, "completed");
    assert.ok(r1.metrics.dirtyFiles >= 7, JSON.stringify(r1));
    assert.ok(r1.metrics.referencesPersisted >= 4);

    const callerRec = await core.getFileByPath(projA, "src/caller.tsx");
    const serviceRec = await core.getFileByPath(projA, "src/service.ts");
    const aRec = await core.getFileByPath(projA, "src/a.ts");
    const bRec = await core.getFileByPath(projA, "src/b.ts");
    assert.ok(callerRec && serviceRec && aRec && bRec);

    const callerIdx = await core.getReferenceIndexFile(projA, callerRec.fileId);
    assert.equal(callerIdx.indexStatus, "indexed");

    const out1 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.ok(out1.some((r) => r.targetSymbolName === "submitOrder"));
    assert.ok(out1.some((r) => r.targetSymbolName === "helperFn"));
    assert.ok(out1.some((r) => r.targetSymbolName === "sharedUtil" && r.targetFileId === aRec.fileId));
    assert.ok(out1.some((r) => r.confidenceTier === "proven"));
    console.log("OK");

    // 2. Repeated no-op indexing (0 re-extracted)
    process.stdout.write("2. Repeated no-op indexing... ");
    const r2 = await triggerAndWait(handleA.canonicalRoot, { force: true, dataDir: dataA });
    assert.equal(r2.refStage.status, "completed");
    assert.equal(r2.metrics.dirtyFiles, 0);
    assert.equal(r2.metrics.referencesPersisted ?? 0, 0);
    console.log("OK");

    // 3. Source edit (only caller reprocessed)
    process.stdout.write("3. Source file edit... ");
    writeFile(
      path.join(projA, "src/caller.tsx"),
      `import { submitOrder, helperFn } from "./service";\n` +
        `import { sharedUtil } from "./barrel";\n` +
        `import { cycleAFn } from "./cycleA";\n` +
        `export function ActionButton() {\n` +
        `  const onPress = () => {\n` +
        `    submitOrder("456");\n` +
        `    submitOrder("789");\n` +
        `    helperFn();\n` +
        `    sharedUtil();\n` +
        `    cycleAFn();\n` +
        `  };\n` +
        `  return <button onClick={onPress}>Go</button>;\n` +
        `}\n`
    );
    const r3 = await triggerAndWait(handleA.canonicalRoot, { triggerPaths: ["src/caller.tsx"] });
    assert.equal(r3.refStage.status, "completed");
    assert.equal(r3.metrics.dirtyFiles, 1);
    const out3 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.equal(out3.filter((r) => r.targetSymbolName === "submitOrder").length, 2);
    console.log("OK");

    // 4. Target symbol rename
    process.stdout.write("4. Target symbol rename... ");
    writeFile(
      path.join(projA, "src/service.ts"),
      `export function submitOrderV2(id: string) { return { id, ok: true }; }\nexport function helperFn() { return 42; }\n`
    );
    const r4 = await triggerAndWait(projA, { triggerPaths: ["src/service.ts"] });
    assert.equal(r4.refStage.status, "completed");
    const out4 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.equal(out4.filter((r) => r.targetSymbolName === "submitOrder").length, 0);
    console.log("OK");

    // 5. Target symbol deletion
    process.stdout.write("5. Target symbol deletion... ");
    writeFile(
      path.join(projA, "src/service.ts"),
      `export function submitOrderV2(id: string) { return { id, ok: true }; }\n`
    );
    const r5 = await triggerAndWait(projA, { triggerPaths: ["src/service.ts"] });
    assert.equal(r5.refStage.status, "completed");
    const out5 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.equal(out5.filter((r) => r.targetSymbolName === "helperFn").length, 0);
    console.log("OK");

    // 6. Export surface change
    process.stdout.write("6. Export surface change... ");
    writeFile(
      path.join(projA, "src/service.ts"),
      `export function submitOrder(id: string) { return { id, ok: true }; }\nexport function helperFn() { return 42; }\n`
    );
    const r6 = await triggerAndWait(projA, { triggerPaths: ["src/service.ts"] });
    assert.equal(r6.refStage.status, "completed");
    const out6 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.ok(out6.some((r) => r.targetSymbolName === "submitOrder"));
    assert.ok(out6.some((r) => r.targetSymbolName === "helperFn"));
    console.log("OK");

    // 7. Barrel re-export change (barrel.ts ./a -> ./b)
    process.stdout.write("7. Barrel re-export change... ");
    writeFile(
      path.join(projA, "src/barrel.ts"),
      `export { sharedUtil } from "./b";\n`
    );
    const r7 = await triggerAndWait(projA, { triggerPaths: ["src/barrel.ts"] });
    assert.equal(r7.refStage.status, "completed");
    const out7 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.ok(
      out7.some((r) => r.targetSymbolName === "sharedUtil" && r.targetFileId === bRec.fileId)
    );
    console.log("OK");

    // 8. Target file delete
    process.stdout.write("8. Target file delete... ");
    fs.unlinkSync(path.join(projA, "src/b.ts"));
    const r8 = await triggerAndWait(handleA.canonicalRoot, { triggerPaths: ["src/b.ts"], changeKind: "unlink" });
    assert.equal(r8.refStage.status, "completed");
    const out8 = await core.queryOutgoingReferences(projA, callerRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.equal(out8.filter((r) => r.targetSymbolName === "sharedUtil").length, 0);
    console.log("OK");

    // 9. Source file rename
    process.stdout.write("9. Source file rename... ");
    fs.renameSync(path.join(projA, "src/caller.tsx"), path.join(projA, "src/callerRenamed.tsx"));
    const r9 = await triggerAndWait(handleA.canonicalRoot, {
      triggerPaths: ["src/caller.tsx", "src/callerRenamed.tsx"],
      changeKind: "rename",
    });
    assert.equal(r9.refStage.status, "completed");
    const renamedRec = await core.getFileByPath(projA, "src/callerRenamed.tsx");
    assert.ok(renamedRec);
    const out9 = await core.queryOutgoingReferences(projA, renamedRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.ok(out9.some((r) => r.targetSymbolName === "submitOrder"));
    console.log("OK");

    // 10. Cyclic barrel changes
    process.stdout.write("10. Cyclic barrel changes... ");
    writeFile(
      path.join(projA, "src/cycleA.ts"),
      `export { cycleBFn } from "./cycleB";\nexport function cycleAFn() { return 100; }\n`
    );
    const r10 = await triggerAndWait(projA, { triggerPaths: ["src/cycleA.ts"] });
    assert.equal(r10.refStage.status, "completed");
    console.log("OK");

    // 11. Ambiguous export introduced
    process.stdout.write("11. Ambiguous export introduced... ");
    writeFile(
      path.join(projA, "src/b.ts"),
      `export function sharedUtil() { return "B2"; }\n`
    );
    writeFile(
      path.join(projA, "src/barrel.ts"),
      `export * from "./a";\nexport * from "./b";\n`
    );
    const r11 = await triggerAndWait(projA, {
      triggerPaths: ["src/b.ts", "src/barrel.ts"],
    });
    assert.equal(r11.refStage.status, "completed");
    const out11All = await core.queryOutgoingReferences(projA, renamedRec.fileId, {
      resolvedOnly: false,
      limit: 50,
    });
    const out11Res = await core.queryOutgoingReferences(projA, renamedRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    const ambShared = out11All.find((r) => r.sourceName === "sharedUtil");
    assert.ok(ambShared && ambShared.resolutionStatus !== "resolved");
    assert.equal(out11Res.filter((r) => r.sourceName === "sharedUtil").length, 0);
    console.log("OK");

    // 12. File change during indexing (re-run settles cleanly)
    process.stdout.write("12. File change during indexing... ");
    writeFile(
      path.join(projA, "src/barrel.ts"),
      `export { sharedUtil } from "./a";\n`
    );
    const p12 = triggerAndWait(projA, { triggerPaths: ["src/barrel.ts"] });
    writeFile(
      path.join(projA, "src/a.ts"),
      `export function sharedUtil() { return "A_EDITED"; }\n`
    );
    await p12;
    const r12b = await triggerAndWait(projA, { triggerPaths: ["src/a.ts"] });
    assert.equal(r12b.refStage.status, "completed");
    const aRecNew = await core.getFileByPath(projA, "src/a.ts");
    const out12 = await core.queryOutgoingReferences(projA, renamedRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.ok(
      out12.some((r) => r.targetSymbolName === "sharedUtil" && r.targetFileId === aRecNew.fileId)
    );
    console.log("OK");

    // 13. Cancellation & restart recovery
    process.stdout.write("13. Cancellation & restart recovery... ");
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(async () => {
      const stage = createReferenceIndexStage();
      await stage.execute({
        projectId: "proj-a",
        canonicalRoot: projA,
        inputRevision: 1,
        signal: ac.signal,
        invalidationScope: { fullReset: true, affectedPaths: [], reasons: [] },
        upstreamOutputs: new Map(),
        resourceBudget: { maxBatchSize: 100, maxConcurrentStorageOps: 1, maxMemoryBytes: 64e6 },
        reportProgress: () => {},
        storage: {
          listParseResults: (o) => core.listParseResults(projA, o),
        },
      });
    }, /cancelled/i);
    await handleA.close();
    const handleA2 = await lifecycle.openProject(projA, undefined, { dataDir: dataA });
    await handleA2.startupPromise;
    const r13 = await triggerAndWait(handleA2.canonicalRoot, { force: true, dataDir: dataA });
    assert.equal(r13.refStage.status, "completed");
    console.log("OK");

    // 14. Partial batch failure & recovery
    process.stdout.write("14. Partial batch failure & recovery... ");
    await core.replaceFileReferencesBatch(projA, [
      {
        fileId: renamedRec.fileId,
        parseFingerprint: "forced_fail_fp",
        exportSurfaceFingerprint: "forced_fail_es",
        extractorVersion: 1,
        resolverVersion: 1,
        indexStatus: "failed",
        references: [],
      },
    ]);
    const idxFailed = await core.getReferenceIndexFile(projA, renamedRec.fileId);
    assert.equal(idxFailed.indexStatus, "failed");
    const r14 = await triggerAndWait(handleA2.canonicalRoot, { force: true, dataDir: dataA });
    assert.equal(r14.refStage.status, "completed");
    assert.ok(r14.metrics.dirtyFiles >= 1);
    const idxRecovered = await core.getReferenceIndexFile(projA, renamedRec.fileId);
    assert.equal(idxRecovered.indexStatus, "indexed");
    console.log("OK");

    // 15. Old extractor version reindex
    process.stdout.write("15. Old extractor version reindex... ");
    await core.replaceFileReferencesBatch(projA, [
      {
        fileId: renamedRec.fileId,
        parseFingerprint: idxRecovered.parseFingerprint,
        exportSurfaceFingerprint: idxRecovered.exportSurfaceFingerprint,
        extractorVersion: 0,
        resolverVersion: 1,
        indexStatus: "indexed",
        references: [],
      },
    ]);
    const r15 = await triggerAndWait(handleA2.canonicalRoot, { force: true, dataDir: dataA });
    assert.equal(r15.refStage.status, "completed");
    assert.ok(r15.metrics.dirtyFiles >= 1);
    const idxV1 = await core.getReferenceIndexFile(projA, renamedRec.fileId);
    assert.equal(idxV1.extractorVersion, 1);
    console.log("OK");

    // 16. Project isolation
    process.stdout.write("16. Project isolation... ");
    const r16B = await triggerAndWait(handleB.canonicalRoot);
    assert.equal(r16B.refStage.status, "completed");
    const outB = await core.queryOutgoingReferences(projB, renamedRec.fileId, {
      resolvedOnly: false,
      limit: 50,
    });
    assert.equal(outB.length, 0);
    console.log("OK");

    // 17. Stale target never exposed as resolved
    process.stdout.write("17. Stale target never exposed as resolved... ");
    const svcRecNow = await core.getFileByPath(projA, "src/service.ts");
    await core.replaceFileSymbolsBatch(projA, [
      {
        fileId: svcRecNow.fileId,
        parseFingerprint: "stale_trigger_fp",
        extractorVersion: 1,
        inputFingerprint: "stale_trigger_in",
        symbols: [],
        imports: [],
        exports: [],
      },
    ]);
    const callerStaleState = await core.getReferenceIndexFile(projA, renamedRec.fileId);
    assert.equal(callerStaleState.indexStatus, "stale");
    const resolvedWhileStale = await core.queryOutgoingReferences(projA, renamedRec.fileId, {
      resolvedOnly: true,
      limit: 50,
    });
    assert.equal(resolvedWhileStale.length, 0);
    // Restore via pipeline
    await triggerAndWait(handleA2.canonicalRoot, { force: true, dataDir: dataA });
    console.log("OK");

    // 18. Phase 5 Equivalence: In-Memory vs Persistent Graph Evidence in ContextBuilder
    process.stdout.write("18. Phase 5 ContextBuilder in-memory vs persistent equivalence... ");
    const ks = lifecycle.getKnowledgeService(projA);
    process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH = "1";
    process.env.CODETRAXIS_EXP_PERSISTENT_REFS = "0";
    const packMem = await ks.buildProjectContext("submitOrder ActionButton", { maxTokens: 4000 });
    process.env.CODETRAXIS_EXP_PERSISTENT_REFS = "1";
    const packPersist = await ks.buildProjectContext("submitOrder ActionButton", { maxTokens: 4000 });
    delete process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH;
    delete process.env.CODETRAXIS_EXP_PERSISTENT_REFS;

    assert.deepEqual(
      packMem.relevantFiles.map((f) => f.filePath),
      packPersist.relevantFiles.map((f) => f.filePath)
    );
    const geMem = packMem.graphEvidence ?? [];
    const gePersist = packPersist.graphEvidence ?? [];
    assert.equal(geMem.length, gePersist.length);
    assert.ok(gePersist.length > 0);
    assert.deepEqual(
      geMem.map((e) => ({
        sourceFile: e.sourceFile,
        targetFile: e.targetFile,
        targetSymbol: e.targetSymbol,
        edgeType: e.edgeType,
        confidence: e.confidence,
        confidenceTier: e.confidenceTier,
      })),
      gePersist.map((e) => ({
        sourceFile: e.sourceFile,
        targetFile: e.targetFile,
        targetSymbol: e.targetSymbol,
        edgeType: e.edgeType,
        confidence: e.confidence,
        confidenceTier: e.confidenceTier,
      }))
    );
    console.log("OK");

    console.log("\nALL 18 v10.2 LIFECYCLE & EQUIVALENCE TESTS PASSED!");
  } finally {
    delete process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH;
    delete process.env.CODETRAXIS_EXP_PERSISTENT_REFS;
    await lifecycle.shutdown().catch(() => {});
    rmSafe(tmp);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
