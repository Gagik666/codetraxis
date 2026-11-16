#!/usr/bin/env node

/**
 * CodeTraxis — Rust Core Build Script
 *
 * Compiles the Rust native addon using cargo and places the platform binary
 * at native/codetraxis-core/codetraxis_core.node and server/dist/native/codetraxis_core.node.
 *
 * Avoids unnecessary recompilation when the compiled binary is already up to date.
 */

const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const coreDir = path.join(rootDir, "native/codetraxis-core");
const targetReleaseDir = path.join(coreDir, "target/release");
const primaryDstPath = path.join(coreDir, "codetraxis_core.node");
const serverDistNativeDir = path.join(rootDir, "server/dist/native");
const serverDistDstPath = path.join(serverDistNativeDir, "codetraxis_core.node");

const forceRebuild = process.argv.includes("--force");

/**
 * Checks whether the native addon binary is already newer than all Rust source and config files.
 */
function isCoreUpToDate(targetBinaryPath, sourceDir) {
  if (!fs.existsSync(targetBinaryPath)) {
    return false;
  }

  let dstMtimeMs;
  try {
    dstMtimeMs = fs.statSync(targetBinaryPath).mtimeMs;
  } catch {
    return false;
  }

  // Check top-level files
  const rootFiles = ["Cargo.toml", "Cargo.lock", "build.rs"];
  for (const file of rootFiles) {
    const fullPath = path.join(sourceDir, file);
    if (fs.existsSync(fullPath)) {
      if (fs.statSync(fullPath).mtimeMs > dstMtimeMs) {
        return false;
      }
    }
  }

  // Check src directory recursively
  const srcDir = path.join(sourceDir, "src");
  if (!fs.existsSync(srcDir)) {
    return false;
  }

  function checkDir(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!checkDir(fullPath)) return false;
      } else if (entry.isFile()) {
        if (fs.statSync(fullPath).mtimeMs > dstMtimeMs) {
          return false;
        }
      }
    }
    return true;
  }

  return checkDir(srcDir);
}

/**
 * Safely copies a native binary by unlinking the destination first.
 * This ensures a fresh inode is allocated on macOS/Linux, preventing dyld/dlopen
 * lockups when a previous Node.js process holds the old binary mapped in memory.
 */
function safeCopyBinary(src, dst) {
  try {
    if (fs.existsSync(dst)) {
      fs.unlinkSync(dst);
    }
  } catch (_) {}
  fs.copyFileSync(src, dst);
}

/**
 * Synchronizes the binary into server/dist/native so it is bundled with the server distribution.
 */
function syncServerDistBinary() {
  if (fs.existsSync(primaryDstPath)) {
    try {
      fs.mkdirSync(serverDistNativeDir, { recursive: true });
      safeCopyBinary(primaryDstPath, serverDistDstPath);
    } catch (err) {
      console.warn(`Warning: Could not sync binary to ${serverDistDstPath}: ${err.message}`);
    }
  }
}

function buildCore() {
  if (!forceRebuild && isCoreUpToDate(primaryDstPath, coreDir)) {
    console.log("Rust Core is up to date (codetraxis_core.node). Skipping compilation.");
    syncServerDistBinary();
    return;
  }

  console.log("Compiling Rust core (release mode)...");

  try {
    execSync("cargo build --release", {
      cwd: coreDir,
      stdio: "inherit",
      env: process.env,
    });
  } catch (err) {
    console.error("Failed to compile Rust core:", err.message);
    process.exit(1);
  }

  const platform = process.platform;
  let libFileName;
  if (platform === "darwin") {
    libFileName = "libcodetraxis_core.dylib";
  } else if (platform === "win32") {
    libFileName = "codetraxis_core.dll";
  } else {
    libFileName = "libcodetraxis_core.so";
  }

  const srcPath = path.join(targetReleaseDir, libFileName);

  if (!fs.existsSync(srcPath)) {
    console.error(`Compiled binary not found at: ${srcPath}`);
    process.exit(1);
  }

  try {
    safeCopyBinary(srcPath, primaryDstPath);
    console.log(`Native addon ready: ${primaryDstPath}`);
  } catch (err) {
    console.error(`Failed to copy native binary to ${primaryDstPath}: ${err.message}`);
    process.exit(1);
  }

  syncServerDistBinary();
}

if (require.main === module) {
  buildCore();
}

module.exports = {
  buildCore,
  isCoreUpToDate,
  syncServerDistBinary,
  primaryDstPath,
  serverDistDstPath,
};
