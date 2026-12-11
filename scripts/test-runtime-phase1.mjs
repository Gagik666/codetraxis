/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const DIST_SRC = path.join(ROOT, "codetraxisAgent-dist");

function prepareEsmTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p1-agent-"));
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
        code = code.replace(/__PORT__/g, "0").replace(/__PROJECT_ID__/g, "test-proj");
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(DIST_SRC, tmp);
  return tmp;
}
const AGENT_DIST = prepareEsmTempDir();

const debugHub = require(path.join(ROOT, "server/dist/utils/agent/debugHub.js"));
const { installAgent } = require(path.join(ROOT, "server/dist/utils/agent/agentInstaller.js"));
const { parse: babelParse } = require("@babel/parser");
const { ProjectLifecycleController } = require(path.join(ROOT, "server/dist/utils/indexer/index.js"));
const {
  LOCAL_API_PREFIX,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
} = require(path.join(ROOT, "server/dist/skills/index.js"));
const express = require("express");

function makeTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-rt-p1-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function requestFixture(sec, port, route, { query, body } = {}) {
  const url = new URL(`http://127.0.0.1:${port}${LOCAL_API_PREFIX}${route}`);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
  const res = await fetch(url, {
    method: body ? "POST" : "GET", redirect: "error",
    headers: { Authorization: `Bearer ${sec.token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  return { status: res.status, raw, body: JSON.parse(raw) };
}

async function testErrorInterceptor() {
  process.stdout.write("1. Testing Browser & RN errorInterceptor, bounds, redaction & idempotency... ");
  const { setupErrorInterceptor, normalizeCapturedError } = await import(
    pathToFileURL(path.join(AGENT_DIST, "interceptors/errorInterceptor.js")).href
  );
  const { DEFAULT_CAPTURE_CONFIG } = await import(
    pathToFileURL(path.join(AGENT_DIST, "shared.js")).href
  );

  const sent = [];
  const bridge = {
    uid: () => `err_${sent.length + 1}`,
    send: (ev) => sent.push(ev),
    truncate: (v, max = 500) => (String(v).length > max ? String(v).slice(0, max) : String(v)),
    safeSerialize: (v) => String(v),
    config: DEFAULT_CAPTURE_CONFIG,
  };

  // Mock Browser addEventListener + RN ErrorUtils
  const listeners = new Map();
  let prevCalls = 0;
  let globalHandler = (err, isFatal) => {
    prevCalls++;
    return { handled: true, err, isFatal };
  };

  const prevAdd = globalThis.addEventListener;
  const prevErrorUtils = globalThis.ErrorUtils;
  delete globalThis.__tv_error_installed__;

  globalThis.addEventListener = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push(fn);
  };
  globalThis.ErrorUtils = {
    getGlobalHandler: () => globalHandler,
    setGlobalHandler: (fn) => {
      globalHandler = fn;
    },
  };

  try {
    setupErrorInterceptor(bridge);
    // Duplicate initialization must be no-op
    setupErrorInterceptor(bridge);
    assert.equal(listeners.get("error").length, 1);
    assert.equal(listeners.get("unhandledrejection").length, 1);

    // A) Resource error (img/script) ignored
    listeners.get("error")[0]({ type: "error", target: { tagName: "IMG" } });
    assert.equal(sent.length, 0);

    // B) Real uncaught JS error with secret in message & stack URL + >8 frames + agent frame
    const rawStack = [
      "TypeError: Failed with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def",
      "    at codetraxisAgent/interceptors/errorInterceptor.ts:10:5",
      "    at handleLogin (https://user:supersecret@app.example.com/auth?token=tok123&ok=1:12:4)",
      ...Array.from({ length: 12 }, (_, i) => `    at frame${i} (src/app.ts:${i + 1}:1)`),
    ].join("\n");
    const err1 = new TypeError("Bad password=hunter2");
    err1.stack = rawStack;
    listeners.get("error")[0]({ error: err1, message: err1.message, filename: "src/app.ts" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "error");
    assert.equal(sent[0].subtype, "uncaught_exception");
    assert.ok(!JSON.stringify(sent[0]).includes("supersecret"));
    assert.ok(!JSON.stringify(sent[0]).includes("tok123"));
    assert.ok(!JSON.stringify(sent[0]).includes("hunter2"));
    assert.ok(!sent[0].error.stack.includes("codetraxisAgent/"));
    const frameLines = sent[0].error.stack.split("\n").filter((l) => l.trim().startsWith("at "));
    assert.ok(frameLines.length <= 8, `Expected <=8 frames, got ${frameLines.length}`);

    // C) Unhandled rejections: string, object, null, circular
    listeners.get("unhandledrejection")[0]({ reason: "rejected token=secret_xyz" });
    listeners.get("unhandledrejection")[0]({ reason: { code: "E_FAIL", message: "boom" } });
    listeners.get("unhandledrejection")[0]({ reason: null });
    const circ = { a: 1 };
    circ.self = circ;
    listeners.get("unhandledrejection")[0]({ reason: circ });
    assert.equal(sent.length, 5);
    assert.equal(sent[1].subtype, "unhandled_rejection");
    assert.ok(!sent[1].error.message.includes("secret_xyz"));
    assert.equal(sent[2].error.code, "E_FAIL");
    assert.equal(sent[3].error.message, "Unhandled promise rejection");

    // D) React Native ErrorUtils wrapper invokes previous handler exactly once
    const rnErr = new Error("RN fatal");
    const ret = globalHandler(rnErr, true);
    assert.equal(prevCalls, 1);
    assert.equal(ret.handled, true);
    assert.equal(sent.length, 6);
    assert.equal(sent[5].subtype, "react_native_global_error");
    assert.equal(sent[5].isFatal, true);
  } finally {
    delete globalThis.__tv_error_installed__;
    if (prevAdd === undefined) delete globalThis.addEventListener;
    else globalThis.addEventListener = prevAdd;
    if (prevErrorUtils === undefined) delete globalThis.ErrorUtils;
    else globalThis.ErrorUtils = prevErrorUtils;
  }
  console.log("OK");
}

async function testAxiosXhrDuplicationAndNetworkOutcomes() {
  process.stdout.write("2. Testing Axios/XHR deduplication & Network outcome classification... ");
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = globalThis;
  globalThis.document = {};

  const { setupFetchInterceptor } = await import(
    pathToFileURL(path.join(AGENT_DIST, "interceptors/fetchInterceptor.js")).href
  );
  const { setupXhrInterceptor } = await import(
    pathToFileURL(path.join(AGENT_DIST, "interceptors/xhrInterceptor.js")).href
  );
  const { attachAxios, treeViewerBridge } = await import(
    pathToFileURL(path.join(AGENT_DIST, "index.js")).href
  );
  const { DEFAULT_CAPTURE_CONFIG } = await import(
    pathToFileURL(path.join(AGENT_DIST, "shared.js")).href
  );

  // Capture events from fetch & xhr interceptors
  const captured = [];
  const bridge = {
    uid: () => `net_${captured.length + 1}`,
    send: (ev) => captured.push(ev),
    truncate: (v, max = 500) => (String(v).length > max ? String(v).slice(0, max) : String(v)),
    safeSerialize: (v) => v,
    config: DEFAULT_CAPTURE_CONFIG,
  };

  const prevFetch = globalThis.fetch;
  const prevXhr = globalThis.XMLHttpRequest;
  delete globalThis.__tv_fetch_installed__;
  delete globalThis.__tv_xhr_installed__;

  // Mock fetch for 200, 404, 500, reject, abort
  let fetchMode = "200";
  globalThis.fetch = async () => {
    if (fetchMode === "reject") throw new TypeError("Failed to fetch");
    if (fetchMode === "abort") {
      const e = new Error("Aborted");
      e.name = "AbortError";
      throw e;
    }
    const status = Number(fetchMode);
    return {
      status,
      ok: status >= 200 && status < 400,
      headers: new Headers({ "content-type": "application/json" }),
      body: null,
      clone() {
        return this;
      },
    };
  };

  class MockXHR {
    constructor() {
      this._listeners = new Map();
      this.status = 0;
      this.responseType = "text";
      this.responseText = "";
    }
    addEventListener(name, fn) {
      if (!this._listeners.has(name)) this._listeners.set(name, []);
      this._listeners.get(name).push(fn);
    }
    emit(name) {
      for (const fn of this._listeners.get(name) ?? []) fn();
    }
    open() {}
    setRequestHeader() {}
    getResponseHeader() {
      return "application/json";
    }
    getAllResponseHeaders() {
      return "content-type: application/json\r\n";
    }
    send() {}
  }
  globalThis.XMLHttpRequest = MockXHR;

  try {
    setupFetchInterceptor(bridge);
    setupXhrInterceptor(bridge);

    // Fetch 200, 404, 500, reject, abort
    for (const mode of ["200", "404", "500"]) {
      fetchMode = mode;
      await globalThis.fetch(`https://api.example.com/${mode}`);
    }
    fetchMode = "reject";
    await assert.rejects(() => globalThis.fetch("https://api.example.com/down"));
    fetchMode = "abort";
    await assert.rejects(() => globalThis.fetch("https://api.example.com/abort"));

    const byUrl = (u) => captured.filter((e) => e.url === u && e.state !== "pending");
    assert.equal(byUrl("https://api.example.com/200")[0].transportState, "success");
    assert.equal(byUrl("https://api.example.com/200")[0].httpOutcome, "success");

    assert.equal(byUrl("https://api.example.com/404")[0].transportState, "success");
    assert.equal(byUrl("https://api.example.com/404")[0].httpOutcome, "failure");

    assert.equal(byUrl("https://api.example.com/500")[0].transportState, "success");
    assert.equal(byUrl("https://api.example.com/500")[0].httpOutcome, "failure");
    assert.equal(byUrl("https://api.example.com/500")[0].state, "error");

    assert.equal(byUrl("https://api.example.com/down")[0].transportState, "error");
    assert.equal(byUrl("https://api.example.com/down")[0].httpOutcome, "unknown");

    assert.equal(byUrl("https://api.example.com/abort")[0].transportState, "aborted");
    assert.equal(byUrl("https://api.example.com/abort")[0].httpOutcome, "unknown");

    // Direct XHR: timeout & abort
    const xhr1 = new globalThis.XMLHttpRequest();
    xhr1.open("GET", "https://api.example.com/xhr-timeout");
    xhr1.send();
    xhr1.emit("timeout");
    assert.equal(byUrl("https://api.example.com/xhr-timeout")[0].transportState, "error");
    assert.equal(byUrl("https://api.example.com/xhr-timeout")[0].httpOutcome, "unknown");

    const xhr2 = new globalThis.XMLHttpRequest();
    xhr2.open("GET", "https://api.example.com/xhr-abort");
    xhr2.send();
    xhr2.emit("abort");
    assert.equal(byUrl("https://api.example.com/xhr-abort")[0].transportState, "aborted");
    assert.equal(byUrl("https://api.example.com/xhr-abort")[0].httpOutcome, "unknown");

    // Axios with browser XHR adapter: MUST NOT emit duplicate axios event when XHR handles it
    const beforeAxiosCount = captured.length;
    const reqFns = [];
    const resFns = [];
    const axiosXhrInstance = {
      defaults: { adapter: ["xhr", "http", "fetch"] },
      interceptors: {
        request: { use: (ok) => reqFns.push(ok) },
        response: { use: (ok) => resFns.push(ok) },
      },
    };
    attachAxios(axiosXhrInstance);
    const cfgXhr = { method: "get", url: "https://api.example.com/axios-xhr" };
    reqFns[0](cfgXhr);
    // Simulate XHR adapter running
    const axXhr = new globalThis.XMLHttpRequest();
    axXhr.open("GET", "https://api.example.com/axios-xhr");
    axXhr.send();
    axXhr.status = 200;
    axXhr.emit("load");
    resFns[0]({ status: 200, config: cfgXhr, data: { ok: true } });
    const axiosXhrEvents = captured.slice(beforeAxiosCount).filter((e) => e.state !== "pending");
    assert.equal(axiosXhrEvents.length, 1, "Axios XHR request must emit only 1 terminal event");
    assert.equal(axiosXhrEvents[0].transport, "xhr");
  } finally {
    treeViewerBridge?.dispose?.();
    delete globalThis.__tv_fetch_installed__;
    delete globalThis.__tv_xhr_installed__;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevXhr === undefined) delete globalThis.XMLHttpRequest;
    else globalThis.XMLHttpRequest = prevXhr;
  }
  console.log("OK");
}

async function testRetentionAndPriorityEviction() {
  process.stdout.write("3. Testing debugHub priority retention, upsert, global caps & isolation... ");
  const projA = "rt-p1-projA";
  const projB = "rt-p1-projB";
  debugHub.clearProjectRuntimeRetention([projA, projB]);

  // Fill 240 normal 200 OK events
  for (let i = 0; i < 240; i++) {
    debugHub.upsertRetainedEvent(projA, {
      id: `ok_${i}`,
      type: "network",
      method: "GET",
      url: `https://api.example.com/ok/${i}`,
      status: 200,
      state: "success",
      transportState: "success",
      httpOutcome: "success",
      timestamp: 1000 + i,
      streamId: "stream_1",
      sequence: i + 1,
    });
  }

  // Insert pending -> upgrade to HTTP 500 + uncaught error
  debugHub.upsertRetainedEvent(projA, {
    id: "crit_500",
    type: "network",
    method: "POST",
    url: "https://api.example.com/auth/login",
    state: "pending",
    timestamp: 2000,
    streamId: "stream_1",
    sequence: 241,
  });
  debugHub.upsertRetainedEvent(projA, {
    id: "crit_500",
    type: "network",
    method: "POST",
    url: "https://api.example.com/auth/login",
    status: 500,
    httpStatus: 500,
    state: "error",
    transportState: "success",
    httpOutcome: "failure",
    timestamp: 2000,
    streamId: "stream_1",
    sequence: 241,
  });
  debugHub.upsertRetainedEvent(projA, {
    id: "crit_err",
    type: "error",
    subtype: "uncaught_exception",
    timestamp: 2001,
    streamId: "stream_1",
    sequence: 242,
    error: { name: "TypeError", message: "Cannot read token", stack: "TypeError: x\n at a.ts:1:1" },
  });

  // Burst 100 more normal events beyond 250 limit
  for (let i = 0; i < 100; i++) {
    debugHub.upsertRetainedEvent(projA, {
      id: `burst_${i}`,
      type: "console",
      level: "log",
      args: [`noisy log ${i}`],
      timestamp: 3000 + i,
      streamId: "stream_2",
      sequence: i + 1,
    });
  }

  const netRes = debugHub.queryRetainedRuntimeNetworkEvents([projA], { status: "500", limit: 25 });
  assert.equal(netRes.totalMatched, 1, "HTTP 500 must survive normal event burst");
  assert.equal(netRes.items[0].httpOutcome, "failure");
  assert.equal(netRes.items[0].transportState, "success");
  assert.equal(netRes.items[0].streamId, "stream_1");

  const errRes = debugHub.queryRetainedRuntimeErrorEvents([projA], { limit: 25 });
  assert.equal(errRes.totalMatched, 1, "Uncaught exception must survive normal event burst");
  assert.equal(errRes.items[0].id, "crit_err");

  // Stream filter isolates stream_1 vs stream_2
  const s1Con = debugHub.queryRetainedRuntimeConsoleEvents([projA], { streamId: "stream_1" });
  const s2Con = debugHub.queryRetainedRuntimeConsoleEvents([projA], { streamId: "stream_2" });
  assert.equal(s1Con.totalMatched, 0);
  assert.ok(s2Con.totalMatched > 0);

  // Malformed events safely ignored / normalized
  debugHub.upsertRetainedEvent(projA, null);
  debugHub.upsertRetainedEvent(projA, { type: "unknown_type" });
  debugHub.upsertRetainedEvent(projA, { type: "error", streamId: 123, sequence: -5 });
  const stats = debugHub.getRuntimeRetentionStats();
  assert.ok(stats.totalEvents <= stats.maxGlobalEvents);
  assert.ok(stats.totalBytes <= stats.maxGlobalBytes);

  // Project isolation
  const bErr = debugHub.queryRetainedRuntimeErrorEvents([projB], { limit: 25 });
  assert.equal(bErr.totalMatched, 0);

  // Global cap test across 5 projects (300 events each = 1500 > 1000 global max)
  const extraProjs = ["g1", "g2", "g3", "g4", "g5"];
  for (const p of extraProjs) {
    for (let i = 0; i < 220; i++) {
      debugHub.upsertRetainedEvent(p, {
        id: `${p}_${i}`,
        type: "console",
        level: "log",
        args: ["msg"],
        timestamp: 4000 + i,
      });
    }
  }
  const statsAfterGlobal = debugHub.getRuntimeRetentionStats();
  assert.ok(statsAfterGlobal.totalEvents <= 1000, `Global events ${statsAfterGlobal.totalEvents} exceeded 1000`);
  assert.ok(statsAfterGlobal.totalBytes <= 2 * 1024 * 1024);

  debugHub.clearProjectRuntimeRetention([projA, projB, ...extraProjs]);
  console.log("OK");
}

async function testGlobalFairnessAndAccounting() {
  process.stdout.write("3b. Testing global fairness (Scenarios A-E) & accounting consistency... ");
  const noisyProjs = ["fair_n1", "fair_n2", "fair_n3", "fair_n4"];
  const critProj = "fair_crit";
  const allProjs = [...noisyProjs, critProj];
  debugHub.clearProjectRuntimeRetention(allProjs);

  // Scenario A: 1 idle critical project + 4 noisy projects exceeding global 1000-event limit
  debugHub.upsertRetainedEvent(critProj, {
    id: "crit_idle_err",
    type: "error",
    subtype: "uncaught_exception",
    timestamp: 1000,
    error: { name: "CriticalIdleError", message: "must survive global eviction" },
  });
  for (let round = 0; round < 250; round++) {
    for (const np of noisyProjs) {
      debugHub.upsertRetainedEvent(np, {
        id: `${np}_${round}`,
        type: "console",
        level: "log",
        args: [`noisy log ${round}`],
        timestamp: 2000 + round,
      });
    }
  }
  const critRes = debugHub.queryRetainedRuntimeErrorEvents([critProj], { limit: 10 });
  assert.equal(critRes.totalMatched, 1, "Idle project critical error MUST survive global eviction of normal events");
  const statsA = debugHub.getRuntimeRetentionStats();
  assert.ok(statsA.totalEvents <= 1000);
  // Accounting consistency check (Scenario E)
  const sumEventsA = allProjs.reduce((s, p) => s + debugHub.getRuntimeConnectionSummary([p]).retainedEvents, 0);
  const sumBytesA = allProjs.reduce((s, p) => s + debugHub.getRuntimeConnectionSummary([p]).retainedBytes, 0);
  assert.equal(sumEventsA, statsA.totalEvents);
  assert.equal(sumBytesA, statsA.totalBytes);
  debugHub.clearProjectRuntimeRetention(allProjs);

  // Scenario B: Global 2 MB byte limit with mixed normal (~540B) + high-priority errors (~2KB)
  const medProj = "fair_byte_crit";
  const byteNoisy = ["fair_bn1", "fair_bn2", "fair_bn3", "fair_bn4", "fair_bn5", "fair_bn6"];
  const bigNormalMsg = "N".repeat(400);
  const bigErrMsg = "E".repeat(900);
  debugHub.upsertRetainedEvent(medProj, {
    id: "byte_crit_err",
    type: "error",
    subtype: "uncaught_exception",
    timestamp: 1000,
    error: { name: "ByteCrit", message: bigErrMsg },
  });
  for (let round = 0; round < 220; round++) {
    for (const bp of byteNoisy) {
      debugHub.upsertRetainedEvent(bp, {
        id: `${bp}_${round}`,
        type: "console",
        level: "log",
        args: [bigNormalMsg],
        timestamp: 2000 + round,
      });
    }
  }
  const statsB = debugHub.getRuntimeRetentionStats();
  assert.ok(statsB.totalEvents <= 1000);
  assert.ok(statsB.totalBytes <= 2 * 1024 * 1024);
  assert.equal(
    debugHub.queryRetainedRuntimeErrorEvents([medProj], { limit: 10 }).totalMatched,
    1,
    "High-priority error must survive global byte-limit eviction while normal events exist"
  );
  debugHub.clearProjectRuntimeRetention([medProj, ...byteNoisy]);

  // Scenario C: All high-priority events exceeding 1,000 global cap -> oldest high-priority evicted cleanly
  const highProjs = ["fair_h1", "fair_h2", "fair_h3", "fair_h4", "fair_h5"];
  for (let round = 0; round < 240; round++) {
    for (const hp of highProjs) {
      debugHub.upsertRetainedEvent(hp, {
        id: `${hp}_${round}`,
        type: "error",
        subtype: "uncaught_exception",
        timestamp: 1000 + round,
        error: { name: "HighErr", message: `err ${round}` },
      });
    }
  }
  const statsC = debugHub.getRuntimeRetentionStats();
  assert.equal(statsC.totalEvents, 1000);
  assert.ok(statsC.totalBytes <= 2 * 1024 * 1024);
  // Scenario D & E: per-project <= 250, sum == global
  let sumEvC = 0;
  let sumByC = 0;
  for (const hp of highProjs) {
    const s = debugHub.getRuntimeConnectionSummary([hp]);
    assert.ok(s.retainedEvents <= 250);
    assert.ok(s.retainedBytes <= 512 * 1024);
    sumEvC += s.retainedEvents;
    sumByC += s.retainedBytes;
  }
  assert.equal(sumEvC, statsC.totalEvents);
  assert.equal(sumByC, statsC.totalBytes);
  debugHub.clearProjectRuntimeRetention(highProjs);
  console.log("OK");
}

async function testWsHttpApiCliAndPerf() {
  process.stdout.write("4. Testing WS -> debugHub -> HTTP API -> REST runtime errors & perf... ");
  const tmp = makeTmp("e2e");
  const projDir = path.join(tmp, "app");
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "rt-e2e" }));
  fs.writeFileSync(path.join(projDir, "index.ts"), "export const x = 1;\n");

  const lifecycle = new ProjectLifecycleController();
  const app = express();
  app.use(express.json());
  const httpServer = http.createServer(app);
  debugHub.setupDebugHub(httpServer);

  let ws = null;
  let listening = false;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (ws && ws.readyState !== WebSocket.CLOSED) {
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              ws.terminate();
            } catch {}
            resolve();
          }, 500);
          t.unref?.();
          ws.once("close", () => {
            clearTimeout(t);
            resolve();
          });
          try {
            ws.close();
          } catch {
            clearTimeout(t);
            resolve();
          }
        });
      }
    } catch {}
    await lifecycle.shutdown().catch(() => {});
    if (listening) {
      try {
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 1000);
        t.unref?.();
        httpServer.close(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    rmSafe(tmp);
  };

  try {
    const handle = await lifecycle.openProject(projDir, undefined, { dataDir });
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 15000);

    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    listening = true;
    const port = httpServer.address().port;
    const sec = initializeLocalApiSecurity({ port, runtimeDir });
    const router = createSkillsHttpRouter({ lifecycle, securityConfig: sec });
    app.use(LOCAL_API_PREFIX, router.router);

    const pid = handle.watcherHandle.getEngine().projectId;
    debugHub.clearProjectRuntimeRetention([pid, handle.canonicalRoot]);

    // Connect real WS agent
    ws = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=${encodeURIComponent(pid)}`);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({
        kind: "event_batch",
        protocolVersion: 2,
        streamId: "tab_alpha",
        firstSequence: 1,
        lastSequence: 2,
        events: [
          {
            id: "ws_err_1",
            type: "error",
            subtype: "unhandled_rejection",
            sequence: 1,
            timestamp: Date.now(),
            error: {
              name: "AuthError",
              message: "Login failed with token=secret_abc",
              code: "E_AUTH",
              stack: "AuthError: x\n    at https://u:pw@ex.com/login?apikey=k123:5:2",
            },
          },
          {
            id: "ws_net_500",
            type: "network",
            transport: "fetch",
            method: "POST",
            url: "https://api.example.com/login?token=secret_q",
            status: 500,
            httpStatus: 500,
            state: "error",
            transportState: "success",
            httpOutcome: "failure",
            sequence: 2,
            timestamp: Date.now(),
          },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    // Auth check: 401 without token
    const unauth = await fetch(`http://127.0.0.1:${port}${LOCAL_API_PREFIX}/runtime/errors`);
    assert.equal(unauth.status, 401);

    // CLI runtime errors + --stream-id + --compact
    const cliErr = await requestFixture(sec, port, "/runtime/errors", { query: { projectId: pid, streamId: "tab_alpha" } });
    assert.equal(cliErr.status, 200, cliErr.raw);
    assert.equal(cliErr.body.totalMatched, 1);
    assert.equal(cliErr.body.items[0].subtype, "unhandled_rejection");
    assert.equal(cliErr.body.items[0].streamId, "tab_alpha");
    assert.ok(!cliErr.raw.includes("secret_abc"));
    assert.ok(!cliErr.raw.includes("k123"));

    const cliNet = await requestFixture(sec, port, "/runtime/network", { query: { projectId: pid, status: "500", streamId: "tab_alpha" } });
    assert.equal(cliNet.status, 200, cliNet.raw);
    assert.equal(cliNet.body.items[0].transportState, "success");
    assert.equal(cliNet.body.items[0].httpOutcome, "failure");
    assert.ok(!cliNet.raw.includes("secret_q"));

    // Perf check: 1,000 upserts + 100 queries
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      debugHub.upsertRetainedEvent("perf_proj", {
        id: `p_${i}`,
        type: i % 10 === 0 ? "error" : "network",
        subtype: "uncaught_exception",
        method: "GET",
        url: "https://api.example.com/item",
        status: i % 10 === 0 ? 500 : 200,
        state: i % 10 === 0 ? "error" : "success",
        timestamp: 1000 + i,
        error: i % 10 === 0 ? { name: "Err", message: "fail" } : undefined,
      });
    }
    const upsert1kMs = Number((performance.now() - t0).toFixed(2));
    const tQ0 = performance.now();
    for (let i = 0; i < 100; i++) {
      debugHub.queryRetainedRuntimeErrorEvents(["perf_proj"], { limit: 25 });
    }
    const query100Ms = Number((performance.now() - tQ0).toFixed(2));
    debugHub.clearProjectRuntimeRetention(["perf_proj", pid, handle.canonicalRoot]);
    console.log(`OK (1k upserts=${upsert1kMs}ms, 100 error queries=${query100Ms}ms)`);
  } finally {
    await cleanup();
  }
}

async function testAgentDistributionAndResolution() {
  process.stdout.write("5. Testing agentInstaller distribution & consumer module resolution... ");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p1-install-"));
  const rnProj = path.join(tmpBase, "rn-consumer");
  const htmlProj = path.join(tmpBase, "html-consumer");
  try {
    // A) React Native / Metro consumer fixture
    fs.mkdirSync(rnProj, { recursive: true });
    fs.writeFileSync(
      path.join(rnProj, "package.json"),
      JSON.stringify({ name: "rn-consumer", version: "1.0.0", dependencies: { "react-native": "0.76.0" } })
    );
    fs.writeFileSync(
      path.join(rnProj, "index.ts"),
      'import { AppRegistry } from "react-native";\nAppRegistry.registerComponent("App", () => () => null);\n'
    );

    const rnRes = await installAgent(rnProj, "proj-rn-resolve");
    assert.equal(rnRes.success, true, rnRes.error);
    const agentRoot = path.join(rnProj, "codetraxisAgent");
    const expectedFiles = [
      "index.js",
      "shared.js",
      "interceptors/consoleInterceptor.js",
      "interceptors/errorInterceptor.js",
      "interceptors/fetchInterceptor.js",
      "interceptors/xhrInterceptor.js",
    ];
    for (const rel of expectedFiles) {
      assert.ok(fs.existsSync(path.join(agentRoot, rel)), `Missing installed agent file: ${rel}`);
    }

    // Verify every relative import across all installed .js files resolves on disk & parses cleanly
    const walkJs = (dir) => {
      const out = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkJs(full));
        else if (ent.name.endsWith(".js")) out.push(full);
      }
      return out;
    };
    const jsFiles = walkJs(agentRoot);
    assert.ok(jsFiles.length >= expectedFiles.length);
    for (const jf of jsFiles) {
      const src = fs.readFileSync(jf, "utf8");
      const ast = babelParse(src, { sourceType: "module" });
      for (const node of ast.program.body) {
        if (node.type === "ImportDeclaration" && typeof node.source?.value === "string") {
          const spec = node.source.value;
          if (spec.startsWith(".")) {
            const target = path.resolve(path.dirname(jf), spec.endsWith(".js") ? spec : `${spec}.js`);
            assert.ok(fs.existsSync(target), `Unresolvable relative import '${spec}' in ${jf}`);
          }
        }
      }
    }
    const indexJs = fs.readFileSync(path.join(agentRoot, "index.js"), "utf8");
    assert.ok(indexJs.includes("setupErrorInterceptor(treeViewerBridge)"));
    assert.ok(!indexJs.includes("__PORT__") && !indexJs.includes("__PROJECT_ID__"));

    // B) Plain-HTML bundle fixture (verify syntax & no duplicate INSTALLED_KEY SyntaxError)
    fs.mkdirSync(path.join(htmlProj, "public"), { recursive: true });
    fs.writeFileSync(
      path.join(htmlProj, "package.json"),
      JSON.stringify({ name: "html-consumer", version: "1.0.0", dependencies: { "react-scripts": "5.0.1" } })
    );
    fs.writeFileSync(path.join(htmlProj, "public/index.html"), "<html><body><div id='root'></div></body></html>");
    const htmlRes = await installAgent(htmlProj, "proj-html-bundle");
    assert.equal(htmlRes.success, true, htmlRes.error);
    const bundle = fs.readFileSync(path.join(htmlProj, "public/codetraxisAgent.js"), "utf8");
    assert.ok(bundle.includes("setupErrorInterceptor(_bridge)"));
    new Function(bundle); // throws SyntaxError if any top-level const collisions remain

    console.log("OK");
  } finally {
    rmSafe(tmpBase);
  }
}

let currentPhase = "init";
const watchdog = setTimeout(() => {
  const resources =
    typeof process.getActiveResourcesInfo === "function"
      ? process.getActiveResourcesInfo()
      : [];
  console.error(
    `[WATCHDOG TIMEOUT] Still running phase='${currentPhase}'. Active resources: ${JSON.stringify(resources)}`
  );
  process.exit(1);
}, 30_000);
watchdog.unref?.();

try {
  currentPhase = "testErrorInterceptor";
  await testErrorInterceptor();
  currentPhase = "testAxiosXhrDuplicationAndNetworkOutcomes";
  await testAxiosXhrDuplicationAndNetworkOutcomes();
  currentPhase = "testRetentionAndPriorityEviction";
  await testRetentionAndPriorityEviction();
  currentPhase = "testGlobalFairnessAndAccounting";
  await testGlobalFairnessAndAccounting();
  currentPhase = "testWsHttpApiCliAndPerf";
  await testWsHttpApiCliAndPerf();
  currentPhase = "testAgentDistributionAndResolution";
  await testAgentDistributionAndResolution();
  currentPhase = "done";
  console.log("\nALL PHASE 1 RUNTIME EVIDENCE RELIABILITY TESTS PASSED!");
} finally {
  clearTimeout(watchdog);
  rmSafe(AGENT_DIST);
}
