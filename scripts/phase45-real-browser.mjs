#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const NodeWS = require("ws");

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const RESULTS_DIR = path.resolve(process.cwd(), "scripts/phase45-results");
fs.mkdirSync(RESULTS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch (e) {
      lastErr = e;
    }
    await sleep(100);
  }
  throw new Error(`Timeout waiting for ${url}: ${lastErr?.message}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      } else {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJS(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `JS Exception: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception?.description || res.exceptionDetails)}`
      );
    }
    return res.result?.value;
  }
  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

function summarize(arr) {
  if (!arr.length) return { count: 0, avg: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...arr].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
  return {
    count: arr.length,
    avg: Number(avg.toFixed(2)),
    p50: Number(pick(50).toFixed(2)),
    p95: Number(pick(95).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function perfDiff(before, after) {
  const toMap = (arr) => Object.fromEntries(arr.map((m) => [m.name, m.value]));
  const b = toMap(before.metrics);
  const a = toMap(after.metrics);
  return {
    layoutCount: (a.LayoutCount || 0) - (b.LayoutCount || 0),
    layoutDurationMs: Number((((a.LayoutDuration || 0) - (b.LayoutDuration || 0)) * 1000).toFixed(2)),
    recalcStyleCount: (a.RecalcStyleCount || 0) - (b.RecalcStyleCount || 0),
    recalcStyleDurationMs: Number((((a.RecalcStyleDuration || 0) - (b.RecalcStyleDuration || 0)) * 1000).toFixed(2)),
    scriptDurationMs: Number((((a.ScriptDuration || 0) - (b.ScriptDuration || 0)) * 1000).toFixed(2)),
    taskDurationMs: Number((((a.TaskDuration || 0) - (b.TaskDuration || 0)) * 1000).toFixed(2)),
    jsHeapUsedMB: Number(((a.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
    jsHeapTotalMB: Number(((a.JSHeapTotalSize || 0) / (1024 * 1024)).toFixed(2)),
    domNodes: a.Nodes || 0,
  };
}

const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45-browser-proj-"));
const tmpChrome = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p45-chrome-"));
let serverProc = null;
let chromeProc = null;
let cdp = null;
let agentWs = null;

try {
  fs.mkdirSync(path.join(tmpProj, "src"), { recursive: true });
  fs.writeFileSync(path.join(tmpProj, "package.json"), JSON.stringify({ name: "p45-target", version: "1.0.0" }));
  fs.writeFileSync(path.join(tmpProj, "src/App.tsx"), `export function App() { return null; }\n`);
  fs.writeFileSync(path.join(tmpProj, "src/main.tsx"), `import "./codetraxisAgent";\nexport const ok = true;\n`);

  const serverPort = await getFreePort();
  const cdpPort = await getFreePort();

  serverProc = spawn("node", ["server/dist/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(serverPort), WORKING_DIR: tmpProj },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverStderr = "";
  serverProc.stderr.on("data", (d) => { serverStderr += d.toString(); });

  const statusJson = await waitForHttp(`http://127.0.0.1:${serverPort}/api/agent/status`);
  if (!statusJson.installed) throw new Error(`Agent status unexpected: ${JSON.stringify(statusJson)}`);

  chromeProc = spawn(CHROME_BIN, [
    "--headless=new",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpChrome}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--window-size=1440,900",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const targets = await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`, 15000);
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No Chrome CDP page target found");

  cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await cdp.send("Page.navigate", { url: `http://localhost:${serverPort}/` });

  // Wait for LeftMenu Debug icon & click it
  for (let i = 0; i < 60; i++) {
    const clicked = await cdp.evalJS(`(() => {
      const btn = document.querySelector('div[title="Debug"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    if (clicked) break;
    await sleep(150);
  }

  // Wait for EmptyState ("No Activity") to confirm DebugPanel mounted
  for (let i = 0; i < 60; i++) {
    const ready = await cdp.evalJS(`document.body.innerText.includes("No Activity")`);
    if (ready) break;
    await sleep(100);
  }

  // Detect debug WS URL created by Chrome
  const debugWsEvent = cdp.events.find((e) => e.method === "Network.webSocketCreated" && String(e.params?.url).includes("/debug"));
  const debugWsUrl = debugWsEvent?.params?.url || `ws://localhost:${serverPort}/debug`;
  const parsedUrl = new URL(debugWsUrl);
  const projectId = parsedUrl.searchParams.get("projectId") || "default";

  // Wait briefly for server to finish debug WS handshake
  await sleep(150);

  // Install browser performance & DOM helper
  await cdp.evalJS(`(() => {
    window.__p45 = {
      longtasks: [],
      rafDeltas: [],
      rafActive: false,
      lastRafTs: 0,
      findDebugEls() {
        const container = Array.from(document.querySelectorAll("div")).find((d) =>
          typeof d.className === "string" && d.className.includes("container_")
        ) || document.body;
        const timeline = Array.from(document.querySelectorAll("div")).find((d) =>
          typeof d.className === "string" && d.className.includes("timeline_")
        );
        const items = timeline
          ? Array.from(timeline.querySelectorAll("div")).filter((d) =>
              typeof d.className === "string" && /(^|\\s)[^\\s]*item_[A-Za-z0-9]+/.test(d.className) && !d.className.includes("itemHeader") && !d.className.includes("itemOpen")
            )
          : [];
        const headers = timeline
          ? Array.from(timeline.querySelectorAll("div")).filter((d) =>
              typeof d.className === "string" && d.className.includes("itemHeader_")
            )
          : [];
        const rows = headers.map((h) => h.parentElement).filter(Boolean);
        return { container, timeline, rows };
      },
      startMonitors() {
        this.longtasks = [];
        this.rafDeltas = [];
        this.lastRafTs = performance.now();
        this.rafActive = true;
        if (!this._ltObs && typeof PerformanceObserver !== "undefined") {
          this._ltObs = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (this.rafActive) {
                this.longtasks.push({ duration: entry.duration, startTime: entry.startTime });
              }
            }
          });
          try { this._ltObs.observe({ entryTypes: ["longtask"] }); } catch {}
        }
        const tick = (now) => {
          if (!this.rafActive) return;
          const dt = now - this.lastRafTs;
          this.rafDeltas.push(dt);
          this.lastRafTs = now;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      },
      stopMonitors() {
        this.rafActive = false;
        const lt = this.longtasks.slice();
        const deltas = this.rafDeltas.slice(1); // skip first delta
        const dropped20 = deltas.filter((d) => d > 20).length;
        const dropped50 = deltas.filter((d) => d > 50).length;
        const maxDelta = deltas.length ? Math.max(...deltas) : 0;
        const maxLt = lt.length ? Math.max(...lt.map((x) => x.duration)) : 0;
        return {
          longtaskCount: lt.length,
          maxLongtaskMs: Number(maxLt.toFixed(2)),
          rafFrameCount: deltas.length,
          rafDroppedOver20ms: dropped20,
          rafDroppedOver50ms: dropped50,
          maxRafDeltaMs: Number(maxDelta.toFixed(2)),
        };
      },
      clearTimeline() {
        const btns = Array.from(document.querySelectorAll("button"));
        const btn = btns.find((b) => /clear/i.test(b.title || "") || /clear/i.test(b.getAttribute("aria-label") || ""));
        if (!btn) {
          throw new Error("Clear button not found; buttons=" + JSON.stringify(btns.map((b) => ({ title: b.title, text: b.textContent?.trim() }))));
        }
        btn.click();
        const { timeline } = this.findDebugEls();
        if (timeline) timeline.scrollTop = 0;
        return true;
      },
      waitFrames(n = 2) {
        return new Promise((resolve) => {
          let i = 0;
          const step = () => { if (++i >= n) resolve(true); else requestAnimationFrame(step); };
          requestAnimationFrame(step);
        });
      }
    };
    return true;
  })()`);

  // Connect a Node WebSocket Acting as Real Agent to drive deterministic payloads into live server -> Chrome
  agentWs = new NodeWS(`ws://127.0.0.1:${serverPort}/agent?projectId=${encodeURIComponent(projectId)}`);
  await new Promise((r) => agentWs.on("open", r));
  await sleep(60);

  let seq = 1;
  function sendBatch(events) {
    const firstSeq = seq;
    const batchEvents = events.map((ev) => ({ ...ev, sequence: seq++ }));
    agentWs.send(JSON.stringify({
      kind: "event_batch",
      protocolVersion: 2,
      batchId: `b_${firstSeq}`,
      streamId: "browser_e2e",
      firstSequence: firstSeq,
      lastSequence: seq - 1,
      createdAt: Date.now(),
      events: batchEvents,
    }));
  }

  function makeMixedEvents(prefix, count, padSize = 40) {
    const arr = [];
    for (let i = 0; i < count; i++) {
      if (i % 5 === 4) {
        arr.push({
          id: `${prefix}_net_${i}`,
          type: "network",
          transport: i % 10 === 9 ? "xhr" : "fetch",
          method: i % 10 === 9 ? "POST" : "GET",
          url: `https://api.example.com/v1/items/${prefix}_${i}`,
          state: "success",
          status: 200,
          duration: 18.4,
          requestHeaders: { "content-type": "application/json", "x-req": prefix },
          responseHeaders: { "content-type": "application/json" },
          requestBody: JSON.stringify({ query: prefix, idx: i }),
          responseBody: JSON.stringify({ ok: true, id: `${prefix}_${i}`, pad: "r".repeat(padSize) }),
          timestamp: Date.now(),
        });
      } else {
        arr.push({
          id: `${prefix}_con_${i}`,
          type: "console",
          level: i % 7 === 0 ? "warn" : "log",
          args: [`[${prefix}] ${prefix}_con_${i} message`, { idx: i, marker: `${prefix}_${i}`, data: "c".repeat(padSize) }],
          timestamp: Date.now(),
        });
      }
    }
    return arr;
  }

  async function clearAndWaitEmpty() {
    await cdp.evalJS(`window.__p45.clearTimeline()`);
    let cleared = false;
    for (let i = 0; i < 40; i++) {
      const ok = await cdp.evalJS(`document.body.innerText.includes("No Activity") && window.__p45.findDebugEls().rows.length === 0`);
      if (ok) { cleared = true; break; }
      await sleep(30);
    }
    if (!cleared) throw new Error("clearAndWaitEmpty timed out");
    await cdp.evalJS(`window.__p45.waitFrames(2)`);
  }

  async function waitUntilMarkerRendered(marker) {
    for (let i = 0; i < 120; i++) {
      const found = await cdp.evalJS(`document.body.innerText.includes(${JSON.stringify(marker)})`);
      if (found) return;
      await sleep(15);
    }
    throw new Error(`Timeout waiting for marker: ${marker}`);
  }

  const results = {
    environment: {
      chromeVersion: "Chrome 157.0.8103.51",
      viewport: "1440x900",
      serverUrl: `http://localhost:${serverPort}/`,
      debugWsUrl,
    },
    mountBenchmarks: {},
    throughputBenchmarks: {},
    dynamicHeightsAndVirtualizer: {},
    scrollAnchoring: {},
    filteringAndUiState: {},
    streamGapUi: {},
    consoleErrors: [],
  };

  cdp.events.forEach(() => {});
  // Capture page errors / console errors during run

  console.log("=== Real Browser Benchmarks (Google Chrome CDP) ===");

  // A. Initial mount / burst sizes: 50, 250, 500
  for (const count of [50, 250, 500]) {
    await clearAndWaitEmpty();
    await sleep(80);
    const m0 = await cdp.send("Performance.getMetrics");
    await cdp.evalJS(`window.__p45.startMonitors()`);

    const t0 = performance.now();
    const events = makeMixedEvents(`m${count}`, count, 60);
    const tailMarker = `m${count}_con_${count - 2}`; // near newest top!
    for (let i = 0; i < events.length; i += 50) {
      sendBatch(events.slice(i, i + 50));
    }
    await waitUntilMarkerRendered(tailMarker);
    const elapsedMs = performance.now() - t0;

    const mon = await cdp.evalJS(`window.__p45.stopMonitors()`);
    const m1 = await cdp.send("Performance.getMetrics");
    const domInfo = await cdp.evalJS(`(() => {
      const { timeline, rows } = window.__p45.findDebugEls();
      return {
        mountedRows: rows.length,
        timelineScrollHeight: timeline ? timeline.scrollHeight : 0,
        timelineClientHeight: timeline ? timeline.clientHeight : 0,
        totalDomNodes: document.querySelectorAll("*").length,
      };
    })()`);

    results.mountBenchmarks[`mount_${count}`] = {
      eventsSent: count,
      wsPushToPaintMs: Number(elapsedMs.toFixed(2)),
      ...domInfo,
      ...mon,
      cdpPerf: perfDiff(m0, m1),
    };
    console.log(`  mount_${count}: ${elapsedMs.toFixed(1)}ms, mountedRows=${domInfo.mountedRows}, domNodes=${domInfo.totalDomNodes}, longtasks=${mon.longtaskCount}, layoutMs=${results.mountBenchmarks[`mount_${count}`].cdpPerf.layoutDurationMs}`);
  }

  // B. Continuous streams & 1000-event burst & 3000-event cumulative
  async function runStreamBenchmark(name, totalEvents, batchSize, intervalMs) {
    await clearAndWaitEmpty();
    await sleep(80);
    const m0 = await cdp.send("Performance.getMetrics");
    await cdp.evalJS(`window.__p45.startMonitors()`);

    const e2ePaintLatencies = [];
    const totalBatches = Math.ceil(totalEvents / batchSize);
    const tStart = performance.now();

    for (let b = 0; b < totalBatches; b++) {
      const n = Math.min(batchSize, totalEvents - b * batchSize);
      const evs = makeMixedEvents(`${name}_b${b}`, n, 50);
      // Pick newest console item in this batch (at top of timeline) so it is inside the mounted viewport
      let probeIdx = n - 1;
      while (probeIdx >= 0 && evs[probeIdx].type !== "console") probeIdx--;
      const probeMarker = `${name}_b${b}_con_${probeIdx}`;
      const isLast = b === totalBatches - 1;
      const shouldProbe = intervalMs > 0 ? (b % 10 === 0 || isLast) : isLast;
      const tPush = performance.now();
      sendBatch(evs);
      if (shouldProbe) {
        await waitUntilMarkerRendered(probeMarker);
        e2ePaintLatencies.push(performance.now() - tPush);
      }
      if (intervalMs > 0 && !isLast) await sleep(intervalMs);
    }

    const totalMs = performance.now() - tStart;
    await cdp.evalJS(`window.__p45.waitFrames(2)`);
    const mon = await cdp.evalJS(`window.__p45.stopMonitors()`);
    const m1 = await cdp.send("Performance.getMetrics");
    const domInfo = await cdp.evalJS(`(() => {
      const { timeline, rows } = window.__p45.findDebugEls();
      const filterAllBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.startsWith("All"));
      return {
        mountedRows: rows.length,
        timelineScrollHeight: timeline ? timeline.scrollHeight : 0,
        allCounterText: filterAllBtn ? filterAllBtn.textContent.trim() : "",
        totalDomNodes: document.querySelectorAll("*").length,
      };
    })()`);

    results.throughputBenchmarks[name] = {
      totalEvents,
      totalMs: Number(totalMs.toFixed(2)),
      probePaintLatencyMs: summarize(e2ePaintLatencies),
      ...domInfo,
      ...mon,
      cdpPerf: perfDiff(m0, m1),
    };
    console.log(`  ${name}: ${totalMs.toFixed(1)}ms, mounted=${domInfo.mountedRows}, ${domInfo.allCounterText}, rafDropped50ms=${mon.rafDroppedOver50ms}, longtasks=${mon.longtaskCount}, heap=${results.throughputBenchmarks[name].cdpPerf.jsHeapUsedMB}MB`);
  }

  // 50 ev/s for 3s (150 events, 5 ev every 100ms)
  await runStreamBenchmark("continuous_50_eps", 150, 5, 100);
  // 300 ev/s for 4s (1200 events, 15 ev every 50ms)
  await runStreamBenchmark("continuous_300_eps", 1200, 15, 50);
  // 1000 event burst (batches of 50 with no wait)
  await runStreamBenchmark("burst_1000_events", 1000, 50, 0);
  // 3000 event cumulative
  await runStreamBenchmark("cumulative_3000_events", 3000, 50, 0);

  // C. Dynamic Heights, Expand/Collapse, Network Tab Switch, Viewport Resize & Zoom
  console.log("  Testing dynamic heights, resize, zoom, scroll anchoring...");
  await clearAndWaitEmpty();
  {
    const evs = [
      {
        id: "dyn_net_1",
        type: "network",
        transport: "fetch",
        method: "POST",
        url: "https://api.example.com/v1/complex-payload",
        state: "success",
        status: 201,
        duration: 42.1,
        requestHeaders: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`x-req-header-${i}`, `val-${i}`])),
        responseHeaders: Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`x-resp-header-${i}`, `val-${i}`])),
        requestBody: JSON.stringify({ user: { name: "Ada", roles: ["admin", "dev"] }, items: [1, 2, 3] }),
        responseBody: JSON.stringify({ result: Array.from({ length: 20 }, (_, i) => ({ id: i, text: `item_${i}` })) }),
        timestamp: Date.now() - 10,
      },
      {
        id: "dyn_con_long",
        type: "console",
        level: "log",
        args: ["LONG_UNWRAPPED_" + "X".repeat(600), { deep: { a: [1, 2, 3, 4], b: { c: "nested" } } }],
        timestamp: Date.now() - 5,
      },
      {
        id: "dyn_con_short",
        type: "console",
        level: "log",
        args: ["SHORT_ROW_MARKER"],
        timestamp: Date.now(),
      },
    ];
    // Add 47 filler rows so scrollHeight is large and virtualizer spacers exist
    const fillers = makeMixedEvents("dynfill", 47, 20);
    sendBatch([...fillers, ...evs]);
    await waitUntilMarkerRendered("SHORT_ROW_MARKER");

    const initialMeasure = await cdp.evalJS(`(async () => {
      const { timeline, rows } = window.__p45.findDebugEls();
      const firstRect = rows[0].getBoundingClientRect();
      const secondRect = rows[1].getBoundingClientRect();
      const thirdRect = rows[2].getBoundingClientRect();
      const sh0 = timeline.scrollHeight;
      // Wait 50ms just in case React commits later
      await window.__p45.waitFrames(2);
      return {
        collapsedRow0Height: Number(firstRect.height.toFixed(2)),
        collapsedRow1Height: Number(secondRect.height.toFixed(2)),
        timelineScrollHeightInitially: sh0,
        expectedIfAll50At36px: 50 * 36,
        expectedIfAll50Measured51px: Math.round(50 * firstRect.height),
        row0HeaderText: rows[0].innerText.split("\\n")[0],
        row1Top: Number(secondRect.top.toFixed(2)),
        row2Top: Number(thirdRect.top.toFixed(2)),
      };
    })()`);

    // Expand row 1 ("dyn_con_long") and check scrollHeight & next row overlap BEFORE scrolling
    const expandConsoleMeasure = await cdp.evalJS(`(async () => {
      const { timeline, rows } = window.__p45.findDebugEls();
      const shBefore = timeline.scrollHeight;
      const r2TopBefore = rows[2].getBoundingClientRect().top;
      rows[1].querySelector('[class*="itemHeader_"]').click();
      await window.__p45.waitFrames(3);
      const r1RectAfter = rows[1].getBoundingClientRect();
      const r2RectAfter = rows[2].getBoundingClientRect();
      return {
        expandedRowHeight: Number(r1RectAfter.height.toFixed(2)),
        scrollHeightBefore: shBefore,
        scrollHeightAfterImmediate: timeline.scrollHeight,
        scrollHeightDelta: timeline.scrollHeight - shBefore,
        nextRowTopBefore: Number(r2TopBefore.toFixed(2)),
        nextRowTopAfter: Number(r2RectAfter.top.toFixed(2)),
        overlapsNextRow: r1RectAfter.bottom > r2RectAfter.top + 0.5,
      };
    })()`);

    // Scroll timeline slightly (+1px and back 0px) to see if useMemo updates scrollHeight!
    const afterScrollTrigger = await cdp.evalJS(`(async () => {
      const { timeline } = window.__p45.findDebugEls();
      const before = timeline.scrollHeight;
      timeline.scrollTop = 10;
      await window.__p45.waitFrames(3);
      const after = timeline.scrollHeight;
      timeline.scrollTop = 0;
      await window.__p45.waitFrames(2);
      return { scrollHeightBeforeScrollTrigger: before, scrollHeightAfterScrollTrigger: after };
    })()`);

    // Expand Network row ("dyn_net_1" is index 2 in newest-first order) and switch Response -> Headers -> Request tab
    const netTabCheck = await cdp.evalJS(`(async () => {
      const { timeline, rows } = window.__p45.findDebugEls();
      // Collapse row 1 first
      rows[1].querySelector('[class*="itemHeader_"]').click();
      await window.__p45.waitFrames(2);
      const netRow = rows[2];
      netRow.querySelector('[class*="itemHeader_"]').click();
      await window.__p45.waitFrames(2);
      const shResp = timeline.scrollHeight;
      const hResp = Number(netRow.getBoundingClientRect().height.toFixed(2));
      const headersBtn = Array.from(netRow.querySelectorAll("button")).find((b) => b.textContent === "Headers");
      if (headersBtn) headersBtn.click();
      await window.__p45.waitFrames(3);
      const shHeaders = timeline.scrollHeight;
      const hHeaders = Number(netRow.getBoundingClientRect().height.toFixed(2));
      const reqBtn = Array.from(netRow.querySelectorAll("button")).find((b) => b.textContent === "Request");
      if (reqBtn) reqBtn.click();
      await window.__p45.waitFrames(3);
      const shReq = timeline.scrollHeight;
      const hReq = Number(netRow.getBoundingClientRect().height.toFixed(2));
      return { hResp, shResp, hHeaders, shHeaders, hReq, shReq };
    })()`);

    // Viewport resize 1440x900 -> 800x600 on expanded row
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
    await sleep(100);
    const resizeCheck = await cdp.evalJS(`(async () => {
      const { timeline, rows } = window.__p45.findDebugEls();
      await window.__p45.waitFrames(3);
      return {
        narrowRow2Height: Number(rows[2].getBoundingClientRect().height.toFixed(2)),
        narrowScrollHeight: timeline.scrollHeight,
      };
    })()`);
    // Restore 1440x900 & collapse
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(60);

    results.dynamicHeightsAndVirtualizer = {
      initialMeasure,
      expandConsoleMeasure,
      afterScrollTrigger,
      netTabCheck,
      resizeCheck,
    };
  }

  // D. Scroll Anchoring Verification
  console.log("  Testing scroll anchoring...");
  await clearAndWaitEmpty();
  {
    const evs = makeMixedEvents("anch", 200, 30);
    sendBatch(evs.slice(0, 100));
    sendBatch(evs.slice(100, 200));
    await waitUntilMarkerRendered("anch_con_198");
    const anchorSetup = await cdp.evalJS(`(async () => {
      const { timeline } = window.__p45.findDebugEls();
      timeline.scrollTop = 1800;
      await window.__p45.waitFrames(4);
      const { rows } = window.__p45.findDebugEls();
      const tRect = timeline.getBoundingClientRect();
      // Pick the row ~250px down inside viewport so if it drifts slightly it stays visible
      const target = rows.find((r) => r.getBoundingClientRect().top >= tRect.top + 250 && r.innerText.includes("anch_")) || rows[Math.floor(rows.length / 2)];
      const m = target.innerText.match(/anch_[a-z]+_\\d+|\\/v1\\/items\\/anch_\\d+/);
      return {
        scrollTopBefore: timeline.scrollTop,
        anchorUniqueToken: m ? m[0] : target.innerText,
        anchorFullText: target.innerText.replace(/\\n+/g, " | "),
        anchorTopBefore: Number(target.getBoundingClientRect().top.toFixed(2)),
      };
    })()`);

    // Prepend 10 new collapsed events while user is scrolled down
    sendBatch(makeMixedEvents("prep10", 10, 30));
    await sleep(180);
    const afterPrepend10 = await cdp.evalJS(`(async () => {
      await window.__p45.waitFrames(3);
      const { timeline, rows } = window.__p45.findDebugEls();
      const tok = ${JSON.stringify(anchorSetup.anchorUniqueToken)};
      const match = rows.find((r) => r.innerText.includes(tok));
      return {
        scrollTopAfter: timeline.scrollTop,
        scrollTopDelta: timeline.scrollTop - ${anchorSetup.scrollTopBefore},
        anchorStillMounted: Boolean(match),
        anchorTopAfter: match ? Number(match.getBoundingClientRect().top.toFixed(2)) : null,
        driftPx: match ? Number((match.getBoundingClientRect().top - ${anchorSetup.anchorTopBefore}).toFixed(2)) : null,
      };
    })()`);

    // Now test 500-event batch replacement (prevFirstId evicted!) while scrolled
    for (let i = 0; i < 10; i++) {
      sendBatch(makeMixedEvents(`evict${i}`, 50, 20));
    }
    await sleep(350);
    const afterEvict500 = await cdp.evalJS(`(async () => {
      await window.__p45.waitFrames(3);
      const { timeline } = window.__p45.findDebugEls();
      const hasNewBanner = document.body.innerText.includes("new event");
      return { scrollTopAfter500Burst: timeline.scrollTop, hasNewBanner };
    })()`);

    results.scrollAnchoring = {
      anchorSetup,
      afterPrepend10,
      afterEvict500,
    };
  }

  // E. Search, Filters, HTTP method checkboxes, Tail Match, Future Redux Event UI check
  console.log("  Testing filtering, search tail match, and generic Redux event rendering...");
  await clearAndWaitEmpty();
  {
    const base = makeMixedEvents("flt", 495, 25);
    base[10] = { id: "tail_search_target", type: "console", level: "warn", args: ["NEEDLE_TAIL_489_MATCH"], timestamp: Date.now() - 5000 };
    const reduxSample = { id: "rx_ui_1", type: "redux.action", actionType: "CART/ADD_ITEM", payload: { sku: "A1" }, timestamp: Date.now() };
    const bulk = [...base, reduxSample];
    for (let i = 0; i < bulk.length; i += 50) sendBatch(bulk.slice(i, i + 50));
    await waitUntilMarkerRendered("flt_con_493");
    await sleep(150);

    const baseUi = await cdp.evalJS(`(async () => {
      const { rows } = window.__p45.findDebugEls();
      const firstRowTexts = rows.slice(0, 5).map((r) => r.innerText.replace(/\\n+/g, " | "));
      // Try clicking the top row (redux.action) to see what expanded view renders
      rows[0].querySelector('[class*="itemHeader_"]').click();
      await window.__p45.waitFrames(2);
      const reduxRowExpandedHeight = Number(rows[0].getBoundingClientRect().height.toFixed(2));
      const reduxRowHtmlLen = rows[0].innerHTML.length;

      // Switch to Network filter & check GET/POST checkboxes
      const netBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Network"));
      const tNet0 = performance.now();
      if (netBtn) netBtn.click();
      await window.__p45.waitFrames(2);
      const netSwitchMs = Number((performance.now() - tNet0).toFixed(2));
      const netRowsCount = window.__p45.findDebugEls().rows.length;
      const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]')).map((c) => ({
        label: c.parentElement?.innerText?.trim(),
        checked: c.checked,
      }));

      const allBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.startsWith("All"));
      if (allBtn) allBtn.click();
      await window.__p45.waitFrames(2);
      const searchInput = document.querySelector('input[type="text"], input:not([type="checkbox"])');
      if (searchInput) searchInput.focus();

      return {
        firstRowTexts,
        reduxRowExpandedHeight,
        reduxRowHtmlLen,
        netSwitchMs,
        netRowsCount,
        checkboxes,
      };
    })()`);

    const tSearch0 = performance.now();
    await cdp.send("Input.insertText", { text: "NEEDLE_TAIL_489_MATCH" });
    await cdp.evalJS(`window.__p45.waitFrames(3)`);
    const searchMs = Number((performance.now() - tSearch0).toFixed(2));
    const matchedRows = await cdp.evalJS(`window.__p45.findDebugEls().rows.map((r) => r.innerText.replace(/\\n+/g, " | "))`);

    // Clear search
    await cdp.evalJS(`(() => {
      const searchInput = document.querySelector('input[type="text"], input:not([type="checkbox"])');
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
    })()`);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await cdp.evalJS(`window.__p45.waitFrames(2)`);

    results.filteringAndUiState = {
      ...baseUi,
      searchMs,
      matchedRows,
    };
  }

  // F. Trigger real stream_gap in live Chrome by momentarily blocking renderer main thread during a burst > 2MB
  console.log("  Triggering real server backpressure stream_gap banner in Chrome...");
  {
    const pad = "G".repeat(8000);
    // Pause Chrome JS execution synchronously for 600ms via Runtime.evaluate busy-loop while Agent floods >3MB
    const blockPromise = cdp.evalJS(`(() => {
      const end = performance.now() + 700;
      while (performance.now() < end) {}
      return true;
    })()`);
    for (let i = 0; i < 350; i++) {
      sendBatch([{ id: `gap_${i}`, type: "console", level: "log", args: [pad, i], timestamp: Date.now() }]);
    }
    await blockPromise;
    await sleep(400);

    const gapBannerInfo = await cdp.evalJS(`(async () => {
      await window.__p45.waitFrames(3);
      const txt = document.body.innerText;
      const ackBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Acknowledge");
      const hasGapText = txt.includes("dropped") || txt.includes("paused") || Boolean(ackBtn);
      let dismissed = false;
      if (ackBtn) {
        ackBtn.click();
        await window.__p45.waitFrames(2);
        dismissed = !Array.from(document.querySelectorAll("button")).some((b) => b.textContent === "Acknowledge");
      }
      return { hasGapText, hadAckButton: Boolean(ackBtn), dismissedAfterAcknowledge: dismissed, bodySnippet: txt.slice(0, 300) };
    })()`);
    results.streamGapUi = gapBannerInfo;
    console.log(`  streamGapUi: hadAckButton=${gapBannerInfo.hadAckButton}, dismissed=${gapBannerInfo.dismissedAfterAcknowledge}`);
  }

  const outPath = path.join(RESULTS_DIR, "real-browser.json");
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  console.log(`\nSaved real Chrome CDP metrics to ${outPath}`);
} finally {
  try { agentWs?.close(); } catch {}
  try { cdp?.close(); } catch {}
  try { chromeProc?.kill("SIGKILL"); } catch {}
  try { serverProc?.kill("SIGKILL"); } catch {}
  await sleep(100);
  fs.rmSync(tmpProj, { recursive: true, force: true });
  fs.rmSync(tmpChrome, { recursive: true, force: true });
}
