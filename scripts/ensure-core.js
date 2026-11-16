#!/usr/bin/env node

/**
 * CodeTraxis — Development Rust Core Assurance
 *
 * Verifies that Rust Core is compiled and up to date for the development workflow.
 * If missing or outdated, automatically triggers compilation.
 * If the Rust toolchain (cargo) is not installed, permits development to continue
 * using the JavaScript fallback.
 */

const { execSync } = require("node:child_process");
const path = require("node:path");
const { buildCore, isCoreUpToDate, primaryDstPath } = require("./build-core");

const rootDir = path.resolve(__dirname, "..");
const coreDir = path.join(rootDir, "native/codetraxis-core");
const isDev = process.argv.includes("--dev") || process.env.NODE_ENV !== "production";

function hasCargo() {
  try {
    execSync("cargo --version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function ensureCore() {
  if (isCoreUpToDate(primaryDstPath, coreDir)) {
    return;
  }

  if (!hasCargo()) {
    if (isDev) {
      console.warn(
        "\x1b[33m⚠ [codetraxis]\x1b[0m Rust toolchain (cargo) not detected. Starting development with JavaScript fallback."
      );
      return;
    }
    console.error(
      "\x1b[31m✗ [codetraxis]\x1b[0m Rust toolchain (cargo) is required to compile Rust Core."
    );
    process.exit(1);
  }

  console.log("[codetraxis] Rust Core binary is missing or outdated. Compiling native addon...");
  buildCore();
}

if (require.main === module) {
  ensureCore();
}

module.exports = { ensureCore };
