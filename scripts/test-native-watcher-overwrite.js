/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const core = require("../server/dist/native/codetraxisCore");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer");

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("native watcher overwrite was not indexed");
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-native-overwrite-"));
  const projectRoot = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "src/helper.ts"), "export const helper = 1;\n");
  fs.writeFileSync(path.join(projectRoot, "src/live.ts"), "export const live = 2;\n");
  fs.writeFileSync(
    path.join(projectRoot, "src/index.ts"),
    'import { helper } from "./helper";\nexport const initial = helper;\n'
  );
  const controller = new ProjectLifecycleController({ dataDir });
  try {
    const flushed = [];
    const handle = await controller.openProject(projectRoot, undefined, {
      dataDir,
      debounceMs: 20,
      onEventsFlushed: (summary, _dir, revision) => flushed.push({ summary, revision }),
    });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const beforeFile = await core.getFileByPath(handle.canonicalRoot, "src/index.ts");
    const beforeParse = (await core.getParseResultsByFileIds(handle.canonicalRoot, [beforeFile.fileId]))[0];
    const beforeHash = beforeParse.contentHash;

    fs.writeFileSync(
      path.join(projectRoot, "src/index.ts"),
      'import { live } from "./live";\nexport function current() { return live; }\n'
    );
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(handle.canonicalRoot);
      const parse = (await core.getParseResultsByFileIds(handle.canonicalRoot, [beforeFile.fileId]))[0];
      return parse?.contentHash !== beforeHash ? parse : null;
    });
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const current = (await core.findSymbolsByName(handle.canonicalRoot, {
      name: "current",
      exact: true,
      limit: 10,
    }))[0];
    assert.ok(current);
    const indexFile = await core.getFileByPath(handle.canonicalRoot, "src/index.ts");
    const dependencies = await core.getFileDependencies(handle.canonicalRoot, indexFile.fileId);
    assert.ok(dependencies.some((dependency) => dependency.sourceSpecifier === "./live"));
    const currentParse = (await core.getParseResultsByFileIds(handle.canonicalRoot, [indexFile.fileId]))[0];

    // Rapid consecutive overwrites must converge on the actual final contents.
    fs.writeFileSync(path.join(projectRoot, "src/index.ts"), "export const rapidFirst = 1;\n");
    fs.writeFileSync(path.join(projectRoot, "src/index.ts"), "export const rapidFinal = 2;\n");
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(handle.canonicalRoot);
      return (await core.findSymbolsByName(handle.canonicalRoot, {
        name: "rapidFinal",
        exact: true,
        limit: 10,
      }))[0] ?? null;
    });

    // Atomic editor replacement must update the existing logical path, not leave it stale.
    const replacement = path.join(projectRoot, "src/.index.ts.swap");
    fs.writeFileSync(
      replacement,
      'import { live } from "./live";\nexport function atomicFinal() { return live; }\n'
    );
    fs.renameSync(replacement, path.join(projectRoot, "src/index.ts"));
    await waitFor(async () => {
      await controller.watcherAdapter.flushProject(handle.canonicalRoot);
      return (await core.findSymbolsByName(handle.canonicalRoot, {
        name: "atomicFinal",
        exact: true,
        limit: 10,
      }))[0] ?? null;
    });
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const finalParse = (await core.getParseResultsByFileIds(handle.canonicalRoot, [indexFile.fileId]))[0];
    assert.notEqual(finalParse.contentHash, currentParse.contentHash);
    const references = await core.queryOutgoingReferences(handle.canonicalRoot, indexFile.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    assert.ok(references.some((reference) => reference.sourceName === "live"));
    assert.ok(flushed.some(({ summary }) =>
      summary.events.some((event) =>
        event.path === "src/index.ts" && ["add", "change", "rename"].includes(event.kind)
      )
    ));
    console.log("PASS: overwrite, rapid edits, and atomic replacement update full index evidence");
    await handle.close();
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
