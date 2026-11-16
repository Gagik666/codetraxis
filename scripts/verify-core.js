#!/usr/bin/env node

/**
 * CodeTraxis — Production Build Rust Core Verifier
 *
 * Enforces that Rust Core is properly compiled and loadable by the built server.
 * Silently accepting JavaScript fallback is strictly disallowed for production builds.
 */

const path = require("node:path");
const fs = require("node:fs");

const rootDir = path.resolve(__dirname, "..");
const serverDistEntry = path.join(rootDir, "server/dist/native/codetraxisCore.js");
const { syncServerDistBinary, serverDistDstPath } = require("./build-core");

console.log("Verifying Rust Core native addon for production build...");

// Ensure the binary is synced into server/dist/native/ for packaging
syncServerDistBinary();

if (!fs.existsSync(serverDistEntry)) {
  console.error(`\x1b[31m✗\x1b[0m Server dist not found at ${serverDistEntry}. Compile server before verifying.`);
  process.exit(1);
}

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require(serverDistEntry);

  if (!core.isCoreAvailable()) {
    const err = core.getCoreLoadError();
    console.error("=================================================================");
    console.error("\x1b[31mFATAL: Rust Core native addon is NOT available in production build!\x1b[0m");
    console.error("Silent JavaScript fallback is forbidden for production builds.");
    if (err) {
      console.error(`Underlying Error: ${err.message}`);
    }
    console.error("=================================================================");
    process.exit(1);
  }

  const info = core.getCoreInfo();
  if (!info || info.name !== "codetraxis-core" || info.engine !== "rust") {
    console.error(`\x1b[31mFATAL: getCoreInfo() returned unexpected metadata:\x1b[0m`, info);
    process.exit(1);
  }

  // Functional smoke-test on the current repository
  const scanResult = core.scanProjectSync(rootDir, { maxDepth: 1 });
  if (!scanResult || !Array.isArray(scanResult.tree) || scanResult.tree.length === 0) {
    console.error(`\x1b[31mFATAL: Native directory scan smoke-test failed:\x1b[0m`, scanResult);
    process.exit(1);
  }

  if (!fs.existsSync(serverDistDstPath)) {
    console.error(`\x1b[31mFATAL: Native addon binary not found at package target: ${serverDistDstPath}\x1b[0m`);
    process.exit(1);
  }

  console.log(`\x1b[32m✓\x1b[0m Rust Core verified: ${info.name} v${info.version} (${info.engine}/${info.runtime})`);
  console.log(`\x1b[32m✓\x1b[0m Native binary packaged: ${path.relative(rootDir, serverDistDstPath)}`);
  console.log(`\x1b[32m✓\x1b[0m Native scan functional: discovered ${scanResult.totalFiles} files, ${scanResult.totalFolders} folders.`);
  process.exit(0);
} catch (err) {
  console.error("=================================================================");
  console.error("\x1b[31mFATAL: Exception occurred during Rust Core production verification:\x1b[0m");
  console.error(err);
  console.error("=================================================================");
  process.exit(1);
}
