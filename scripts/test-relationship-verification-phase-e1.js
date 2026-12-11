#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase E.1: Relationship Resolution and Verification Regression Suite
 *
 * Tests all required invariants:
 * 1. Relevant relationship located beyond the first 6 candidates.
 * 2. High-degree files with paginated outgoing references (> 256 refs).
 * 3. Variable-bound callables, thunks, and factories vs non-callable variables and IIFEs
 *    (plus enclosing-owner attribution inside `const localVar = ...` initializers).
 * 4. Duplicate symbol names across files.
 * 5. Ambiguous and unresolved references never promoted to verified status.
 * 6. Two-hop verified paths (UI -> thunk -> service) with exact intermediate identity.
 * 7. Source changes (SOURCE_SNAPSHOT_CHANGED) and stale revisions (PROJECT_INDEX_NOT_READY).
 */

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const serverDist = process.env.CODETRAXIS_SERVER_DIST
  ? path.resolve(process.env.CODETRAXIS_SERVER_DIST)
  : path.resolve(__dirname, "../server/dist");

const { ProjectLifecycleController } = require(path.join(serverDist, "utils/indexer/projectLifecycle"));
const { ProjectQueryService } = require(path.join(serverDist, "skills/projectQueryService"));
const { verifyRelationshipSites } = require(path.join(serverDist, "utils/indexer/knowledge/relationshipVerification"));
const { ContextSourceReadCache } = require(path.join(serverDist, "utils/indexer/knowledge/sourceExcerptReader"));
const core = require(path.join(serverDist, "native/codetraxisCore"));

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function testBeyondSixAndVariableCallablesAndTwoHopAndFreshness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase-e1-core-"));
  const project = path.join(tmp, "app");
  const dataDir = path.join(tmp, "db");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });

  const files = {
    "src/vault.ts": [
      'export async function persistOrder(orderId: string) {',
      '  return { persisted: true, orderId };',
      '}',
    ].join("\n") + "\n",
    "src/decoy.ts": [
      'export async function persistOrder(orderId: string) {',
      '  return { decoy: true, orderId };',
      '}',
    ].join("\n") + "\n",
    "src/service.ts": [
      'import { persistOrder } from "./vault";',
      'export async function submitOrderRequest(orderId: string) {',
      '  const saved = await persistOrder(orderId);',
      '  return saved;',
      '}',
    ].join("\n") + "\n",
    "src/barrel.ts": 'export { debounce } from "lodash";',
    "src/ambiguous.ts": 'export * from "lodash"; export * from "unrelated-fixture-package";',
    "src/thunk.ts": [
      'import { submitOrderRequest } from "./service";',
      'import { createAsyncThunk } from "@reduxjs/toolkit";',
      'import { debounce as schedule } from "lodash";',
      'import { debounce } from "unrelated-fixture-package";',
      'import { debounce as barrel } from "./barrel";',
      'import { debounce as ambiguous } from "./ambiguous";',
      'export const barrelSubmit = barrel(async (id: string) => submitOrderRequest(id));',
      'export const ambiguousSubmit = ambiguous(async (id: string) => submitOrderRequest(id));',
      'export const unrelatedSubmit = debounce(async (id: string) => submitOrderRequest(id));',
      'function memo<T>(fn: (arg: T) => Promise<unknown>) { return fn; }',
      'export const localLookalike = memo(async (orderId: string) => submitOrderRequest(orderId));',
      'function arbitraryFactory<T>(fn: (arg: T) => Promise<unknown>) { return { fn }; }',
      'declare const eventBus: { on(ev: string, fn: () => unknown): unknown };',
      'export const sendOrderThunk = createAsyncThunk("orders/send", async (orderId: string) => {',
      '  const response = await submitOrderRequest(orderId);',
      '  return response;',
      '});',
      'export const debouncedSubmit = schedule(async (orderId: string) => {',
      '  const res = await submitOrderRequest(orderId);',
      '  return res;',
      '}, 50);',
      'export const arbitraryWrapped = arbitraryFactory(async (orderId: string) => {',
      '  return submitOrderRequest(orderId);',
      '});',
      'export const busSubscription = eventBus.on("submit", () => submitOrderRequest("evt"));',
      'export const eagerOrderResult = submitOrderRequest("eager");',
      'export const iifeOrderResult = (() => submitOrderRequest("iife"))();',
    ].join("\n") + "\n",
    "src/selectors.ts": [
      'export function getOrderSummary(state: { order: string }) { return state.order; }',
    ].join("\n") + "\n",
    "src/screen.tsx": [
      'import { sendOrderThunk } from "./thunk";',
      'import { getOrderSummary } from "./selectors";',
      'declare function useSelector<T>(fn: (s: { order: string }) => T): T;',
      'declare function dispatch(action: unknown): void;',
      'declare const unknownExternal: { doUnresolved(): void };',
      'export function OrderCheckoutScreen() {',
      '  const summary = useSelector((state) => getOrderSummary(state));',
      '  const onSubmitOrder = () => {',
      '    dispatch(sendOrderThunk(summary));',
      '    unknownExternal.doUnresolved();',
      '  };',
      '  return onSubmitOrder;',
      '}',
    ].join("\n") + "\n",
    "src/noise.ts": [
      ...Array.from({ length: 10 }, (_, i) => `export function noiseLeaf${i}() { return ${i}; }`),
      `export function noiseCaller() { return [${Array.from({ length: 10 }, (_, i) => `noiseLeaf${i}()`).join(", ")}]; }`,
    ].join("\n") + "\n",
  };

  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(project, rel), content);
  }

  const controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);

    const root = handle.canonicalRoot;
    const serviceFile = await core.getFileByPath(root, "src/service.ts");
    const thunkFile = await core.getFileByPath(root, "src/thunk.ts");
    const screenFile = await core.getFileByPath(root, "src/screen.tsx");
    const noiseFile = await core.getFileByPath(root, "src/noise.ts");
    assert.ok(serviceFile && thunkFile && screenFile && noiseFile);

    // 1. Enclosing-owner check: local `const response`/`const saved`/`const summary` must NOT hijack `fromSymbolName`
    const thunkRefs = await core.queryOutgoingReferences(root, thunkFile.fileId, { resolvedOnly: true, limit: 50 });
    const thunkCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "sendOrderThunk"
    );
    assert.ok(thunkCallRef, `Expected sendOrderThunk -> submitOrderRequest, got: ${JSON.stringify(thunkRefs.map(r => [r.fromSymbolName, r.refKind, r.targetSymbolName, r.line]))}`);
    assert.ok(!thunkRefs.some((r) => r.fromSymbolName === "response" || r.fromSymbolName === "res"), "Local data variables must not hijack fromSymbolName");

    const wrappedCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "debouncedSubmit"
    );
    assert.ok(wrappedCallRef, "Expected supported HOF variable-bound callable debouncedSubmit -> submitOrderRequest");
    const unrelated = thunkRefs.find(r => r.fromSymbolName === "unrelatedSubmit" && r.targetSymbolName === "submitOrderRequest");
    assert.ok(unrelated);
    const indirect = ["barrelSubmit","ambiguousSubmit"].map(name => {
      const ref = thunkRefs.find(r => r.fromSymbolName === name && r.targetSymbolName === "submitOrderRequest");
      assert.ok(ref);
      return ref;
    });

    const arbitraryCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "arbitraryWrapped"
    );
    assert.ok(arbitraryCallRef, "Expected arbitraryFactory reference record to exist in index");

    const busCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "busSubscription"
    );
    assert.ok(busCallRef, "Expected eventBus.on reference record to exist in index");

    const lookalikeCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "localLookalike"
    );
    assert.ok(lookalikeCallRef, "Expected locally-declared memo lookalike reference record to exist in index");

    const eagerCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "eagerOrderResult"
    );
    assert.ok(eagerCallRef, "Expected top-level eagerOrderResult reference record to exist in index");

    const iifeCallRef = thunkRefs.find(
      (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "submitOrderRequest" && r.fromSymbolName === "iifeOrderResult"
    );
    assert.ok(iifeCallRef, "Expected top-level iifeOrderResult reference record to exist in index");

    const serviceRefs = await core.queryOutgoingReferences(root, serviceFile.fileId, { resolvedOnly: true, limit: 50 });
    const persistRef = serviceRefs.find(
      (r) => r.fromSymbolName === "submitOrderRequest" && r.refKind === "calls_symbol" && r.targetSymbolName === "persistOrder"
    );
    assert.ok(persistRef, "Expected submitOrderRequest -> persistOrder (not hijacked by local `saved`)");

    const screenRefs = await core.queryOutgoingReferences(root, screenFile.fileId, { resolvedOnly: true, limit: 50 });
    const selectorRef = screenRefs.find(
      (r) => r.fromSymbolName === "OrderCheckoutScreen" && r.refKind === "calls_symbol" && r.targetSymbolName === "getOrderSummary"
    );
    assert.ok(selectorRef, "Expected OrderCheckoutScreen -> getOrderSummary (not hijacked by local `summary`)");

    const dispatchRef = screenRefs.find(
      (r) => r.fromSymbolName === "onSubmitOrder" && r.refKind === "dispatches_thunk" && r.targetSymbolName === "sendOrderThunk"
    );
    assert.ok(dispatchRef, "Expected onSubmitOrder --dispatches_thunk--> sendOrderThunk");

    // 2. Direct verification tests: >6 competing noise edges, variable callables vs non-callables, ambiguous/unresolved
    const noiseRefs = await core.queryOutgoingReferences(root, noiseFile.fileId, { resolvedOnly: true, limit: 50 });
    const noiseEdges = noiseRefs.slice(0, 10).map((r, idx) => ({
      edgeId: `noise:${idx}`,
      fromNodeId: `sym:${r.fromSymbolId}`,
      toNodeId: `sym:${r.targetSymbolId}`,
      edgeType: r.refKind,
      sourceRecordId: r.referenceId,
      resolutionStatus: "resolved",
    }));
    assert.equal(noiseEdges.length, 10, "Need 10 competing edges ahead of target edges");

    const toEdge = (ref, id, status = "resolved") => ({
      edgeId: id,
      fromNodeId: `sym:${ref.fromSymbolId}`,
      toNodeId: `sym:${ref.targetSymbolId}`,
      edgeType: ref.refKind,
      sourceRecordId: ref.referenceId,
      resolutionStatus: status,
    });

    const targetEdges = [
      toEdge(dispatchRef, "edge:dispatch"),
      toEdge(thunkCallRef, "edge:thunk-call"),
      toEdge(wrappedCallRef, "edge:hof-call"),
      toEdge(unrelated, "edge:wrong-package"),
      ...indirect.map(ref=>toEdge(ref,"edge:"+ref.fromSymbolName)),
      toEdge(persistRef, "edge:persist-call"),
      toEdge(arbitraryCallRef, "edge:arbitrary-factory"),
      toEdge(busCallRef, "edge:event-bus-callback"),
      toEdge(lookalikeCallRef, "edge:local-lookalike-wrapper"),
      toEdge(eagerCallRef, "edge:eager-noncallable"),
      toEdge(iifeCallRef, "edge:iife-noncallable"),
      // Synthetic ambiguous and unresolved edges must NEVER be promoted
      toEdge(thunkCallRef, "edge:ambiguous", "ambiguous"),
      {
        edgeId: "edge:unresolved",
        fromNodeId: `sym:${dispatchRef.fromSymbolId}`,
        toNodeId: null,
        edgeType: "calls_symbol",
        sourceRecordId: "nonexistent-ref",
        resolutionStatus: "unresolved",
      },
    ];

    // Put all 10 noise edges FIRST so every relevant edge sits beyond index 9 (> old `.slice(0, 6)` cap!)
    const allEdges = [...noiseEdges, ...targetEdges];
    const storageFacade = {
      getFileByPath: (rel) => core.getFileByPath(root, rel),
      getClassificationsByFileIds: (ids) => core.getClassificationsByFileIds(root, ids),
      getParseResultsByFileIds: (ids) => core.getParseResultsByFileIds(root, ids),
    };
    const cache = new ContextSourceReadCache();
    const relevantNodes = new Set([
      `sym:${dispatchRef.fromSymbolId}`,
      `sym:${thunkCallRef.fromSymbolId}`,
      `sym:${thunkCallRef.targetSymbolId}`,
      `sym:${persistRef.targetSymbolId}`,
      `sym:${wrappedCallRef.fromSymbolId}`,
    ]);
    await verifyRelationshipSites(root, storageFacade, cache, allEdges, 512 * 1024, undefined, {
      maxVerifiedCandidates: 16, // Cap below total edge count: only prioritized edges can win
      relevantNodeIds: relevantNodes,
      prioritySymbolIds: new Set([thunkCallRef.fromSymbolId, thunkCallRef.targetSymbolId]),
      requestedRelationships: ["flow_trace", "callers"],
    });
    await cache.verifyReusedSources();

    const byId = new Map(allEdges.map((e) => [e.edgeId, e]));
    // Relevant relationships beyond index 6 MUST be verified
    assert.ok(byId.get("edge:dispatch").verifiedSite, "onSubmitOrder -> sendOrderThunk (at index 10) must be verified");
    assert.ok(byId.get("edge:thunk-call").verifiedSite, "sendOrderThunk -> submitOrderRequest (at index 11) must be verified");
    assert.ok(byId.get("edge:hof-call").verifiedSite, "authWrappedSubmit -> submitOrderRequest (at index 12) must be verified");
    assert.equal(byId.get("edge:wrong-package").verifiedSite, undefined);
    for (const ref of indirect) assert.equal(byId.get("edge:"+ref.fromSymbolName).verifiedSite, undefined);
    assert.ok(byId.get("edge:persist-call").verifiedSite, "submitOrderRequest -> persistOrder (at index 13) must be verified");

    // Duplicate symbol names across files: must point strictly to src/vault.ts, NOT src/decoy.ts!
    const persistVerified = byId.get("edge:persist-call").verifiedSite;
    assert.equal(persistVerified.target.relativePath, "src/vault.ts");
    assert.equal(persistVerified.target.sourceFingerprint, sha256(files["src/vault.ts"]));
    assert.equal(persistVerified.source.relativePath, "src/service.ts");
    assert.equal(persistVerified.source.sourceFingerprint, sha256(files["src/service.ts"]));

    // Non-callable variables, arbitrary factory/registration callbacks, IIFEs, ambiguous, and unresolved MUST NEVER be promoted!
    assert.equal(byId.get("edge:arbitrary-factory").verifiedSite, undefined, "Arbitrary factory callback must NOT be verified for calls_symbol");
    assert.equal(byId.get("edge:local-lookalike-wrapper").verifiedSite, undefined, "Locally declared wrapper sharing a supported name must NOT verify (binding identity)");
    assert.equal(byId.get("edge:event-bus-callback").verifiedSite, undefined, "Event bus registration callback must NOT be verified for calls_symbol");
    assert.equal(byId.get("edge:eager-noncallable").verifiedSite, undefined, "Eager non-callable variable must NOT be verified for calls_symbol");
    assert.equal(byId.get("edge:iife-noncallable").verifiedSite, undefined, "IIFE variable must NOT be verified for calls_symbol");
    assert.equal(byId.get("edge:ambiguous").verifiedSite, undefined, "Ambiguous relationship must NEVER be verified");
    assert.equal(byId.get("edge:unresolved").verifiedSite, undefined, "Unresolved relationship must NEVER be verified");

    // Two-hop verified chain check: onSubmitOrder -> sendOrderThunk -> submitOrderRequest -> persistOrder
    const hop1 = byId.get("edge:dispatch").verifiedSite;
    const hop2 = byId.get("edge:thunk-call").verifiedSite;
    const hop3 = byId.get("edge:persist-call").verifiedSite;
    assert.equal(hop1.target.relativePath, hop2.source.relativePath);
    assert.equal(hop1.target.name, hop2.source.name);
    assert.equal(hop1.target.sourceFingerprint, hop2.source.sourceFingerprint);
    assert.equal(hop2.target.relativePath, hop3.source.relativePath);
    assert.equal(hop2.target.name, hop3.source.name);

    // 3. End-to-end ContextPack (page 1 + continuation) & Navigate two-hop verification + freshness/stale revision
    const queryService = new ProjectQueryService(controller);
    const query = "Trace OrderCheckoutScreen onSubmitOrder through sendOrderThunk and submitOrderRequest to persistOrder";
    const ctxResp = await queryService.buildContext({ query, maxTokens: 4000 });
    const projectId = ctxResp.project.projectId;
    const allCtxRels = [...(ctxResp.contextPack.relationships || [])];
    const firstCursor = ctxResp.contextPack.continuation?.cursor;
    assert.ok(firstCursor, "Expected continuation cursor for pagination & freshness check");
    let cursor = firstCursor;
    while (cursor) {
      const page = await queryService.continueEvidence({ projectId, cursor, maxTokens: 4000 });
      for (const row of page.evidence) {
        if (row.kind === "relationship") allCtxRels.push(row.item);
      }
      cursor = page.nextCursor;
    }
    const verifiedRels = allCtxRels.filter((r) => Boolean(r.verifiedSite));
    const verifiedTriples = verifiedRels.map((r) => `${r.verifiedSite.source.name}:${r.edgeType}:${r.verifiedSite.target.name}`);
    assert.ok(verifiedTriples.includes("onSubmitOrder:dispatches_thunk:sendOrderThunk"), `Missing hop 1: ${JSON.stringify(verifiedTriples)}`);
    assert.ok(verifiedTriples.includes("sendOrderThunk:calls_symbol:submitOrderRequest"), `Missing hop 2: ${JSON.stringify(verifiedTriples)}`);
    assert.ok(verifiedTriples.includes("submitOrderRequest:calls_symbol:persistOrder"), `Missing hop 3: ${JSON.stringify(verifiedTriples)}`);
    assert.ok(
      !verifiedRels.some((r) => r.verifiedSite.source.name === "eagerOrderResult" || r.verifiedSite.source.name === "iifeOrderResult"),
      "Non-callable variable edges must never appear verified in ContextPack"
    );

    // Navigate page 1 also carries verified two-hop chain
    const navResp = await queryService.navigate({ query, maxTokens: 4000 });
    const navVerified = (navResp.navigation.relationships || []).filter((r) => Boolean(r.verifiedSite));
    const navTriples = navVerified.map((r) => `${r.verifiedSite.source.name}:${r.edgeType}:${r.verifiedSite.target.name}`);
    assert.ok(navTriples.includes("onSubmitOrder:dispatches_thunk:sendOrderThunk"), `Navigate missing hop 1: ${JSON.stringify(navTriples)}`);
    assert.ok(navTriples.includes("sendOrderThunk:calls_symbol:submitOrderRequest"), `Navigate missing hop 2: ${JSON.stringify(navTriples)}`);
    assert.ok(navTriples.includes("submitOrderRequest:calls_symbol:persistOrder"), `Navigate missing hop 3: ${JSON.stringify(navTriples)}`);

    // Source modification without reindexing -> SOURCE_SNAPSHOT_CHANGED
    const modifiedService = files["src/service.ts"].replace("return saved;", "return { ...saved, v: 2 };");
    fs.writeFileSync(path.join(project, "src/service.ts"), modifiedService);
    await assert.rejects(
      () => queryService.buildContext({ projectId, query, maxTokens: 4000 }),
      (err) => err?.code === "SOURCE_SNAPSHOT_CHANGED"
    );

    // Re-index -> stale continuation cursor rejects with PROJECT_INDEX_NOT_READY, fresh query succeeds with new fingerprint
    await controller.pipelineManager.invalidateFromChange(root, [{ kind: "change", path: "src/service.ts" }]);
    await controller.pipelineManager.waitForProjectIdle(root, 30000);
    await assert.rejects(
      () => queryService.continueEvidence({ projectId, cursor: firstCursor, maxTokens: 4000 }),
      (err) => err?.code === "PROJECT_INDEX_NOT_READY"
    );

    const refreshed = await queryService.navigate({ projectId, query, maxTokens: 4000 });
    const refreshedEdge = (refreshed.navigation.relationships || []).find(
      (r) => r.verifiedSite?.source?.name === "sendOrderThunk" && r.verifiedSite?.target?.name === "submitOrderRequest"
    );
    assert.ok(refreshedEdge, "Expected verified thunk -> service edge after reindex");
    assert.equal(refreshedEdge.verifiedSite.target.sourceFingerprint, sha256(modifiedService));

    console.log("[PASS] 1. >6 candidate prioritization, variable callables vs non-callables/IIFEs, duplicate names, ambiguous/unresolved, two-hop verified paths, freshness & stale revision");
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function testHighDegreePaginatedReferenceVerification() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase-e1-highdeg-"));
  const project = path.join(tmp, "app");
  const dataDir = path.join(tmp, "db");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });

  const count = 300; // > 256 (page size) and > 128 (old unpaginated cutoff!)
  const names = Array.from({ length: count }, (_, i) => `leafFn${String(i).padStart(3, "0")}`);
  fs.writeFileSync(
    path.join(project, "src/leaves.ts"),
    names.map((n) => `export function ${n}() { return ${JSON.stringify(n)}; }`).join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(project, "src/hub.ts"),
    `import { ${names.join(", ")} } from "./leaves";\n` +
      `export function callHub() {\n` +
      names.map((n) => `  ${n}();`).join("\n") +
      `\n}\n`
  );

  const controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);

    const root = handle.canonicalRoot;
    const hubFile = await core.getFileByPath(root, "src/hub.ts");
    assert.ok(hubFile);

    // Fetch page 2 (offset 256) to grab the last reference `leafFn299`
    const page2 = await core.queryOutgoingReferences(root, hubFile.fileId, {
      resolvedOnly: true,
      minConfidenceTier: "proven",
      offset: 256,
      limit: 256,
    });
    const tailRef = page2.find((r) => r.targetSymbolName === "leafFn299" && r.refKind === "calls_symbol");
    assert.ok(tailRef, "Expected leafFn299 reference on page 2 (index >= 256)");

    const edges = [
      {
        edgeId: "edge:tail-299",
        fromNodeId: `sym:${tailRef.fromSymbolId}`,
        toNodeId: `sym:${tailRef.targetSymbolId}`,
        edgeType: tailRef.refKind,
        sourceRecordId: tailRef.referenceId,
        resolutionStatus: "resolved",
      },
    ];
    const storageFacade = {
      getFileByPath: (rel) => core.getFileByPath(root, rel),
      getClassificationsByFileIds: (ids) => core.getClassificationsByFileIds(root, ids),
      getParseResultsByFileIds: (ids) => core.getParseResultsByFileIds(root, ids),
    };
    const cache = new ContextSourceReadCache();
    await verifyRelationshipSites(root, storageFacade, cache, edges, 512 * 1024);
    await cache.verifyReusedSources();

    assert.ok(edges[0].verifiedSite, "Reference beyond offset 256 must be verified via bounded pagination");
    assert.equal(edges[0].verifiedSite.source.name, "callHub");
    assert.equal(edges[0].verifiedSite.target.name, "leafFn299");
    assert.equal(edges[0].verifiedSite.target.relativePath, "src/leaves.ts");

    console.log("[PASS] 2. High-degree file (300 outgoing refs) paginated reference verification beyond offset 256");
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  await testBeyondSixAndVariableCallablesAndTwoHopAndFreshness();
  await testHighDegreePaginatedReferenceVerification();
  console.log("PASS: Phase E.1 relationship resolution and verification regression suite passed");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
