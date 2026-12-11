/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const express = require("express");
const { DatabaseSync } = require("node:sqlite");

const execFileAsync = promisify(execFile);

const core = require("../server/dist/native/codetraxisCore");
const {
  ProjectLifecycleController,
  KNOWLEDGE_INDEX_STAGE_ID,
  KNOWLEDGE_MODEL_VERSION,
  ApproxCharTokenCounter,
  expandIdentifierTokens,
} = require("../server/dist/utils/indexer");
const {
  LOCAL_API_PREFIX,
  SKILL_NAME,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
  generateSkillBundle,
  installSkillForClients,
} = require("../server/dist/skills");

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-bench-p8r-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function writeFileSyncEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function waitForIndexed(lifecycle, projectRoot, timeoutMs = 60000, minRevision = 0) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot);
      if (st.currentRevision >= minRevision && st.pendingJobs === 0 && st.activeJobs === 0 && st.stages[KNOWLEDGE_INDEX_STAGE_ID]?.status === "completed") return st;
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("Timed out indexing benchmark repo");
}

async function measureAsync(fn) {
  const t0 = nowMs();
  const result = await fn();
  return { durationMs: Number((nowMs() - t0).toFixed(2)), result };
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)].toFixed(2));
}

async function measureSeries(samples, fn) {
  const durations = [];
  const bytes = [];
  let failures = 0;
  for (let i = 0; i < samples; i++) {
    const started = nowMs();
    try {
      const result = await fn(i);
      durations.push(nowMs() - started);
      bytes.push(Buffer.byteLength(typeof result === "string" ? result : JSON.stringify(result), "utf8"));
    } catch {
      failures++;
    }
  }
  return {
    samples,
    failures,
    timeouts: 0,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    responseBytesP50: percentile(bytes, 0.5),
  };
}

async function run200FileSkillBenchmark() {
  const tmp = makeTempDir("200");
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "repo");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "skill-bench-200", dependencies: { express: "^5.0.0" } })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "README.md"),
    "# Skill Bench 200\nUses computeLedgerBalance across worker modules.\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/ledgerEngine.ts"),
    [
      "export interface LedgerEntry { accountId: string; deltaCents: number; }",
      "export function computeLedgerBalance(entries: LedgerEntry[]): number {",
      "  return entries.reduce((sum, e) => sum + e.deltaCents, 0);",
      "}",
      "",
    ].join("\n")
  );
  for (let i = 0; i < 197; i++) {
    const importsCore = i % 10 === 0 ? "import { computeLedgerBalance } from '../core/ledgerEngine';\n" : "";
    writeFileSyncEnsure(
      path.join(projectRoot, `src/workers/worker${i}.ts`),
      `${importsCore}export function runWorker${i}(input: number): number { return input + ${i}; }\n`
    );
  }

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const pStatus = await waitForIndexed(lifecycle, projectRoot);

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [pStatus.projectId],
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);

  try {
    const genM = await measureAsync(async () =>
      generateSkillBundle({
        outputDir: path.join(tmp, "generated", SKILL_NAME),
        projectId: pStatus.projectId,
        runtimeDir,
      })
    );
    const installAllM = await measureAsync(async () =>
      installSkillForClients({
        projectRoot,
        client: "all",
        projectId: pStatus.projectId,
        runtimeDir,
      })
    );
    await waitForIndexed(lifecycle, projectRoot, 60000, pStatus.currentRevision + 1);

    const queryScript = path.join(installAllM.result[0].targetDir, "scripts", "codetraxis.mjs");
    const env = { ...process.env, CODETRAXIS_RUNTIME_DIR: runtimeDir };
    const headers = { Authorization: `Bearer ${securityConfig.token}`, "Content-Type": "application/json" };
    const baseUrl = `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`;

    // Compute total raw source size across workspace files for context efficiency comparison
    let rawSourceBytes = 0;
    const sumRawBytes = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) sumRawBytes(full);
        else if (ent.isFile()) rawSourceBytes += fs.statSync(full).size;
      }
    };
    sumRawBytes(projectRoot);

    const cliStatusM = await measureAsync(() => execFileAsync("node", [queryScript, "status"], { env }));
    const cliContextM = await measureAsync(() =>
      execFileAsync(
        "node",
        [queryScript, "context", "build", "--task", "computeLedgerBalance ledger", "--max-tokens", "2500"],
        { env }
      )
    );
    const cliContextCompactM = await measureAsync(() =>
      execFileAsync(
        "node",
        [queryScript, "context", "build", "--task", "computeLedgerBalance ledger", "--compact"],
        { env }
      )
    );

    const httpStatusM = await measureAsync(async () => (await fetch(`${baseUrl}/status`, { headers })).json());
    const httpSearchColdM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/search`, { method: "POST", headers, body: JSON.stringify({ query: "computeLedgerBalance" }) })).json()
    );
    const httpSearchWarmM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/search`, { method: "POST", headers, body: JSON.stringify({ query: "computeLedgerBalance" }) })).json()
    );
    const httpCtxColdM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/context`, { method: "POST", headers, body: JSON.stringify({ query: "ledger balance calculation", maxTokens: 3000 }) })).json()
    );
    const httpCtxWarmM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/context`, { method: "POST", headers, body: JSON.stringify({ query: "ledger balance calculation", maxTokens: 3000 }) })).json()
    );

    const directWarmM = await measureAsync(() =>
      lifecycle.getKnowledgeService(projectRoot).buildProjectContext("ledger balance calculation", { maxTokens: 3000 })
    );

    const concurrentCli8M = await measureAsync(() =>
      Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          execFileAsync("node", [queryScript, "knowledge", "search", `runWorker${idx}`, "--limit", "5"], { env })
        )
      )
    );

    const sampleCount = 12;
    const explicitCli = (args) => execFileAsync(
      "node",
      [queryScript, ...args, "--port", String(port), "--project-id", pStatus.projectId, "--compact"],
      { cwd: projectRoot, env }
    ).then((result) => result.stdout);
    const post = async (route, body) => {
      const response = await fetch(`${baseUrl}${route}`, { method: "POST", headers, body: JSON.stringify({ projectId: pStatus.projectId, ...body }) });
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return text;
    };
    const resourceBefore = process.resourceUsage();
    const rssBeforeSeries = process.memoryUsage().rss;
    const phase8b = {
      externalProcessStartup: await measureSeries(sampleCount, () => execFileAsync("node", ["-e", ""], { env }).then((result) => result.stdout)),
      cliModuleAndArgumentStartup: await measureSeries(sampleCount, () => execFileAsync("node", [queryScript, "--help"], { env }).then((result) => result.stdout)),
      context: {
        cli: await measureSeries(sampleCount, () => explicitCli(["context", "build", "--task", "computeLedgerBalance ledger", "--max-tokens", "2500"])),
        http: await measureSeries(sampleCount, () => post("/context", { query: "computeLedgerBalance ledger", maxTokens: 2500 })),
        server: await measureSeries(sampleCount, () => skillsHandle.queryService.buildContext({ projectId: pStatus.projectId, query: "computeLedgerBalance ledger", maxTokens: 2500 })),
      },
      knowledge: {
        cli: await measureSeries(sampleCount, () => explicitCli(["knowledge", "search", "computeLedgerBalance", "--limit", "10"])),
        http: await measureSeries(sampleCount, () => post("/search", { query: "computeLedgerBalance", limit: 10 })),
        server: await measureSeries(sampleCount, () => skillsHandle.queryService.searchKnowledge({ projectId: pStatus.projectId, query: "computeLedgerBalance", limit: 10 })),
      },
      symbols: {
        cli: await measureSeries(sampleCount, () => explicitCli(["symbols", "find", "computeLedgerBalance", "--exact", "--limit", "10"])),
        http: await measureSeries(sampleCount, () => post("/symbols/find", { query: "computeLedgerBalance", exact: true, limit: 10 })),
        server: await measureSeries(sampleCount, () => skillsHandle.queryService.findSymbols({ projectId: pStatus.projectId, query: "computeLedgerBalance", exact: true, limit: 10 })),
      },
      graphDependents: {
        cli: await measureSeries(sampleCount, () => explicitCli(["graph", "dependents", "--symbol", "computeLedgerBalance", "--depth", "1", "--limit", "50"])),
        http: await measureSeries(sampleCount, () => post("/graph/neighbors", { symbol: "computeLedgerBalance", direction: "incoming", depth: 1, limit: 50 })),
        server: await measureSeries(sampleCount, () => skillsHandle.queryService.getGraphNeighbors({ projectId: pStatus.projectId, symbol: "computeLedgerBalance", direction: "incoming", depth: 1, limit: 50 })),
      },
    };
    const serializationPayload = await skillsHandle.queryService.buildContext({ projectId: pStatus.projectId, query: "computeLedgerBalance ledger", maxTokens: 2500 });
    const serializedPayload = JSON.stringify(serializationPayload);
    phase8b.serialization = {
      encode: await measureSeries(sampleCount, () => Promise.resolve(JSON.stringify(serializationPayload))),
      decode: await measureSeries(sampleCount, () => Promise.resolve(JSON.parse(serializedPayload))),
    };
    const resourceAfter = process.resourceUsage();
    phase8b.serverProcessResources = {
      userCpuMs: Number(((resourceAfter.userCPUTime - resourceBefore.userCPUTime) / 1000).toFixed(2)),
      systemCpuMs: Number(((resourceAfter.systemCPUTime - resourceBefore.systemCPUTime) / 1000).toFixed(2)),
      rssBeforeBytes: rssBeforeSeries,
      rssAfterBytes: process.memoryUsage().rss,
      maxRssKb: resourceAfter.maxRSS,
    };

    const counter = new ApproxCharTokenCounter();
    const skillMdBytes = Buffer.byteLength(
      fs.readFileSync(path.join(installAllM.result[0].targetDir, "SKILL.md"), "utf8"),
      "utf8"
    );
    const cliCtxBytes = Buffer.byteLength(cliContextM.result.stdout, "utf8");
    const cliCompactBytes = Buffer.byteLength(cliContextCompactM.result.stdout, "utf8");
    const parsedCtx = JSON.parse(cliContextM.result.stdout);
    const ctxPackEstTokens = parsedCtx.data.metadata.estimatedTokens;

    return {
      files: 200,
      rawSourceBytes,
      generateMs: genM.durationMs,
      installAllClientsMs: installAllM.durationMs,
      cliStatusMs: cliStatusM.durationMs,
      cliContextMs: cliContextM.durationMs,
      httpStatusMs: httpStatusM.durationMs,
      httpSearchColdMs: httpSearchColdM.durationMs,
      httpSearchWarmMs: httpSearchWarmM.durationMs,
      httpContextColdMs: httpCtxColdM.durationMs,
      httpContextWarmMs: httpCtxWarmM.durationMs,
      directWarmContextMs: directWarmM.durationMs,
      httpApiOverheadMs: Number(Math.max(0, httpCtxWarmM.durationMs - directWarmM.durationMs).toFixed(2)),
      concurrent8CliMs: concurrentCli8M.durationMs,
      skillMdBytes,
      skillMdEstimatedTokens: counter.countTokens(
        fs.readFileSync(path.join(installAllM.result[0].targetDir, "SKILL.md"), "utf8")
      ),
      cliContextOutputBytes: cliCtxBytes,
      cliContextCompactBytes: cliCompactBytes,
      contextReductionPct: Number(((1 - cliCompactBytes / Math.max(1, rawSourceBytes)) * 100).toFixed(1)),
      contextPackEstimatedTokens: ctxPackEstTokens,
      peakRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      phase8b,
    };
  } finally {
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function seed25kScaleFixture(tmpRoot) {
  const numFiles = 25_000;
  const projectRoot = path.join(tmpRoot, "repo25k");
  const dataDir = path.join(tmpRoot, "data25k");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const anchorSource = "export function verifyJwtAuthSignature(tok: string): boolean { return tok.length > 0; }\n";
  const anchorHash = crypto.createHash("sha256").update(anchorSource).digest("hex");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/mod_0/jwtAuthVerifier.ts"),
    anchorSource
  );

  const info = await core.openProjectStorage(projectRoot, { dataDir });
  const projectId = info.projectId;
  const canonicalRoot = info.canonicalRoot;
  const fileInputs = [];
  const dirsCount = 500;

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
  for (let i = 0; i < numFiles; i++) {
    const modDir = `src/mod_${i % dirsCount}`;
    const isAnchor = i === 0;
    const isDoc = !isAnchor && i % 50 === 0;
    const ext = isDoc ? "md" : "ts";
    const fileName = isAnchor ? "jwtAuthVerifier.ts" : `module_${i}.${ext}`;
    fileInputs.push({
      relativePath: `${modDir}/${fileName}`,
      fileName,
      parentDir: modDir,
      extension: ext,
      entryType: "file",
      sizeBytes: isAnchor ? Buffer.byteLength(anchorSource, "utf8") : 512,
      modifiedMs: 1700000000000,
      lastObservedRevision: 1,
      contentHash: isAnchor ? anchorHash : `hash_${i}`,
    });
  }

  for (let i = 0; i < fileInputs.length; i += 2000) {
    await core.upsertFilesBatch(projectRoot, fileInputs.slice(i, i + 2000));
  }
  await core.closeProjectStorage(projectRoot);

  const db = new DatabaseSync(info.dbPath);
  db.exec("BEGIN IMMEDIATE;");
  const fileRows = db.prepare("SELECT file_id, relative_path, file_name, extension, content_hash FROM files WHERE entry_type = 'file' ORDER BY file_id").all();
  const insCls = db.prepare("INSERT INTO file_classifications VALUES (?, ?, 1, ?, ?, 'module', 0, 0, 0, 0, 1.0, 'ext', ?, 1700000000000)");
  const insParse = db.prepare("INSERT INTO parse_results VALUES (?, ?, 'babel', '7', 'cfg', 1, 'TypeScript', 'completed', ?, 512, 1700000000000, ?, NULL, 0, 10, 1.0, 1700000000000)");
  const insSym = db.prepare("INSERT INTO symbols(project_id, symbol_id, file_id, name, qualified_name, kind, semantic_role, language, start_offset, end_offset, start_line, start_column, end_line, end_column, is_exported, is_default_export, is_async, is_static, is_abstract, confidence, extractor_version, input_fingerprint, extracted_at_ms) VALUES (?, ?, ?, ?, ?, 'function', NULL, 'TypeScript', 0, 80, 1, 1, 3, 1, 1, 0, 0, 0, 0, 1.0, 2, ?, 1700000000000)");
  const insDep = db.prepare("INSERT INTO module_dependencies(project_id, dependency_id, importer_file_id, target_file_id, source_specifier, dependency_kind, resolution_status, resolution_mode, is_type_only, start_offset, end_offset, start_line, start_column, end_line, end_column, resolver_version, input_fingerprint, resolved_at_ms) VALUES (?, ?, ?, ?, ?, 'static_import', 'resolved_internal', 'ts', 0, 0, 20, 1, 1, 1, 20, 1, ?, 1700000000000)");
  const insGraphState = db.prepare("INSERT OR IGNORE INTO project_graph_file_state(file_id, project_id, graph_version, structural_fingerprint, semantic_fingerprint, symbol_count, dependency_count, updated_at_ms) VALUES (?, ?, 1, ?, ?, 1, 1, 1700000000000)");
  const insUnit = db.prepare("INSERT INTO knowledge_units(unit_id, project_id, unit_type, entity_type, entity_id, file_id, title, relative_path, searchable_text, summary_text, metadata_json, source_ref_json, knowledge_version, input_fingerprint, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, 1700000000000)");

  for (let i = 0; i < fileRows.length; i++) {
    const f = fileRows[i];
    const isDoc = f.extension === "md";
    const symName = f.file_name === "jwtAuthVerifier.ts" ? "verifyJwtAuthSignature" : `fnWorker_${f.file_id}`;
    const symId = `sym_${f.file_id}`;
    insCls.run(f.file_id, projectId, isDoc ? "documentation" : "source", isDoc ? "Markdown" : "TypeScript", `cfp_${f.file_id}`);
    insGraphState.run(f.file_id, projectId, `sfp_${f.file_id}`, `semfp_${f.file_id}`);
    if (f.extension === "ts") {
      insParse.run(f.file_id, projectId, f.content_hash, `pfp_${f.file_id}`);
      insSym.run(projectId, symId, f.file_id, symName, symName, `sfp_${f.file_id}`);
      const targetIdx = (i + 1) % fileRows.length;
      if (i > 0 && targetIdx > 0) {
        const target = fileRows[targetIdx];
        insDep.run(projectId, `dep_${f.file_id}`, f.file_id, target.file_id, `./${target.file_name}`, `dfp_${f.file_id}`);
      }
      insUnit.run(
        `ku:sym:${symId}`,
        projectId,
        "symbol",
        "symbol",
        symId,
        f.file_id,
        symName,
        f.relative_path,
        expandIdentifierTokens(`${symName} ${f.relative_path}`),
        `Function ${symName} in ${f.relative_path}`,
        KNOWLEDGE_MODEL_VERSION,
        `kfp_sym_${f.file_id}`
      );
    }
    insUnit.run(
      `ku:file:${f.file_id}`,
      projectId,
      f.extension === "md" ? "documentation" : "file",
      "file",
      String(f.file_id),
      f.file_id,
      f.file_name,
      f.relative_path,
      expandIdentifierTokens(f.relative_path),
      `Indexed file ${f.relative_path}`,
      KNOWLEDGE_MODEL_VERSION,
      `kfp_file_${f.file_id}`
    );
  }

  const insStage = db.prepare("INSERT OR REPLACE INTO index_stage_state(stage_id, project_id, stage_version, input_revision, input_fingerprint, output_revision, status, started_at_ms, completed_at_ms, retry_count, updated_at_ms) VALUES (?, ?, ?, 2, 'bench', 2, 'completed', 1700000000000, 1700000000000, 0, 1700000000000)");
  for (const [sid, ver] of [
    ["project-discovery", 2],
    ["file-classification", 1],
    ["source-parsing", 1],
    ["symbol-index", 1],
    ["literal-index", 1],
    ["dependency-index", 2],
    ["reference-index", 3],
    ["project-graph", 1],
    ["knowledge-index", 1],
  ]) {
    insStage.run(sid, projectId, ver);
  }
  db.exec("COMMIT;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  return { projectRoot, canonicalRoot, dataDir, projectId };
}

async function run25kScaleSkillBenchmark() {
  const tmp = makeTempDir("25k");
  const seeded = await seed25kScaleFixture(tmp);
  const runtimeDir = path.join(tmp, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  const lifecycle = new ProjectLifecycleController();
  await lifecycle.pipelineManager.startProjectIndexing(seeded.canonicalRoot, {
    dataDir: seeded.dataDir,
    revision: 1,
    autoSchedule: false,
  });

  const scaleLifecycle = {
    pipelineManager: lifecycle.pipelineManager,
    listOpenProjects: () => [
      {
        projectRoot: seeded.projectRoot,
        canonicalRoot: seeded.canonicalRoot,
        projectName: "repo25k",
        projectId: seeded.projectId,
        runtimeProjectId: seeded.projectId,
      },
    ],
    getProjectGraph: (root) => lifecycle.getProjectGraph(root),
    getKnowledgeService: (root) => lifecycle.getKnowledgeService(root),
    onProjectClosed: () => () => {},
  };

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [seeded.projectId],
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle: scaleLifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);

  const installed = await generateSkillBundle({
    outputDir: path.join(tmp, "generated", SKILL_NAME),
    projectId: seeded.projectId,
    runtimeDir,
  });
  const queryScript = path.join(installed.outputDir, "scripts", "codetraxis.mjs");
  const env = { ...process.env, CODETRAXIS_RUNTIME_DIR: runtimeDir };

  try {
    const baseUrl = `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`;
    const headers = { Authorization: `Bearer ${securityConfig.token}`, "Content-Type": "application/json" };

    const statusM = await measureAsync(async () => (await fetch(`${baseUrl}/status`, { headers })).json());
    const searchColdM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/search`, { method: "POST", headers, body: JSON.stringify({ query: "verifyJwtAuthSignature", limit: 15 }) })).json()
    );
    const searchWarmM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/search`, { method: "POST", headers, body: JSON.stringify({ query: "verifyJwtAuthSignature", limit: 15 }) })).json()
    );
    const ctxColdM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/context`, { method: "POST", headers, body: JSON.stringify({ query: "verifyJwtAuthSignature", maxTokens: 3000 }) })).json()
    );
    const ctxWarmM = await measureAsync(async () =>
      (await fetch(`${baseUrl}/context`, { method: "POST", headers, body: JSON.stringify({ query: "verifyJwtAuthSignature", maxTokens: 3000 }) })).json()
    );
    const cliCtxM = await measureAsync(() =>
      execFileAsync("node", [queryScript, "context", "build", "--task", "verifyJwtAuthSignature", "--max-tokens", "2500", "--compact"], { env })
    );

    assert.equal(statusM.result.storage.fileCount >= 25_000, true);
    assert.equal(ctxWarmM.result.contextPack.cacheHit, true);

    return {
      files: statusM.result.storage.fileCount,
      knowledgeUnits: statusM.result.knowledge.totalUnits,
      httpStatusMs: statusM.durationMs,
      httpSearchColdMs: searchColdM.durationMs,
      httpSearchWarmMs: searchWarmM.durationMs,
      httpContextColdMs: ctxColdM.durationMs,
      httpContextWarmMs: ctxWarmM.durationMs,
      cliEndToEndContextMs: cliCtxM.durationMs,
      cliOutputBytes: Buffer.byteLength(cliCtxM.result.stdout, "utf8"),
      peakRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
    };
  } finally {
    await skillsHandle.close();
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function runTaskQualityBenchmark() {
  const tmp = makeTempDir("task-quality");
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "realistic-app");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  const fixtureFiles = {
    "package.json": JSON.stringify(
      {
        name: "commerce-portal-app",
        dependencies: { react: "^19.0.0", express: "^5.1.0", axios: "^1.7.0" },
      },
      null,
      2
    ),
    "README.md": [
      "# Commerce Portal Architecture",
      "Frontend screens in `src/screens/` use React hooks in `src/hooks/` backed by domain services in `src/services/`.",
      "Authentication uses `verifySessionToken` and `requireSessionAuth` in `src/auth/`.",
      "Network calls flow exclusively through `src/api/apiClient.ts` (`submitOrderRequest`, `fetchOrdersRequest`, `loginRequest`).",
      "Express backend routes reside in `server/routes/authRouter.ts` and `server/routes/ordersRouter.ts`.",
      "",
    ].join("\n"),
    "src/api/apiClient.ts": [
      "export interface ApiResponse<T> { ok: boolean; status: number; data: T; error?: string; }",
      "",
      "export async function loginRequest(email: string, password: string): Promise<ApiResponse<{ token: string }>> {",
      "  const resp = await fetch('/api/auth/login', {",
      "    method: 'POST',",
      "    headers: { 'Content-Type': 'application/json' },",
      "    body: JSON.stringify({ email, password }),",
      "  });",
      "  return resp.json();",
      "}",
      "",
      "export async function submitOrderRequest(cartId: string, token: string): Promise<ApiResponse<{ orderId: string }>> {",
      "  // Primary POST /api/orders checkout submission network call",
      "  const resp = await fetch('/api/orders', {",
      "    method: 'POST',",
      "    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },",
      "    body: JSON.stringify({ cartId, confirmedAt: Date.now() }),",
      "  });",
      "  if (resp.status === 401) {",
      "    return { ok: false, status: 401, data: { orderId: '' }, error: 'SESSION_EXPIRED' };",
      "  }",
      "  return resp.json();",
      "}",
      "",
      "export async function fetchOrdersRequest(token: string): Promise<ApiResponse<{ orders: string[] }>> {",
      "  const resp = await fetch('/api/orders', { headers: { Authorization: `Bearer ${token}` } });",
      "  return resp.json();",
      "}",
      "",
    ].join("\n"),
    "src/auth/sessionService.ts": [
      "export interface SessionState { token: string | null; expired: boolean; redirectReason: string | null; }",
      "",
      "export function verifySessionToken(token: string | null): { valid: boolean; expired: boolean } {",
      "  if (!token || !token.startsWith('sess_')) return { valid: false, expired: false };",
      "  if (token.endsWith('_expired')) return { valid: false, expired: true };",
      "  return { valid: true, expired: false };",
      "}",
      "",
      "export function clearExpiredSessionRedirect(token: string | null): SessionState {",
      "  const check = verifySessionToken(token);",
      "  if (!check.valid) {",
      "    // Clears active session token and records redirect reason when token expired",
      "    return { token: null, expired: check.expired, redirectReason: check.expired ? 'session_expired' : 'unauthenticated' };",
      "  }",
      "  return { token, expired: false, redirectReason: null };",
      "}",
      "",
    ].join("\n"),
    "src/context/AuthContext.tsx": [
      "import { loginRequest } from '../api/apiClient';",
      "import { clearExpiredSessionRedirect, verifySessionToken } from '../auth/sessionService';",
      "",
      "export function createAuthController() {",
      "  let currentToken: string | null = null;",
      "  async function signIn(email: string, password: string) {",
      "    const res = await loginRequest(email, password);",
      "    if (res.ok) currentToken = res.data.token;",
      "    return res;",
      "  }",
      "  function ensureAuthenticated() {",
      "    const next = clearExpiredSessionRedirect(currentToken);",
      "    currentToken = next.token;",
      "    return { authenticated: verifySessionToken(currentToken).valid, redirectReason: next.redirectReason };",
      "  }",
      "  return { signIn, ensureAuthenticated };",
      "}",
      "",
    ].join("\n"),
    "src/services/ordersService.ts": [
      "import { fetchOrdersRequest } from '../api/apiClient';",
      "export async function loadCustomerOrders(token: string) {",
      "  const res = await fetchOrdersRequest(token);",
      "  return res.ok ? res.data.orders : [];",
      "}",
      "",
    ].join("\n"),
    "src/services/checkoutService.ts": [
      "import { submitOrderRequest } from '../api/apiClient';",
      "import { loadCustomerOrders } from './ordersService';",
      "export async function completeCheckout(cartId: string, token: string) {",
      "  const submitRes = await submitOrderRequest(cartId, token);",
      "  if (!submitRes.ok) return { submitted: false, error: submitRes.error };",
      "  const updatedOrders = await loadCustomerOrders(token);",
      "  return { submitted: true, orderId: submitRes.data.orderId, totalOrders: updatedOrders.length };",
      "}",
      "",
    ].join("\n"),
    "src/hooks/useCheckout.ts": [
      "import { completeCheckout } from '../services/checkoutService';",
      "export function useCheckout(token: string) {",
      "  async function submitCart(cartId: string) {",
      "    return completeCheckout(cartId, token);",
      "  }",
      "  return { submitCart };",
      "}",
      "",
    ].join("\n"),
    "src/screens/CheckoutScreen.tsx": [
      "import { createAuthController } from '../context/AuthContext';",
      "import { useCheckout } from '../hooks/useCheckout';",
      "export function renderCheckoutScreen(token: string) {",
      "  const auth = createAuthController();",
      "  const checkout = useCheckout(token);",
      "  return { authState: auth.ensureAuthenticated(), submit: () => checkout.submitCart('cart_1') };",
      "}",
      "",
    ].join("\n"),
    "server/routes/ordersRouter.ts": [
      "import express from 'express';",
      "export function createOrdersRouter() {",
      "  const router = express.Router();",
      "  router.post('/api/orders', (_req, res) => res.json({ ok: true, status: 201, data: { orderId: 'ord_1' } }));",
      "  router.get('/api/orders', (_req, res) => res.json({ ok: true, status: 200, data: { orders: ['ord_1'] } }));",
      "  return router;",
      "}",
      "",
    ].join("\n"),
  };

  // Add realistic background noise modules (inventory, analytics, billing, notifications, shipping)
  for (let i = 0; i < 20; i++) {
    fixtureFiles[`src/modules/domain_${i}.ts`] = [
      `export interface DomainMetric_${i} { id: number; updatedAt: number; label: string; }`,
      `export function computeDomainMetric_${i}(input: number): DomainMetric_${i} {`,
      `  const adjusted = input * ${(i % 5) + 1} + ${i};`,
      `  return { id: ${i}, updatedAt: adjusted, label: 'metric_${i}' };`,
      `}`,
      "",
    ].join("\n");
  }

  let rawSourceBytes = 0;
  for (const [rel, body] of Object.entries(fixtureFiles)) {
    writeFileSyncEnsure(path.join(projectRoot, rel), body);
    rawSourceBytes += Buffer.byteLength(body, "utf8");
  }

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const pStatus = await waitForIndexed(lifecycle, projectRoot);

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [pStatus.projectId],
    projects: [{ projectId: pStatus.projectId, projectName: "realistic-app", canonicalRoot: projectRoot }],
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);

  const [installed] = installSkillForClients({
    projectRoot,
    client: "claude",
    projectId: pStatus.projectId,
    runtimeDir,
  });
  await waitForIndexed(lifecycle, projectRoot, 60000, pStatus.currentRevision + 1);
  const queryScript = path.join(installed.targetDir, "scripts", "codetraxis.mjs");
  const env = { ...process.env, CODETRAXIS_RUNTIME_DIR: runtimeDir };

  try {
    const tasks = [
      {
        name: "bug_investigation",
        query: "Investigate why clearExpiredSessionRedirect clears session token when verifySessionToken expires",
        expectedFiles: ["src/auth/sessionService.ts", "src/context/AuthContext.tsx"],
        expectedSymbols: ["clearExpiredSessionRedirect", "verifySessionToken"],
      },
      {
        name: "architecture_exploration",
        query: "Explain project architecture for checkout orders service and CheckoutScreen hooks",
        expectedFiles: [
          "src/services/checkoutService.ts",
          "src/services/ordersService.ts",
          "src/hooks/useCheckout.ts",
          "src/screens/CheckoutScreen.tsx",
        ],
        expectedSymbols: ["completeCheckout", "useCheckout", "renderCheckoutScreen"],
      },
      {
        name: "network_request_source",
        query: "Find where POST /api/orders submitOrderRequest network request is sent",
        expectedFiles: ["src/api/apiClient.ts", "src/services/checkoutService.ts", "server/routes/ordersRouter.ts"],
        expectedSymbols: ["submitOrderRequest", "createOrdersRouter"],
      },
    ];

    const results = [];
    for (const t of tasks) {
      const stdM = await measureAsync(() =>
        execFileAsync(
          "node",
          [queryScript, "context", "build", "--task", t.query, "--max-tokens", "4000"],
          { cwd: projectRoot, env }
        )
      );
      const cmpM = await measureAsync(() =>
        execFileAsync(
          "node",
          [queryScript, "context", "build", "--task", t.query, "--compact"],
          { cwd: projectRoot, env }
        )
      );

      const stdJson = JSON.parse(stdM.result.stdout);
      const cmpJson = JSON.parse(cmpM.result.stdout);
      const returnedPaths = new Set([
        ...(stdJson.data.context.relevantFiles ?? []).map((f) => f.relativePath),
        ...(stdJson.data.context.citations ?? []).map((c) => c.relativePath),
        ...(stdJson.data.context.excerpts ?? []).map((e) => e.relativePath),
      ]);
      const returnedSyms = new Set(
        (stdJson.data.context.relevantSymbols ?? []).map((s) => s.name)
      );

      const matchedFiles = t.expectedFiles.filter((p) => returnedPaths.has(p));
      const matchedSyms = t.expectedSymbols.filter((s) => returnedSyms.has(s));

      results.push({
        task: t.name,
        rawSourceBytes,
        standardJsonBytes: Buffer.byteLength(stdM.result.stdout, "utf8"),
        compactJsonBytes: Buffer.byteLength(cmpM.result.stdout, "utf8"),
        estimatedTokens: stdJson.data.metadata.estimatedTokens,
        compactEstimatedTokens: cmpJson.data.metadata.estimatedTokens,
        returnedFileCount: (stdJson.data.context.relevantFiles ?? []).length,
        returnedSymbolCount: (stdJson.data.context.relevantSymbols ?? []).length,
        excerptCount: (stdJson.data.context.excerpts ?? []).length,
        citationCount: (stdJson.data.context.citations ?? []).length,
        latencyMs: cmpM.durationMs,
        matchedExpectedFiles: `${matchedFiles.length}/${t.expectedFiles.length}`,
        matchedExpectedSymbols: `${matchedSyms.length}/${t.expectedSymbols.length}`,
        locatesTargetSource: matchedFiles.length >= 1,
      });
    }

    return { rawSourceBytes, totalFiles: Object.keys(fixtureFiles).length, tasks: results };
  } finally {
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function main() {
  console.log("=== Phase 8R CodeTraxis Agent Skills & Local API Benchmark ===");
  const b200 = await run200FileSkillBenchmark();
  console.log("LIVE_200_FILES:", JSON.stringify(b200));
  try {
    const b25k = await run25kScaleSkillBenchmark();
    console.log("SCALE_25000_FILES:", JSON.stringify(b25k));
  } catch (error) {
    console.log("SCALE_25000_FILES_BLOCKED:", JSON.stringify({ reason: error instanceof Error ? error.message : String(error) }));
  }
  const bTasks = await runTaskQualityBenchmark();
  console.log("TASK_QUALITY_BENCHMARK:", JSON.stringify(bTasks));
  console.log("=== PHASE 8R SKILLS BENCHMARK COMPLETE ===");
}

main().catch((err) => {
  console.error("Phase 8R benchmark failed:", err);
  process.exit(1);
});
