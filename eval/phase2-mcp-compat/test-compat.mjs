#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const probe = path.join(here, "mcp-probe.mjs");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-mcp-compat-"));
const workspace = path.join(temp, "workspace");
const otherWorkspace = path.join(temp, "other-workspace");
fs.mkdirSync(workspace);
fs.mkdirSync(otherWorkspace);
fs.writeFileSync(path.join(workspace, "fixture.txt"), "disposable\n");
const projectId = `probe-${crypto.randomUUID()}`;

function envFor(token, extra = {}) {
  return {
    ...process.env,
    CODETRAXIS_PROBE_TOKEN: token,
    CODETRAXIS_PROBE_PROJECT_ID: projectId,
    CODETRAXIS_PROBE_WORKSPACE: workspace,
    ...extra,
  };
}

function request(id, method, params) { return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }; }

async function startHttp(token, port = 0) {
  const child = spawn(process.execPath, [probe, "http"], {
    env: envFor(token, { CODETRAXIS_PROBE_PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const ready = await Promise.race([
    new Promise((resolve, reject) => {
      lines.once("line", (line) => { try { resolve(JSON.parse(line)); } catch (error) { reject(error); } });
      child.once("exit", (code) => reject(new Error(`HTTP probe exited early (${code})`)));
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("HTTP probe timeout")), 5000)),
  ]);
  return { child, port: ready.port };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}

async function httpRpc(port, token, message) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(message),
  });
  return { status: response.status, body: await response.json() };
}

async function runStdio(token, messages) {
  const child = spawn(process.execPath, [probe, "stdio"], { env: envFor(token), stdio: ["pipe", "pipe", "pipe"] });
  const output = [];
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => output.push(JSON.parse(line)));
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`stdio probe exited ${code}`)));
  });
  return output;
}

async function readStatus(port, token, requestedProject = projectId) {
  const response = await fetch(`http://127.0.0.1:${port}/api/skills/v1/status?projectId=${encodeURIComponent(requestedProject)}`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: "error",
  });
  return { status: response.status, body: await response.json() };
}

let first;
let second;
let rotated;
try {
  const tokenA = crypto.randomBytes(32).toString("hex");
  const tokenB = crypto.randomBytes(32).toString("hex");
  const calls = [
    request(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } }),
    request(2, "tools/list"),
    request(3, "tools/call", { name: "codetraxis_status", arguments: { projectId, workspaceRoot: workspace, inspectPath: "fixture.txt" } }),
    request(4, "tools/call", { name: "codetraxis_status", arguments: { projectId: "wrong-project", workspaceRoot: workspace } }),
    request(5, "tools/call", { name: "codetraxis_status", arguments: { projectId, workspaceRoot: otherWorkspace } }),
    request(6, "tools/call", { name: "codetraxis_status", arguments: { projectId, workspaceRoot: workspace, inspectPath: "../other-workspace" } }),
  ];

  const stdio = await runStdio(tokenA, calls);
  assert.equal(stdio[0].result.protocolVersion, "2025-03-26");
  assert.deepEqual(stdio[1].result.tools.map((tool) => tool.name), ["codetraxis_status"]);
  assert.equal(stdio[2].result.isError, false);
  assert.equal(stdio[3].result.isError, true);
  assert.match(stdio[3].result.content[0].text, /PROJECT_NOT_REGISTERED/);
  assert.match(stdio[4].result.content[0].text, /WORKSPACE_MISMATCH/);
  assert.match(stdio[5].result.content[0].text, /ACCESS_DENIED/);

  first = await startHttp(tokenA);
  const init = await httpRpc(first.port, tokenA, calls[0]);
  const list = await httpRpc(first.port, tokenA, calls[1]);
  const call = await httpRpc(first.port, tokenA, calls[2]);
  assert.equal(init.status, 200);
  assert.equal(list.body.result.tools.length, 1);
  assert.equal(call.body.result.structuredContent.project.projectId, projectId);
  const unauth = await fetch(`http://127.0.0.1:${first.port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(calls[0]) });
  assert.equal(unauth.status, 401);
  assert.equal((await httpRpc(first.port, "synthetic-wrong-token", calls[0])).status, 401);

  const restOk = await readStatus(first.port, tokenA);
  assert.equal(restOk.status, 200);
  assert.equal(restOk.body.project.projectId, projectId);
  const restWrongProject = await readStatus(first.port, tokenA, "wrong-project");
  assert.equal(restWrongProject.body.error.code, "PROJECT_NOT_REGISTERED");

  const oldPort = first.port;
  await stop(first.child);
  first = null;
  second = await startHttp(tokenA);
  const afterRestart = await httpRpc(second.port, tokenA, calls[2]);
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.result.isError, false);

  await stop(second.child);
  second = null;
  rotated = await startHttp(tokenB, oldPort);
  assert.equal((await httpRpc(rotated.port, tokenA, calls[0])).status, 401);
  assert.equal((await httpRpc(rotated.port, tokenB, calls[0])).status, 200);

  process.stdout.write(JSON.stringify({
    ok: true,
    actual: ["direct REST against authenticated disposable HTTP fixture", "MCP stdio process", "MCP Streamable HTTP process", "restart", "port change", "credential rotation"],
    simulated: ["host configuration discovery only; no agent config was changed", "sandbox escape rejection is probe policy, not proof of a host sandbox implementation"],
  }, null, 2) + "\n");
} finally {
  if (first) await stop(first.child).catch(() => {});
  if (second) await stop(second.child).catch(() => {});
  if (rotated) await stop(rotated.child).catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
}
