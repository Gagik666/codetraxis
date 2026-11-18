/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const express = require("express");
const { WebSocket } = require("../server/node_modules/ws");

const {
  ProjectLifecycleController,
  KNOWLEDGE_INDEX_STAGE_ID,
} = require("../server/dist/utils/indexer");
const {
  LOCAL_API_PREFIX,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
  installSkillForClients,
  updateLocalRuntimeProjects,
} = require("../server/dist/skills");
const {
  MAX_GLOBAL_RETAINED_EVENTS,
  MAX_RETAINED_RUNTIME_EVENTS,
  clearProjectRuntimeRetention,
  getRuntimeRetentionStats,
  setupDebugHub,
} = require("../server/dist/utils/agent/debugHub");

const CLI_ENTRY = path.resolve(__dirname, "../bin/cli.js");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-ucli-${label}-`));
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

async function waitForProjectIndexed(lifecycle, projectRoot, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot);
      if (st.stages[KNOWLEDGE_INDEX_STAGE_ID]?.status === "completed") return st;
    } catch {
      // ignore while starting
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("waitForProjectIndexed timeout");
}

function runCli(scriptPath, args, envExtra = {}, cwd = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [scriptPath, ...args], {
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function testUnifiedCliAndRuntimeCapture() {
  const tmp = makeTempDir("cli");
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "app");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({
      name: "unified-cli-fixture",
      dependencies: { react: "^19.0.0", express: "^5.1.0" },
    })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, ".env"),
    "API_SECRET=never_leak_this_secret_987\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/auth/tokenService.ts"),
    [
      "export function verifyToken(token: string): boolean {",
      "  return token.startsWith('ct_');",
      "}",
      "export function createSessionToken(userId: string): string {",
      "  return `ct_${userId}`;",
      "}",
      "",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/routes/loginController.ts"),
    [
      "import { verifyToken, createSessionToken } from '../auth/tokenService';",
      "export function handleLogin(userId: string, token: string) {",
      "  if (!verifyToken(token)) return { ok: false };",
      "  return { ok: true, session: createSessionToken(userId) };",
      "}",
      "",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/index.ts"),
    [
      "import express from 'express';",
      "import { handleLogin } from './routes/loginController';",
      "export function bootstrapApp() {",
      "  const app = express();",
      "  return { app, login: handleLogin('u1', 'ct_demo') };",
      "}",
      "",
    ].join("\n")
  );

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const pStatus = await waitForProjectIndexed(lifecycle, projectRoot);
  const projectId = pStatus.projectId;

  const app = express();
  const httpServer = http.createServer(app);
  setupDebugHub(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [projectId],
    projects: [{ projectId, projectName: "app", canonicalRoot: projectRoot }],
    rateLimitWindowMs: 10_000,
    rateLimitMaxRequests: 400,
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);

  // Use projectRoot as working directory for all normal CLI runs (CWD isolation checks come below!)
  const cliEnv = { CODETRAXIS_RUNTIME_DIR: runtimeDir };
  const runInProject = (args, extraEnv = {}, script = CLI_ENTRY) =>
    runCli(script, args, { ...cliEnv, ...extraEnv }, projectRoot);
  let agentWs = null;

  try {
    // 1. Help & strict argument validation
    const binHelpRes = await runCli(CLI_ENTRY, ["--help"], cliEnv);
    assert.equal(binHelpRes.status, 0);
    assert.ok(binHelpRes.stdout.includes("AI CLI"));

    const unifiedHelpRes = await runCli(
      path.resolve(__dirname, "../codetraxisAgent/ai/cli/codetraxis.mjs"),
      ["--help"],
      cliEnv
    );
    assert.equal(unifiedHelpRes.status, 0);
    assert.ok(unifiedHelpRes.stdout.includes("project overview"));
    assert.ok(unifiedHelpRes.stdout.includes("runtime network"));

    const tokenArgErr = await runCli(CLI_ENTRY, ["status", "--token", "forbidden"], cliEnv);
    assert.equal(tokenArgErr.status, 2);
    assert.equal(JSON.parse(tokenArgErr.stdout).error.code, "INVALID_ARGUMENTS");

    // 2. status & project overview & indexing status
    const statusRes = await runInProject(["status", "--compact"]);
    assert.equal(statusRes.status, 0);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.success, true);
    assert.equal(statusJson.command, "status");
    assert.equal(statusJson.data.serverRunning, true);
    assert.equal(statusJson.data.indexingReady, true);
    assert.equal(statusJson.data.projectId, projectId);

    const overviewRes = await runInProject(["project", "overview", "--compact"]);
    assert.equal(overviewRes.status, 0);
    const overviewJson = JSON.parse(overviewRes.stdout);
    assert.equal(overviewJson.command, "project.overview");
    assert.ok(Array.isArray(overviewJson.data.technologiesDetectedFromPackages));
    assert.ok(overviewJson.data.counts.externalDependencies >= 1);
    assert.ok(overviewJson.data.architectureUnits.length > 0);
    assert.ok(overviewJson.data.counts.files >= 4);

    const indexingRes = await runInProject(["indexing", "status"]);
    assert.equal(indexingRes.status, 0);
    const indexingJson = JSON.parse(indexingRes.stdout);
    assert.equal(indexingJson.command, "indexing.status");
    assert.equal(indexingJson.data.ready, true);
    assert.equal(indexingJson.data.metadata.readOnly, true);

    // 3. context build & knowledge search + context size measurement
    const contextRes = await runInProject(["context", "build", "--task", "verifyToken session handling", "--compact"]);
    assert.equal(contextRes.status, 0);
    assert.ok(!contextRes.stdout.trim().includes("\n"), "Default/compact CLI output must be single-line minified JSON");
    const contextJson = JSON.parse(contextRes.stdout);
    assert.equal(contextJson.command, "context.build");
    assert.equal(contextJson.data.context.citations, undefined, "citations gated behind --explain");
    assert.ok(
      contextJson.data.context.relevantFiles.every((f) => f.relativePath && f.relevanceReasons === undefined),
      "relevantFiles must retain relativePath and omit relevanceReasons without --explain"
    );
    assert.ok(!JSON.stringify(contextJson).includes("never_leak_this_secret_987"));
    const compactContextBytes = Buffer.byteLength(contextRes.stdout, "utf8");

    const explainCtxRes = await runInProject(["context", "build", "--task", "verifyToken session handling", "--compact", "--explain", "--pretty"]);
    assert.equal(explainCtxRes.status, 0);
    assert.ok(explainCtxRes.stdout.includes("\n  "), "--pretty must indent JSON");
    const explainCtxJson = JSON.parse(explainCtxRes.stdout);
    assert.ok(explainCtxJson.data.context.citations.length > 0, "--explain must include citations");
    assert.ok(
      explainCtxJson.data.context.relevantFiles.every((f) => Array.isArray(f.relevanceReasons)),
      "--explain must include relevanceReasons"
    );

    // b1 invariant: even when --types symbol excludes file/module units, relevantFiles is derived from relevantSymbols/excerpts and capped at 8
    const symOnlyCtxRes = await runInProject([
      "context",
      "build",
      "--task",
      "verifyToken",
      "--types",
      "symbol",
      "--compact",
    ]);
    assert.equal(symOnlyCtxRes.status, 0);
    const symOnlyCtxJson = JSON.parse(symOnlyCtxRes.stdout);
    assert.ok(symOnlyCtxJson.data.context.relevantSymbols.length > 0, "Expected relevantSymbols for verifyToken");
    assert.ok(
      symOnlyCtxJson.data.context.relevantFiles.length > 0 && symOnlyCtxJson.data.context.relevantFiles.length <= 8,
      "b1 invariant: relevantFiles must be non-empty when relevantSymbols is non-empty and capped at 8"
    );
    assert.ok(
      symOnlyCtxJson.data.context.relevantFiles.some((f) => f.relativePath === "src/auth/tokenService.ts"),
      "b1 must derive declaring file src/auth/tokenService.ts from relevantSymbols"
    );

    const { deriveRelevantFiles, MAX_RELEVANT_FILES } = require("../server/dist/skills");
    const syntheticDerived = deriveRelevantFiles(
      [],
      Array.from({ length: 10 }, (_, idx) => ({
        symbolId: `sym_${idx}`,
        name: `fn${idx}`,
        fileId: idx + 1,
        relativePath: idx === 9 ? "src/f0.ts" : `src/f${idx}.ts`,
        relevanceScore: 50,
      })),
      [
        { fileId: 99, relativePath: "src/excerptOnly.ts", kind: "source" },
        { fileId: 100, relativePath: "README.md", kind: "documentation" },
      ]
    );
    assert.equal(syntheticDerived.length, MAX_RELEVANT_FILES);
    assert.equal(syntheticDerived[0].relativePath, "src/f0.ts");
    assert.ok(!syntheticDerived.some((f) => f.relativePath === "README.md"));

    const knowledgeRes = await runInProject(["knowledge", "search", "handleLogin"]);
    assert.equal(knowledgeRes.status, 0);
    const knowledgeJson = JSON.parse(knowledgeRes.stdout);
    assert.equal(knowledgeJson.command, "knowledge.search");
    assert.ok(knowledgeJson.data.items.some((item) => item.title.includes("handleLogin")));

    // 4. symbols find & symbols context
    const symFindRes = await runInProject(["symbols", "find", "verifyToken", "--exported-only"]);
    assert.equal(symFindRes.status, 0);
    const symFindJson = JSON.parse(symFindRes.stdout);
    assert.equal(symFindJson.command, "symbols.find");
    assert.equal(symFindJson.data.totalMatched, 1);

    const symCtxRes = await runInProject(["symbols", "context", "verifyToken"]);
    assert.equal(symCtxRes.status, 0);
    const symCtxJson = JSON.parse(symCtxRes.stdout);
    assert.equal(symCtxJson.command, "symbols.context");
    assert.equal(symCtxJson.data.symbol.name, "verifyToken");
    assert.ok(symCtxJson.data.relatedFiles.length > 0);

    // 5. graph dependencies, dependents & path (both path-based and symbol-based)
    const depsBySym = await runInProject(["graph", "dependencies", "--symbol", "handleLogin"]);
    assert.equal(depsBySym.status, 0);
    const depsJson = JSON.parse(depsBySym.stdout);
    assert.equal(depsJson.command, "graph.dependencies");
    assert.ok(depsJson.data.nodes.some((n) => n.relativePath === "src/auth/tokenService.ts"));

    const dependentsBySym = await runInProject(["graph", "dependents", "--symbol", "verifyToken"]);
    assert.equal(dependentsBySym.status, 0);
    const dependentsJson = JSON.parse(dependentsBySym.stdout);
    assert.equal(dependentsJson.command, "graph.dependents");
    assert.ok(dependentsJson.data.nodes.some((n) => n.relativePath === "src/routes/loginController.ts"));

    const pathBySym = await runInProject(["graph", "path", "--from", "handleLogin", "--to", "verifyToken", "--depth", "4"]);
    assert.equal(pathBySym.status, 0);
    const pathJson = JSON.parse(pathBySym.stdout);
    assert.equal(pathJson.command, "graph.path");
    assert.equal(pathJson.data.found, true);
    assert.ok(pathJson.data.hopCount >= 1 && pathJson.data.hopCount <= 3);

    // 6. Strict --max-bytes response size budget + explicit omitted reporting + BUDGET_EXCEEDED
    const cappedRes = await runInProject(
      ["context", "build", "--task", "bootstrapApp", "--max-bytes", "900", "--compact"]
    );
    assert.equal(cappedRes.status, 0);
    assert.ok(
      Buffer.byteLength(cappedRes.stdout, "utf8") <= 900,
      `Expected <= 900 bytes, got ${Buffer.byteLength(cappedRes.stdout, "utf8")}`
    );
    const cappedJson = JSON.parse(cappedRes.stdout);
    assert.equal(cappedJson.data.metadata.cliTruncated, true);
    assert.equal(typeof cappedJson.data.metadata.omitted, "object");
    assert.ok(Object.keys(cappedJson.data.metadata.omitted).length > 0);

    const tooSmallRes = await runInProject(
      ["context", "build", "--task", "bootstrapApp", "--max-bytes", "60"]
    );
    assert.equal(tooSmallRes.status, 1);
    assert.equal(JSON.parse(tooSmallRes.stdout).error.code, "BUDGET_EXCEEDED");

    // CWD-independent Skill invocation (root CWD, nested subdir CWD, and arbitrary outside CWD)
    const [claudeSkill] = installSkillForClients({
      projectRoot,
      client: "claude",
      projectId,
      runtimeDir,
    });
    const skillCliPath = path.join(claudeSkill.targetDir, "scripts", "codetraxis.mjs");
    for (const testCwd of [projectRoot, path.join(projectRoot, "src/routes"), tmp]) {
      const cwdRes = await runCli(skillCliPath, ["status", "--compact"], cliEnv, testCwd);
      assert.equal(cwdRes.status, 0, `Expected CWD-independent Skill CLI execution from '${testCwd}'`);
      assert.equal(JSON.parse(cwdRes.stdout).data.projectId, projectId);
    }

    // Wait briefly so watcher settles from installing .claude/skills inside projectRoot
    await new Promise((r) => setTimeout(r, 350));
    await waitForProjectIndexed(lifecycle, projectRoot);

    // 7. Live runtime capture via debugHub (/agent WebSocket) -> runtime network & runtime console
    const netBefore = await runInProject(["runtime", "network"]);
    assert.equal(netBefore.status, 0);
    const netBeforeJson = JSON.parse(netBefore.stdout);
    assert.equal(netBeforeJson.data.agentConnected, false);
    assert.equal(netBeforeJson.data.items.length, 0);

    agentWs = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=${encodeURIComponent(projectId)}&clientId=test-agent`);
    await new Promise((resolve, reject) => {
      agentWs.once("open", resolve);
      agentWs.once("error", reject);
    });

    agentWs.send(JSON.stringify({
      id: "net_1",
      type: "network",
      source: "fetch",
      state: "done",
      method: "POST",
      url: "https://api.example.com/v1/login?token=query_secret_abc123",
      status: 502,
      durationMs: 44,
      requestHeaders: { Authorization: "Bearer super_secret_runtime_token_123" },
      responseBody: "{\"error\":\"bad gateway\"}",
      timestamp: Date.now(),
    }));
    agentWs.send(JSON.stringify({
      id: "log_1",
      type: "console",
      level: "error",
      args: ["Unhandled auth error Bearer runtime_console_secret_999"],
      timestamp: Date.now(),
    }));
    await new Promise((r) => setTimeout(r, 150));

    const netAfter = await runInProject(["runtime", "network", "--status", "5xx", "--method", "POST"]);
    assert.equal(netAfter.status, 0);
    const netAfterJson = JSON.parse(netAfter.stdout);
    assert.equal(netAfterJson.command, "runtime.network");
    assert.equal(netAfterJson.data.agentConnected, true);
    assert.equal(netAfterJson.data.items.length, 1);
    assert.equal(netAfterJson.data.items[0].status, 502);
    assert.ok(!JSON.stringify(netAfterJson).includes("super_secret_runtime_token_123"));
    assert.ok(!JSON.stringify(netAfterJson).includes("query_secret_abc123"));

    const consoleAfter = await runInProject(["runtime", "console", "--level", "error"]);
    assert.equal(consoleAfter.status, 0);
    const consoleJson = JSON.parse(consoleAfter.stdout);
    assert.equal(consoleJson.command, "runtime.console");
    assert.equal(consoleJson.data.agentConnected, true);
    assert.equal(consoleJson.data.items.length, 1);
    assert.ok(!JSON.stringify(consoleJson).includes("runtime_console_secret_999"));

    // Runtime Ring Buffer bounds (250 per-project, 1000 global, cleanup & project isolation)
    clearProjectRuntimeRetention([projectId, "ring-proj-1", "ring-proj-2", "ring-proj-3", "ring-proj-4", "ring-proj-5"]);
    for (const rpid of ["ring-proj-1", "ring-proj-2", "ring-proj-3", "ring-proj-4", "ring-proj-5"]) {
      const wsRing = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=${encodeURIComponent(rpid)}&clientId=ring-tester`);
      await new Promise((resolve, reject) => {
        wsRing.once("open", resolve);
        wsRing.once("error", reject);
      });
      const events = [];
      for (let i = 0; i < 270; i++) {
        events.push({
          id: `${rpid}_ev_${i}`,
          type: "console",
          level: "log",
          args: [`ring ${rpid} #${i} ` + "x".repeat(300)],
          timestamp: Date.now() + i,
        });
      }
      wsRing.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, batchId: "b1", events }));
      await new Promise((r) => setTimeout(r, 90));
      wsRing.close();
    }
    const ringStats = getRuntimeRetentionStats();
    assert.ok(ringStats.totalEvents <= MAX_GLOBAL_RETAINED_EVENTS);
    assert.ok(ringStats.totalBytes <= ringStats.maxGlobalBytes);
    assert.ok(ringStats.maxPerProjectEvents === MAX_RETAINED_RUNTIME_EVENTS);
    clearProjectRuntimeRetention(["ring-proj-1", "ring-proj-2", "ring-proj-3", "ring-proj-4", "ring-proj-5"]);
    assert.equal(getRuntimeRetentionStats().totalEvents, 0);

    // 7b. Active Project Isolation & Multi-Instance Discovery
    const unrelatedDir = path.join(tmp, "unrelated-repo");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    // Global CLI from unrelated directory MUST fail strictly with exit 5
    const wrongCwdRes = await runCli(CLI_ENTRY, ["context", "build", "--task", "leak test"], cliEnv, unrelatedDir);
    assert.equal(wrongCwdRes.status, 5);
    assert.equal(JSON.parse(wrongCwdRes.stdout).error.code, "NO_ACTIVE_PROJECT");

    // Copied Skill inside unrelated directory MUST ALSO fail strictly with exit 5
    const copiedSkillDir = path.join(unrelatedDir, ".claude", "skills", "codetraxis");
    fs.cpSync(claudeSkill.targetDir, copiedSkillDir, { recursive: true });
    const copiedSkillCli = path.join(copiedSkillDir, "scripts", "codetraxis.mjs");
    const copiedSkillRes = await runCli(copiedSkillCli, ["status"], cliEnv, unrelatedDir);
    assert.equal(copiedSkillRes.status, 5);
    assert.equal(JSON.parse(copiedSkillRes.stdout).error.code, "PROJECT_NOT_REGISTERED");

    // Copied Skill with projectId stripped (missing projectId) inside unrelated dir MUST ALSO fail strictly
    const unboundCopiedMetaPath = path.join(copiedSkillDir, "metadata.json");
    const copiedMetaObj = JSON.parse(fs.readFileSync(unboundCopiedMetaPath, "utf8"));
    copiedMetaObj.projectId = null;
    fs.writeFileSync(unboundCopiedMetaPath, JSON.stringify(copiedMetaObj, null, 2));
    const unboundCopiedRes = await runCli(copiedSkillCli, ["status"], cliEnv, unrelatedDir);
    assert.equal(unboundCopiedRes.status, 5);
    assert.equal(JSON.parse(unboundCopiedRes.stdout).error.code, "NO_ACTIVE_PROJECT");

    // Multi-instance discovery: Second instance (Port B / Project B) overwrites local-api-active.json,
    // yet running CLI inside projectRoot STILL resolves Instance A (Port A) by project/root match!
    const projectBRoot = path.join(tmp, "project-b");
    fs.mkdirSync(projectBRoot, { recursive: true });
    let activeMockProject = { projectId: "proj_b_isolated", projectName: "project-b" };
    const fakeSrvB = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          apiVersion: 1,
          project: {
            projectId: activeMockProject.projectId,
            projectName: activeMockProject.projectName,
            revision: 1,
            ready: true,
            status: "ready",
            stale: false,
            staleStages: [],
            failedStages: [],
          },
          indexingSnapshot: { overallStatus: "ready" },
          otherRoute: req.url,
        })
      );
    });
    await new Promise((resolve) => fakeSrvB.listen(0, "127.0.0.1", resolve));
    const portB = fakeSrvB.address().port;
    const secB = initializeLocalApiSecurity({
      port: portB,
      writeRuntimeFile: true,
      runtimeDir,
      projects: [{ projectId: "proj_b_isolated", projectName: "project-b", canonicalRoot: projectBRoot }],
    });
    try {
      // local-api-active.json now points to Project B!
      // Running from projectRoot (Instance A) must still resolve to Instance A (projectId)!
      const instanceARes = await runCli(CLI_ENTRY, ["status"], cliEnv, projectRoot);
      assert.equal(instanceARes.status, 0);
      assert.equal(JSON.parse(instanceARes.stdout).data.projectId, projectId);

      // Running from projectBRoot must resolve cleanly to Instance B (proj_b_isolated)!
      const instanceBRes = await runCli(CLI_ENTRY, ["status"], cliEnv, projectBRoot);
      assert.equal(instanceBRes.status, 0);
      assert.equal(JSON.parse(instanceBRes.stdout).data.projectId, "proj_b_isolated");

      // Explicit --project-id allows intentional targeting from neutral dir
      const explicitBRes = await runCli(
        CLI_ENTRY,
        ["status", "--project-id", "proj_b_isolated"],
        cliEnv,
        unrelatedDir
      );
      assert.equal(explicitBRes.status, 0);
      assert.equal(JSON.parse(explicitBRes.stdout).data.projectId, "proj_b_isolated");

      // Stale dead-PID runtime file in runtimeDir MUST NOT break live resolution for projectRoot
      const deadRuntimeFile = path.join(runtimeDir, "local-api-runtime-59999.json");
      fs.writeFileSync(
        deadRuntimeFile,
        JSON.stringify({
          schemaVersion: 1,
          serverInstanceId: "dead-instance",
          pid: 999999,
          port: 59999,
          baseUrl: "http://127.0.0.1:59999/api/skills/v1",
          token: "dead-tok",
          tokenSource: "ephemeral",
          issuedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          projectIds: [projectId],
          projects: [{ projectId, projectName: "app", canonicalRoot: projectRoot }],
        })
      );
      const liveDespiteDeadPid = await runCli(CLI_ENTRY, ["status"], cliEnv, projectRoot);
      assert.equal(liveDespiteDeadPid.status, 0);
      assert.equal(JSON.parse(liveDespiteDeadPid.stdout).data.projectId, projectId);
      fs.unlinkSync(deadRuntimeFile);

      // Ambiguous overlapping workspace resolution (both instances claim projectRoot/src) -> strict exit 5
      updateLocalRuntimeProjects(secB, [
        { projectId: "proj_b_overlap", projectName: "nested-src", canonicalRoot: path.join(projectRoot, "src") },
      ]);
      const ambiguousRes = await runCli(CLI_ENTRY, ["status"], cliEnv, path.join(projectRoot, "src"));
      assert.equal(ambiguousRes.status, 5);
      assert.equal(JSON.parse(ambiguousRes.stdout).error.code, "NO_ACTIVE_PROJECT");

      // Project switching scenario: Instance B switches away from proj_b_isolated to proj_c_switched
      const isolatedSwitchDir = path.join(tmp, "switched-only-runtime");
      fs.mkdirSync(isolatedSwitchDir, { recursive: true });
      activeMockProject = { projectId: "proj_c_switched", projectName: "project-c" };
      const projectCRoot = path.join(tmp, "project-c");
      fs.mkdirSync(projectCRoot, { recursive: true });
      const switchSec = initializeLocalApiSecurity({
        port: portB,
        token: secB.token,
        writeRuntimeFile: true,
        runtimeDir: isolatedSwitchDir,
        projects: [{ projectId: "proj_c_switched", projectName: "project-c", canonicalRoot: projectCRoot }],
      });
      // Old explicit project ID from before switch fails strictly (never returns project-c!)
      const oldProjAfterSwitch = await runCli(
        CLI_ENTRY,
        ["status", "--project-id", "proj_b_isolated"],
        { CODETRAXIS_RUNTIME_DIR: isolatedSwitchDir },
        projectBRoot
      );
      assert.equal(oldProjAfterSwitch.status, 5);
      assert.equal(JSON.parse(oldProjAfterSwitch.stdout).error.code, "PROJECT_NOT_REGISTERED");
      // Running in switched-to projectCRoot works cleanly
      const newProjAfterSwitch = await runCli(
        CLI_ENTRY,
        ["status"],
        { CODETRAXIS_RUNTIME_DIR: isolatedSwitchDir },
        projectCRoot
      );
      assert.equal(newProjAfterSwitch.status, 0);
      assert.equal(JSON.parse(newProjAfterSwitch.stdout).data.projectId, "proj_c_switched");
      void switchSec;
    } finally {
      fs.unlinkSync(secB.runtimeInfoPath);
      await new Promise((resolve) => fakeSrvB.close(resolve));
    }

    // Symlinked runtime metadata file rejected cleanly
    const symRuntimeDir = path.join(tmp, "sym-runtime");
    fs.mkdirSync(symRuntimeDir, { recursive: true });
    try {
      fs.symlinkSync(securityConfig.runtimeInfoPath, path.join(symRuntimeDir, "local-api-active.json"));
      const symRes = await runCli(
        CLI_ENTRY,
        ["status"],
        { CODETRAXIS_RUNTIME_DIR: symRuntimeDir },
        projectRoot
      );
      assert.equal(symRes.status, 3);
      assert.equal(JSON.parse(symRes.stdout).error.code, "INVALID_RUNTIME_METADATA");
    } catch {
      // ignore if symlinks disabled
    }

    // 8. Exit codes: 4 (UNAUTHORIZED), 5 (NO_ACTIVE_PROJECT), 6 (PROJECT_NOT_READY), 7 (QUERY_TIMEOUT)
    const badEnvAuth = await runInProject(["status"], {
      CODETRAXIS_LOCAL_API_URL: `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`,
      CODETRAXIS_LOCAL_API_TOKEN: "wrong-token",
    });
    assert.equal(badEnvAuth.status, 4);
    assert.equal(JSON.parse(badEnvAuth.stdout).error.code, "UNAUTHORIZED");

    const badProject = await runInProject(["status", "--project-id", "missing_proj"]);
    assert.equal(badProject.status, 5);

    lifecycle.pipelineManager.pauseProjectIndexing(projectRoot);
    await lifecycle.pipelineManager.invalidateStage(projectRoot, KNOWLEDGE_INDEX_STAGE_ID, "manual");
    const staleCtx = await runInProject(["context", "build", "--task", "check readiness"]);
    assert.equal(staleCtx.status, 0);
    assert.ok(staleCtx.stderr.includes("stale"));
    lifecycle.pipelineManager.resumeProjectIndexing(projectRoot);

    // Exit code 6 (PROJECT_INDEX_NOT_READY) and 7 (QUERY_TIMEOUT)
    const notReadySrv = http.createServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "PROJECT_INDEX_NOT_READY", message: "Index stages still building." },
        })
      );
    });
    await new Promise((resolve) => notReadySrv.listen(0, "127.0.0.1", resolve));
    const notReadyPort = notReadySrv.address().port;
    const notReadyCli = await runInProject(["context", "build", "--task", "waiting"], {
      CODETRAXIS_LOCAL_API_URL: `http://127.0.0.1:${notReadyPort}${LOCAL_API_PREFIX}`,
      CODETRAXIS_LOCAL_API_TOKEN: "t",
    });
    await new Promise((resolve) => notReadySrv.close(resolve));
    assert.equal(notReadyCli.status, 6);
    assert.equal(JSON.parse(notReadyCli.stdout).error.code, "PROJECT_INDEX_NOT_READY");

    // Timeout exit code 7 against deliberately slow mock server
    const slowSrv = http.createServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        }
      }, 1500);
    });
    await new Promise((resolve) => slowSrv.listen(0, "127.0.0.1", resolve));
    const slowPort = slowSrv.address().port;
    const timeoutRes = await runInProject(["status", "--timeout", "120"], {
      CODETRAXIS_LOCAL_API_URL: `http://127.0.0.1:${slowPort}${LOCAL_API_PREFIX}`,
      CODETRAXIS_LOCAL_API_TOKEN: "t",
    });
    await new Promise((resolve) => slowSrv.close(resolve));
    assert.equal(timeoutRes.status, 7);
    assert.equal(JSON.parse(timeoutRes.stdout).error.code, "QUERY_TIMEOUT");

    console.log(
      `[PASS] Unified CLI commands, isolation, ring buffer caps, strict --max-bytes & exit codes 0..7 (compact context=${compactContextBytes}B)`
    );
  } finally {
    if (agentWs && agentWs.readyState === WebSocket.OPEN) {
      agentWs.close();
    }
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function testAgentIntegrationsApiAndUiFlow() {
  const tmp = makeTempDir("agent-ui");
  const projectRoot = path.join(tmp, "target-project");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Target app entry file for Runtime Debug Agent installation
  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({
      name: "ui-integration-fixture",
      dependencies: { react: "^19.0.0" },
      devDependencies: { vite: "^6.0.0" },
    })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "index.html"),
    "<!doctype html><html><body><script type=\"module\" src=\"/src/main.tsx\"></script></body></html>\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/main.tsx"),
    "import React from 'react';\nconsole.log('boot');\n"
  );
  // Pre-existing user skills in .claude & .agents that must NEVER be overwritten or deleted
  writeFileSyncEnsure(
    path.join(projectRoot, ".claude/skills/user-custom-skill/SKILL.md"),
    "---\nname: user-custom-skill\ndescription: Custom user skill\n---\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md"),
    "---\nname: user-codex-skill\ndescription: Custom codex skill\n---\n"
  );

  process.env.WORKING_DIR = projectRoot;
  const { createAgentRoutes } = require("../server/dist/routes/agent.route");

  const app = express();
  app.use(express.json());
  app.use("/api/agent", createAgentRoutes({ projectId: "test-proj-id", runtimeDir: path.join(tmp, "none") }));
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/api/agent`;

  try {
    // 1. Initial integrations state
    const initialRes = await fetch(`${baseUrl}/integrations`);
    assert.equal(initialRes.status, 200);
    const initialBody = await initialRes.json();
    assert.equal(initialBody.runtimeAgent.installed, false);
    assert.equal(initialBody.skills.clients.length, 5);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "claude").parentDetected, true);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "codex").parentDetected, true);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "claude").installed, false);

    // 2. Install AI Agent Skills for Codex & Claude Code independently (Runtime Agent remains uninstalled)
    const installSkillsRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "claude"] }),
    });
    assert.equal(installSkillsRes.status, 200);
    const installSkillsBody = await installSkillsRes.json();
    assert.equal(installSkillsBody.success, true);
    assert.equal(
      installSkillsBody.installed.every((r) => r.verification && r.verification.discoverable === true),
      true
    );
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/scripts/codetraxis.mjs")));

    // 3. Re-install idempotency without duplicating or harming sibling custom skills
    const reinstallRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "claude"] }),
    });
    assert.equal(reinstallRes.status, 200);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/user-custom-skill/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md")));

    // 4. Independent Runtime Debug Agent install + uninstall leaves AI Skills intact
    const rtInstallRes = await fetch(`${baseUrl}/install`, { method: "POST" });
    assert.equal(rtInstallRes.status, 200);
    const rtInstallBody = await rtInstallRes.json();
    assert.equal(rtInstallBody.success, true, rtInstallBody.error || JSON.stringify(rtInstallBody));
    assert.ok(
      rtInstallBody.agentFile && fs.existsSync(rtInstallBody.agentFile),
      `Expected agentFile to exist: ${rtInstallBody.agentFile}`
    );

    const midState = await (await fetch(`${baseUrl}/integrations`)).json();
    assert.equal(midState.runtimeAgent.installed, true);
    assert.equal(midState.skills.clients.find((c) => c.client === "claude").installed, true);

    const rtUninstallRes = await fetch(`${baseUrl}/uninstall`, { method: "DELETE" });
    assert.equal(rtUninstallRes.status, 200);
    assert.equal(fs.existsSync(path.join(projectRoot, "src/codetraxisAgent")), false);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));

    // 5. Modify Claude SKILL.md -> HTTP DELETE must return requiresConfirmation, then preserveModified succeeds
    fs.appendFileSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md"), "\n# Team tweak\n");
    const conflictDelRes = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["claude"] }),
    });
    assert.equal(conflictDelRes.status, 200);
    const conflictBody = await conflictDelRes.json();
    assert.equal(conflictBody.success, false);
    assert.equal(conflictBody.requiresConfirmation, true);

    const preserveDelRes = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["claude"], preserveModified: true }),
    });
    assert.equal(preserveDelRes.status, 200);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));
    assert.equal(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/scripts/codetraxis.mjs")), false);

    // 6. Shared ownership over HTTP API (codex + antigravity sharing .agents/skills/codetraxis)
    const addAntigravityRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"] }),
    });
    assert.equal(addAntigravityRes.status, 200);
    // Remove ONLY codex -> files MUST remain intact for antigravity
    fs.appendFileSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md"), "\n# Shared note\n");
    const codexOnlyDel = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex"] }),
    });
    assert.equal(codexOnlyDel.status, 200);
    const codexOnlyDelBody = await codexOnlyDel.json();
    assert.equal(codexOnlyDelBody.success, true);
    assert.equal(codexOnlyDelBody.uninstalled[0].action, "dereferenced");
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md")));

    // Re-add codex with force, then remove last owner antigravity -> force needed because modified
    await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"], force: true }),
    });
    const cleanBothDel = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"] }),
    });
    assert.equal(cleanBothDel.status, 200);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis")), false);
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md")));

    // 7. Reject symlinks even with force:true & reject invalid client IDs cleanly
    const kiroSymTarget = path.join(projectRoot, ".kiro/skills/codetraxis/SKILL.md");
    fs.mkdirSync(path.dirname(kiroSymTarget), { recursive: true });
    try {
      fs.symlinkSync(path.join(outsideDir, "host-secret.txt"), kiroSymTarget);
      const forcedSymInstall = await fetch(`${baseUrl}/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clients: ["kiro"], force: true }),
      });
      const forcedSymBody = await forcedSymInstall.json();
      assert.equal(forcedSymBody.success, false);
      assert.match(forcedSymBody.error, /symbolic link|Symlink|symlink/i);
    } catch {
      // ignore if symlinks restricted
    }

    const badClientRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["../../evil"] }),
    });
    assert.equal(badClientRes.status, 400);

    console.log("[PASS] Agent integrations HTTP API, independent runtime/skills & safety rules");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSafe(tmp);
  }
}

async function testSkillProjectConnectionLifecycle() {
  const tmp = makeTempDir("proj-conn");
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");
  const projARoot = path.join(tmp, "proj-a");
  const projBRoot = path.join(tmp, "proj-b");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projARoot, { recursive: true });
  fs.mkdirSync(projBRoot, { recursive: true });

  writeFileSyncEnsure(
    path.join(projARoot, "package.json"),
    JSON.stringify({ name: "proj-a", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0" } })
  );
  writeFileSyncEnsure(
    path.join(projARoot, "index.html"),
    "<!doctype html><html><body><script type=\"module\" src=\"/src/main.tsx\"></script></body></html>\n"
  );
  writeFileSyncEnsure(
    path.join(projARoot, "src/main.tsx"),
    "export function bootAuthA() { return 'alpha_auth'; }\n"
  );
  writeFileSyncEnsure(
    path.join(projBRoot, "package.json"),
    JSON.stringify({ name: "proj-b", dependencies: { react: "^19.0.0" } })
  );
  writeFileSyncEnsure(
    path.join(projBRoot, "src/main.tsx"),
    "export function bootBetaB() { return 'beta_secret_proj_b'; }\n"
  );

  const { createAgentRoutes } = require("../server/dist/routes/agent.route");

  // Phase 1 Server Start: ephemeral PROJECT_ID = "581cb9227983627b"
  const lc1 = new ProjectLifecycleController();
  const ephemeral1 = "581cb9227983627b";
  const m1 = await lc1.openProject(projARoot, undefined, { dataDir, projectId: ephemeral1 });
  await m1.startupPromise;
  const st1 = await waitForProjectIndexed(lc1, projARoot);
  const canonicalProjAId = st1.projectId;
  assert.equal(canonicalProjAId.length, 32);
  assert.notEqual(canonicalProjAId, ephemeral1);

  const app1 = express();
  app1.use(express.json());
  const srv1 = http.createServer(app1);
  await new Promise((resolve) => srv1.listen(0, "127.0.0.1", resolve));
  const port1 = srv1.address().port;
  const sec1 = initializeLocalApiSecurity({
    port: port1,
    writeRuntimeFile: true,
    runtimeDir,
    projects: [{ projectId: canonicalProjAId, projectName: "proj-a", canonicalRoot: m1.canonicalRoot }],
  });
  const skillsHandle1 = createSkillsHttpRouter({ lifecycle: lc1, securityConfig: sec1 });
  app1.use(LOCAL_API_PREFIX, skillsHandle1.router);
  process.env.WORKING_DIR = projARoot;
  app1.use(
    "/api/agent",
    createAgentRoutes({ projectId: ephemeral1, runtimeDir, lifecycle: lc1 })
  );

  const antigravityCli = path.join(projARoot, ".agents/skills/codetraxis/scripts/codetraxis.mjs");
  const metaPath = path.join(projARoot, ".agents/skills/codetraxis/metadata.json");
  const skillMdPath = path.join(projARoot, ".agents/skills/codetraxis/SKILL.md");

  try {
    // A. Fresh UI/HTTP install binds canonical 32-hex projectId (never ephemeral 16-hex)
    const instRes = await fetch(`http://127.0.0.1:${port1}/api/agent/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"] }),
    });
    assert.equal(instRes.status, 200);
    const instBody = await instRes.json();
    assert.equal(instBody.success, true);

    const freshMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(freshMeta.projectId, canonicalProjAId);
    assert.deepEqual(freshMeta.installedForClients.sort(), ["antigravity", "codex"]);

    // Runtime agent still installs independently using ephemeral ID
    const rtRes = await fetch(`http://127.0.0.1:${port1}/api/agent/install`, { method: "POST" });
    assert.equal((await rtRes.json()).success, true);

    const freshStatus = await runCli(antigravityCli, ["status"], { CODETRAXIS_RUNTIME_DIR: runtimeDir }, projARoot);
    assert.equal(freshStatus.status, 0);
    assert.equal(JSON.parse(freshStatus.stdout).data.projectId, canonicalProjAId);

    // B & H. Exact Antigravity stale metadata reproduction (metadata.projectId = "581cb9227983627b")
    // + user modification in SKILL.md -> must recover dynamically WITHOUT manual reinstall or overwriting files!
    const customUserBanner = "\n<!-- custom user instruction preserved -->\n";
    fs.appendFileSync(skillMdPath, customUserBanner);
    const skillBefore = fs.readFileSync(skillMdPath, "utf8");

    const staleMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    staleMeta.projectId = "581cb9227983627b";
    fs.writeFileSync(metaPath, JSON.stringify(staleMeta, null, 2));

    const recoveredStatus = await runCli(
      antigravityCli,
      ["status"],
      { CODETRAXIS_RUNTIME_DIR: runtimeDir },
      projARoot
    );
    assert.equal(recoveredStatus.status, 0);
    assert.equal(JSON.parse(recoveredStatus.stdout).data.projectId, canonicalProjAId);

    const recoveredContext = await runCli(
      antigravityCli,
      ["context", "build", "--task", "bootAuthA", "--compact"],
      { CODETRAXIS_RUNTIME_DIR: runtimeDir },
      projARoot
    );
    assert.equal(recoveredContext.status, 0);
    assert.equal(JSON.parse(recoveredContext.stdout).data.projectId, canonicalProjAId);
    assert.equal(fs.readFileSync(skillMdPath, "utf8"), skillBefore);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(metaPath, "utf8")).installedForClients.sort(),
      ["antigravity", "codex"]
    );
  } finally {
    await skillsHandle1.close();
    await m1.close().catch(() => {});
    await lc1.shutdown().catch(() => {});
    await new Promise((resolve) => srv1.close(resolve));
  }

  // C & D. CodeTraxis full server restart on a NEW port + NEW ephemeral PROJECT_ID, PLUS simultaneous Instance B for proj-b
  const lc2 = new ProjectLifecycleController();
  const ephemeral2 = "99aabbccddeeff00";
  const m2a = await lc2.openProject(projARoot, undefined, { dataDir, projectId: ephemeral2 });
  await m2a.startupPromise;
  const st2a = await waitForProjectIndexed(lc2, projARoot);

  // Use a separate IndexPipelineManager + storage for proj-b (avoids global watcher singleton closing m2a in-process)
  const { IndexPipelineManager } = require("../server/dist/utils/indexer");
  const pm2b = new IndexPipelineManager({ dataDir });
  const {
    createProjectDiscoveryStage,
    createFileClassificationStage,
    createSourceParsingStage,
    createSymbolIndexStage,
    createDependencyIndexStage,
    createProjectGraphStage,
    createKnowledgeIndexStage,
  } = require("../server/dist/utils/indexer");
  pm2b.registerStages([
    createProjectDiscoveryStage(),
    createFileClassificationStage(),
    createSourceParsingStage(),
    createSymbolIndexStage(),
    createDependencyIndexStage(),
    createProjectGraphStage(),
    createKnowledgeIndexStage(),
  ]);
  const st2b = await pm2b.startProjectIndexing(projBRoot, {
    dataDir,
    runtimeProjectId: "1122334455667788",
    autoSchedule: true,
  });
  await pm2b.waitForProjectIdle(st2b.canonicalRoot, 15000);
  const lc2b = {
    pipelineManager: pm2b,
    listOpenProjects: () => [
      {
        projectRoot: projBRoot,
        canonicalRoot: st2b.canonicalRoot,
        projectName: "proj-b",
        projectId: st2b.projectId,
        runtimeProjectId: st2b.runtimeProjectId,
      },
    ],
    getProjectGraph: (root) => lc2.getProjectGraph(root),
    getKnowledgeService: (root) => lc2.getKnowledgeService(root),
    onProjectClosed: () => () => {},
  };

  const app2 = express();
  const srv2 = http.createServer(app2);
  await new Promise((resolve) => srv2.listen(0, "127.0.0.1", resolve));
  const port2 = srv2.address().port;
  assert.notEqual(port2, port1);

  const app2b = express();
  const srv2b = http.createServer(app2b);
  await new Promise((resolve) => srv2b.listen(0, "127.0.0.1", resolve));
  const port2b = srv2b.address().port;

  const sec2 = initializeLocalApiSecurity({
    port: port2,
    writeRuntimeFile: true,
    runtimeDir,
    projects: [
      { projectId: st2a.projectId, projectName: "proj-a", canonicalRoot: m2a.canonicalRoot },
    ],
  });
  const sec2b = initializeLocalApiSecurity({
    port: port2b,
    writeRuntimeFile: true,
    runtimeDir,
    projects: [
      { projectId: st2b.projectId, projectName: "proj-b", canonicalRoot: st2b.canonicalRoot },
    ],
  });
  const skillsHandle2 = createSkillsHttpRouter({ lifecycle: lc2, securityConfig: sec2 });
  const skillsHandle2b = createSkillsHttpRouter({ lifecycle: lc2b, securityConfig: sec2b });
  app2.use(LOCAL_API_PREFIX, skillsHandle2.router);
  app2b.use(LOCAL_API_PREFIX, skillsHandle2b.router);

  try {
    // Already-installed Antigravity Skill (even with stale "581cb9227983627b"!) connects after server restart
    const afterRestartRes = await runCli(
      antigravityCli,
      ["context", "build", "--task", "bootAuthA", "--compact"],
      { CODETRAXIS_RUNTIME_DIR: runtimeDir },
      projARoot
    );
    assert.equal(afterRestartRes.status, 0);
    const afterRestartJson = JSON.parse(afterRestartRes.stdout);
    assert.equal(afterRestartJson.data.projectId, st2a.projectId);
    assert.ok(!JSON.stringify(afterRestartJson).includes("beta_secret_proj_b"));

    // D & E. Separate Skill in proj-b connects ONLY to proj-b (never sees proj-a)
    const [bSkill] = installSkillForClients({
      projectRoot: projBRoot,
      client: "antigravity",
      projectId: st2b.projectId,
      runtimeDir,
    });
    const bCli = path.join(bSkill.targetDir, "scripts/codetraxis.mjs");
    const bRes = await runCli(
      bCli,
      ["context", "build", "--task", "bootBetaB", "--compact"],
      { CODETRAXIS_RUNTIME_DIR: runtimeDir },
      projBRoot
    );
    assert.equal(bRes.status, 0);
    const bJson = JSON.parse(bRes.stdout);
    assert.equal(bJson.data.projectId, st2b.projectId);
    assert.ok(!JSON.stringify(bJson).includes("alpha_auth"));

    // E & F. Copied Skill in unrelated directory fails closed cleanly & refuses data
    const unregRoot = path.join(tmp, "unregistered-proj");
    fs.mkdirSync(unregRoot, { recursive: true });
    const copiedDir = path.join(unregRoot, ".agents/skills/codetraxis");
    fs.cpSync(path.join(projARoot, ".agents/skills/codetraxis"), copiedDir, { recursive: true });
    const copiedCli = path.join(copiedDir, "scripts/codetraxis.mjs");
    const unregRes = await runCli(copiedCli, ["status"], { CODETRAXIS_RUNTIME_DIR: runtimeDir }, unregRoot);
    assert.equal(unregRes.status, 5);
    assert.equal(JSON.parse(unregRes.stdout).error.code, "PROJECT_NOT_REGISTERED");

    // G. Invalid token rejected even when pointing directly at restart server URL
    const unauthRestartRes = await runCli(
      antigravityCli,
      ["status"],
      {
        CODETRAXIS_LOCAL_API_URL: `http://127.0.0.1:${port2}${LOCAL_API_PREFIX}`,
        CODETRAXIS_LOCAL_API_TOKEN: "tampered-token",
      },
      projARoot
    );
    assert.equal(unauthRestartRes.status, 4);
    assert.equal(JSON.parse(unauthRestartRes.stdout).error.code, "UNAUTHORIZED");

    console.log("[PASS] Skill project connection lifecycle (A-H: canonical bind, stale 581cb9227983627b recovery, restart, isolation & integrity)");
  } finally {
    await skillsHandle2b.close();
    await skillsHandle2.close();
    await pm2b.shutdownPipeline().catch(() => {});
    await m2a.close().catch(() => {});
    await lc2.shutdown().catch(() => {});
    await new Promise((resolve) => srv2b.close(resolve));
    await new Promise((resolve) => srv2.close(resolve));
    rmSafe(tmp);
  }
}

async function main() {
  console.log("=== Unified Agent CLI & Add/Remove Integration Test Suite ===");
  await testUnifiedCliAndRuntimeCapture();
  await testAgentIntegrationsApiAndUiFlow();
  await testSkillProjectConnectionLifecycle();
  console.log("=== ALL UNIFIED AGENT CLI & INTEGRATION TESTS PASSED ===");
}

main().catch((err) => {
  console.error("Unified Agent CLI tests failed:", err);
  process.exit(1);
});
