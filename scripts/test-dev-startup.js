#!/usr/bin/env node

/**
 * CodeTraxis — Development Startup Verification Test
 *
 * Spawns the server in development mode (using ts-node-dev), verifies that:
 * 1. scripts/ensure-core.js runs and ensures Rust Core is ready
 * 2. ts-node-dev launches the server
 * 3. The server loads codetraxisCore and reports "Rust Core active"
 * 4. GET /api/tree returns the file tree powered by Rust Core
 * 5. Cleanly terminates the dev server process
 */

const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const TEST_PORT = 3350;

console.log(`Starting dev server on port ${TEST_PORT}...`);

const devProcess = spawn("npm", ["run", "dev"], {
  cwd: path.join(rootDir, "server"),
  shell: true,
  env: {
    ...process.env,
    PORT: String(TEST_PORT),
    WORKING_DIR: rootDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
let serverReady = false;
let coreActive = false;

devProcess.stdout.on("data", (data) => {
  const text = data.toString();
  output += text;
  process.stdout.write(text);

  if (text.includes("ready on")) {
    serverReady = true;
  }
  if (text.includes("Rust Core active")) {
    coreActive = true;
  }
});

devProcess.stderr.on("data", (data) => {
  const text = data.toString();
  output += text;
  process.stderr.write(text);
});

function pollTreeEndpoint(retries = 35) {
  if (retries === 0) {
    cleanup(new Error("Timeout waiting for server to respond to /api/tree"));
    return;
  }

  const req = http.get(`http://127.0.0.1:${TEST_PORT}/api/tree`, (res) => {
    let body = "";
    res.on("data", (chunk) => {
      body += chunk;
    });
    res.on("end", () => {
      try {
        const json = JSON.parse(body);
        console.log("\n/api/tree response received successfully!");
        console.log(`App Name: ${json.app?.name}`);
        console.log(`Discovered root tree items: ${json.tree?.length}`);

        if (coreActive && json.tree && json.tree.length > 0) {
          console.log("\x1b[32m✓\x1b[0m Development startup verification PASSED: Rust Core is active and serving /api/tree.");
          cleanup(null);
        } else {
          cleanup(new Error("Tree response was invalid or Rust Core was not active."));
        }
      } catch (err) {
        cleanup(err);
      }
    });
  });

  req.on("error", () => {
    setTimeout(() => pollTreeEndpoint(retries - 1), 600);
  });
}

function cleanup(err) {
  devProcess.kill("SIGTERM");
  setTimeout(() => {
    try {
      devProcess.kill("SIGKILL");
    } catch {}
    if (err) {
      console.error("\x1b[31m✗\x1b[0m Development startup verification FAILED:", err);
      process.exit(1);
    } else {
      process.exit(0);
    }
  }, 500);
}

// Start polling
setTimeout(() => pollTreeEndpoint(), 1200);
