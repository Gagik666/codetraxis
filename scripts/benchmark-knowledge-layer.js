/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const core = require("../server/dist/native/codetraxisCore");
const {
  createProjectKnowledgeService,
  expandIdentifierTokens,
  KNOWLEDGE_MODEL_VERSION,
} = require("../server/dist/utils/indexer");

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function sha16(s) {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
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

async function seedScaleRepo(tmpRoot, numFiles) {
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
    {
      relativePath: "docs",
      fileName: "docs",
      parentDir: "",
      extension: "",
      entryType: "folder",
      sizeBytes: 0,
      modifiedMs: 1700000000000,
      lastObservedRevision: 1,
    },
  ];
  for (let d = 0; d < dirsCount; d++) {
    fileInputs.push({
      relativePath: `src/mod_${d}`,
      fileName: `mod_${d}`,
      parentDir: "src",
      extension: "",
      entryType: "folder",
      sizeBytes: 0,
      modifiedMs: 1700000000000,
      lastObservedRevision: 1,
    });
  }

  // Write real files on disk ONLY for representative sample + needle files (and docs) so excerpt retrieval tests real I/O without filling tmp disk with 25k tiny files unnecessarily, OR write real sample files + virtualized inventory!
  const sampleDiskFiles = [];
  for (let i = 0; i < numFiles; i++) {
    const isDoc = i % 25 === 0;
    const d = i % dirsCount;
    const parentDir = isDoc ? "docs" : `src/mod_${d}`;
    const fileName = isDoc
      ? `doc_${i}.md`
      : i === 42
        ? "jwtAuthVerifier.ts"
        : `module_${i}.ts`;
    const relPath = `${parentDir}/${fileName}`;
    let contentHash = sha16(`src_${i}`);
    if (i === 42 || i === 43 || i === 0) {
      const text =
        i === 42
          ? [
              "import { decodePayload } from './module_43';",
              "export function verifyJwtAuthSignature(token: string): boolean {",
              "  return Boolean(decodePayload(token));",
              "}",
            ].join("\n")
          : i === 43
            ? "export function decodePayload(raw: string): string { return raw.trim(); }\n"
            : "# Authentication Overview\nSee jwtAuthVerifier.ts for verifyJwtAuthSignature.\n";
      const fullPath = path.join(projectRoot, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, text);
      contentHash = crypto.createHash("sha256").update(text).digest("hex");
      sampleDiskFiles.push({ relPath, contentHash });
    }
    fileInputs.push({
      relativePath: relPath,
      fileName,
      parentDir,
      extension: isDoc ? "md" : "ts",
      entryType: "file",
      sizeBytes: 512,
      modifiedMs: 1700000000000 + i,
      contentHash,
      lastObservedRevision: 1,
    });
  }

  for (let i = 0; i < fileInputs.length; i += 2000) {
    await core.upsertFilesBatch(projectRoot, fileInputs.slice(i, i + 2000));
  }
  await core.closeProjectStorage(projectRoot);

  const db = new DatabaseSync(info.dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  const fileRows = db
    .prepare("SELECT file_id, relative_path, file_name, extension, content_hash FROM files WHERE entry_type = 'file' ORDER BY file_id")
    .all();

  const words = ["billing", "invoice", "ledger", "pipeline", "watcher", "storage", "scanner", "router", "metrics", "session"];
  const pkgs = ["react", "lodash", "zod", "axios", "express", "jsonwebtoken"];

  db.exec("BEGIN IMMEDIATE;");
  const insCls = db.prepare("INSERT INTO file_classifications VALUES (?, ?, 1, ?, ?, 'module', 0, 0, 0, 0, 1.0, 'ext', ?, 1700000000000)");
  const insParse = db.prepare("INSERT INTO parse_results VALUES (?, ?, 'babel', '7', 'cfg', 1, 'TypeScript', 'completed', ?, 512, 1700000000000, ?, NULL, 0, 10, 1.0, 1700000000000)");
  const insSym = db.prepare("INSERT INTO symbols VALUES (?, ?, ?, NULL, ?, ?, 'function', NULL, NULL, NULL, 'TypeScript', 0, 80, 1, 0, 4, 1, 1, 0, 0, 0, 0, 'public', 1.0, 2, ?, 1700000000000)");
  const insExp = db.prepare("INSERT INTO module_exports VALUES (?, ?, ?, ?, ?, ?, NULL, 'named', 0, 0, 20, 1, 0, 1, 20, 2, ?)");
  const insDep = db.prepare("INSERT INTO module_dependencies VALUES (?, ?, ?, ?, ?, ?, ?, 'ts', 0, ?, ?, ?, 0, 20, 1, 0, 1, 20, ?, NULL, NULL, 1, ?, 1700000000000)");

  for (let i = 0; i < fileRows.length; i++) {
    const f = fileRows[i];
    const isDoc = f.extension === "md";
    insCls.run(f.file_id, projectId, isDoc ? "documentation" : "source", isDoc ? "Markdown" : "TypeScript", `cfp_${f.file_id}`);
    if (isDoc) continue;
    insParse.run(f.file_id, projectId, f.content_hash, `pfp_${f.file_id}`);

    const symCount = f.file_name === "jwtAuthVerifier.ts" ? 1 : 4 + (i % 2);
    for (let s = 0; s < symCount; s++) {
      const symId = `sym_${f.file_id}_${s}`;
      const symName =
        f.file_name === "jwtAuthVerifier.ts"
          ? "verifyJwtAuthSignature"
          : f.file_name === "module_43.ts" && s === 0
            ? "decodePayload"
            : `${words[(i + s) % words.length]}Worker_${f.file_id}_${s}`;
      insSym.run(projectId, symId, f.file_id, symName, symName, `sfp_${f.file_id}`);
      if (s < 2) {
        insExp.run(projectId, `exp_${f.file_id}_${s}`, f.file_id, symName, symName, symId, `sfp_${f.file_id}`);
      }
    }
    const target = fileRows[(i + 1) % fileRows.length];
    if (target.extension === "ts") {
      insDep.run(projectId, `dep_${f.file_id}_0`, f.file_id, target.file_id, `./${path.basename(target.relative_path, ".ts")}`, "static_import", "resolved_internal", null, null, null, null, `dfp_${f.file_id}`);
    }
    if (i % 3 === 0) {
      const pkg = pkgs[i % pkgs.length];
      insDep.run(projectId, `dep_${f.file_id}_1`, f.file_id, null, pkg, "package_import", "resolved_external", "default", pkg, "default", pkg, `dfp_${f.file_id}`);
    }
  }
  db.exec("COMMIT;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const dbBeforeBytes = fs.statSync(info.dbPath).size;
  db.close();

  return { projectRoot, dataDir, projectId, dbPath: info.dbPath, dbBeforeBytes };
}

async function runBenchmarkForScale(tmpRoot, numFiles) {
  const ds = await seedScaleRepo(tmpRoot, numFiles);
  await core.openProjectStorage(ds.projectRoot, { dataDir: ds.dataDir });
  const stopLag = measureLoopLag();

  try {
    // 1. Build knowledge units in realistic batches via NAPI (incl FTS5 trigger writes)
    const tBuild0 = nowMs();
    let after = 0;
    let totalInserted = 0;
    for (;;) {
      const batch = await core.listFilesCursor(ds.projectRoot, { afterFileId: after, limit: 500 });
      if (batch.length === 0) break;
      after = batch[batch.length - 1].fileId;
      const units = [];
      for (const f of batch) {
        if (f.entryType === "folder") {
          units.push({
            unitId: `ku:dir:${f.fileId}`,
            unitType: "directory",
            entityType: "directory",
            entityId: f.relativePath,
            fileId: f.fileId,
            title: f.fileName,
            relativePath: f.relativePath,
            searchableText: expandIdentifierTokens(f.relativePath),
            summaryText: `Directory ${f.relativePath}`,
            metadataJson: "{}",
            sourceRefJson: JSON.stringify({ fileId: f.fileId, relativePath: f.relativePath }),
            knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
            inputFingerprint: `dfp_${f.fileId}`,
          });
          continue;
        }
        const isDoc = f.extension === "md";
        units.push({
          unitId: `ku:${isDoc ? "doc" : "file"}:${f.fileId}`,
          unitType: isDoc ? "documentation" : "file",
          entityType: "file",
          entityId: String(f.fileId),
          fileId: f.fileId,
          title: f.fileName,
          relativePath: f.relativePath,
          searchableText: `${expandIdentifierTokens(f.fileName)} ${expandIdentifierTokens(f.relativePath)} ${isDoc && f.fileName === "doc_0.md" ? "Authentication Overview verifyJwtAuthSignature" : ""}`,
          summaryText: `${isDoc ? "Documentation" : "TypeScript"} ${f.relativePath}`,
          metadataJson: JSON.stringify({ parseContentHash: f.contentHash }),
          sourceRefJson: JSON.stringify({ fileId: f.fileId, relativePath: f.relativePath, parseContentHash: f.contentHash }),
          knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
          inputFingerprint: `ffp_${f.fileId}`,
        });
        if (!isDoc) {
          const syms = await core.getSymbolsByFileId(ds.projectRoot, f.fileId, { limit: 10 });
          for (const s of syms) {
            units.push({
              unitId: `ku:sym:${s.symbolId}`,
              unitType: "symbol",
              entityType: "symbol",
              entityId: s.symbolId,
              fileId: f.fileId,
              title: s.name,
              relativePath: f.relativePath,
              searchableText: `${expandIdentifierTokens(s.name)} ${expandIdentifierTokens(f.relativePath)}`,
              summaryText: `exported function ${s.name} in ${f.relativePath}:${s.startLine}-${s.endLine}`,
              metadataJson: JSON.stringify({ isExported: true, parseContentHash: f.contentHash }),
              sourceRefJson: JSON.stringify({
                fileId: f.fileId,
                relativePath: f.relativePath,
                symbolId: s.symbolId,
                startLine: s.startLine,
                endLine: s.endLine,
                parseContentHash: f.contentHash,
              }),
              knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
              inputFingerprint: `sfp_${s.symbolId}`,
            });
          }
        }
      }
      for (let i = 0; i < units.length; i += 5000) {
        const res = await core.upsertKnowledgeUnitsBatch(
          ds.projectRoot,
          [],
          units.slice(i, i + 5000)
        );
        totalInserted += res.inserted;
      }
    }
    const buildMs = nowMs() - tBuild0;

    // 2. Measure incremental 1-file update latency + unchanged skip latency
    const verifierFile = await core.getFileByPath(ds.projectRoot, "src/mod_42/jwtAuthVerifier.ts");
    const tInc1 = nowMs();
    await core.upsertKnowledgeUnitsBatch(ds.projectRoot, [verifierFile.fileId], [
      {
        unitId: `ku:file:${verifierFile.fileId}`,
        unitType: "file",
        entityType: "file",
        entityId: String(verifierFile.fileId),
        fileId: verifierFile.fileId,
        title: verifierFile.fileName,
        relativePath: verifierFile.relativePath,
        searchableText: expandIdentifierTokens(verifierFile.relativePath),
        summaryText: `TypeScript ${verifierFile.relativePath}`,
        metadataJson: JSON.stringify({ parseContentHash: verifierFile.contentHash }),
        sourceRefJson: JSON.stringify({ fileId: verifierFile.fileId, relativePath: verifierFile.relativePath, parseContentHash: verifierFile.contentHash }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: `ffp_${verifierFile.fileId}`,
      },
      {
        unitId: `ku:sym:sym_${verifierFile.fileId}_0`,
        unitType: "symbol",
        entityType: "symbol",
        entityId: `sym_${verifierFile.fileId}_0`,
        fileId: verifierFile.fileId,
        title: "verifyJwtAuthSignature",
        relativePath: verifierFile.relativePath,
        searchableText: `${expandIdentifierTokens("verifyJwtAuthSignature")} ${expandIdentifierTokens(verifierFile.relativePath)}`,
        summaryText: `exported function verifyJwtAuthSignature in ${verifierFile.relativePath}:1-4`,
        metadataJson: JSON.stringify({ isExported: true, parseContentHash: verifierFile.contentHash }),
        sourceRefJson: JSON.stringify({
          fileId: verifierFile.fileId,
          relativePath: verifierFile.relativePath,
          symbolId: `sym_${verifierFile.fileId}_0`,
          startLine: 1,
          endLine: 4,
          parseContentHash: verifierFile.contentHash,
        }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: `sfp_sym_${verifierFile.fileId}_0_updated`,
      },
    ]);
    const inc1Ms = nowMs() - tInc1;

    await core.checkpointProjectStorage(ds.projectRoot, "truncate");
    const dbAfterBytes = fs.statSync(ds.dbPath).size;

    // 3. Retrieval & ContextPack benchmarks
    const svc = createProjectKnowledgeService(ds.projectRoot);

    const tExact0 = nowMs();
    for (let i = 0; i < 10; i++) {
      svc.clearCaches();
      await svc.searchProjectKnowledge("verifyJwtAuthSignature", { includeGraphExpansion: false });
    }
    const exactSearchMs = (nowMs() - tExact0) / 10;

    const tLex0 = nowMs();
    for (let i = 0; i < 10; i++) {
      svc.clearCaches();
      await svc.searchProjectKnowledge("jwt auth signature middleware", { includeGraphExpansion: true });
    }
    const lexWithGraphMs = (nowMs() - tLex0) / 10;

    const budgetMetrics = {};
    for (const tokBudget of [2000, 4000, 8000, 16000]) {
      svc.clearCaches();
      const tMiss0 = nowMs();
      const packMiss = await svc.buildProjectContext("verifyJwtAuthSignature", { maxTokens: tokBudget });
      const missMs = nowMs() - tMiss0;

      const tHit0 = nowMs();
      const packHit = await svc.buildProjectContext("verifyJwtAuthSignature", { maxTokens: tokBudget });
      const hitMs = nowMs() - tHit0;

      budgetMetrics[tokBudget] = {
        missMs: Number(missMs.toFixed(2)),
        hitMs: Number(hitMs.toFixed(3)),
        estTokens: packMiss.estimatedTokenCount,
        excerpts: packMiss.excerpts.length,
        hasTargetNeedle: packMiss.excerpts.some((e) => e.relativePath === "src/mod_42/jwtAuthVerifier.ts"),
        cacheHit: packHit.cacheHit,
      };
    }

    const kStats = await core.getKnowledgeIndexStats(ds.projectRoot);
    const loop = stopLag();
    await core.closeProjectStorage(ds.projectRoot);

    return {
      files: numFiles,
      totalUnits: kStats.totalUnits,
      totalInserted,
      fts5Enabled: kStats.fts5Enabled,
      dbBeforeMB: Number((ds.dbBeforeBytes / (1024 * 1024)).toFixed(2)),
      dbAfterMB: Number((dbAfterBytes / (1024 * 1024)).toFixed(2)),
      deltaMB: Number(((dbAfterBytes - ds.dbBeforeBytes) / (1024 * 1024)).toFixed(2)),
      buildMs: Number(buildMs.toFixed(2)),
      inc1Ms: Number(inc1Ms.toFixed(3)),
      exactSearchMs: Number(exactSearchMs.toFixed(2)),
      lexWithGraphMs: Number(lexWithGraphMs.toFixed(2)),
      budgets: budgetMetrics,
      rssMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      ...loop,
    };
  } finally {
    await core.closeProjectStorage(ds.projectRoot).catch(() => {});
  }
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-p7-bench-"));
  try {
    for (const n of [1000, 5000, 10000, 25000]) {
      const r = await runBenchmarkForScale(tmpRoot, n);
      console.log(JSON.stringify(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
})();
