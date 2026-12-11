#!/usr/bin/env node

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer");
const { ProjectQueryService } = require("../server/dist/skills");

async function main() {
  assert.equal(core.isCoreAvailable(), true, "Rust core required");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ct-index-consistency-"));
  const projectRoot = path.join(sandbox, "project");
  const dataDir = path.join(sandbox, "data");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(projectRoot, "src", "service.ts"),
    "export function getValue() { return 1; }\n",
    "utf8"
  );

  const lifecycle = new ProjectLifecycleController({ dataDir });
  try {
    const handle = await lifecycle.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);

    const knowledge = lifecycle.getKnowledgeService(handle.canonicalRoot);
    const service = new ProjectQueryService(lifecycle);

    async function expectConcurrentKnowledgeReadRejected(methodName, invoke) {
      const original = knowledge[methodName].bind(knowledge);
      let notify;
      const reached = new Promise((resolve) => { notify = resolve; });
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      knowledge[methodName] = async (...args) => {
        const result = await original(...args);
        notify();
        await released;
        return result;
      };
      const pendingRead = invoke(service);
      await reached;
      const status = lifecycle.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot);
      await lifecycle.pipelineManager.invalidateFromChange(
        handle.canonicalRoot,
        [{ kind: "change", path: "src/service.ts", isDir: false }],
        { revision: status.currentRevision + 1, autoSchedule: true }
      );
      release();
      await assert.rejects(
        pendingRead,
        (error) => error?.code === "PROJECT_INDEX_NOT_READY",
        `${methodName} must reject evidence spanning an invalidation`
      );
      knowledge[methodName] = original;
      await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    }

    await expectConcurrentKnowledgeReadRejected("searchProjectKnowledge", (queryService) =>
      queryService.searchKnowledge({ query: "getValue", limit: 10 })
    );
    await expectConcurrentKnowledgeReadRejected("getProjectOverview", (queryService) =>
      queryService.getOverview({ maxTokens: 1000 })
    );

    const originalBuild = knowledge.buildProjectContext.bind(knowledge);
    let notifyAssembly;
    const assemblyReached = new Promise((resolve) => {
      notifyAssembly = resolve;
    });
    let releaseAssembly;
    const assemblyRelease = new Promise((resolve) => {
      releaseAssembly = resolve;
    });

    knowledge.buildProjectContext = async (...args) => {
      const pack = await originalBuild(...args);
      notifyAssembly();
      await assemblyRelease;
      return pack;
    };

    const pending = service.buildContext({
      query: "Find getValue and its dependencies",
      maxTokens: 1200,
    });
    await assemblyReached;

    const before = lifecycle.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot);
    await lifecycle.pipelineManager.invalidateFromChange(
      handle.canonicalRoot,
      [{ kind: "change", path: "src/service.ts", isDir: false }],
      { revision: before.currentRevision + 1, autoSchedule: false }
    );
    releaseAssembly();

    await assert.rejects(
      pending,
      (error) =>
        error?.code === "PROJECT_INDEX_NOT_READY" &&
        /not ready|changed while ContextPack/.test(error.message),
      "A ContextPack spanning an invalidation must be rejected explicitly"
    );

    await assert.rejects(
      service.buildContext({ query: "Find getValue", maxTokens: 1200 }),
      (error) => error?.code === "PROJECT_INDEX_NOT_READY",
      "Stale index stages must not be accepted because an older output revision exists"
    );

    await handle.close();
    console.log("PASS: Knowledge search, overview, and ContextPack reject concurrent/stale generations");
  } finally {
    await lifecycle.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
