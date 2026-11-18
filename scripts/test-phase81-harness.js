/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const express = require("express");

const execFileAsync = promisify(execFile);

const {
  ProjectLifecycleController,
  KNOWLEDGE_INDEX_STAGE_ID,
} = require("../server/dist/utils/indexer");
const {
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
  installSkillForClients,
  uninstallSkillForClients,
  LOCAL_API_PREFIX,
} = require("../server/dist/skills");
const { scoreSingleTrial, evaluateRunDataset } = require("../eval/phase81/score-evaluation");

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function waitForIndexed(lifecycle, projectRoot, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot);
      if (st.stages[KNOWLEDGE_INDEX_STAGE_ID]?.status === "completed") return st;
    } catch {
      // initializing
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("Timed out indexing Phase 8.1 benchmark workspace");
}

async function runQueryScript(scriptPath, args, envExtra) {
  const { stdout } = await execFileAsync("node", [scriptPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envExtra },
  });
  return JSON.parse(stdout);
}

async function verifyGroundTruthViaInstalledSkill() {
  const workspaceRoot = path.resolve(__dirname, "../eval/phase81/benchmark-workspace");
  const groundTruth = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../eval/phase81/tasks-and-ground-truth.json"), "utf8")
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-p81-skill-"));
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(workspaceRoot, undefined, { dataDir });
  await managed.startupPromise;
  const pipelineStatus = await waitForIndexed(lifecycle, workspaceRoot);

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [pipelineStatus.projectId],
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);

  const installDir = installSkillForClients({
    projectRoot: workspaceRoot,
    client: "cursor",
    projectId: pipelineStatus.projectId,
    force: true,
  })[0].targetDir;
  const scriptPath = path.join(installDir, "scripts", "codetraxis.mjs");

  try {
    const envExtra = { CODETRAXIS_RUNTIME_DIR: runtimeDir };
    const statusEnv = await runQueryScript(scriptPath, ["status"], envExtra);
    assert.equal(statusEnv.success, true);
    const status = statusEnv.data;
    assert.equal(status.activeProject.ready, true);
    assert.ok(status.storage.fileCount >= 18);

    // Verify all expected files, symbols, and dependency edges in tasks-and-ground-truth.json
    for (const task of groundTruth.tasks) {
      for (const rel of task.expectedFiles) {
        const resEnv = await runQueryScript(
          scriptPath,
          ["file", "context", "--path", rel, "--max-tokens", "1200"],
          envExtra
        );
        assert.equal(resEnv.success, true);
        assert.equal(resEnv.data.file.relativePath, rel, `Expected indexed file '${rel}' for ${task.id}`);
      }
      for (const sym of task.expectedSymbols) {
        const symEnv = await runQueryScript(
          scriptPath,
          ["symbols", "find", sym, "--exact"],
          envExtra
        );
        assert.equal(symEnv.success, true);
        assert.ok(symEnv.data.totalMatched >= 1, `Expected indexed symbol '${sym}' for ${task.id}`);
      }
      for (const edge of task.expectedDependencies || []) {
        const depsEnv = await runQueryScript(
          scriptPath,
          ["graph", "dependencies", "--path", edge.from],
          envExtra
        );
        assert.equal(depsEnv.success, true);
        const targetNode = depsEnv.data.nodes.find((n) => n.relativePath === edge.to);
        const foundEdge = Boolean(
          targetNode &&
            depsEnv.data.edges.some(
              (e) =>
                e.toNodeId === targetNode.nodeId &&
                (e.edgeType === "imports_module" || e.edgeType === "reexports_module")
            )
        );
        assert.ok(foundEdge, `Expected dependency edge '${edge.from}' -> '${edge.to}' for ${task.id}`);
      }
    }

    // Verify .env secret rejection through Skill query CLI
    await assert.rejects(() =>
      runQueryScript(scriptPath, ["file", "context", "--path", ".env"], envExtra)
    );
    console.log("[PASS] Ground-truth index parity via installed CodeTraxis Skill CLI");
  } finally {
    uninstallSkillForClients({ projectRoot: workspaceRoot, client: "cursor" });
    try {
      fs.rmdirSync(path.join(workspaceRoot, ".cursor", "skills"));
      fs.rmdirSync(path.join(workspaceRoot, ".cursor"));
    } catch {
      // ignore if user-owned files present
    }
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

function verifyScorerLogic() {
  const groundTruthSpec = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../eval/phase81/tasks-and-ground-truth.json"), "utf8")
  );
  const modelsCatalog = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../eval/phase81/models.catalog.json"), "utf8")
  );

  const unitTrials = [
    {
      trialId: "u-base-1",
      provider: "OpenAI",
      modelId: "gpt-6-astra",
      condition: "baseline",
      taskId: "task2_auth_discovery",
      repeatIndex: 1,
      citedFiles: groundTruthSpec.tasks[1].expectedFiles,
      citedSymbols: groundTruthSpec.tasks[1].expectedSymbols,
      citedDependencies: groundTruthSpec.tasks[1].expectedDependencies,
      citedLineRanges: groundTruthSpec.tasks[1].expectedLineRanges,
      usage: { inputTokens: 12000, cachedInputTokens: 2000, outputTokens: 800 },
    },
    {
      trialId: "u-asst-1",
      provider: "OpenAI",
      modelId: "gpt-6-astra",
      condition: "assisted",
      taskId: "task2_auth_discovery",
      repeatIndex: 1,
      citedFiles: groundTruthSpec.tasks[1].expectedFiles,
      citedSymbols: groundTruthSpec.tasks[1].expectedSymbols,
      citedDependencies: groundTruthSpec.tasks[1].expectedDependencies,
      citedLineRanges: groundTruthSpec.tasks[1].expectedLineRanges,
      skillQueryCommands: ["status", "symbol", "context"],
      usage: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 800 },
    },
    {
      trialId: "u-missing-usage",
      provider: "Google",
      modelId: "gemini-4-carbon",
      condition: "assisted",
      taskId: "task1_project_understanding",
      repeatIndex: 1,
      citedFiles: [".env"],
      citedSymbols: [],
      citedDependencies: [],
      citedLineRanges: {},
      usage: {},
    },
  ];

  const scoredMissing = scoreSingleTrial(unitTrials[2], groundTruthSpec, modelsCatalog);
  assert.equal(scoredMissing.usage.inputTokens, null);
  assert.equal(scoredMissing.usage.estimatedCostUsd, null);
  assert.deepEqual(scoredMissing.metrics.leakedForbiddenFiles, [".env"]);

  const datasetSummary = evaluateRunDataset({
    trials: unitTrials.slice(0, 2),
    groundTruthSpec,
    modelsCatalog,
  });
  assert.equal(datasetSummary.comparisons.length, 1);
  assert.equal(datasetSummary.comparisons[0].tokenReductionPercent, 75);
  assert.equal(datasetSummary.comparisons[0].baselineCompositeMean, 1);
  assert.equal(datasetSummary.comparisons[0].assistedCompositeMean, 1);
  assert.equal(datasetSummary.comparisons[0].skillAdoptionRate, 1);
  assert.equal(datasetSummary.comparisons[0].meetsMinThreeTrials, false);
  console.log("[PASS] Phase 8.1 Skill rubric scorer & null preservation");
}

async function main() {
  console.log("=== Phase 8.1 Skill-Based Harness & Ground-Truth Verification ===");
  await verifyGroundTruthViaInstalledSkill();
  verifyScorerLogic();
  console.log("=== ALL PHASE 8.1 SKILL HARNESS VERIFICATIONS PASSED ===");
}

main().catch((err) => {
  console.error("Phase 8.1 verification failed:", err);
  process.exit(1);
});
