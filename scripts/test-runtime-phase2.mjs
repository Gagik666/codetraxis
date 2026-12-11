/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();

const debugHub = require(path.join(ROOT, "server/dist/utils/agent/debugHub.js"));
const core = require(path.join(ROOT, "server/dist/native/codetraxisCore.js"));
const { ProjectLifecycleController } = require(path.join(ROOT, "server/dist/utils/indexer/index.js"));
const {
  LOCAL_API_PREFIX,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
} = require(path.join(ROOT, "server/dist/skills/index.js"));
const express = require("express");

function makeTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-rt-p2-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeInvoiceFixture(projectRoot) {
  writeFile(
    path.join(projectRoot, "src/axios/endpoints/invoice.ts"),
    `export const invoiceEndpoints = {\n` +
      `  getInvoice: "/api/invoice/invoice/",\n` +
      `  putInvoice: "/api/invoice/invoice/",\n` +
      `};\n`
  );
  writeFile(
    path.join(projectRoot, "src/axios/services/invoiceService.ts"),
    `import { invoiceEndpoints as endpointMap } from "../endpoints/invoice";\n` +
      `declare const smartAxios: { get: Function; put: Function };\n` +
      `export const getInvoice = (id: string) => smartAxios.get(\`\${endpointMap.getInvoice}\${id}/\`, { params: { include: "items" } });\n` +
      `export const putInvoice = (id: string, body: unknown) => smartAxios.put(\`\${endpointMap.putInvoice}\${id}/\`, body);\n` +
      `export const dynamicInvoiceEndpoint = (key: string) => endpointMap[key];\n`
  );
  writeFile(
    path.join(projectRoot, "src/state/invoiceThunk.ts"),
    `import { getInvoice } from "../axios/services/invoiceService";\n` +
      `declare function createAsyncThunk(name: string, callback: (id: string) => Promise<unknown>): unknown;\n` +
      `export const getInvoiceThunk = createAsyncThunk("invoice/get", async (id: string) => {\n` +
      `  const response = await getInvoice(id);\n` +
      `  return response;\n` +
      `});\n`
  );
  writeFile(
    path.join(projectRoot, "src/screens/InvoiceScreen.tsx"),
    `import { getInvoiceThunk } from "../state/invoiceThunk";\n` +
      `export const loadInvoice = (dispatch: Function, id: string) => dispatch(getInvoiceThunk(id));\n`
  );
  writeFile(
    path.join(projectRoot, "src/screens/CreateInvoiceScreen.tsx"),
    `import { putInvoice } from "../axios/services/invoiceService";\n` +
      `export const saveInvoice = (id: string, amount: number) => putInvoice(id, { amount });\n`
  );
}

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

function formatCliFailure(result) {
  return [
    `exit=${result.status}`,
    result.raw ? `stdout=${result.raw.trim()}` : "stdout=<empty>",
    result.raw ? `stderr=${result.raw.trim()}` : "stderr=<empty>",
  ].join("\n");
}

async function run() {
  const tmp = makeTmp("suite");
  const projA = path.join(tmp, "projA");
  const projB = path.join(tmp, "projB");
  const projInvoice = path.join(tmp, "projInvoice");
  const dataA = path.join(tmp, "dataA");
  const dataB = path.join(tmp, "dataB");
  const dataInvoice = path.join(tmp, "dataInvoice");
  const runtimeDir = path.join(tmp, "runtime");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(projInvoice, { recursive: true });
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(dataB, { recursive: true });
  fs.mkdirSync(dataInvoice, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  writeFile(path.join(projA, "package.json"), JSON.stringify({ name: "auth-app" }));
  writeFile(
    path.join(projA, "src/auth/loginService.ts"),
    `export async function authenticateUser(email: string, password: string) {\n` +
      `  const res = await fetch("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });\n` +
      `  if (!res.ok) throw new Error("Authentication failed after login");\n` +
      `  return res.json();\n` +
      `}\n`
  );
  writeFile(
    path.join(projA, "src/auth/sessionManager.ts"),
    `export function validateSessionToken(token: string | null) {\n` +
      `  if (!token) throw new Error("Missing auth session token");\n` +
      `  return token.length > 10;\n` +
      `}\n`
  );
  writeFile(
    path.join(projA, "src/axios/endpoints/startEndpoints.ts"),
    `export const startEndpoints = { getVersion: "/api/auth/version/" };\n`
  );
  writeFile(
    path.join(projA, "src/axios/services/startServices.ts"),
    `import { startEndpoints } from "../endpoints/startEndpoints";\n` +
      `export const getVersion = () => fetch(startEndpoints.getVersion);\n` +
      `export const getLocation = () => fetch("/api/location");\n`
  );
  writeFile(
    path.join(projA, "src/state/startThunk.ts"),
    `import { getVersion } from "../axios/services/startServices";\n` +
      `declare function createAsyncThunk(name: string, callback: () => Promise<unknown>): unknown;\n` +
      `export const getVersionThunk = createAsyncThunk(\n` +
      `  "version/get",\n` +
      `  async () => {\n` +
      `    const response = await getVersion();\n` +
      `    return response;\n` +
      `  },\n` +
      `);\n` +
      `export async function unrelatedThunk() {\n` +
      `  const response = await Promise.resolve(1);\n` +
      `  return response;\n` +
      `}\n`
  );
  writeFile(
    path.join(projA, "src/navigation/RootNavigator.tsx"),
    `import { getVersionThunk } from "../state/startThunk";\n` +
      `export function startAppSequence(dispatch: (value: unknown) => void) {\n` +
      `  dispatch(getVersionThunk());\n` +
      `}\n`
  );
  writeFile(
    path.join(projA, "src/screens/UnrelatedConsumer.ts"),
    `import { getLocation } from "../axios/services/startServices";\n` +
      `export const loadLocation = () => getLocation();\n`
  );
  writeFile(path.join(projA, "src/a/duplicate.ts"), `export function duplicateAction() { return "a"; }\n`);
  writeFile(path.join(projA, "src/b/duplicate.ts"), `export function duplicateAction() { return "b"; }\n`);
  writeFile(path.join(projB, "package.json"), JSON.stringify({ name: "other-app" }));
  writeFile(path.join(projB, "src/index.ts"), `export const other = 1;\n`);
  writeFile(path.join(projInvoice, "package.json"), JSON.stringify({ name: "invoice-app" }));
  writeInvoiceFixture(projInvoice);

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
        httpServer.close(() => {
          clearTimeout(t);
          r();
        });
      });
    }
    rmSafe(tmp);
  };

  try {
    const hA = await lifecycle.openProject(projA, undefined, { dataDir: dataA });
    const hInvoice = await lifecycle.openProject(projInvoice, undefined, { dataDir: dataInvoice });
    await hA.startupPromise;
    await hInvoice.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(hA.canonicalRoot, 15000);
    await lifecycle.pipelineManager.waitForProjectIdle(hInvoice.canonicalRoot, 15000);
    await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
    listening = true;
    const port = httpServer.address().port;
    const sec = initializeLocalApiSecurity({ port, runtimeDir });
    const router = createSkillsHttpRouter({ lifecycle, securityConfig: sec });
    app.use(LOCAL_API_PREFIX, router.router);

    const openList = lifecycle.listOpenProjects();
    const pidA = openList.find((p) => p.canonicalRoot === hA.canonicalRoot)?.projectId;
    const pidInvoice = openList.find((p) => p.canonicalRoot === hInvoice.canonicalRoot)?.projectId;
    const pidB = "other_isolated_project_id";
    assert.ok(pidA && pidInvoice && pidA !== pidInvoice && pidA !== pidB,
      `Expected distinct pidA=${pidA}, pidInvoice=${pidInvoice}, pidB=${pidB}`);
    debugHub.clearProjectRuntimeRetention([pidA, pidB, hA.canonicalRoot]);

    // Populate runtime events for Project A (relevant + irrelevant + secrets + multi-stream)
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_auth_500",
      type: "network",
      transport: "fetch",
      method: "POST",
      url: "https://api.example.com/api/auth/login?token=secret_query_tok",
      status: 500,
      httpStatus: 500,
      state: "error",
      transportState: "success",
      httpOutcome: "failure",
      requestHeaders: { authorization: "Bearer secret_hdr_jwt", cookie: "sid=secret_cookie" },
      requestBody: { password: "secret_body_password" },
      responseBody: '{"detail":"secret_body_leak"}',
      timestamp: 5000,
      streamId: "stream_auth",
      sequence: 1,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_auth_err",
      type: "error",
      subtype: "uncaught_exception",
      timestamp: 5001,
      streamId: "stream_auth",
      sequence: 2,
      error: {
        name: "AuthSessionError",
        message: "Authentication session expired with token=secret_err_tok",
        stack: "AuthSessionError: x\n    at validate (https://u:secret_pw@ex.com/auth?apikey=secret_k:10:2)",
      },
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_auth_warn",
      type: "console",
      level: "warn",
      args: ["Auth login retry fallback triggered"],
      timestamp: 5002,
      streamId: "stream_other",
      sequence: 1,
    });
    // Irrelevant events (must be excluded by strict relevance gate)
    debugHub.upsertRetainedEvent(pidA, {
      id: "irrel_billing_500",
      type: "network",
      transport: "fetch",
      method: "GET",
      url: "https://api.example.com/api/billing/invoices",
      status: 500,
      httpStatus: 500,
      state: "error",
      transportState: "success",
      httpOutcome: "failure",
      timestamp: 5003,
      streamId: "stream_auth",
      sequence: 3,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "irrel_chart_err",
      type: "console",
      level: "error",
      args: ["Chart canvas resize observer failed"],
      timestamp: 5004,
      streamId: "stream_auth",
      sequence: 4,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "irrel_health_200",
      type: "network",
      transport: "fetch",
      method: "GET",
      url: "https://api.example.com/health",
      status: 200,
      httpStatus: 200,
      state: "success",
      transportState: "success",
      httpOutcome: "success",
      timestamp: 5005,
      streamId: "stream_auth",
      sequence: 5,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_hyphenated_success",
      type: "network",
      transport: "xhr",
      method: "GET",
      url: "https://api.example.com/api/messaging/halper-message-unread-count/",
      status: 200,
      httpStatus: 200,
      state: "success",
      transportState: "success",
      httpOutcome: "success",
      timestamp: 5006,
      streamId: "stream_auth",
      sequence: 6,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_version_stack_older",
      type: "network",
      transport: "xhr",
      method: "GET",
      url: "https://api.example.com/api/auth/version/",
      status: 200,
      httpStatus: 200,
      state: "success",
      transportState: "success",
      httpOutcome: "success",
      callSiteStack: "Error\n    at getVersion (http://127.0.0.1:8081/index.bundle?platform=ios:20:4)",
      sourceLocation: {
        projectId: pidA,
        relativePath: "src/axios/services/startServices.ts",
        line: 2,
        column: 33,
        functionName: "getVersion",
        resolution: "metro_symbolication",
      },
      timestamp: 5007,
      streamId: "stream_auth",
      sequence: 7,
    });
    debugHub.upsertRetainedEvent(pidA, {
      id: "rel_version_no_stack_newer",
      type: "network",
      transport: "xhr",
      method: "GET",
      url: "https://api.example.com/api/auth/version/",
      status: 200,
      httpStatus: 200,
      state: "success",
      transportState: "success",
      httpOutcome: "success",
      timestamp: 5008,
      streamId: "stream_auth",
      sequence: 8,
    });
    // Project B event (isolation check)
    debugHub.upsertRetainedEvent(pidB, {
      id: "projB_auth_500",
      type: "network",
      transport: "fetch",
      method: "POST",
      url: "https://api.example.com/api/auth/login",
      status: 500,
      state: "error",
      timestamp: 6000,
    });


    // A. Default Behavior (static-only, no --include-runtime)
    process.stdout.write("A. Testing default static-only ContextPack (runtime disabled)... ");
    const tStatic0 = performance.now();
    const resStatic = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Why does authentication fail after login?", maxTokens: 4000 } });
    const staticMs = Number((performance.now() - tStatic0).toFixed(2));
    assert.equal(resStatic.status, 200, formatCliFailure(resStatic));
    assert.equal(resStatic.body.contextPack.runtimeEvidence, undefined);
    const staticFiles = resStatic.body.contextPack.relevantFiles.map((f) => f.relativePath);
    const staticExcerpts = resStatic.body.contextPack.excerpts.map((e) => e.relativePath);
    console.log("OK");

    // H. HTTP endpoint task should prioritize verified conventional symbol and its bounded flow.
    process.stdout.write("H. Testing endpoint-focused ContextPack completeness... ");
    const endpointStarted = performance.now();
    const resEndpoint = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Find the source function responsible for GET /api/auth/version/, identify the endpoint definition, trace verified callers and dependencies, and report available runtime evidence.", maxTokens: 4000, includeRuntime: true, correlateRuntime: true } });
    const endpointWallMs = Number((performance.now() - endpointStarted).toFixed(2));
    assert.equal(resEndpoint.status, 200, formatCliFailure(resEndpoint));
    const endpointContext = resEndpoint.body.contextPack;
    const fullContextResponse = await fetch(`http://127.0.0.1:${port}${LOCAL_API_PREFIX}/context`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sec.token}`,
        "Content-Type": "application/json",
        "X-CodeTraxis-Client": "codetraxis-cli",
      },
      body: JSON.stringify({
        projectId: pidA,
        query:
          "Find the source function responsible for GET /api/auth/version/, identify the endpoint definition, trace verified callers and dependencies, and report available runtime evidence.",
        maxTokens: 4000,
      }),
    });
    assert.equal(fullContextResponse.status, 200);
    const fullContextBody = await fullContextResponse.json();
    const fullDispatchExcerpt = fullContextBody.contextPack.excerpts.find(
      (e) => e.relativePath === "src/navigation/RootNavigator.tsx" && e.text.includes("dispatch(getVersionThunk())")
    );
    assert.equal(
      fullDispatchExcerpt?.evidenceProvenance?.kind,
      "reference_site",
      JSON.stringify(fullContextBody.contextPack.excerpts.map((excerpt) => ({
        path: excerpt.relativePath,
        range: [excerpt.startLine, excerpt.endLine],
        associatedSymbolIds: excerpt.associatedSymbolIds,
        provenance: excerpt.evidenceProvenance ?? null,
      })))
    );
    assert.ok(fullDispatchExcerpt?.associatedSymbolIds?.length >= 2);
    const endpointFiles = endpointContext.relevantFiles.map((f) => f.relativePath);
    assert.ok(endpointFiles.includes("src/axios/services/startServices.ts"), JSON.stringify(endpointFiles));
    assert.ok(endpointFiles.includes("src/axios/endpoints/startEndpoints.ts"), JSON.stringify(endpointFiles));
    assert.ok(endpointFiles.includes("src/state/startThunk.ts"), JSON.stringify(endpointFiles));
    assert.ok(endpointFiles.includes("src/navigation/RootNavigator.tsx"), JSON.stringify(endpointFiles));
    assert.ok(
      !endpointFiles.includes("src/screens/UnrelatedConsumer.ts"),
      JSON.stringify(endpointContext.relevantFiles)
    );
    const dispatchExcerpt = endpointContext.excerpts.find(
      (e) => e.relativePath === "src/navigation/RootNavigator.tsx" && e.text.includes("dispatch(getVersionThunk())")
    );
    if (!dispatchExcerpt?.evidenceProvenance) {
      const dispatchEvidence = endpointContext.excerpts
        .filter((e) => e.relativePath === "src/navigation/RootNavigator.tsx")
        .map((e) => ({
          excerptId: e.excerptId,
          startLine: e.startLine,
          endLine: e.endLine,
          associatedSymbolIds: e.associatedSymbolIds,
          evidenceProvenance: e.evidenceProvenance ?? null,
          containsDispatch: e.text.includes("dispatch(getVersionThunk())"),
        }));
      console.error(`\nREFERENCE_SITE_DIAGNOSTIC=${JSON.stringify(dispatchEvidence)}`);
    }
    assert.ok(dispatchExcerpt, JSON.stringify(endpointContext.excerpts));
    assert.equal(dispatchExcerpt.evidenceProvenance?.kind, "reference_site");
    assert.equal(dispatchExcerpt.evidenceProvenance?.edgeType, "dispatches_thunk");
    assert.ok(
      endpointContext.relationships.some(
        (e) =>
          e.edgeType === "dispatches_thunk" &&
          e.sourceSpecifier === "startAppSequence -> getVersionThunk"
      ),
      JSON.stringify(endpointContext.relationships)
    );
    const endpointRuntimeIds = endpointContext.runtimeEvidence.items.map((i) => i.eventId);
    assert.equal(endpointRuntimeIds[0], "rel_version_stack_older", JSON.stringify(endpointRuntimeIds));
    assert.deepEqual(endpointContext.runtimeEvidence.items[0].sourceLocation, {
      projectId: pidA,
      relativePath: "src/axios/services/startServices.ts",
      line: 2,
      column: 33,
      functionName: "getVersion",
      resolution: "metro_symbolication",
      provenance: "runtime_correlated",
    });
    const runtimeNetworkCompact = await requestFixture(sec, port, "/runtime/network", { query: { projectId: pidA, method: "GET" } });
    assert.equal(runtimeNetworkCompact.status, 200, formatCliFailure(runtimeNetworkCompact));
    const compactVersionEvent = runtimeNetworkCompact.body.items.find(
      (item) => item.id === "rel_version_stack_older"
    );
    assert.equal(compactVersionEvent.sourceLocation.relativePath, "src/axios/services/startServices.ts");
    const excerptKeys = endpointContext.excerpts.map(
      (e) => `${e.relativePath}:${e.startLine}:${e.endLine}`
    );
    assert.equal(new Set(excerptKeys).size, excerptKeys.length, "Endpoint ContextPack must deduplicate excerpts");
    const endpointBenchmark = {
      wallMs: endpointWallMs,
      responseBytes: Buffer.byteLength(resEndpoint.raw),
      estimatedTokens: resEndpoint.body.contextPack.estimatedTokenCount,
      relevantFiles: endpointFiles.length,
      irrelevantFiles: endpointFiles.filter((p) => p === "src/screens/UnrelatedConsumer.ts").length,
      sourceExcerpts: endpointContext.excerpts.length,
      duplicateExcerpts: excerptKeys.length - new Set(excerptKeys).size,
    };
    console.log("OK");

    process.stdout.write("J. Testing broad shared-module importer discovery... ");
    const resBroadModule = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Find all modules importing this service.", focusPaths: ["src/axios/services/startServices.ts"], maxTokens: 4000 } });
    assert.equal(resBroadModule.status, 200, formatCliFailure(resBroadModule));
    const broadFiles = resBroadModule.body.contextPack.relevantFiles.map((f) => f.relativePath);
    assert.ok(broadFiles.includes("src/state/startThunk.ts"), JSON.stringify(broadFiles));
    assert.ok(broadFiles.includes("src/screens/UnrelatedConsumer.ts"), JSON.stringify(broadFiles));
    console.log("OK");

    const invoiceEndpointFile = await core.getFileByPath(projInvoice, "src/axios/endpoints/invoice.ts");
    const invoiceServiceFile = await core.getFileByPath(projInvoice, "src/axios/services/invoiceService.ts");
    const invoiceEndpointSymbols = await core.getSymbolsByFileId(projInvoice, invoiceEndpointFile.fileId, { limit: 50 });
    const endpointContainer = invoiceEndpointSymbols.find((symbol) => symbol.name === "invoiceEndpoints");
    const getEndpointProperty = invoiceEndpointSymbols.find((symbol) => symbol.name === "getInvoice" && symbol.kind === "property");
    const putEndpointProperty = invoiceEndpointSymbols.find((symbol) => symbol.name === "putInvoice" && symbol.kind === "property");
    assert.ok(endpointContainer && getEndpointProperty && putEndpointProperty);
    assert.equal(getEndpointProperty.parentSymbolId, endpointContainer.symbolId);
    assert.equal(putEndpointProperty.parentSymbolId, endpointContainer.symbolId);
    assert.notEqual(getEndpointProperty.symbolId, putEndpointProperty.symbolId);

    const invoiceOutgoingRefs = await core.queryOutgoingReferences(projInvoice, invoiceServiceFile.fileId, { limit: 50 });
    const getEndpointRef = invoiceOutgoingRefs.find(
      (ref) => ref.fromSymbolName === "getInvoice" && ref.sourceName === "getInvoice" && ref.qualifierName === "endpointMap"
    );
    const putEndpointRef = invoiceOutgoingRefs.find(
      (ref) => ref.fromSymbolName === "putInvoice" && ref.sourceName === "putInvoice" && ref.qualifierName === "endpointMap"
    );
    assert.equal(getEndpointRef?.resolutionStatus, "resolved");
    assert.equal(getEndpointRef?.targetSymbolId, getEndpointProperty.symbolId);
    assert.equal(getEndpointRef?.resolutionReason, "resolved_object_property");
    assert.equal(putEndpointRef?.resolutionStatus, "resolved");
    assert.equal(putEndpointRef?.targetSymbolId, putEndpointProperty.symbolId);
    assert.equal(putEndpointRef?.resolutionReason, "resolved_object_property");
    assert.equal(
      invoiceOutgoingRefs.some((ref) => ref.fromSymbolName === "dynamicInvoiceEndpoint" && ref.resolutionStatus === "resolved"),
      false
    );

    process.stdout.write("I. Testing bounded multi-target endpoint evidence and coverage... ");
    const invoiceTask =
      "Investigate the GET and PUT operations associated with /api/invoice/invoice/:id/. Identify their source functions, URL construction, parameters, callers, and differences.";
    const invoiceCompact = await requestFixture(sec, port, "/context", { body: { projectId: pidInvoice, query: invoiceTask, maxTokens: 4000 } });
    assert.equal(invoiceCompact.status, 200, formatCliFailure(invoiceCompact));
    const invoiceContext = invoiceCompact.body.contextPack;
    const invoiceCoverage = invoiceContext.evidenceCoverage;
    assert.deepEqual(invoiceCoverage.targets.map((target) => target.method), ["GET", "PUT"]);
    assert.deepEqual(invoiceCoverage.targets.map((target) => target.symbolName), ["getInvoice", "putInvoice"]);
    assert.ok(invoiceCoverage.targets.every((target) => target.definition === "verified"), JSON.stringify(invoiceCoverage));
    assert.ok(invoiceCoverage.targets.every((target) => target.methodEvidence === "verified"), JSON.stringify(invoiceCoverage));
    assert.ok(invoiceCoverage.targets.every((target) => target.endpoint === "verified"), JSON.stringify(invoiceCoverage));
    assert.ok(invoiceCoverage.targets.every((target) => target.facets.directCallers.enumeration.status === "exhausted"));
    assert.ok(invoiceCoverage.targets.every((target) => target.facets.directCallers.verification.verifiedCount > 0));
    assert.ok(invoiceCoverage.targets.every((target) => target.facets.directCallers.scope.runtimeCompleteness === "not_inferred"));
    assert.ok(invoiceCoverage.targets.every((target) => target.facets.directCallers.selection.status === "complete"), JSON.stringify(invoiceCoverage.targets.map((target) => ({symbolId:target.symbolId,directCallers:target.facets.directCallers}))));
    assert.ok(invoiceContext.excerpts.some((excerpt) => excerpt.text.includes("smartAxios.get")));
    assert.ok(invoiceContext.excerpts.some((excerpt) => excerpt.text.includes("smartAxios.put")));
    const hasGetCallerExcerpt = invoiceContext.excerpts.some((excerpt) => excerpt.text.includes("getInvoiceThunk(id)"));
    const hasPutCallerExcerpt = invoiceContext.excerpts.some((excerpt) => excerpt.text.includes("putInvoice(id, { amount })"));
    if (!hasGetCallerExcerpt || !hasPutCallerExcerpt) {
      const budgetSelection = invoiceCompact.body.contextPack.budgetSelection;
      assert.equal(budgetSelection?.status, "partial");
      assert.ok(budgetSelection?.omittedCount > 0);
      assert.equal(budgetSelection?.omissionReason, "serialized_budget");
    }
    assert.ok(
      invoiceContext.relationships.some((edge) => edge.edgeType === "calls_symbol" && edge.sourceSpecifier === "saveInvoice -> putInvoice"),
      JSON.stringify(invoiceContext.relationships)
    );

    const invoiceFullResponse = await fetch(`http://127.0.0.1:${port}${LOCAL_API_PREFIX}/context`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sec.token}`,
        "Content-Type": "application/json",
        "X-CodeTraxis-Client": "codetraxis-cli",
      },
      body: JSON.stringify({ projectId: pidInvoice, query: invoiceTask, maxTokens: 4000 }),
    });
    assert.equal(invoiceFullResponse.status, 200);
    const invoiceFull = (await invoiceFullResponse.json()).contextPack;
    assert.deepEqual(invoiceFull.evidenceCoverage, invoiceCoverage);
    const referenceExcerpt = invoiceFull.excerpts.find(
      (excerpt) => excerpt.evidenceProvenance?.kind === "reference_site" && excerpt.text.includes("putInvoice")
    );
    assert.ok(referenceExcerpt?.evidenceProvenance?.referenceId);
    assert.ok(referenceExcerpt?.associatedSymbolIds?.length >= 2);
    assert.equal(invoiceContext.suggestedNextQuery, undefined);
    console.log("OK");

    // I. Stable symbol IDs work directly; ambiguous names fail closed with candidates.
    process.stdout.write("I. Testing graph symbol-id contract and ambiguous-name safety... ");
    const dupFind = await requestFixture(sec, port, "/symbols/find", { body: { query: "duplicateAction", exact: true, projectId: pidA } });
    assert.equal(dupFind.status, 200, formatCliFailure(dupFind));
    const duplicateSymbols = dupFind.body.matches;
    assert.equal(duplicateSymbols.length, 2);

    const ambiguousGraph = await requestFixture(sec, port, "/graph/neighbors", { body: { symbol: "duplicateAction", projectId: pidA } });
    assert.equal(ambiguousGraph.status, 400, ambiguousGraph.raw);
    assert.equal(ambiguousGraph.body.error.code, "INVALID_INPUT");
    assert.equal(ambiguousGraph.body.error.details.candidates.length, 2);

    const chosen = duplicateSymbols.find((s) => s.relativePath === "src/a/duplicate.ts");
    assert.ok(chosen?.symbolId);
    const byId = await requestFixture(sec, port, "/graph/neighbors", { body: { nodeId: chosen.symbolId, projectId: pidA } });
    assert.equal(byId.status, 200, formatCliFailure(byId));
    assert.equal(byId.body.rootNodeId, `sym:${chosen.symbolId}`);
    assert.equal(byId.body.symbol.symbolId, chosen.symbolId);

    const byNameAndPath = await requestFixture(sec, port, "/graph/neighbors", { body: { symbol: "duplicateAction", relativePath: "src/b/duplicate.ts", projectId: pidA } });
    assert.equal(byNameAndPath.status, 200, formatCliFailure(byNameAndPath));
    assert.equal(byNameAndPath.body.symbol.relativePath, "src/b/duplicate.ts");
    console.log("OK");

    // B, C, D. Runtime Enabled + Relevance + Privacy
    process.stdout.write("B-D. Testing --include-runtime selection, relevance, ordering & privacy... ");
    const tRt0 = performance.now();
    const resRt = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Why does authentication fail after login?", includeRuntime: true, maxTokens: 4000 } });
    const rtMs = Number((performance.now() - tRt0).toFixed(2));
    assert.equal(resRt.status, 200, formatCliFailure(resRt));

    // Static relevantFiles & excerpts preserved identically
    assert.deepEqual(
      resRt.body.contextPack.relevantFiles.map((f) => f.relativePath),
      staticFiles
    );
    assert.deepEqual(
      resRt.body.contextPack.excerpts.map((e) => e.relativePath),
      staticExcerpts
    );

    const rtEv = resRt.body.contextPack.runtimeEvidence;
    assert.ok(rtEv && rtEv.enabled === true);
    const ids = rtEv.items.map((i) => i.eventId);
    assert.ok(ids.includes("rel_auth_500"), "Expected relevant auth 500");
    assert.ok(ids.includes("rel_auth_err"), "Expected relevant auth uncaught error");
    assert.ok(ids.includes("rel_auth_warn"), "Expected relevant auth warning");
    assert.ok(!ids.includes("irrel_billing_500"), "Irrelevant billing 500 must be excluded");
    assert.ok(!ids.includes("irrel_chart_err"), `Irrelevant chart console.error must be excluded: ${JSON.stringify(rtEv.items)}`);
    assert.ok(!ids.includes("irrel_health_200"), "Noisy 200 OK polling must be excluded");
    assert.ok(!ids.includes("projB_auth_500"), "Project B event must never leak");
    assert.ok(rtEv.items.every((i) => i.provenance === "runtime_observed"));

    // Privacy: zero headers, zero bodies, zero leaked secrets
    for (const item of rtEv.items) {
      assert.equal("requestHeaders" in item, false);
      assert.equal("responseHeaders" in item, false);
      assert.equal("requestBodyPreview" in item, false);
      assert.equal("responseBodyPreview" in item, false);
    }
    const rtJson = JSON.stringify(rtEv);
    for (const secret of ["secret_query_tok", "secret_hdr_jwt", "secret_cookie", "secret_body_password", "secret_body_leak", "secret_err_tok", "secret_pw", "secret_k"]) {
      assert.ok(!rtJson.includes(secret), `Secret leaked in ContextPack runtimeEvidence: ${secret}`);
    }
    console.log("OK");

    // E. Budget protection (small maxTokens & 15% cap)
    process.stdout.write("E. Testing token budget protection (15% cap & residual budget)... ");
    const resSmall = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Why does authentication fail after login?", maxTokens: 450, includeRuntime: true } });
    assert.equal(resSmall.status, 429, formatCliFailure(resSmall));
    assert.equal(resSmall.body.error.code, "BUDGET_EXCEEDED");
    assert.equal(resSmall.body.error.details.reason, "context_budget_too_small");
    assert.ok(resSmall.body.error.details.minimumTokens > 450);
    assert.ok(rtEv.estimatedTokens <= Math.floor(4000 * 0.15), `Budget ${rtEv.estimatedTokens} > 600`);
    console.log("OK");

    // F. Stream isolation
    process.stdout.write("F. Testing --stream-id filtering in context build... ");
    const resStream = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Why does authentication fail after login?", includeRuntime: true, runtimeStreamId: "stream_auth", maxTokens: 4000 } });
    assert.equal(resStream.status, 200, formatCliFailure(resStream));
    const streamIds = resStream.body.contextPack.runtimeEvidence.items.map((i) => i.eventId);
    assert.ok(streamIds.includes("rel_auth_500"));
    assert.ok(!streamIds.includes("rel_auth_warn"), "stream_other event must be excluded when filtering by stream_auth");
    console.log("OK");

    // G. Hyphenated URL segments must match naturally tokenized task terms.
    process.stdout.write("G. Testing hyphenated endpoint relevance matching... ");
    const resHyphen = await requestFixture(sec, port, "/context", { body: { projectId: pidA, query: "Investigate halper message unread count request", includeRuntime: true, maxTokens: 4000 } });
    assert.equal(resHyphen.status, 200, formatCliFailure(resHyphen));
    const hyphenIds = resHyphen.body.contextPack.runtimeEvidence.items.map((i) => i.eventId);
    assert.ok(
      hyphenIds.includes("rel_hyphenated_success"),
      `Expected hyphenated endpoint match, got: ${JSON.stringify(hyphenIds)}`
    );
    console.log("OK");

    console.log(
      JSON.stringify(
        {
          evaluation: {
            staticOnlyMs: staticMs,
            withRuntimeMs: rtMs,
            staticRelevantFiles: staticFiles.length,
            runtimeSelectedCount: rtEv.selectedCount,
            runtimeOmittedCount: rtEv.omittedCount,
            runtimeEstimatedTokens: rtEv.estimatedTokens,
            runtimeBudgetTokens: rtEv.budgetTokens,
            endpointBenchmark,
          },
        },
        null,
        2
      )
    );
    console.log("\nALL PHASE 2 RUNTIME-AWARE CONTEXTPACK TESTS PASSED!");
  } finally {
    await cleanup();
  }
}

let currentPhase = "init";
const watchdog = setTimeout(() => {
  const resources =
    typeof process.getActiveResourcesInfo === "function"
      ? process.getActiveResourcesInfo()
      : [];
  console.error(`[WATCHDOG TIMEOUT] phase='${currentPhase}', resources=${JSON.stringify(resources)}`);
  process.exit(1);
}, 30_000);
watchdog.unref?.();

try {
  currentPhase = "run";
  await run();
  currentPhase = "done";
} finally {
  clearTimeout(watchdog);
}
