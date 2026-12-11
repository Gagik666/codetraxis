#!/usr/bin/env node
import crypto from "node:crypto";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const probe = path.join(here, "mcp-probe.mjs");
const workspace = "/private/tmp/codetraxis-antigravity-mcp-acceptance";

const child = spawn(process.execPath, [probe, "stdio"], {
  env: {
    ...process.env,
    CODETRAXIS_PROBE_TOKEN: crypto.randomBytes(32).toString("hex"),
    CODETRAXIS_PROBE_PROJECT_ID: "antigravity-phase2b",
    CODETRAXIS_PROBE_WORKSPACE: workspace,
  },
  stdio: "inherit",
});

child.once("error", (error) => {
  process.stderr.write(`Unable to start disposable MCP probe: ${error.message}\n`);
  process.exitCode = 1;
});

child.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
