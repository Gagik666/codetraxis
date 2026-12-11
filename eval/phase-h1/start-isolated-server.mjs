#!/usr/bin/env node
"use strict";

/**
 * CodeTraxis — Phase H.1.1 Isolated Disposable Server Runner
 *
 * Loads ONLY the specified isolated server/dist build, indexes ONLY the specified
 * workspace into an isolated disposable dataDir (never touching ~/.codetraxis,
 * production indexes, or production server/dist), enables read-only tokenless
 * /api/navigation/v1 strictly for that workspace's projectId, and binds strictly
 * to 127.0.0.1:<port>.
 *
 * Usage:
 *   NODE_PATH=... node eval/phase-h1/start-isolated-server.mjs \
 *     --dist /tmp/ct-h1-builds/h11 \
 *     --workspace /tmp/ct-h11-retest.XXXX/session-b-workspace \
 *     --data-dir /tmp/ct-h11-retest.XXXX/ct-data \
 *     --port 3444 \
 *     --ready-file /tmp/ct-h11-retest.XXXX/server-ready.json
 */

import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const distDir = path.resolve(getArg("--dist", "/tmp/ct-h1-builds/h11"));
const workspace = path.resolve(getArg("--workspace", ""));
const dataDir = path.resolve(getArg("--data-dir", ""));
const port = Number(getArg("--port", "3444"));
const readyFile = getArg("--ready-file", "");

if (!workspace || !dataDir) {
  console.error("Missing required --workspace and --data-dir arguments.");
  process.exit(2);
}

const express = require("express");
const core = require(path.join(distDir, "native/codetraxisCore"));
const { ProjectLifecycleController } = require(path.join(distDir, "utils/indexer/projectLifecycle"));
const {
  REFERENCE_EXTRACTOR_VERSION,
  REFERENCE_INDEX_STAGE_VERSION,
  REFERENCE_INDEX_STAGE_ID,
} = require(path.join(distDir, "utils/indexer/stages/referenceIndexStage"));
const {
  LOCAL_NAVIGATION_PREFIX,
  SKILL_TEMPLATE_VERSION,
  LocalNavigationAccess,
  initializeLocalApiSecurity,
  createSkillsHttpRouter,
} = require(path.join(distDir, "skills"));

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  const runtimeDir = path.join(dataDir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  const startedAt = Date.now();
  const lifecycle = new ProjectLifecycleController({ dataDir, watch: false });
  const handle = await lifecycle.openProject(workspace, undefined, { dataDir, watch: false });
  await handle.startupPromise;
  await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 180_000);
  const indexDurationMs = Date.now() - startedAt;

  const pipelineStatus = lifecycle.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot);
  const projectId = pipelineStatus.projectId;
  const stats = await core.getStorageStats(handle.canonicalRoot);
  const refStage = await core.getStageState(handle.canonicalRoot, REFERENCE_INDEX_STAGE_ID);
  const refFiles = await core.listReferenceIndexFiles(handle.canonicalRoot);
  const extractorVersions = [...new Set(refFiles.map((f) => f.extractorVersion))];
  const resolverVersions = [...new Set(refFiles.map((f) => f.resolverVersion))];

  const securityConfig = initializeLocalApiSecurity({ runtimeDir });
  const localNavigation = new LocalNavigationAccess();
  localNavigation.enable(projectId);

  const skillsHandle = createSkillsHttpRouter({
    lifecycle,
    securityConfig,
    localNavigation,
  });

  const app = express();
  app.disable("x-powered-by");
  app.use(LOCAL_NAVIGATION_PREFIX, skillsHandle.router);
  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Endpoint not exposed on isolated H.1.1 retest server.", retryable: false } });
  });

  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const boundPort = server.address().port;

  const readyInfo = {
    status: "ready",
    startedAt: new Date().toISOString(),
    pid: process.pid,
    distDir,
    workspace: handle.canonicalRoot,
    dataDir,
    listenUrl: `http://127.0.0.1:${boundPort}${LOCAL_NAVIGATION_PREFIX}`,
    port: boundPort,
    projectId,
    skillTemplateVersion: SKILL_TEMPLATE_VERSION,
    indexDurationMs,
    indexRevision: pipelineStatus.currentRevision,
    stages: Object.fromEntries(
      Object.entries(pipelineStatus.stages).map(([k, v]) => [
        k,
        { status: v.status, stageVersion: v.stageVersion, outputRevision: v.outputRevision },
      ])
    ),
    referenceIndexVerification: {
      expectedExtractorVersion: REFERENCE_EXTRACTOR_VERSION,
      expectedStageVersion: REFERENCE_INDEX_STAGE_VERSION,
      actualStageVersion: refStage?.stageVersion ?? null,
      indexedReferenceFiles: refFiles.length,
      observedExtractorVersions: extractorVersions,
      observedResolverVersions: resolverVersions,
    },
    storageStats: {
      fileCount: stats.fileCount,
      symbolCount: stats.symbolCount,
      dependencyCount: stats.dependencyCount,
      knowledgeUnitCount: stats.knowledgeUnitCount,
    },
  };

  if (readyFile) {
    fs.writeFileSync(readyFile, JSON.stringify(readyInfo, null, 2) + "\n", "utf8");
  }
  console.log(JSON.stringify(readyInfo, null, 2));

  const shutdown = async () => {
    server.close();
    await skillsHandle.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
