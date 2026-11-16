#!/usr/bin/env node

/**
 * CodeTraxis — Phase 3.6: High-Scale Tree Synchronization & Stress Benchmark
 *
 * Measures performance across scale tiers:
 *  - CodeTraxis Repo (~300 files)
 *  - 1,000 files
 *  - 10,000 files
 *  - 20,000 files
 *
 * Metrics:
 *  - Baseline Full Scan vs Incremental Initialization
 *  - Single-file modification latency (event -> patch)
 *  - Network payload reduction (Full Tree JSON vs Patch JSON)
 *  - Client Redux patch application latency (Fast Path-guided lookup)
 *  - Event loop lag (ms)
 *  - Memory footprint (RSS delta MB)
 *  - Targeted Git status latency vs Repository-wide Git status
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const { IncrementalTreeEngine } = require(path.join(rootDir, "server/dist/utils/tree/incrementalTreeEngine.js"));
const { buildTreeAsync } = require(path.join(rootDir, "server/dist/utils/file/buildTree.js"));
const { getGitStatusForPaths } = require(path.join(rootDir, "server/dist/utils/tree/gitStatusTracker.js"));
const { getGitStatusMap } = require(path.join(rootDir, "server/dist/utils/git/getGitStatus.js"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  red: "\x1b[31m",
};

function createSyntheticProject(fileCount, maxDepth = 4) {
  const dir = path.join(os.tmpdir(), `codetraxis-scale-${fileCount}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `synthetic-${fileCount}`, private: true }, null, 2)
  );
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n*.log\n");

  try {
    execSync("git init -q", { cwd: dir });
    execSync("git config user.email 'bench@codetraxis.local'", { cwd: dir });
    execSync("git config user.name 'Benchmark'", { cwd: dir });
  } catch (_) {}

  // Generate directory tree
  const folders = ["src", "src/components", "src/utils", "src/hooks", "src/services", "src/models"];
  if (fileCount >= 1000) {
    for (let f = 0; f < 15; f++) {
      folders.push(`src/feature_${f}`, `src/feature_${f}/sub_${f}`);
    }
  }
  if (fileCount >= 10000) {
    for (let f = 0; f < 50; f++) {
      folders.push(`packages/pkg_${f}`, `packages/pkg_${f}/src`, `packages/pkg_${f}/src/internal`);
    }
  }

  for (const folder of folders) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
  }

  for (let i = 0; i < fileCount; i++) {
    const folder = folders[i % folders.length];
    const fileName = `item_${i}.ts`;
    fs.writeFileSync(path.join(dir, folder, fileName), `export const value_${i} = ${i};\n`);
  }

  try {
    execSync("git add . && git commit -m 'initial commit' -q", { cwd: dir });
  } catch (_) {}

  return { dir, targetFile: path.join(dir, folders[0], "item_0.ts"), relTarget: `${folders[0]}/item_0.ts` };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

async function measureEventLoopLag() {
  const start = performance.now();
  return new Promise((resolve) => {
    setImmediate(() => {
      resolve(performance.now() - start);
    });
  });
}

// ─── Fast Client Redux Simulation ──────────────────────────────────────────────
function clientFindNodeFast(rootNodes, targetPath) {
  if (!targetPath || !rootNodes || rootNodes.length === 0) return null;
  const segments = targetPath.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
  let current = rootNodes;
  let accum = "";
  for (let i = 0; i < segments.length; i++) {
    accum = accum ? `${accum}/${segments[i]}` : segments[i];
    const isLeaf = i === segments.length - 1;
    const match = current.find((n) => n.path === accum || n.name === segments[i]);
    if (!match) return null;
    if (isLeaf) return match;
    if (match.type === "folder" && match.children) current = match.children;
    else return null;
  }
  return null;
}

function clientApplyPatchInPlace(tree, patch) {
  for (const op of patch.operations) {
    if (op.op === "update") {
      const node = clientFindNodeFast(tree, op.path);
      if (node && op.changes.modifiedMs !== undefined) {
        node.modifiedMs = op.changes.modifiedMs;
      }
    } else if (op.op === "updateGitStatus") {
      for (const [targetPath, status] of Object.entries(op.statuses)) {
        const node = clientFindNodeFast(tree, targetPath);
        if (node) {
          if (status === null || status === "clean") delete node.gitStatus;
          else node.gitStatus = status;
        }
      }
    }
  }
}

async function benchmarkTier(name, fileCount, isRepo = false) {
  console.log(`\n${c.bold}----------------------------------------------------------------${c.reset}`);
  console.log(`${c.bold}${c.cyan}Scale Tier: ${name} (~${fileCount} files)${c.reset}`);
  console.log(`----------------------------------------------------------------`);

  let targetDir = rootDir;
  let targetRel = "server/src/index.ts";
  let synthetic = null;

  if (!isRepo) {
    synthetic = createSyntheticProject(fileCount);
    targetDir = synthetic.dir;
    targetRel = synthetic.relTarget;
  }

  try {
    if (global.gc) global.gc();
    const baseRss = process.memoryUsage().rss / (1024 * 1024);

    // 1. Full Baseline Tree Scan
    const fullStart = performance.now();
    const fullTree = await buildTreeAsync(targetDir);
    const fullTime = performance.now() - fullStart;
    const fullJson = JSON.stringify(fullTree);
    const fullSizeBytes = Buffer.byteLength(fullJson, "utf8");

    // 2. Incremental Engine Init
    const engine = new IncrementalTreeEngine(`bench-${fileCount}`, targetDir);
    const initStart = performance.now();
    await engine.initialize();
    const initTime = performance.now() - initStart;

    if (global.gc) global.gc();
    const afterInitRss = process.memoryUsage().rss / (1024 * 1024);
    const memoryOverheadMb = Math.max(0, afterInitRss - baseRss);

    // 3. Single File Modification (Incremental)
    const fullFilePath = path.join(targetDir, targetRel);
    fs.appendFileSync(fullFilePath, "\n// benchmark modification");

    const incStart = performance.now();
    const patch = await engine.handleBatch([{ kind: "change", path: targetRel, isDir: false }]);
    const incTime = performance.now() - incStart;

    const patchJson = patch ? JSON.stringify(patch) : "{}";
    const patchSizeBytes = Buffer.byteLength(patchJson, "utf8");
    const networkSaved = (((fullSizeBytes - patchSizeBytes) / fullSizeBytes) * 100).toFixed(2);

    // 4. Client Redux Tree In-Place Patch Application
    const clientTree = JSON.parse(fullJson).tree;
    const clientStart = performance.now();
    clientApplyPatchInPlace(clientTree, patch);
    const clientTime = performance.now() - clientStart;

    // 5. Event Loop Lag
    const loopLag = await measureEventLoopLag();

    // 6. Targeted Git Status vs Full Repo Git Status
    const targetedGitStart = performance.now();
    getGitStatusForPaths(targetDir, [targetRel]);
    const targetedGitTime = performance.now() - targetedGitStart;

    const fullGitStart = performance.now();
    getGitStatusMap(targetDir);
    const fullGitTime = performance.now() - fullGitStart;
    const gitSpeedup = (fullGitTime / Math.max(0.1, targetedGitTime)).toFixed(1);

    // Results Display
    console.log(`  Full Scan Duration:            ${c.yellow}${fullTime.toFixed(2)} ms${c.reset}`);
    console.log(`  Incremental Init Time:         ${c.green}${initTime.toFixed(2)} ms${c.reset}`);
    console.log(`  Incremental Event Latency:     ${c.green}${c.bold}${incTime.toFixed(2)} ms${c.reset} (event-to-patch)`);
    console.log(`  Full Tree Network Payload:     ${c.yellow}${(fullSizeBytes / 1024).toFixed(2)} KB${c.reset} (${fullSizeBytes} B)`);
    console.log(`  Incremental Patch Payload:     ${c.green}${patchSizeBytes} B${c.reset}`);
    console.log(`  Network Traffic Saved:         ${c.green}${c.bold}${networkSaved}%${c.reset}`);
    console.log(`  Client Patch Application:      ${c.cyan}${clientTime.toFixed(3)} ms${c.reset}`);
    console.log(`  Event Loop Delay:              ${c.cyan}${loopLag.toFixed(3)} ms${c.reset}`);
    console.log(`  Snapshot Memory Overhead:      ${c.magenta}~${memoryOverheadMb.toFixed(2)} MB${c.reset} RSS`);
    console.log(`  Targeted Git Porcelain:        ${c.green}${targetedGitTime.toFixed(2)} ms${c.reset} vs ${c.yellow}${fullGitTime.toFixed(2)} ms${c.reset} full (${gitSpeedup}x faster)`);

    engine.dispose();

    return {
      name,
      fileCount,
      fullTime,
      initTime,
      incTime,
      fullSizeBytes,
      patchSizeBytes,
      networkSaved,
      clientTime,
      loopLag,
      memoryOverheadMb,
      targetedGitTime,
      fullGitTime,
      gitSpeedup,
    };
  } finally {
    if (synthetic) cleanupDir(synthetic.dir);
    else {
      // Revert edit to index.ts
      try {
        execSync(`git checkout -- ${targetRel}`, { cwd: rootDir });
      } catch (_) {}
    }
  }
}

async function main() {
  console.log(`\n${c.bold}================================================================${c.reset}`);
  console.log(`${c.bold}${c.magenta}   CodeTraxis — High-Scale Incremental Tree Benchmark${c.reset}`);
  console.log(`${c.bold}================================================================${c.reset}`);

  const results = [];
  results.push(await benchmarkTier("CodeTraxis Repo", 310, true));
  results.push(await benchmarkTier("1,000 Files", 1000));
  results.push(await benchmarkTier("10,000 Files", 10000));
  results.push(await benchmarkTier("20,000 Files", 20000));

  console.log(`\n${c.bold}================================================================${c.reset}`);
  console.log(`${c.bold}${c.cyan}   Summary Scale Comparison Table${c.reset}`);
  console.log(`================================================================\n`);

  console.log(
    `| ${"Tier".padEnd(16)} | ${"Full Scan".padEnd(11)} | ${"Inc Latency".padEnd(13)} | ${"Speedup".padEnd(10)} | ${"Full Size".padEnd(12)} | ${"Patch Size".padEnd(12)} | ${"Net Saved".padEnd(11)} | ${"Client App".padEnd(12)} | ${"Memory RSS".padEnd(12)} |`
  );
  console.log(
    `|${"-".repeat(18)}|${"-".repeat(13)}|${"-".repeat(15)}|${"-".repeat(12)}|${"-".repeat(14)}|${"-".repeat(14)}|${"-".repeat(13)}|${"-".repeat(14)}|${"-".repeat(14)}|`
  );

  for (const r of results) {
    const speedup = (r.fullTime / r.incTime).toFixed(1) + "x";
    console.log(
      `| ${r.name.padEnd(16)} | ${(r.fullTime.toFixed(1) + " ms").padEnd(11)} | ${(r.incTime.toFixed(2) + " ms").padEnd(13)} | ${speedup.padEnd(10)} | ${((r.fullSizeBytes / 1024).toFixed(1) + " KB").padEnd(12)} | ${(r.patchSizeBytes + " B").padEnd(12)} | ${(r.networkSaved + "%").padEnd(11)} | ${(r.clientTime.toFixed(3) + " ms").padEnd(12)} | ${(r.memoryOverheadMb.toFixed(1) + " MB").padEnd(12)} |`
    );
  }

  console.log(`\n${c.bold}${c.green}✓ High-scale benchmark suite completed successfully.${c.reset}\n`);
}

main().catch(console.error);
