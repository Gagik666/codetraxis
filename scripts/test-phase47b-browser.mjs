#!/usr/bin/env node
/**
 * CodeTraxis — Phase 4.7B: Real Google Chrome (CDP) End-to-End Validation
 *
 * Exercises the full Home -> DebugPanel -> TimelineItem -> NetworkExpanded -> JsonOrText ->
 * useVirtualTimeline -> useTimelineExpansionState stack against real compiled production
 * bundles (server/dist + client/dist) in headless Google Chrome via CDP.
 */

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
    batchId: `b47b_${firstSeq}`,
    streamId: "p47b_chrome",
    firstSequence: firstSeq,
    lastSequence: seq - 1,
    createdAt: Date.now(),
    events: batchEvents,
  });
}

function makeNetworkEvent(id, idx, overrides = {}) {
  return {
    id,
    type: "network",
    transport: "fetch",
    timestamp: overrides.timestamp ?? Date.now() + idx * 10,
    method: overrides.method ?? (idx % 2 === 0 ? "POST" : "GET"),
    url: `https://api.example.test/v2/records/${idx}`,
    state: overrides.state ?? "success",
    status: overrides.status !== undefined ? overrides.status : 200,
    duration: overrides.duration !== undefined ? overrides.duration : 30 + idx,
    requestHeaders: {
      "content-type": "application/json",
      "x-req-trace": `req-${idx}`,
    },
    responseHeaders: {
      "content-type": "application/json",
      "x-res-trace": `res-${idx}`,
    },
    requestBody: JSON.stringify({
      requestIdx: idx,
      first: { meta: { source: `req-first-${idx}` } },
      second: { meta: { source: `req-second-${idx}` } },
    }),
    responseBody: overrides.responseBody !== undefined
      ? overrides.responseBody
      : JSON.stringify({
          responseIdx: idx,
          first: { meta: { tag: `res-first-${idx}` } },
          second: { meta: { tag: `res-second-${idx}` } },
          siblings: Array.from({ length: 10 }, (_, k) => ({
            slot: k,
            details: { label: `slot-${idx}-${k}` },
          })),
        }),
    ...overrides,
  };
}

async function sendEventsWaitRendered(agentWs, events, cdp, selectorOrText, isSelector = false) {
  agentWs.send(makeBatch(events));
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const found = await cdp.evalJS(
      isSelector
        ? `Boolean(document.querySelector(${JSON.stringify(selectorOrText)}))`
        : `document.body.innerText.includes(${JSON.stringify(selectorOrText)})`
    );
    if (found) break;
    await sleep(30);
  }
  await sleep(90);
}

let passed = 0;
let failed = 0;
function check(cond, name, details = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}${details ? ` (${details})` : ""}`);
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${name}${details ? ` (${details})` : ""}`);
  }
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p47b-"));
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
    JSON.stringify({ name: "p47b-target", version: "1.0.0" })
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
  await cdp.send("Performance.enable");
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
    await sleep(120);
  }

  for (let i = 0; i < 60; i++) {
    const ready = await cdp.evalJS(`document.body.innerText.includes("No Activity")`);
    if (ready) break;
    await sleep(80);
  }

  const debugWsEvent = cdp.events.find(
    (e) => e.method === "Network.webSocketCreated" && String(e.params?.url).includes("/debug")
  );
  const parsedUrl = new URL(debugWsEvent?.params?.url || `ws://localhost:${serverPort}/debug`);
  const projectId = parsedUrl.searchParams.get("projectId") || "default";

  await cdp.evalJS(`(() => {
    window.__p47b = {
      domTokens: new WeakMap(),
      nextToken: 1,
      mounts: 0,
      unmounts: 0,
      attachObserver() {
        const tl = this.getTimeline();
        if (!tl || this._mo) return;
        this._mo = new MutationObserver((muts) => {
          for (const m of muts) {
            for (const n of m.addedNodes) {
              if (n.nodeType === 1 && n.getAttribute?.("data-event-id")) this.mounts++;
            }
            for (const n of m.removedNodes) {
              if (n.nodeType === 1 && n.getAttribute?.("data-event-id")) this.unmounts++;
            }
          }
        });
        this._mo.observe(tl, { childList: true });
      },
      getTimeline() {
        return Array.from(document.querySelectorAll("div")).find((d) =>
          typeof d.className === "string" && d.className.includes("timeline_")
        );
      },
      tokenFor(id) {
        const el = document.querySelector('[data-event-id="' + id + '"]');
        if (!el) return null;
        if (!this.domTokens.has(el)) this.domTokens.set(el, this.nextToken++);
        return this.domTokens.get(el);
      },
      inspectVisible() {
        const tl = this.getTimeline();
        if (!tl) return [];
        return Array.from(tl.querySelectorAll("[data-event-id]")).map((el) => {
          if (!this.domTokens.has(el)) this.domTokens.set(el, this.nextToken++);
          const activeTabBtn = Array.from(el.querySelectorAll("button")).find(
            (b) => typeof b.className === "string" && b.className.includes("tabActive")
          );
          return {
            id: el.getAttribute("data-event-id"),
            token: this.domTokens.get(el),
            open: typeof el.className === "string" && el.className.includes("itemOpen"),
            activeTab: activeTabBtn ? activeTabBtn.textContent.trim() : null,
            height: Math.round(el.getBoundingClientRect().height * 100) / 100,
          };
        });
      },
      async scrollToFind(targetId) {
        const tl = this.getTimeline();
        if (!tl) return null;
        let el = document.querySelector('[data-event-id="' + targetId + '"]');
        if (el) return el;
        let top = 0;
        for (let step = 0; step < 60; step++) {
          tl.scrollTop = top;
          await new Promise((r) => setTimeout(r, 45));
          el = document.querySelector('[data-event-id="' + targetId + '"]');
          if (el) return el;
          const maxScroll = Math.max(0, tl.scrollHeight - tl.clientHeight);
          if (top >= maxScroll) break;
          top = Math.min(maxScroll, top + 200);
        }
        return document.querySelector('[data-event-id="' + targetId + '"]');
      },
      async scanAllTen(targetIds) {
        const tl = this.getTimeline();
        const found = new Map();
        const collect = () => {
          for (const row of this.inspectVisible()) {
            if (targetIds.includes(row.id)) {
              found.set(row.id, row);
            }
          }
        };
        let top = 0;
        for (let step = 0; step < 80; step++) {
          tl.scrollTop = top;
          await new Promise((r) => setTimeout(r, 45));
          collect();
          const maxScroll = Math.max(0, tl.scrollHeight - tl.clientHeight);
          if (top >= maxScroll) break;
          top = Math.min(maxScroll, top + 200);
        }
        return Object.fromEntries(found.entries());
      }
    };
  })()`);

  agentWs = new NodeWS(`ws://127.0.0.1:${serverPort}/agent?projectId=${encodeURIComponent(projectId)}`);
  await new Promise((resolve, reject) => {
    agentWs.once("open", resolve);
    agentWs.once("error", reject);
  });

  console.log("=== Phase 4.7B Real Chrome (CDP) Validation ===");

  // 1. Send 10 Network items + attach MutationObserver
  const baseTs = Date.now();
  const tenEvents = Array.from({ length: 10 }, (_, i) =>
    makeNetworkEvent(`net-${i + 1}`, i + 1, { timestamp: baseTs + i * 10 })
  );
  const targetIds = Array.from({ length: 10 }, (_, i) => `net-${10 - i}`);
  await sendEventsWaitRendered(agentWs, tenEvents, cdp, '[data-event-id="net-10"]', true);
  await cdp.evalJS(`window.__p47b.attachObserver()`);

  // Open all 10 sequentially (scrolling as rows grow past viewport)
  for (let i = 0; i < targetIds.length; i++) {
    const id = targetIds[i];
    await cdp.evalJS(`(async () => {
      const el = await window.__p47b.scrollToFind(${JSON.stringify(id)});
      if (el) el.firstElementChild.click();
      await new Promise(r => setTimeout(r, 60));
    })()`);
  }
  const tenScan = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  const allTenOpen = targetIds.every((id) => tenScan[id]?.open === true && tenScan[id]?.height > 150);
  check(
    allTenOpen,
    "All 10 Network entries remain simultaneously expanded after sequential opening",
    `open=${targetIds.filter((id) => tenScan[id]?.open).length}/10, sampleHeight=${tenScan["net-10"]?.height}px`
  );

  // Close 1 of 10 -> 9 stay open; reopen -> 10 open
  await cdp.evalJS(`(async () => {
    const el = await window.__p47b.scrollToFind("net-6");
    el.firstElementChild.click();
    await new Promise(r => setTimeout(r, 50));
  })()`);
  const afterCloseOne = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  check(
    afterCloseOne["net-6"]?.open === false &&
      targetIds.filter((id) => id !== "net-6").every((id) => afterCloseOne[id]?.open === true),
    "Closing net-6 keeps the other 9 Network entries open"
  );
  await cdp.evalJS(`(async () => {
    const el = await window.__p47b.scrollToFind("net-6");
    el.firstElementChild.click();
    await new Promise(r => setTimeout(r, 50));
  })()`);

  // 2. Per-event tabs + nested JSON (10 siblings + duplicate keys)
  await cdp.evalJS(`(async () => {
    // net-9 -> Request tab + expand root -> first -> meta
    const el9 = await window.__p47b.scrollToFind("net-9");
    Array.from(el9.querySelectorAll("button")).find(b => b.textContent.trim() === "Request").click();
    await new Promise(r => setTimeout(r, 50));
    el9.querySelector(".w-json-view-container > span").click();
    await new Promise(r => setTimeout(r, 40));
    const first9 = Array.from(el9.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"first"'));
    first9.firstElementChild.click();
    await new Promise(r => setTimeout(r, 40));
    const meta9 = Array.from(first9.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"meta"'));
    meta9.firstElementChild.click();
    await new Promise(r => setTimeout(r, 40));

    // net-8 -> Res Headers
    const el8 = await window.__p47b.scrollToFind("net-8");
    Array.from(el8.querySelectorAll("button")).find(b => b.textContent.trim() === "Res Headers").click();
    await new Promise(r => setTimeout(r, 40));

    // net-7 -> Req Headers
    const el7 = await window.__p47b.scrollToFind("net-7");
    Array.from(el7.querySelectorAll("button")).find(b => b.textContent.trim() === "Req Headers").click();
    await new Promise(r => setTimeout(r, 40));

    // net-10 -> Response tab, expand root -> first.meta AND expand all 10 siblings in siblings array!
    const el10 = await window.__p47b.scrollToFind("net-10");
    el10.querySelector(".w-json-view-container > span").click();
    await new Promise(r => setTimeout(r, 40));
    const first10 = Array.from(el10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"first"'));
    first10.firstElementChild.click();
    await new Promise(r => setTimeout(r, 40));
    const meta10 = Array.from(first10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"meta"'));
    meta10.firstElementChild.click();
    await new Promise(r => setTimeout(r, 40));
    const sibArr10 = Array.from(el10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"siblings"'));
    sibArr10.firstElementChild.click();
    await new Promise(r => setTimeout(r, 40));
    const sibItems = Array.from(sibArr10.querySelectorAll(":scope > .w-rjv-wrap > .w-rjv-inner"));
    for (const s of sibItems) {
      s.firstElementChild.click();
      await new Promise(r => setTimeout(r, 15));
    }
  })()`);

  const tabJsonBefore = await cdp.evalJS(`(async () => {
    const el10 = await window.__p47b.scrollToFind("net-10");
    const sibArr = Array.from(el10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"siblings"'));
    const sibItemsOpen = Array.from(sibArr.querySelectorAll(":scope > .w-rjv-wrap > .w-rjv-inner")).filter(n => n.querySelector(":scope > .w-rjv-wrap")).length;
    const second10 = Array.from(el10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"second"'));
    return {
      el10HasFirstTag: el10.innerText.includes("res-first-10"),
      el10SecondClosed: !second10.querySelector(":scope > .w-rjv-wrap"),
      sibItemsOpen,
    };
  })()`);
  check(
    tabJsonBefore.el10HasFirstTag && tabJsonBefore.el10SecondClosed && tabJsonBefore.sibItemsOpen === 10,
    "All 10 sibling JSON array items + first.meta stay expanded without colliding with second.meta",
    JSON.stringify(tabJsonBefore)
  );

  // 3. Prepend 80 console events -> verify virtualization unmounts all 10 rows -> scroll back and verify full restoration!
  const prepends80 = Array.from({ length: 80 }, (_, i) => ({
    id: `con-virt-${i}`,
    type: "console",
    level: "log",
    timestamp: Date.now() + 500 + i,
    args: [`virt_line_${i}`],
  }));
  await sendEventsWaitRendered(agentWs, prepends80, cdp, "virt_line_79");
  await cdp.evalJS(`window.__p47b.getTimeline().scrollTop = 0`);
  await sleep(120);
  const unmountedCheck = await cdp.evalJS(`(() => {
    const visible = window.__p47b.inspectVisible();
    return {
      mountedTotal: visible.length,
      mountedNetCount: visible.filter(r => r.id.startsWith("net-")).length,
    };
  })()`);
  check(
    unmountedCheck.mountedNetCount === 0 && unmountedCheck.mountedTotal > 0,
    "Virtualizer unmounts offscreen open Network rows cleanly",
    JSON.stringify(unmountedCheck)
  );

  const afterVirtScroll = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  const afterVirtDetails = await cdp.evalJS(`(async () => {
    const el9 = await window.__p47b.scrollToFind("net-9");
    const hasReqSource = el9.innerText.includes("req-first-9");
    const second9 = Array.from(el9.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"second"'));
    const second9Closed = !second9.querySelector(":scope > .w-rjv-wrap");
    const el10 = await window.__p47b.scrollToFind("net-10");
    const sibArr = Array.from(el10.querySelectorAll(".w-rjv-inner")).find(n => n.firstElementChild?.textContent?.includes('"siblings"'));
    const sibItemsOpen = Array.from(sibArr.querySelectorAll(":scope > .w-rjv-wrap > .w-rjv-inner")).filter(n => n.querySelector(":scope > .w-rjv-wrap")).length;
    return { hasReqSource, second9Closed, el10HasResTag: el10.innerText.includes("res-first-10"), sibItemsOpen };
  })()`);
  check(
    targetIds.every((id) => afterVirtScroll[id]?.open === true) &&
      afterVirtScroll["net-10"]?.activeTab === "Response" &&
      afterVirtScroll["net-9"]?.activeTab === "Request" &&
      afterVirtScroll["net-8"]?.activeTab === "Res Headers" &&
      afterVirtScroll["net-7"]?.activeTab === "Req Headers" &&
      afterVirtDetails.hasReqSource &&
      afterVirtDetails.second9Closed &&
      afterVirtDetails.el10HasResTag &&
      afterVirtDetails.sibItemsOpen === 10,
    "After scrolling away (unmount) & scrolling back, all 10 open rows, tabs, and JSON paths restore completely",
    JSON.stringify(afterVirtDetails)
  );

  // Scroll anchoring check while anchored on an open row and prepending more events
  await cdp.evalJS(`(async () => {
    const tl = window.__p47b.getTimeline();
    const el = await window.__p47b.scrollToFind("net-9");
    el.scrollIntoView({ block: "start" });
    await new Promise(r => setTimeout(r, 80));
  })()`);
  const beforeAnchorTop = await cdp.evalJS(`(() => {
    const tl = window.__p47b.getTimeline();
    const el = document.querySelector('[data-event-id="net-9"]');
    return el.getBoundingClientRect().top - tl.getBoundingClientRect().top;
  })()`);
  await sendEventsWaitRendered(
    agentWs,
    Array.from({ length: 10 }, (_, i) => ({
      id: `con-anch-${i}`,
      type: "console",
      level: "log",
      timestamp: Date.now() + 2000 + i,
      args: [`anch_${i}`],
    })),
    cdp,
    "anch_9"
  );
  const afterAnchorTop = await cdp.evalJS(`(() => {
    const tl = window.__p47b.getTimeline();
    const el = document.querySelector('[data-event-id="net-9"]');
    return el ? el.getBoundingClientRect().top - tl.getBoundingClientRect().top : null;
  })()`);
  const anchorDrift = afterAnchorTop === null ? 999 : Math.abs(afterAnchorTop - beforeAnchorTop);
  check(anchorDrift <= 1.0, "Scroll anchoring preserves viewport position on open rows during live prepends", `drift=${anchorDrift.toFixed(2)}px`);

  // 4. Files <-> Debug navigation (unmounts DebugPanel completely inside Home.tsx)
  await cdp.evalJS(`document.querySelector('div[title="Files"]').click()`);
  await sleep(100);
  const filesMounted = await cdp.evalJS(`document.querySelectorAll('[data-event-id]').length === 0`);
  check(filesMounted, "Switching to Files unmounts DebugPanel cleanly");
  await cdp.evalJS(`document.querySelector('div[title="Debug"]').click()`);
  await sleep(120);
  const afterNavScan = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  check(
    targetIds.every((id) => afterNavScan[id]?.open === true) &&
      afterNavScan["net-9"]?.activeTab === "Request" &&
      afterNavScan["net-8"]?.activeTab === "Res Headers" &&
      afterNavScan["net-7"]?.activeTab === "Req Headers",
    "Returning to Debug from Files restores all 10 open rows and per-entry tabs"
  );

  // 5. Filter transitions + Search
  await cdp.evalJS(`(() => {
    const btn = (name) => Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim().startsWith(name));
    btn("Network").click();
  })()`);
  await sleep(60);
  await cdp.evalJS(`(() => {
    const btn = (name) => Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim().startsWith(name));
    btn("Console").click();
  })()`);
  await sleep(60);
  await cdp.evalJS(`(() => {
    const btn = (name) => Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim().startsWith(name));
    btn("Network").click();
  })()`);
  await sleep(80);
  const afterFilterScan = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  check(
    targetIds.every((id) => afterFilterScan[id]?.open === true) && afterFilterScan["net-9"]?.activeTab === "Request",
    "Filter transitions Network -> Console -> Network keep all 10 open Network rows & tabs"
  );

  // 6. Redux Network lifecycle updates (pending -> success & pending -> error in batch)
  const pendOk = makeNetworkEvent("net-live-1", 51, {
    timestamp: Date.now() + 5000,
    state: "pending",
    status: undefined,
    duration: undefined,
    responseBody: undefined,
  });
  const pendErr = makeNetworkEvent("net-live-2", 52, {
    timestamp: Date.now() + 5010,
    state: "pending",
    status: undefined,
    duration: undefined,
    responseBody: undefined,
  });
  await cdp.evalJS(`window.__p47b.getTimeline().scrollTop = 0`);
  await sleep(100);
  await sendEventsWaitRendered(agentWs, [pendOk, pendErr], cdp, '[data-event-id="net-live-2"]', true);
  await cdp.evalJS(`(async () => {
    document.querySelector('[data-event-id="net-live-2"]').firstElementChild.click();
    document.querySelector('[data-event-id="net-live-1"]').firstElementChild.click();
    await new Promise(r => setTimeout(r, 60));
    const el1 = document.querySelector('[data-event-id="net-live-1"]');
    Array.from(el1.querySelectorAll("button")).find(b => b.textContent.trim() === "Request").click();
    await new Promise(r => setTimeout(r, 40));
    el1.querySelector(".w-json-view-container > span").click();
    await new Promise(r => setTimeout(r, 40));
  })()`);
  const tok1Before = await cdp.evalJS(`window.__p47b.tokenFor("net-live-1")`);
  const tok2Before = await cdp.evalJS(`window.__p47b.tokenFor("net-live-2")`);

  await sendEventsWaitRendered(
    agentWs,
    [
      makeNetworkEvent("net-live-1", 51, {
        timestamp: pendOk.timestamp,
        state: "success",
        status: 201,
        duration: 77,
        responseBody: JSON.stringify({ ok: true, finalized: "live-1" }),
      }),
      makeNetworkEvent("net-live-2", 52, {
        timestamp: pendErr.timestamp,
        state: "error",
        status: 503,
        duration: 144,
        responseBody: JSON.stringify({ error: "Service Unavailable" }),
      }),
    ],
    cdp,
    "77 ms"
  );
  const liveAfter = await cdp.evalJS(`(() => {
    const vis = window.__p47b.inspectVisible();
    const el1 = document.querySelector('[data-event-id="net-live-1"]');
    const el2 = document.querySelector('[data-event-id="net-live-2"]');
    return {
      r1: vis.find(r => r.id === "net-live-1"),
      r2: vis.find(r => r.id === "net-live-2"),
      el1ReqOpen: el1.innerText.includes("requestIdx"),
      el2ErrShown: el2.innerText.includes("144 ms"),
    };
  })()`);
  check(
    liveAfter.r1?.open === true &&
      liveAfter.r2?.open === true &&
      liveAfter.r1?.token === tok1Before &&
      liveAfter.r2?.token === tok2Before &&
      liveAfter.r1?.activeTab === "Request" &&
      liveAfter.el1ReqOpen &&
      liveAfter.el2ErrShown,
    "Batch pending -> success & pending -> error preserves open state, DOM identity, tab, and JSON",
    `tok1=${tok1Before}->${liveAfter.r1?.token}, tok2=${tok2Before}->${liveAfter.r2?.token}`
  );

  // 7. Eviction past MAX_EVENTS=500 & Clear button cleanup + CDP memory metrics
  for (let b = 0; b < 5; b++) {
    agentWs.send(
      makeBatch(
        Array.from({ length: 105 }, (_, k) => ({
          id: `con-evict-${b}-${k}`,
          type: "console",
          level: "log",
          timestamp: Date.now() + 10000 + b * 105 + k,
          args: [`ev_${b}_${k}`],
        }))
      )
    );
    await sleep(20);
  }
  await sleep(150);
  await cdp.evalJS(`(() => {
    const btn = Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim().startsWith("All"));
    if (btn) btn.click();
  })()`);
  await sleep(60);
  const afterEvictScan = await cdp.evalJS(`window.__p47b.scanAllTen(${JSON.stringify(targetIds)})`);
  check(Object.keys(afterEvictScan).length === 0, "Events evicted past MAX_EVENTS=500 are no longer present");

  await cdp.evalJS(`document.querySelector('button[title="Clear"]').click()`);
  await sleep(80);
  await sendEventsWaitRendered(agentWs, [makeNetworkEvent("net-10", 10)], cdp, '[data-event-id="net-10"]', true);
  const readdedOpen = await cdp.evalJS(`window.__p47b.inspectVisible().find(r => r.id === "net-10")?.open`);
  check(readdedOpen === false, "After eviction/Clear, re-adding previously open ID starts collapsed (state pruned)");

  const metrics = await cdp.send("Performance.getMetrics");
  const heapUsed = metrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value || 0;
  const counts = await cdp.evalJS(`({ mounts: window.__p47b.mounts, unmounts: window.__p47b.unmounts })`);
  console.log(`\nChrome CDP Metrics: JSHeapUsedSize=${(heapUsed / 1024 / 1024).toFixed(2)}MB, virtualizerMounts=${counts.mounts}, virtualizerUnmounts=${counts.unmounts}`);
  console.log(`Phase 4.7B Browser Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
} finally {
  try { agentWs?.close(); } catch {}
  try { cdp?.close(); } catch {}
  try { serverProc?.kill("SIGKILL"); } catch {}
  try { chromeProc?.kill("SIGKILL"); } catch {}
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
}
