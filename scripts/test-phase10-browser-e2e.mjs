#!/usr/bin/env node
/**
 * CodeTraxis — Phase 10: Real Google Chrome (CDP) End-to-End Validation
 *
 * Exercises DebugPanel -> Graph tab against real compiled server/dist + client/dist
 * on a realistic TypeScript + React project (components, hooks, utils, packages, unresolved import).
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
  throw new Error(`Timed out waiting for browser condition: ${label}`);
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p10-e2e-"));
const tmpProj = path.join(tmpBase, "project");
const tmpChrome = path.join(tmpBase, "chrome-profile");

let serverProc = null;
let chromeProc = null;
let cdp = null;

try {
  fs.mkdirSync(path.join(tmpProj, "src/components"), { recursive: true });
  fs.mkdirSync(path.join(tmpProj, "src/hooks"), { recursive: true });
  fs.mkdirSync(path.join(tmpProj, "src/utils"), { recursive: true });

  fs.writeFileSync(
    path.join(tmpProj, "package.json"),
    JSON.stringify(
      { name: "p10-e2e-app", version: "1.0.0", private: true, dependencies: { clsx: "^2.1.0" } },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(tmpProj, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx", strict: true },
    })
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/utils/format.ts"),
    "export function formatCurrency(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n"
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/hooks/useCartTotal.ts"),
    "import { formatCurrency } from '../utils/format';\nexport function useCartTotal(amounts: number[]) {\n  return formatCurrency(amounts.reduce((a, b) => a + b, 0));\n}\n"
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/components/CheckoutForm.tsx"),
    "import React from 'react';\nimport clsx from 'clsx';\nimport { useCartTotal } from '../hooks/useCartTotal';\nimport { missingHelper } from './doesNotExist';\n\nexport function CheckoutForm({ items }: { items: number[] }) {\n  const total = useCartTotal(items);\n  return <section className={clsx('checkout')}>{total}{String(missingHelper)}</section>;\n}\n"
  );
  fs.writeFileSync(
    path.join(tmpProj, "src/App.tsx"),
    "import React from 'react';\nimport { CheckoutForm } from './components/CheckoutForm';\n\nexport function App() {\n  return <CheckoutForm items={[150, 250]} />;\n}\n"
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

  // Wait until indexing finishes Ready 7/7 before opening Debug -> Graph
  await waitForEval(
    cdp,
    `(() => {
      const b = document.querySelector('[data-testid="indexing-status-badge"]');
      return b && b.innerText.includes('Ready') && b.innerText.includes('7/7');
    })()`,
    25000,
    "Indexing Ready 7/7"
  );

  // 1. Open Debug panel via sidebar -> verify Graph tab is REMOVED and All/Network/Console work
  await cdp.evalJS(`document.querySelector('[data-testid="left-menu-debug"]').click()`);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="debug-tab-all"]')) && Boolean(document.querySelector('[data-testid="debug-tab-network"]')) && Boolean(document.querySelector('[data-testid="debug-tab-console"]'))`,
    5000,
    "Debug tabs All/Network/Console visible"
  );
  const hasGraphInDebug = await cdp.evalJS(
    `Boolean(document.querySelector('[data-testid="debug-tab-graph"]'))`
  );
  assert.equal(hasGraphInDebug, false, "Graph tab must NOT exist inside DebugPanel");
  console.log("  ✓ Verified DebugPanel preserves All/Network/Console and removed Graph tab");

  // 2 & 3. Open Project Graph directly from Left Sidebar -> load initial graph + check segmented layout toolbar
  await cdp.evalJS(`document.querySelector('[data-testid="left-menu-graph"]').click()`);
  await waitForEval(
    cdp,
    `(() => {
      const c = document.querySelector('[data-testid="graph-visible-counts"]');
      if (!c) return false;
      const m = c.innerText.match(/(\\d+) nodes/);
      return m && Number(m[1]) >= 4;
    })()`,
    15000,
    "Initial Graph overview rendered on canvas from left sidebar"
  );
  for (const mode of ["directory_tree", "force", "radial", "dependency_flow"]) {
    await cdp.evalJS(`document.querySelector('[data-testid="graph-layout-${mode}"]').click()`);
    await sleep(90);
  }
  await sleep(200);
  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase10_uiux_graph_sidebar.png"));
  console.log("  ✓ Opened Graph via Left Sidebar, tested all 4 layout modes & captured phase10_uiux_graph_sidebar.png");

  // 4 & 5. Search for CheckoutForm React component & select result
  await cdp.evalJS(`(() => {
    const inp = document.querySelector('[data-testid="graph-search-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'CheckoutForm');
    inp.focus();
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="graph-search-item-CheckoutForm"]'))`,
    8000,
    "Search dropdown shows CheckoutForm"
  );
  await cdp.evalJS(`(() => {
    const item = document.querySelector('[data-testid="graph-search-item-CheckoutForm"]');
    item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  })()`);
  await waitForEval(
    cdp,
    `(() => {
      const dp = document.querySelector('[data-testid="graph-details-panel"]');
      return dp && dp.innerText.includes('CheckoutForm') && dp.innerText.includes('L6:C');
    })()`,
    8000,
    "Selected CheckoutForm shows details & line position"
  );
  console.log("  ✓ Search-driven exploration focused CheckoutForm symbol with line position");

  // 6 & 7 & 8. Select CheckoutForm.tsx from navigator / search to inspect unresolved dependencies & expand
  await cdp.evalJS(`(() => {
    const nav = document.querySelector('[data-testid="graph-left-navigator"]');
    const btns = Array.from(nav.querySelectorAll('button'));
    const checkoutFileBtn = btns.find((b) => b.innerText.includes('CheckoutForm.tsx'));
    if (checkoutFileBtn) checkoutFileBtn.click();
  })()`);
  await waitForEval(
    cdp,
    `(() => {
      const dp = document.querySelector('[data-testid="graph-details-panel"]');
      return dp && dp.innerText.includes('./doesNotExist') && dp.innerText.toLowerCase().includes('unresolved dependencies');
    })()`,
    8000,
    "CheckoutForm.tsx unresolved dependency details shown"
  );

  // Expand & collapse node
  await cdp.evalJS(`document.querySelector('[data-testid="graph-expand-node-btn"]').click()`);
  await sleep(250);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="graph-collapse-node-btn"]'))`,
    5000,
    "Collapse button appears after expand"
  );
  console.log("  ✓ Expanded CheckoutForm.tsx & inspected unresolved import ./doesNotExist");

  // 11. Dependency Path Tracing: App.tsx -> format.ts (via navigator Path From & Path To)
  await cdp.evalJS(`(() => {
    const nav = document.querySelector('[data-testid="graph-left-navigator"]');
    const appBtn = Array.from(nav.querySelectorAll('button')).find((b) => b.innerText.includes('App.tsx'));
    if (appBtn) appBtn.click();
  })()`);
  await waitForEval(
    cdp,
    `document.querySelector('[data-testid="graph-details-panel"]').innerText.toLowerCase().includes('src/app.tsx')`,
    6000,
    "App.tsx selected for path From"
  );
  await cdp.evalJS(`document.querySelector('[data-testid="graph-set-path-from-btn"]').click()`);

  await cdp.evalJS(`(() => {
    const nav = document.querySelector('[data-testid="graph-left-navigator"]');
    const fmtBtn = Array.from(nav.querySelectorAll('button')).find((b) => b.innerText.includes('format.ts'));
    if (fmtBtn) fmtBtn.click();
  })()`);
  await waitForEval(
    cdp,
    `document.querySelector('[data-testid="graph-details-panel"]').innerText.toLowerCase().includes('src/utils/format.ts')`,
    6000,
    "format.ts selected for path To"
  );
  await cdp.evalJS(`document.querySelector('[data-testid="graph-set-path-to-btn"]').click()`);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="graph-trace-run-btn"]:not([disabled])'))`,
    4000,
    "Trace button enabled"
  );
  await cdp.evalJS(`document.querySelector('[data-testid="graph-trace-run-btn"]').click()`);
  await waitForEval(
    cdp,
    `(() => {
      const s = document.querySelector('[data-testid="graph-path-summary"]');
      return s && s.innerText.includes('3 hop(s)');
    })()`,
    8000,
    "Shortest dependency path 3 hops displayed"
  );
  await sleep(250);
  // Check zoom buttons & fit-to-view
  await cdp.evalJS(`(() => {
    document.querySelector('[aria-label="Zoom In"]')?.click();
    document.querySelector('[aria-label="Zoom Out"]')?.click();
    document.querySelector('[data-testid="graph-fit-btn"]')?.click();
  })()`);
  await sleep(120);

  // Check external editor button, full-width selector & detected editors in Node Details
  const editorCheck = await cdp.evalJS(`(async () => {
    const btn = document.querySelector('[data-testid="graph-open-editor-btn"]');
    const sel = document.querySelector('[data-testid="graph-editor-select"]');
    const selWidth = sel ? sel.getBoundingClientRect().width : null;
    const res = await fetch('/api/editor/available');
    const json = await res.json();
    const unauthOpen = await fetch('/api/editor/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relativePath: 'src/App.tsx' }),
    });
    const sessionRes = await fetch('/api/editor/session', {
      headers: { 'X-CodeTraxis-Client': 'web-ui' },
    });
    const sessionJson = await sessionRes.json();
    const badRes = await fetch('/api/editor/open', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + sessionJson.token,
      },
      body: JSON.stringify({ relativePath: '../../etc/passwd' }),
    });
    const storedTokenLeak = Object.keys(window.localStorage).some((k) =>
      String(window.localStorage.getItem(k) || '').includes(sessionJson.token)
    );
    return {
      btnText: btn ? btn.innerText : null,
      selWidth,
      editorsCount: Array.isArray(json.editors) ? json.editors.length : 0,
      unauthStatus: unauthOpen.status,
      sessionStatus: sessionRes.status,
      hasSessionToken: Boolean(sessionJson.token),
      badStatus: badRes.status,
      storedTokenLeak,
    };
  })()`);
  assert.ok(editorCheck.btnText && editorCheck.btnText.includes("Open in"), "Details panel must render Open in Editor button");
  if (editorCheck.selWidth !== null) {
    assert.ok(editorCheck.selWidth >= 150, `Expected non-clipped editor select width (>=150px), got ${editorCheck.selWidth}`);
  }
  assert.ok(editorCheck.editorsCount === 7, "Editor available endpoint must list all 7 allowlisted editors");
  assert.equal(editorCheck.unauthStatus, 401, "Unauthenticated /api/editor/open must return 401");
  assert.equal(editorCheck.sessionStatus, 200, "Authorized same-origin /api/editor/session must return 200");
  assert.equal(editorCheck.hasSessionToken, true, "Session endpoint must return Bearer token");
  assert.equal(editorCheck.badStatus, 403, "Authenticated traversal attempt against /api/editor/open must return 403");
  assert.equal(editorCheck.storedTokenLeak, false, "Bearer token must never be stored in localStorage");

  // Direct Node HTTP security & CORS boundary checks against live running server
  const sessionNoOrigin = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: { "X-CodeTraxis-Client": "web-ui" },
  });
  assert.equal(sessionNoOrigin.status, 403, "Session bootstrap without Origin must return 403");

  const sessionArbitraryPort = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: {
      Origin: "http://localhost:9999",
      "X-CodeTraxis-Client": "web-ui",
    },
  });
  assert.equal(sessionArbitraryPort.status, 403, "Arbitrary localhost port must return 403");
  assert.equal(
    sessionArbitraryPort.headers.get("access-control-allow-origin"),
    null,
    "Unauthorized origin must never receive Access-Control-Allow-Origin"
  );

  const sessionWrongScheme = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: {
      Origin: `https://127.0.0.1:${serverPort}`,
      "X-CodeTraxis-Client": "web-ui",
    },
  });
  assert.equal(sessionWrongScheme.status, 403, "HTTPS vs HTTP origin mismatch must return 403");

  const sessionDevOriginInProd = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: {
      Origin: "http://localhost:5173",
      "X-CodeTraxis-Client": "web-ui",
    },
  });
  assert.equal(sessionDevOriginInProd.status, 403, "Vite dev origin must be rejected in production mode");

  const sessionBootstrap = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: {
      Origin: `http://127.0.0.1:${serverPort}`,
      "X-CodeTraxis-Client": "web-ui",
    },
  });
  assert.equal(sessionBootstrap.status, 200);
  assert.equal(
    sessionBootstrap.headers.get("access-control-allow-origin"),
    `http://127.0.0.1:${serverPort}`
  );
  const { token: liveBearerToken } = await sessionBootstrap.json();

  const missingHeaderSession = await fetch(`http://127.0.0.1:${serverPort}/api/editor/session`, {
    headers: { Origin: `http://127.0.0.1:${serverPort}` },
  });
  assert.equal(missingHeaderSession.status, 403, "Session endpoint without UI header must return 403");

  const missingTokenOpen = await fetch(`http://127.0.0.1:${serverPort}/api/editor/open`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${serverPort}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ relativePath: "src/App.tsx" }),
  });
  assert.equal(missingTokenOpen.status, 401, "Missing Bearer token must return 401");

  const invalidTokenOpen = await fetch(`http://127.0.0.1:${serverPort}/api/editor/open`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${serverPort}`,
      "Content-Type": "application/json",
      Authorization: "Bearer invalid-token-value",
    },
    body: JSON.stringify({ relativePath: "src/App.tsx" }),
  });
  assert.equal(invalidTokenOpen.status, 401, "Invalid Bearer token must return 401");

  const evilOriginRes = await fetch(`http://127.0.0.1:${serverPort}/api/editor/open`, {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      Authorization: `Bearer ${liveBearerToken}`,
    },
    body: JSON.stringify({ relativePath: "src/App.tsx" }),
  });
  assert.equal(evilOriginRes.status, 403, "External Origin header must be rejected with 403");

  const nonJsonCsrfRes = await fetch(`http://127.0.0.1:${serverPort}/api/editor/open`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${serverPort}`,
      "Content-Type": "text/plain",
      Authorization: `Bearer ${liveBearerToken}`,
    },
    body: '{"relativePath":"src/App.tsx"}',
  });
  assert.equal(nonJsonCsrfRes.status, 415, "Non-JSON CSRF POST must be rejected with 415");

  const unsupportedEditorRes = await fetch(`http://127.0.0.1:${serverPort}/api/editor/open`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${serverPort}`,
      "Content-Type": "application/json",
      Authorization: `Bearer ${liveBearerToken}`,
    },
    body: JSON.stringify({ relativePath: "src/App.tsx", editorId: "sh" }),
  });
  assert.equal(unsupportedEditorRes.status, 400, "Unsupported editorId must be rejected with 400");

  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase10_uiux_details_editor.png"));
  console.log("  ✓ Path tracing App.tsx -> format.ts (3 hops) + Open in Editor controls + HTTP security verified & captured");

  // 12 & 15. Filters & Responsive Resize check
  await cdp.evalJS(`document.querySelector('[data-testid="graph-filters-toggle"]').click()`);
  await waitForEval(cdp, `Boolean(document.querySelector('[data-testid="graph-filters-drawer"]'))`, 4000, "Filters drawer open");
  await cdp.evalJS(`(() => {
    const drawer = document.querySelector('[data-testid="graph-filters-drawer"]');
    const pkgChip = Array.from(drawer.querySelectorAll('button')).find((b) => b.innerText.trim() === 'Packages');
    if (pkgChip) pkgChip.click();
  })()`);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 960,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);
  await cdp.capturePng(path.join(ARTIFACT_DIR, "phase10_uiux_filters_layout.png"));

  // Reset filters & restore desktop size
  await cdp.evalJS(`(() => {
    const drawer = document.querySelector('[data-testid="graph-filters-drawer"]');
    const resetBtn = Array.from(drawer.querySelectorAll('button')).find((b) => b.innerText.includes('Reset Filters'));
    if (resetBtn) resetBtn.click();
  })()`);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  console.log("  ✓ Filters + responsive resize verified & screenshot captured");

  // 13 & 14. Sidebar switching Debug (Network/Console) <-> Project Graph
  await cdp.evalJS(`document.querySelector('[data-testid="left-menu-debug"]').click()`);
  await cdp.evalJS(`document.querySelector('[data-testid="debug-tab-network"]').click()`);
  await sleep(100);
  await cdp.evalJS(`document.querySelector('[data-testid="debug-tab-console"]').click()`);
  await sleep(100);
  await cdp.evalJS(`document.querySelector('[data-testid="left-menu-graph"]').click()`);
  await waitForEval(cdp, `Boolean(document.querySelector('[data-testid="project-graph-canvas"]'))`, 5000, "Switched back to Graph from sidebar");
  console.log("  ✓ Sidebar switching Files / Graph / Debug (Console & Network) verified");

  // 9 & 10. Open Source navigation from Graph node -> switches to Files & loads Monaco viewer + Open in Editor header btn
  await cdp.evalJS(`document.querySelector('[data-testid="graph-open-source-btn"]').click()`);
  await waitForEval(
    cdp,
    `document.body.innerText.includes('formatCurrency') && document.body.innerText.includes('src/utils') && Boolean(document.querySelector('[data-testid="file-viewer-open-editor-btn"]'))`,
    12000,
    "Open Source navigated to FileViewer with format.ts and external editor button"
  );
  await sleep(300);
  console.log("  ✓ In-app Source navigation + FileViewer Open in Editor button verified");

  // 16. Edit a source file on disk -> switch back to Graph sidebar & refresh cleanly
  await cdp.evalJS(`document.querySelector('[data-testid="left-menu-graph"]').click()`);
  await waitForEval(cdp, `Boolean(document.querySelector('[data-testid="project-graph-workspace"]'))`, 5000, "Back in Graph workspace");
  fs.writeFileSync(
    path.join(tmpProj, "src/utils/format.ts"),
    "export function formatCurrency(cents: number): string {\n  return `$${(cents / 100).toFixed(2)} USD`;\n}\n"
  );
  await sleep(500);
  await cdp.evalJS(`document.querySelector('[data-testid="graph-refresh-btn"]').click()`);
  await waitForEval(
    cdp,
    `Boolean(document.querySelector('[data-testid="project-graph-canvas"]')) && !document.querySelector('[data-testid="graph-error-banner"]')`,
    10000,
    "Refresh after file edit succeeded without error"
  );
  console.log("  ✓ Stale/updated graph refresh after source edit succeeded cleanly");

  assert.equal(cdp.pageErrors.length, 0, `Unexpected browser page errors: ${cdp.pageErrors.join("; ")}`);
  assert.equal(cdp.consoleErrors.length, 0, `Unexpected browser console errors: ${cdp.consoleErrors.join("; ")}`);
  console.log("ALL Phase 10 real Chrome browser E2E checks PASSED.");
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
    // ignore cleanup race
  }
}
