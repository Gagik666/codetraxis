const assert = require("assert");
const path = require("path");

const nodePath = path.resolve(__dirname, "../codetraxis_core.node");

try {
  const core = require(nodePath);
  console.log("Loading native module from:", nodePath);

  assert.strictEqual(typeof core.getCoreInfo, "function", "getCoreInfo should be a function");

  const info = core.getCoreInfo();
  console.log("getCoreInfo() result:", info);

  assert.strictEqual(info.name, "codetraxis-core", "name should match package name");
  assert.strictEqual(info.runtime, "node", "runtime should be node");
  assert.strictEqual(info.engine, "rust", "engine should be rust");
  assert.ok(info.version && info.version.length > 0, "version should be non-empty");

  console.log("All native module tests passed successfully!");
} catch (err) {
  console.error("Native module test failed:", err);
  process.exit(1);
}
