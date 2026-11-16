#!/usr/bin/env node

/**
 * Phase 4.1 Automated Test Suite for codetraxisAgent-dist.
 * Tests bounded serialization, all interceptors, network body limits,
 * and disconnected queue policies without modifying production behavior.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DIST_DIR = path.resolve(process.cwd(), "codetraxisAgent-dist");

// Copy codetraxisAgent-dist to a temp dir with .js extensions on relative imports
// so Node.js ESM can load the exact compiled tsc output directly.
function prepareEsmTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-agent-test-"));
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
  copyAndFix(DIST_DIR, tmp);
  return tmp;
}

const tmpDir = prepareEsmTempDir();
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

try {
  // Set browser-like globals before importing index.js so bridge initializes
  const sentEvents = [];
  class MockWebSocket {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      MockWebSocket.instances.push(this);
    }
    send(data) {
      this.sent.push(data);
      sentEvents.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = MockWebSocket;
  globalThis.window = globalThis;
  globalThis.document = {};
  globalThis.addEventListener = () => {};

  const shared = await import(pathToFileURL(path.join(tmpDir, "shared.js")).href);
  const { setupConsoleInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/consoleInterceptor.js")).href
  );
  const { setupFetchInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/fetchInterceptor.js")).href
  );
  const { setupXhrInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/xhrInterceptor.js")).href
  );

  console.log("\n=== 1. Serialization Tests ===");

  await test("Circular object is detected accurately", () => {
    const a = { name: "root" };
    a.self = a;
    const res = shared.safeSerializeValue(a, "console");
    assert.equal(res.name, "root");
    assert.equal(res.self, "[circular]");
  });

  await test("Repeated non-circular reference is NOT marked circular", () => {
    const leaf = { val: 42 };
    const obj = { first: leaf, second: leaf };
    const res = shared.safeSerializeValue(obj, "console");
    assert.deepEqual(res.first, { val: 42 });
    assert.deepEqual(res.second, { val: 42 });
  });

  await test("Deeply nested object respects maxDepth", () => {
    let curr = { end: true };
    for (let i = 0; i < 10; i++) curr = { next: curr };
    const res = shared.safeSerializeValue(curr, "console");
    assert.equal(res.next.next.next.next, "[truncated:depth]");
  });

  await test("Large object & array respect maxKeys and maxArrayItems", () => {
    const bigObj = {};
    for (let i = 0; i < 200; i++) bigObj[`k${i}`] = i;
    const resObj = shared.safeSerializeValue(bigObj, "console");
    assert.equal(Object.keys(resObj).length, 31); // 30 keys + "..."
    assert.match(resObj["..."], /\[truncated:keys:170\]/);

    const bigArr = Array.from({ length: 500 }, (_, i) => i);
    const resArr = shared.safeSerializeValue(bigArr, "console");
    assert.equal(resArr.length, 51); // 50 items + marker
    assert.match(resArr[50], /\[truncated:items:450\]/);
  });

  await test("Extremely long string is truncated", () => {
    const s = "a".repeat(100000);
    const res = shared.safeSerializeValue(s, "console");
    assert.ok(res.length < 4050);
    assert.ok(res.endsWith("…[truncated]"));
  });

  await test("BigInt, Symbol, Function, Date, RegExp, Map, Set, Error, TypedArray", () => {
    const input = {
      bi: 12345678901234567890n,
      sym: Symbol("mySym"),
      fn: function namedFn() {},
      d: new Date("2026-01-01T00:00:00.000Z"),
      badD: new Date("invalid"),
      re: /abc/gi,
      m: new Map([["a", 1]]),
      s: new Set([1, 2]),
      err: new TypeError("bad type"),
      u8: new Uint8Array([1, 2, 3, 4]),
      ab: new ArrayBuffer(16),
    };
    const res = shared.safeSerializeValue(input, "console");
    assert.equal(res.bi, "[BigInt: 12345678901234567890]");
    assert.equal(res.sym, "[Symbol: mySym]");
    assert.equal(res.fn, "[Function: namedFn]");
    assert.equal(res.d, "2026-01-01T00:00:00.000Z");
    assert.equal(res.badD, "[Invalid Date]");
    assert.equal(res.re, "/abc/gi");
    assert.equal(res.m.__type, "Map");
    assert.equal(res.s.__type, "Set");
    assert.deepEqual(res.err, { __error: true, name: "TypeError", message: "bad type" });
    assert.equal(res.u8, "[binary: Uint8Array 4 bytes]");
    assert.equal(res.ab, "[binary: ArrayBuffer 16 bytes]");
    // Must be JSON.stringify-safe
    JSON.stringify(res);
  });

  await test("Throwing getter, throwing Proxy, and arbitrary toJSON are isolated", () => {
    let toJsonCalled = false;
    const objWithGetterAndToJson = {
      ok: 1,
      toJSON() {
        toJsonCalled = true;
        return { hijacked: true };
      },
      get boom() {
        throw new Error("getter exploded");
      },
    };
    const throwingProxy = new Proxy({}, {
      ownKeys() { throw new Error("proxy ownKeys exploded"); },
    });

    const res1 = shared.safeSerializeValue(objWithGetterAndToJson, "console");
    assert.equal(res1.ok, 1);
    assert.equal(res1.boom, "[unserializable:getter]");
    assert.equal(toJsonCalled, false);

    const res2 = shared.safeSerializeValue(throwingProxy, "console");
    assert.equal(res2, "[unserializable:proxy-keys]");
  });

  await test("Node/byte budget prevents 6.78MB nested blowup", () => {
    const makeNested = (d, w) => {
      if (d === 0) return "leaf_1234567890";
      const o = {};
      for (let i = 0; i < w; i++) {
        o[`k${i}`] = i % 5 === 0 ? Array.from({ length: 120 }, (_, j) => j) : makeNested(d - 1, Math.max(2, Math.floor(w / 2)));
      }
      return o;
    };
    const huge = makeNested(4, 60);
    const res = shared.safeSerializeValue(huge, "console");
    const json = JSON.stringify(res);
    assert.ok(Buffer.byteLength(json) <= shared.DEFAULT_CAPTURE_CONFIG.profiles.console.maxBytes + 1024);
  });

  console.log("\n=== 2. Queue & Backpressure Tests ===");

  await test("Queue enforces count limit, byte limit, coalescing, and flushes on reconnect", () => {
    const bridge = shared.createTreeViewerBridge("3333", "proj-q", {
      queue: { maxEvents: 5, maxBytes: 500 },
    });
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    assert.equal(ws.readyState, 0); // disconnected

    // Send 10 events of ~120 bytes each -> byte limit 500 should retain ~3-4 events
    for (let i = 0; i < 10; i++) {
      bridge.send({ id: `q_${i}`, type: "console", level: "log", args: ["x".repeat(60)], timestamp: i });
    }
    const stats = bridge.getQueueStats();
    assert.ok(stats.queuedEvents <= 5);
    assert.ok(stats.queuedBytes <= 500);
    assert.ok(stats.droppedEvents > 0);
    assert.ok(stats.droppedBySource.console > 0);

    // Connect and verify flush preserves order of retained events
    ws.readyState = 1;
    ws.onopen();
    assert.equal(bridge.getQueueStats().queuedEvents, 0);
    assert.equal(bridge.getQueueStats().queuedBytes, 0);
    const flushedIds = ws.sent.map((s) => JSON.parse(s).id);
    for (let i = 1; i < flushedIds.length; i++) {
      const prev = Number(flushedIds[i - 1].split("_")[1]);
      const curr = Number(flushedIds[i].split("_")[1]);
      assert.ok(curr > prev, "Retained event order must be preserved");
    }
  });

  await test("Queue coalesces pending -> success network event", () => {
    const bridge = shared.createTreeViewerBridge("3333", "proj-coalesce");
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    bridge.send({ id: "req_1", type: "network", state: "pending", url: "/a" });
    bridge.send({ id: "req_1", type: "network", state: "success", url: "/a", status: 200 });
    assert.equal(bridge.getQueueStats().queuedEvents, 1);
    ws.readyState = 1;
    ws.onopen();
    assert.equal(ws.sent.length, 1);
    assert.equal(JSON.parse(ws.sent[0]).state, "success");
  });

  console.log("\n=== 3. Interceptor Isolation & Network Body Tests ===");

  await test("Console capture failure does not break console.log", () => {
    const origLog = console.log;
    let origCalled = false;
    console.log = (...args) => { origCalled = args[0] === "hello"; };
    const brokenBridge = {
      uid: () => "1",
      safeSerialize: () => { throw new Error("serialize boom"); },
      send: () => { throw new Error("send boom"); },
    };
    delete globalThis.__tv_console_installed__;
    setupConsoleInterceptor(brokenBridge);
    console.log("hello");
    assert.equal(origCalled, true);
    console.log = origLog;
  });

  await test("Fetch bounded stream capture truncates large body without delaying or consuming original response", async () => {
    const captured = [];
    const bridge = {
      uid: () => "f1",
      safeSerialize: (v, p) => shared.safeSerializeValue(v, p),
      truncate: (v, m = 50000) => (v.length > m ? `${v.slice(0, m)}…[truncated]` : v),
      config: shared.DEFAULT_CAPTURE_CONFIG,
      send: (ev) => captured.push(ev),
    };

    const bigPayload = "Z".repeat(200000);
    let streamCancelled = false;
    const makeResponse = (bodyText, contentType = "application/json", withStream = true) => {
      const bytes = new TextEncoder().encode(bodyText);
      const makeStream = () => ({
        getReader() {
          let offset = 0;
          return {
            async read() {
              if (offset >= bytes.length) return { done: true, value: undefined };
              const chunk = bytes.subarray(offset, offset + 16384);
              offset += chunk.length;
              return { done: false, value: chunk };
            },
            async cancel() { streamCancelled = true; },
            releaseLock() {},
          };
        },
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": contentType }),
        body: withStream ? makeStream() : {}, // non-streaming mock
        clone() {
          return makeResponse(bodyText, contentType, withStream);
        },
        async text() {
          return bodyText;
        },
      };
    };

    let nextMockResponse = makeResponse(bigPayload, "application/json", true);
    globalThis.fetch = async () => nextMockResponse;
    delete globalThis.__tv_fetch_installed__;
    setupFetchInterceptor(bridge);

    const res = await globalThis.fetch("https://api.example.com/big");
    assert.equal(await res.text(), bigPayload); // Original response completely intact
    await new Promise((r) => setTimeout(r, 30)); // Allow async capture to finish
    assert.equal(streamCancelled, true);
    const doneEv = captured.find((e) => e.state === "success");
    assert.ok(doneEv);
    assert.ok(doneEv.responseBody.length <= 50020);
    assert.ok(doneEv.responseBody.endsWith("…[truncated]"));

    // Unsupported streaming environment -> must NOT call clone().text()
    captured.length = 0;
    let textCalledOnClone = false;
    nextMockResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: {}, // no getReader
      clone() {
        return {
          body: {}, // no getReader
          async text() { textCalledOnClone = true; return bigPayload; },
        };
      },
    };
    await globalThis.fetch("https://api.example.com/no-stream");
    assert.equal(textCalledOnClone, false);
    assert.equal(captured[1].responseBody, "[unavailable: bounded stream capture unsupported]");
  });

  await test("XHR interceptor handles text, json, arraybuffer, and capture errors safely", () => {
    const captured = [];
    const bridge = {
      uid: () => "x1",
      safeSerialize: (v, p) => shared.safeSerializeValue(v, p),
      truncate: (v, m = 50000) => (v.length > m ? `${v.slice(0, m)}…[truncated]` : v),
      config: shared.DEFAULT_CAPTURE_CONFIG,
      send: (ev) => captured.push(ev),
    };

    class MockXHR {
      constructor() { this.listeners = {}; this.status = 200; this.responseType = ""; this.responseText = ""; this.response = null; }
      open() {}
      setRequestHeader() {}
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      getResponseHeader() { return "application/json"; }
      getAllResponseHeaders() { return "content-type: application/json\r\n"; }
      send() {
        for (const fn of this.listeners.load || []) fn();
      }
    }
    globalThis.XMLHttpRequest = MockXHR;
    delete globalThis.__tv_xhr_installed__;
    setupXhrInterceptor(bridge);

    const xhr1 = new globalThis.XMLHttpRequest();
    xhr1.responseText = "A".repeat(80000);
    xhr1.open("GET", "https://api.example.com/xhr");
    xhr1.send();
    assert.ok(captured[1].responseBody.endsWith("…[truncated]"));
    assert.ok(captured[1].responseBody.length <= 50020);

    const xhr2 = new globalThis.XMLHttpRequest();
    xhr2.responseType = "arraybuffer";
    xhr2.response = new ArrayBuffer(128);
    xhr2.open("GET", "https://api.example.com/bin");
    xhr2.send();
    assert.equal(captured[3].responseBody, "[binary: ArrayBuffer 128 bytes]");
  });

  await test("Axios & Socket.IO interceptors isolate failures and avoid double request serialization", async () => {
    const { attachAxios, attachSocketIO } = await import(
      pathToFileURL(path.join(tmpDir, "index.js")).href
    );

    // Axios mock
    const reqInterceptors = [];
    const resInterceptors = [];
    const mockAxios = {
      interceptors: {
        request: { use: (ok, err) => reqInterceptors.push({ ok, err }) },
        response: { use: (ok, err) => resInterceptors.push({ ok, err }) },
      },
    };
    attachAxios(mockAxios);

    let getterCount = 0;
    const reqData = {
      get counted() {
        getterCount++;
        return "payload";
      },
    };
    const cfg = { method: "post", url: "/items", headers: { "x-test": "1" }, data: reqData };
    const returnedCfg = reqInterceptors[0].ok(cfg);
    assert.equal(returnedCfg, cfg);
    assert.equal(getterCount, 1);

    const resObj = { status: 201, config: cfg, headers: {}, data: { ok: true } };
    const returnedRes = resInterceptors[0].ok(resObj);
    assert.equal(returnedRes, resObj);
    assert.equal(getterCount, 1, "Request data must NOT be re-serialized on response");

    // Socket.IO mock with circular payload
    const circ = { a: 1 };
    circ.self = circ;
    const mockSocket = {
      io: { uri: "ws://localhost:3000" },
      onAny() {},
      emit(ev, data) {
        return { emitted: ev, sameRef: data === circ };
      },
    };
    attachSocketIO(mockSocket);
    const emitResult = mockSocket.emit("chat", circ);
    assert.deepEqual(emitResult, { emitted: "chat", sameRef: true });
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed > 0 ? 1 : 0);
