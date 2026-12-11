#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase B: Unified Serialized Evidence Budget Regression Suite
 *
 * Verifies:
 * 1. Five historical 2000-token benchmark tasks at 1500, 2000, and 4000 tokens
 *    (full HTTP envelope budget compliance, verified evidence delivery, no false completeness).
 * 2. Oversized metadata (evidenceCoverage, taskPlan, relevantFiles, warnings, structuralSliceCoverage)
 *    compaction & deferral on ContextPack and Navigate.
 * 3. Multi-byte UTF-8 Unicode budget compliance.
 * 4. Overlapping source range deduplication while preserving distinct binding identities & provenance.
 * 5. Verified relationship & excerpt prioritization over unverified summaries.
 * 6. Revision-bound continuation pagination progress with zero duplicates, plus stale revision
 *    (PROJECT_INDEX_NOT_READY) and source fingerprint (SOURCE_SNAPSHOT_CHANGED) rejection.
 * 7. Explicit error when minimal useful response cannot fit (ContextBudgetTooSmallError / BUDGET_EXCEEDED).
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
const { ApproxCharTokenCounter } = require(path.join(serverDist, "utils/indexer/knowledge/tokenizer"));
const {
  selectBudgetedAgentEvidence,
  ContextBudgetTooSmallError,
} = require(path.join(serverDist, "utils/indexer/knowledge/budgetedEvidenceSelector"));
const { fitNavigationPage } = require(path.join(serverDist, "skills/navigationBudget"));
const core = require(path.join(serverDist, "native/codetraxisCore"));

const counter = new ApproxCharTokenCounter();

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function assertHeuristicBudgetCompliance(fullPayload, maxTokens, label) {
  const json = JSON.stringify(fullPayload);
  const utf8Bytes = Buffer.byteLength(json, "utf8");
  const estimatedTokens = counter.countTokens(json);
  assert.equal(estimatedTokens, Math.ceil(utf8Bytes / 4), `${label}: counter must equal ceil(utf8Bytes / 4)`);
  assert.ok(
    estimatedTokens <= maxTokens,
    `${label}: serialized response ${estimatedTokens} tokens (${utf8Bytes} bytes) exceeded budget ${maxTokens}`
  );
  return { utf8Bytes, estimatedTokens };
}

function evidenceIdentityKey(kind, item) {
  if (!item || typeof item !== "object") return null;
  if (kind === "excerpt" && item.excerptId) return `excerpt:${item.excerptId}`;
  if (kind === "relationship" && item.edgeId) return `relationship:${item.edgeId}`;
  if (kind === "unit" && item.unitId) return `unit:${item.unitId}`;
  if (kind === "citation" && item.citationId) return `citation:${item.citationId}`;
  if (kind === "graph" && item.evidenceId) return `graph:${item.evidenceId}`;
  if (kind === "structural" && item.referenceId) return `structural:${item.referenceId}`;
  if (kind === "framework" && item.evidenceId) return `framework:${item.evidenceId}`;
  return null;
}

async function testBenchmarkTasksAcrossBudgets() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phaseb-bench-"));
  const ws = path.join(tmp, "project");
  const dataDir = path.join(tmp, "data");
  copyDir(path.resolve(__dirname, "../eval/phase81/benchmark-workspace"), ws);
  fs.mkdirSync(dataDir, { recursive: true });

  const spec = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../eval/phase81/tasks-and-ground-truth.json"), "utf8")
  );
  const controller = new ProjectLifecycleController({ dataDir, watch: false });

  try {
    const handle = await controller.openProject(ws, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    const svc = controller.getKnowledgeService(handle.canonicalRoot);
    const queryService = new ProjectQueryService(controller);
    const projectId = handle.projectId;

    const summary = {};
    for (const budget of [1500, 2000, 4000]) {
      summary[budget] = [];
      for (const task of spec.tasks) {
        svc.clearCaches();
        const resp = await queryService.buildContext({ projectId, query: task.prompt, maxTokens: budget });
        const fullHttp = { apiVersion: 1, ...resp };
        const { utf8Bytes, estimatedTokens } = assertHeuristicBudgetCompliance(
          fullHttp,
          budget,
          `${task.id}@${budget}`
        );

        const cp = resp.contextPack;
        const packJson = JSON.stringify(cp);
        const packBytes = Buffer.byteLength(packJson, "utf8");
        const est = cp.agentVisiblePayloadEstimate;
        assert.equal(est.isExact, false, "Token estimator must be explicitly heuristic");
        assert.equal(est.estimator, "heuristic_utf8_bytes_div_4");
        assert.equal(est.withinRequestedTokenBudget, true);
        assert.equal(est.serializedBytes, packBytes);
        assert.equal(est.estimatedTokens, counter.countTokens(packJson));
        assert.equal(est.responseSerializedBytes, utf8Bytes);
        assert.equal(est.responseEstimatedTokens, estimatedTokens);
        assert.equal(est.includesResponseEnvelope, true);
        assert.ok(cp.estimatedTokenCount <= cp.tokenBudget);

        // Useful verified evidence delivered on every historical 2000-token task even at 1500 tokens!
        const verifiedExcerpts = (cp.excerpts || []).filter(
          (e) => !e.stale && typeof e.sourceFingerprint === "string" && e.sourceFingerprint.length > 0
        );
        assert.ok(
          verifiedExcerpts.length >= 1,
          `${task.id}@${budget}: expected >=1 verified excerpt, got ${verifiedExcerpts.length}`
        );
        for (const exc of verifiedExcerpts) {
          assert.ok(typeof exc.startLine === "number" && typeof exc.endLine === "number" && exc.endLine >= exc.startLine);
          assert.ok(typeof exc.relativePath === "string" && exc.relativePath.length > 0);
        }

        // Lifecycle accounting distinguishes discovered, verified, delivered, and deferred
        const bs = cp.budgetSelection;
        assert.ok(bs.discoveredCount >= bs.deliveredCount + bs.deferredCount);
        assert.ok(bs.verifiedCount >= bs.deliveredVerifiedCount);
        assert.ok(bs.deliveredVerifiedCount >= 1);
        assert.equal(bs.selectedCount, bs.deliveredCount);
        assert.equal(bs.omittedCount, bs.deferredCount);
        if (bs.deferredCount > 0 || (bs.upstreamOmittedCount ?? 0) > 0) {
          assert.equal(bs.status, "partial", `${task.id}@${budget}: must not falsely claim complete`);
          assert.equal(cp.truncationMetadata.truncated, true);
          assert.ok(cp.continuation?.cursor, `${task.id}@${budget}: must provide continuation cursor`);
        }

        // Navigate endpoint also obeys budget with honest unknown completeness
        const navResp = await queryService.navigate({ projectId, query: task.prompt, maxTokens: budget });
        assertHeuristicBudgetCompliance({ apiVersion: 1, ...navResp }, budget, `navigate:${task.id}@${budget}`);
        assert.equal(navResp.navigation.coverage.complete, "unknown");

        summary[budget].push({
          taskId: task.id,
          fullTokens: estimatedTokens,
          excerpts: verifiedExcerpts.length,
          relationships: (cp.relationships || []).length,
          verifiedRels: (cp.relationships || []).filter((r) => Boolean(r.verifiedSite)).length,
          delivered: bs.deliveredCount,
          deferred: bs.deferredCount,
        });
      }
    }

    // Verify 400-token budget fails explicitly when minimal useful response cannot fit
    await assert.rejects(
      () => queryService.buildContext({ projectId, query: spec.tasks[0].prompt, maxTokens: 400 }),
      (err) => err?.code === "BUDGET_EXCEEDED" && err?.details?.reason === "context_budget_too_small"
    );

    console.log("[PASS] 1. Five historical 2000-token benchmark tasks pass at 1500, 2000, and 4000 tokens");
    return summary;
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function testOversizedMetadataUnicodeAndOverlappingRanges() {
  const bigTaskPlan = {
    schemaVersion: 1,
    originalTask: "Investigate checkout POST /api/orders 密碼🔐 and triggers ".repeat(14),
    originalAnchors: Array.from({ length: 12 }, (_, i) => `anchor_${i}`),
    requestedFacets: ["definition", "direct_callers", "trigger_conditions", "static_evidence"],
    targets: Array.from({ length: 6 }, (_, i) => ({ targetId: `t-${i}`, kind: "symbol", value: `submitOrder${i}` })),
    lanes: Array.from({ length: 8 }, (_, i) => ({ lane: `lane_${i}`, priority: i, reason: "rule ".repeat(10) })),
    ruleProvenance: Array.from({ length: 20 }, (_, i) => ({ ruleId: `r_${i}`, matched: `phrase_${i} `.repeat(8) })),
    decomposition: {
      isNaturalLanguageTask: true,
      roles: ["service", "route"],
      relationships: ["flow_trace", "callers"],
      conceptGroups: Array.from({ length: 10 }, (_, i) => ({ group: `g_${i}`, terms: ["a", "b", "c", "d"] })),
      exactLookupTerms: Array.from({ length: 20 }, (_, i) => `exact_${i}`),
    },
  };

  const bigEvidenceCoverage = {
    status: "partial",
    targets: Array.from({ length: 4 }, (_, i) => ({
      symbolId: `sym-${i}`,
      symbolName: `submitOrder${i}`,
      role: "post_operation",
      method: "POST",
      endpointPath: `/api/v1/orders/${i}/checkout`,
      definition: "verified",
      methodEvidence: "verified",
      endpoint: "partial",
      directCallers: "partial",
      higherLevelCallers: "missing",
      facets: Object.fromEntries(
        ["definition", "method", "endpoint", "directCallers", "higherLevelCallers"].map((f) => [
          f,
          {
            facetId: f,
            scope: {
              evidenceDomain: "static_index",
              targetSymbolId: `sym-${i}`,
              direction: "incoming",
              relationshipKinds: ["calls_symbol", "dispatches_thunk"],
              runtimeCompleteness: "not_inferred",
            },
            supportedSemantics: ["resolved_proven_calls_symbol", "resolved_proven_dispatches_thunk"],
            verification: {
              status: "verified",
              verifiedCount: 2,
              ambiguousCount: 0,
              staleCount: 0,
              provenance: ["reference_index", "project_graph", "verified_source_snapshot"],
            },
            enumeration: { status: "exhausted", discoveredCount: 4, omissionReasons: [] },
            selection: {
              status: "partial",
              eligibleCount: 4,
              selectedCount: 1,
              omittedCount: 3,
              omissionReasons: ["token_budget_exceeded_for_excerpt"],
            },
          },
        ])
      ),
    })),
    limits: { budgetExceeded: false, relationshipsTruncated: false, excerptsTruncated: false, queryLimited: false },
  };

  const fpA = "a".repeat(64);
  const fpB = "b".repeat(64);
  const unicodeBody = "export async function submitOrder0(req) {\n  // 密碼🔐日本語🚀 verification\n  return chargeCard(req.body);\n}";

  const pack = {
    schemaVersion: 1,
    projectId: "proj-phaseb",
    originalQuery: "Trace POST /api/v1/orders/0/checkout 密碼🔐",
    normalizedQuery: "trace post api v1 orders checkout",
    projectIndexRevision: 12,
    graphRevision: 12,
    tokenBudget: 2000,
    estimatedTokenCount: 4800,
    tokenEstimator: { name: counter.name, isExact: false },
    taskPlan: bigTaskPlan,
    taskPlanExecution: { lanes: bigTaskPlan.lanes, facets: [], totalCalls: 14 },
    relevantFiles: Array.from({ length: 12 }, (_, i) => ({
      fileId: i + 1,
      relativePath: `src/checkout/step${i}.ts`,
      relevanceScore: 100 - i,
      relevanceReasons: ["exact_symbol_name", "semantic_edge"],
      summary: `Verbose file summary for checkout step ${i} `.repeat(5),
    })),
    units: Array.from({ length: 6 }, (_, i) => ({
      unitId: `u-${i}`,
      unitType: "symbol",
      entityType: "symbol",
      entityId: `sym-${i}`,
      title: `submitOrder${i}`,
      relativePath: `src/checkout/step${i}.ts`,
      fileId: i + 1,
      lineRange: { startLine: 10, endLine: 25 },
      summaryText: `Order handler ${i} summary `.repeat(6),
      relevanceScore: 90 - i,
      relevanceReasons: ["exact_symbol_name"],
    })),
    relationships: [
      {
        edgeId: "edge-verified-call",
        fromNodeId: "sym:useCheckout",
        toNodeId: "sym:sym-0",
        edgeType: "calls_symbol",
        sourceRecordId: "ref-call-1",
        resolutionStatus: "resolved",
        verifiedSite: {
          referenceId: "ref-call-1",
          source: { relativePath: "src/client/useCheckout.ts", line: 18, name: "useCheckout", sourceFingerprint: fpA },
          target: { relativePath: "src/checkout/step0.ts", line: 10, name: "submitOrder0", sourceFingerprint: fpB },
        },
      },
      {
        edgeId: "edge-unverified-import",
        fromNodeId: "file:2",
        toNodeId: "file:1",
        edgeType: "imports_module",
        sourceRecordId: "dep-2",
        resolutionStatus: "resolved",
      },
    ],
    excerpts: [
      // Primary verified excerpt covering lines 10..25 with Unicode
      {
        excerptId: "exc-primary",
        fileId: 1,
        relativePath: "src/checkout/step0.ts",
        kind: "source",
        startLine: 10,
        endLine: 25,
        sourceFingerprint: fpB,
        associatedSymbolIds: ["sym-0"],
        referenceId: "ref-bind-1",
        text: unicodeBody,
        estimatedTokens: 35,
        stale: false,
        redaction: { redacted: false, redactionCount: 0, categories: [] },
      },
      // Strictly subsumed overlapping excerpt (lines 12..18, same fingerprint, no new binding/symbol) -> MUST deduplicate
      {
        excerptId: "exc-subsumed-overlap",
        fileId: 1,
        relativePath: "src/checkout/step0.ts",
        kind: "source",
        startLine: 12,
        endLine: 18,
        sourceFingerprint: fpB,
        associatedSymbolIds: ["sym-0"],
        text: "// 密碼🔐日本語🚀 verification",
        estimatedTokens: 12,
        stale: false,
        redaction: { redacted: false, redactionCount: 0, categories: [] },
      },
      // Overlapping excerpt with DISTINCT binding identity -> MUST BE PRESERVED!
      {
        excerptId: "exc-distinct-binding",
        fileId: 1,
        relativePath: "src/checkout/step0.ts",
        kind: "source",
        startLine: 10,
        endLine: 25,
        sourceFingerprint: fpB,
        associatedSymbolIds: ["sym-0"],
        referenceId: "ref-bind-2",
        bindingId: "bind-secondary",
        instanceId: "inst-secondary",
        evidenceProvenance: {
          kind: "reference_site",
          referenceId: "ref-bind-2",
          edgeType: "calls_symbol",
          confidence: 1,
          provenance: "call_expr",
        },
        text: unicodeBody,
        estimatedTokens: 35,
        stale: false,
        redaction: { redacted: false, redactionCount: 0, categories: [] },
      },
    ],
    citations: [],
    omittedItems: [],
    warnings: Array.from({ length: 12 }, (_, i) => `diagnostic_warning_${i}:verbose_context`),
    truncationMetadata: { truncated: false, omittedCount: 0, bytesRead: 2048 },
    evidenceCoverage: bigEvidenceCoverage,
    structuralSlices: [],
    structuralSliceCoverage: {
      requestedCallsites: 4,
      publishedCallsites: 0,
      verifiedCallsites: 0,
      partialCallsites: 0,
      staleCallsites: 0,
      omittedCallsites: 4,
      limitations: [
        "AST ancestry is structural evidence, not proof of reachability or general control dependence.",
        "Callback argument or prop binding does not prove callback execution.",
        "Complete trigger conditions require later CFG and reaching-definition analysis.",
      ],
    },
    structuralSliceMetrics: { parseMs: 12, verifyMs: 5, slicesBuilt: 4, sourceVerificationReads: 2, publishedEstimatedTokens: 0 },
    redactionSummary: { redactedExcerpts: 0, totalRedactions: 0, excludedSensitiveFiles: 0, categories: [] },
    cacheHit: false,
    durationMs: 10,
  };

  const wrapper = (contextPack) => ({
    apiVersion: 1,
    project: { projectId: "proj-phaseb", projectName: "demo", revision: 12, ready: true, status: "ready", stale: false, staleStages: [], failedStages: [] },
    focusPaths: [],
    focusSymbols: [],
    contextPack,
  });

  for (const budget of [1500, 2000, 4000]) {
    const sel = selectBudgetedAgentEvidence(structuredClone(pack), budget, counter, undefined, "estimated", "cur-oversized", {
      responseWrapper: wrapper,
    });
    assertHeuristicBudgetCompliance(wrapper(sel.pack), budget, `oversized@${budget}`);
    assert.ok(sel.metrics.deduplicatedCount >= 1, "Subsumed overlapping excerpt must be deduplicated");
    assert.ok(
      sel.pack.excerpts.some((e) => e.excerptId === "exc-primary" && e.sourceFingerprint === fpB),
      `oversized@${budget}: primary verified Unicode excerpt must be delivered`
    );
    assert.ok(
      sel.pack.excerpts.some(
        (e) =>
          e.excerptId === "exc-distinct-binding" &&
          e.referenceId === "ref-bind-2" &&
          e.bindingId === "bind-secondary" &&
          e.instanceId === "inst-secondary"
      ),
      `oversized@${budget}: overlapping excerpt with distinct binding identity must be preserved`
    );
    assert.ok(
      !sel.pack.excerpts.some((e) => e.excerptId === "exc-subsumed-overlap"),
      `oversized@${budget}: subsumed overlap without new binding must not waste budget`
    );
    assert.ok(
      sel.pack.relationships.some(
        (r) => r.edgeId === "edge-verified-call" && r.verifiedSite?.referenceId === "ref-call-1"
      ),
      `oversized@${budget}: verified relationship with provenance must be delivered`
    );
    assert.notEqual(sel.pack.evidenceCoverage?.status, "complete", "Compacted/partial coverage must not claim complete");
    assert.ok(sel.metrics.compactedMetadataFields.length > 0);
  }

  // Tiny budget must throw explicit ContextBudgetTooSmallError
  assert.throws(
    () => selectBudgetedAgentEvidence(structuredClone(pack), 100, counter, undefined, "estimated", "cur-tiny", { responseWrapper: wrapper }),
    (err) => err instanceof ContextBudgetTooSmallError && err.minimumTokens > 100 && err.largestEnvelopeFields.length > 0
  );

  // Navigate fitNavigationPage must defer oversized taskEvidence while preserving verified sourceRanges/relationships
  const navPage = {
    project: { projectId: "proj-phaseb", projectName: "demo", revision: 12, ready: true, status: "ready", stale: false, staleStages: [], failedStages: [] },
    navigation: {
      query: pack.originalQuery,
      revision: 12,
      graphRevision: 12,
      files: [{ fileId: 1, relativePath: "src/checkout/step0.ts", summary: "long ".repeat(40), relevanceReasons: ["exact"] }],
      symbols: [{ symbolId: "sym-0", name: "submitOrder0", relativePath: "src/checkout/step0.ts", relevanceReasons: ["exact"] }],
      suggestedEntryPoints: [{ symbolId: "sym-0", name: "submitOrder0", relativePath: "src/checkout/step0.ts", relevanceReasons: ["exact"] }],
      sourceRanges: [{ fileId: 1, relativePath: "src/checkout/step0.ts", startLine: 10, endLine: 25, symbolIds: ["sym-0"], sourceFingerprint: fpB }],
      relationships: [pack.relationships[0]],
      coverage: {
        status: "verified_ranges_available",
        verifiedRangeCount: 1,
        complete: "unknown",
        verifiedRelationshipCount: 1,
        taskEvidence: bigEvidenceCoverage,
        taskEvidenceScope: "underlying_context_pack",
      },
      warnings: pack.warnings.slice(),
    },
  };
  const navDeferred = [];
  fitNavigationPage(navPage, navDeferred, "nav-cur", 1000);
  assertHeuristicBudgetCompliance({ apiVersion: 1, ...navPage }, 1000, "navigate-oversized-meta");
  assert.equal(navPage.navigation.coverage.taskEvidenceDeferred, true);
  assert.equal(navPage.navigation.coverage.complete, "unknown");
  assert.equal(navPage.navigation.sourceRanges.length, 1, "Verified sourceRange must survive metadata compaction");
  assert.equal(navPage.navigation.relationships.length, 1, "Verified relationship must survive metadata compaction");
  assert.ok(navDeferred.some((d) => d.kind === "metadata" && d.item.field === "taskEvidence"));

  console.log("[PASS] 2. Oversized metadata compaction, Unicode UTF-8 accounting, overlapping ranges & binding identities");
}

async function testContinuationProgressDeduplicationAndInvalidation() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phaseb-cont-"));
  const project = path.join(tmp, "app");
  const dataDir = path.join(tmp, "index");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });

  const files = {
    "src/login.ts": [
      'import { exchangeToken } from "./transport";',
      'export function loginUser(user: string) {',
      '  // 密碼🔐 auth entry point',
      '  return exchangeToken(user);',
      '}',
    ].join("\n") + "\n",
    "src/transport.ts": [
      'import { persistSession } from "./vault";',
      'export function exchangeToken(user: string) {',
      '  // Token exchange step 🚀',
      '  return persistSession(user + ":token");',
      '}',
    ].join("\n") + "\n",
    "src/vault.ts": [
      'export function persistSession(token: string) {',
      '  return { saved: true, token, label: "密碼🔐" };',
      '}',
    ].join("\n") + "\n",
    "src/audit.ts": Array.from({ length: 12 }, (_, i) =>
      `export function auditAuthEvent${i}(msg: string) { return "audit_${i}_" + msg + "_密碼🔐"; }`
    ).join("\n") + "\n",
    "src/helpers.ts": Array.from({ length: 12 }, (_, i) =>
      `export function authHelper${i}(x: string) { return "helper_${i}_" + x; }`
    ).join("\n") + "\n",
  };
  for (const [rel, src] of Object.entries(files)) {
    fs.writeFileSync(path.join(project, rel), src);
  }

  const controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);

    const service = new ProjectQueryService(controller);
    const query = "How does authentication login exchangeToken persistSession work in this project?";

    // Initial constrained request forces partial response + continuation cursor
    const first = await service.buildContext({ query, maxTokens: 1500 });
    const projectId = first.project.projectId;
    assert.ok(typeof projectId === "string" && projectId.length > 0);
    assertHeuristicBudgetCompliance({ apiVersion: 1, ...first }, 1500, "cont-initial");
    const cp = first.contextPack;
    assert.equal(cp.budgetSelection.status, "partial");
    assert.ok(cp.continuation?.cursor, "Partial ContextPack must return a revision-bound continuation cursor");
    assert.ok(cp.excerpts.length >= 1, "Must prioritize verified source excerpt");
    assert.ok(
      cp.relationships.some((r) => Boolean(r.verifiedSite)),
      "Must prioritize verified relationship evidence"
    );
    // Verify relationship provenance fingerprints match disk SHA-256
    for (const rel of cp.relationships.filter((r) => Boolean(r.verifiedSite))) {
      assert.equal(rel.verifiedSite.referenceId, rel.sourceRecordId);
      for (const site of [rel.verifiedSite.source, rel.verifiedSite.target]) {
        const expectedSha = createHash("sha256").update(files[site.relativePath]).digest("hex");
        assert.equal(site.sourceFingerprint, expectedSha);
      }
    }

    // Collect delivered evidence IDs from page 0
    const seenKeys = new Set();
    for (const [kind, list] of [
      ["excerpt", cp.excerpts],
      ["relationship", cp.relationships],
      ["unit", cp.units],
      ["citation", cp.citations],
    ]) {
      for (const item of list || []) {
        const key = evidenceIdentityKey(kind, item);
        if (key) {
          assert.ok(!seenKeys.has(key), `Duplicate in page 0: ${key}`);
          seenKeys.add(key);
        }
      }
    }

    // Ensure continuation does NOT re-run broad retrieval
    const knowledge = controller.getKnowledgeService(handle.canonicalRoot);
    const origBuild = knowledge.buildProjectContext.bind(knowledge);
    knowledge.buildProjectContext = () => {
      throw new Error("Continuation must not rerun broad retrieval");
    };

    const firstCursor = cp.continuation.cursor;
    let cursor = firstCursor;
    let pageCount = 0;
    let continuationItems = 0;
    const visitedCursors = new Set();
    while (cursor) {
      assert.ok(!visitedCursors.has(cursor), `Pagination stalled/repeated cursor: ${cursor}`);
      visitedCursors.add(cursor);
      const page = await service.continueEvidence({ projectId, cursor, maxTokens: 700 });
      assertHeuristicBudgetCompliance({ apiVersion: 1, ...page }, 700, `cont-page-${pageCount}`);
      assert.equal(page.complete, "unknown", "Continuation page must not claim false completeness");
      assert.ok(page.evidence.length > 0, "Each continuation page must make progress");
      for (const row of page.evidence) {
        const key = evidenceIdentityKey(row.kind, row.item);
        if (key) {
          assert.ok(!seenKeys.has(key), `Duplicate evidence returned across continuation: ${key}`);
          seenKeys.add(key);
        }
        continuationItems++;
      }
      cursor = page.nextCursor;
      pageCount++;
      assert.ok(pageCount < 100, "Pagination must terminate");
    }
    assert.ok(pageCount >= 2 && continuationItems > 0, `Expected multi-page continuation, got pages=${pageCount}`);

    // Test explicit error when continuation page budget is too small for next item
    await assert.rejects(
      () => service.continueEvidence({ projectId, cursor: firstCursor, maxTokens: 40 }),
      (err) => err?.code === "BUDGET_EXCEEDED"
    );

    // Restore buildProjectContext and verify empty-candidate pack succeeds within budget without error
    knowledge.buildProjectContext = origBuild;
    const emptyPack = selectBudgetedAgentEvidence(
      {
        schemaVersion: 1,
        projectId,
        originalQuery: "zz_completely_nonexistent_symbol_token_999",
        normalizedQuery: "zz_completely_nonexistent_symbol_token_999",
        projectIndexRevision: 1,
        graphRevision: 1,
        tokenBudget: 1500,
        estimatedTokenCount: 0,
        tokenEstimator: { name: counter.name, isExact: false },
        relevantFiles: [],
        units: [],
        relationships: [],
        excerpts: [],
        citations: [],
        omittedItems: [],
        warnings: ["no_indexed_evidence_retrieved:flow_presence_unknown"],
        truncationMetadata: { truncated: false, omittedCount: 0, bytesRead: 0 },
        redactionSummary: { redactedExcerpts: 0, totalRedactions: 0, excludedSensitiveFiles: 0, categories: [] },
        cacheHit: false,
        durationMs: 1,
      },
      1500,
      counter
    );
    assertHeuristicBudgetCompliance(emptyPack.pack, 1500, "empty-candidate-pack");
    assert.equal(emptyPack.pack.excerpts.length, 0);
    assert.equal(emptyPack.metrics.selectedCount, 0);

    // Source fingerprint rejection: edit a referenced file without reindexing
    fs.writeFileSync(
      path.join(project, "src/transport.ts"),
      files["src/transport.ts"].replace("Token exchange step", "MODIFIED on disk")
    );
    await assert.rejects(async () => {
      let c = firstCursor;
      while (c) {
        const p = await service.continueEvidence({ projectId, cursor: c, maxTokens: 1200 });
        c = p.nextCursor;
      }
    }, (err) => err?.code === "SOURCE_SNAPSHOT_CHANGED");

    // Stale revision rejection: trigger reindex so revision & write_epoch advance
    await controller.pipelineManager.invalidateFromChange(handle.canonicalRoot, [
      { kind: "change", path: "src/transport.ts" },
    ]);
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    await assert.rejects(
      () => service.continueEvidence({ projectId, cursor: firstCursor, maxTokens: 1200 }),
      (err) => err?.code === "PROJECT_INDEX_NOT_READY"
    );

    console.log(
      `[PASS] 3. Continuation pagination (${pageCount} pages, ${continuationItems} items, 0 duplicates), source fingerprint & stale revision rejection`
    );
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  await testBenchmarkTasksAcrossBudgets();
  testOversizedMetadataUnicodeAndOverlappingRanges();
  await testContinuationProgressDeduplicationAndInvalidation();
  console.log("PASS: Phase B unified serialized evidence budget regression suite passed");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
