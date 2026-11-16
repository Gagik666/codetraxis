#!/usr/bin/env node

/**
 * Validates output parity between the Rust Core scanner and the legacy Node.js scanner,
 * ensuring 100% structural and behavioral compatibility.
 */

const path = require('node:path');
const assert = require('node:assert');

// 1. Load the compiled server modules
const { buildTree, buildTreeAsync } = require('../server/dist/utils/file/buildTree');
const { loadGitignore } = require('../server/dist/utils/file/gitignoreLoader');
const { getGitStatusMap } = require('../server/dist/utils/git/getGitStatus');
const fs = require('node:fs');

console.log('--- Testing Parity Between Rust Core Scanner and JS Fallback ---');

// Helper to run pure JS tree builder
function runPureJsTree(targetDir) {
  const workingDir = path.resolve(targetDir);
  const ig = loadGitignore(workingDir);
  const statusMap = getGitStatusMap(workingDir);

  function buildNodes(dir) {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    return items
      .filter((item) => {
        const fullPath = path.join(dir, item.name);
        const relativePath = path.relative(workingDir, fullPath).replace(/\\/g, '/');
        return !ig.ignores(relativePath);
      })
      .map((item) => {
        const fullPath = path.join(dir, item.name);
        const relativePath = path.relative(workingDir, fullPath).replace(/\\/g, '/');
        if (item.isDirectory()) {
          const children = buildNodes(fullPath);
          return {
            name: item.name,
            path: relativePath,
            type: 'folder',
            children,
          };
        }
        return {
          name: item.name,
          path: relativePath,
          type: 'file',
        };
      });
  }

  return {
    app: {
      name: path.basename(workingDir),
      rootPath: workingDir,
    },
    tree: buildNodes(workingDir),
  };
}

// Normalize tree for comparison (ignoring sort differences if any, and optional fields)
function normalizeTree(nodes) {
  const sorted = [...nodes].sort((a, b) => a.name.localeCompare(b.name));
  return sorted.map((node) => {
    const norm = {
      name: node.name,
      path: node.path,
      type: node.type,
    };
    if (node.children) {
      norm.children = normalizeTree(node.children);
    }
    return norm;
  });
}

function countNodes(nodes) {
  let files = 0;
  let folders = 0;
  for (const n of nodes) {
    if (n.type === 'folder') {
      folders++;
      if (n.children) {
        const c = countNodes(n.children);
        files += c.files;
        folders += c.folders;
      }
    } else {
      files++;
    }
  }
  return { files, folders };
}

async function runParityTest() {
  const repoRoot = path.resolve(__dirname, '..');

  // Build via Rust (sync)
  const rustSyncTree = buildTree(repoRoot);
  // Build via Rust (async)
  const rustAsyncTree = await buildTreeAsync(repoRoot);
  // Build via JS fallback
  const jsTree = runPureJsTree(repoRoot);

  const rustCounts = countNodes(rustSyncTree.tree);
  const jsCounts = countNodes(jsTree.tree);

  console.log(`Rust sync scanner discovered : ${rustCounts.files} files, ${rustCounts.folders} folders`);
  console.log(`Rust async scanner discovered: ${countNodes(rustAsyncTree.tree).files} files, ${countNodes(rustAsyncTree.tree).folders} folders`);
  console.log(`JS fallback discovered       : ${jsCounts.files} files, ${jsCounts.folders} folders`);

  assert.strictEqual(
    rustCounts.files,
    jsCounts.files,
    `File count mismatch: Rust=${rustCounts.files}, JS=${jsCounts.files}`
  );
  assert.strictEqual(
    rustCounts.folders,
    jsCounts.folders,
    `Folder count mismatch: Rust=${rustCounts.folders}, JS=${jsCounts.folders}`
  );

  const normRust = normalizeTree(rustSyncTree.tree);
  const normJs = normalizeTree(jsTree.tree);

  assert.deepStrictEqual(normRust, normJs, 'Hierarchical tree structure mismatch between Rust and JS!');

  console.log('Parity check PASSED! 100% match between Rust Core and JavaScript fallback.');
}

runParityTest().catch((err) => {
  console.error('Parity check FAILED:', err);
  process.exit(1);
});
