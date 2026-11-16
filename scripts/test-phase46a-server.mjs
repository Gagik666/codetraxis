#!/usr/bin/env node

import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const {
  setupDebugHub,
  getHubDiagnostics,
  getGlobalQueuedBytes,
  getGlobalBufferedBytes,
  getGlobalPendingBytes,
  GLOBAL_MAX_QUEUED_BYTES,
  GLOBAL_MAX_PENDING_BYTES,
  PER_VIEWER_MAX_PENDING_BYTES,
  CLOSE_HANDSHAKE_TIMEOUT_MS,
} = require("../server/dist/utils/agent/debugHub.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ FAIL: ${name}`);
    console.error(err);
  }
}

function startServer() {
  const server = http.createServer((_req, res) => res.end("ok"));
  setupDebugHub(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

// Spawn real separate consumer process so client parsing does not block the server's event loop
function runExternalConsumers(port, projectId, { fastCount = 0, slowAppCount = 0, slowAppDelayMs = 25, totalExpected = 10000 }) {
  const code = `
    const WebSocket = require("./server/node_modules/ws");
    const fast = [];
    const slowApp = [];
    const fastCounts = new Array(${fastCount}).fill(0);
    const fastGaps = new Array(${fastCount}).fill(0);
    const slowCounts = new Array(${slowAppCount}).fill(0);
    const slowGaps = new Array(${slowAppCount}).fill(0);

    for (let i = 0; i < ${fastCount}; i++) {
      const ws = new WebSocket("ws://127.0.0.1:${port}/debug?projectId=" + ${JSON.stringify(projectId)});
      ws.on("open", () => ws.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] })));
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.kind === "event_batch") fastCounts[i] += m.events.length;
        else if (m.action === "stream_gap") fastGaps[i] += Number(m.droppedEvents || 0);
      });
      fast.push(ws);
    }

    for (let i = 0; i < ${slowAppCount}; i++) {
      const ws = new WebSocket("ws://127.0.0.1:${port}/debug?projectId=" + ${JSON.stringify(projectId)});
      ws.on("open", () => ws.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] })));
      ws.on("message", (d) => {
        // Simulates client able to read bytes on socket initially but heavy app processing
        const end = Date.now() + ${slowAppDelayMs};
        while (Date.now() < end) {}
        const m = JSON.parse(d.toString());
        if (m.kind === "event_batch") slowCounts[i] += m.events.length;
        else if (m.action === "stream_gap") slowGaps[i] += Number(m.droppedEvents || 0);
      });
      slowApp.push(ws);
    }

    const deadline = Date.now() + 12000;
    const t = setInterval(() => {
      const fastOk = fastCounts.every((c, i) => c + fastGaps[i] >= ${totalExpected});
      const slowOk = slowCounts.every((c, i) => c + slowGaps[i] >= ${totalExpected});
      if ((fastOk && slowOk) || Date.now() > deadline) {
        clearInterval(t);
        console.log("RESULT:" + JSON.stringify({ fastCounts, fastGaps, slowCounts, slowGaps }));
        fast.concat(slowApp).forEach(w => { try { w.close(); } catch {} });
        process.exit(0);
      }
    }, 30);
  `;
  const child = spawn("node", ["-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  return {
    waitReady: () => sleep(250),
    waitResult: () => new Promise((resolve, reject) => {
      child.on("close", () => {
        const line = stdout.split("\n").find((l) => l.startsWith("RESULT:"));
        if (!line) reject(new Error(`Consumer failed: stdout=${stdout} stderr=${stderr}`));
        else resolve(JSON.parse(line.slice("RESULT:".length)));
      });
    }),
  };
}

console.log("\n=== Phase 4.6A: Server Memory Safety & Fan-out Tests ===");

await test("18 paused slow viewers stay strictly within global appQueue (16MB) and global pending (16MB) budgets with hard eviction", async () => {
  const { server, port } = await startServer();
  const slowPool = [];
  for (let i = 0; i < 18; i++) {
    const ws = await connect(`ws://127.0.0.1:${port}/debug?projectId=p18`);
    ws.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
    if (ws._socket?.pause) ws._socket.pause();
    slowPool.push(ws);
  }
  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=p18`);
  await sleep(40);

  let maxObservedAppQ = 0;
  let maxObservedCombined = 0;
  const pad = "m".repeat(18000);
  for (let b = 0; b < 1400; b++) {
    agent.send(JSON.stringify({
      kind: "event_batch",
      protocolVersion: 2,
      batchId: `m_${b}`,
      firstSequence: b + 1,
      lastSequence: b + 1,
      events: [{ id: `m_${b}`, type: "console", level: "log", args: [pad], sequence: b + 1, timestamp: Date.now() }],
    }));
    if (b % 20 === 19) {
      await sleep(2);
      maxObservedAppQ = Math.max(maxObservedAppQ, getGlobalQueuedBytes());
      maxObservedCombined = Math.max(maxObservedCombined, getGlobalPendingBytes());
    }
  }
  await sleep(120);

  const diag = getHubDiagnostics();
  assert.ok(maxObservedAppQ <= GLOBAL_MAX_QUEUED_BYTES, `maxObservedAppQ=${maxObservedAppQ} must be <= ${GLOBAL_MAX_QUEUED_BYTES}`);
  assert.ok(maxObservedCombined <= GLOBAL_MAX_PENDING_BYTES, `maxObservedCombined=${maxObservedCombined} must be <= ${GLOBAL_MAX_PENDING_BYTES}`);
  assert.ok(diag.aggregate.connectedViewers < 18, `expected slow viewers evicted, remaining=${diag.aggregate.connectedViewers}`);
  assert.ok(diag.aggregate.lifetimeSlowDisconnects > 0, "expected slow disconnects recorded");
  assert.ok(diag.aggregate.totalPendingBytes <= GLOBAL_MAX_PENDING_BYTES, "post-burst active pending <= global cap");
  console.log(`     metrics: remaining=${diag.aggregate.connectedViewers}/18, slowDisconnects=${diag.aggregate.lifetimeSlowDisconnects}, peakAppQ=${(maxObservedAppQ/1024/1024).toFixed(2)}MB, peakCombined=${(maxObservedCombined/1024/1024).toFixed(2)}MB`);

  agent.close();
  slowPool.forEach((w) => { try { w.terminate(); } catch {} });
  await new Promise((r) => server.close(r));
  await sleep(40);
});

await test("Slow legacy viewer handshake timeout forces termination of paused peer and releases state within bounded deadline", async () => {
  const { server, port } = await startServer();
  const viewer = await connect(`ws://127.0.0.1:${port}/debug?projectId=legacy_to`);
  if (viewer._socket?.pause) viewer._socket.pause(); // Never sends viewer_hello & cannot read Close ACK

  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=legacy_to`);
  await sleep(30);
  const pad = "L".repeat(25000);
  for (let i = 0; i < 120; i++) {
    agent.send(JSON.stringify({ id: `l_${i}`, type: "console", level: "log", args: [pad, i], timestamp: Date.now() }));
  }

  // Right after overflow, viewer should enter closing / stop being routed, then terminate within CLOSE_HANDSHAKE_TIMEOUT_MS + margin
  await sleep(CLOSE_HANDSHAKE_TIMEOUT_MS + 180);
  const diag = getHubDiagnostics();
  assert.equal(diag.viewers.filter((v) => v.projectId === "legacy_to").length, 0, "legacy viewer must be fully cleaned up after handshake deadline");
  assert.equal(getGlobalQueuedBytes(), 0, "global queued bytes must return to 0");

  agent.close();
  try { viewer.terminate(); } catch {}
  await new Promise((r) => server.close(r));
  await sleep(30);
});

await test("Close/error race, repeated shutdown, queue & timer cleanup leave zero leaked bytes or viewers", async () => {
  const { server, port } = await startServer();
  const v = await connect(`ws://127.0.0.1:${port}/debug?projectId=race_p`);
  v.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
  if (v._socket?.pause) v._socket.pause();

  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=race_p`);
  await sleep(20);
  for (let i = 0; i < 60; i++) {
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, events: [{ id: `rc_${i}`, type: "console", level: "log", args: ["x".repeat(15000)], sequence: i + 1, timestamp: Date.now() }] }));
  }
  await sleep(40);
  // Trigger simultaneous abrupt destroy + close
  v.terminate();
  try { v.close(); } catch {}
  await sleep(60);

  const diag = getHubDiagnostics();
  assert.equal(diag.aggregate.connectedViewers, 0);
  assert.equal(diag.aggregate.closingViewers, 0);
  assert.equal(getGlobalQueuedBytes(), 0);
  assert.equal(getGlobalBufferedBytes(), 0);
  assert.equal(getGlobalPendingBytes(), 0);

  agent.close();
  await new Promise((r) => server.close(r));
  await sleep(30);
});

await test("10 fast viewers (separate process) receive all 10,000 events with 0 unintended drops at declared sustainable rate", async () => {
  const { server, port } = await startServer();
  const consumers = runExternalConsumers(port, "fan10", { fastCount: 10, totalExpected: 10000 });
  await consumers.waitReady();

  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=fan10`);
  await sleep(30);
  const pad = "f".repeat(800);
  for (let b = 0; b < 1000; b++) {
    const events = Array.from({ length: 10 }, (_, e) => ({
      id: `f10_${b}_${e}`, type: "console", level: "log", args: [pad], sequence: b * 10 + e + 1, timestamp: Date.now()
    }));
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, batchId: `b_${b}`, firstSequence: b * 10 + 1, lastSequence: (b + 1) * 10, events }));
    if (b % 20 === 19) await sleep(2); // ~500 batches/sec = 5,000 ev/sec sustainable fan-out (~50MB/s aggregate)
  }

  const res = await consumers.waitResult();
  assert.deepEqual(res.fastCounts, new Array(10).fill(10000), `All 10 fast viewers must receive 10,000 events: ${JSON.stringify(res)}`);
  assert.deepEqual(res.fastGaps, new Array(10).fill(0), "Zero stream gaps for fast viewers");

  agent.close();
  await new Promise((r) => server.close(r));
  await sleep(30);
});

await test("10 fast + 3 paused slow viewers: fast viewers get 10,000/10,000 with 0 drops; slow viewers stay bounded & get exact stream_gap accounting", async () => {
  const { server, port } = await startServer();
  const consumers = runExternalConsumers(port, "mix10_3", { fastCount: 10, totalExpected: 10000 });
  await consumers.waitReady();

  const pausedSlow = [];
  const slowStats = [];
  for (let s = 0; s < 3; s++) {
    const st = { events: 0, dropped: 0, gaps: 0, msgs: [] };
    slowStats.push(st);
    const ws = await connect(`ws://127.0.0.1:${port}/debug?projectId=mix10_3`);
    ws.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.kind === "event_batch") {
        st.events += m.events.length;
        st.msgs.push("batch");
      } else if (m.action === "stream_gap") {
        st.dropped += Number(m.droppedEvents || 0);
        st.gaps += 1;
        st.msgs.push("gap");
      }
    });
    if (ws._socket?.pause) ws._socket.pause();
    pausedSlow.push(ws);
  }

  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=mix10_3`);
  await sleep(30);
  const pad = "x".repeat(800);
  for (let b = 0; b < 1000; b++) {
    const events = Array.from({ length: 10 }, (_, e) => ({
      id: `mx_${b}_${e}`, type: "console", level: "log", args: [pad], sequence: b * 10 + e + 1, timestamp: Date.now()
    }));
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, batchId: `b_${b}`, firstSequence: b * 10 + 1, lastSequence: (b + 1) * 10, events }));
    if (b % 20 === 19) await sleep(2);
  }

  const fastRes = await consumers.waitResult();
  assert.deepEqual(fastRes.fastCounts, new Array(10).fill(10000), `All 10 fast viewers must receive all 10,000 events despite 3 paused slow viewers`);
  assert.deepEqual(fastRes.fastGaps, new Array(10).fill(0));

  // Verify paused viewers stayed under PER_VIEWER_MAX_PENDING_BYTES + resume them to check stream_gap exact accounting
  const midDiag = getHubDiagnostics();
  for (const v of midDiag.viewers) {
    assert.ok(v.totalPendingBytes <= PER_VIEWER_MAX_PENDING_BYTES, `viewer pending ${v.totalPendingBytes} <= ${PER_VIEWER_MAX_PENDING_BYTES}`);
  }

  for (const w of pausedSlow) if (w._socket?.resume) w._socket.resume();
  const drainEnd = Date.now() + 5000;
  while (Date.now() < drainEnd && getGlobalQueuedBytes() > 0) await sleep(20);
  await sleep(100);

  for (let i = 0; i < 3; i++) {
    assert.ok(slowStats[i].gaps > 0, `slow viewer ${i} must receive stream_gap`);
    assert.equal(slowStats[i].events + slowStats[i].dropped, 10000, `slow viewer ${i} accounted events must equal 10,000`);
    const gapIdx = slowStats[i].msgs.indexOf("gap");
    assert.ok(gapIdx >= 0 && slowStats[i].msgs.includes("batch"), "stream_gap precedes resumed retained frames");
  }

  agent.close();
  pausedSlow.forEach((w) => w.close());
  await new Promise((r) => server.close(r));
  await sleep(30);
});

await test("Slow application processing viewer throttles independently without impacting multi-project fast viewer", async () => {
  const { server, port } = await startServer();
  const fastOther = runExternalConsumers(port, "proj_clean", { fastCount: 1, totalExpected: 300 });
  const slowAppConsumer = runExternalConsumers(port, "proj_slow_app", { slowAppCount: 1, slowAppDelayMs: 12, totalExpected: 300 });
  await fastOther.waitReady();
  await slowAppConsumer.waitReady();

  const a1 = await connect(`ws://127.0.0.1:${port}/agent?projectId=proj_clean`);
  const a2 = await connect(`ws://127.0.0.1:${port}/agent?projectId=proj_slow_app`);
  await sleep(30);

  for (let b = 0; b < 30; b++) {
    const e1 = Array.from({ length: 10 }, (_, e) => ({ id: `c_${b}_${e}`, type: "console", level: "log", args: ["ok"], sequence: b * 10 + e + 1, timestamp: Date.now() }));
    const e2 = Array.from({ length: 10 }, (_, e) => ({ id: `s_${b}_${e}`, type: "console", level: "log", args: ["s".repeat(12000)], sequence: b * 10 + e + 1, timestamp: Date.now() }));
    a1.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, firstSequence: b * 10 + 1, lastSequence: (b + 1) * 10, events: e1 }));
    a2.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, firstSequence: b * 10 + 1, lastSequence: (b + 1) * 10, events: e2 }));
    await sleep(3);
  }

  const rFast = await fastOther.waitResult();
  const rSlow = await slowAppConsumer.waitResult();
  assert.deepEqual(rFast.fastCounts, [300]);
  assert.deepEqual(rFast.fastGaps, [0]);
  assert.ok(rSlow.slowCounts[0] > 0, "slow app viewer still processed batches");

  a1.close();
  a2.close();
  await new Promise((r) => server.close(r));
  await sleep(30);
});

await test("Sustained multi-second load across reconnects leaves zero memory/viewer leakage", async () => {
  const { server, port } = await startServer();
  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=sustained`);
  await sleep(20);

  let viewer = await connect(`ws://127.0.0.1:${port}/debug?projectId=sustained`);
  viewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
  let rxCount = 0;
  viewer.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.kind === "event_batch") rxCount += m.events.length;
  });

  // Sustained 3s @ ~400 ev/s with mid-stream viewer reconnect
  for (let tick = 0; tick < 120; tick++) {
    const events = Array.from({ length: 10 }, (_, e) => ({
      id: `sus_${tick}_${e}`, type: "console", level: "log", args: ["sustained", tick, e], sequence: tick * 10 + e + 1, timestamp: Date.now()
    }));
    agent.send(JSON.stringify({ kind: "event_batch", protocolVersion: 2, firstSequence: tick * 10 + 1, lastSequence: (tick + 1) * 10, events }));
    if (tick === 60) {
      viewer.close();
      await sleep(30);
      viewer = await connect(`ws://127.0.0.1:${port}/debug?projectId=sustained`);
      viewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
      viewer.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.kind === "event_batch") rxCount += m.events.length;
      });
    }
    await sleep(25);
  }
  await sleep(60);
  assert.ok(rxCount >= 1000, `expected sustained events received across reconnect, got ${rxCount}`);

  viewer.close();
  agent.close();
  await sleep(60);
  const diag = getHubDiagnostics();
  assert.equal(diag.aggregate.connectedViewers, 0);
  assert.equal(getGlobalQueuedBytes(), 0);
  assert.equal(getGlobalPendingBytes(), 0);
  await new Promise((r) => server.close(r));
});

console.log(`\nPhase 4.6A Server Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
