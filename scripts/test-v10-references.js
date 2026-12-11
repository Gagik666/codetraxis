/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");

function makeTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-v101-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function makeFileInput(rel, rev = 1) {
  const base = path.posix.basename(rel);
  const dir = path.posix.dirname(rel);
  const ext = path.posix.extname(rel).replace(/^\./, "");
  return {
    relativePath: rel,
    fileName: base,
    parentDir: dir === "." ? "" : dir,
    extension: ext,
    entryType: "file",
    sizeBytes: 256,
    modifiedMs: 1_700_000_000_000,
    contentHash: `hash_${rel}_${rev}`,
    lastObservedRevision: rev,
  };
}

function makeRefInput(id, kind, status, reason, targetFileId, targetSymbolId, extra = {}) {
  return {
    referenceId: id,
    fromSymbolId: extra.fromSymbolId ?? "sym_caller",
    fromSymbolName: extra.fromSymbolName ?? "CallerFn",
    fromSymbolLine: extra.fromSymbolLine ?? 1,
    targetFileId: targetFileId ?? undefined,
    targetSymbolId: targetSymbolId ?? undefined,
    targetSymbolName: extra.targetSymbolName ?? (targetSymbolId ? "targetFn" : undefined),
    refKind: kind,
    resolutionStatus: status,
    targetResolutionKind:
      extra.targetResolutionKind ??
      (status === "resolved" ? "function_implementation" : "unresolved_or_ambiguous"),
    provenance: extra.provenance ?? "call_expr",
    confidence: status === "resolved" ? 0.95 : 0.25,
    resolutionReason: reason,
    sourceName: extra.sourceName ?? "targetFn",
    qualifierName: extra.qualifierName ?? undefined,
    callbackPropName: extra.callbackPropName ?? undefined,
    isShadowedRoot: Boolean(extra.isShadowedRoot),
    candidateCount: extra.candidateCount ?? (status === "resolved" ? 1 : 0),
    candidateTargetsJson: extra.candidateTargetsJson ?? undefined,
    startOffset: extra.startOffset ?? 10,
    endOffset: extra.endOffset ?? 25,
    line: extra.line ?? 3,
  };
}

async function main() {
  const rootTmp = makeTmp("suite");
  const projA = path.join(rootTmp, "projA");
  const projB = path.join(rootTmp, "projB");
  const dataDir = path.join(rootTmp, "data");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    // 1. Fresh DB migration test (schemaVersion === 11)
    process.stdout.write("1. Fresh current-schema migration & reopen... ");
    const infoA = await core.openProjectStorage(projA, { dataDir });
    assert.equal(infoA.schemaVersion, 12);
    await core.openProjectStorage(projB, { dataDir });

    await core.upsertFilesBatch(projA, [makeFileInput("src/caller.tsx"), makeFileInput("src/target.ts")]);
    await core.upsertFilesBatch(projB, [makeFileInput("src/caller.tsx"), makeFileInput("src/target.ts")]);
    const callerA = await core.getFileByPath(projA, "src/caller.tsx");
    const targetA = await core.getFileByPath(projA, "src/target.ts");
    const callerB = await core.getFileByPath(projB, "src/caller.tsx");

    await core.replaceFileSymbolsBatch(projA, [
      {
        fileId: callerA.fileId,
        parseFingerprint: "pf_c",
        extractorVersion: 1,
        inputFingerprint: "if_c",
        symbols: [
          {
            symbolId: "sym_caller",
            name: "CallerFn",
            qualifiedName: "CallerFn",
            kind: "function",
            language: "tsx",
            startOffset: 0,
            endOffset: 100,
            startLine: 1,
            startColumn: 0,
            endLine: 5,
            endColumn: 1,
            isExported: true,
            isDefaultExport: false,
            isAsync: false,
            isStatic: false,
            isAbstract: false,
            confidence: 1.0,
          },
        ],
        imports: [],
        exports: [],
      },
      {
        fileId: targetA.fileId,
        parseFingerprint: "pf_t",
        extractorVersion: 1,
        inputFingerprint: "if_t",
        symbols: [
          {
            symbolId: "sym_target",
            name: "targetFn",
            qualifiedName: "targetFn",
            kind: "function",
            language: "ts",
            startOffset: 0,
            endOffset: 80,
            startLine: 1,
            startColumn: 0,
            endLine: 4,
            endColumn: 1,
            isExported: true,
            isDefaultExport: false,
            isAsync: false,
            isStatic: false,
            isAbstract: false,
            confidence: 1.0,
          },
        ],
        imports: [],
        exports: [],
      },
    ]);
    console.log("OK");

    // 2. Inline callback nullable target, duplicate handling, resolved/ambiguous/unresolved & noise skip
    process.stdout.write("2. Atomic replace, duplicates, inline callbacks & noise filter... ");
    const initialReferences = [
      makeRefInput("ref_call_1", "calls_symbol", "resolved", "resolved_import", targetA.fileId, "sym_target", { line: 2 }),
      // Duplicate ID in same bundle
      makeRefInput("ref_call_1", "calls_symbol", "resolved", "resolved_import", targetA.fileId, "sym_target", { line: 2 }),
      makeRefInput("ref_thunk_1", "dispatches_thunk", "resolved", "resolved_import", targetA.fileId, "sym_target", {
        provenance: "dispatch_call",
        line: 3,
      }),
      makeRefInput("ref_inline_1", "binds_handler", "unresolved", "inline_jsx_callback", null, null, {
        provenance: "jsx_inline_callback",
        targetResolutionKind: "inline_callback",
        sourceName: "onPress",
        callbackPropName: "onPress",
        line: 4,
      }),
      makeRefInput("ref_amb_1", "references_symbol", "ambiguous", "ambiguous_import_target", null, null, {
        provenance: "ident_read",
        candidateCount: 2,
        candidateTargetsJson: JSON.stringify([{ fileId: 9, sym: "x" }, { fileId: 10, sym: "x" }]),
        line: 5,
      }),
      makeRefInput("ref_diag_1", "calls_symbol", "unresolved", "unresolved_import_member", null, null, { line: 6 }),
      // Noise skipped:
      makeRefInput("ref_noise_builtin", "calls_symbol", "unresolved", "js_builtin", null, null, { sourceName: "log", line: 7 }),
      makeRefInput("ref_noise_ext", "calls_symbol", "unresolved", "external_import", null, null, { sourceName: "useEffect", line: 8 }),
    ];
    const rep = await core.replaceFileReferences(projA, {
      fileId: callerA.fileId,
      parseFingerprint: "pf_c",
      exportSurfaceFingerprint: "es_c",
      extractorVersion: 1,
      resolverVersion: 2,
      references: initialReferences,
    });
    assert.equal(rep.filesProcessed, 1);
    assert.equal(rep.referencesPersisted, 5);
    assert.equal(rep.noiseSkipped, 2);

    const idxRec = await core.getReferenceIndexFile(projA, callerA.fileId);
    assert.equal(idxRec.indexStatus, "indexed");
    assert.equal(idxRec.referenceCount, 5);
    assert.equal(idxRec.resolvedCount, 2);
    assert.equal(idxRec.ambiguousCount, 1);
    assert.equal(idxRec.unresolvedCount, 2);
    console.log("OK");

    // 3. Bounded outgoing & incoming queries + filters + project isolation
    process.stdout.write("3. Bounded queries, filters & project isolation... ");
    const outAll = await core.queryOutgoingReferences(projA, callerA.fileId, { limit: 10 });
    assert.equal(outAll.length, 5);
    const outResolvedCalls = await core.queryOutgoingReferences(projA, callerA.fileId, {
      resolvedOnly: true,
      refKinds: ["calls_symbol"],
      limit: 10,
    });
    assert.equal(outResolvedCalls.length, 1);
    assert.equal(outResolvedCalls[0].referenceId, "ref_call_1");

    const outLimited = await core.queryOutgoingReferences(projA, callerA.fileId, { limit: 2 });
    assert.equal(outLimited.length, 2);

    const inBySym = await core.queryIncomingReferencesBySymbol(projA, "sym_target", { resolvedOnly: true, limit: 10 });
    assert.equal(inBySym.length, 2);

    const inByFile = await core.queryIncomingReferencesByFile(projA, targetA.fileId, {
      refKinds: ["dispatches_thunk"],
      limit: 10,
    });
    assert.equal(inByFile.length, 1);

    assert.equal((await core.queryOutgoingReferences(projB, callerB.fileId)).length, 0);
    console.log("OK");

    // 4. Resolved persistent references are projected into bounded graph queries.
    process.stdout.write("4. Symbol reference graph edges, mixed path, bounds & isolation... ");
    const callerNodeId = "sym:sym_caller";
    const targetNodeId = "sym:sym_target";
    const outgoingGraph = await core.getGraphEdges(projA, callerNodeId, {
      direction: "outgoing",
      edgeTypes: ["calls_symbol", "dispatches_thunk", "references_symbol"],
      limit: 20,
    });
    assert.deepEqual(
      outgoingGraph.map((edge) => edge.edgeType),
      ["calls_symbol", "dispatches_thunk"]
    );
    assert.ok(outgoingGraph.every((edge) => edge.toNodeId === targetNodeId));
    assert.ok(outgoingGraph.every((edge) => edge.resolutionStatus === "resolved"));
    assert.ok(outgoingGraph.every((edge) => edge.evidenceProvenance === "static_reference_index"));
    assert.ok(!outgoingGraph.some((edge) => edge.sourceRecordId === "ref_amb_1"));
    const graphStats = await core.getGraphStats(projA);
    assert.equal(graphStats.symbolReferenceEdgeCount, 2);

    const incomingGraph = await core.getGraphEdges(projA, targetNodeId, {
      direction: "incoming",
      edgeTypes: ["calls_symbol", "dispatches_thunk"],
      limit: 20,
    });
    assert.equal(incomingGraph.length, 2);

    const neighborhood = await core.getGraphNeighborhood(projA, {
      rootNodeId: callerNodeId,
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      depth: 1,
      maxNodes: 10,
      maxEdges: 10,
    });
    assert.equal(neighborhood.truncated, false);
    assert.ok(neighborhood.nodes.some((node) => node.nodeId === targetNodeId));
    assert.equal(neighborhood.edges.length, 1);

    const mixedPath = await core.findGraphPath(projA, {
      fromNodeId: `file:${callerA.fileId}`,
      toNodeId: targetNodeId,
      direction: "outgoing",
      edgeTypes: ["declares_symbol", "calls_symbol"],
      maxDepth: 3,
      maxVisitedNodes: 20,
    });
    assert.equal(mixedPath.found, true);
    assert.deepEqual(mixedPath.edges.map((edge) => edge.edgeType), ["declares_symbol", "calls_symbol"]);

    const boundedPath = await core.findGraphPath(projA, {
      fromNodeId: callerNodeId,
      toNodeId: targetNodeId,
      edgeTypes: ["calls_symbol"],
      maxDepth: 2,
      maxVisitedNodes: 1,
    });
    assert.equal(boundedPath.found, false);
    assert.equal(boundedPath.truncated, true);
    assert.equal((await core.getGraphEdges(projB, callerNodeId, { direction: "both" })).length, 0);

    const semanticKinds = [
      "calls_symbol",
      "references_symbol",
      "binds_handler",
      "renders_component",
      "dispatches_thunk",
    ];
    await core.replaceFileReferences(projA, {
      fileId: callerA.fileId,
      parseFingerprint: "pf_semantic_graph",
      exportSurfaceFingerprint: "es_semantic_graph",
      extractorVersion: 1,
      resolverVersion: 2,
      references: semanticKinds.map((kind, index) =>
        makeRefInput(`ref_semantic_${index}`, kind, "resolved", "resolved_import", targetA.fileId, "sym_target", {
          line: 20 + index,
        })
      ),
    });
    const semanticEdges = await core.getGraphEdges(projA, callerNodeId, {
      direction: "outgoing",
      edgeTypes: semanticKinds,
      limit: 20,
    });
    assert.deepEqual(semanticEdges.map((edge) => edge.edgeType), semanticKinds);

    const largeReferenceSet = Array.from({ length: 2001 }, (_, index) =>
      makeRefInput(`ref_large_${index}`, "calls_symbol", "resolved", "resolved_import", targetA.fileId, "sym_target", {
        line: 100 + index,
        startOffset: 1000 + index * 2,
        endOffset: 1001 + index * 2,
      })
    );
    await core.replaceFileReferences(projA, {
      fileId: callerA.fileId,
      parseFingerprint: "pf_large_graph",
      exportSurfaceFingerprint: "es_large_graph",
      extractorVersion: 1,
      resolverVersion: 2,
      references: largeReferenceSet,
    });
    const pagedLargeReferences = [];
    for (let offset = 0;; offset += 1000) {
      const page = await core.queryOutgoingReferences(projA, callerA.fileId, {
        resolvedOnly: true,
        limit: 1000,
        offset,
      });
      pagedLargeReferences.push(...page);
      if (page.length < 1000) break;
    }
    assert.equal(pagedLargeReferences.length, 2001);
    assert.equal(new Set(pagedLargeReferences.map((reference) => reference.referenceId)).size, 2001);
    assert.equal(pagedLargeReferences[999].referenceId, "ref_large_999");
    assert.equal(pagedLargeReferences[1000].referenceId, "ref_large_1000");
    assert.equal(pagedLargeReferences[2000].referenceId, "ref_large_2000");
    const boundedLargeEdges = await core.getGraphEdges(projA, callerNodeId, {
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      limit: 200,
    });
    assert.equal(boundedLargeEdges.length, 200);

    await core.replaceFileReferences(projA, {
      fileId: callerA.fileId,
      parseFingerprint: "pf_c",
      exportSurfaceFingerprint: "es_c",
      extractorVersion: 1,
      resolverVersion: 2,
      references: initialReferences,
    });
    console.log("OK");

    // 5. FK preservation when target symbol is rebuilt & batch replace + delete
    process.stdout.write("5. Target FK SET NULL preservation, batch replace & delete... ");
    await core.replaceFileSymbolsBatch(projA, [
      {
        fileId: targetA.fileId,
        parseFingerprint: "pf_t_2",
        extractorVersion: 1,
        inputFingerprint: "if_t_2",
        symbols: [],
        imports: [],
        exports: [],
      },
    ]);
    const survivedAfterSymRebuild = await core.queryIncomingReferencesByFile(projA, targetA.fileId, { limit: 10 });
    assert.equal(survivedAfterSymRebuild.length, 2);
    assert.equal(survivedAfterSymRebuild[0].targetSymbolId ?? null, null);

    // Atomic delete for source file clears outgoing references & index row
    const del = await core.deleteReferencesByFileIds(projA, [callerA.fileId]);
    assert.equal(del.filesCleared, 1);
    assert.equal(del.referencesDeleted, 5);
    assert.equal((await core.queryOutgoingReferences(projA, callerA.fileId)).length, 0);
    assert.equal(await core.getReferenceIndexFile(projA, callerA.fileId), null);
    console.log("OK");

    // 6. Reopen / restart verification
    process.stdout.write("6. Reopen & persistence check... ");
    await core.replaceFileReferencesBatch(projA, [
      {
        fileId: callerA.fileId,
        parseFingerprint: "pf_c_2",
        exportSurfaceFingerprint: "es_c_2",
        extractorVersion: 1,
        resolverVersion: 2,
        references: [makeRefInput("ref_persist", "renders_component", "resolved", "resolved_import", targetA.fileId, null, { provenance: "jsx_element" })],
      },
    ]);
    await core.closeProjectStorage(projA);
    const infoReopen = await core.openProjectStorage(projA, { dataDir });
    assert.equal(infoReopen.reopened, true);
    assert.equal(infoReopen.schemaVersion, 12);
    assert.equal((await core.queryOutgoingReferences(projA, callerA.fileId)).length, 1);
    console.log("OK");

    console.log("\nALL REFERENCE STORAGE TESTS PASSED!");
  } finally {
    await core.closeAllProjectStorages().catch(() => {});
    rmSafe(rootTmp);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
