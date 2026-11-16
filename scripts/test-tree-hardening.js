#!/usr/bin/env node

/**
 * CodeTraxis — Phase 3.6: Incremental Tree Engine Validation & Hardening Test Suite
 *
 * Exhaustively verifies:
 *  1. Git status explicit null clearing semantics
 *  2. JSON serialization preserves null keys (never undefined)
 *  3. Ancestor folder status clearing when children become clean
 *  4. Server revision ownership & monotonic progression
 *  5. Rejection of client-forged or out-of-order revisions
 *  6. Single authoritative resync broadcast (no double rescan loops)
 *  7. Fast path-guided node lookups (O(depth) traversal)
 *  8. Fast path-guided node removal & insertion with folder-first sorting
 *  9. Atomic editor save coalescing (unlink + add -> change)
 * 10. Transient temp file cancellation (add + unlink -> cancelled)
 * 11. External Git status refresh across repository
 * 12. SnapshotManager lifecycle & engine memory disposal
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const { ProjectTreeSnapshot } = require(path.join(rootDir, "server/dist/utils/tree/projectTreeSnapshot.js"));
const { IncrementalTreeEngine } = require(path.join(rootDir, "server/dist/utils/tree/incrementalTreeEngine.js"));
const { snapshotManager } = require(path.join(rootDir, "server/dist/utils/tree/snapshotManager.js"));
const { recalculateAncestorStatuses } = require(path.join(rootDir, "server/dist/utils/tree/gitStatusTracker.js"));
const { EventCoalescer } = require(path.join(rootDir, "server/dist/utils/watcher/eventCoalescer.js"));

const c = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
  yellow: "\x1b[33m",
};

let passed = 0;
let failed = 0;

function createTempDir(prefix = "codetraxis-harden") {
  const dir = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

async function runTest(name, fn) {
  process.stdout.write(`• Testing: ${name}... `);
  try {
    await fn();
    console.log(`${c.green}PASSED${c.reset}`);
    passed++;
  } catch (err) {
    console.log(`${c.red}FAILED${c.reset}`);
    console.error(err);
    failed++;
  }
}

// ─── Fast Client Helper Implementations Under Test ─────────────────────────────
function findNode(rootNodes, targetPath) {
  if (!targetPath || !rootNodes || rootNodes.length === 0) return null;
  const normalized = targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalized.split("/");

  let currentLevel = rootNodes;
  let accumulated = "";
  let found = null;

  for (let i = 0; i < segments.length; i++) {
    accumulated = accumulated ? `${accumulated}/${segments[i]}` : segments[i];
    const isLeaf = i === segments.length - 1;

    const matched = currentLevel.find((n) => n.path === accumulated || n.name === segments[i]);
    if (!matched) return null;

    if (isLeaf) {
      found = matched;
      break;
    }

    if (matched.type === "folder" && matched.children) {
      currentLevel = matched.children;
    } else {
      return null;
    }
  }

  return found;
}

function removeNodeFromTree(rootNodes, targetPath) {
  if (!targetPath || !rootNodes || rootNodes.length === 0) return false;
  const normalized = targetPath.replace(/\\/g, "/").replace(/^\.\//, "");

  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) {
    const idx = rootNodes.findIndex((n) => n.path === normalized || n.name === normalized);
    if (idx !== -1) {
      rootNodes.splice(idx, 1);
      return true;
    }
  } else {
    const parentPath = normalized.slice(0, lastSlash);
    const parent = findNode(rootNodes, parentPath);
    if (parent && parent.children) {
      const idx = parent.children.findIndex((n) => n.path === normalized || n.path === targetPath);
      if (idx !== -1) {
        parent.children.splice(idx, 1);
        return true;
      }
    }
  }
  return false;
}

function insertNodeIntoTree(rootNodes, parentPath, newNode) {
  let targetArray;
  if (!parentPath) {
    targetArray = rootNodes;
  } else {
    const parent = findNode(rootNodes, parentPath);
    if (!parent) return;
    if (!parent.children) parent.children = [];
    targetArray = parent.children;
  }

  const existingIdx = targetArray.findIndex((n) => n.path === newNode.path);
  if (existingIdx !== -1) targetArray.splice(existingIdx, 1);

  targetArray.push(newNode);
  targetArray.sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function applyTreePatch(state, patch) {
  if (!state.appTree) return;
  if (state.projectId && patch.projectId !== state.projectId) return;
  if (patch.revision <= state.revision) return;
  if (patch.baseRevision !== state.revision) {
    state.resyncRequested = true;
    state.revision = 0;
    return;
  }

  for (const op of patch.operations) {
    switch (op.op) {
      case "add":
        insertNodeIntoTree(state.appTree.tree, op.parentPath, op.node);
        break;
      case "remove":
        removeNodeFromTree(state.appTree.tree, op.path);
        break;
      case "update": {
        const node = findNode(state.appTree.tree, op.path);
        if (node) {
          if (op.changes.gitStatus !== undefined) {
            if (op.changes.gitStatus === null || op.changes.gitStatus === "clean") {
              delete node.gitStatus;
            } else {
              node.gitStatus = op.changes.gitStatus;
            }
          }
          if (op.changes.size !== undefined) node.size = op.changes.size;
          if (op.changes.modifiedMs !== undefined) node.modifiedMs = op.changes.modifiedMs;
        }
        break;
      }
      case "move":
        removeNodeFromTree(state.appTree.tree, op.oldPath);
        insertNodeIntoTree(state.appTree.tree, op.newParentPath, op.node);
        break;
      case "updateGitStatus":
        for (const [targetPath, status] of Object.entries(op.statuses)) {
          const node = findNode(state.appTree.tree, targetPath);
          if (node) {
            if (status === null || status === "clean") {
              delete node.gitStatus;
            } else {
              node.gitStatus = status;
            }
          }
        }
        break;
      case "rescan":
        state.resyncRequested = true;
        state.revision = 0;
        break;
    }
  }

  state.revision = patch.revision;
}

// ─── Test Suite Execution ──────────────────────────────────────────────────────
async function main() {
  console.log(`\n${c.bold}${c.cyan}=== CodeTraxis Phase 3.6 Hardening & Validation Suite ===${c.reset}\n`);

  // 1. JSON Serialization preserves explicit null for git status
  await runTest("1. JSON serialization preserves explicit null keys", async () => {
    const patch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 1,
      revision: 2,
      timestamp: Date.now(),
      operations: [
        {
          op: "updateGitStatus",
          statuses: {
            "src/App.tsx": null,
            "src": null,
          },
        },
      ],
    };

    const json = JSON.stringify(patch);
    const parsed = JSON.parse(json);

    if (!("src/App.tsx" in parsed.operations[0].statuses)) {
      throw new Error("Expected 'src/App.tsx' key to be present in parsed JSON");
    }
    if (parsed.operations[0].statuses["src/App.tsx"] !== null) {
      throw new Error("Expected 'src/App.tsx' status to be null");
    }
    if (parsed.operations[0].statuses["src"] !== null) {
      throw new Error("Expected 'src' status to be null");
    }
  });

  // 2. Client applies null status and deletes node.gitStatus
  await runTest("2. Client removes gitStatus property when receiving null", async () => {
    const clientState = {
      projectId: "proj-1",
      revision: 1,
      appTree: {
        app: "test",
        tree: [
          {
            name: "src",
            path: "src",
            type: "folder",
            gitStatus: "modified",
            children: [
              {
                name: "App.tsx",
                path: "src/App.tsx",
                type: "file",
                gitStatus: "modified",
              },
            ],
          },
        ],
      },
    };

    const patch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 1,
      revision: 2,
      timestamp: Date.now(),
      operations: [
        {
          op: "updateGitStatus",
          statuses: {
            "src/App.tsx": null,
            "src": null,
          },
        },
      ],
    };

    applyTreePatch(clientState, patch);

    const appNode = findNode(clientState.appTree.tree, "src/App.tsx");
    const srcNode = findNode(clientState.appTree.tree, "src");

    if (appNode.gitStatus !== undefined) {
      throw new Error(`Expected App.tsx gitStatus to be undefined, got: ${appNode.gitStatus}`);
    }
    if (srcNode.gitStatus !== undefined) {
      throw new Error(`Expected src gitStatus to be undefined, got: ${srcNode.gitStatus}`);
    }
    if (clientState.revision !== 2) {
      throw new Error(`Expected client revision 2, got ${clientState.revision}`);
    }
  });

  // 3. Ancestor folder status clearing when all children become clean
  await runTest("3. recalculateAncestorStatuses clears parent to null when children are clean", async () => {
    const snapshot = new ProjectTreeSnapshot("proj-1", "/mock", "app", 1);
    snapshot.setNode({ name: "src", path: "src", type: "folder", parentPath: "", gitStatus: "modified" });
    snapshot.setNode({ name: "components", path: "src/components", type: "folder", parentPath: "src", gitStatus: "modified" });
    snapshot.setNode({ name: "Button.tsx", path: "src/components/Button.tsx", type: "file", parentPath: "src/components" }); // clean!

    const diff = recalculateAncestorStatuses(snapshot, ["src/components/Button.tsx"]);

    if (diff["src/components"] !== null) {
      throw new Error(`Expected src/components to be null, got: ${diff["src/components"]}`);
    }
    if (diff["src"] !== null) {
      throw new Error(`Expected src to be null, got: ${diff["src"]}`);
    }
  });

  // 4. Server revision monotonicity
  await runTest("4. Server snapshot revision increments monotonically", async () => {
    const snapshot = new ProjectTreeSnapshot("proj-1", "/mock", "app", 1);
    if (snapshot.getRevision() !== 1) throw new Error("Expected initial revision 1");

    const r2 = snapshot.advanceRevision();
    if (r2 !== 2 || snapshot.getRevision() !== 2) throw new Error("Expected revision 2");

    const r3 = snapshot.advanceRevision();
    if (r3 !== 3 || snapshot.getRevision() !== 3) throw new Error("Expected revision 3");
  });

  // 5. Client rejection of forged or out-of-order baseRevision
  await runTest("5. Client rejects out-of-order patches and flags resyncRequested", async () => {
    const clientState = {
      projectId: "proj-1",
      revision: 5,
      resyncRequested: false,
      appTree: { app: "test", tree: [] },
    };

    // Attempt patch with mismatched baseRevision (e.g. 7 instead of 5)
    const badPatch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 7,
      revision: 8,
      timestamp: Date.now(),
      operations: [{ op: "rescan" }],
    };

    applyTreePatch(clientState, badPatch);

    if (!clientState.resyncRequested) throw new Error("Expected resyncRequested to be true");
    if (clientState.revision !== 0) throw new Error("Expected revision reset to 0 for recovery");
  });

  // 6. Resync single broadcast verification
  await runTest("6. Full resync emits single tree_resync without double rescan loops", async () => {
    const testDir = createTempDir("harden-resync");
    fs.writeFileSync(path.join(testDir, "package.json"), "{}");
    fs.writeFileSync(path.join(testDir, "file1.txt"), "hello");

    let resyncCount = 0;
    let patchCount = 0;

    try {
      const engine = new IncrementalTreeEngine("proj-resync", testDir, {
        onResync: () => resyncCount++,
        onPatch: () => patchCount++,
      });

      await engine.initialize();
      await engine.performFullResync("test resync");

      if (resyncCount !== 1) {
        throw new Error(`Expected exactly 1 tree_resync broadcast, got: ${resyncCount}`);
      }
      if (patchCount !== 0) {
        throw new Error(`Expected 0 redundant tree_patch broadcasts during onResync, got: ${patchCount}`);
      }
    } finally {
      cleanupTempDir(testDir);
    }
  });

  // 7. Path-guided fast node lookups in O(depth)
  await runTest("7. Fast path-guided findNode locates deep nested entries correctly", async () => {
    const tree = [
      {
        name: "src",
        path: "src",
        type: "folder",
        children: [
          {
            name: "modules",
            path: "src/modules",
            type: "folder",
            children: [
              {
                name: "deep",
                path: "src/modules/deep",
                type: "folder",
                children: [
                  {
                    name: "Target.ts",
                    path: "src/modules/deep/Target.ts",
                    type: "file",
                    size: 1234,
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    const target = findNode(tree, "src/modules/deep/Target.ts");
    if (!target) throw new Error("Failed to find target via path segments");
    if (target.name !== "Target.ts" || target.size !== 1234) {
      throw new Error("Target node properties do not match");
    }

    const nonExistent = findNode(tree, "src/modules/missing/Target.ts");
    if (nonExistent !== null) throw new Error("Expected non-existent node to return null");
  });

  // 8. Path-guided removal and folder-first insertion
  await runTest("8. Path-guided removal and folder-first sorting", async () => {
    const tree = [
      {
        name: "src",
        path: "src",
        type: "folder",
        children: [
          { name: "zebra.ts", path: "src/zebra.ts", type: "file" },
          { name: "apple.ts", path: "src/apple.ts", type: "file" },
        ],
      },
    ];

    // Insert folder "components" into "src"
    insertNodeIntoTree(tree, "src", {
      name: "components",
      path: "src/components",
      type: "folder",
      children: [],
    });

    const srcFolder = findNode(tree, "src");
    // Folders must come before files: [components (folder), apple.ts (file), zebra.ts (file)]
    if (srcFolder.children[0].name !== "components") {
      throw new Error(`Expected first child to be 'components' folder, got: ${srcFolder.children[0].name}`);
    }
    if (srcFolder.children[1].name !== "apple.ts") {
      throw new Error(`Expected second child to be 'apple.ts', got: ${srcFolder.children[1].name}`);
    }

    // Remove "src/zebra.ts"
    const removed = removeNodeFromTree(tree, "src/zebra.ts");
    if (!removed) throw new Error("Failed to remove 'src/zebra.ts'");
    if (srcFolder.children.length !== 2) {
      throw new Error(`Expected 2 children remaining, got: ${srcFolder.children.length}`);
    }
  });

  // 9. Atomic editor save coalescing (unlink + add -> change)
  await runTest("9. EventCoalescer coalesces unlink + add on same file to change", async () => {
    const coalescer = new EventCoalescer();

    coalescer.recordEvent("unlink", "src/App.tsx", false);
    const r2 = coalescer.recordEvent("add", "src/App.tsx", false);

    if (r2.currentKind !== "change") {
      throw new Error(`Expected coalesced kind 'change', got: ${r2.currentKind}`);
    }

    const summary = coalescer.flush();
    if (summary.events.length !== 1) {
      throw new Error(`Expected 1 flushed event, got: ${summary.events.length}`);
    }
    if (summary.events[0].kind !== "change") {
      throw new Error(`Expected event kind 'change', got: ${summary.events[0].kind}`);
    }
  });

  // 10. Transient temp file cancellation (add + unlink -> cancelled)
  await runTest("10. EventCoalescer cancels transient editor temp files", async () => {
    const coalescer = new EventCoalescer();

    coalescer.recordEvent("add", "src/App.tsx.tmp", false);
    const r2 = coalescer.recordEvent("unlink", "src/App.tsx.tmp", false);

    if (r2.currentKind !== "cancelled") {
      throw new Error(`Expected kind 'cancelled', got: ${r2.currentKind}`);
    }

    const summary = coalescer.flush();
    if (summary.events.length !== 0) {
      throw new Error(`Expected 0 events after transient cancellation, got: ${summary.events.length}`);
    }
  });

  // 11. External Git status refresh
  await runTest("11. IncrementalTreeEngine.refreshGitStatuses updates repository git status", async () => {
    const testDir = createTempDir("harden-git");
    try {
      execSync("git init -q", { cwd: testDir });
      fs.writeFileSync(path.join(testDir, "fileA.txt"), "initial");
      execSync("git add fileA.txt && git commit -m 'init' -q", { cwd: testDir });

      const engine = new IncrementalTreeEngine("proj-git", testDir);
      await engine.initialize();

      // Modify fileA
      fs.appendFileSync(path.join(testDir, "fileA.txt"), "\nmodified");

      const patch = await engine.refreshGitStatuses();
      if (!patch) throw new Error("Expected patch from refreshGitStatuses");

      const op = patch.operations[0];
      if (op.op !== "updateGitStatus" || op.statuses["fileA.txt"] !== "modified") {
        throw new Error(`Expected fileA.txt to be 'modified', got: ${JSON.stringify(op)}`);
      }

      // Create a brand new fileB (handleBatch sets untracked)
      fs.writeFileSync(path.join(testDir, "fileB.txt"), "brand new");
      const addPatch = await engine.handleBatch([{ kind: "add", path: "fileB.txt", isDir: false }]);
      const gitOp = addPatch.operations.find((op) => op.op === "updateGitStatus");
      if (!gitOp || gitOp.statuses["fileB.txt"] !== "untracked") {
        throw new Error(`Expected handleBatch to set fileB.txt to 'untracked', got: ${JSON.stringify(addPatch)}`);
      }

      // Stage fileB via external git command (untracked -> added)
      execSync("git add fileB.txt", { cwd: testDir });
      const patchB2 = await engine.refreshGitStatuses();
      if (!patchB2 || patchB2.operations[0].statuses["fileB.txt"] !== "added") {
        throw new Error(`Expected fileB.txt to transition to 'added', got: ${JSON.stringify(patchB2)}`);
      }

      // Commit fileA and fileB
      execSync("git add fileA.txt && git commit -m 'update' -q", { cwd: testDir });
      const patchClean = await engine.refreshGitStatuses();
      if (!patchClean) throw new Error("Expected patch after commit");

      const cleanStatuses = patchClean.operations[0].statuses;
      if (cleanStatuses["fileA.txt"] !== null) {
        throw new Error(`Expected fileA.txt to be null (clean) after commit, got: ${cleanStatuses["fileA.txt"]}`);
      }
      if (cleanStatuses["fileB.txt"] !== null) {
        throw new Error(`Expected fileB.txt to be null (clean) after commit, got: ${cleanStatuses["fileB.txt"]}`);
      }
    } finally {
      cleanupTempDir(testDir);
    }
  });

  // 12. SnapshotManager lifecycle & engine memory disposal
  await runTest("12. SnapshotManager removes and disposes engines on project teardown", async () => {
    const testDir = createTempDir("harden-lifecycle");
    try {
      fs.writeFileSync(path.join(testDir, "index.js"), "console.log(1);");
      const engine = await snapshotManager.getOrCreateEngine("temp-lifecycle", testDir);

      if (!engine.getSnapshot()) throw new Error("Expected engine snapshot to exist");

      snapshotManager.removeEngine("temp-lifecycle");

      if (snapshotManager.getEngine("temp-lifecycle")) {
        throw new Error("Expected engine to be removed from snapshotManager");
      }
      if (engine.getSnapshot() !== null) {
        throw new Error("Expected engine snapshot to be disposed to null");
      }
    } finally {
      cleanupTempDir(testDir);
    }
  });

  console.log(`\n${c.bold}${c.green}Results: ${passed} passed, ${failed} failed.${c.reset}\n`);

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
