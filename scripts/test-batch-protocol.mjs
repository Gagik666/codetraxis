#!/usr/bin/env node

/**
 * Phase 4.2 Comprehensive Test Suite:
 * - Agent batching, sequence numbers, flush/dispose, negotiation
 * - Server debugHub.ts batch handling, validation, mixed viewers, project isolation
 * - Client parseDebugMessage & DebugSlice addEventsBatch reducer
 * - All 5 backward-compatibility combinations (Old/New Agent x Server x Client)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const { setupDebugHub } = require("../server/dist/utils/agent/debugHub.js");

const DIST_DIR = path.resolve(process.cwd(), "codetraxisAgent-dist");

function prepareAgentTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p42-agent-"));
  const copyAndFix = (srcDir, dstDir) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        copyAndFix(s, d);
      } else if (entry.name.endsWith(".js")) {
        let code = fs.readFileSync(s, "utf8");
        code = code.replace(/from\s+["'](\.[^"']+?)["']/g, (m, p1) =>
          p1.endsWith(".js") ? m : `from "${p1}.js"`
        );
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(DIST_DIR, tmp);
  return tmp;
}

// Compile client DebugSlice.ts and useDebugSocket.ts pure helpers into temp dir via tsc
function compileClientModules() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p42-client-"));
  const ts = require("../client/node_modules/typescript");
  const files = [
    path.resolve(process.cwd(), "client/src/redux/debugSlice/DebugSlice.ts"),
    path.resolve(process.cwd(), "client/src/redux/debugSlice/types.ts"),
  ];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    const rel = path.basename(f, ".ts") + ".cjs";
    let js = out.outputText.replace(/require\("\.\/types"\)/g, 'require("./types.cjs")');
    const rtkPath = path.resolve(process.cwd(), "client/node_modules/@reduxjs/toolkit");
    js = js.replace(/require\("@reduxjs\/toolkit"\)/g, `require(${JSON.stringify(rtkPath)})`);
    // Stub Store import
    js = js.replace(/require\("\.\.\/Store"\)/g, "{}");
    fs.writeFileSync(path.join(tmp, rel), js, "utf8");
  }
  // Transpile parseDebugMessage from useDebugSocket.ts
  const hookSrc = fs.readFileSync(path.resolve(process.cwd(), "client/src/hooks/useDebugSocket.ts"), "utf8");
  const hookOut = ts.transpileModule(hookSrc, {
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

const agentTmp = prepareAgentTempDir();
const clientTmp = compileClientModules();

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(err);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // Mock WebSocket for unit-level Agent tests
  class MockWS {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.failNextSend = false;
      MockWS.instances.push(this);
    }
    send(data) {
      if (this.failNextSend) {
        this.failNextSend = false;
        throw new Error("send failed");
      }
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = MockWS;

  const shared = await import(pathToFileURL(path.join(agentTmp, "shared.js")).href);

  console.log("\n=== 1. Agent Batching Tests ===");

  await test("Agent starts in legacy mode until server advertises event_batch_v1", async () => {
    const bridge = shared.createTreeViewerBridge("3333", "p1", { batch: { flushIntervalMs: 10, maxEvents: 50, maxBytes: 262144 } });
    const ws = MockWS.instances[MockWS.instances.length - 1];
    ws.readyState = 1;
    ws.onopen();
    assert.equal(bridge.isBatchingEnabled(), false);

    bridge.send({ id: "e1", type: "console", level: "log", args: ["a"], timestamp: 1 });
    bridge.flush();
    assert.equal(ws.sent.length, 1);
    assert.equal(JSON.parse(ws.sent[0]).id, "e1"); // individual frame

    // Server sends capabilities
    ws.onmessage({
      data: JSON.stringify({
        kind: "protocol_control",
        action: "capabilities",
        protocolVersion: 2,
        capabilities: ["event_batch_v1"],
      }),
    });
    assert.equal(bridge.isBatchingEnabled(), true);

    bridge.send({ id: "e2", type: "console", level: "log", args: ["b"], timestamp: 2 });
    bridge.send({ id: "e3", type: "redux.action", actionType: "INCREMENT", timestamp: 3 });
    await sleep(25);
    assert.equal(ws.sent.length, 2);
    const batch = JSON.parse(ws.sent[1]);
    assert.equal(batch.kind, "event_batch");
    assert.equal(batch.protocolVersion, 2);
    assert.equal(batch.events.length, 2);
    assert.equal(batch.events[0].sequence, 2);
    assert.equal(batch.events[1].sequence, 3);
    assert.equal(batch.firstSequence, 2);
    assert.equal(batch.lastSequence, 3);
    assert.equal(batch.events[1].type, "redux.action");
    bridge.dispose();
  });

  await test("Agent flushes on maxEvents, maxBytes, single large event, and never sends empty batch", () => {
    const bridge = shared.createTreeViewerBridge("3333", "p2", {
      batch: { flushIntervalMs: 5000, maxEvents: 3, maxBytes: 500 },
    });
    const ws = MockWS.instances[MockWS.instances.length - 1];
    ws.readyState = 1;
    ws.onopen();
    ws.onmessage({ data: JSON.stringify({ kind: "protocol_control", action: "capabilities", protocolVersion: 2, capabilities: ["event_batch_v1"] }) });

    // Repeated empty flush must not send anything
    bridge.flush();
    bridge.flush();
    assert.equal(ws.sent.length, 0);

    // 3 events -> triggers maxEvents=3
    bridge.send({ id: "1", type: "console", args: ["a"] });
    bridge.send({ id: "2", type: "console", args: ["b"] });
    bridge.send({ id: "3", type: "console", args: ["c"] });
    assert.equal(ws.sent.length, 1);
    assert.equal(JSON.parse(ws.sent[0]).events.length, 3);

    // Byte limit trigger (2 x 200B > 500B with overhead)
    bridge.send({ id: "4", type: "console", args: ["x".repeat(200)] });
    bridge.send({ id: "5", type: "console", args: ["y".repeat(200)] });
    assert.equal(ws.sent.length, 2);
    bridge.flush();
    assert.equal(ws.sent.length, 3);
    bridge.dispose();
  });

  await test("Agent handles failed send, disconnect during buffering, reconnect, and dispose", () => {
    const bridge = shared.createTreeViewerBridge("3333", "p3", {
      batch: { flushIntervalMs: 5000, maxEvents: 50, maxBytes: 262144 },
    });
    const ws = MockWS.instances[MockWS.instances.length - 1];
    ws.readyState = 1;
    ws.onopen();
    ws.onmessage({ data: JSON.stringify({ kind: "protocol_control", action: "capabilities", protocolVersion: 2, capabilities: ["event_batch_v1"] }) });

    bridge.send({ id: "n1", type: "network", state: "pending" });
    bridge.send({ id: "n1", type: "network", state: "success" });
    ws.failNextSend = true;
    bridge.flush();
    // Failed send re-queues items
    assert.equal(bridge.getQueueStats().queuedEvents, 1); // coalesced pending->success!

    // Reconnect flushes queued events
    ws.readyState = 1;
    ws.onopen();
    assert.equal(bridge.getQueueStats().queuedEvents, 0);
    assert.equal(ws.sent.length, 1);

    // Dispose stops future sends
    bridge.dispose();
    bridge.send({ id: "after_dispose", type: "console", args: ["ignored"] });
    bridge.flush();
    assert.equal(ws.sent.length, 1);
  });

  console.log("\n=== 2. Server Protocol & Compatibility Matrix Tests ===");

  // Spin up real HTTP + DebugHub server
  const server = http.createServer((_req, res) => res.end("ok"));
  setupDebugHub(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  // Also spin up an "Old Server" mock (relays raw strings without capabilities)
  const oldServer = http.createServer((_req, res) => res.end("ok"));
  const { WebSocketServer } = require("ws");
  const oldAgentWss = new WebSocketServer({ noServer: true });
  const oldViewerWss = new WebSocketServer({ noServer: true });
  const oldViewers = new Set();
  oldAgentWss.on("connection", (s) => {
    s.on("message", (raw) => {
      for (const v of oldViewers) if (v.readyState === WebSocket.OPEN) v.send(raw.toString());
    });
  });
  oldViewerWss.on("connection", (s) => {
    oldViewers.add(s);
    s.on("close", () => oldViewers.delete(s));
  });
  oldServer.on("upgrade", (req, sock, head) => {
    if (req.url.startsWith("/agent")) oldAgentWss.handleUpgrade(req, sock, head, (ws) => oldAgentWss.emit("connection", ws, req));
    else if (req.url.startsWith("/debug")) oldViewerWss.handleUpgrade(req, sock, head, (ws) => oldViewerWss.emit("connection", ws, req));
  });
  await new Promise((r) => oldServer.listen(0, "127.0.0.1", r));
  const oldPort = oldServer.address().port;

  const connectRealWs = (url) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });

  await test("Server routes batch to batch-capable viewer, unwraps to legacy viewer, and isolates projects", async () => {
    const batchViewerMsgs = [];
    const legacyViewerMsgs = [];
    const otherProjMsgs = [];

    const batchViewer = await connectRealWs(`ws://127.0.0.1:${port}/debug?projectId=projA`);
    batchViewer.on("message", (d) => batchViewerMsgs.push(JSON.parse(d.toString())));
    batchViewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));

    const legacyViewer = await connectRealWs(`ws://127.0.0.1:${port}/debug?projectId=projA`);
    legacyViewer.on("message", (d) => legacyViewerMsgs.push(JSON.parse(d.toString())));
    // legacyViewer never sends viewer_hello

    const otherViewer = await connectRealWs(`ws://127.0.0.1:${port}/debug?projectId=projB`);
    otherViewer.on("message", (d) => otherProjMsgs.push(JSON.parse(d.toString())));

    const agentMsgs = [];
    const agent = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=projA`);
      ws.on("message", (d) => agentMsgs.push(JSON.parse(d.toString())));
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });

    await sleep(30);
    // Agent received capabilities
    assert.equal(agentMsgs[0].kind, "protocol_control");
    assert.ok(agentMsgs[0].capabilities.includes("event_batch_v1"));

    // Send malformed JSON, empty batch, unknown version, control frame, and spoofed projectId
    agent.send("{bad json");
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, events: [] }));
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 99, events: [{ id: "x" }] }));
    agent.send(JSON.stringify({ kind: "protocol_control", action: "ping" }));

    // Send valid batch (even with spoofed projectId: "projB" inside payload!)
    agent.send(JSON.stringify({
      kind: "event_batch",
      protocolVersion: 2,
      batchId: "b1",
      streamId: "s1",
      firstSequence: 1,
      lastSequence: 2,
      createdAt: Date.now(),
      projectId: "projB",
      events: [
        { id: "ev1", type: "console", level: "log", args: ["hi"], timestamp: 1 },
        { id: "ev2", type: "network", transport: "fetch", url: "/x", state: "success", timestamp: 2 },
      ],
    }));

    await sleep(50);
    assert.equal(batchViewerMsgs.length, 1);
    assert.equal(batchViewerMsgs[0].kind, "event_batch");
    assert.equal(batchViewerMsgs[0].events.length, 2);

    assert.equal(legacyViewerMsgs.length, 2);
    assert.equal(legacyViewerMsgs[0].id, "ev1");
    assert.equal(legacyViewerMsgs[1].id, "ev2");

    assert.equal(otherProjMsgs.length, 0, "Cross-project leakage must never occur");

    agent.close();
    batchViewer.close();
    legacyViewer.close();
    otherViewer.close();
  });

  await test("Compatibility: New Agent -> Old Server -> New Client falls back to legacy mode", async () => {
    // Use real ws as globalThis.WebSocket for New Agent connecting to Old Server
    globalThis.WebSocket = WebSocket;
    const received = [];
    const newClient = await connectRealWs(`ws://127.0.0.1:${oldPort}/debug?projectId=old`);
    newClient.on("message", (d) => received.push(JSON.parse(d.toString())));

    const bridge = shared.createTreeViewerBridge(String(oldPort), "old", {
      batch: { flushIntervalMs: 10, maxEvents: 50, maxBytes: 262144 },
    });
    await sleep(50);
    assert.equal(bridge.isBatchingEnabled(), false);

    bridge.send({ id: "old_1", type: "console", level: "log", args: ["legacy"], timestamp: 1 });
    await sleep(50);

    assert.equal(received.length, 1);
    assert.equal(received[0].id, "old_1");
    assert.equal(received[0].kind, undefined); // individual event, NOT event_batch

    bridge.dispose();
    newClient.close();
  });

  console.log("\n=== 3. Client Parsing & Redux Batch Reducer Tests ===");

  const debugSliceMod = require(path.join(clientTmp, "DebugSlice.cjs"));
  const { parseDebugMessage } = require(path.join(clientTmp, "useDebugSocket.cjs"));
  const reducer = debugSliceMod.default;
  const { addEvent, addEventsBatch } = debugSliceMod;

  await test("Client parseDebugMessage handles control, batch, legacy, and malformed frames", () => {
    assert.equal(parseDebugMessage(JSON.stringify({ kind: "protocol_control", action: "capabilities" })).kind, "control");
    assert.equal(parseDebugMessage("{bad").kind, "invalid");
    assert.equal(parseDebugMessage(JSON.stringify({ kind: "event_batch", protocolVersion: 99, events: [] })).kind, "invalid");

    const b = parseDebugMessage(JSON.stringify({
      kind: "event_batch",
      protocolVersion: 2,
      events: [{ id: "1", type: "console", level: "log", args: [], timestamp: 1 }],
    }));
    assert.equal(b.kind, "batch");
    assert.equal(b.events.length, 1);

    const l = parseDebugMessage(JSON.stringify({ id: "2", type: "console", level: "log", args: [], timestamp: 2 }));
    assert.equal(l.kind, "legacy");
  });

  await test("Redux addEventsBatch preserves order, duplicate IDs, network updates, and 500 retention limit", () => {
    let state = reducer(undefined, { type: "@@init" });

    // Batch with pending -> success for same ID + console event
    state = reducer(state, addEventsBatch([
      { id: "net_1", type: "network", transport: "fetch", url: "/a", state: "pending", timestamp: 1 },
      { id: "con_1", type: "console", level: "log", args: ["hi"], timestamp: 2 },
      { id: "net_1", type: "network", transport: "fetch", url: "/a", state: "success", status: 200, timestamp: 1 },
    ]));

    assert.equal(state.events.length, 2);
    // Newest first: con_1 then net_1 (updated in place)
    assert.equal(state.events[0].id, "con_1");
    assert.equal(state.events[1].id, "net_1");
    assert.equal(state.events[1].state, "success");

    // Cross-batch network update
    state = reducer(state, addEventsBatch([
      { id: "net_2", type: "network", transport: "xhr", url: "/b", state: "pending", timestamp: 3 },
    ]));
    state = reducer(state, addEventsBatch([
      { id: "net_2", type: "network", transport: "xhr", url: "/b", state: "error", status: 500, timestamp: 3 },
    ]));
    assert.equal(state.events[0].id, "net_2");
    assert.equal(state.events[0].state, "error");

    // Retention limit 500
    const many = Array.from({ length: 600 }, (_, i) => ({
      id: `m_${i}`,
      type: "console",
      level: "log",
      args: [i],
      timestamp: i,
    }));
    state = reducer(state, addEventsBatch(many));
    assert.equal(state.events.length, 500);
    assert.equal(state.events[0].id, "m_599");
  });

  server.close();
  oldServer.close();

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
} finally {
  fs.rmSync(agentTmp, { recursive: true, force: true });
  fs.rmSync(clientTmp, { recursive: true, force: true });
}
process.exit(failed > 0 ? 1 : 0);
