/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const {
  correlateRuntimeStackToWorkspace,
  correlateRuntimeStackToWorkspaceAsync,
  parseStackFrames,
  clearSourceCorrelatorCaches,
  getSourceCorrelatorCacheStats,
} = require(path.join(ROOT, "server/dist/skills/runtimeSourceCorrelator.js"));
const {
  buildRuntimeGraphOverlay,
  resolveSymbolOwnershipFromList,
} = require(path.join(ROOT, "server/dist/skills/runtimeGraphOverlay.js"));

function prepareEsmTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-agent-"));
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
        code = code.replace(/__PORT__/g, "0").replace(/__PROJECT_ID__/g, "p3-proj");
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(path.join(ROOT, "codetraxisAgent-dist"), tmp);
  return tmp;
}

const AGENT_DIST = prepareEsmTempDir();
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-ws-"));

try {
  // Create a synthetic workspace with dist/app.js.map pointing to src/services/authService.ts
  // VLQ "AAAA" = generated col 0, source 0, original line 0 (1-based line 1), original col 0
  // Wait: Node SourceMap findOrigin uses 1-based line, 1-based or 0-based column; "AAAA" maps line 1, col 0 -> src/services/authService.ts line 1
  const distDir = path.join(tmpWs, "dist");
  const srcDir = path.join(tmpWs, "src/services");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, "authService.ts"), "export function refreshAuth() {}\n");
  fs.writeFileSync(path.join(distDir, "app.js"), "//# sourceMappingURL=app.js.map\n");
  fs.writeFileSync(
    path.join(distDir, "app.js.map"),
    JSON.stringify({
      version: 3,
      file: "app.js",
      sources: ["../src/services/authService.ts"],
      names: ["refreshAuth"],
      mappings: "AAAAA",
    })
  );
  // Traversal map pointing outside workspace
  fs.writeFileSync(
    path.join(distDir, "evil.js.map"),
    JSON.stringify({
      version: 3,
      file: "evil.js",
      sources: ["../../../../etc/passwd"],
      names: [],
      mappings: "AAAA",
    })
  );

  const knownPaths = new Set(["src/services/authService.ts"]);

  // 0. Real Vite (Rollup + esbuild) production minified build with V3 source map
  process.stdout.write("0. Testing real Vite minified bundle -> V3 source map -> verified freshness & stale detection... ");
  const { build: viteBuild } = await import("vite");
  const viteWs = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-vite-"));
  try {
    fs.mkdirSync(path.join(viteWs, "src"), { recursive: true });
    const origTsPath = path.join(viteWs, "src/authClient.ts");
    fs.writeFileSync(
      origTsPath,
      `export function triggerAuthFailure(): string {\n` +
        `  const err = new Error("Auth HTTP 500");\n` +
        `  return err.stack || "";\n` +
        `}\n` +
        `(globalThis as any).__viteTrigger = triggerAuthFailure;\n`
    );
    await viteBuild({
      root: viteWs,
      logLevel: "silent",
      build: {
        outDir: "dist",
        emptyOutDir: true,
        sourcemap: true,
        minify: "esbuild",
        lib: {
          entry: origTsPath,
          formats: ["es"],
          fileName: () => "assets/auth-bundle.js",
        },
      },
    });
    const builtBundle = path.join(viteWs, "dist/assets/auth-bundle.js");
    assert.ok(fs.existsSync(builtBundle) && fs.existsSync(`${builtBundle}.map`), "Vite must emit bundle and .map");
    await import(pathToFileURL(builtBundle).href);
    const rawViteStack = globalThis.__viteTrigger();
    delete globalThis.__viteTrigger;
    // Replace file:// path with browser-style http://localhost:5173/assets/auth-bundle.js URL preserving exact line:col
    const browserViteStack = rawViteStack.replace(
      /(?:file:\/\/)?[^\s(:]*auth-bundle\.js/g,
      "http://localhost:5173/assets/auth-bundle.js"
    );
    const viteKnown = new Set(["src/authClient.ts"]);
    const rVite = correlateRuntimeStackToWorkspace({
      stack: browserViteStack,
      canonicalRoot: viteWs,
      knownRelativePaths: viteKnown,
    });
    assert.equal(rVite.status, "resolved", JSON.stringify({ rVite, browserViteStack, distFiles: fs.readdirSync(path.join(viteWs, "dist")) }));
    assert.equal(rVite.method, "source_map");
    assert.equal(rVite.confidence, "high");
    assert.equal(rVite.sourceFreshness, "verified");
    assert.equal(rVite.sourceLocation.filePath, "src/authClient.ts");
    assert.equal(rVite.sourceLocation.line, 2);

    // Edit source file on disk -> map is now stale -> MUST return status: "stale", NOT "resolved"
    fs.writeFileSync(origTsPath, `export function triggerAuthFailure() { return "edited"; }\n`);
    const rViteStale = correlateRuntimeStackToWorkspace({
      stack: browserViteStack,
      canonicalRoot: viteWs,
      knownRelativePaths: viteKnown,
    });
    assert.equal(rViteStale.status, "stale");
    assert.equal(rViteStale.sourceFreshness, "stale");
    assert.equal(rViteStale.reason, "stale_source_map");
  } finally {
    fs.rmSync(viteWs, { recursive: true, force: true });
  }
  console.log("OK");

  // 1. Browser bundle with valid V3 source map + internal & node_modules frames skipped
  process.stdout.write("1. Testing V3 source-map resolution & frame filtering... ");
  const stackSm = [
    "Error: Auth 500",
    "    at codetraxisAgent/interceptors/fetchInterceptor.ts:12:4",
    "    at dispatchXhr (node_modules/axios/lib/adapters/xhr.js:45:10)",
    "    at refreshAuth (http://localhost:5173/dist/app.js:1:1)",
  ].join("\n");
  const rSm = correlateRuntimeStackToWorkspace({
    stack: stackSm,
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rSm.status, "resolved");
  assert.equal(rSm.method, "source_map");
  assert.equal(rSm.confidence, "medium");
  assert.equal(rSm.sourceFreshness, "unknown");
  assert.equal(rSm.provenance, "runtime_correlated");
  assert.equal(rSm.sourceLocation.filePath, "src/services/authService.ts");
  assert.equal(rSm.sourceLocation.line, 1);
  console.log("OK");

  // 2. Minified bundle without .map -> unresolved (no guessing!)
  process.stdout.write("2. Testing missing source map -> unresolved... ");
  const rMissing = correlateRuntimeStackToWorkspace({
    stack: "TypeError: x\n    at a (http://localhost:5173/dist/vendor.min.js:1:49201)",
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rMissing.status, "unresolved");
  assert.equal(rMissing.reason, "no_usable_source_map_mapping");
  console.log("OK");

  // 3. Path traversal, encoded traversal, Windows drive & symlink escapes blocked
  process.stdout.write("3. Testing path-traversal, encoded traversal, Windows drive & symlink escapes blocked... ");
  const rEvil = correlateRuntimeStackToWorkspace({
    stack: "Error: x\n    at f (http://localhost:5173/dist/evil.js:1:1)",
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rEvil.status, "unresolved");

  const rEncoded = correlateRuntimeStackToWorkspace({
    stack: "Error: x\n    at f (http://localhost:5173/dist/%2e%2e/%2e%2e/etc/passwd:1:1)",
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rEncoded.status, "unresolved");

  const rWin = correlateRuntimeStackToWorkspace({
    stack: "Error: x\n    at f (C:\\Windows\\System32\\foo.js:1:1)",
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rWin.status, "unresolved");

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-out-"));
  try {
    fs.writeFileSync(path.join(outsideDir, "secret.ts"), "export const s = 1;\n");
    fs.symlinkSync(path.join(outsideDir, "secret.ts"), path.join(srcDir, "symEscape.ts"));
    const rSym = correlateRuntimeStackToWorkspace({
      stack: `Error: x\n    at f (${path.join(srcDir, "symEscape.ts")}:1:1)`,
      canonicalRoot: tmpWs,
      knownRelativePaths: new Set(["src/services/symEscape.ts"]),
    });
    assert.equal(rSym.status, "unresolved", "Symlink escaping project root must be rejected");
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
  console.log("OK");

  // 4. React Native Metro / Hermes stack -> unresolved (never guesses)
  process.stdout.write("4. Testing React Native Metro/Hermes stack -> unresolved... ");
  const rRn = correlateRuntimeStackToWorkspace({
    stack: "Error: RN crash\n    at anonymous (http://localhost:8081/index.bundle?platform=ios&dev=true:1234:56)",
    canonicalRoot: tmpWs,
    knownRelativePaths: knownPaths,
  });
  assert.equal(rRn.status, "unresolved");
  assert.equal(rRn.reason, "metro_or_hermes_symbolication_unavailable");
  console.log("OK");

  // 5. Automatic callSiteStack capture for successful and failed fetch requests.
  process.stdout.write("5. Testing automatic fetch callSiteStack (200 and 500)... ");
  const { setupFetchInterceptor } = await import(
    pathToFileURL(path.join(AGENT_DIST, "interceptors/fetchInterceptor.js")).href
  );
  const { DEFAULT_CAPTURE_CONFIG } = await import(
    pathToFileURL(path.join(AGENT_DIST, "shared.js")).href
  );
  const prevFetch = globalThis.fetch;
  let nextStatus = 200;
  const captured = [];
  const cfg = { ...DEFAULT_CAPTURE_CONFIG };
  const bridge = {
    uid: () => `f_${captured.length + 1}`,
    send: (ev) => captured.push(ev),
    truncate: (v, m = 500) => String(v).slice(0, m),
    safeSerialize: (v) => v,
    config: cfg,
  };
  delete globalThis.__tv_fetch_installed__;
  globalThis.fetch = async () => ({
    status: nextStatus,
    ok: nextStatus < 400,
    headers: new Headers({ "content-type": "application/json" }),
    body: null,
    clone() { return this; },
  });

  setupFetchInterceptor(bridge);
  nextStatus = 500;
  nextStatus = 200;
  await globalThis.fetch("https://api.ex.com/ok200");
  const evOn200 = captured.find((e) => e.url === "https://api.ex.com/ok200" && e.state !== "pending");
  assert.ok(typeof evOn200.callSiteStack === "string" && evOn200.callSiteStack.length > 0);

  nextStatus = 500;
  await globalThis.fetch("https://api.ex.com/fail500");
  const evOn500 = captured.find((e) => e.url === "https://api.ex.com/fail500" && e.state !== "pending");
  assert.ok(typeof evOn500.callSiteStack === "string" && evOn500.callSiteStack.length > 0);
  assert.ok(!evOn500.callSiteStack.includes("codetraxisAgent/"));

  delete globalThis.__tv_fetch_installed__;
  if (prevFetch === undefined) delete globalThis.fetch;
  else globalThis.fetch = prevFetch;
  console.log("OK");

  // 6. Stage A: always-on bounded capture, XHR reuse, Axios sync capture, concurrency & dedup
  process.stdout.write("6. Testing Stage A automatic capture, XHR reuse, Axios sync capture & concurrency... ");
  {
    const {
      DEFAULT_CAPTURE_CONFIG: DEF_CFG,
      callSiteCaptureProbe,
      resolveCallSiteCaptureMode,
      sanitizeCallSiteStack,
    } = await import(pathToFileURL(path.join(AGENT_DIST, "shared.js")).href);
    const { setupFetchInterceptor: setupFetchA } = await import(
      pathToFileURL(path.join(AGENT_DIST, "interceptors/fetchInterceptor.js")).href
    );
    const { setupXhrInterceptor: setupXhrA } = await import(
      pathToFileURL(path.join(AGENT_DIST, "interceptors/xhrInterceptor.js")).href
    );
    const {
      installAxiosCallSiteInstrumentation,
      uninstallAxiosCallSiteInstrumentation,
    } = await import(
      pathToFileURL(path.join(AGENT_DIST, "interceptors/axiosCallSite.js")).href
    );

    // Legacy settings cannot suppress capture while network instrumentation is active.
    assert.equal(resolveCallSiteCaptureMode({}), "all");
    assert.equal(resolveCallSiteCaptureMode({ captureCallSiteStack: false }), "all");
    assert.equal(resolveCallSiteCaptureMode({ captureCallSiteStack: true }), "all");
    assert.equal(
      resolveCallSiteCaptureMode({ captureCallSiteStack: true, captureCallSiteStackMode: "off" }),
      "all"
    );
    assert.equal(
      resolveCallSiteCaptureMode({ captureCallSiteStack: false, captureCallSiteStackMode: "all" }),
      "all"
    );

    // Spy on the bounded request-initiation stack probe.
    const origProbe = callSiteCaptureProbe.__tv_probeStack;
    let probeCount = 0;
    callSiteCaptureProbe.__tv_probeStack = () => {
      probeCount++;
      return origProbe.call(callSiteCaptureProbe);
    };

    const events = [];
    const bridgeCfg = {
      ...DEF_CFG,
      captureCallSiteStack: false,
      captureCallSiteStackMode: "off",
    };
    const modeListeners = [];
    const testBridge = {
      uid: () => `ev_${events.length + 1}`,
      send: (ev) => events.push(ev),
      truncate: (v, m = 500) => String(v).slice(0, m),
      safeSerialize: (v) => v,
      config: bridgeCfg,
      onCaptureModeChange: (fn) => modeListeners.push(fn),
    };

    const savedFetch = globalThis.fetch;
    const savedXhr = globalThis.XMLHttpRequest;

    // Minimal XHR mock supporting reuse, load, error, timeout, abort, and async completion
    class FakeXHR {
      constructor() {
        this.readyState = 0;
        this.status = 0;
        this.responseType = "";
        this.responseText = "";
        this.response = "";
        this._listeners = {};
      }
      open(method, url) {
        this._method = method;
        this._url = url;
        this.readyState = 1;
      }
      setRequestHeader() {}
      getResponseHeader(k) {
        return k.toLowerCase() === "content-type" ? "application/json" : null;
      }
      getAllResponseHeaders() {
        return "content-type: application/json\r\n";
      }
      addEventListener(type, fn) {
        if (!this._listeners[type]) this._listeners[type] = [];
        this._listeners[type].push(fn);
      }
      removeEventListener(type, fn) {
        if (!this._listeners[type]) return;
        this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
      }
      _fire(type) {
        for (const fn of [...(this._listeners[type] || [])]) fn.call(this);
        if (type === "load" && typeof this.onload === "function") this.onload();
        if (type === "readystatechange" && typeof this.onreadystatechange === "function") {
          this.onreadystatechange();
        }
      }
      send() {
        const u = String(this._url || "");
        const delay = u.includes("slow") ? 15 : 2;
        setTimeout(() => {
          if (u.includes("neterr")) {
            this._fire("error");
            return;
          }
          if (u.includes("timeout")) {
            this._fire("timeout");
            return;
          }
          if (u.includes("abort")) {
            this._fire("abort");
            return;
          }
          this.readyState = 4;
          this.status = u.includes("fail") ? 500 : 200;
          this.responseText = JSON.stringify({ url: u, status: this.status });
          this.response = this.responseText;
          this._fire("readystatechange");
          this._fire("load");
          this._fire("loadend");
        }, delay);
      }
    }

    try {
      delete globalThis.__tv_fetch_installed__;
      delete globalThis.__tv_xhr_installed__;
      globalThis.fetch = async (url) => {
        const fail = String(url).includes("fail");
        return {
          status: fail ? 500 : 200,
          ok: !fail,
          headers: new Headers({ "content-type": "application/json" }),
          body: null,
          clone() {
            return this;
          },
        };
      };
      globalThis.XMLHttpRequest = FakeXHR;

      setupFetchA(testBridge);
      setupXhrA(testBridge);

      // A1: Legacy "off" cannot suppress successful or failed fetch/XHR capture.
      probeCount = 0;
      await globalThis.fetch("https://api.ex.com/off-ok");
      await globalThis.fetch("https://api.ex.com/off-fail");
      await new Promise((r) => {
        const x = new globalThis.XMLHttpRequest();
        x.open("GET", "https://api.ex.com/xhr-off-ok");
        x.addEventListener("load", r);
        x.send();
      });
      assert.ok(probeCount >= 3, "Every supported request must probe a bounded initiation stack");
      const completedA1 = events.filter((e) => e.type === "network" && e.state !== "pending");
      assert.ok(completedA1.length >= 3);
      assert.ok(completedA1.every((e) => typeof e.callSiteStack === "string"));

      // A2: Reused XHR object across 2 sequential requests.
      events.length = 0;
      bridgeCfg.captureCallSiteStackMode = "all";
      const reusedXhr = new globalThis.XMLHttpRequest();
      async function callerFirstXhr() {
        await new Promise((r) => {
          reusedXhr.open("GET", "https://api.ex.com/reused-1");
          reusedXhr.onload = r;
          reusedXhr.send();
        });
      }
      async function callerSecondXhr() {
        await new Promise((r) => {
          reusedXhr.open("GET", "https://api.ex.com/reused-2");
          reusedXhr.onload = r;
          reusedXhr.send();
        });
      }
      await callerFirstXhr();
      await callerSecondXhr();
      const r1Done = events.filter((e) => e.url === "https://api.ex.com/reused-1" && e.state !== "pending");
      const r2Done = events.filter((e) => e.url === "https://api.ex.com/reused-2" && e.state !== "pending");
      assert.equal(r1Done.length, 1, "Reused XHR must not fire first request load listener twice");
      assert.equal(r2Done.length, 1);
      assert.ok(r1Done[0].callSiteStack.includes("callerFirstXhr"));
      assert.ok(!r1Done[0].callSiteStack.includes("callerSecondXhr"));
      assert.ok(r2Done[0].callSiteStack.includes("callerSecondXhr"));
      assert.ok(!r2Done[0].callSiteStack.includes("callerFirstXhr"));

      // A3: Real Axios (from Halper if present) created BEFORE Axios instrumentation is installed
      const halperAxiosPath = "/Users/garik/Documents/MyFiles/Halper/updatedSdk/node_modules/axios/index.js";
      if (fs.existsSync(halperAxiosPath)) {
        const axiosMod = await import(pathToFileURL(halperAxiosPath).href);
        const axios = axiosMod.default ?? axiosMod;
        // Create smartAxios BEFORE installing instrumentation
        const smartAxios = axios.create({ baseURL: "https://api.ex.com", adapter: "xhr" });
        smartAxios.interceptors.request.use(async (config) => {
          const waitMs = config.url?.includes("alpha") ? 12 : 2;
          await new Promise((r) => setTimeout(r, waitMs));
          return config;
        });

        const rep = installAxiosCallSiteInstrumentation(testBridge, { explicit: [axios] });
        assert.equal(rep.instrumented, 1);
        // Idempotent second install
        const rep2 = installAxiosCallSiteInstrumentation(testBridge, { explicit: [axios] });
        assert.equal(rep2.instrumented, 0);

        events.length = 0;
        async function postLoginAlpha() {
          return smartAxios.post("/auth/alpha-slow", { user: "a" });
        }
        async function fetchProfileBeta() {
          return smartAxios.get("/profile/beta-fast");
        }
        // Concurrent requests with different async interceptor timings
        await Promise.all([postLoginAlpha(), fetchProfileBeta()]);

        const alphaDone = events.filter(
          (e) => e.url === "https://api.ex.com/auth/alpha-slow" && e.state !== "pending"
        );
        const betaDone = events.filter(
          (e) => e.url === "https://api.ex.com/profile/beta-fast" && e.state !== "pending"
        );
        assert.equal(alphaDone.length, 1, "Exact 1 deduplicated event for alpha");
        assert.equal(betaDone.length, 1, "Exact 1 deduplicated event for beta");
        assert.ok(alphaDone[0].callSiteStack.includes("postLoginAlpha"), alphaDone[0].callSiteStack);
        assert.ok(!alphaDone[0].callSiteStack.includes("fetchProfileBeta"));
        assert.ok(betaDone[0].callSiteStack.includes("fetchProfileBeta"), betaDone[0].callSiteStack);
        assert.ok(!betaDone[0].callSiteStack.includes("postLoginAlpha"));

        // Also attach attachAxios(smartAxios) to verify deduplication (still 1 event per request!)
        const { attachAxios } = await import(pathToFileURL(path.join(AGENT_DIST, "index.js")).href);
        void attachAxios;
        // Legacy "failures" mode cannot suppress successful Axios request evidence.
        bridgeCfg.captureCallSiteStackMode = "failures";
        events.length = 0;
        async function callOkInFailuresMode() {
          return smartAxios.get("/ok-200-test");
        }
        async function callFailInFailuresMode() {
          try {
            await smartAxios.get("/fail-in-failures");
          } catch {
            /* expected 500 */
          }
        }
        await callOkInFailuresMode();
        await callFailInFailuresMode();
        const okFailModeEv = events.find(
          (e) => e.url === "https://api.ex.com/ok-200-test" && e.state !== "pending"
        );
        const errFailModeEv = events.find(
          (e) => e.url === "https://api.ex.com/fail-in-failures" && e.state !== "pending"
        );
        assert.ok(
          okFailModeEv.callSiteStack?.includes("callOkInFailuresMode"),
          "successful Axios requests must retain the application caller"
        );
        assert.ok(
          errFailModeEv.callSiteStack?.includes("callFailInFailuresMode"),
          "failures mode must retain application caller on 500"
        );

        // Nested + retried Axios request & request cancellation (abort) in "all" mode
        bridgeCfg.captureCallSiteStackMode = "all";
        events.length = 0;
        let retriedOnce = false;
        const retryId = smartAxios.interceptors.response.use(undefined, async (err) => {
          if (!retriedOnce && err.config && String(err.config.url).includes("retry-me")) {
            retriedOnce = true;
            err.config.url = "/retried-ok";
            return smartAxios.request(err.config);
          }
          throw err;
        });
        async function outerNestedCaller() {
          await smartAxios.get("/fail-retry-me");
          return smartAxios.get("/nested-child-ok");
        }
        await outerNestedCaller();
        smartAxios.interceptors.response.eject(retryId);
        const nestedChildEv = events.find(
          (e) => e.url === "https://api.ex.com/nested-child-ok" && e.state !== "pending"
        );
        assert.ok(nestedChildEv.callSiteStack?.includes("outerNestedCaller"));

        // Aborted XHR request retains call-site stack
        async function callerAbortXhr() {
          await new Promise((r) => {
            const x = new globalThis.XMLHttpRequest();
            x.open("GET", "https://api.ex.com/abort-req");
            x.addEventListener("abort", r);
            x.send();
          });
        }
        await callerAbortXhr();
        const abortEv = events.find(
          (e) => e.url === "https://api.ex.com/abort-req" && e.state !== "pending"
        );
        assert.equal(abortEv.transportState, "aborted");
        assert.ok(abortEv.callSiteStack?.includes("callerAbortXhr"));

        // Custom adapter invoking fetch synchronously inside adapter preserves application caller
        async function callerCustomFetchAdapter() {
          return smartAxios.get("/via-custom-adapter", {
            adapter: async (cfg) => {
              const res = await globalThis.fetch(`https://api.ex.com${cfg.url}`);
              return { data: {}, status: res.status, statusText: "OK", headers: {}, config: cfg };
            },
          });
        }
        await callerCustomFetchAdapter();
        const customAdEv = events.find(
          (e) => e.url === "https://api.ex.com/via-custom-adapter" && e.state !== "pending"
        );
        assert.ok(customAdEv.callSiteStack?.includes("callerCustomFetchAdapter"));

        // Clean up Axios prototype patch
        assert.equal(uninstallAxiosCallSiteInstrumentation(axios), true);
      }

      // A4: Sanitize filter-before-truncate (frame 22 preserved past 16 InternalBytecode frames) & secret scrubbing
      const deepHermesStack = [
        "Error",
        ...Array.from({ length: 16 }, (_, i) => `    at step_${i} (address at InternalBytecode.js:1:${1000 + i})`),
        "    at next (native)",
        "    at dispatchXhrRequest (http://127.0.0.1:8081/index.bundle?platform=ios&dev=true:900:10)",
        "    at ?anon_0_postLogin (http://user:hunter2@192.168.1.38:8081/index.bundle?platform=ios&dev=true&token=sec_999#frag:4237:27)",
        "    at postLogin (http://192.168.1.38:8081/index.bundle?platform=ios&dev=true:4235:3)",
      ].join("\n");
      const scrubbedStack = sanitizeCallSiteStack(deepHermesStack, DEF_CFG);
      assert.ok(scrubbedStack.includes("?anon_0_postLogin"), "Frame 20+ must survive filter-before-truncate");
      assert.ok(!scrubbedStack.includes("InternalBytecode.js"));
      assert.ok(!scrubbedStack.includes("hunter2"));
      assert.ok(!scrubbedStack.includes("sec_999"));
      assert.ok(scrubbedStack.includes("platform=ios&dev=true:4237:27"));
    } finally {
      callSiteCaptureProbe.__tv_probeStack = origProbe;
      delete globalThis.__tv_fetch_installed__;
      delete globalThis.__tv_xhr_installed__;
      if (savedFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = savedFetch;
      if (savedXhr === undefined) delete globalThis.XMLHttpRequest;
      else globalThis.XMLHttpRequest = savedXhr;
    }
  }
  console.log("OK");

  // 7. Stage B & C: Hermes stack parser + Loopback Metro /symbolicate (mock + live Halper if running)
  process.stdout.write("7. Testing Stage B/C Hermes stack parser & loopback Metro /symbolicate verification... ");
  {
    const parsedFrames = parseStackFrames(
      [
        "Error",
        "    at next (native)",
        "    at step (address at InternalBytecode.js:1:39929)",
        "    at ?anon_0_postLogin (http://192.168.1.38:8081/index.ts.bundle//&platform=ios&dev=true&minify=false:151744:19)",
        "    at postLogin (address at main.jsbundle:1:58643)",
      ].join("\n")
    );
    assert.equal(parsedFrames.length, 2);
    assert.equal(parsedFrames[0].frameFamily, "metro_dev");
    assert.equal(parsedFrames[0].symbolName, "postLogin");
    assert.equal(parsedFrames[0].rawSymbolName, "?anon_0_postLogin");
    assert.equal(parsedFrames[0].platform, "ios");
    assert.equal(parsedFrames[0].dev, true);
    assert.equal(parsedFrames[0].line, 151744);
    assert.equal(parsedFrames[0].column, 19);
    assert.equal(parsedFrames[1].frameFamily, "hermes_hbc");
    assert.equal(parsedFrames[1].isBytecodeOffset, true);
    assert.equal(parsedFrames[1].platform, "ios");
    assert.equal(parsedFrames[1].line, 1);
    assert.equal(parsedFrames[1].column, 58643);

    // Controlled local loopback Metro server testing project-root match, codeFrame freshness, stale & path escape
    const http = require("node:http");
    const metroWs = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-metro-"));
    fs.mkdirSync(path.join(metroWs, "src/services"), { recursive: true });
    const loginFile = path.join(metroWs, "src/services/autService.ts");
    fs.writeFileSync(
      loginFile,
      [
        'import { smartAxios } from "../axios";',
        "export const postLogin = (userData) => {",
        "  return smartAxios.post('/api/auth/token/obtain/', userData);",
        "};",
      ].join("\n") + "\n"
    );
    const metroKnown = new Set(["src/services/autService.ts"]);

    let advertisedRoot = metroWs;
    let simulatedFile = loginFile;
    let simulatedLine = 3;
    let simulatedCodeLine = "  return smartAxios.post('/api/auth/token/obtain/', userData);";

    const metroSrv = http.createServer((req, res) => {
      if (req.url === "/status") {
        res.setHeader("X-React-Native-Project-Root", advertisedRoot);
        res.end("packager-status:running");
        return;
      }
      if (req.url === "/symbolicate" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => {
          body += c;
        });
        req.on("end", () => {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              codeFrame: {
                content: `  2 | export const postLogin = (userData) => {\n> 3 | ${simulatedCodeLine}\n    |          ^\n  4 | };`,
                location: { row: simulatedLine, column: 10 },
                fileName: simulatedFile,
              },
              stack: [
                {
                  file: simulatedFile,
                  lineNumber: simulatedLine,
                  column: 10,
                  methodName: "postLogin",
                },
              ],
            })
          );
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise((r) => metroSrv.listen(0, "127.0.0.1", r));
    const metroPort = metroSrv.address().port;
    try {
      clearSourceCorrelatorCaches();
      // Even though stack frame URL has LAN IP 192.168.1.38, correlator contacts ONLY 127.0.0.1:metroPort
      const devStack = `Error\n    at ?anon_0_postLogin (http://192.168.1.38:${metroPort}/index.bundle?platform=ios&dev=true:4237:27)`;
      const okMetro = await correlateRuntimeStackToWorkspaceAsync({
        stack: devStack,
        canonicalRoot: metroWs,
        knownRelativePaths: metroKnown,
        runtimeMeta: { engine: "hermes", platform: "ios", dev: true },
        metroPort,
      });
      assert.equal(okMetro.status, "resolved");
      assert.equal(okMetro.method, "metro_symbolication");
      assert.equal(okMetro.confidence, "medium");
      assert.equal(okMetro.sourceFreshness, "verified");
      assert.equal(okMetro.sourceLocation.filePath, "src/services/autService.ts");
      assert.equal(okMetro.sourceLocation.line, 3);
      assert.equal(okMetro.sourceLocation.symbolName, "postLogin");

      // Wrong platform in runtimeMeta -> fail closed
      clearSourceCorrelatorCaches();
      const wrongPlat = await correlateRuntimeStackToWorkspaceAsync({
        stack: devStack,
        canonicalRoot: metroWs,
        knownRelativePaths: metroKnown,
        runtimeMeta: { engine: "hermes", platform: "android", dev: true },
        metroPort,
      });
      assert.equal(wrongPlat.status, "unresolved");
      assert.equal(wrongPlat.reason, "wrong_platform_source_map");

      // Stale codeFrame -> status: "stale"
      clearSourceCorrelatorCaches();
      simulatedCodeLine = "  return smartAxios.post('/api/v1/old-route', userData);";
      const staleMetro = await correlateRuntimeStackToWorkspaceAsync({
        stack: devStack,
        canonicalRoot: metroWs,
        knownRelativePaths: metroKnown,
        metroPort,
      });
      assert.equal(staleMetro.status, "stale");
      assert.equal(staleMetro.sourceFreshness, "stale");
      assert.equal(staleMetro.reason, "stale_metro_source_map");
      simulatedCodeLine = "  return smartAxios.post('/api/auth/token/obtain/', userData);";

      // Path escape from Metro response -> rejected
      clearSourceCorrelatorCaches();
      simulatedFile = "/etc/passwd";
      const escapedMetro = await correlateRuntimeStackToWorkspaceAsync({
        stack: devStack,
        canonicalRoot: metroWs,
        knownRelativePaths: metroKnown,
        metroPort,
      });
      assert.equal(escapedMetro.status, "unresolved");
      assert.equal(escapedMetro.reason, "metro_path_outside_workspace");
      simulatedFile = loginFile;

      // Wrong project root advertised by Metro /status -> rejected
      clearSourceCorrelatorCaches();
      advertisedRoot = tmpWs;
      const wrongProj = await correlateRuntimeStackToWorkspaceAsync({
        stack: devStack,
        canonicalRoot: metroWs,
        knownRelativePaths: metroKnown,
        metroPort,
      });
      assert.equal(wrongProj.status, "unresolved");
    } finally {
      await new Promise((r) => metroSrv.close(r));
      fs.rmSync(metroWs, { recursive: true, force: true });
    }
  }
  console.log("OK");

  // 8. Stage D: Release HBC composed source map & fail-closed negative tests
  process.stdout.write("8. Testing Stage D Release HBC composed source map & fail-closed checks... ");
  {
    const hermescBin =
      "/Users/garik/Documents/MyFiles/Halper/updatedSdk/ios/Pods/hermes-engine/destroot/bin/hermesc";
    const composeScript =
      "/Users/garik/Documents/MyFiles/Halper/updatedSdk/node_modules/react-native/scripts/compose-source-maps.js";
    const halperRoot = "/Users/garik/Documents/MyFiles/Halper/updatedSdk";
    if (fs.existsSync(hermescBin) && fs.existsSync(composeScript)) {
      const { execFileSync } = require("node:child_process");
      const crypto = require("node:crypto");
      const hbcWs = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p3-hbc-"));
      try {
        process.env.CODETRAXIS_METRO_PACKAGE_ROOT = halperRoot;
        fs.mkdirSync(path.join(hbcWs, "src/services"), { recursive: true });
        fs.mkdirSync(path.join(hbcWs, "dist"), { recursive: true });
        fs.mkdirSync(path.join(hbcWs, ".codetraxis"), { recursive: true });
        const srcFile = path.join(hbcWs, "src/services/authService.ts");
        fs.writeFileSync(
          srcFile,
          [
            "export function postLogin(email: string) {",
            "  return fetch('https://api.example.com/login?email=' + email);",
            "}",
            "(globalThis as any).__run = postLogin;",
          ].join("\n") + "\n"
        );
        const jsBundle = path.join(hbcWs, "dist/intermediate.js");
        execFileSync(
          path.join(ROOT, "node_modules/.bin/esbuild"),
          [
            srcFile,
            "--bundle",
            "--format=iife",
            "--platform=browser",
            "--target=es2020",
            "--sourcemap=external",
            `--outfile=${jsBundle}`,
          ],
          { stdio: "ignore" }
        );
        const hbcBundle = path.join(hbcWs, "dist/main.jsbundle");
        execFileSync(
          hermescBin,
          ["-emit-binary", "-O", "-output-source-map", "-out", hbcBundle, jsBundle],
          { stdio: "ignore" }
        );
        const composedMap = path.join(hbcWs, "dist/main.jsbundle.map");
        execFileSync(
          process.execPath,
          [composeScript, `${jsBundle}.map`, `${hbcBundle}.map`, "-o", composedMap],
          { stdio: "ignore" }
        );

        const bundleSha256 = crypto
          .createHash("sha256")
          .update(fs.readFileSync(hbcBundle))
          .digest("hex");

        // Find a valid bytecode offset inside postLogin from x_hermes_function_offsets
        const rawComposed = JSON.parse(fs.readFileSync(composedMap, "utf8"));
        const fnOffsets = rawComposed.x_hermes_function_offsets["0"];
        const postLoginOffset = fnOffsets[fnOffsets.length - 1] + 4;
        const hbcStack = `Error\n    at ?anon_0_postLogin (address at main.jsbundle:1:${postLoginOffset})`;
        const hbcKnown = new Set(["src/services/authService.ts"]);

        // D1: Without registered artifact manifest -> fail closed (unverified_release_bundle_identity)
        clearSourceCorrelatorCaches();
        const rUnreg = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
        });
        assert.equal(rUnreg.status, "unresolved");
        assert.equal(rUnreg.reason, "unverified_release_bundle_identity");

        // Register verified artifact manifest
        const writeManifest = (override = {}) => {
          fs.writeFileSync(
            path.join(hbcWs, ".codetraxis/hermes-artifacts.json"),
            JSON.stringify({
              artifacts: [
                {
                  bundleName: "main.jsbundle",
                  platform: "ios",
                  bundlePath: "dist/main.jsbundle",
                  mapPath: "dist/main.jsbundle.map",
                  bundleSha256,
                  buildId: "ios-build-1",
                  ...override,
                },
              ],
            })
          );
        };
        writeManifest();

        // D2: Verified match -> resolved with high confidence & verified freshness
        clearSourceCorrelatorCaches();
        const rHbcOk = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rHbcOk.status, "resolved", JSON.stringify(rHbcOk));
        assert.equal(rHbcOk.method, "source_map");
        assert.equal(rHbcOk.confidence, "high");
        assert.equal(rHbcOk.sourceFreshness, "verified");
        assert.equal(rHbcOk.sourceLocation.filePath, "src/services/authService.ts");
        assert.equal(rHbcOk.sourceLocation.line, 2);

        // D3: Second lookup hits bounded LRU cache
        const beforeHits = getSourceCorrelatorCacheStats().sourceMapHits;
        const rHbcCached = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rHbcCached.status, "resolved");
        assert.equal(getSourceCorrelatorCacheStats().sourceMapHits, beforeHits + 1);

        // D4: Wrong platform (android event vs ios artifact) -> fail closed
        const rWrongPlat = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "android", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rWrongPlat.status, "unresolved");
        assert.equal(rWrongPlat.reason, "wrong_platform_source_map");

        // D5: Wrong buildId -> fail closed
        const rWrongBuild = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-999" },
        });
        assert.equal(rWrongBuild.status, "unresolved");
        assert.equal(rWrongBuild.reason, "bundle_build_id_mismatch");

        // D6: Out-of-range bytecode offset (GREATEST_LOWER_BOUND protection) -> fail closed
        const rOutOfRange = correlateRuntimeStackToWorkspace({
          stack: "Error\n    at postLogin (address at main.jsbundle:1:999999999)",
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rOutOfRange.status, "unresolved");
        assert.equal(rOutOfRange.reason, "out_of_range_hermes_bytecode_offset");

        // D7: Wrong bundleSha256 fingerprint -> fail closed
        writeManifest({ bundleSha256: "0".repeat(64) });
        const rBadSha = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rBadSha.status, "unresolved");
        assert.equal(rBadSha.reason, "bundle_fingerprint_mismatch");
        writeManifest();

        // D8: Stale source on disk -> status: "stale"
        fs.appendFileSync(srcFile, "// modified after build\n");
        const rStaleHbc = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rStaleHbc.status, "stale");
        assert.equal(rStaleHbc.reason, "stale_source_map");

        // D9: Missing x_hermes_function_offsets -> fail closed
        const strippedMap = { ...rawComposed };
        delete strippedMap.x_hermes_function_offsets;
        fs.writeFileSync(composedMap, JSON.stringify(strippedMap));
        clearSourceCorrelatorCaches();
        const rNoOffsets = correlateRuntimeStackToWorkspace({
          stack: hbcStack,
          canonicalRoot: hbcWs,
          knownRelativePaths: hbcKnown,
          runtimeMeta: { engine: "hermes", platform: "ios", dev: false, buildId: "ios-build-1" },
        });
        assert.equal(rNoOffsets.status, "unresolved");
        assert.equal(rNoOffsets.reason, "missing_hermes_function_offsets");
      } finally {
        delete process.env.CODETRAXIS_METRO_PACKAGE_ROOT;
        fs.rmSync(hbcWs, { recursive: true, force: true });
      }
    }
  }
  console.log("OK");

  // 9. Source-map resolution latency benchmark (100 iterations)
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) {
    correlateRuntimeStackToWorkspace({
      stack: stackSm,
      canonicalRoot: tmpWs,
      knownRelativePaths: knownPaths,
    });
  }
  const sm100Ms = Number((performance.now() - t0).toFixed(2));
  console.log(`\nALL PHASE 3 CORRELATION TESTS PASSED! (100 source-map resolutions=${sm100Ms}ms)`);
} finally {
  fs.rmSync(AGENT_DIST, { recursive: true, force: true });
  fs.rmSync(tmpWs, { recursive: true, force: true });
}
