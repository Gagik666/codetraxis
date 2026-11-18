/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const core = require("../server/dist/native/codetraxisCore");

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function sha16(str) {
  return crypto.createHash("sha256").update(str).digest("hex").slice(0, 16);
}

function measureLoopLag() {
  let maxLag = 0;
  let sumLag = 0;
  let samples = 0;
  let last = nowMs();
  const timer = setInterval(() => {
    const t = nowMs();
    const lag = Math.max(0, t - last - 10);
    maxLag = Math.max(maxLag, lag);
    sumLag += lag;
    samples++;
    last = t;
  }, 10);
  timer.unref();
  return () => {
    clearInterval(timer);
    return {
      maxEventLoopLagMs: Number(maxLag.toFixed(2)),
      avgEventLoopLagMs: Number((samples > 0 ? sumLag / samples : 0).toFixed(2)),
    };
  };
}

async function populateRealisticScaleProject(tmpRoot, numFiles) {
  const projectRoot = path.join(tmpRoot, `proj_${numFiles}`);
  const dataDir = path.join(tmpRoot, `data_${numFiles}`);
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const info = await core.openProjectStorage(projectRoot, { dataDir });
  const projectId = info.projectId;
  const dirsCount = Math.max(10, Math.floor(numFiles / 10));

  const fileInputs = [
    {
      relativePath: "src",
      fileName: "src",
      parentDir: "",
      extension: "",
      entryType: "folder",
      sizeBytes: 0,
      modifiedMs: 1700000000000,
      lastObservedRevision: 1,
    },
  ];

  for (let d = 0; d < dirsCount; d++) {
    const modGroup = `src/mod_${Math.floor(d / 10)}`;
    if (d % 10 === 0) {
      fileInputs.push({
        relativePath: modGroup,
        fileName: `mod_${Math.floor(d / 10)}`,
        parentDir: "src",
        extension: "",
        entryType: "folder",
        sizeBytes: 0,
        modifiedMs: 1700000000000,
        lastObservedRevision: 1,
      });
    }
    fileInputs.push({
      relativePath: `${modGroup}/sub_${d}`,
      fileName: `sub_${d}`,
      parentDir: modGroup,
      extension: "",
      entryType: "folder",
      sizeBytes: 0,
      modifiedMs: 1700000000000,
      lastObservedRevision: 1,
    });
  }

  for (let i = 0; i < numFiles; i++) {
    const d = i % dirsCount;
    const modGroup = `src/mod_${Math.floor(d / 10)}`;
    const parentDir = `${modGroup}/sub_${d}`;
    const ext = i % 15 === 0 ? "md" : "ts";
    const fileName = ext === "md" ? `doc_${i}.md` : `file_${i}.ts`;
    fileInputs.push({
      relativePath: `${parentDir}/${fileName}`,
      fileName,
      parentDir,
      extension: ext,
      entryType: "file",
      sizeBytes: 1024 + (i % 500),
      modifiedMs: 1700000000000 + i,
      contentHash: sha16(`content_${i}`),
      lastObservedRevision: 1,
    });
  }

  for (let i = 0; i < fileInputs.length; i += 2000) {
    await core.upsertFilesBatch(projectRoot, fileInputs.slice(i, i + 2000));
  }

  await core.closeProjectStorage(projectRoot);

  // Seed realistic symbol & dependency rows (~4.4 symbols & ~2.1 deps per file on code files)
  const db = new DatabaseSync(info.dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  const filesRows = db
    .prepare("SELECT file_id, relative_path, extension FROM files WHERE entry_type = 'file' ORDER BY file_id")
    .all();

  const pkgs = Array.from({ length: 200 }, (_, idx) =>
    idx === 0 ? "react" : idx === 1 ? "lodash" : `@org/pkg-${idx}`
  );

  db.exec("BEGIN IMMEDIATE;");
  const insertCls = db.prepare(`
    INSERT INTO file_classifications (
      file_id, project_id, classifier_version, file_role, language, artifact_kind,
      is_generated, is_declaration, is_test, is_configuration, confidence,
      classification_reason, input_fingerprint, classified_at_ms
    ) VALUES (?, ?, 1, ?, ?, 'module', 0, 0, 0, 0, 1.0, 'ext', ?, 1700000000000)
  `);
  const insertSym = db.prepare(`
    INSERT INTO symbols (
      project_id, symbol_id, file_id, parent_symbol_id, name, qualified_name,
      kind, semantic_role, semantic_confidence, semantic_evidence, language,
      start_offset, end_offset, start_line, start_column, end_line, end_column,
      is_exported, is_default_export, is_async, is_static, is_abstract, visibility,
      confidence, extractor_version, input_fingerprint, extracted_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, NULL, NULL, 'typescript',
      0, 50, 1, 0, 3, 1, ?, 0, 0, 0, 0, 'public', 1.0, 2, ?, 1700000000000)
  `);
  const insertExp = db.prepare(`
    INSERT INTO module_exports (
      project_id, export_id, file_id, exported_name, local_name, local_symbol_id,
      source_specifier, export_kind, is_type_only,
      start_offset, end_offset, start_line, start_column, end_line, end_column,
      extractor_version, input_fingerprint
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'named', 0, 0, 10, 1, 0, 1, 10, 2, ?)
  `);
  const insertDep = db.prepare(`
    INSERT INTO module_dependencies (
      project_id, dependency_id, importer_file_id, target_file_id, source_specifier,
      dependency_kind, resolution_status, resolution_mode, is_type_only,
      imported_name, local_name, source_export_name,
      start_offset, end_offset, start_line, start_column, end_line, end_column,
      resolved_package_name, resolved_subpath, diagnostic, resolver_version,
      input_fingerprint, resolved_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 20, 1, 0, 1, 20, ?, NULL, NULL, 1, ?, 1700000000000)
  `);

  for (let idx = 0; idx < filesRows.length; idx++) {
    const f = filesRows[idx];
    const isCode = f.extension === "ts";
    insertCls.run(
      f.file_id,
      projectId,
      isCode ? "source" : "documentation",
      isCode ? "typescript" : "markdown",
      `fp_cls_${f.file_id}`
    );
    if (!isCode) continue;

    // 4-5 symbols (average ~4.7 -> ~110k at 25k files)
    const symCount = idx % 3 === 0 ? 5 : 4;
    let firstSymId = null;
    for (let s = 0; s < symCount; s++) {
      const symId = `sym_${f.file_id}_${s}`;
      if (s === 0) firstSymId = symId;
      const parentSymId = s === 4 ? firstSymId : null;
      const symName = `fn_${f.file_id}_${s}`;
      const isExp = s < 2 ? 1 : 0;
      insertSym.run(
        projectId,
        symId,
        f.file_id,
        parentSymId,
        symName,
        symName,
        isExp,
        `fp_${f.file_id}`
      );
      if (isExp) {
        insertExp.run(
          projectId,
          `exp_${f.file_id}_${s}`,
          f.file_id,
          symName,
          symName,
          symId,
          `fp_${f.file_id}`
        );
      }
    }

    // ~2.2 dependencies per code file (~51k at 25k files)
    const targetFile = filesRows[(idx + 1) % filesRows.length];
    if (targetFile.extension === "ts") {
      const tSym = `fn_${targetFile.file_id}_0`;
      insertDep.run(
        projectId,
        `dep_${f.file_id}_0`,
        f.file_id,
        targetFile.file_id,
        `./${path.basename(targetFile.relative_path, ".ts")}`,
        "static_import",
        "resolved_internal",
        "ts",
        tSym,
        tSym,
        tSym,
        null,
        `fp_${f.file_id}`
      );
    }
    const target2 = filesRows[(idx + 7) % filesRows.length];
    if (target2.extension === "ts") {
      insertDep.run(
        projectId,
        `dep_${f.file_id}_1`,
        f.file_id,
        target2.file_id,
        `./g_${target2.file_id}`,
        idx % 10 === 0 ? "re_export_named" : "static_import",
        "resolved_internal",
        "ts",
        null,
        null,
        null,
        null,
        `fp_${f.file_id}`
      );
    }
    if (idx % 3 === 0) {
      const pkg = idx % 6 === 0 ? "react" : pkgs[idx % pkgs.length];
      insertDep.run(
        projectId,
        `dep_${f.file_id}_2`,
        f.file_id,
        null,
        pkg,
        "package_import",
        "resolved_external",
        "node",
        "default",
        "Pkg",
        "default",
        pkg,
        `fp_${f.file_id}`
      );
    } else if (idx % 25 === 1) {
      insertDep.run(
        projectId,
        `dep_${f.file_id}_2`,
        f.file_id,
        null,
        "./missing_mod",
        "static_import",
        "unresolved",
        "ts",
        "Missing",
        "Missing",
        "Missing",
        null,
        `fp_${f.file_id}`
      );
    }
  }
  db.exec("COMMIT;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  return { projectRoot, dataDir, projectId, dbPath: info.dbPath };
}

async function runScaleBenchmark(tmpRoot, numFiles) {
  const ds = await populateRealisticScaleProject(tmpRoot, numFiles);
  await core.openProjectStorage(ds.projectRoot, { dataDir: ds.dataDir });
  const stopLag = measureLoopLag();

  try {
    // 1. Full initial graph state sync (bounded cursor batches of 500)
    const tSync0 = nowMs();
    let after = 0;
    let totalSynced = 0;
    for (;;) {
      const ids = await core.listGraphStateCandidatesCursor(ds.projectRoot, after, 500);
      if (ids.length === 0) break;
      const res = await core.syncGraphFileStatesBatch(ds.projectRoot, ids, 1);
      totalSynced += res.inserted + res.updated;
      after = ids[ids.length - 1];
    }
    const fullSyncMs = nowMs() - tSync0;

    // 2. Graph Stats & Verify
    const tStats0 = nowMs();
    const stats = await core.getGraphStats(ds.projectRoot);
    const statsMs = nowMs() - tStats0;

    const tVerify0 = nowMs();
    const verify = await core.verifyProjectGraph(ds.projectRoot, 1);
    const verifyMs = nowMs() - tVerify0;

    // 3. 1-file incremental sync + non-structural skip check
    const tsSamples = await core.getFilesByExtension(ds.projectRoot, "ts", { limit: 20 });
    const sampleCodeFile = tsSamples[0];
    const sampleReadme = (await core.getFilesByExtension(ds.projectRoot, "md", { limit: 1 }))[0];

    const tInc1 = nowMs();
    await core.syncGraphFileStatesBatch(ds.projectRoot, [sampleCodeFile.fileId], 1);
    const inc1FileMs = nowMs() - tInc1;

    await core.upsertFilesBatch(ds.projectRoot, [
      {
        relativePath: sampleReadme.relativePath,
        fileName: sampleReadme.fileName,
        parentDir: sampleReadme.parentDir,
        extension: "md",
        entryType: "file",
        sizeBytes: 99999,
        modifiedMs: 1700009999999,
        contentHash: "edited_readme_bytes",
        lastObservedRevision: 2,
      },
    ]);
    const tReadme0 = nowMs();
    const readmeSync = await core.syncGraphFileStatesBatch(ds.projectRoot, [sampleReadme.fileId], 1);
    const readmeIncMs = nowMs() - tReadme0;

    // 4. Query latencies
    const fileNid = `file:${sampleCodeFile.fileId}`;
    const tNode0 = nowMs();
    for (let i = 0; i < 25; i++) await core.getGraphNode(ds.projectRoot, fileNid);
    const nodeLookupAvgMs = (nowMs() - tNode0) / 25;

    const tEdges0 = nowMs();
    for (let i = 0; i < 25; i++) await core.getGraphEdges(ds.projectRoot, fileNid, { direction: "both" });
    const edgesAvgMs = (nowMs() - tEdges0) / 25;

    const tBfs0 = nowMs();
    let bfsNodes = 0;
    for (let i = 0; i < 10; i++) {
      const bfs = await core.getGraphNeighborhood(ds.projectRoot, {
        rootNodeId: fileNid,
        depth: 3,
        direction: "both",
        edgeTypes: ["imports_module", "reexports_module"],
        maxNodes: 250,
        maxEdges: 500,
      });
      bfsNodes = bfs.nodes.length;
    }
    const bfs3AvgMs = (nowMs() - tBfs0) / 10;

    const hop1 = await core.getGraphEdges(ds.projectRoot, fileNid, {
      direction: "outgoing",
      edgeTypes: ["imports_module"],
    });
    const hop2 = hop1[0]
      ? await core.getGraphEdges(ds.projectRoot, hop1[0].toNodeId, {
          direction: "outgoing",
          edgeTypes: ["imports_module"],
        })
      : [];
    const pathTargetNid = hop2[0]?.toNodeId ?? hop1[0]?.toNodeId ?? `file:${tsSamples[1].fileId}`;
    const tPath0 = nowMs();
    const pathRes = await core.findGraphPath(ds.projectRoot, {
      fromNodeId: fileNid,
      toNodeId: pathTargetNid,
      maxDepth: 5,
      direction: "outgoing",
    });
    const pathMs = nowMs() - tPath0;

    const tIso0 = nowMs();
    await core.listIsolatedFiles(ds.projectRoot, { limit: 100 });
    const isolatedMs = nowMs() - tIso0;

    const tHd0 = nowMs();
    await core.listHighDegreeNodes(ds.projectRoot, { limit: 25 });
    const highDegreeMs = nowMs() - tHd0;

    const symsInFile = await core.getSymbolsInFile(ds.projectRoot, sampleCodeFile.fileId);
    const tSymRel0 = nowMs();
    for (let i = 0; i < 20; i++) {
      await core.getFilesRelatedToSymbol(ds.projectRoot, symsInFile[0].entityId);
    }
    const symRelatedAvgMs = (nowMs() - tSymRel0) / 20;

    await core.checkpointProjectStorage(ds.projectRoot, "truncate");
    const storageStats = await core.getStorageStats(ds.projectRoot);
    const loop = stopLag();
    await core.closeProjectStorage(ds.projectRoot);

    return {
      files: numFiles,
      totalNodes: stats.totalNodeCount,
      symbols: stats.symbolNodeCount,
      totalEdges: stats.totalEdgeCount,
      unresolved: stats.unresolvedDependencyCount,
      dbMB: Number((storageStats.dbBytes / (1024 * 1024)).toFixed(2)),
      totalSynced,
      fullSyncMs: Number(fullSyncMs.toFixed(2)),
      inc1FileMs: Number(inc1FileMs.toFixed(3)),
      readmeIncMs: Number(readmeIncMs.toFixed(3)),
      readmeUnchanged: readmeSync.unchanged,
      statsMs: Number(statsMs.toFixed(2)),
      verifyMs: Number(verifyMs.toFixed(2)),
      verifyValid: verify.valid,
      nodeLookupAvgMs: Number(nodeLookupAvgMs.toFixed(3)),
      edgesAvgMs: Number(edgesAvgMs.toFixed(3)),
      bfs3AvgMs: Number(bfs3AvgMs.toFixed(3)),
      bfsNodesSample: bfsNodes,
      pathMs: Number(pathMs.toFixed(3)),
      pathFound: pathRes.found,
      isolatedMs: Number(isolatedMs.toFixed(3)),
      highDegreeMs: Number(highDegreeMs.toFixed(2)),
      symRelatedAvgMs: Number(symRelatedAvgMs.toFixed(3)),
      rssMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      ...loop,
    };
  } finally {
    await core.closeProjectStorage(ds.projectRoot).catch(() => {});
  }
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-p6-bench-"));
  try {
    const results = [];
    for (const n of [1000, 5000, 10000, 25000]) {
      const r = await runScaleBenchmark(tmpRoot, n);
      results.push(r);
      console.log(JSON.stringify(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
})();
