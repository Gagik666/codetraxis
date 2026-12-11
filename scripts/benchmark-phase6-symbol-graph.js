#!/usr/bin/env node

/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { DatabaseSync } = require("node:sqlite");
const core = require("../server/dist/native/codetraxisCore");

const CALLER_COUNT = 100;
const TARGET_COUNT = 200;
const REFERENCES_PER_CALLER = 100;
const HIGH_FAN_OUT_REFERENCES = 1_200;
const WARM_SAMPLES = 50;

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (ratio) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0;
  return {
    samples: sorted.length,
    medianMs: Number(at(0.5).toFixed(4)),
    p95Ms: Number(at(0.95).toFixed(4)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(4)),
  };
}

function fileInput(relativePath) {
  const parsed = path.posix.parse(relativePath);
  return {
    relativePath,
    fileName: parsed.base,
    parentDir: parsed.dir,
    extension: parsed.ext.slice(1),
    entryType: "file",
    sizeBytes: 256,
    modifiedMs: 1_700_000_000_000,
    contentHash: `hash:${relativePath}`,
    lastObservedRevision: 1,
  };
}

function symbolBundle(fileId, symbolId) {
  return {
    fileId,
    parseFingerprint: `parse:${symbolId}`,
    extractorVersion: 1,
    inputFingerprint: `input:${symbolId}`,
    symbols: [{
      symbolId,
      name: symbolId,
      qualifiedName: symbolId,
      kind: "function",
      language: "ts",
      startOffset: 0,
      endOffset: 64,
      startLine: 1,
      startColumn: 0,
      endLine: 3,
      endColumn: 1,
      isExported: true,
      isDefaultExport: false,
      isAsync: false,
      isStatic: false,
      isAbstract: false,
      confidence: 1,
    }],
    imports: [],
    exports: [],
  };
}

function referenceBundle(caller, targets, count, generation = 0) {
  const references = Array.from({ length: count }, (_, index) => {
    const target = targets[(index + generation) % targets.length];
    return {
      referenceId: `ref:${caller.fileId}:${generation}:${index}`,
      fromSymbolId: caller.symbolId,
      fromSymbolName: caller.symbolId,
      fromSymbolLine: 1,
      targetFileId: target.fileId,
      targetSymbolId: target.symbolId,
      targetSymbolName: target.symbolId,
      refKind: "calls_symbol",
      resolutionStatus: "resolved",
      targetResolutionKind: "function_implementation",
      provenance: "call_expr",
      confidence: 1,
      resolutionReason: "benchmark_fixture",
      sourceName: target.symbolId,
      isShadowedRoot: false,
      candidateCount: 1,
      startOffset: index * 2,
      endOffset: index * 2 + 1,
      line: index + 2,
    };
  });
  return {
    fileId: caller.fileId,
    parseFingerprint: `parse:${caller.symbolId}:${generation}`,
    exportSurfaceFingerprint: `exports:${caller.symbolId}`,
    extractorVersion: 1,
    resolverVersion: 2,
    references,
  };
}

async function sample(operation, count = WARM_SAMPLES) {
  const values = [];
  for (let index = 0; index < count; index++) {
    const started = performance.now();
    await operation();
    values.push(performance.now() - started);
  }
  return summarize(values);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase6-symbol-graph-"));
  const projectRoot = path.join(tmp, "project");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const cpuBefore = process.cpuUsage();
  const wallStarted = performance.now();

  try {
    const info = await core.openProjectStorage(projectRoot, { dataDir, maxReaders: 4 });
    const callerPaths = Array.from({ length: CALLER_COUNT }, (_, i) => `src/callers/caller_${i}.ts`);
    const targetPaths = Array.from({ length: TARGET_COUNT }, (_, i) => `src/targets/target_${i}.ts`);
    await core.upsertFilesBatch(projectRoot, [...callerPaths, ...targetPaths].map(fileInput));

    const callers = [];
    const targets = [];
    for (let index = 0; index < callerPaths.length; index++) {
      const file = await core.getFileByPath(projectRoot, callerPaths[index]);
      callers.push({ fileId: file.fileId, symbolId: `caller_${index}` });
    }
    for (let index = 0; index < targetPaths.length; index++) {
      const file = await core.getFileByPath(projectRoot, targetPaths[index]);
      targets.push({ fileId: file.fileId, symbolId: `target_${index}` });
    }

    const symbolBundles = [
      ...callers.map((item) => symbolBundle(item.fileId, item.symbolId)),
      ...targets.map((item) => symbolBundle(item.fileId, item.symbolId)),
    ];
    for (let offset = 0; offset < symbolBundles.length; offset += 100) {
      await core.replaceFileSymbolsBatch(projectRoot, symbolBundles.slice(offset, offset + 100));
    }

    const referenceBundles = callers.map((caller, index) =>
      referenceBundle(caller, targets, index === 0 ? HIGH_FAN_OUT_REFERENCES : REFERENCES_PER_CALLER)
    );
    const seedStarted = performance.now();
    for (let offset = 0; offset < referenceBundles.length; offset += 20) {
      await core.replaceFileReferencesBatch(projectRoot, referenceBundles.slice(offset, offset + 20));
    }
    const seedReferencesMs = performance.now() - seedStarted;

    const hubNode = `sym:${callers[0].symbolId}`;
    const targetNode = `sym:${targets[0].symbolId}`;
    const edgeOptions = {
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      limit: 200,
    };

    const coldStarted = performance.now();
    const coldEdges = await core.getGraphEdges(projectRoot, hubNode, edgeOptions);
    const coldOutgoingMs = performance.now() - coldStarted;
    const outgoing = await sample(() => core.getGraphEdges(projectRoot, hubNode, edgeOptions));
    const incoming = await sample(() => core.getGraphEdges(projectRoot, targetNode, {
      direction: "incoming",
      edgeTypes: ["calls_symbol"],
      limit: 200,
    }));
    const neighborhood = await sample(() => core.getGraphNeighborhood(projectRoot, {
      rootNodeId: hubNode,
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      depth: 2,
      maxNodes: 250,
      maxEdges: 200,
    }), 25);
    const graphPath = await sample(() => core.findGraphPath(projectRoot, {
      fromNodeId: hubNode,
      toNodeId: targetNode,
      direction: "outgoing",
      edgeTypes: ["calls_symbol"],
      maxDepth: 3,
      maxVisitedNodes: 500,
    }), 25);

    const incrementalSamples = [];
    for (let generation = 1; generation <= 20; generation++) {
      const started = performance.now();
      await core.replaceFileReferences(
        projectRoot,
        referenceBundle(callers[1], targets, REFERENCES_PER_CALLER, generation)
      );
      incrementalSamples.push(performance.now() - started);
    }

    const db = new DatabaseSync(info.dbPath, { readOnly: true });
    const outgoingPlan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT reference_id FROM symbol_references " +
      "WHERE project_id = ? AND from_symbol_id = ? AND resolution_status = 'resolved' " +
      "AND target_symbol_id IS NOT NULL ORDER BY line, start_offset, reference_id LIMIT 200"
    ).all(info.projectId, callers[0].symbolId);
    const incomingPlan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT reference_id FROM symbol_references " +
      "WHERE project_id = ? AND target_symbol_id = ? AND resolution_status = 'resolved' " +
      "AND from_symbol_id IS NOT NULL ORDER BY line, start_offset, reference_id LIMIT 200"
    ).all(info.projectId, targets[0].symbolId);
    const rowCounts = db.prepare(
      "SELECT COUNT(*) AS references_count, COUNT(DISTINCT file_id) AS indexed_files FROM symbol_references"
    ).get();
    db.close();

    const stats = await core.getGraphStats(projectRoot);
    const cpu = process.cpuUsage(cpuBefore);
    const resources = process.resourceUsage();
    const result = {
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
      },
      workload: {
        files: CALLER_COUNT + TARGET_COUNT,
        symbols: CALLER_COUNT + TARGET_COUNT,
        persistentReferences: Number(rowCounts.references_count),
        indexedReferenceFiles: Number(rowCounts.indexed_files),
        graphSymbolReferenceEdges: stats.symbolReferenceEdgeCount,
        highFanOutReferences: HIGH_FAN_OUT_REFERENCES,
        returnedEdges: coldEdges.length,
        hardLimitObserved: coldEdges.length === 200,
      },
      latency: {
        seedReferencesMs: Number(seedReferencesMs.toFixed(3)),
        coldOutgoingMs: Number(coldOutgoingMs.toFixed(4)),
        warmOutgoing: outgoing,
        warmIncoming: incoming,
        warmNeighborhood: neighborhood,
        warmPath: graphPath,
        incrementalReplace100: summarize(incrementalSamples),
      },
      resources: {
        wallMs: Number((performance.now() - wallStarted).toFixed(3)),
        userCpuMs: Number((cpu.user / 1000).toFixed(3)),
        systemCpuMs: Number((cpu.system / 1000).toFixed(3)),
        peakRssMiB: Number((resources.maxRSS / 1024).toFixed(2)),
        finalRssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(2)),
      },
      sqlitePlans: {
        outgoing: outgoingPlan.map((row) => row.detail),
        incoming: incomingPlan.map((row) => row.detail),
      },
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await core.closeProjectStorage(projectRoot).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
