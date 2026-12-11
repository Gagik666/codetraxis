/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();

const debugHub = require(path.join(ROOT, "server/dist/utils/agent/debugHub.js"));
const { ProjectLifecycleController } = require(path.join(ROOT, "server/dist/utils/indexer/index.js"));
const {
  LOCAL_API_PREFIX,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
} = require(path.join(ROOT, "server/dist/skills/index.js"));
const { resolveSymbolOwnershipFromList } = require(
  path.join(ROOT, "server/dist/skills/runtimeGraphOverlay.js")
);
const express = require(path.join(ROOT, "node_modules/express"));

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

// 1. Unit evaluation of Symbol Ownership Resolution across nested, overlapping, arrow, method, and outside-symbol positions
function testSymbolRangeOwnership() {
  process.stdout.write("1. Testing symbol range ownership (direct, nested, arrow, class/object method, outside, overlapping)... ");
  const mkSym = (id, name, kind, startLine, startColumn, endLine, endColumn, startOffset, endOffset) => ({
    symbolId: id,
    name,
    qualifiedName: name,
    kind,
    startLine,
    startColumn,
    endLine,
    endColumn,
    startOffset,
    endOffset,
  });

  const syms = [
    mkSym("s_outer", "outerAuth", "function", 1, 0, 20, 1, 0, 500),
    mkSym("s_inner", "innerRefresh", "arrow_function", 5, 2, 12, 3, 100, 300),
    mkSym("s_cls", "AuthClient", "class", 22, 0, 40, 1, 510, 900),
    mkSym("s_meth", "login", "method", 25, 2, 35, 3, 550, 800),
    mkSym("s_obj_meth", "submit", "method", 45, 2, 50, 3, 950, 1100),
    // Overlapping / duplicate span
    mkSym("s_dup1", "dupHandlerA", "function", 60, 0, 65, 1, 1200, 1300),
    mkSym("s_dup2", "dupHandlerB", "function", 60, 0, 65, 1, 1200, 1300),
  ];

  // Direct outer (outside inner)
  const rOuter = resolveSymbolOwnershipFromList(syms, 3, 4);
  assert.equal(rOuter.status, "resolved");
  assert.equal(rOuter.symbol.id, "s_outer");

  // Nested inner wins over outer
  const rInner = resolveSymbolOwnershipFromList(syms, 7, 5);
  assert.equal(rInner.status, "resolved");
  assert.equal(rInner.symbol.id, "s_inner");

  // Class method wins over class
  const rMeth = resolveSymbolOwnershipFromList(syms, 28, 4);
  assert.equal(rMeth.status, "resolved");
  assert.equal(rMeth.symbol.id, "s_meth");

  // Object method
  const rObj = resolveSymbolOwnershipFromList(syms, 47, 4);
  assert.equal(rObj.status, "resolved");
  assert.equal(rObj.symbol.id, "s_obj_meth");

  // Inside file but outside any symbol
  const rNone = resolveSymbolOwnershipFromList(syms, 55, 2);
  assert.equal(rNone.status, "none_containing");

  // Overlapping exact span -> ambiguous (never guesses)
  const rAmb = resolveSymbolOwnershipFromList(syms, 62, 2);
  assert.equal(rAmb.status, "ambiguous");
  assert.equal(rAmb.ambiguousCandidates.length, 2);
  console.log("OK");
}

// 2. End-to-End Phase 4 Evaluation with real Vite bundle + ProjectLifecycleController + Static Graph + CLI
async function testEndToEndRuntimeGraphOverlay() {
  process.stdout.write("2. Testing end-to-end Vite -> SourceMap -> Symbol -> Static Graph Overlay -> REST... ");
  const { build: viteBuild } = await import("vite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-rt-p4-e2e-"));
  const projDir = path.join(tmp, "app");
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "rt");
  fs.mkdirSync(path.join(projDir, "src/services"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "p4-app" }));
  fs.writeFileSync(
    path.join(projDir, "src/services/tokenHelper.ts"),
    `export function validateTokenFormat(t: string) { return t.length > 5; }\n`
  );
  const authPath = path.join(projDir, "src/services/authService.ts");
  fs.writeFileSync(
    authPath,
    `import { validateTokenFormat } from "./tokenHelper";\n` +
      `export function refreshSession(token: string): string {\n` +
      `  if (!validateTokenFormat(token)) {\n` +
      `    const err = new Error("Authentication session refresh failed");\n` +
      `    return err.stack || "";\n` +
      `  }\n` +
      `  return "ok";\n` +
      `}\n` +
      `(globalThis as any).__p4Trigger = () => refreshSession("bad");\n`
  );

  // Build real Vite minified bundle + V3 .map inside projDir/dist
  await viteBuild({
    root: projDir,
    logLevel: "silent",
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: true,
      minify: "esbuild",
      lib: {
        entry: authPath,
        formats: ["es"],
        fileName: () => "assets/app.js",
      },
    },
  });

  const builtBundle = path.join(projDir, "dist/assets/app.js");
  await import(pathToFileURL(builtBundle).href);
  const rawStack = globalThis.__p4Trigger();
  delete globalThis.__p4Trigger;
  const browserStack = rawStack.replace(
    /(?:file:\/\/)?[^\s(:]*app\.js/g,
    "http://localhost:5173/assets/app.js"
  );

  const lifecycle = new ProjectLifecycleController();
  const app = express();
  app.use(express.json());
  const httpServer = http.createServer(app);
  debugHub.setupDebugHub(httpServer);
  let listening = false;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await lifecycle.shutdown().catch(() => {});
    if (listening) {
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise((r) => {
        const t = setTimeout(r, 1000);
        t.unref?.();
        httpServer.close(() => { clearTimeout(t); r(); });
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    const h = await lifecycle.openProject(projDir, undefined, { dataDir });
    await h.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(h.canonicalRoot, 15000);

    await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
    listening = true;
    const port = httpServer.address().port;
    const sec = initializeLocalApiSecurity({ port, runtimeDir });
    const router = createSkillsHttpRouter({ lifecycle, securityConfig: sec });
    app.use(LOCAL_API_PREFIX, router.router);

    const pid = lifecycle.listOpenProjects()[0].projectId;
    debugHub.clearProjectRuntimeRetention([pid, h.canonicalRoot]);

    // Insert correlated error + network 500 with callSiteStack + missing-map error
    debugHub.upsertRetainedEvent(pid, {
      id: "p4_err_verified",
      type: "error",
      subtype: "uncaught_exception",
      timestamp: 5000,
      streamId: "s1",
      sequence: 1,
      error: {
        name: "AuthRefreshError",
        message: "Authentication session refresh failed",
        stack: browserStack,
      },
    });
    debugHub.upsertRetainedEvent(pid, {
      id: "p4_net_verified",
      type: "network",
      transport: "fetch",
      method: "POST",
      url: "https://api.ex.com/api/auth/refresh",
      status: 500,
      httpStatus: 500,
      state: "error",
      transportState: "success",
      httpOutcome: "failure",
      callSiteStack: browserStack,
      timestamp: 5001,
      streamId: "s1",
      sequence: 2,
    });
    debugHub.upsertRetainedEvent(pid, {
      id: "p4_err_missing_map",
      type: "error",
      subtype: "uncaught_exception",
      timestamp: 5002,
      streamId: "s2",
      sequence: 1,
      error: {
        name: "VendorError",
        message: "Auth vendor failure",
        stack: "VendorError: x\n    at z (http://localhost:5173/assets/missing.min.js:1:99)",
      },
    });


    // A) runtime errors --correlate
    const t0 = performance.now();
    const errRes = await requestFixture(sec, port, "/runtime/errors", { query: { projectId: pid, correlate: true } });
    const errCorrMs = Number((performance.now() - t0).toFixed(2));
    assert.equal(errRes.status, 200, errRes.raw);
    const verifiedErr = errRes.body.items.find((i) => i.id === "p4_err_verified");
    assert.equal(verifiedErr.overlayRelation, "runtime_observed_at_symbol");
    assert.equal(verifiedErr.correlation.status, "resolved");
    assert.equal(verifiedErr.correlation.sourceFreshness, "verified");
    assert.equal(verifiedErr.correlation.sourceLocation.filePath, "src/services/authService.ts");
    assert.equal(verifiedErr.correlation.symbol.name, "refreshSession");
    assert.equal(verifiedErr.staticRelations.provenance, "static_resolved");

    const missingErr = errRes.body.items.find((i) => i.id === "p4_err_missing_map");
    assert.equal(missingErr.overlayRelation, "none");
    assert.equal(missingErr.correlation.status, "unresolved");

    // B) runtime network --correlate
    const netRes = await requestFixture(sec, port, "/runtime/network", { query: { projectId: pid, correlate: true } });
    assert.equal(netRes.status, 200, netRes.raw);
    const verifiedNet = netRes.body.items.find((i) => i.id === "p4_net_verified");
    assert.equal(verifiedNet.overlayRelation, "runtime_observed_at_symbol");
    assert.equal(verifiedNet.correlation.symbol.name, "refreshSession");

    // C) context build --include-runtime --correlate (within 15% budget!)
    const tCtx0 = performance.now();
    const ctxRes = await requestFixture(sec, port, "/context", { body: { projectId: pid, query: "Why does authentication session refresh fail?", includeRuntime: true, correlateRuntime: true, maxTokens: 4000 } });
    const ctxCorrMs = Number((performance.now() - tCtx0).toFixed(2));
    assert.equal(ctxRes.status, 200, ctxRes.raw);
    const rtEv = ctxRes.body.contextPack.runtimeEvidence;
    assert.ok(rtEv && rtEv.estimatedTokens <= rtEv.budgetTokens);
    const ctxErr = rtEv.items.find((i) => i.eventId === "p4_err_verified");
    assert.equal(ctxErr.overlayRelation, "runtime_observed_at_symbol");
    assert.equal(ctxErr.correlation.symbol.name, "refreshSession");
    assert.ok(rtEv.items.every(item => !("requestBodyPreview" in item) && !("responseBodyPreview" in item)));

    console.log(`OK (errCorrRestMs=${errCorrMs}, ctxCorrRestMs=${ctxCorrMs})`);
  } finally {
    await cleanup();
  }
}

const watchdog = setTimeout(() => {
  console.error("[WATCHDOG TIMEOUT] Phase 4 test hung");
  process.exit(1);
}, 30_000);
watchdog.unref?.();

try {
  testSymbolRangeOwnership();
  await testEndToEndRuntimeGraphOverlay();
  console.log("\nALL PHASE 4 RUNTIME-AWARE PROJECT GRAPH TESTS PASSED!");
} finally {
  clearTimeout(watchdog);
}
