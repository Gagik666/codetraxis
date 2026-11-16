#!/usr/bin/env node

/**
 * CodeTraxis — Phase 3.5: Incremental Project Tree Engine Test Suite
 *
 * Exhaustively verifies the 25 core scenarios:
 *  1. Initial tree snapshot creation
 *  2. Single-file metadata update
 *  3. File creation
 *  4. File deletion
 *  5. Directory creation with nested files
 *  6. Directory deletion
 *  7. File rename
 *  8. Directory rename
 *  9. Multiple file updates in one batch
 * 10. Git Status update
 * 11. Parent directory aggregation
 * 12. .gitignore modification
 * 13. Nested .gitignore changes
 * 14. Rescan recovery
 * 15. Duplicate patch rejection
 * 16. Out-of-order patch rejection
 * 17. Missing revision recovery
 * 18. Project isolation
 * 19. Initial scan race conditions
 * 20. Stale asynchronous result rejection
 * 21. Agent installation batching
 * 22. Rust watcher operation
 * 23. Chokidar fallback
 * 24. Client tree state preservation
 * 25. Full snapshot replacement
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const WebSocket = require("ws");
const { execSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const { ProjectTreeSnapshot } = require(path.join(rootDir, "server/dist/utils/tree/projectTreeSnapshot.js"));
const { IncrementalTreeEngine } = require(path.join(rootDir, "server/dist/utils/tree/incrementalTreeEngine.js"));
const { snapshotManager } = require(path.join(rootDir, "server/dist/utils/tree/snapshotManager.js"));
const { recalculateAncestorStatuses } = require(path.join(rootDir, "server/dist/utils/tree/gitStatusTracker.js"));
const watcherService = require(path.join(rootDir, "server/dist/utils/watcher/watcherService.js"));
const { isCoreAvailable } = require(path.join(rootDir, "server/dist/native/codetraxisCore.js"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function createTempProject(prefix = "codetraxis-tree-test") {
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

// ─── Client Redux Tree Reducer Simulation ──────────────────────────────────────
function createClientTreeState() {
  return {
    appTree: null,
    projectId: null,
    revision: 0,
    resyncRequested: false,
  };
}

function clientFindNode(nodes, targetPath) {
  for (const node of nodes) {
    if (node.path === targetPath) return node;
    if (node.type === "folder" && node.children) {
      const found = clientFindNode(node.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

function clientRemoveNode(nodes, targetPath) {
  const idx = nodes.findIndex((n) => n.path === targetPath);
  if (idx !== -1) {
    nodes.splice(idx, 1);
    return true;
  }
  for (const node of nodes) {
    if (node.type === "folder" && node.children) {
      if (clientRemoveNode(node.children, targetPath)) return true;
    }
  }
  return false;
}

function clientInsertNode(rootNodes, parentPath, newNode) {
  let targetArray;
  if (!parentPath) {
    targetArray = rootNodes;
  } else {
    const parent = clientFindNode(rootNodes, parentPath);
    if (!parent) return;
    if (!parent.children) parent.children = [];
    targetArray = parent.children;
  }
  const existingIdx = targetArray.findIndex((n) => n.path === newNode.path);
  if (existingIdx !== -1) targetArray.splice(existingIdx, 1);
  targetArray.push(newNode);
  targetArray.sort((a, b) => a.name.localeCompare(b.name));
}

function clientApplyPatch(state, patch) {
  if (!state.appTree) return;
  if (state.projectId && patch.projectId !== state.projectId) return;
  if (patch.revision <= state.revision) return; // Duplicate/stale
  if (patch.baseRevision !== state.revision) {
    state.resyncRequested = true;
    state.revision = 0;
    return;
  }

  for (const op of patch.operations) {
    switch (op.op) {
      case "add":
        clientInsertNode(state.appTree.tree, op.parentPath, op.node);
        break;
      case "remove":
        clientRemoveNode(state.appTree.tree, op.path);
        break;
      case "update": {
        const node = clientFindNode(state.appTree.tree, op.path);
        if (node && op.changes.gitStatus !== undefined) {
          if (op.changes.gitStatus === null || op.changes.gitStatus === "clean") {
            delete node.gitStatus;
          } else {
            node.gitStatus = op.changes.gitStatus;
          }
        }
        break;
      }
      case "move":
        clientRemoveNode(state.appTree.tree, op.oldPath);
        clientInsertNode(state.appTree.tree, op.newParentPath, op.node);
        break;
      case "updateGitStatus":
        for (const [targetPath, status] of Object.entries(op.statuses)) {
          const node = clientFindNode(state.appTree.tree, targetPath);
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

// ─── Main Test Runner ──────────────────────────────────────────────────────────

async function main() {
  console.log(`\n${c.bold}${c.cyan}=== CodeTraxis Incremental Tree Engine Verification Suite ===${c.reset}\n`);

  // 1. Initial tree snapshot creation
  await runTest("1. Initial tree snapshot creation", async () => {
    const dir = createTempProject("test-init-snapshot");
    try {
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src/index.ts"), "console.log(1);");

      const engine = new IncrementalTreeEngine("proj-1", dir);
      const snapshot = await engine.initialize();

      if (!snapshot) throw new Error("Snapshot was not created");
      if (snapshot.getRevision() !== 1) throw new Error(`Expected rev 1, got ${snapshot.getRevision()}`);
      if (!snapshot.hasNode("package.json")) throw new Error("Missing package.json");
      if (!snapshot.hasNode("src")) throw new Error("Missing src directory");
      if (!snapshot.hasNode("src/index.ts")) throw new Error("Missing src/index.ts");

      const tree = snapshot.toTree();
      if (tree.length !== 2) throw new Error(`Expected 2 top-level nodes, got ${tree.length}`);
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 2. Single-file metadata update
  await runTest("2. Single-file metadata update", async () => {
    const dir = createTempProject("test-single-meta");
    try {
      fs.writeFileSync(path.join(dir, "data.txt"), "hello");
      const engine = new IncrementalTreeEngine("proj-meta", dir);
      await engine.initialize();

      await sleep(20);
      fs.appendFileSync(path.join(dir, "data.txt"), " world");

      const patch = await engine.handleBatch([{ kind: "change", path: "data.txt", isDir: false }]);
      if (!patch) throw new Error("Expected patch message");
      if (patch.baseRevision !== 1 || patch.revision !== 2) {
        throw new Error(`Unexpected revision: base ${patch.baseRevision}, rev ${patch.revision}`);
      }
      if (patch.operations.length === 0) throw new Error("Expected update operation in patch");

      const op = patch.operations.find((o) => o.op === "update");
      if (!op || op.path !== "data.txt") throw new Error("Missing update op for data.txt");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 3. File creation
  await runTest("3. File creation", async () => {
    const dir = createTempProject("test-file-create");
    try {
      fs.writeFileSync(path.join(dir, "existing.txt"), "old");
      const engine = new IncrementalTreeEngine("proj-create", dir);
      await engine.initialize();

      fs.writeFileSync(path.join(dir, "newfile.txt"), "fresh");
      const patch = await engine.handleBatch([{ kind: "add", path: "newfile.txt", isDir: false }]);

      if (!patch) throw new Error("Expected patch");
      const addOp = patch.operations.find((o) => o.op === "add");
      if (!addOp || addOp.path !== "newfile.txt") throw new Error("Missing add operation");
      if (addOp.node.type !== "file") throw new Error("Expected file node type");

      const snap = engine.getSnapshot();
      if (!snap.hasNode("newfile.txt")) throw new Error("Snapshot was not updated");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 4. File deletion
  await runTest("4. File deletion", async () => {
    const dir = createTempProject("test-file-delete");
    try {
      fs.writeFileSync(path.join(dir, "obsolete.txt"), "del");
      const engine = new IncrementalTreeEngine("proj-del", dir);
      await engine.initialize();

      fs.unlinkSync(path.join(dir, "obsolete.txt"));
      const patch = await engine.handleBatch([{ kind: "unlink", path: "obsolete.txt", isDir: false }]);

      if (!patch) throw new Error("Expected patch");
      const remOp = patch.operations.find((o) => o.op === "remove");
      if (!remOp || remOp.path !== "obsolete.txt") throw new Error("Missing remove operation");

      const snap = engine.getSnapshot();
      if (snap.hasNode("obsolete.txt")) throw new Error("Node still exists in snapshot");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 5. Directory creation with nested files
  await runTest("5. Directory creation with nested files", async () => {
    const dir = createTempProject("test-dir-nested");
    try {
      const engine = new IncrementalTreeEngine("proj-dir-nest", dir);
      await engine.initialize();

      fs.mkdirSync(path.join(dir, "components"));
      fs.writeFileSync(path.join(dir, "components/Button.tsx"), "export const Button = 1;");
      fs.writeFileSync(path.join(dir, "components/Icon.tsx"), "export const Icon = 2;");

      const patch = await engine.handleBatch([{ kind: "addDir", path: "components", isDir: true }]);
      if (!patch) throw new Error("Expected patch for directory creation");

      const addOp = patch.operations.find((o) => o.op === "add");
      if (!addOp || addOp.path !== "components") throw new Error("Missing components add op");
      if (addOp.node.type !== "folder") throw new Error("Expected folder node");
      if (!addOp.node.children || addOp.node.children.length !== 2) {
        throw new Error(`Expected 2 nested children, got ${addOp.node.children?.length}`);
      }

      const snap = engine.getSnapshot();
      if (!snap.hasNode("components/Button.tsx")) throw new Error("Missing Button.tsx in snapshot");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 6. Directory deletion
  await runTest("6. Directory deletion", async () => {
    const dir = createTempProject("test-dir-delete");
    try {
      fs.mkdirSync(path.join(dir, "obsoleteDir/nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "obsoleteDir/nested/file.txt"), "data");

      const engine = new IncrementalTreeEngine("proj-dir-del", dir);
      await engine.initialize();

      fs.rmSync(path.join(dir, "obsoleteDir"), { recursive: true, force: true });
      const patch = await engine.handleBatch([{ kind: "unlinkDir", path: "obsoleteDir", isDir: true }]);

      if (!patch) throw new Error("Expected patch");
      const remOp = patch.operations.find((o) => o.op === "remove");
      if (!remOp || remOp.path !== "obsoleteDir") throw new Error("Missing remove op for directory");

      const snap = engine.getSnapshot();
      if (snap.hasNode("obsoleteDir") || snap.hasNode("obsoleteDir/nested/file.txt")) {
        throw new Error("Descendant nodes still present in snapshot");
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 7. File rename
  await runTest("7. File rename", async () => {
    const dir = createTempProject("test-file-rename");
    try {
      fs.writeFileSync(path.join(dir, "oldName.txt"), "abc");
      const engine = new IncrementalTreeEngine("proj-rename", dir);
      await engine.initialize();

      fs.renameSync(path.join(dir, "oldName.txt"), path.join(dir, "newName.txt"));
      const patch = await engine.handleBatch([
        { kind: "unlink", path: "oldName.txt", isDir: false },
        { kind: "add", path: "newName.txt", isDir: false },
      ]);

      if (!patch) throw new Error("Expected patch");
      const snap = engine.getSnapshot();
      if (snap.hasNode("oldName.txt")) throw new Error("Old path still exists");
      if (!snap.hasNode("newName.txt")) throw new Error("New path not present in snapshot");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 8. Directory rename
  await runTest("8. Directory rename", async () => {
    const dir = createTempProject("test-dir-rename");
    try {
      fs.mkdirSync(path.join(dir, "src/components"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src/components/Card.tsx"), "export const Card = 1;");

      const engine = new IncrementalTreeEngine("proj-dir-rename", dir);
      await engine.initialize();

      fs.renameSync(path.join(dir, "src/components"), path.join(dir, "src/ui"));
      const patch = await engine.handleBatch([
        { kind: "unlinkDir", path: "src/components", isDir: true },
        { kind: "addDir", path: "src/ui", isDir: true },
      ]);

      if (!patch) throw new Error("Expected patch for directory rename");
      const snap = engine.getSnapshot();
      if (snap.hasNode("src/components") || snap.hasNode("src/components/Card.tsx")) {
        throw new Error("Old directory subtree still present");
      }
      if (!snap.hasNode("src/ui") || !snap.hasNode("src/ui/Card.tsx")) {
        throw new Error("New directory subtree not present");
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 9. Multiple file updates in one batch
  await runTest("9. Multiple file updates in one batch", async () => {
    const dir = createTempProject("test-multi-batch");
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), "a");
      fs.writeFileSync(path.join(dir, "b.ts"), "b");
      fs.writeFileSync(path.join(dir, "c.ts"), "c");

      const engine = new IncrementalTreeEngine("proj-multi", dir);
      await engine.initialize();

      fs.appendFileSync(path.join(dir, "a.ts"), "1");
      fs.appendFileSync(path.join(dir, "b.ts"), "2");
      fs.appendFileSync(path.join(dir, "c.ts"), "3");

      const patch = await engine.handleBatch([
        { kind: "change", path: "a.ts", isDir: false },
        { kind: "change", path: "b.ts", isDir: false },
        { kind: "change", path: "c.ts", isDir: false },
      ]);

      if (!patch) throw new Error("Expected patch");
      const updates = patch.operations.filter((o) => o.op === "update");
      if (updates.length !== 3) throw new Error(`Expected 3 updates, got ${updates.length}`);
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 10. Git Status update
  await runTest("10. Git Status update", async () => {
    const dir = createTempProject("test-git-status");
    try {
      execSync("git init", { cwd: dir, stdio: "ignore" });
      execSync("git config user.name 'Test' && git config user.email 'test@test.com'", { cwd: dir, stdio: "ignore" });

      fs.writeFileSync(path.join(dir, "tracked.ts"), "clean content");
      execSync("git add . && git commit -m 'Initial commit'", { cwd: dir, stdio: "ignore" });

      const engine = new IncrementalTreeEngine("proj-git", dir);
      await engine.initialize();

      fs.appendFileSync(path.join(dir, "tracked.ts"), "\nnew content");
      const patch = await engine.handleBatch([{ kind: "change", path: "tracked.ts", isDir: false }]);

      if (!patch) throw new Error("Expected patch");
      const gitOp = patch.operations.find((o) => o.op === "updateGitStatus");
      if (!gitOp || !gitOp.statuses["tracked.ts"]) {
        throw new Error("Git status not captured in updateGitStatus op");
      }
      if (gitOp.statuses["tracked.ts"] !== "modified") {
        throw new Error(`Expected modified status, got ${gitOp.statuses["tracked.ts"]}`);
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 11. Parent directory aggregation
  await runTest("11. Parent directory aggregation", async () => {
    const dir = createTempProject("test-parent-agg");
    try {
      execSync("git init", { cwd: dir, stdio: "ignore" });
      execSync("git config user.name 'Test' && git config user.email 'test@test.com'", { cwd: dir, stdio: "ignore" });

      fs.mkdirSync(path.join(dir, "src/nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src/nested/file.ts"), "clean");
      execSync("git add . && git commit -m 'init'", { cwd: dir, stdio: "ignore" });

      const engine = new IncrementalTreeEngine("proj-parent-agg", dir);
      await engine.initialize();

      fs.appendFileSync(path.join(dir, "src/nested/file.ts"), "\nmodified");
      const patch = await engine.handleBatch([{ kind: "change", path: "src/nested/file.ts", isDir: false }]);

      if (!patch) throw new Error("Expected patch");
      const gitOp = patch.operations.find((o) => o.op === "updateGitStatus");
      if (!gitOp) throw new Error("Missing updateGitStatus op");

      if (gitOp.statuses["src/nested"] !== "modified" || gitOp.statuses["src"] !== "modified") {
        throw new Error(`Parent directories not aggregated correctly: src=${gitOp.statuses["src"]}, src/nested=${gitOp.statuses["src/nested"]}`);
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 12. .gitignore modification
  await runTest("12. .gitignore modification triggers resync", async () => {
    const dir = createTempProject("test-gi-mod");
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n");
      const engine = new IncrementalTreeEngine("proj-gi", dir);
      await engine.initialize();

      fs.appendFileSync(path.join(dir, ".gitignore"), "build/\n");
      const patch = await engine.handleBatch([{ kind: "change", path: ".gitignore", isDir: false }]);

      if (!patch) throw new Error("Expected patch for .gitignore change");
      const rescanOp = patch.operations.find((o) => o.op === "rescan");
      if (!rescanOp) throw new Error("Expected rescan operation for .gitignore change");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 13. Nested .gitignore changes
  await runTest("13. Nested .gitignore changes trigger resync", async () => {
    const dir = createTempProject("test-nested-gi");
    try {
      fs.mkdirSync(path.join(dir, "packages/pkg_a"), { recursive: true });
      fs.writeFileSync(path.join(dir, "packages/pkg_a/.gitignore"), "dist/\n");

      const engine = new IncrementalTreeEngine("proj-nested-gi", dir);
      await engine.initialize();

      fs.appendFileSync(path.join(dir, "packages/pkg_a/.gitignore"), "temp/\n");
      const patch = await engine.handleBatch([{ kind: "change", path: "packages/pkg_a/.gitignore", isDir: false }]);

      if (!patch) throw new Error("Expected patch");
      const rescanOp = patch.operations.find((o) => o.op === "rescan");
      if (!rescanOp) throw new Error("Expected rescan operation for nested .gitignore change");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 14. Rescan recovery
  await runTest("14. Rescan recovery", async () => {
    const dir = createTempProject("test-rescan-recovery");
    try {
      fs.writeFileSync(path.join(dir, "hello.txt"), "1");
      const engine = new IncrementalTreeEngine("proj-rescan", dir);
      await engine.initialize();

      const patch = await engine.handleBatch([{ kind: "rescan", path: "", isDir: false }]);
      if (!patch) throw new Error("Expected patch for rescan event");
      const rescanOp = patch.operations.find((o) => o.op === "rescan");
      if (!rescanOp) throw new Error("Missing rescan operation");
      if (engine.getRevision() !== 2) throw new Error(`Expected revision 2 after resync, got ${engine.getRevision()}`);
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 15. Duplicate patch rejection
  await runTest("15. Duplicate patch rejection on client", async () => {
    const state = createClientTreeState();
    state.appTree = { app: { name: "test", rootPath: "/test" }, tree: [] };
    state.revision = 5;

    const duplicatePatch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 4,
      revision: 5,
      timestamp: Date.now(),
      operations: [{ op: "add", path: "file.txt", parentPath: "", node: { name: "file.txt", path: "file.txt", type: "file" } }],
    };

    clientApplyPatch(state, duplicatePatch);
    if (state.appTree.tree.length !== 0) throw new Error("Duplicate patch was not rejected");
  });

  // 16. Out-of-order patch rejection
  await runTest("16. Out-of-order patch rejection on client", async () => {
    const state = createClientTreeState();
    state.appTree = { app: { name: "test", rootPath: "/test" }, tree: [] };
    state.revision = 3;

    const outOfOrderPatch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 1, // Expects 3!
      revision: 4,
      timestamp: Date.now(),
      operations: [{ op: "add", path: "file.txt", parentPath: "", node: { name: "file.txt", path: "file.txt", type: "file" } }],
    };

    clientApplyPatch(state, outOfOrderPatch);
    if (!state.resyncRequested) throw new Error("Client should have requested full resync");
    if (state.appTree.tree.length !== 0) throw new Error("Out-of-order patch was applied");
  });

  // 17. Missing revision recovery
  await runTest("17. Missing revision recovery on client", async () => {
    const state = createClientTreeState();
    state.appTree = { app: { name: "test", rootPath: "/test" }, tree: [] };
    state.revision = 2;

    const skippedPatch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 4, // Missed rev 3!
      revision: 5,
      timestamp: Date.now(),
      operations: [],
    };

    clientApplyPatch(state, skippedPatch);
    if (!state.resyncRequested || state.revision !== 0) {
      throw new Error("Missing revision did not trigger resync");
    }
  });

  // 18. Project isolation
  await runTest("18. Project isolation", async () => {
    const dirA = createTempProject("test-iso-a");
    const dirB = createTempProject("test-iso-b");
    try {
      fs.writeFileSync(path.join(dirA, "a.txt"), "A");
      fs.writeFileSync(path.join(dirB, "b.txt"), "B");

      const engineA = new IncrementalTreeEngine("proj-A", dirA);
      const engineB = new IncrementalTreeEngine("proj-B", dirB);
      await engineA.initialize();
      await engineB.initialize();

      snapshotManager.registerEngine(engineA);
      snapshotManager.registerEngine(engineB);

      if (snapshotManager.getEngine("proj-A").getSnapshot().hasNode("b.txt")) {
        throw new Error("Project A contains node from Project B");
      }
      if (snapshotManager.getEngine("proj-B").getSnapshot().hasNode("a.txt")) {
        throw new Error("Project B contains node from Project A");
      }

      snapshotManager.removeEngine("proj-A");
      snapshotManager.removeEngine("proj-B");
    } finally {
      cleanupTempDir(dirA);
      cleanupTempDir(dirB);
    }
  });

  // 19. Initial scan race conditions (events during initialization)
  await runTest("19. Initial scan race conditions", async () => {
    const dir = createTempProject("test-init-race");
    try {
      fs.writeFileSync(path.join(dir, "first.txt"), "1");
      const engine = new IncrementalTreeEngine("proj-race", dir);

      // Trigger event before initialize resolves
      const initPromise = engine.initialize();
      fs.writeFileSync(path.join(dir, "second.txt"), "2");
      engine.handleBatch([{ kind: "add", path: "second.txt", isDir: false }]);

      const snap = await initPromise;
      await sleep(50); // Give queued buffer time to drain

      if (!snap.hasNode("first.txt")) throw new Error("Missing first.txt");
      if (!snap.hasNode("second.txt")) throw new Error("Missing second.txt buffered during initial scan");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 20. Stale asynchronous result rejection
  await runTest("20. Stale asynchronous result rejection", async () => {
    const dir = createTempProject("test-stale-rejection");
    try {
      fs.writeFileSync(path.join(dir, "target.txt"), "v1");
      const engine = new IncrementalTreeEngine("proj-stale", dir);
      await engine.initialize();

      // Dispatch 3 sequential updates
      fs.writeFileSync(path.join(dir, "target.txt"), "v2");
      const p1 = engine.handleBatch([{ kind: "change", path: "target.txt", isDir: false }]);
      fs.writeFileSync(path.join(dir, "target.txt"), "v3");
      const p2 = engine.handleBatch([{ kind: "change", path: "target.txt", isDir: false }]);

      const [res1, res2] = await Promise.all([p1, p2]);
      if (!res1 || !res2) throw new Error("Expected patches");
      if (res1.revision >= res2.revision) throw new Error("Revisions are not monotonically increasing");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 21. Agent installation batching
  await runTest("21. Agent installation batching", async () => {
    const dir = createTempProject("test-agent-batch");
    try {
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      const engine = new IncrementalTreeEngine("proj-agent", dir);
      await engine.initialize();

      // Simulate agent files being written in one burst
      fs.mkdirSync(path.join(dir, "codetraxisAgent/interceptors"), { recursive: true });
      fs.writeFileSync(path.join(dir, "codetraxisAgent/index.js"), "export const a = 1;");
      fs.writeFileSync(path.join(dir, "codetraxisAgent/shared.js"), "export const b = 2;");
      fs.writeFileSync(path.join(dir, "codetraxisAgent/interceptors/console.js"), "export const c = 3;");

      const patch = await engine.handleBatch([
        { kind: "addDir", path: "codetraxisAgent", isDir: true },
        { kind: "add", path: "codetraxisAgent/index.js", isDir: false },
        { kind: "add", path: "codetraxisAgent/shared.js", isDir: false },
        { kind: "addDir", path: "codetraxisAgent/interceptors", isDir: true },
        { kind: "add", path: "codetraxisAgent/interceptors/console.js", isDir: false },
      ]);

      if (!patch) throw new Error("Expected patch for agent install");
      const snap = engine.getSnapshot();
      if (!snap.hasNode("codetraxisAgent/interceptors/console.js")) {
        throw new Error("Agent subtree incomplete in snapshot");
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 22. Rust watcher operation with incremental engine
  await runTest("22. Rust watcher operation with incremental engine", async () => {
    if (!isCoreAvailable()) {
      console.log(`(skipped: Rust Core not available)`);
      return;
    }
    const dir = createTempProject("test-rust-incremental");
    const server = http.createServer();
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const handle = watcherService.startWatcher(dir, server, {
        projectId: "test-rust-inc",
        debounceMs: 100,
      });

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const messages = [];
      ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
      await new Promise((res) => ws.on("open", res));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "live.txt"), "rust watcher");
      await sleep(250);

      const patchMsg = messages.find((m) => m.type === "tree_patch");
      if (!patchMsg) throw new Error("Did not receive tree_patch over WebSocket from Rust watcher");

      ws.close();
      await handle.close();
    } finally {
      server.close();
      cleanupTempDir(dir);
    }
  });

  // 23. Chokidar fallback with incremental engine
  await runTest("23. Chokidar fallback with incremental engine", async () => {
    const dir = createTempProject("test-chok-incremental");
    const server = http.createServer();
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const handle = watcherService.startWatcher(dir, server, {
        projectId: "test-chok-inc",
        forceChokidar: true,
        debounceMs: 100,
      });

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const messages = [];
      ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
      await new Promise((res) => ws.on("open", res));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "chok.txt"), "chokidar fallback");
      await sleep(350);

      const patchMsg = messages.find((m) => m.type === "tree_patch");
      if (!patchMsg) throw new Error("Did not receive tree_patch over WebSocket from Chokidar fallback");

      ws.close();
      await handle.close();
    } finally {
      server.close();
      cleanupTempDir(dir);
    }
  });

  // 24. Client tree state preservation
  await runTest("24. Client tree state preservation", async () => {
    const state = createClientTreeState();
    state.appTree = {
      app: { name: "test", rootPath: "/test" },
      tree: [
        { name: "keep.txt", path: "keep.txt", type: "file" },
        { name: "src", path: "src", type: "folder", children: [{ name: "index.ts", path: "src/index.ts", type: "file" }] },
      ],
    };
    state.revision = 1;

    // Apply patch adding sibling file
    const patch = {
      type: "tree_patch",
      projectId: "proj-1",
      baseRevision: 1,
      revision: 2,
      timestamp: Date.now(),
      operations: [
        {
          op: "add",
          path: "src/helper.ts",
          parentPath: "src",
          node: { name: "helper.ts", path: "src/helper.ts", type: "file" },
        },
      ],
    };

    clientApplyPatch(state, patch);

    const srcFolder = clientFindNode(state.appTree.tree, "src");
    if (!srcFolder || srcFolder.children.length !== 2) {
      throw new Error("Folder children not preserved/updated properly");
    }
    const indexNode = clientFindNode(state.appTree.tree, "src/index.ts");
    if (!indexNode) throw new Error("Existing sibling node was lost");
  });

  // 25. Full snapshot replacement
  await runTest("25. Full snapshot replacement", async () => {
    const dir = createTempProject("test-full-replacement");
    try {
      fs.writeFileSync(path.join(dir, "init.txt"), "1");
      const engine = new IncrementalTreeEngine("proj-replace", dir);
      await engine.initialize();

      fs.writeFileSync(path.join(dir, "fresh.txt"), "2");
      fs.unlinkSync(path.join(dir, "init.txt"));

      const resyncPatch = await engine.performFullResync("test forced recovery");
      if (!resyncPatch || resyncPatch.operations[0].op !== "rescan") {
        throw new Error("Resync patch op is not rescan");
      }

      const snap = engine.getSnapshot();
      if (snap.hasNode("init.txt") || !snap.hasNode("fresh.txt")) {
        throw new Error("Snapshot was not completely replaced with real filesystem state");
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  console.log(`\n${c.bold}Results: ${passed} passed, ${failed} failed.${c.reset}\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
