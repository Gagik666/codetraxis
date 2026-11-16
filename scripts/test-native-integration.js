#!/usr/bin/env node

/**
 * Smoke test for CodeTraxis Rust Core TypeScript adapter on the server.
 */

const assert = require("assert");
const path = require("path");

const adapterPath = path.resolve(__dirname, "../server/dist/native/codetraxisCore.js");

try {
  const { isCoreAvailable, getCoreInfo, getCoreLoadError } = require(adapterPath);

  console.log("Testing server native adapter at:", adapterPath);

  assert.strictEqual(typeof isCoreAvailable, "function", "isCoreAvailable should be a function");
  assert.strictEqual(typeof getCoreInfo, "function", "getCoreInfo should be a function");

  const available = isCoreAvailable();
  console.log("isCoreAvailable():", available);

  if (!available) {
    const error = getCoreLoadError();
    console.error("Native module load failed with error:", error);
    process.exit(1);
  }

  const info = getCoreInfo();
  console.log("getCoreInfo() result:", info);

  assert.strictEqual(info.name, "codetraxis-core");
  assert.strictEqual(info.runtime, "node");
  assert.strictEqual(info.engine, "rust");
  assert.ok(info.version && info.version.length > 0);

  console.log("Server TypeScript adapter verification PASSED!");
} catch (err) {
  console.error("Adapter test failed:", err);
  process.exit(1);
}
