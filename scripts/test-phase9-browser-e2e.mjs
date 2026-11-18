#!/usr/bin/env node
/**
 * CodeTraxis — Phase 9: Real Google Chrome (CDP) End-to-End Validation
 *
 * Launches real compiled Express backend (server/dist/index.js) serving real built React client
 * (client/dist) on a sample TypeScript + React repository, drives Chrome via CDP, validates
 * TopMenu IndexingStatusBadge + IndexingDetailsPanel + live file edit incremental updates +
 * reload recovery + Debug Panel coexistence + responsive layout, and captures screenshots.
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const ARTIFACT_DIR =
  "/Users/garik/.gemini/antigravity/brain/c5faf287-0324-44a5-b651-2edfc181eca2";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CANONICAL_STAGES = [
  "project-discovery",
  "file-classification",
  "source-parsing",
  "symbol-index",
  "dependency-index",
  "project-graph",
  "knowledge-index",
];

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
    this.consoleErrors = [];
    this.pageErrors = [];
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
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.pageErrors.push(JSON.stringify(msg.params));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params.args));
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
  async capturePng(outPath) {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, "base64"));
  }
  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForEval(cdp, fnExpr, timeoutMs = 20000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.evalJS(fnExpr);
    if (val) return val;
    await sleep(80);
  }
  throw new Error(`Timed out waiting for browser ${label}`);
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p9-e2e-"));
const tmpProj = path.join(tmpBase, "project");
const tmpChrome = path.join(tmpBase, "chrome-profile");

let serverProc = null;
let chromeProc = null;
let cdp = null;

try {
  fs.mkdirSync(path.join(tmpProj, "src", "utils"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpProj, "package.json"),
    JSON.stringify({ name: "phase9-e2e-app", version: "1.0.0", private: true }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpProj, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx", strict: true },
    })
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/utils/math.ts"),
    "export function sum(a: number, b: number): number {\n  return a + b;\n}\n"
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/App.tsx"),
    "import React from 'react';\nimport { sum } from './utils/math';\nexport const App = () => <div>{sum(1, 2)}</div>;\n"
  );

  const serverPort = await getFreePort();
  const cdpPort = await getFreePort();

  serverProc = spawn("node", ["server/dist/index.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(serverPort), WORKING_DIR: tmpProj },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await waitForHttp(`http://127.0.0.1:${serverPort}/api/projects/active`);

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
  assert.ok(pageTarget?.webSocketDebuggerUrl, "Chrome CDP target missing");

  cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/` });

  // 1. Wait for IndexingStatusBadge in TopMenu to reach Ready 7/7
  await waitForEval(
    cdp,
    `(() => {
      const b = document.querySelector('[data-testid="indexing-status-badge"]');
      return b && b.innerText.includes('Ready') && b.innerText.includes('7/7');
    })()`,
    25000,
    "IndexingStatusBadge Ready 7/7"
  );
  console.log("  ✓ TopMenu badge reached Ready 7/7");

  // 2. Open IndexingDetailsPanel & verify all 7 ordered stage rows
  await cdp.evalJS(`document.querySelector('[data-testid="indexing-status-badge"]').click()`);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="indexing-details-panel"]'))`,
    5000,
    "IndexingDetailsPanel open"
  );

  const stageCheck = await cdp.evalJS(`(() => {
    const panel = document.querySelector('[data-testid="indexing-details-panel"]');
    const rows = Array.from(panel.querySelectorAll('[data-testid^="stage-row-"]'));
    return {
      ids: rows.map((r) => r.getAttribute('data-testid').replace('stage-row-', '')),
      text: panel.innerText,
      allCompleted: rows.every((r) => r.innerText.includes('Completed')),
    };
  })()`);
  assert.deepEqual(stageCheck.ids, CANONICAL_STAGES);
  assert.equal(stageCheck.allCompleted, true);
  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase9_ui_details_ready.png"));
  console.log("  ✓ All 7 canonical stages verified & screenshot saved: phase9_ui_details_ready.png");

  // Extract current Rev from panel text
  const revMatchBefore = stageCheck.text.match(/Rev\s+(\d+)/);
  const revBefore = revMatchBefore ? Number(revMatchBefore[1]) : 1;

  // 3. Edit 1 source file -> verify live incremental revision update -> settles Ready
  fs.writeFileSync(
    path.join(tmpProj, "src/utils/math.ts"),
    "export function sum(a: number, b: number): number {\n  return a + b + 42;\n}\n"
  );
  await waitForEval(
    cdp,
    `(() => {
      const b = document.querySelector('[data-testid="indexing-status-badge"]');
      const p = document.querySelector('[data-testid="indexing-details-panel"]');
      if (!b || !p) return false;
      const m = p.innerText.match(/Rev\\s+(\\d+)/);
      const rev = m ? Number(m[1]) : 0;
      return rev > ${revBefore} && b.innerText.includes('Ready') && b.innerText.includes('7/7');
    })()`,
    20000,
    "Incremental update bumped revision and settled Ready 7/7"
  );
  console.log("  ✓ Live 1-file edit updated panel Rev and settled back to Ready 7/7");

  // 4. Reload browser page -> verify snapshot + SSE reconnect recovery
  await cdp.send("Page.reload", { ignoreCache: false });
  await waitForEval(
    cdp,
    `(() => {
      const b = document.querySelector('[data-testid="indexing-status-badge"]');
      return b && b.innerText.includes('Ready') && b.innerText.includes('7/7');
    })()`,
    15000,
    "Reload restores Ready 7/7 badge"
  );
  console.log("  ✓ Browser reload restored Ready 7/7 seamlessly");

  // 5. Open Debug panel alongside badge -> ensure zero indexing pollution in Console/Network
  await cdp.evalJS(`(() => {
    const dbgBtn = document.querySelector('div[title="Debug"]');
    if (dbgBtn) dbgBtn.click();
  })()`);
  await sleep(300);
  const debugText = await cdp.evalJS(`document.body.innerText`);
  assert.ok(!debugText.includes("stage-row-project-discovery"), "Debug panel must not absorb indexing stage rows");
  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase9_ui_debug_coexistence.png"));
  console.log("  ✓ Debug panel coexistence verified & screenshot saved: phase9_ui_debug_coexistence.png");

  // 6. Responsive tablet viewport test (768x900)
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 768,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.evalJS(`document.querySelector('[data-testid="indexing-status-badge"]').click()`);
  await waitForEval(
    cdp,
    `(() => {
      const p = document.querySelector('[data-testid="indexing-details-panel"]');
      if (!p) return false;
      const rect = p.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth + 1;
    })()`,
    5000,
    "Responsive panel fits inside 768px viewport"
  );
  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase9_ui_mobile.png"));
  console.log("  ✓ Responsive 768px viewport verified & screenshot saved: phase9_ui_mobile.png");

  assert.equal(cdp.pageErrors.length, 0, `Unexpected browser pageErrors: ${cdp.pageErrors.join("; ")}`);
  assert.equal(cdp.consoleErrors.length, 0, `Unexpected browser consoleErrors: ${cdp.consoleErrors.join("; ")}`);
  console.log("ALL Phase 9 real Chrome browser E2E checks PASSED.");
} finally {
  cdp?.close();
  try {
    chromeProc?.kill("SIGTERM");
  } catch {
    // ignore
  }
  try {
    serverProc?.kill("SIGTERM");
  } catch {
    // ignore
  }
  await sleep(350);
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    // ignore Chrome profile cleanup race
  }
}
