#!/usr/bin/env node

/**
 * CodeTraxis — Watcher Integration, Deduplication & Verification Suite
 *
 * Exhaustively tests the native notify watcher implementation, event normalization,
 * .gitignore integration, dynamic reloading, event deduplication / coalescing,
 * logging levels, agent transactions, and watcherService fallback.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const WebSocket = require("ws");

const rootDir = path.resolve(__dirname, "..");
const core = require(path.join(rootDir, "server/dist/native/codetraxisCore.js"));
const watcherService = require(path.join(rootDir, "server/dist/utils/watcher/watcherService.js"));
const { EventCoalescer } = require(path.join(rootDir, "server/dist/utils/watcher/eventCoalescer.js"));
const { WatcherLogger } = require(path.join(rootDir, "server/dist/utils/watcher/watcherLogger.js"));
const { installAgent, removeAgent } = require(path.join(rootDir, "server/dist/utils/agent/agentInstaller.js"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let testDirIndex = 0;
function createTempDir(prefix = "codetraxis-watch-test") {
  const dir = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${testDirIndex++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

const c = {
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (!condition) {
    failed++;
    console.error(`  ${c.red}✗${c.reset} ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runTest(name, fn) {
  process.stdout.write(`• Testing: ${name}... `);
  try {
    await fn();
    passed++;
    console.log(`${c.green}PASSED${c.reset}`);
  } catch (err) {
    console.log(`${c.red}FAILED${c.reset}`);
    console.error(err);
  }
}

async function main() {
  console.log(`\n${c.bold}${c.cyan}=== CodeTraxis Watcher Integration & Verification Suite ===${c.reset}\n`);

  // Ensure Rust Core is loaded
  if (!core.isCoreAvailable()) {
    console.error(`${c.red}Fatal: Rust Core native addon not available.${c.reset}`);
    process.exit(1);
  }

  // 1. Lifecycle test
  await runTest("NativeWatcher lifecycle (start, isActive, stop)", async () => {
    const dir = createTempDir("lifecycle");
    try {
      const watcher = core.startProjectWatcher(dir, {}, () => {});
      assert(watcher.isActive() === true, "Watcher should be active after start");
      watcher.stop();
      assert(watcher.isActive() === false, "Watcher should be inactive after stop");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 2. File creation
  await runTest("File creation detection ('add' event)", async () => {
    const dir = createTempDir("create-file");
    try {
      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "new-file.txt"), "hello world");
      await sleep(250);

      const addEv = events.find((e) => e.kind === "add" && e.path === "new-file.txt");
      assert(addEv !== undefined, "Should receive 'add' event for new-file.txt");
      assert(addEv.isDir === false, "isDir should be false for file");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 3. File modification
  await runTest("File modification detection ('change' event)", async () => {
    const dir = createTempDir("mod-file");
    try {
      const filePath = path.join(dir, "edit-me.js");
      fs.writeFileSync(filePath, "const x = 1;");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      fs.appendFileSync(filePath, "\nconsole.log(x);");
      await sleep(250);

      const changeEv = events.find((e) => e.kind === "change" && e.path === "edit-me.js");
      assert(changeEv !== undefined, "Should receive 'change' event for edit-me.js");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 4. File deletion
  await runTest("File deletion detection ('unlink' event)", async () => {
    const dir = createTempDir("del-file");
    try {
      const filePath = path.join(dir, "delete-me.txt");
      fs.writeFileSync(filePath, "temporary");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      fs.unlinkSync(filePath);
      await sleep(250);

      const unlinkEv = events.find((e) => e.kind === "unlink" && e.path === "delete-me.txt");
      assert(unlinkEv !== undefined, "Should receive 'unlink' event for delete-me.txt");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 5. Directory creation & deletion
  await runTest("Directory creation and deletion ('addDir', 'unlinkDir')", async () => {
    const dir = createTempDir("dir-ops");
    try {
      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      const subDir = path.join(dir, "subfolder");
      fs.mkdirSync(subDir);
      await sleep(250);

      const addDirEv = events.find((e) => e.kind === "addDir" && e.path === "subfolder");
      assert(addDirEv !== undefined, "Should receive 'addDir' event for subfolder");
      assert(addDirEv.isDir === true, "isDir should be true for folder");

      fs.rmdirSync(subDir);
      await sleep(250);

      const unlinkDirEv = events.find((e) => e.kind === "unlinkDir" && e.path === "subfolder");
      assert(unlinkDirEv !== undefined, "Should receive 'unlinkDir' event for subfolder");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 6. File rename
  await runTest("File rename detection ('rename' or add+unlink)", async () => {
    const dir = createTempDir("rename");
    try {
      const oldPath = path.join(dir, "before.txt");
      const newPath = path.join(dir, "after.txt");
      fs.writeFileSync(oldPath, "rename content");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      fs.renameSync(oldPath, newPath);
      await sleep(250);

      const hasRenameOrRelink = events.some(
        (e) => e.kind === "rename" || (e.kind === "add" && e.path === "after.txt")
      );
      assert(hasRenameOrRelink, "Should detect rename or add on destination path");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 7. Default exclusions (node_modules, .git, .DS_Store, sockets)
  await runTest("Default exclusions (node_modules, .git, .DS_Store, *.sock)", async () => {
    const dir = createTempDir("exclusions");
    try {
      const events = [];
      const watcher = core.startProjectWatcher(dir, {}, (ev) => events.push(ev));
      await sleep(150);

      fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules/pkg/index.js"), "module");
      fs.mkdirSync(path.join(dir, ".git/objects"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".git/HEAD"), "ref: refs/heads/master");
      fs.writeFileSync(path.join(dir, ".DS_Store"), "apple metadata");
      fs.writeFileSync(path.join(dir, "valid.js"), "const valid = true;");
      await sleep(250);

      const excludedEvents = events.filter(
        (e) =>
          e.path.startsWith("node_modules") ||
          e.path.startsWith(".git") ||
          e.path.endsWith(".DS_Store")
      );
      assert(excludedEvents.length === 0, `Expected 0 events for default exclusions, got ${excludedEvents.length}`);

      const validEv = events.find((e) => e.path === "valid.js");
      assert(validEv !== undefined, "Valid file must be reported");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 8. Custom exclusions
  await runTest("Custom exclusions via options.exclude", async () => {
    const dir = createTempDir("custom-ex");
    try {
      const events = [];
      const watcher = core.startProjectWatcher(
        dir,
        { exclude: ["dist", "coverage", "*.log"] },
        (ev) => events.push(ev)
      );
      await sleep(150);

      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, "dist/bundle.js"), "bundled");
      fs.writeFileSync(path.join(dir, "debug.log"), "error log");
      fs.writeFileSync(path.join(dir, "src.ts"), "export const a = 1;");
      await sleep(250);

      const customExcluded = events.filter(
        (e) => e.path.startsWith("dist") || e.path.endsWith(".log")
      );
      assert(customExcluded.length === 0, "Custom excluded paths should produce no events");

      const srcEv = events.find((e) => e.path === "src.ts");
      assert(srcEv !== undefined, "Non-excluded file should emit event");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 9. Root .gitignore rules
  await runTest("Root .gitignore pattern enforcement", async () => {
    const dir = createTempDir("root-gitignore");
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "*.cache\nbuild/\n");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, { respectGitignore: true }, (ev) => events.push(ev));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "app.cache"), "cached data");
      fs.mkdirSync(path.join(dir, "build"), { recursive: true });
      fs.writeFileSync(path.join(dir, "build/out.js"), "built");
      fs.writeFileSync(path.join(dir, "main.js"), "code");
      await sleep(250);

      const ignoredEvents = events.filter(
        (e) => e.path.endsWith(".cache") || e.path.startsWith("build")
      );
      assert(ignoredEvents.length === 0, "Gitignored files must not emit events");

      const mainEv = events.find((e) => e.path === "main.js");
      assert(mainEv !== undefined, "Tracked file main.js must emit event");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 10. .gitignore negation pattern (!keep.txt)
  await runTest(".gitignore negation patterns (!keep.txt)", async () => {
    const dir = createTempDir("gitignore-negation");
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "*.tmp\n!keep.tmp\n");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, { respectGitignore: true }, (ev) => events.push(ev));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "drop.tmp"), "ignore me");
      fs.writeFileSync(path.join(dir, "keep.tmp"), "keep me!");
      await sleep(250);

      const dropEv = events.find((e) => e.path === "drop.tmp");
      const keepEv = events.find((e) => e.path === "keep.tmp");

      assert(dropEv === undefined, "drop.tmp should be ignored");
      assert(keepEv !== undefined, "keep.tmp should NOT be ignored due to negation rule");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 11. Nested .gitignore files
  await runTest("Nested .gitignore rules in subdirectories", async () => {
    const dir = createTempDir("nested-gitignore");
    try {
      const subDir = path.join(dir, "packages/ui");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, ".gitignore"), "*.secret\n");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, { respectGitignore: true }, (ev) => events.push(ev));
      await sleep(150);

      fs.writeFileSync(path.join(subDir, "key.secret"), "supersecret");
      fs.writeFileSync(path.join(subDir, "button.tsx"), "export const Button = () => null;");
      await sleep(250);

      const secretEv = events.find((e) => e.path.includes("key.secret"));
      assert(secretEv === undefined, "Nested .gitignore should filter key.secret");

      const buttonEv = events.find((e) => e.path === "packages/ui/button.tsx");
      assert(buttonEv !== undefined, "button.tsx in nested package should be tracked");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // 12. Dynamic .gitignore reload at runtime
  await runTest("Dynamic .gitignore reload at runtime", async () => {
    const dir = createTempDir("dynamic-gitignore");
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "initial.txt\n");
      await sleep(150);

      const events = [];
      const watcher = core.startProjectWatcher(dir, { respectGitignore: true }, (ev) => events.push(ev));
      await sleep(150);

      // Now dynamically update .gitignore to also ignore newly_ignored.txt
      fs.writeFileSync(path.join(dir, ".gitignore"), "initial.txt\nnewly_ignored.txt\n");
      await sleep(200);

      events.length = 0; // Clear events

      fs.writeFileSync(path.join(dir, "newly_ignored.txt"), "should be ignored dynamically");
      fs.writeFileSync(path.join(dir, "still_tracked.txt"), "should be tracked");
      await sleep(250);

      const ignoredEv = events.find((e) => e.path === "newly_ignored.txt");
      const trackedEv = events.find((e) => e.path === "still_tracked.txt");

      assert(ignoredEv === undefined, "newly_ignored.txt must be ignored after dynamic reload");
      assert(trackedEv !== undefined, "still_tracked.txt must be tracked");
      watcher.stop();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // ─── 17 Specific Hardening & Optimization Scenarios ────────────────────────

  // S1: Normal mode does not print individual file events
  await runTest("S1: Normal mode does not print individual file events", async () => {
    const dir = createTempDir("s1-normal-mode");
    let logsLogged = 0;
    const origLog = console.log;
    console.log = () => { logsLogged++; };

    try {
      const handle = watcherService.startWatcher(dir, undefined, { logLevel: "normal", debounceMs: 100 });
      await sleep(100);

      fs.writeFileSync(path.join(dir, "quiet.txt"), "no noise");
      await sleep(200);

      console.log = origLog;
      assert(logsLogged === 0, `Normal mode must not print file events (got ${logsLogged} logs)`);
      await handle.close();
    } finally {
      console.log = origLog;
      cleanupTempDir(dir);
    }
  });

  // S2: Debug mode prints detailed event information
  await runTest("S2: Debug mode prints detailed event information", async () => {
    const dir = createTempDir("s2-debug-mode");
    const captured = [];
    const origLog = console.log;
    console.log = (...args) => { captured.push(args.join(" ")); };

    try {
      const handle = watcherService.startWatcher(dir, undefined, { logLevel: "debug", debounceMs: 100 });
      await sleep(100);

      fs.writeFileSync(path.join(dir, "debug-file.txt"), "verbose info");
      await sleep(200);

      const hasDebugLine = captured.some((l) => l.includes("debug-file.txt") && (l.includes("add") || l.includes("change")));
      assert(hasDebugLine, "Debug mode must log detailed event with path and kind");
      await handle.close();
      console.log = origLog;
    } finally {
      console.log = origLog;
      cleanupTempDir(dir);
    }
  });

  // S3: Repeated file modifications are coalesced
  await runTest("S3: Repeated file modifications are coalesced", async () => {
    const coalescer = new EventCoalescer();
    const p = "src/component.tsx";

    coalescer.recordEvent("change", p, false);
    const r2 = coalescer.recordEvent("change", p, false);
    const r3 = coalescer.recordEvent("change", p, false);

    assert(r2.isCoalesced === true, "Second change must be marked coalesced");
    assert(r3.isCoalesced === true, "Third change must be marked coalesced");
    assert(r3.totalForPath === 3, "Total events for path must be 3");

    const summary = coalescer.flush();
    assert(summary.fileChanges.length === 1, "Flush must contain exactly 1 unique path");
    assert(summary.fileChanges[0] === p, "Path must match target");
    assert(summary.coalescedCount === 2, "2 events should have been coalesced");
  });

  // S4: Different file paths remain independent
  await runTest("S4: Different file paths remain independent", async () => {
    const coalescer = new EventCoalescer();
    coalescer.recordEvent("change", "fileA.ts", false);
    coalescer.recordEvent("change", "fileB.ts", false);
    coalescer.recordEvent("change", "fileC.ts", false);

    const summary = coalescer.flush();
    assert(summary.fileChanges.length === 3, `Expected 3 independent file changes, got ${summary.fileChanges.length}`);
    assert(summary.fileChanges.includes("fileA.ts"), "Must include fileA.ts");
    assert(summary.fileChanges.includes("fileB.ts"), "Must include fileB.ts");
    assert(summary.fileChanges.includes("fileC.ts"), "Must include fileC.ts");
  });

  // S5: Create followed by modification preserves correct final state
  await runTest("S5: Create followed by modification preserves correct final state", async () => {
    const coalescer = new EventCoalescer();
    const p = "src/newFile.ts";
    coalescer.recordEvent("add", p, false);
    const r2 = coalescer.recordEvent("change", p, false);

    assert(r2.currentKind === "add", "add + change must preserve 'add' state");
    const summary = coalescer.flush();
    assert(summary.treeChanged === true, "treeChanged must be true for added file");
    assert(summary.fileChanges.includes(p), "fileChanges must include added file");
  });

  // S6: Create followed by delete is handled correctly
  await runTest("S6: Create followed by delete is handled correctly (cancelled ephemeral)", async () => {
    const coalescer = new EventCoalescer();
    const p = "temp-scratch.tmp";
    coalescer.recordEvent("add", p, false);
    const r2 = coalescer.recordEvent("unlink", p, false);

    assert(r2.currentKind === "cancelled", "add + unlink must transition to cancelled");
    const summary = coalescer.flush();
    assert(!summary.fileChanges.includes(p), "Ephemeral cancelled file must NOT be in fileChanges");
    assert(summary.treeChanged === true, "treeChanged still true to ensure sync");
  });

  // S7: Rename operations are handled correctly
  await runTest("S7: Rename operations are handled correctly", async () => {
    const coalescer = new EventCoalescer();
    const p = "renamed.js";
    coalescer.recordEvent("rename", p, false);
    coalescer.recordEvent("change", p, false);

    const summary = coalescer.flush();
    assert(summary.treeChanged === true, "Rename must trigger treeChanged");
    assert(summary.fileChanges.includes(p), "Rename destination must be in fileChanges");
  });

  // S8: Atomic editor saves do not generate excessive notifications
  await runTest("S8: Atomic editor saves do not generate excessive notifications", async () => {
    const coalescer = new EventCoalescer();
    const target = "src/app.ts";
    const tempFile = "src/.app.ts.tmp";

    // Step 1: editor creates temporary file
    coalescer.recordEvent("add", tempFile, false);
    coalescer.recordEvent("change", tempFile, false);

    // Step 2: editor unlinks target, moves temp to target
    coalescer.recordEvent("unlink", target, false);
    coalescer.recordEvent("add", target, false);
    coalescer.recordEvent("unlink", tempFile, false);

    const summary = coalescer.flush();
    assert(!summary.fileChanges.includes(tempFile), "Temp file should be cancelled");
    assert(summary.fileChanges.includes(target), "Target file must be in fileChanges");
    assert(summary.fileChanges.length === 1, "Only target file should be emitted");
  });

  // S9: Directory creation and nested file creation remain visible
  await runTest("S9: Directory creation and nested file creation remain visible", async () => {
    const dir = createTempDir("s9-dir-nested");
    try {
      const coalescer = new EventCoalescer();
      coalescer.recordEvent("addDir", "components/sub", true);
      coalescer.recordEvent("add", "components/sub/Button.tsx", false);

      const summary = coalescer.flush();
      assert(summary.treeChanged === true, "Directory creation must trigger treeChanged");
      assert(summary.fileChanges.includes("components/sub/Button.tsx"), "Nested file must be in fileChanges");
    } finally {
      cleanupTempDir(dir);
    }
  });

  // S10: CodeTraxis Agent installation does not create excessive terminal logs
  await runTest("S10: CodeTraxis Agent installation does not create excessive terminal logs", async () => {
    const dir = createTempDir("s10-agent-quiet");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "mock-app", dependencies: { react: "^18.0.0", vite: "^5.0.0" } }, null, 2)
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/main.tsx"),
      `import React from 'react';\nimport ReactDOM from 'react-dom/client';\nReactDOM.createRoot(document.getElementById('root')).render(<div />);\n`
    );

    let logsCount = 0;
    const origLog = console.log;

    try {
      const handle = watcherService.startWatcher(dir, undefined, { logLevel: "normal", debounceMs: 100 });
      await sleep(100);

      console.log = () => { logsCount++; };
      watcherService.beginAgentTransaction();
      const res = await installAgent(dir, "test-s10-id");
      watcherService.endAgentTransaction();
      await sleep(250);

      console.log = origLog;
      assert(res.success === true, "Agent install must succeed");
      assert(logsCount === 0, `Agent installation must produce 0 terminal logs in normal mode (got ${logsCount})`);
      await handle.close();
    } finally {
      console.log = origLog;
      cleanupTempDir(dir);
    }
  });

  // S11: File Tree still updates after Agent installation
  await runTest("S11: File Tree still updates after Agent installation (WebSocket event sent)", async () => {
    const dir = createTempDir("s11-tree-update");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "mock-app", dependencies: { react: "^18.0.0", vite: "^5.0.0" } }, null, 2)
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/main.tsx"),
      `import React from 'react';\nimport ReactDOM from 'react-dom/client';\nReactDOM.createRoot(document.getElementById('root')).render(<div />);\n`
    );

    const server = http.createServer();
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const handle = watcherService.startWatcher(dir, server, { debounceMs: 100 });
      const wsEvents = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on("message", (d) => wsEvents.push(JSON.parse(d.toString())));
      await new Promise((res) => ws.on("open", res));
      await sleep(150);
      wsEvents.length = 0;

      watcherService.beginAgentTransaction();
      const res = await installAgent(dir, "test-s11-id");
      watcherService.endAgentTransaction();
      await sleep(350);

      assert(res.success === true, "Agent install must succeed");
      const hasTreeChanged = wsEvents.some((e) => e.type === "tree_changed" || e.type === "tree_patch");
      assert(hasTreeChanged, "WebSocket must receive tree_changed or tree_patch after agent installation");

      ws.close();
      await handle.close();
    } finally {
      server.close();
      cleanupTempDir(dir);
    }
  });

  // S12: Ordinary user file modifications still update the File Tree
  await runTest("S12: Ordinary user file modifications still update the File Tree", async () => {
    const dir = createTempDir("s12-user-mod");
    const server = http.createServer();
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const handle = watcherService.startWatcher(dir, server, { debounceMs: 100 });
      const wsEvents = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on("message", (d) => wsEvents.push(JSON.parse(d.toString())));
      await new Promise((res) => ws.on("open", res));
      await sleep(150);

      fs.writeFileSync(path.join(dir, "userCode.ts"), "export const val = 1;");
      await sleep(300);

      const hasTreeChanged = wsEvents.some((e) => e.type === "tree_changed" || e.type === "tree_patch");
      const hasFileChanged = wsEvents.some((e) => e.type === "file_changed" && e.path === "userCode.ts");
      assert(hasTreeChanged, "User file creation must trigger tree_changed or tree_patch");
      assert(hasFileChanged, "User file creation must trigger file_changed");

      ws.close();
      await handle.close();
    } finally {
      server.close();
      cleanupTempDir(dir);
    }
  });

  // S13: .gitignore changes are still detected
  await runTest("S13: .gitignore changes are still detected", async () => {
    const dir = createTempDir("s13-gi-detect");
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
      const handle = watcherService.startWatcher(dir, undefined, { debounceMs: 100 });
      await sleep(150);

      // Dynamically add another pattern
      fs.appendFileSync(path.join(dir, ".gitignore"), "\nsecond.txt\n");
      await sleep(200);

      const metrics = handle.getMetrics();
      assert(metrics.rawEventsReceived > 0, "Changes to .gitignore must be captured by watcher");
      await handle.close();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // S14: rescan events are never silently discarded
  await runTest("S14: rescan events are never silently discarded", async () => {
    const coalescer = new EventCoalescer();
    const r = coalescer.recordEvent("rescan", "", false);
    assert(r.kind === "rescan", "recordEvent must return rescan kind");

    const summary = coalescer.flush();
    assert(summary.treeChanged === true, "rescan must force treeChanged = true");
  });

  // S15: Rust watcher fallback to Chokidar still works
  await runTest("S15: Rust watcher fallback to Chokidar still works (forceChokidar: true)", async () => {
    const dir = createTempDir("s15-fallback");
    try {
      const handle = watcherService.startWatcher(dir, undefined, { forceChokidar: true, debounceMs: 100 });
      assert(handle.backend === "chokidar", "Handle must use chokidar backend");
      await handle.ready();

      fs.writeFileSync(path.join(dir, "fallback.txt"), "hello chokidar");
      await sleep(300);

      const metrics = handle.getMetrics();
      assert(metrics.rawEventsReceived > 0, "Chokidar must capture and route events to coalescer");
      await handle.close();
    } finally {
      cleanupTempDir(dir);
    }
  });

  // S16: Multiple projects remain isolated
  await runTest("S16: Multiple projects remain isolated", async () => {
    const dir1 = createTempDir("s16-p1");
    const dir2 = createTempDir("s16-p2");
    try {
      const handle1 = watcherService.startWatcher(dir1, undefined, { debounceMs: 100 });
      await sleep(100);

      fs.writeFileSync(path.join(dir1, "p1-file.txt"), "project 1 data");
      await sleep(200);

      const m1 = handle1.getMetrics();
      assert(m1.rawEventsReceived > 0, "Project 1 must receive its events");

      // Switch to project 2
      const handle2 = watcherService.startWatcher(dir2, undefined, { debounceMs: 100 });
      await sleep(100);

      fs.writeFileSync(path.join(dir2, "p2-file.txt"), "project 2 data");
      await sleep(200);

      const m2 = handle2.getMetrics();
      assert(m2.rawEventsReceived > 0, "Project 2 must receive its events");

      const p1Before = handle1.getMetrics().rawEventsReceived;
      fs.writeFileSync(path.join(dir1, "p1-still-watched.txt"), "still active");
      await sleep(200);
      assert(
        handle1.getMetrics().rawEventsReceived > p1Before,
        "Opening project 2 must not stop project 1 watcher"
      );

      await handle1.close();
      await handle2.close();
    } finally {
      await watcherService.stopWatcher();
      cleanupTempDir(dir1);
      cleanupTempDir(dir2);
    }
  });

  // S17: Stopping a watcher clears pending debounce timers and event buffers
  await runTest("S17: Stopping a watcher clears pending debounce timers and event buffers", async () => {
    const dir = createTempDir("s17-cleanup");
    try {
      const handle = watcherService.startWatcher(dir, undefined, { debounceMs: 500 });
      await sleep(100);

      // Trigger write that queues debounce timer
      fs.writeFileSync(path.join(dir, "will-be-cancelled.txt"), "data");
      await sleep(50);

      // Close watcher while debounce timer is still pending
      await handle.close();

      const metrics = handle.getMetrics();
      assert(metrics.activeEntriesCount === 0, "Accumulator must be completely empty after close");
    } finally {
      cleanupTempDir(dir);
    }
  });

  await runTest("S18: Chokidar fallback watches paths deeper than ten levels", async () => {
    const dir = createTempDir("s18-deep-fallback");
    try {
      const handle = watcherService.startWatcher(dir, undefined, {
        forceChokidar: true,
        debounceMs: 50,
      });
      await handle.ready();
      const deepDir = path.join(dir, ...Array.from({ length: 14 }, (_, i) => `d${i}`));
      fs.mkdirSync(deepDir, { recursive: true });
      await sleep(150);
      const before = handle.getMetrics().rawEventsReceived;
      fs.writeFileSync(path.join(deepDir, "deep.ts"), "export const deep = true;");
      await sleep(250);
      assert(
        handle.getMetrics().rawEventsReceived > before,
        "Deep fallback file changes must be observed"
      );
      await handle.close();
    } finally {
      cleanupTempDir(dir);
    }
  });

  await runTest("S19: Event accumulation overflow degrades to authoritative rescan", async () => {
    const coalescer = new EventCoalescer();
    for (let i = 0; i <= 10_000; i++) {
      coalescer.recordEvent("change", `src/file-${i}.ts`, false);
    }
    const metrics = coalescer.getMetrics();
    const summary = coalescer.flush();
    assert(metrics.overflowRecoveries === 1, "Overflow recovery must be observable");
    assert(summary.events.some((event) => event.kind === "rescan"), "Overflow must schedule rescan");
    assert(summary.treeChanged === true, "Overflow rescan must invalidate the tree");
  });

  console.log(`\n${c.bold}Results: ${passed} passed, ${failed} failed.${c.reset}`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unhandled test suite error:", err);
  process.exit(1);
});
