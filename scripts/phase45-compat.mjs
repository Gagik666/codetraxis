#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const { WebSocketServer } = WebSocket;
const { setupDebugHub } = require("../server/dist/utils/agent/debugHub.js");

const RESULTS_DIR = path.resolve(process.cwd(), "scripts/phase45-results");
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function prepareAgentTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45c-agent-"));
  const copyAndFix = (srcDir, dstDir) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) copyAndFix(s, d);
      else if (entry.name.endsWith(".js")) {
        let code = fs.readFileSync(s, "utf8");
        code = code.replace(/from\s+["'](\.[^"']+?)["']/g, (m, p1) => (p1.endsWith(".js") ? m : `from "${p1}.js"`));
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(path.resolve(process.cwd(), "codetraxisAgent-dist"), tmp);
  return tmp;
}

function compileClientModules() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45c-client-"));
  const ts = require("../client/node_modules/typescript");
  for (const f of [
    path.resolve(process.cwd(), "client/src/redux/debugSlice/DebugSlice.ts"),
    path.resolve(process.cwd(), "client/src/redux/debugSlice/types.ts"),
  ]) {
    const out = ts.transpileModule(fs.readFileSync(f, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    const rel = path.basename(f, ".ts") + ".cjs";
    let js = out.outputText.replace(/require\("\.\/types"\)/g, 'require("./types.cjs")');
    js = js.replace(/require\("@reduxjs\/toolkit"\)/g, `require(${JSON.stringify(path.resolve(process.cwd(), "client/node_modules/@reduxjs/toolkit"))})`);
    js = js.replace(/require\("\.\.\/Store"\)/g, "{}");
    fs.writeFileSync(path.join(tmp, rel), js, "utf8");
  }
  const hookOut = ts.transpileModule(fs.readFileSync(path.resolve(process.cwd(), "client/src/hooks/useDebugSocket.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  let hookJs = hookOut.outputText
    .replace(/require\("react"\)/g, "{}")
    .replace(/require\("react-redux"\)/g, "{}")
    .replace(/require\("\.\.\/redux\/debugSlice\/DebugSlice"\)/g, "{}")
    .replace(/require\("\.\.\/axios\/axios"\)/g, "{}");
  fs.writeFileSync(path.join(tmp, "useDebugSocket.cjs"), hookJs, "utf8");
  return tmp;
}

function startOldRelayServer() {
  const server = http.createServer((_req, res) => res.end("ok"));
  const agentWss = new WebSocketServer({ noServer: true });
  const viewerWss = new WebSocketServer({ noServer: true });
  const viewers = new Set();
  agentWss.on("connection", (s) => {
    s.on("message", (raw) => {
      for (const v of viewers) if (v.readyState === WebSocket.OPEN) v.send(raw.toString());
    });
  });
  viewerWss.on("connection", (s) => {
    viewers.add(s);
    s.on("close", () => viewers.delete(s));
  });
  server.on("upgrade", (req, sock, head) => {
    if (req.url.startsWith("/agent")) agentWss.handleUpgrade(req, sock, head, (ws) => agentWss.emit("connection", ws, req));
    else if (req.url.startsWith("/debug")) viewerWss.handleUpgrade(req, sock, head, (ws) => viewerWss.emit("connection", ws, req));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

function startNewServer() {
  const server = http.createServer((_req, res) => res.end("ok"));
  setupDebugHub(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

const agentTmp = prepareAgentTempDir();
const clientTmp = compileClientModules();
globalThis.WebSocket = WebSocket;

try {
  const shared = await import(pathToFileURL(path.join(agentTmp, "shared.js")).href);
  const { parseDebugMessage } = require(path.join(clientTmp, "useDebugSocket.cjs"));
  const { configureStore } = require("../client/node_modules/@reduxjs/toolkit");
  const debugReducer = require(path.join(clientTmp, "DebugSlice.cjs")).default;
  const { addEvent, addEventsBatch } = require(path.join(clientTmp, "DebugSlice.cjs"));

  const oldSrv = await startOldRelayServer();
  const newSrv = await startNewServer();

  const matrix = [];

  // 1. Old Agent -> New Server -> New Client
  {
    const received = [];
    const viewer = new WebSocket(`ws://127.0.0.1:${newSrv.port}/debug?projectId=c1`);
    viewer.on("message", (d) => received.push(parseDebugMessage(d.toString())));
    await new Promise((r) => viewer.on("open", r));
    viewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));

    const oldAgent = new WebSocket(`ws://127.0.0.1:${newSrv.port}/agent?projectId=c1`);
    await new Promise((r) => oldAgent.on("open", r));
    oldAgent.send(JSON.stringify({ id: "c1_e1", type: "console", level: "log", args: ["old-agent"], timestamp: 1 }));
    await sleep(60);

    const legacyEv = received.find((m) => m.kind === "legacy");
    assert.equal(legacyEv?.event?.id, "c1_e1");
    matrix.push({ pair: "Old Agent -> New Server -> New Client", status: "PASS", transportMode: "legacy unwrapped parsed by New Client" });
    oldAgent.close();
    viewer.close();
  }

  // 2. New Agent -> New Server -> Old Client
  {
    const received = [];
    const oldViewer = new WebSocket(`ws://127.0.0.1:${newSrv.port}/debug?projectId=c2`);
    oldViewer.on("message", (d) => received.push(JSON.parse(d.toString())));
    await new Promise((r) => oldViewer.on("open", r)); // never sends viewer_hello

    const bridge = shared.createTreeViewerBridge(String(newSrv.port), "c2", { batch: { flushIntervalMs: 10, maxEvents: 10, maxBytes: 65536 } });
    await sleep(40);
    assert.equal(bridge.isBatchingEnabled(), true);
    bridge.send({ id: "c2_e1", type: "console", level: "log", args: ["new-agent-to-old"], timestamp: 2 });
    bridge.send({ id: "c2_e2", type: "network", transport: "fetch", url: "/ok", state: "success", status: 200, timestamp: 3 });
    await sleep(60);

    assert.equal(received.length, 2);
    assert.equal(received[0].kind, undefined);
    assert.equal(received[0].id, "c2_e1");
    assert.equal(received[1].id, "c2_e2");
    matrix.push({ pair: "New Agent -> New Server -> Old Client", status: "PASS", transportMode: "Server unwraps event_batch into legacy individual JSON events" });
    bridge.dispose();
    oldViewer.close();
  }

  // 3. Old Agent -> Old Server -> New Client
  {
    const store = configureStore({ reducer: { debugReducer } });
    const parsedKinds = [];
    const viewer = new WebSocket(`ws://127.0.0.1:${oldSrv.port}/debug?projectId=c3`);
    viewer.on("message", (d) => {
      const m = parseDebugMessage(d.toString());
      parsedKinds.push(m.kind);
      if (m.kind === "legacy") store.dispatch(addEvent(m.event));
    });
    await new Promise((r) => viewer.on("open", r));

    const oldAgent = new WebSocket(`ws://127.0.0.1:${oldSrv.port}/agent?projectId=c3`);
    await new Promise((r) => oldAgent.on("open", r));
    oldAgent.send(JSON.stringify({ id: "c3_e1", type: "console", level: "warn", args: ["legacy-chain"], timestamp: 4 }));
    await sleep(60);

    assert.deepEqual(parsedKinds, ["legacy"]);
    assert.equal(store.getState().debugReducer.events[0].id, "c3_e1");
    matrix.push({ pair: "Old Agent -> Old Server -> New Client", status: "PASS", transportMode: "New Client handles individual legacy messages seamlessly" });
    oldAgent.close();
    viewer.close();
  }

  // 4. New Agent -> Old Server -> Old Client
  {
    const received = [];
    const oldViewer = new WebSocket(`ws://127.0.0.1:${oldSrv.port}/debug?projectId=c4`);
    oldViewer.on("message", (d) => received.push(JSON.parse(d.toString())));
    await new Promise((r) => oldViewer.on("open", r));

    const bridge = shared.createTreeViewerBridge(String(oldSrv.port), "c4", { batch: { flushIntervalMs: 10, maxEvents: 10, maxBytes: 65536 } });
    await sleep(40);
    assert.equal(bridge.isBatchingEnabled(), false); // No server capabilities -> fallback!
    bridge.send({ id: "c4_e1", type: "console", level: "log", args: ["fallback-legacy"], timestamp: 5 });
    await sleep(50);

    assert.equal(received.length, 1);
    assert.equal(received[0].kind, undefined);
    assert.equal(received[0].id, "c4_e1");
    matrix.push({ pair: "New Agent -> Old Server -> Old Client", status: "PASS", transportMode: "New Agent detects missing server capabilities & emits legacy individual JSON" });
    bridge.dispose();
    oldViewer.close();
  }

  // 5. New Agent -> New Server -> New Client
  {
    const store = configureStore({ reducer: { debugReducer } });
    const kinds = [];
    const viewer = new WebSocket(`ws://127.0.0.1:${newSrv.port}/debug?projectId=c5`);
    viewer.on("message", (d) => {
      const m = parseDebugMessage(d.toString());
      kinds.push(m.kind);
      if (m.kind === "batch") store.dispatch(addEventsBatch(m.events));
    });
    await new Promise((r) => viewer.on("open", r));
    viewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));

    const bridge = shared.createTreeViewerBridge(String(newSrv.port), "c5", { batch: { flushIntervalMs: 15, maxEvents: 10, maxBytes: 65536 } });
    await sleep(50);
    assert.equal(bridge.isBatchingEnabled(), true);
    bridge.send({ id: "c5_e1", type: "console", level: "log", args: ["full-v2"], timestamp: 6 });
    bridge.send({ id: "c5_e2", type: "redux.action", actionType: "TEST/RUN", timestamp: 7 });
    await sleep(60);

    assert.equal(kinds.includes("batch"), true);
    assert.equal(store.getState().debugReducer.events.length, 2);
    matrix.push({ pair: "New Agent -> New Server -> New Client", status: "PASS", transportMode: "Full protocol_control + event_batch_v1 end-to-end" });
    bridge.dispose();
    viewer.close();
  }

  fs.writeFileSync(path.join(RESULTS_DIR, "compat.json"), JSON.stringify({ matrix }, null, 2), "utf8");
  for (const row of matrix) console.log(`  [${row.status}] ${row.pair} — ${row.transportMode}`);
  oldSrv.server.close();
  newSrv.server.close();
} finally {
  fs.rmSync(agentTmp, { recursive: true, force: true });
  fs.rmSync(clientTmp, { recursive: true, force: true });
}
process.exit(0);
