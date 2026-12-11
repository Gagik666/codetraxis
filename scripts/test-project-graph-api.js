/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  ProjectLifecycleController,
  ProjectGraphHttpService,
  GraphHttpError,
  makeFileNodeId,
  makeProjectNodeId,
} = require("../server/dist/utils/indexer");
const { getFileByPath, getGraphNodeByEntity } = require("../server/dist/native/codetraxisCore");
const { createGraphRoutes } = require("../server/dist/routes/graph.route");

const TEST_CACHE_ROOT = path.resolve("node_modules/.cache/p10-api-tests");
const TEST_DATA_DIR = path.join(TEST_CACHE_ROOT, "data");

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function makeTempProject(label) {
  fs.mkdirSync(TEST_CACHE_ROOT, { recursive: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_CACHE_ROOT, `proj-${label}-`));
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function createRealisticReactProject(rootDir) {
  writeFileEnsure(
    path.join(rootDir, "package.json"),
    JSON.stringify(
      {
        name: "phase10-sample-react",
        version: "1.0.0",
        dependencies: { react: "^19.0.0", clsx: "^2.1.0" },
      },
      null,
      2
    )
  );
  writeFileEnsure(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2020", module: "ESNext", jsx: "react-jsx", strict: true },
    })
  );
  writeFileEnsure(path.join(rootDir, ".env"), "API_SECRET=super_secret_token_do_not_expose\n");
  writeFileEnsure(
    path.join(rootDir, "src/utils/format.ts"),
    "export function formatCurrency(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n"
  );
  writeFileEnsure(
    path.join(rootDir, "src/hooks/useCartTotal.ts"),
    "import { useMemo } from 'react';\nimport { formatCurrency } from '../utils/format';\nexport function useCartTotal(amounts: number[]) {\n  return useMemo(() => formatCurrency(amounts.reduce((a, b) => a + b, 0)), [amounts]);\n}\n"
  );
  writeFileEnsure(
    path.join(rootDir, "src/components/CheckoutForm.tsx"),
    "import React from 'react';\nimport clsx from 'clsx';\nimport { useCartTotal } from '../hooks/useCartTotal';\nimport { missingHelper } from './doesNotExist';\nexport function CheckoutForm({ items }: { items: number[] }) {\n  const total = useCartTotal(items);\n  return <div className={clsx('box')}>{total}{String(missingHelper)}</div>;\n}\n"
  );
  writeFileEnsure(
    path.join(rootDir, "src/App.tsx"),
    "import React from 'react';\nimport { CheckoutForm } from './components/CheckoutForm';\nexport function App() {\n  return <CheckoutForm items={[100, 250]} />;\n}\n"
  );
}

/**
 * Invokes an Express Router handler directly with mock req/res so REST validation, routing,
 * params decoding, and status codes can be verified deterministically without network sockets.
 */
async function invokeRouter(router, method, url, query = {}) {
  return await new Promise((resolve, reject) => {
    const req = {
      method: method.toUpperCase(),
      url,
      originalUrl: url,
      path: url,
      query,
      params: {},
      headers: {},
      on() {},
      off() {},
    };
    let statusCode = 200;
    const headers = {};
    const listeners = new Map();
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      writableFinished: false,
      setHeader(k, v) {
        headers[k.toLowerCase()] = v;
      },
      status(code) {
        statusCode = code;
        res.statusCode = code;
        return res;
      },
      json(body) {
        res.headersSent = true;
        res.writableEnded = true;
        res.writableFinished = true;
        resolve({ status: statusCode, body, headers });
      },
      on(ev, fn) {
        listeners.set(ev, fn);
      },
      off(ev) {
        listeners.delete(ev);
      },
    };
    router(req, res, (err) => {
      if (err) reject(err);
      else resolve({ status: 404, body: { error: { code: "NOT_FOUND" } }, headers });
    });
  });
}

async function runTests() {
  const projA = makeTempProject("react-a");
  const projB = makeTempProject("other-b");
  createRealisticReactProject(projA);
  writeFileEnsure(path.join(projB, "package.json"), JSON.stringify({ name: "other-proj", version: "1.0.0" }));
  writeFileEnsure(path.join(projB, "src/onlyB.ts"), "export const ONLY_IN_B = 42;\n");

  const lifecycleA = new ProjectLifecycleController({ dataDir: TEST_DATA_DIR });
  const lifecycleB = new ProjectLifecycleController({ dataDir: TEST_DATA_DIR });

  try {
    console.log("[1/5] Index real TypeScript + React project & verify Graph Overview...");
    const handleA = await lifecycleA.openProject(projA, undefined, { dataDir: TEST_DATA_DIR });
    const canonicalB = fs.realpathSync(projB);
    await Promise.all([
      handleA.startupPromise,
      lifecycleB.pipelineManager.startProjectIndexing(canonicalB, {
        dataDir: TEST_DATA_DIR,
        runtimeProjectId: "proj-b-iso",
        autoSchedule: true,
      }),
    ]);
    await Promise.all([
      lifecycleA.pipelineManager.waitForProjectIdle(handleA.canonicalRoot, 20000),
      lifecycleB.pipelineManager.waitForProjectIdle(canonicalB, 20000),
    ]);

    const openA = lifecycleA.listOpenProjects()[0];
    const idA = openA.runtimeProjectId ?? openA.projectId;
    const svc = new ProjectGraphHttpService(lifecycleA);

    const overview = await svc.getOverview(idA, { maxNodes: 80, maxEdges: 250 });
    assert.equal(overview.projectId, idA);
    assert.ok(overview.nodes.length > 0 && overview.nodes.length <= 80);
    assert.ok(overview.edges.length > 0 && overview.edges.length <= 250);
    assert.ok(overview.stats.totalNodeCount > 0);
    assert.equal(
      overview.nodes.some((n) => n.relativePath === ".env"),
      false,
      "Sensitive .env file must never appear in graph nodes"
    );

    console.log("[2/5] Search components, hooks, files, packages & symbol navigation ranges...");
    const compSearch = await svc.searchNodes(idA, { query: "CheckoutForm" });
    assert.ok(compSearch.items.length >= 1, "Search must find CheckoutForm");
    const compHit = compSearch.items.find((i) => i.node.label === "CheckoutForm" && i.node.nodeType === "symbol");
    assert.ok(compHit, "Search must include CheckoutForm symbol node");
    assert.ok(compHit.node.navigation?.startLine >= 1, "Symbol search item must include declaration startLine");
    assert.equal(compHit.node.navigation?.filePath, "src/components/CheckoutForm.tsx");

    const hookSearch = await svc.searchNodes(idA, { query: "useCartTotal" });
    assert.ok(hookSearch.items.some((i) => i.node.label === "useCartTotal"));

    const pkgSearch = await svc.searchNodes(idA, { query: "clsx" });
    assert.ok(pkgSearch.items.some((i) => i.node.nodeType === "external_package" && i.node.label === "clsx"));

    // Sensitive file search must return 0 matches
    const envSearch = await svc.searchNodes(idA, { query: ".env" });
    assert.equal(envSearch.items.some((i) => i.node.relativePath === ".env"), false);

    console.log("[3/5] Bounded neighborhood expansion, repeated expansion, node details & unresolved imports...");
    const checkoutFileRec = await getFileByPath(handleA.canonicalRoot, "src/components/CheckoutForm.tsx");
    assert.ok(checkoutFileRec);
    const checkoutFileNodeId = makeFileNodeId(checkoutFileRec.fileId);

    const nb1 = await svc.getNeighborhood(idA, {
      nodeId: checkoutFileNodeId,
      depth: 1,
      direction: "both",
      maxNodes: 40,
      maxEdges: 120,
    });
    assert.ok(nb1.nodes.some((n) => n.nodeId === checkoutFileNodeId));
    assert.ok(nb1.nodes.some((n) => n.label === "useCartTotal.ts"), "Neighborhood includes imported module");
    assert.ok(nb1.edges.some((e) => e.edgeType === "unresolved_dependency"), "Neighborhood surfaces unresolved import edge without fake node");
    assert.equal(nb1.nodes.some((n) => n.label === "doesNotExist"), false, "Unresolved dependency must NOT become fake internal file node");

    // Repeated expansion deterministic & bounded
    const nb2 = await svc.getNeighborhood(idA, {
      nodeId: checkoutFileNodeId,
      depth: 1,
      direction: "both",
      maxNodes: 40,
      maxEdges: 120,
    });
    assert.deepEqual(
      nb2.nodes.map((n) => n.nodeId),
      nb1.nodes.map((n) => n.nodeId)
    );

    const details = await svc.getNodeDetails(idA, checkoutFileNodeId);
    assert.ok(details.incomingCount >= 1);
    assert.ok(details.outgoingCount >= 3);
    assert.equal(details.unresolvedDependencies.length, 1);
    assert.equal(details.unresolvedDependencies[0].sourceSpecifier, "./doesNotExist");
    assert.ok(details.unresolvedDependencies[0].candidatePaths.length >= 1);

    // Symbol node details
    const symDetails = await svc.getNodeDetails(idA, compHit.node.nodeId);
    assert.equal(symDetails.node.navigation?.filePath, "src/components/CheckoutForm.tsx");
    assert.ok(symDetails.node.navigation?.startLine >= 4);
    assert.equal((await svc.getNodeDetails(idA, compHit.node.entityId)).node.nodeId, symDetails.node.nodeId);

    console.log("[4/5] Dependency path tracing (found + no path) & catalog queries...");
    const appFileRec = await getFileByPath(handleA.canonicalRoot, "src/App.tsx");
    const formatFileRec = await getFileByPath(handleA.canonicalRoot, "src/utils/format.ts");
    const appNodeId = makeFileNodeId(appFileRec.fileId);
    const formatNodeId = makeFileNodeId(formatFileRec.fileId);

    // App.tsx -> CheckoutForm.tsx -> useCartTotal.ts -> format.ts (3 hops!)
    const pathFound = await svc.tracePath(idA, {
      fromNodeId: String(appFileRec.fileId),
      toNodeId: formatNodeId,
      maxDepth: 5,
      direction: "outgoing",
    });
    assert.equal(pathFound.found, true, "Multi-hop dependency path App.tsx -> format.ts must resolve");
    assert.equal(pathFound.hopCount, 3);
    assert.equal(pathFound.nodes.length, 4);
    assert.equal(pathFound.edges.length, 3);

    // Reverse directed path format.ts -> App.tsx does NOT exist
    const noPath = await svc.tracePath(idA, {
      fromNodeId: formatNodeId,
      toNodeId: appNodeId,
      maxDepth: 5,
      direction: "outgoing",
    });
    assert.equal(noPath.found, false);
    assert.equal(noPath.nodes.length, 0);

    const catalogFiles = await svc.getCatalog(idA, { kind: "file", limit: 20 });
    assert.ok(catalogFiles.items.some((i) => i.node.label === "App.tsx"));
    const catalogPkgs = await svc.getCatalog(idA, { kind: "external_package", limit: 20 });
    assert.ok(catalogPkgs.items.some((i) => i.node.label === "clsx"));

    console.log("[5/5] Project isolation, HTTP route validation (400/404), abort signal, & stale graph flag...");
    // Searching A does NOT find ONLY_IN_B
    const crossSearch = await svc.searchNodes(idA, { query: "ONLY_IN_B" });
    assert.equal(crossSearch.items.length, 0);

    // HTTP router direct validation
    const router = createGraphRoutes(lifecycleA);
    const resOk = await invokeRouter(router, "GET", `/${idA}/graph/overview`, { maxNodes: "60" });
    assert.equal(resOk.status, 200);
    assert.ok(Array.isArray(resOk.body.nodes));

    const resUnknownProj = await invokeRouter(router, "GET", "/nonexistent_proj/graph/stats");
    assert.equal(resUnknownProj.status, 404);

    const resBadDepth = await invokeRouter(router, "GET", `/${idA}/graph/neighborhood`, {
      nodeId: makeProjectNodeId(openA.projectId),
      depth: "99",
    });
    assert.equal(resBadDepth.status, 400);

    const resMissingNode = await invokeRouter(
      router,
      "GET",
      `/${idA}/graph/nodes/${encodeURIComponent("file:999999")}`
    );
    assert.equal(resMissingNode.status, 404);

    // Pre-aborted signal rejects cleanly with REQUEST_CANCELLED
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    await assert.rejects(
      () => svc.getOverview(idA, {}, abortedCtrl.signal),
      (err) => err instanceof GraphHttpError && err.code === "REQUEST_CANCELLED"
    );

    // Stale graph check via invalidation
    await lifecycleA.pipelineManager.invalidateFromChange(
      handleA.canonicalRoot,
      [{ kind: "modified", path: "src/App.tsx" }],
      { autoSchedule: false }
    );
    const staleStats = await svc.getStats(idA);
    assert.equal(staleStats.stale, true, "Invalidated graph must flag stale: true cleanly");

    // Suppress unused helper lint warning by verifying entity resolution parity
    const appGraphNode = await getGraphNodeByEntity(handleA.canonicalRoot, "file", String(appFileRec.fileId));
    assert.equal(appGraphNode.nodeId, appNodeId);

    console.log("ALL Phase 10 backend Project Graph query API & integration tests PASSED.");
  } finally {
    await lifecycleA.shutdown().catch(() => {});
    await lifecycleB.shutdown().catch(() => {});
    rmSafe(TEST_CACHE_ROOT);
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
