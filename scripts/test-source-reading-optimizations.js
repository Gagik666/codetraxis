#!/usr/bin/env node

"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildTreeWithJsFallback } = require("../server/dist/utils/file/buildTree");
const {
  ContextSourceReadCache,
  SourceSnapshotChangedError,
  readVerifiedRedactedExcerpt,
} = require("../server/dist/utils/indexer/knowledge/sourceExcerptReader");
const { getGitStatusMap } = require("../server/dist/utils/git/getGitStatus");

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function findNode(nodes, relativePath) {
  for (const node of nodes) {
    if (node.path === relativePath) return node;
    const child = node.children ? findNode(node.children, relativePath) : null;
    if (child) return child;
  }
  return null;
}

function makeStorage(relativePath, fileId, expectedHash) {
  return {
    getFileByPath: async (requestedPath) =>
      requestedPath === relativePath
        ? { fileId, relativePath, contentHash: expectedHash }
        : null,
    getClassificationsByFileIds: async () => [],
    getParseResultsByFileIds: async () => [{ fileId, contentHash: expectedHash }],
  };
}

async function main() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ct-source-read-opt-"));
  const projectA = path.join(sandbox, "a");
  const projectB = path.join(sandbox, "b");
  fs.mkdirSync(path.join(projectA, "src"), { recursive: true });
  fs.mkdirSync(path.join(projectB, "src"), { recursive: true });

  try {
    const relativePath = "src/service.ts";
    const contentA = "line one\nline two\nline three\nline four\n";
    const contentB = "other one\nother two\nother three\nother four\n";
    fs.writeFileSync(path.join(projectA, relativePath), contentA);
    fs.writeFileSync(path.join(projectB, relativePath), contentB);
    fs.writeFileSync(path.join(projectA, "src", "large.ts"), Buffer.alloc(2 * 1024 * 1024 + 1));

    const fallbackA = buildTreeWithJsFallback(projectA, getGitStatusMap(projectA));
    assert.equal(fallbackA.complete, true);
    assert.equal(findNode(fallbackA.tree, relativePath).contentHash, sha256(contentA));
    assert.equal(findNode(fallbackA.tree, "src/large.ts").contentHash, undefined);
    const fallbackAfterRustError = buildTreeWithJsFallback(
      projectA,
      getGitStatusMap(projectA),
      new Error("synthetic native scan failure")
    );
    assert.equal(fallbackAfterRustError.complete, true);
    assert.equal(fallbackAfterRustError.issues[0].kind, "rust_scan_fallback");

    const sourcePath = path.join(projectA, relativePath);
    const original = fs.statSync(sourcePath);
    const changedSameMetadata = "LINE ONE\nline two\nline three\nline four\n";
    assert.equal(Buffer.byteLength(changedSameMetadata), Buffer.byteLength(contentA));
    fs.writeFileSync(sourcePath, changedSameMetadata);
    fs.utimesSync(sourcePath, original.atime, original.mtime);
    const fallbackChanged = buildTreeWithJsFallback(projectA, getGitStatusMap(projectA));
    assert.notEqual(
      findNode(fallbackChanged.tree, relativePath).contentHash,
      findNode(fallbackA.tree, relativePath).contentHash
    );
    fs.writeFileSync(sourcePath, contentA);

    const cache = new ContextSourceReadCache();
    const storageA = makeStorage(relativePath, 1, sha256(contentA));
    const first = await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 1, endLine: 2 },
      undefined,
      cache
    );
    assert.deepEqual(cache.getStats(), { physicalReads: 1, cacheHits: 0, verificationReads: 0 });
    const second = await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 3, endLine: 4 },
      undefined,
      cache
    );
    const third = await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 2, endLine: 3 },
      undefined,
      cache
    );
    assert.equal(first.text, "line one\nline two");
    assert.equal(second.text, "line three\nline four");
    assert.equal(third.text, "line two\nline three");
    assert.equal(first.bytesRead, Buffer.byteLength(contentA));
    assert.equal(second.bytesRead, 0);
    assert.equal(third.bytesRead, 0);
    await cache.verifyReusedSources();
    assert.deepEqual(cache.getStats(), { physicalReads: 1, cacheHits: 2, verificationReads: 1 });

    const isolatedStorage = makeStorage(relativePath, 1, sha256(contentB));
    const isolated = await readVerifiedRedactedExcerpt(
      projectB,
      isolatedStorage,
      { fileId: 1, relativePath, startLine: 1, endLine: 1 },
      undefined,
      cache
    );
    assert.equal(isolated.text, "other one");
    assert.equal(cache.getStats().physicalReads, 2, "Identical relative paths must not cross projects");

    const changingCache = new ContextSourceReadCache();
    await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 1, endLine: 1 },
      undefined,
      changingCache
    );
    fs.writeFileSync(sourcePath, changedSameMetadata);
    await assert.rejects(
      changingCache.verifyReusedSources(),
      (error) =>
        error instanceof SourceSnapshotChangedError &&
        error.code === "SOURCE_SNAPSHOT_CHANGED" &&
        error.relativePaths.includes(relativePath)
    );
    assert.equal(
      changingCache.getStats().verificationReads,
      1,
      "A singly-used final source must be reverified before ContextPack publication"
    );

    const deletedCache = new ContextSourceReadCache();
    fs.writeFileSync(sourcePath, contentA);
    await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 1, endLine: 1 },
      undefined,
      deletedCache
    );
    await readVerifiedRedactedExcerpt(
      projectA,
      storageA,
      { fileId: 1, relativePath, startLine: 2, endLine: 2 },
      undefined,
      deletedCache
    );
    fs.unlinkSync(sourcePath);
    await assert.rejects(deletedCache.verifyReusedSources(), SourceSnapshotChangedError);

    console.log("PASS: JS fallback hashes, same-metadata detection, ContextPack reuse, races, and isolation");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
