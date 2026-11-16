#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const NodeWS = require("ws");

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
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
        `JS Exception: ${res.exceptionDetails.text} ${JSON.stringify(
          res.exceptionDetails.exception?.description || res.exceptionDetails
        )}`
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

let seq = 1;
function makeBatch(events) {
  const firstSeq = seq;
  const batchEvents = events.map((ev) => ({ ...ev, sequence: seq++ }));
  return JSON.stringify({
    kind: "event_batch",
    protocolVersion: 2,
    batchId: `b_${firstSeq}`,
    streamId: "p46b_browser",
    firstSequence: firstSeq,
    lastSequence: seq - 1,
    createdAt: Date.now(),
    events: batchEvents,
  });
}

function makeConsoleEvent(id, text, ts = Date.now()) {
  return {
    id,
    type: "console",
    timestamp: ts,
    level: "log",
    args: [text],
  };
}

function makeNetworkEvent(id, idx, ts = Date.now()) {
  return {
    id,
    type: "network",
    transport: "fetch",
    timestamp: ts,
    method: "POST",
    url: `https://api.example.test/v1/orders/${idx}?filter=very_long_query_value_for_wrapping_${idx}`,
    state: "success",
    status: 200,
    duration: 42,
    requestHeaders: {
      "content-type": "application/json",
      "x-trace-id": `trace-${idx}`,
    },
    responseHeaders: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    requestBody: JSON.stringify({
      orderId: idx,
      items: Array.from({ length: 8 }, (_, k) => ({ sku: `SKU-${idx}-${k}`, qty: k + 1 })),
    }),
    responseBody: JSON.stringify({
      ok: true,
      orderId: idx,
      lines: Array.from({ length: 18 }, (_, k) => `Line item #${k} for order ${idx} with descriptive text`),
    }),
  };
}

async function sendEventsWaitRendered(agentWs, events, cdp, expectedText) {
  agentWs.send(makeBatch(events));
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const found = await cdp.evalJS(
      `document.body.innerText.includes(${JSON.stringify(expectedText)})`
    );
    if (found) break;
    await sleep(40);
  }
  await sleep(100);
}

const results = [];
let passed = 0;
let failed = 0;
function check(name, cond, details = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}${details ? ` (${details})` : ""}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${details ? ` (${details})` : ""}`);
  }
  results.push({ name, passed: Boolean(cond), details });
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p46b-"));
const tmpProj = path.join(tmpBase, "project");
const tmpChrome = path.join(tmpBase, "chrome-profile");

let serverProc = null;
let chromeProc = null;
let cdp = null;
let agentWs = null;

try {
  fs.mkdirSync(path.join(tmpProj, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpProj, "package.json"),
    JSON.stringify({ name: "p46b-target", version: "1.0.0" })
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/main.tsx"),
    `import "./codetraxisAgent";\nexport const ok = true;\n`
  );

  const serverPort = await getFreePort();
  const cdpPort = await getFreePort();

  serverProc = spawn("node", ["server/dist/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(serverPort), WORKING_DIR: tmpProj },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await waitForHttp(`http://127.0.0.1:${serverPort}/api/agent/status`);

  chromeProc = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${tmpChrome}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const targets = await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`, 15000);
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  assert(pageTarget?.webSocketDebuggerUrl, "Chrome CDP target missing");

  cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send("Page.navigate", { url: `http://localhost:${serverPort}/` });

  for (let i = 0; i < 60; i++) {
    const clicked = await cdp.evalJS(`(() => {
      const btn = document.querySelector('div[title="Debug"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    if (clicked) break;
    await sleep(150);
  }

  for (let i = 0; i < 60; i++) {
    const ready = await cdp.evalJS(`document.body.innerText.includes("No Activity")`);
    if (ready) break;
    await sleep(100);
  }

  const debugWsEvent = cdp.events.find(
    (e) => e.method === "Network.webSocketCreated" && String(e.params?.url).includes("/debug")
  );
  const parsedUrl = new URL(debugWsEvent?.params?.url || `ws://localhost:${serverPort}/debug`);
  const projectId = parsedUrl.searchParams.get("projectId") || "default";

  await cdp.evalJS(`(() => {
    window.__p46b = {
      getTimeline() {
        return Array.from(document.querySelectorAll("div")).find((d) =>
          typeof d.className === "string" && d.className.includes("timeline_")
        );
      },
      getAnchorSnapshot(anchorId) {
        const tl = this.getTimeline();
        if (!tl) return null;
        const tlRect = tl.getBoundingClientRect();
        const items = Array.from(tl.querySelectorAll("[data-event-id]"));
        if (anchorId) {
          const el = items.find((i) => i.getAttribute("data-event-id") === anchorId);
          return el
            ? {
                id: anchorId,
                topInViewport: el.getBoundingClientRect().top - tlRect.top,
                scrollTop: tl.scrollTop,
                scrollHeight: tl.scrollHeight,
                clientHeight: tl.clientHeight,
                mountedCount: items.length,
              }
            : { id: anchorId, missing: true, scrollTop: tl.scrollTop, mountedCount: items.length };
        }
        const firstVisible = items.find((el) => el.getBoundingClientRect().bottom > tlRect.top + 8);
        if (!firstVisible) return null;
        return {
          id: firstVisible.getAttribute("data-event-id"),
          topInViewport: firstVisible.getBoundingClientRect().top - tlRect.top,
          scrollTop: tl.scrollTop,
          scrollHeight: tl.scrollHeight,
          clientHeight: tl.clientHeight,
          mountedCount: items.length,
        };
      },
      getBadgeText() {
        const badge = Array.from(document.querySelectorAll("button")).find((b) =>
          b.textContent && /new event/i.test(b.textContent)
        );
        return badge ? badge.textContent.trim() : null;
      }
    };
  })()`);

  agentWs = new NodeWS(`ws://127.0.0.1:${serverPort}/agent?projectId=${encodeURIComponent(projectId)}`);
  await new Promise((resolve, reject) => {
    agentWs.once("open", resolve);
    agentWs.once("error", reject);
  });
  await sleep(100);

  console.log("=== Phase 4.6B Real Chrome Virtual Timeline & Scroll Anchoring Suite ===");

  // Seed 160 initial events (mixing Network and Console with varying lengths)
  const initialEvents = [];
  const baseTs = Date.now() - 100000;
  for (let i = 0; i < 160; i++) {
    if (i % 4 === 0) {
      initialEvents.push(makeNetworkEvent(`seed-net-${i}`, i, baseTs + i * 10));
    } else {
      const longSuffix = i % 3 === 0 ? " ".repeat(2) + "x".repeat(120) : "";
      initialEvents.push(makeConsoleEvent(`seed-con-${i}`, `Seed log message #${i}${longSuffix}`, baseTs + i * 10));
    }
  }
  await sendEventsWaitRendered(agentWs, initialEvents, cdp, "Seed log message #159");

  // Check CSS overflow-anchor: none and default row height alignment
  const cssInfo = await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    const cs = getComputedStyle(tl);
    const firstItem = tl.querySelector("[data-event-id]");
    return {
      overflowAnchor: cs.overflowAnchor,
      rowHeight: firstItem ? firstItem.getBoundingClientRect().height : 0,
      mounted: tl.querySelectorAll("[data-event-id]").length
    };
  })()`);
  check("CSS overflow-anchor: none applied", cssInfo.overflowAnchor === "none", cssInfo.overflowAnchor);
  check("Collapsed row height matches DEFAULT_ROW_HEIGHT (~55px)", Math.abs(cssInfo.rowHeight - 55) <= 2, `${cssInfo.rowHeight.toFixed(2)}px`);

  // Scroll to middle (~2600px) and let scroll event settle
  await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    tl.scrollTop = 2600;
  })()`);
  await sleep(150);

  const anchorBefore10 = await cdp.evalJS(`window.__p46b.getAnchorSnapshot()`);
  assert(anchorBefore10 && anchorBefore10.id, "Failed to capture initial scroll anchor");

  // 1. Prepend 10 new events
  const prep10 = Array.from({ length: 10 }, (_, i) =>
    makeConsoleEvent(`prep10-${i}`, `Prepend 10 item #${i}`, Date.now() + i)
  );
  agentWs.send(makeBatch(prep10));
  await sleep(250);
  const badge10 = await cdp.evalJS(`window.__p46b.getBadgeText()`);
  const anchorAfter10 = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(anchorBefore10.id)})`);
  const drift10 = Math.abs(anchorAfter10.topInViewport - anchorBefore10.topInViewport);
  check("Prepend 10 events while scrolled away (drift <= 1px)", !anchorAfter10.missing && drift10 <= 1 && badge10 === "↓ 10 new events", `drift=${drift10.toFixed(2)}px, badge=${badge10}`);

  // 2. Prepend 50 new events
  const prep50 = Array.from({ length: 50 }, (_, i) =>
    i % 3 === 0
      ? makeNetworkEvent(`prep50-net-${i}`, 500 + i, Date.now() + 100 + i)
      : makeConsoleEvent(`prep50-con-${i}`, `Prepend 50 long message #${i} ${"w".repeat(140)}`, Date.now() + 100 + i)
  );
  agentWs.send(makeBatch(prep50));
  await sleep(300);
  const anchorAfter50 = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(anchorBefore10.id)})`);
  const badge50 = await cdp.evalJS(`window.__p46b.getBadgeText()`);
  const drift50 = Math.abs(anchorAfter50.topInViewport - anchorBefore10.topInViewport);
  check("Prepend 50 events while scrolled away (drift <= 1px)", !anchorAfter50.missing && drift50 <= 1 && badge50 === "↓ 60 new events", `drift=${drift50.toFixed(2)}px, badge=${badge50}`);

  // 3. Sustained live stream (~50 ev/s for 2 seconds = 100 events)
  for (let sec = 0; sec < 10; sec++) {
    const batch = Array.from({ length: 10 }, (_, j) =>
      makeConsoleEvent(`stream50-${sec}-${j}`, `Live 50eps #${sec}-${j}`, Date.now() + 1000 + sec * 200 + j)
    );
    agentWs.send(makeBatch(batch));
    await sleep(200);
  }
  await sleep(250);
  const anchorAfter50eps = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(anchorBefore10.id)})`);
  const drift50eps = Math.abs(anchorAfter50eps.topInViewport - anchorBefore10.topInViewport);
  check("Sustained 50 ev/s stream while scrolled away (drift <= 1px)", !anchorAfter50eps.missing && drift50eps <= 1, `drift=${drift50eps.toFixed(2)}px`);

  // 4. High-rate stream (~300 ev/s in 120 events over 400ms, keeping within 500 total)
  for (let b = 0; b < 8; b++) {
    const batch = Array.from({ length: 15 }, (_, j) =>
      makeConsoleEvent(`stream300-${b}-${j}`, `Burst 300eps #${b}-${j}`, Date.now() + 5000 + b * 50 + j)
    );
    agentWs.send(makeBatch(batch));
    await sleep(50);
  }
  await sleep(250);
  const anchorAfter300eps = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(anchorBefore10.id)})`);
  const drift300eps = Math.abs(anchorAfter300eps.topInViewport - anchorBefore10.topInViewport);
  check("300 ev/s stream while scrolled away (drift <= 1px)", !anchorAfter300eps.missing && drift300eps <= 1, `drift=${drift300eps.toFixed(2)}px`);

  // 5. Expand/collapse ABOVE anchor, BELOW anchor, and switch Network tab ABOVE anchor
  // First click New events badge to follow top, clear, seed 60 events including Network rows at clean indices
  await cdp.evalJS(`document.querySelector('button[title="Clear"]').click()`);
  await sleep(150);

  const mixedEvents = [];
  const netBaseTs = Date.now();
  for (let i = 0; i < 60; i++) {
    mixedEvents.push(
      i % 2 === 0
        ? makeNetworkEvent(`mix-net-${i}`, i, netBaseTs + i * 10)
        : makeConsoleEvent(`mix-con-${i}`, `Mixed console event #${i}`, netBaseTs + i * 10)
    );
  }
  await sendEventsWaitRendered(agentWs, mixedEvents, cdp, "Mixed console event #59");

  // Scroll to ~700px so rows around ~13 are visible, and rows above ~12 can be expanded!
  await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    tl.scrollTop = 700;
  })()`);
  await sleep(150);

  // Pick an anchor that is 3rd visible item from top so there are mounted items right above AND below it!
  const midAnchorSetup = await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    const tlRect = tl.getBoundingClientRect();
    const items = Array.from(tl.querySelectorAll("[data-event-id]"));
    const visible = items.filter((el) => el.getBoundingClientRect().bottom > tlRect.top + 8);
    // visible[0] is top anchor naturally tracked by hook!
    // Expand visible[0] BEFORE choosing visible[2] as scrolled target? No: first capture hook's own anchor visible[0]!
    // Actually we want to expand an item STRICTLY ABOVE visible[0] (in overscan!) AND test!
    const topVisibleIdx = items.indexOf(visible[0]);
    const aboveNet = items.slice(0, topVisibleIdx).reverse().find((el) => el.getAttribute("data-event-id").includes("mix-net-"));
    const belowEl = visible[3];
    const anchorEl = visible[0];
    return {
      anchorId: anchorEl.getAttribute("data-event-id"),
      anchorTop: anchorEl.getBoundingClientRect().top - tlRect.top,
      aboveId: aboveNet ? aboveNet.getAttribute("data-event-id") : null,
      belowId: belowEl ? belowEl.getAttribute("data-event-id") : null,
    };
  })()`);
  assert(midAnchorSetup.aboveId && midAnchorSetup.belowId, "Need above Net item & below item mounted in overscan");

  // Expand ABOVE anchor
  await cdp.evalJS(`(() => {
    const el = document.querySelector('[data-event-id="${midAnchorSetup.aboveId}"] [class*="itemHeader_"]');
    el.click();
  })()`);
  await sleep(150);
  const afterExpandAbove = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftExpandAbove = Math.abs(afterExpandAbove.topInViewport - midAnchorSetup.anchorTop);
  check("Expand Network row ABOVE anchor (drift <= 1px)", driftExpandAbove <= 1, `drift=${driftExpandAbove.toFixed(2)}px`);

  // Switch Network tab inside expanded row ABOVE anchor (Headers -> Response, which is much taller)
  await cdp.evalJS(`(() => {
    const row = document.querySelector('[data-event-id="${midAnchorSetup.aboveId}"]');
    const respBtn = Array.from(row.querySelectorAll("button")).find((b) => b.textContent.trim() === "Response");
    if (respBtn) respBtn.click();
  })()`);
  await sleep(150);
  const afterTabAbove = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftTabAbove = Math.abs(afterTabAbove.topInViewport - midAnchorSetup.anchorTop);
  check("Network tab switch / height growth ABOVE anchor via ResizeObserver (drift <= 1px)", driftTabAbove <= 1, `drift=${driftTabAbove.toFixed(2)}px`);

  // Collapse row ABOVE anchor
  await cdp.evalJS(`(() => {
    const el = document.querySelector('[data-event-id="${midAnchorSetup.aboveId}"] [class*="itemHeader_"]');
    el.click();
  })()`);
  await sleep(150);
  const afterCollapseAbove = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftCollapseAbove = Math.abs(afterCollapseAbove.topInViewport - midAnchorSetup.anchorTop);
  check("Collapse row ABOVE anchor (drift <= 1px)", driftCollapseAbove <= 1, `drift=${driftCollapseAbove.toFixed(2)}px`);

  // Expand BELOW anchor
  await cdp.evalJS(`(() => {
    const el = document.querySelector('[data-event-id="${midAnchorSetup.belowId}"] [class*="itemHeader_"]');
    el.click();
  })()`);
  await sleep(150);
  const afterExpandBelow = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftExpandBelow = Math.abs(afterExpandBelow.topInViewport - midAnchorSetup.anchorTop);
  check("Expand row BELOW anchor (drift <= 1px)", driftExpandBelow <= 1, `drift=${driftExpandBelow.toFixed(2)}px`);

  // 6. Window & container resize (1440x900 -> 880x500 -> 1440x900)
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 880,
    height: 500,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);
  const afterResizeSmall = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftResizeSmall = Math.abs(afterResizeSmall.topInViewport - midAnchorSetup.anchorTop);
  check("Container resize narrower/shorter keeps anchor pinned (drift <= 1px)", !afterResizeSmall.missing && driftResizeSmall <= 1, `drift=${driftResizeSmall.toFixed(2)}px`);

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);
  const afterResizeRestore = await cdp.evalJS(`window.__p46b.getAnchorSnapshot(${JSON.stringify(midAnchorSetup.anchorId)})`);
  const driftResizeRestore = Math.abs(afterResizeRestore.topInViewport - midAnchorSetup.anchorTop);
  check("Container resize restore keeps anchor pinned (drift <= 1px)", !afterResizeRestore.missing && driftResizeRestore <= 1, `drift=${driftResizeRestore.toFixed(2)}px`);

  // 7. Filter switch (All -> Network -> All)
  await cdp.evalJS(`(() => {
    const netBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent.trim().startsWith("Network"));
    if (netBtn) netBtn.click();
  })()`);
  await sleep(150);
  const netFilterInfo = await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    return {
      mounted: tl ? tl.querySelectorAll("[data-event-id]").length : 0,
      scrollTop: tl ? tl.scrollTop : -1
    };
  })()`);
  check("Filter switch keeps valid mounted rows & non-negative scrollTop", netFilterInfo.mounted > 0 && netFilterInfo.scrollTop >= 0, `mounted=${netFilterInfo.mounted}, scrollTop=${netFilterInfo.scrollTop}`);

  await cdp.evalJS(`(() => {
    const allBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent.trim().startsWith("All"));
    if (allBtn) allBtn.click();
  })()`);
  await sleep(150);

  // 8. 500-event retention cap while scrolled near bottom (anchor eviction recovery)
  await cdp.evalJS(`document.querySelector('button[title="Clear"]').click()`);
  await sleep(150);
  const capSeed = Array.from({ length: 500 }, (_, i) =>
    makeConsoleEvent(`cap-seed-${i}`, `Cap seed #${i}`, Date.now() + i)
  );
  await sendEventsWaitRendered(agentWs, capSeed, cdp, "Cap seed #499");
  await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    tl.scrollTop = tl.scrollHeight - tl.clientHeight - 100;
  })()`);
  await sleep(150);
  // Prepend 40 events -> oldest 40 including bottom anchor evicted by MAX_EVENTS=500 cap
  const capPrep = Array.from({ length: 40 }, (_, i) =>
    makeConsoleEvent(`cap-prep-${i}`, `Cap prep #${i}`, Date.now() + 1000 + i)
  );
  agentWs.send(makeBatch(capPrep));
  await sleep(300);
  const afterEvict = await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    return {
      mounted: tl.querySelectorAll("[data-event-id]").length,
      scrollTop: tl.scrollTop,
      maxScroll: Math.max(0, tl.scrollHeight - tl.clientHeight),
      visibleTextLen: tl.innerText.trim().length
    };
  })()`);
  check(
    "500-cap eviction while scrolled near tail stays non-blank & clamped",
    afterEvict.mounted > 0 && afterEvict.scrollTop <= afterEvict.maxScroll + 1 && afterEvict.visibleTextLen > 20,
    `mounted=${afterEvict.mounted}, scrollTop=${afterEvict.scrollTop.toFixed(1)}, maxScroll=${afterEvict.maxScroll.toFixed(1)}`
  );

  // 9. Follow newest events when scrolled to top (click badge -> scrollTop=0 -> stream keeps scrollTop=0)
  await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    tl.scrollTop = 0;
  })()`);
  await sleep(200);
  const followBatch = Array.from({ length: 15 }, (_, i) =>
    makeConsoleEvent(`top-follow-${i}`, `Follow top #${i}`, Date.now() + 5000 + i)
  );
  await sendEventsWaitRendered(agentWs, followBatch, cdp, "Follow top #14");
  const atTopAfter = await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    return { scrollTop: tl.scrollTop, badge: window.__p46b.getBadgeText() };
  })()`);
  check("Following newest at top keeps scrollTop === 0 & hides badge", atTopAfter.scrollTop === 0 && atTopAfter.badge === null, `scrollTop=${atTopAfter.scrollTop}, badge=${atTopAfter.badge}`);

  // 10. Clear resets scrollTop and empties cleanly
  await cdp.evalJS(`(() => {
    const tl = window.__p46b.getTimeline();
    tl.scrollTop = 1000;
  })()`);
  await sleep(100);
  await cdp.evalJS(`document.querySelector('button[title="Clear"]').click()`);
  await sleep(150);
  const afterClear = await cdp.evalJS(`(() => ({
    emptyShown: document.body.innerText.includes("No Activity"),
    items: document.querySelectorAll("[data-event-id]").length,
    badge: window.__p46b.getBadgeText()
  }))()`);
  check("Clear resets timeline completely", afterClear.emptyShown && afterClear.items === 0 && afterClear.badge === null, JSON.stringify(afterClear));

  console.log(`\nPhase 4.6B Browser Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
} finally {
  try { agentWs?.close(); } catch {}
  try { cdp?.close(); } catch {}
  try { chromeProc?.kill("SIGKILL"); } catch {}
  try { serverProc?.kill("SIGKILL"); } catch {}
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
}
