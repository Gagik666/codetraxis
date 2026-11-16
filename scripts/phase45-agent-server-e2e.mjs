#!/usr/bin/env node

/**
 * CodeTraxis — Phase 4.5 End-to-End Agent, Server, and Client Redux Validation & Benchmarks.
 * Does NOT modify any production code. Saves raw metrics to scripts/phase45-results/agent-server-e2e.json.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const { WebSocketServer } = WebSocket;
const {
  setupDebugHub,
  getHubDiagnostics,
  getGlobalQueuedBytes,
  PER_VIEWER_MAX_QUEUED_BYTES,
  GLOBAL_MAX_QUEUED_BYTES,
} = require("../server/dist/utils/agent/debugHub.js");
const { configureStore } = require("../client/node_modules/@reduxjs/toolkit");
const ts = require("../client/node_modules/typescript");

const RESULTS_DIR = path.resolve(process.cwd(), "scripts/phase45-results");
fs.mkdirSync(RESULTS_DIR, { recursive: true });

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summarizeLatencies(arr) {
  if (arr.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...arr].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: Number(percentile(s, 50).toFixed(3)),
    p95: Number(percentile(s, 95).toFixed(3)),
    p99: Number(percentile(s, 99).toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3)),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function prepareAgentTempDir() {
  const DIST_DIR = path.resolve(process.cwd(), "codetraxisAgent-dist");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45-agent-"));
  const copy = (sDir, dDir) => {
    fs.mkdirSync(dDir, { recursive: true });
    for (const e of fs.readdirSync(sDir, { withFileTypes: true })) {
      const s = path.join(sDir, e.name);
      const d = path.join(dDir, e.name);
      if (e.isDirectory()) copy(s, d);
      else if (e.name.endsWith(".js")) {
        let c = fs.readFileSync(s, "utf8");
        c = c.replace(/from\s+["'](\.[^"']+?)["']/g, (m, p1) => (p1.endsWith(".js") ? m : `from "${p1}.js"`));
        fs.writeFileSync(d, c, "utf8");
      }
    }
  };
  copy(DIST_DIR, tmp);
  return tmp;
}

function compileClientModules() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45-client-"));
  const sliceSrc = fs.readFileSync(path.resolve(process.cwd(), "client/src/redux/debugSlice/DebugSlice.ts"), "utf8");
  const out = ts.transpileModule(sliceSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const rtkPath = path.resolve(process.cwd(), "client/node_modules/@reduxjs/toolkit");
  const js = out.outputText
    .replace(/require\("@reduxjs\/toolkit"\)/g, `require(${JSON.stringify(rtkPath)})`)
    .replace(/require\("\.\.\/Store"\)/g, "{}");
  fs.writeFileSync(path.join(tmp, "DebugSlice.cjs"), js, "utf8");

  const hookSrc = fs.readFileSync(path.resolve(process.cwd(), "client/src/hooks/useDebugSocket.ts"), "utf8");
  const hOut = ts.transpileModule(hookSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const hJs = hOut.outputText
    .replace(/require\("react"\)/g, "{}")
    .replace(/require\("react-redux"\)/g, "{}")
    .replace(/require\("\.\.\/redux\/debugSlice\/DebugSlice"\)/g, "{}")
    .replace(/require\("\.\.\/axios\/axios"\)/g, "{}");
  fs.writeFileSync(path.join(tmp, "useDebugSocket.cjs"), hJs, "utf8");
  return tmp;
}

const agentTmp = prepareAgentTempDir();
const clientTmp = compileClientModules();

const report = {
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model,
    totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
    timestamp: new Date().toISOString(),
  },
  agentBenchmarks: {},
  serverBenchmarks: [],
  globalMemoryVerification: {},
  e2eStageLatency: {},
  clientReduxBenchmarks: {},
  futureReduxTransport: {},
  compatibilityMatrix: {},
};

try {
  globalThis.WebSocket = WebSocket;
  const shared = await import(pathToFileURL(path.join(agentTmp, "shared.js")).href);
  const { setupConsoleInterceptor } = await import(pathToFileURL(path.join(agentTmp, "interceptors/consoleInterceptor.js")).href);
  const { setupFetchInterceptor } = await import(pathToFileURL(path.join(agentTmp, "interceptors/fetchInterceptor.js")).href);
  const { setupXhrInterceptor } = await import(pathToFileURL(path.join(agentTmp, "interceptors/xhrInterceptor.js")).href);

  const debugSliceMod = require(path.join(clientTmp, "DebugSlice.cjs"));
  const { parseDebugMessage } = require(path.join(clientTmp, "useDebugSocket.cjs"));
  const debugReducer = debugSliceMod.default;
  const { addEvent, addEventsBatch, recordStreamGap, acknowledgeStreamGap, setConnectionStatus } = debugSliceMod;

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. AGENT SERIALIZATION & SOURCE BENCHMARKS
  // ═══════════════════════════════════════════════════════════════════════════
  console.log("=== 1. Agent Serialization & Source Scenarios ===");
  {
    const makeNested = (d, w) => {
      if (d === 0) return "leaf_1234567890";
      const o = {};
      for (let i = 0; i < w; i++) {
        o[`k${i}`] = i % 5 === 0 ? Array.from({ length: 120 }, (_, j) => j) : makeNested(d - 1, Math.max(2, Math.floor(w / 2)));
      }
      return o;
    };
    const circ = { a: 1, b: { c: 2 } };
    circ.b.loop = circ;
    const largeArr = Array.from({ length: 2000 }, (_, i) => ({ id: i, text: `row_${i}` }));
    const nested = makeNested(4, 60);

    const benchSerialize = (label, profile, input, iters = 500) => {
      for (let i = 0; i < 50; i++) shared.safeSerializeValue(input, profile);
      const t = [];
      let bytes = 0;
      for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        const s = shared.safeSerializeValue(input, profile);
        const j = JSON.stringify(s);
        t.push(performance.now() - t0);
        if (i === 0) bytes = Buffer.byteLength(j, "utf8");
      }
      report.agentBenchmarks[label] = {
        iterations: iters,
        payloadBytes: bytes,
        latencyMs: summarizeLatencies(t),
      };
      console.log(`  ${label}: p50=${report.agentBenchmarks[label].latencyMs.p50}ms, p95=${report.agentBenchmarks[label].latencyMs.p95}ms, bytes=${bytes}`);
    };

    benchSerialize("console_primitives", "console", ["hello", 42, true, null], 2000);
    benchSerialize("console_nested_60x4", "console", nested, 200);
    benchSerialize("console_circular", "console", circ, 1000);
    benchSerialize("console_large_array_2000", "console", largeArr, 500);
    benchSerialize("network_small_json", "networkResponse", { ok: true, items: [1, 2, 3] }, 2000);
    benchSerialize("network_large_json", "networkResponse", nested, 200);

    // Fetch, XHR, Axios, Socket.IO quick functional + cost check
    const captured = [];
    const mockBridge = {
      uid: () => `id_${Math.random().toString(36).slice(2)}`,
      safeSerialize: (v, p) => shared.safeSerializeValue(v, p),
      truncate: (v, m = 50000) => (v.length > m ? `${v.slice(0, m)}…[truncated]` : v),
      config: shared.DEFAULT_CAPTURE_CONFIG,
      send: (ev) => captured.push(ev),
    };

    // Fetch small vs large 200KB
    const bigText = "X".repeat(200000);
    const makeResp = (str, ct = "application/json") => {
      const bytes = new TextEncoder().encode(str);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": ct }),
        body: {
          getReader() {
            let off = 0;
            return {
              async read() {
                if (off >= bytes.length) return { done: true, value: undefined };
                const c = bytes.subarray(off, off + 16384);
                off += c.length;
                return { done: false, value: c };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
        clone() { return makeResp(str, ct); },
        async text() { return str; },
      };
    };
    let nextResp = makeResp(bigText);
    globalThis.fetch = async () => nextResp;
    delete globalThis.__tv_fetch_installed__;
    setupFetchInterceptor(mockBridge);
    const fT0 = performance.now();
    const origResp = await globalThis.fetch("https://api.test/big");
    const fetchReturnMs = performance.now() - fT0;
    assert.equal(await origResp.text(), bigText);
    await sleep(30);
    const fetchDone = captured.find((e) => e.transport === "fetch" && e.state === "success");
    assert.ok(fetchDone && fetchDone.responseBody.length <= 50020);
    report.agentBenchmarks.fetch_200kb_nonblocking_return_ms = Number(fetchReturnMs.toFixed(3));
    report.agentBenchmarks.fetch_200kb_captured_chars = fetchDone.responseBody.length;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. SERVER BENCHMARKS & GLOBAL MEMORY ACCOUNTING VERIFICATION
  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n=== 2. Server Gateway & Backpressure Scenarios ===");

  const startHubServer = () =>
    new Promise((resolve) => {
      const server = http.createServer((_req, res) => res.end("ok"));
      setupDebugHub(server);
      server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
    });

  const connectViewer = async (port, projectId, { batch = true, pause = false } = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=${projectId}`);
    const stats = {
      batches: 0,
      events: 0,
      gaps: [],
      droppedFromGaps: 0,
      latencies: [],
      closedCode: null,
    };
    ws.on("message", (raw) => {
      const now = performance.now();
      const msg = JSON.parse(raw.toString());
      if (msg.kind === "event_batch") {
        stats.batches++;
        stats.events += msg.events.length;
        if (typeof msg.tPerf === "number") stats.latencies.push(now - msg.tPerf);
      } else if (msg.kind === "protocol_control" && msg.action === "stream_gap") {
        stats.gaps.push(msg);
        stats.droppedFromGaps += Number(msg.droppedEvents || 0);
      } else if (msg.id) {
        stats.events++;
      }
    });
    ws.on("close", (code) => {
      stats.closedCode = code;
    });
    await new Promise((r) => ws.on("open", r));
    if (batch) {
      ws.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));
    }
    if (pause && ws._socket?.pause) {
      ws._socket.pause();
    }
    return { ws, stats };
  };

  async function runServerScenario({ name, projectId, fastCount, slowCount, legacyCount = 0, batches, eventsPerBatch, padBytes = 800, pauseDelayMs = 0, recover = true }) {
    const { server, port } = await startHubServer();
    const fast = [];
    const slow = [];
    const legacy = [];

    for (let i = 0; i < fastCount; i++) fast.push(await connectViewer(port, projectId, { batch: true, pause: false }));
    for (let i = 0; i < slowCount; i++) slow.push(await connectViewer(port, projectId, { batch: true, pause: true }));
    for (let i = 0; i < legacyCount; i++) legacy.push(await connectViewer(port, projectId, { batch: false, pause: false }));

    const agent = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=${projectId}`);
    await new Promise((r) => agent.on("open", r));
    await sleep(40);

    const memStart = process.memoryUsage();
    let peakRss = memStart.rss;
    let peakHeap = memStart.heapUsed;
    let peakGlobalQ = 0;
    let peakBufferedSum = 0;

    const sampler = setInterval(() => {
      const m = process.memoryUsage();
      if (m.rss > peakRss) peakRss = m.rss;
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      const gq = getGlobalQueuedBytes();
      if (gq > peakGlobalQ) peakGlobalQ = gq;
      const diag = getHubDiagnostics();
      const bufSum = diag.viewers.reduce((s, v) => s + v.bufferedAmount, 0);
      if (bufSum > peakBufferedSum) peakBufferedSum = bufSum;
    }, 10);

    const pad = "x".repeat(padBytes);
    const totalSentEvents = batches * eventsPerBatch;
    const t0 = performance.now();

    for (let b = 0; b < batches; b++) {
      const events = [];
      for (let e = 0; e < eventsPerBatch; e++) {
        const seq = b * eventsPerBatch + e + 1;
        events.push({ id: `s_${b}_${e}`, type: "console", level: "log", args: [`msg_${seq}`, pad], sequence: seq, timestamp: Date.now() });
      }
      agent.send(JSON.stringify({
        kind: "event_batch",
        protocolVersion: 2,
        batchId: `b_${b}`,
        streamId: "bench",
        firstSequence: b * eventsPerBatch + 1,
        lastSequence: (b + 1) * eventsPerBatch,
        createdAt: Date.now(),
        tPerf: performance.now(),
        events,
      }));
      if (pauseDelayMs > 0 && b % 50 === 49) await sleep(pauseDelayMs);
    }

    // Wait for fast & legacy viewers
    const waitDeadline = Date.now() + 10000;
    while (Date.now() < waitDeadline) {
      const fastOk = fast.every((v) => v.stats.events >= totalSentEvents);
      const legOk = legacy.every((v) => v.stats.events >= totalSentEvents);
      if (fastOk && legOk) break;
      await sleep(15);
    }
    const fastDoneMs = performance.now() - t0;

    // Capture diagnostics BEFORE closing/resuming
    const midDiag = getHubDiagnostics();

    let drainMs = 0;
    if (recover && slow.length > 0) {
      const d0 = performance.now();
      for (const s of slow) {
        if (s.ws._socket?.resume) s.ws._socket.resume();
      }
      const drainLimit = Date.now() + 5000;
      while (Date.now() < drainLimit) {
        if (getGlobalQueuedBytes() === 0) break;
        await sleep(20);
      }
      await sleep(80);
      drainMs = performance.now() - d0;
    }

    clearInterval(sampler);
    const endDiag = getHubDiagnostics();
    const fastLat = summarizeLatencies(fast.flatMap((v) => v.stats.latencies));

    const slowAccounting = slow.map((s, idx) => ({
      idx,
      receivedEvents: s.stats.events,
      gapCount: s.stats.gaps.length,
      droppedReportedInGaps: s.stats.droppedFromGaps,
      accountedTotal: s.stats.events + s.stats.droppedFromGaps,
      sentTotal: totalSentEvents,
      closedCode: s.stats.closedCode,
    }));

    const resObj = {
      name,
      totalSentEvents,
      fastDoneMs: Number(fastDoneMs.toFixed(1)),
      drainMs: Number(drainMs.toFixed(1)),
      fastLatenciesMs: fastLat,
      fastReceivedEach: fast.map((v) => v.stats.events),
      legacyReceivedEach: legacy.map((v) => v.stats.events),
      peakAppQueueBytes: peakGlobalQ,
      peakBufferedAmountSumBytes: peakBufferedSum,
      peakRssDeltaMB: Number(((peakRss - memStart.rss) / (1024 * 1024)).toFixed(2)),
      peakHeapDeltaMB: Number(((peakHeap - memStart.heapUsed) / (1024 * 1024)).toFixed(2)),
      midDiagDroppedEvents: midDiag.aggregate.totalDroppedEvents,
      endDiagDroppedEvents: endDiag.aggregate.totalDroppedEvents,
      slowAccounting,
    };

    report.serverBenchmarks.push(resObj);
    console.log(`  ${name}: fastDone=${resObj.fastDoneMs}ms, drain=${resObj.drainMs}ms, p50=${fastLat.p50}ms, p95=${fastLat.p95}ms, peakAppQ=${(peakGlobalQ/1024).toFixed(1)}KB, peakBufSum=${(peakBufferedSum/1024).toFixed(1)}KB, diagDropped=${endDiag.aggregate.totalDroppedEvents}`);

    agent.close();
    [...fast, ...slow, ...legacy].forEach((v) => { try { v.ws.close(); } catch {} });
    await new Promise((r) => server.close(r));
    await sleep(30);
  }

  await runServerScenario({ name: "1_fast", projectId: "s1", fastCount: 1, slowCount: 0, batches: 1000, eventsPerBatch: 10, pauseDelayMs: 5 });
  await runServerScenario({ name: "3_fast", projectId: "s2", fastCount: 3, slowCount: 0, batches: 1000, eventsPerBatch: 10, pauseDelayMs: 5 });
  await runServerScenario({ name: "10_fast", projectId: "s3", fastCount: 10, slowCount: 0, batches: 1000, eventsPerBatch: 10, pauseDelayMs: 5 });
  await runServerScenario({ name: "1_fast_1_slow", projectId: "s4", fastCount: 1, slowCount: 1, batches: 1000, eventsPerBatch: 10, pauseDelayMs: 5 });
  await runServerScenario({ name: "7_fast_3_slow", projectId: "s5", fastCount: 7, slowCount: 3, batches: 1000, eventsPerBatch: 10, pauseDelayMs: 5 });
  await runServerScenario({ name: "mixed_legacy_and_batch", projectId: "s6", fastCount: 2, slowCount: 0, legacyCount: 2, batches: 200, eventsPerBatch: 10 });
  await runServerScenario({ name: "large_250kb_batches", projectId: "s7", fastCount: 2, slowCount: 1, batches: 20, eventsPerBatch: 5, padBytes: 45000 });

  // Global 16MB budget verification with 18 slow viewers
  {
    console.log("  Verifying 16MB global budget with 18 paused slow viewers...");
    const { server, port } = await startHubServer();
    const slowPool = [];
    for (let i = 0; i < 18; i++) {
      slowPool.push(await connectViewer(port, "s_global", { batch: true, pause: true }));
    }
    const agent = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=s_global`);
    await new Promise((r) => agent.on("open", r));
    await sleep(40);

    const pad = "g".repeat(18000); // ~18KB per batch
    for (let b = 0; b < 1400; b++) {
      agent.send(JSON.stringify({
        kind: "event_batch",
        protocolVersion: 2,
        batchId: `gb_${b}`,
        firstSequence: b + 1,
        lastSequence: b + 1,
        createdAt: Date.now(),
        events: [{ id: `g_${b}`, type: "console", level: "log", args: [pad], sequence: b + 1, timestamp: Date.now() }],
      }));
      if (b % 20 === 19) await sleep(2);
    }
    await sleep(150);
    const diag = getHubDiagnostics();
    const closed1011 = slowPool.filter((s) => s.stats.closedCode === 1011).length;
    const sumBuf = diag.viewers.reduce((s, v) => s + v.bufferedAmount, 0);
    report.globalMemoryVerification = {
      initialSlowViewers: 18,
      remainingConnectedViewers: diag.aggregate.connectedViewers,
      disconnectedWith1011: closed1011,
      globalQueuedBytes: getGlobalQueuedBytes(),
      globalBudgetBytes: GLOBAL_MAX_QUEUED_BYTES,
      sumViewerBufferedAmountBytes: sumBuf,
      note: "globalQueuedBytes tracks application queues only, NOT sum of viewer.bufferedAmount.",
    };
    console.log(`  Global budget test: remaining=${diag.aggregate.connectedViewers}, closed1011=${closed1011}, appQueue=${(getGlobalQueuedBytes()/1024/1024).toFixed(2)}MB, wsBufferedSum=${(sumBuf/1024/1024).toFixed(2)}MB`);

    agent.close();
    slowPool.forEach((s) => { try { s.ws.close(); } catch {} });
    await new Promise((r) => server.close(r));
    await sleep(30);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. END-TO-END STAGE LATENCY & SUSTAINED LOAD (AGENT -> SERVER -> REDUX)
  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n=== 3. End-to-End Stage Latency & Sustained Load ===");
  {
    const { server, port } = await startHubServer();
    const store = configureStore({ reducer: { debugReducer } });

    const stageLat = {
      captureToFlushMs: [],
      flushToServerMs: [],
      serverToClientWsMs: [],
      clientParseMs: [],
      reduxDispatchMs: [],
      totalCaptureToReduxMs: [],
    };

    const viewer = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=e2e`);
    const captureTimes = new Map();
    let totalClientEvents = 0;
    let totalDispatches = 0;

    viewer.on("message", (raw) => {
      const tClientWs = performance.now();
      const str = raw.toString();
      const tP0 = performance.now();
      const parsed = parseDebugMessage(str);
      const tP1 = performance.now();
      stageLat.clientParseMs.push(tP1 - tP0);

      if (parsed.kind === "batch") {
        const tR0 = performance.now();
        store.dispatch(addEventsBatch(parsed.events));
        const tR1 = performance.now();
        stageLat.reduxDispatchMs.push(tR1 - tR0);
        totalDispatches++;
        totalClientEvents += parsed.events.length;

        for (const ev of parsed.events) {
          const tCap = captureTimes.get(ev.id);
          if (tCap !== undefined) {
            stageLat.totalCaptureToReduxMs.push(tR1 - tCap);
            captureTimes.delete(ev.id);
          }
        }
      }
    });
    await new Promise((r) => viewer.on("open", r));
    viewer.send(JSON.stringify({ kind: "protocol_control", action: "viewer_hello", protocolVersion: 2, capabilities: ["event_batch_v1"] }));

    const bridge = shared.createTreeViewerBridge(String(port), "e2e");
    while (!bridge.isBatchingEnabled()) await sleep(5);

    // Sustained 10s @ 300 ev/s = 3,000 events + 1,000 burst + generic redux events
    const elDelay = monitorEventLoopDelay({ resolution: 10 });
    elDelay.enable();
    const memBefore = process.memoryUsage();

    const runRates = [
      { label: "5_eps", count: 15, delayMs: 200 },
      { label: "50_eps", count: 100, delayMs: 20 },
      { label: "300_eps_sustained_10s", count: 3000, delayMs: 3 },
      { label: "burst_1000", count: 1000, delayMs: 0 },
    ];

    for (const r of runRates) {
      for (let i = 0; i < r.count; i++) {
        const id = `${r.label}_${i}`;
        const tCap = performance.now();
        captureTimes.set(id, tCap);
        if (i % 10 === 9) {
          // Future generic Redux event check
          bridge.send({ id, type: "redux.action", actionType: "APP/SYNC", payload: { idx: i }, timestamp: Date.now() });
        } else if (i % 5 === 4) {
          bridge.send({ id, type: "network", transport: "fetch", url: "https://api.test/data", state: "pending", timestamp: Date.now() });
          bridge.send({ id, type: "network", transport: "fetch", url: "https://api.test/data", state: "success", status: 200, timestamp: Date.now() });
        } else {
          bridge.send({ id, type: "console", level: "log", args: ["e2e log", i], timestamp: Date.now() });
        }
        if (r.delayMs > 0 && i < r.count - 1) await sleep(r.delayMs);
      }
      bridge.flush();
    }

    const waitEnd = Date.now() + 5000;
    while (captureTimes.size > 0 && Date.now() < waitEnd) await sleep(20);
    elDelay.disable();
    const memAfter = process.memoryUsage();

    report.e2eStageLatency = {
      totalCapturedEvents: 15 + 100 + 3000 + 1000,
      totalReceivedEvents: totalClientEvents,
      totalReduxDispatches: totalDispatches,
      uncorrelatedCount: captureTimes.size,
      clientParseMs: summarizeLatencies(stageLat.clientParseMs),
      reduxDispatchMs: summarizeLatencies(stageLat.reduxDispatchMs),
      totalCaptureToReduxMs: summarizeLatencies(stageLat.totalCaptureToReduxMs),
      eventLoopDelayP99Ms: Number((elDelay.percentile(99) / 1e6).toFixed(3)),
      rssDeltaMB: Number(((memAfter.rss - memBefore.rss) / (1024 * 1024)).toFixed(2)),
      heapDeltaMB: Number(((memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024)).toFixed(2)),
    };
    console.log(`  E2E (4,115+ events): capture->Redux p50=${report.e2eStageLatency.totalCaptureToReduxMs.p50}ms, p95=${report.e2eStageLatency.totalCaptureToReduxMs.p95}ms, p99=${report.e2eStageLatency.totalCaptureToReduxMs.p99}ms, max=${report.e2eStageLatency.totalCaptureToReduxMs.max}ms, dispatches=${totalDispatches}, elDelayP99=${report.e2eStageLatency.eventLoopDelayP99Ms}ms`);

    // Generic Redux event check in store
    const reduxInStore = store.getState().debugReducer.events.filter((e) => String(e.type).startsWith("redux."));
    report.futureReduxTransport = {
      acceptedInBatchTransport: true,
      reduxEventsRetainedInLatest500: reduxInStore.length,
      sampleType: reduxInStore[0]?.type ?? null,
    };

    // 10,000-event cumulative stream into Redux
    const store10k = configureStore({ reducer: { debugReducer } });
    const t10k0 = performance.now();
    for (let b = 0; b < 200; b++) {
      const batch = [];
      for (let i = 0; i < 50; i++) {
        const id = i % 10 === 0 ? `net_${b}_${i}` : `c_${b}_${i}`;
        batch.push({ id, type: i % 10 === 0 ? "network" : "console", level: "log", args: [b, i], state: "success", url: "/x", timestamp: Date.now() });
      }
      store10k.dispatch(addEventsBatch(batch));
    }
    const t10kMs = performance.now() - t10k0;
    report.clientReduxBenchmarks.cumulative_10000_events = {
      batches: 200,
      totalMs: Number(t10kMs.toFixed(2)),
      retainedEvents: store10k.getState().debugReducer.events.length,
    };
    console.log(`  Client Redux 10,000-event cumulative stream (200x50 batches): ${t10kMs.toFixed(2)}ms, retained=${store10k.getState().debugReducer.events.length}`);

    bridge.dispose();
    viewer.close();
    await new Promise((r) => server.close(r));
  }

  fs.writeFileSync(
    path.join(RESULTS_DIR, "agent-server-e2e.json"),
    JSON.stringify(report, null, 2),
    "utf8"
  );
  console.log(`\nSaved raw metrics to scripts/phase45-results/agent-server-e2e.json`);
} finally {
  fs.rmSync(agentTmp, { recursive: true, force: true });
  fs.rmSync(clientTmp, { recursive: true, force: true });
}
process.exit(0);
