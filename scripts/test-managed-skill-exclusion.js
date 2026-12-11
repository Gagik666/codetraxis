#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer/projectLifecycle");
const { buildTreeAsync, buildTreeWithJsFallback } = require("../server/dist/utils/file/buildTree");
const {
  CODETRAXIS_OWNERSHIP_MARKER,
  getManagedSkillBundleRoots,
} = require("../server/dist/skills/managedSkillBundles");

const MANAGED_ROOT = ".agents/skills/codetraxis";
const MANAGED_SYMBOL = "ManagedSkillPollutionSentinel";
const USER_SYMBOL = "UserAuthoredSkillSentinel";
const MANAGED_LITERAL = "managed-skill-literal-sentinel";

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function metadata() {
  return JSON.stringify({
    skillName: "codetraxis",
    ownershipMarker: CODETRAXIS_OWNERSHIP_MARKER,
    managedFiles: [],
  });
}

function flatten(nodes, out = []) {
  for (const node of nodes) {
    out.push(node.path);
    if (node.children) flatten(node.children, out);
  }
  return out;
}

async function filesUnder(root, prefix) {
  const rows = [];
  let afterFileId;
  do {
    const page = await core.listFilesByPrefixCursor(root, { prefix, afterFileId, limit: 100 });
    rows.push(...page);
    afterFileId = page.length === 100 ? page[page.length - 1].fileId : undefined;
  } while (afterFileId);
  return rows;
}

async function main() {
  assert.equal(core.isCoreAvailable(), true, "Rust Core is required");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ct_managed_skill_"));
  const project = path.join(temp, "project");
  const dataDir = path.join(temp, "data");
  fs.mkdirSync(project, { recursive: true });
  write(project, "src/index.ts", "export const appSource = true;\n");
  write(
    project,
    `${MANAGED_ROOT}/scripts/pollution.ts`,
    `export function ${MANAGED_SYMBOL}() { return '${MANAGED_LITERAL}'; }\nexport function callManagedPollution() { return ${MANAGED_SYMBOL}(); }\n`
  );
  write(project, `${MANAGED_ROOT}/metadata.json`, metadata());
  write(project, ".agents/skills/user-authored/SKILL.md", "---\nname: user-authored\ndescription: user skill\n---\n");
  write(project, ".agents/skills/user-authored/source.ts", `export const ${USER_SYMBOL} = true;\n`);

  let lifecycle;
  try {
    // Reproduce old behavior: an unqualified scan sees the generated source.
    const raw = await core.scanProject(project, { includeEntries: true, includeTree: false });
    assert.ok(raw.entries.some((entry) => entry.path.endsWith("pollution.ts")));

    const managedRoots = getManagedSkillBundleRoots(project);
    assert.deepEqual(managedRoots, [MANAGED_ROOT]);
    const rustFiltered = await core.scanProject(project, {
      includeEntries: true,
      includeTree: false,
      exclude: managedRoots,
    });
    assert.ok(!rustFiltered.entries.some((entry) => entry.path.startsWith(`${MANAGED_ROOT}/`)));
    assert.ok(rustFiltered.entries.some((entry) => entry.path.includes("user-authored")));

    const nativeTree = flatten((await buildTreeAsync(project)).tree);
    const fallbackTree = flatten(buildTreeWithJsFallback(project, {}).tree);
    for (const tree of [nativeTree, fallbackTree]) {
      assert.ok(!tree.some((entry) => entry.startsWith(MANAGED_ROOT)));
      assert.ok(tree.some((entry) => entry.includes("user-authored")));
    }

    // Fresh full pipeline: no managed rows or downstream evidence.
    lifecycle = new ProjectLifecycleController();
    const handle = await lifecycle.openProject(project, undefined, { dataDir });
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(project, 30_000);
    assert.equal((await filesUnder(project, MANAGED_ROOT)).length, 0);
    assert.equal((await core.findSymbolsByName(project, { name: MANAGED_SYMBOL, exact: true })).length, 0);
    assert.ok((await core.findSymbolsByName(project, { name: USER_SYMBOL, exact: true })).length > 0);
    assert.equal(
      (await core.searchKnowledgeUnits(project, { exactTerms: [MANAGED_SYMBOL], limit: 20 })).length,
      0
    );
    const freshContext = await lifecycle.getKnowledgeService(project).buildProjectContext(MANAGED_SYMBOL);
    assert.ok(!JSON.stringify(freshContext).includes(MANAGED_ROOT));

    await handle.close();
    await lifecycle.shutdown();
    lifecycle = null;

    // Previously populated index: start unmanaged, then establish ownership.
    fs.unlinkSync(path.join(project, MANAGED_ROOT, "metadata.json"));
    lifecycle = new ProjectLifecycleController();
    const populated = await lifecycle.openProject(project, undefined, { dataDir: path.join(temp, "populated") });
    await populated.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(project, 30_000);
    assert.ok((await core.findSymbolsByName(project, { name: MANAGED_SYMBOL, exact: true })).length > 0);
    const pollutedFile = await core.getFileByPath(project, `${MANAGED_ROOT}/scripts/pollution.ts`);
    const pollutedSymbol = (await core.findSymbolsByName(project, {
      name: MANAGED_SYMBOL,
      exact: true,
    }))[0];
    assert.equal((await core.getParseResultsByFileIds(project, [pollutedFile.fileId])).length, 1);
    assert.ok(await core.getAstArtifactByFileId(project, pollutedFile.fileId));
    assert.ok((await core.searchLiteralsPage(project, { query: MANAGED_LITERAL, limit: 10 })).matches.length > 0);
    assert.ok((await core.queryOutgoingReferences(project, pollutedFile.fileId, { limit: 20 })).length > 0);
    assert.ok(await core.getGraphNodeByEntity(project, "symbol", pollutedSymbol.symbolId));

    write(project, `${MANAGED_ROOT}/metadata.json`, metadata());
    await lifecycle.pipelineManager.invalidateFromChange(project, [
      { kind: "add", path: `${MANAGED_ROOT}/metadata.json` },
    ]);
    await lifecycle.pipelineManager.waitForProjectIdle(project, 30_000);
    assert.equal((await filesUnder(project, MANAGED_ROOT)).length, 0);
    assert.equal((await core.findSymbolsByName(project, { name: MANAGED_SYMBOL, exact: true })).length, 0);
    assert.equal((await core.getParseResultsByFileIds(project, [pollutedFile.fileId])).length, 0);
    assert.equal(await core.getAstArtifactByFileId(project, pollutedFile.fileId), null);
    assert.equal((await core.searchLiteralsPage(project, { query: MANAGED_LITERAL, limit: 10 })).matches.length, 0);
    assert.equal((await core.queryOutgoingReferences(project, pollutedFile.fileId, { limit: 20 })).length, 0);
    assert.equal(await core.getGraphNodeByEntity(project, "symbol", pollutedSymbol.symbolId), null);
    assert.equal(
      (await core.searchKnowledgeUnits(project, { exactTerms: [MANAGED_SYMBOL], limit: 20 })).length,
      0
    );
    const reconciledContext = await lifecycle.getKnowledgeService(project).buildProjectContext(MANAGED_SYMBOL);
    assert.ok(!JSON.stringify(reconciledContext).includes(MANAGED_ROOT));

    // Uninstall preserves a custom file and makes it indexable after ownership disappears.
    fs.unlinkSync(path.join(project, MANAGED_ROOT, "metadata.json"));
    fs.unlinkSync(path.join(project, MANAGED_ROOT, "scripts/pollution.ts"));
    write(project, `${MANAGED_ROOT}/custom.ts`, "export const PreservedCustomSkillFile = true;\n");
    await lifecycle.pipelineManager.invalidateFromChange(project, [
      { kind: "unlink", path: `${MANAGED_ROOT}/metadata.json` },
    ]);
    await lifecycle.pipelineManager.waitForProjectIdle(project, 30_000);
    assert.ok(await core.getFileByPath(project, `${MANAGED_ROOT}/custom.ts`));

    // A conflicting/unowned directory at the installer path is never excluded.
    write(project, `${MANAGED_ROOT}/metadata.json`, JSON.stringify({ ownershipMarker: "someone-else" }));
    assert.deepEqual(getManagedSkillBundleRoots(project), []);

    await populated.close();
    await lifecycle.shutdown();
    lifecycle = null;

    // Path boundaries: similarly named and user-authored sibling skills stay visible.
    write(project, ".agents/skills/codetraxis-extra/source.ts", "export const BoundarySibling = true;\n");
    const boundaryTree = flatten((await buildTreeAsync(project)).tree);
    assert.ok(boundaryTree.includes(".agents/skills/codetraxis-extra/source.ts"));

    // A symlinked marker cannot claim ownership of a bundle.
    const cursorRoot = ".cursor/skills/codetraxis";
    const externalMetadata = path.join(temp, "external-metadata.json");
    fs.writeFileSync(externalMetadata, metadata());
    fs.mkdirSync(path.join(project, cursorRoot), { recursive: true });
    try {
      fs.symlinkSync(externalMetadata, path.join(project, cursorRoot, "metadata.json"));
      write(project, `${cursorRoot}/user.ts`, "export const SymlinkConflict = true;\n");
      assert.ok(!getManagedSkillBundleRoots(project).includes(cursorRoot));
    } catch {
      // Platforms without symlink permission are covered by installer hardening tests.
    }

    // Update retains ownership; renaming outside the exact installer path releases it.
    write(project, `${MANAGED_ROOT}/metadata.json`, metadata());
    assert.deepEqual(getManagedSkillBundleRoots(project), [MANAGED_ROOT]);
    write(project, `${MANAGED_ROOT}/metadata.json`, metadata());
    assert.deepEqual(getManagedSkillBundleRoots(project), [MANAGED_ROOT]);
    const renamedRoot = ".agents/skills/codetraxis-renamed";
    fs.renameSync(path.join(project, MANAGED_ROOT), path.join(project, renamedRoot));
    assert.deepEqual(getManagedSkillBundleRoots(project), []);
    assert.ok(flatten((await buildTreeAsync(project)).tree).some((entry) => entry.startsWith(renamedRoot)));

    console.log("PASS managed-skill exclusion: Rust/JS parity, fresh/stale reconciliation, user preservation");
  } finally {
    await lifecycle?.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
