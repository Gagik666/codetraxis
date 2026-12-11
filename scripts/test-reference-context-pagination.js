/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const serverDist = path.resolve(process.env.CODETRAXIS_SERVER_DIST || path.join(__dirname, "..", "server", "dist"));
const core = require(path.join(serverDist, "native/codetraxisCore"));
const { ProjectLifecycleController } = require(path.join(serverDist, "utils/indexer"));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-ref-context-pages-"));
  const projectRoot = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const count = 1001;
  const names = Array.from({ length: count }, (_, index) => `target${String(index).padStart(4, "0")}`);
  fs.writeFileSync(
    path.join(projectRoot, "src/targets.ts"),
    `${names.map((name) => `export function ${name}() { return ${JSON.stringify(name)}; }`).join("\n")}\n`
  );
  fs.writeFileSync(
    path.join(projectRoot, "src/caller.ts"),
    `import { ${names.join(", ")} } from "./targets";\n` +
      `export function callAll() { return [${names.map((name) => `${name}()`).join(", ")}]; }\n`
  );

  const controller = new ProjectLifecycleController({ dataDir });
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    let status;
    try {
      status = await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    } catch (error) {
      console.error(
        "REFERENCE_PAGINATION_STAGE_DIAGNOSTICS",
        JSON.stringify(controller.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot), null, 2)
      );
      throw error;
    }
    assert.ok(Object.values(status.stages).every((stage) => stage.status === "completed"));
    const graphStats = await core.getGraphStats(handle.canonicalRoot);
    assert.equal(
      graphStats.importsSymbolEdgeCount,
      count,
      "Graph stats must count each proven symbol import once without quadratic fallback projection"
    );
    const caller = await core.getFileByPath(handle.canonicalRoot, "src/caller.ts");
    const lastTarget = (await core.findSymbolsByName(handle.canonicalRoot, {
      name: names[count - 1],
      exact: true,
      limit: 10,
    }))[0];
    assert.ok(lastTarget);
    const service = controller.getKnowledgeService(projectRoot);

    process.env.CODETRAXIS_EXP_PERSISTENT_REFS = "1";
    service.clearCaches();
    const persistent = await service.getOrBuildInMemoryRefIndex("pagination-persistent");
    const persistentRefs = persistent.outByFileId.get(caller.fileId) ?? [];
    assert.equal(persistentRefs.length, count);
    assert.ok(persistentRefs.some((reference) => reference.targetSymbolId === lastTarget.symbolId));

    process.env.CODETRAXIS_EXP_PERSISTENT_REFS = "0";
    service.clearCaches();
    const fallback = await service.getOrBuildInMemoryRefIndex("pagination-fallback");
    const fallbackRefs = fallback.outByFileId.get(caller.fileId) ?? [];
    assert.equal(fallbackRefs.length, count);
    assert.ok(fallbackRefs.some((reference) => reference.targetSymbolId === lastTarget.symbolId));
    assert.equal(new Set(fallbackRefs.map((reference) => reference.targetSymbolId)).size, count);
    console.log("PASS: persistent and fallback ContextPack candidate pagination includes later-page evidence");
    await handle.close();
  } finally {
    delete process.env.CODETRAXIS_EXP_PERSISTENT_REFS;
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
