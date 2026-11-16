#!/usr/bin/env node

/**
 * Performance Benchmark: Rust Core vs. Node.js Directory Scanner
 *
 * Evaluates execution time and throughput across:
 * 1. 100 files
 * 2. 1,000 files
 * 3. 10,000 files
 * 4. CodeTraxis project itself
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { performance } = require('node:perf_hooks');

const { scanProject, scanProjectSync } = require('../server/dist/native/codetraxisCore');
const { loadGitignore } = require('../server/dist/utils/file/gitignoreLoader');

function runPureJsScan(workingDir) {
  const ig = loadGitignore(workingDir);
  let totalFiles = 0;
  let totalFolders = 0;

  function walk(dir) {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      const full = path.join(dir, item.name);
      const rel = path.relative(workingDir, full).replace(/\\/g, '/');
      if (ig.ignores(rel)) continue;

      if (item.isDirectory()) {
        totalFolders++;
        walk(full);
      } else {
        totalFiles++;
      }
    }
  }

  walk(workingDir);
  return { totalFiles, totalFolders };
}

function createSyntheticProject(baseDir, fileCount, folderCount) {
  fs.mkdirSync(baseDir, { recursive: true });

  // .gitignore at root
  fs.writeFileSync(path.join(baseDir, '.gitignore'), '*.log\nbuild/\ntemp/\n');

  // Ignored folders and files
  const ignoredDir = path.join(baseDir, 'build');
  fs.mkdirSync(ignoredDir, { recursive: true });
  fs.writeFileSync(path.join(ignoredDir, 'bundle.js'), 'console.log("build");');

  const nmDir = path.join(baseDir, 'node_modules', 'dep');
  fs.mkdirSync(nmDir, { recursive: true });
  fs.writeFileSync(path.join(nmDir, 'index.js'), 'export default 1;');

  const gitDir = path.join(baseDir, '.git', 'objects');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commit.txt'), 'hash');

  // Create real folders
  const folders = [];
  for (let i = 0; i < folderCount; i++) {
    const relFolder = `folder_${Math.floor(i / 10)}/sub_${i % 10}`;
    const fullFolder = path.join(baseDir, relFolder);
    fs.mkdirSync(fullFolder, { recursive: true });
    folders.push(fullFolder);
  }

  // Create real files distributed across folders
  for (let i = 0; i < fileCount; i++) {
    const targetFolder = folders[i % folders.length];
    const fileName = `module_${i}.ts`;
    fs.writeFileSync(path.join(targetFolder, fileName), `export const v${i} = ${i};`);

    // Add some ignored files to test filter efficiency
    if (i % 20 === 0) {
      fs.writeFileSync(path.join(targetFolder, `debug_${i}.log`), 'log content');
    }
  }

  // Add nested .gitignore in some folders
  if (folders.length > 5) {
    fs.writeFileSync(path.join(folders[2], '.gitignore'), '*.secret\n');
    fs.writeFileSync(path.join(folders[2], 'app.secret'), 'hidden');
  }
}

async function benchmarkScenario(name, dirPath, iterations = 10) {
  console.log(`\n======================================================`);
  console.log(` Benchmark Scenario: ${name}`);
  console.log(` Directory: ${dirPath}`);
  console.log(` Iterations: ${iterations}`);
  console.log(`======================================================`);

  // Warm-up
  runPureJsScan(dirPath);
  scanProjectSync(dirPath);
  await scanProject(dirPath);

  // 1. Pure Node.js Sync
  const jsTimes = [];
  let jsResult = null;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    jsResult = runPureJsScan(dirPath);
    const t1 = performance.now();
    jsTimes.push(t1 - t0);
  }
  const jsAvg = jsTimes.reduce((a, b) => a + b, 0) / jsTimes.length;
  const jsMin = Math.min(...jsTimes);

  // 2. Rust Core Sync
  const rustSyncTimes = [];
  let rustSyncResult = null;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    rustSyncResult = scanProjectSync(dirPath);
    const t1 = performance.now();
    rustSyncTimes.push(t1 - t0);
  }
  const rustSyncAvg = rustSyncTimes.reduce((a, b) => a + b, 0) / rustSyncTimes.length;
  const rustSyncMin = Math.min(...rustSyncTimes);

  // 3. Rust Core Async (libuv background thread)
  const rustAsyncTimes = [];
  let rustAsyncResult = null;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    rustAsyncResult = await scanProject(dirPath);
    const t1 = performance.now();
    rustAsyncTimes.push(t1 - t0);
  }
  const rustAsyncAvg = rustAsyncTimes.reduce((a, b) => a + b, 0) / rustAsyncTimes.length;
  const rustAsyncMin = Math.min(...rustAsyncTimes);

  console.log(`Items Discovered: ${rustSyncResult.totalFiles} files, ${rustSyncResult.totalFolders} folders`);
  console.log(`\nResults:`);
  console.log(`  - Node.js (Pure JS)   : avg ${jsAvg.toFixed(2)} ms (min: ${jsMin.toFixed(2)} ms)`);
  console.log(`  - Rust Core (Sync)    : avg ${rustSyncAvg.toFixed(2)} ms (min: ${rustSyncMin.toFixed(2)} ms) [${(jsAvg / rustSyncAvg).toFixed(1)}x faster]`);
  console.log(`  - Rust Core (Async)   : avg ${rustAsyncAvg.toFixed(2)} ms (min: ${rustAsyncMin.toFixed(2)} ms) [${(jsAvg / rustAsyncAvg).toFixed(1)}x faster]`);
  console.log(`  - Rust Engine Time    : avg ${rustAsyncResult.durationMs.toFixed(2)} ms (pure native traversal)`);

  return {
    scenario: name,
    files: rustSyncResult.totalFiles,
    folders: rustSyncResult.totalFolders,
    jsAvg,
    rustSyncAvg,
    rustAsyncAvg,
    speedupSync: jsAvg / rustSyncAvg,
    speedupAsync: jsAvg / rustAsyncAvg,
  };
}

async function main() {
  const tmpRoot = path.join(os.tmpdir(), `codetraxis_bench_${Date.now()}`);
  fs.mkdirSync(tmpRoot, { recursive: true });

  const results = [];

  try {
    // Scenario 1: CodeTraxis Repository
    const repoRoot = path.resolve(__dirname, '..');
    results.push(await benchmarkScenario('CodeTraxis Repository', repoRoot, 15));

    // Scenario 2: 100 Files
    const dir100 = path.join(tmpRoot, 'bench_100');
    createSyntheticProject(dir100, 100, 10);
    results.push(await benchmarkScenario('100 Files Synthetic', dir100, 15));

    // Scenario 3: 1,000 Files
    const dir1000 = path.join(tmpRoot, 'bench_1000');
    createSyntheticProject(dir1000, 1000, 50);
    results.push(await benchmarkScenario('1,000 Files Synthetic', dir1000, 10));

    // Scenario 4: 10,000 Files
    const dir10000 = path.join(tmpRoot, 'bench_10000');
    createSyntheticProject(dir10000, 10000, 200);
    results.push(await benchmarkScenario('10,000 Files Synthetic', dir10000, 5));

    console.log(`\n======================================================`);
    console.log(` Final Benchmark Summary Table`);
    console.log(`======================================================`);
    console.table(
      results.map((r) => ({
        Scenario: r.scenario,
        Files: r.files,
        Folders: r.folders,
        'Node.js (ms)': r.jsAvg.toFixed(2),
        'Rust Sync (ms)': r.rustSyncAvg.toFixed(2),
        'Rust Async (ms)': r.rustAsyncAvg.toFixed(2),
        'Speedup (Sync)': `${r.speedupSync.toFixed(1)}x`,
        'Speedup (Async)': `${r.speedupAsync.toFixed(1)}x`,
      }))
    );
  } finally {
    // Cleanup temporary files
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error('Benchmark error:', err);
  process.exit(1);
});
