#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DIST_AGENT_DIR = path.resolve(process.cwd(), "codetraxisAgent-dist");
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

function prepareAgentTempDir(port, projectId) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p46d-agent-"));
  const copyAndFix = (srcDir, dstDir) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) copyAndFix(s, d);
      else if (entry.name.endsWith(".js")) {
        let code = fs.readFileSync(s, "utf8");
        code = code.replace(/from\s+["'](\.[^"']+?)["']/g, (m, p1) =>
          p1.endsWith(".js") ? m : `from "${p1}.js"`
        );
        code = code.replace(/__PORT__/g, String(port)).replace(/__PROJECT_ID__/g, projectId);
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(DIST_AGENT_DIR, tmp);
  return tmp;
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
    try { this.ws?.close(); } catch {}
  }
}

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
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p46d-"));
const tmpProj = path.join(tmpBase, "project");
const tmpChrome = path.join(tmpBase, "chrome-profile");

let serverProc = null;
let chromeProc = null;
let cdp = null;
let agentTmp = null;
let bridge = null;

try {
  fs.mkdirSync(path.join(tmpProj, "src"), { recursive: true });
  fs.writeFileSync(path.join(tmpProj, "package.json"), JSON.stringify({ name: "p46d-target", version: "1.0.0" }));
  fs.writeFileSync(path.join(tmpProj, "src/main.tsx"), `import "./codetraxisAgent";\nexport const ok = true;\n`);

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

  // Connect real compiled codetraxisAgent bridge sending synthetic Redux events mixed with Console/Network
  agentTmp = prepareAgentTempDir(serverPort, projectId);
  const { createTreeViewerBridge } = await import(
    pathToFileURL(path.join(agentTmp, "shared.js")).href
  );
  globalThis.__TREE_VIEWER_HOST__ = "127.0.0.1";
  bridge = createTreeViewerBridge(String(serverPort), projectId);
  await sleep(150);

  console.log("=== Phase 4.6D -> 4.8 Suppressed Redux Presentation & Mixed Transport Browser Suite ===");

  const SECRET_TOKEN = "redux-secret-jwt-999888";
  const now = Date.now();

  // Send supported Console + Network mixed with synthetic Redux events.
  // Phase 4.8 requires Redux events to remain suppressed in UI & event history while transport & redaction remain intact.
  bridge.send({
    id: "con-before",
    type: "console",
    level: "log",
    args: ["Console A before redux"],
    timestamp: now - 1000,
  });

  bridge.send({
    id: "rdx-deep-search-target",
    type: "redux.action",
    timestamp: now - 500,
    actionType: "orders/historicalReconcile",
    summary: "Deep virtualized target reconcile",
    payload: { orderCount: 12 },
  });

  bridge.send({
    id: "net-1",
    type: "network",
    transport: "fetch",
    method: "POST",
    url: `https://api.example.test/auth?token=${SECRET_TOKEN}`,
    state: "success",
    status: 200,
    duration: 24,
    timestamp: now + 10,
  });

  bridge.send({
    id: "rdx-snap-1",
    type: "redux.snapshot",
    timestamp: now + 20,
    storeId: "mainStore",
    summary: "Post-login hydration",
    snapshot: {
      auth: { user: "alice", token: SECRET_TOKEN },
      cart: { itemCount: 3, hiddenDeepUnscannedText: "never-match-deep-state-needle" },
      settings: { theme: "dark" },
    },
  });

  bridge.send({
    id: "rdx-diff-1",
    type: "redux.state_diff",
    timestamp: now + 30,
    actionType: "cart/addItem",
    changedSlices: ["cart", "totals"],
    correlationId: "req-cart-1",
    duration: 3,
    diff: {
      cart: { itemCount: 3, password: SECRET_TOKEN },
      totals: { subtotal: 49.9 },
    },
  });

  bridge.send({
    id: "rdx-act-1",
    type: "redux.action",
    timestamp: now + 40,
    actionType: "auth/loginFulfilled",
    correlationId: "net-1",
    duration: 4,
    action: {
      type: "auth/loginFulfilled",
      payload: { user: "alice", token: SECRET_TOKEN, tokenCount: 77 },
      meta: { source: "api" },
    },
  });

  bridge.send({
    id: "con-after",
    type: "console",
    level: "info",
    args: ["Console E after redux"],
    timestamp: now + 50,
  });

  bridge.flush();
  for (let i = 0; i < 60; i++) {
    const ready = await cdp.evalJS(`document.body.innerText.includes("Console E after redux")`);
    if (ready) break;
    await sleep(50);
  }
  await sleep(150);

  const uiState = await cdp.evalJS(`(() => {
    const text = document.body.innerText;
    const buttons = Array.from(document.querySelectorAll("button")).map((b) => b.textContent.trim());
    const rows = Array.from(document.querySelectorAll("[data-event-id]")).map((el) => ({
      id: el.getAttribute("data-event-id"),
      text: el.innerText.replace(/\\s+/g, " ").trim(),
    }));
    return { text, buttons, rows };
  })()`);

  check("No secret leaked into Chrome DOM text", !uiState.text.includes(SECRET_TOKEN));
  check("Redux filter button & count are absent from Debug Panel", !uiState.buttons.some((b) => /^Redux/i.test(b)), JSON.stringify(uiState.buttons));
  check("All filter count reflects only supported events (All 3, Network 1, Console 2)",
    uiState.buttons.some((b) => /^All\s*3$/.test(b)) &&
    uiState.buttons.some((b) => /^Network\s*1$/.test(b)) &&
    uiState.buttons.some((b) => /^Console\s*2$/.test(b)),
    JSON.stringify(uiState.buttons)
  );
  check("No redux.* events rendered under All (only con-after, net-1, con-before in order)",
    JSON.stringify(uiState.rows.map((r) => r.id)) === JSON.stringify(["con-after", "net-1", "con-before"]) &&
    !uiState.text.includes("REDUX"),
    JSON.stringify(uiState.rows.map((r) => r.id))
  );

  // Search must not surface hidden Redux actions or payloads
  await cdp.evalJS(`(() => {
    const input = document.querySelector('input[placeholder="Поиск..."]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "historicalReconcile");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(120);
  const searchIds = await cdp.evalJS(`Array.from(document.querySelectorAll("[data-event-id]")).map((e) => e.getAttribute("data-event-id"))`);
  check("Text search does not return hidden Redux actions", searchIds.length === 0, JSON.stringify(searchIds));

  await cdp.evalJS(`(() => {
    const input = document.querySelector('input[placeholder="Поиск..."]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "loginFulfilled");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(120);
  const actionSearchIds = await cdp.evalJS(`Array.from(document.querySelectorAll("[data-event-id]")).map((e) => e.getAttribute("data-event-id"))`);
  check("Text search does not expose redux.action payload/actionType", actionSearchIds.length === 0, JSON.stringify(actionSearchIds));

  // Verify All filter + Network + Console work normally after ignored Redux stream
  await cdp.evalJS(`(() => {
    const input = document.querySelector('input[placeholder="Поиск..."]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(120);

  for (let k = 0; k < 12; k++) {
    bridge.send({
      id: `rdx-live-${k}`,
      type: "redux.action",
      timestamp: Date.now() + 200 + k,
      actionType: `stream/tick_${k}`,
      payload: { tick: k },
    });
  }
  bridge.flush();
  await sleep(200);

  const rowIdsAfterStream = await cdp.evalJS(`Array.from(document.querySelectorAll("[data-event-id]")).map((e) => e.getAttribute("data-event-id"))`);
  check(
    "Streaming redux.action events does not alter visible timeline or empty/duplicate rows",
    JSON.stringify(rowIdsAfterStream) === JSON.stringify(["con-after", "net-1", "con-before"]),
    JSON.stringify(rowIdsAfterStream)
  );

  console.log(`\nPhase 4.6D/4.8 Browser Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
} finally {
  try { bridge?.dispose(); } catch {}
  try { cdp?.close(); } catch {}
  try { chromeProc?.kill("SIGKILL"); } catch {}
  try { serverProc?.kill("SIGKILL"); } catch {}
  try { fs.rmSync(agentTmp, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
}
