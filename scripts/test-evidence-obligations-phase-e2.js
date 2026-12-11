#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase E.2: Evidence Obligations, Query Sufficiency & E.1 Semantic Integrity Suite
 *
 * Covers:
 * 1. Symbol location (exact identity + verified source proof -> task-relative sufficient).
 * 2. Multi-hop workflow explanation (complete 2-hop+ verified path vs partial path).
 * 3. Impact and exhaustive reference analysis (exhausted vs resource-truncated enumeration).
 * 4. Architecture overview (verified structure, task-scoped, never globally exhaustive).
 * 5. Ambiguous (duplicate symbol) and unsupported (runtime without runtime / CFG trigger_conditions) queries.
 * 6. Verified-but-irrelevant evidence never satisfies target-bound obligations.
 * 7. Discovered-but-undelivered evidence keeps verification/enumeration independent from delivery,
 *    and draining continuation pages NEVER implies exhaustive coverage (`complete: "unknown"`).
 * 8. Stale source/index and exhausted resource budgets.
 * 9. E.1 Semantic Integrity:
 *    - Arbitrary factory/registration/map/object callbacks rejected for `calls_symbol`.
 *    - `REFERENCE_EXTRACTOR_VERSION` (2 -> 3) invalidates stale v2 reference artifacts on reopen.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const serverDist = process.env.CODETRAXIS_SERVER_DIST
  ? path.resolve(process.env.CODETRAXIS_SERVER_DIST)
  : path.resolve(__dirname, "../server/dist");

const { ProjectLifecycleController } = require(path.join(serverDist, "utils/indexer/projectLifecycle"));
const { ProjectQueryService } = require(path.join(serverDist, "skills/projectQueryService"));
const { createTaskPlan } = require(path.join(serverDist, "utils/indexer/knowledge/taskPlanner"));
const {
  deriveTaskEvidenceObligations,
  evaluateTaskEvidenceObligations,
  reconcileObligationsWithDelivery,
} = require(path.join(serverDist, "utils/indexer/knowledge/evidenceCoverage"));
const { selectBudgetedAgentEvidence } = require(path.join(
  serverDist,
  "utils/indexer/knowledge/budgetedEvidenceSelector"
));
const { ApproxCharTokenCounter } = require(path.join(serverDist, "utils/indexer/knowledge/tokenizer"));
const { verifyRelationshipSites } = require(path.join(
  serverDist,
  "utils/indexer/knowledge/relationshipVerification"
));
const { ContextSourceReadCache } = require(path.join(
  serverDist,
  "utils/indexer/knowledge/sourceExcerptReader"
));
const {
  REFERENCE_EXTRACTOR_VERSION,
  REFERENCE_INDEX_STAGE_ID,
  REFERENCE_INDEX_STAGE_VERSION,
} = require(path.join(
  serverDist,
  "utils/indexer/stages/referenceIndexStage"
));
const core = require(path.join(serverDist, "native/codetraxisCore"));

function makeUnit(id, title, rel, fileId, extra = {}) {
  return {
    unitId: `u:${id}`,
    unitType: extra.entityType === "file" ? "file" : "symbol",
    entityType: extra.entityType ?? "symbol",
    entityId: id,
    title,
    relativePath: rel,
    fileId,
    summaryText: title,
    relevanceScore: extra.relevanceScore ?? 100,
    relevanceReasons: extra.relevanceReasons ?? ["exact_symbol_name"],
    metadata: extra.metadata ?? { kind: "function", qualifiedName: title },
  };
}

function makeVerifiedExcerpt(excerptId, fileId, rel, symbolIds, extra = {}) {
  return {
    excerptId,
    fileId,
    relativePath: rel,
    kind: "symbol",
    startLine: extra.startLine ?? 1,
    endLine: extra.endLine ?? 5,
    associatedSymbolIds: symbolIds,
    text: extra.text ?? `export function stub() { return "${excerptId}"; }`,
    estimatedTokens: extra.estimatedTokens ?? 40,
    sourceFingerprint: extra.sourceFingerprint ?? "fp_verified_abc123",
    stale: extra.stale ?? false,
    redaction: { redacted: false, redactionCount: 0, categories: [] },
  };
}

function makeVerifiedEdge(edgeId, fromId, toId, edgeType = "calls_symbol", extra = {}) {
  return {
    edgeId,
    fromNodeId: `sym:${fromId}`,
    toNodeId: `sym:${toId}`,
    edgeType,
    sourceRecordId: `ref:${edgeId}`,
    resolutionStatus: extra.resolutionStatus ?? "resolved",
    ...(extra.unverified
      ? {}
      : {
          verifiedSite: {
            provenance: "static_reference_index",
            referenceId: `ref:${edgeId}`,
            source: { name: fromId, relativePath: extra.fromPath ?? "src/a.ts", line: 2, sourceFingerprint: "fp_a" },
            target: { name: toId, relativePath: extra.toPath ?? "src/b.ts", line: 1, sourceFingerprint: "fp_b" },
          },
        }),
  };
}

function testUnitContracts() {
  for (const length of [11, 12, 13, 15]) {
    const names = Array.from({length: length + 1}, (_, i) => "handlerStep" + i);
    const anchors = [0, 5, 10, length].map(i => names[i]);
    const input = {
      taskPlan: createTaskPlan({query: "Trace the flow through " + anchors.join(" to "), focusSymbols: anchors}),
      units: names.map(name => makeUnit(name, name, "chain.ts", 1)),
      relationships: names.slice(1).map((name, i) => makeVerifiedEdge("e" + i, names[i], name)),
      excerpts: [], relevantFiles: [], omittedItems: [], warnings: [],
    };
    const pathOb = evaluateTaskEvidenceObligations(input).obligations.find(ob => ob.kind === "relationship_path");
    const keys = input.relationships.map(edge => "edge:" + edge.edgeId);
    for (const missing of [-1, 0, 5, length - 1]) {
      const delivered = keys.filter((_, i) => i !== missing);
      const [row] = reconcileObligationsWithDelivery([pathOb], new Set([...delivered, ...delivered, "edge:other"]),
        {hasSerializedOmissions: missing >= 0, stripInternalIds: true}).obligations;
      assert.deepEqual([row.counts.verified, row.counts.delivered, row.counts.deferred, row.status, row.evidenceIds],
        [length, delivered.length, length - delivered.length, missing < 0 ? "satisfied" : "partial", undefined]);
    }
    input.relationships[5] = makeVerifiedEdge("e5", names[6], names[5]);
    assert.notEqual(evaluateTaskEvidenceObligations(input).obligations.find(ob => ob.kind === "relationship_path").status, "satisfied");
  }
  // A. Verified-but-irrelevant evidence NEVER satisfies a target-bound obligation
  const missingPlan = createTaskPlan({
    query: "Where is nonExistentTargetSymbol defined?",
    structured: {
      targets: [{ kind: "symbol", value: "nonExistentTargetSymbol" }],
      facets: ["identity", "definition", "direct_callers"],
    },
  });
  const irrelevantEval = evaluateTaskEvidenceObligations({
    taskPlan: missingPlan,
    units: [makeUnit("sym_other", "unrelatedHelper", "src/other.ts", 2)],
    relevantFiles: [{ fileId: 2, relativePath: "src/other.ts" }],
    relationships: [makeVerifiedEdge("e1", "sym_caller", "sym_other")],
    excerpts: [makeVerifiedExcerpt("ex_other", 2, "src/other.ts", ["sym_other"])],
    omittedItems: [],
    warnings: [],
  });
  const idOb = irrelevantEval.obligations.find((o) => o.kind === "entity_identity");
  const srcOb = irrelevantEval.obligations.find((o) => o.kind === "source_proof");
  const incOb = irrelevantEval.obligations.find((o) => o.kind === "incoming_usages");
  assert.equal(idOb.status, "missing");
  assert.equal(idOb.verification, "none");
  assert.equal(srcOb.status, "missing");
  assert.equal(srcOb.verification, "none");
  assert.equal(incOb.status, "missing");
  assert.equal(incOb.verification, "none");
  assert.equal(irrelevantEval.sufficiency.scope, "task_plan");
  assert.equal(irrelevantEval.sufficiency.status, "insufficient");
  assert.equal(irrelevantEval.sufficiency.stoppingReason, "missing_evidence");

  // Also: targetA resolved, but ONLY unrelated targetB has a verified excerpt
  const resolvedTargetPlan = createTaskPlan({
    query: "Where is targetAlpha defined?",
    structured: {
      targets: [{ kind: "symbol", value: "targetAlpha" }],
      facets: ["identity", "definition"],
    },
  });
  const wrongExcerptEval = evaluateTaskEvidenceObligations({
    taskPlan: resolvedTargetPlan,
    units: [
      makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1),
      makeUnit("sym_beta", "targetBeta", "src/beta.ts", 2),
    ],
    relevantFiles: [
      { fileId: 1, relativePath: "src/alpha.ts" },
      { fileId: 2, relativePath: "src/beta.ts" },
    ],
    relationships: [],
    excerpts: [makeVerifiedExcerpt("ex_beta", 2, "src/beta.ts", ["sym_beta"])],
    omittedItems: [],
    warnings: [],
  });
  assert.equal(wrongExcerptEval.obligations.find((o) => o.kind === "entity_identity").status, "satisfied");
  assert.equal(wrongExcerptEval.obligations.find((o) => o.kind === "source_proof").status, "missing");
  assert.equal(wrongExcerptEval.obligations.find((o) => o.kind === "source_proof").verification, "none");
  assert.equal(wrongExcerptEval.sufficiency.status, "partially_sufficient");
  assert.equal(wrongExcerptEval.sufficiency.stoppingReason, "missing_evidence");

  // B. Stale source proof vs verified source proof
  const staleEval = evaluateTaskEvidenceObligations({
    taskPlan: resolvedTargetPlan,
    units: [makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1)],
    relevantFiles: [{ fileId: 1, relativePath: "src/alpha.ts" }],
    relationships: [],
    excerpts: [makeVerifiedExcerpt("ex_alpha_stale", 1, "src/alpha.ts", ["sym_alpha"], { stale: true })],
    omittedItems: [],
    warnings: ["stale_excerpt_detected"],
  });
  const staleSrc = staleEval.obligations.find((o) => o.kind === "source_proof");
  assert.equal(staleSrc.status, "stale");
  assert.equal(staleSrc.verification, "stale");
  assert.equal(staleSrc.enumeration, "stale");
  assert.equal(staleEval.sufficiency.stoppingReason, "stale_index_or_source");

  // C. Resource-truncated exhaustive impact analysis keeps verification="verified" independent from enumeration="partial"
  const impactPlan = createTaskPlan({
    query: "What is the impact of changing targetAlpha? Find all callers and dependents",
    structured: {
      targets: [{ kind: "symbol", value: "targetAlpha" }],
      facets: ["identity", "definition", "direct_callers", "dependents"],
    },
  });
  const truncatedImpactEval = evaluateTaskEvidenceObligations({
    taskPlan: impactPlan,
    units: [makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1)],
    relevantFiles: [{ fileId: 1, relativePath: "src/alpha.ts" }],
    relationships: [makeVerifiedEdge("e_call_1", "sym_caller1", "sym_alpha")],
    excerpts: [makeVerifiedExcerpt("ex_alpha", 1, "src/alpha.ts", ["sym_alpha"])],
    omittedItems: [
      {
        entityType: "edge",
        entityId: "edge:overflow",
        title: "overflow",
        reason: "max_graph_edges_limit_reached",
      },
    ],
    warnings: ["graph_expansion_truncated:sym:sym_alpha:max_edges"],
  });
  const truncIncoming = truncatedImpactEval.obligations.find((o) => o.kind === "incoming_usages");
  assert.equal(truncIncoming.verification, "verified", "Verified edge remains verified despite truncation");
  assert.equal(truncIncoming.enumeration, "partial", "Truncation prevents exhausted enumeration");
  assert.equal(truncIncoming.delivery, "delivered");
  assert.equal(truncIncoming.status, "truncated");
  assert.ok(truncIncoming.reasons.includes("enumeration_truncated_by_resource_limit"));
  assert.equal(truncatedImpactEval.sufficiency.status, "partially_sufficient");
  assert.equal(truncatedImpactEval.sufficiency.exhaustive, false);
  assert.equal(truncatedImpactEval.sufficiency.stoppingReason, "resource_limit_reached");

  // D. Partial path vs complete 2-hop verified path
  const flowPlan = createTaskPlan({
    query: "Trace stepOne through stepTwo to stepThree",
  });
  const flowUnits = [
    makeUnit("sym_1", "stepOne", "src/s1.ts", 1),
    makeUnit("sym_2", "stepTwo", "src/s2.ts", 2),
    makeUnit("sym_3", "stepThree", "src/s3.ts", 3),
  ];
  const flowFiles = [
    { fileId: 1, relativePath: "src/s1.ts" },
    { fileId: 2, relativePath: "src/s2.ts" },
    { fileId: 3, relativePath: "src/s3.ts" },
  ];
  const flowExcerpts = [
    makeVerifiedExcerpt("ex_1", 1, "src/s1.ts", ["sym_1"]),
    makeVerifiedExcerpt("ex_2", 2, "src/s2.ts", ["sym_2"]),
  ];
  const partialPathEval = evaluateTaskEvidenceObligations({
    taskPlan: flowPlan,
    units: flowUnits,
    relevantFiles: flowFiles,
    relationships: [
      makeVerifiedEdge("e_12", "sym_1", "sym_2"),
      // Edge 2->3 is unverified (indexed only) — must NOT satisfy verified path!
      makeVerifiedEdge("e_23", "sym_2", "sym_3", "calls_symbol", { unverified: true }),
    ],
    excerpts: flowExcerpts,
    omittedItems: [],
    warnings: [],
  });
  const partialPathOb = partialPathEval.obligations.find((o) => o.kind === "relationship_path");
  assert.equal(partialPathOb.priority, "required");
  assert.equal(partialPathOb.verification, "verified");
  assert.equal(partialPathOb.status, "partial");
  assert.ok(partialPathOb.reasons.includes("partial_path_only"));
  assert.equal(partialPathEval.sufficiency.status, "partially_sufficient");

  const completePathEval = evaluateTaskEvidenceObligations({
    taskPlan: flowPlan,
    units: flowUnits,
    relevantFiles: flowFiles,
    relationships: [
      makeVerifiedEdge("e_12", "sym_1", "sym_2"),
      makeVerifiedEdge("e_23", "sym_2", "sym_3"),
    ],
    excerpts: flowExcerpts,
    omittedItems: [],
    warnings: [],
  });
  const completePathOb = completePathEval.obligations.find((o) => o.kind === "relationship_path");
  assert.equal(completePathOb.status, "satisfied");
  assert.equal(completePathOb.verification, "verified");
  assert.equal(completePathEval.sufficiency.status, "sufficient");
  assert.equal(completePathEval.sufficiency.stoppingReason, "required_obligations_satisfied");

  // E. Discovered-but-undelivered evidence via selectBudgetedAgentEvidence keeps verification="verified" independent from delivery="deferred"
  const largeExcerptText = "export function targetAlpha() {\n" + "  const step = 1;\n".repeat(120) + "  return step;\n}\n";
  const bigPack = {
    schemaVersion: 1,
    projectId: "proj_test",
    originalQuery: "Where is targetAlpha defined?",
    taskPlan: resolvedTargetPlan,
    projectIndexRevision: 5,
    graphRevision: 5,
    tokenBudget: 1200,
    estimatedTokenCount: 1500,
    tokenEstimator: { name: "approx_chars_div_4", isExact: false },
    relevantFiles: [{ fileId: 1, relativePath: "src/alpha.ts" }],
    units: [makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1)],
    relationships: [],
    excerpts: [
      makeVerifiedExcerpt("ex_alpha_big", 1, "src/alpha.ts", ["sym_alpha"], {
        text: largeExcerptText,
        estimatedTokens: 700,
      }),
    ],
    citations: [],
    omittedItems: [],
    warnings: [],
    truncationMetadata: { truncated: false, omittedCount: 0, bytesRead: 2500 },
  };
  const preBudgetEval = evaluateTaskEvidenceObligations({
    taskPlan: resolvedTargetPlan,
    units: bigPack.units,
    relevantFiles: bigPack.relevantFiles,
    relationships: [],
    excerpts: bigPack.excerpts,
    omittedItems: [],
    warnings: [],
  });
  assert.equal(preBudgetEval.sufficiency.status, "sufficient");
  bigPack.evidenceCoverage = {
    status: "complete",
    targets: [],
    limits: { budgetExceeded: false, relationshipsTruncated: false, excerptsTruncated: false, queryLimited: false },
    obligations: preBudgetEval.obligations,
    sufficiency: preBudgetEval.sufficiency,
  };

  // Budget tight enough to keep the unit (identity) while deferring the huge verified excerpt
  const budgeted = selectBudgetedAgentEvidence(
    bigPack,
    650,
    new ApproxCharTokenCounter(),
    undefined,
    "estimated",
    "cont-1"
  );
  assert.equal(budgeted.pack.excerpts.length, 0, "Oversized verified excerpt should be deferred to continuation");
  assert.ok(budgeted.deferred.length > 0, "Deferred continuation must contain the omitted excerpt");
  const deferredSrcOb = budgeted.pack.evidenceCoverage.obligations?.find((o) => o.kind === "source_proof");
  if (deferredSrcOb) {
    assert.equal(deferredSrcOb.verification, "verified", "Verification remains verified when excerpt is deferred");
    assert.equal(deferredSrcOb.enumeration, "exhausted", "Enumeration remains independent from delivery");
    assert.equal(deferredSrcOb.delivery, "deferred", "Delivery independently reports deferred");
    assert.equal(deferredSrcOb.counts.verified, 1);
    assert.equal(deferredSrcOb.counts.delivered, 0);
    assert.equal(deferredSrcOb.counts.deferred, 1);
    assert.notEqual(deferredSrcOb.status, "satisfied");
    assert.ok(deferredSrcOb.reasons.includes("deferred_to_continuation"));
  }
  assert.notEqual(budgeted.pack.evidenceCoverage.sufficiency.status, "sufficient");
  assert.equal(budgeted.pack.evidenceCoverage.sufficiency.exhaustive, false);
  assert.equal(budgeted.pack.evidenceCoverage.sufficiency.stoppingReason, "deferred_to_continuation");

  // Direct reconciliation check for partial delivery of incoming_usages
  const reconciledPartial = reconcileObligationsWithDelivery(
    [
      {
        obligationId: "ob:incoming:1",
        kind: "incoming_usages",
        priority: "required",
        status: "satisfied",
        verification: "verified",
        enumeration: "exhausted",
        delivery: "delivered",
        counts: { discovered: 2, verified: 2, delivered: 2, deferred: 0 },
        evidenceIds: ["edge:e1", "edge:e2"],
        reasons: [],
      },
    ],
    new Set(["edge:e1"]),
    { hasSerializedOmissions: true, stripInternalIds: true }
  );
  assert.equal(reconciledPartial.obligations[0].verification, "verified");
  assert.equal(reconciledPartial.obligations[0].enumeration, "exhausted");
  assert.equal(reconciledPartial.obligations[0].delivery, "partial");
  assert.equal(reconciledPartial.obligations[0].status, "partial");
  assert.equal(reconciledPartial.obligations[0].evidenceIds, undefined, "Internal evidenceIds stripped for compact envelope");
  assert.equal(reconciledPartial.sufficiency.status, "partially_sufficient");
  assert.equal(reconciledPartial.sufficiency.stoppingReason, "deferred_to_continuation");

  // F. Unsupported runtime_evidence & trigger_conditions obligations
  const runtimePlan = createTaskPlan({
    query: "Inspect runtime behavior for targetAlpha",
    structured: {
      targets: [{ kind: "symbol", value: "targetAlpha" }],
      facets: ["identity", "runtime_evidence"],
      includeRuntime: true,
    },
  });
  const runtimeEval = evaluateTaskEvidenceObligations({
    taskPlan: runtimePlan,
    units: [makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1)],
    relevantFiles: [{ fileId: 1, relativePath: "src/alpha.ts" }],
    relationships: [],
    excerpts: [],
    omittedItems: [],
    warnings: [],
    runtimeRequested: true,
  });
  const rtOb = runtimeEval.obligations.find((o) => o.kind === "runtime_observation");
  assert.equal(rtOb.status, "unsupported");
  assert.equal(rtOb.verification, "unsupported");
  assert.equal(rtOb.enumeration, "unsupported");
  assert.ok(rtOb.reasons.includes("runtime_not_observed"));
  assert.equal(runtimeEval.sufficiency.stoppingReason, "unsupported_semantics");

  // Trigger conditions without CFG
  const triggerPlan = createTaskPlan({
    query: "When does targetAlpha trigger?",
    structured: {
      targets: [{ kind: "symbol", value: "targetAlpha" }],
      facets: ["identity", "definition", "trigger_conditions"],
    },
  });
  const triggerEval = evaluateTaskEvidenceObligations({
    taskPlan: triggerPlan,
    units: [makeUnit("sym_alpha", "targetAlpha", "src/alpha.ts", 1)],
    relevantFiles: [{ fileId: 1, relativePath: "src/alpha.ts" }],
    relationships: [],
    excerpts: [makeVerifiedExcerpt("ex_alpha", 1, "src/alpha.ts", ["sym_alpha"])],
    omittedItems: [],
    warnings: [],
  });
  const trigOb = triggerEval.obligations.find((o) => o.kind === "state_transition");
  assert.equal(trigOb.status, "unsupported");
  assert.equal(trigOb.enumeration, "unsupported");
  assert.ok(trigOb.reasons.includes("trigger_conditions_cfg_unsupported"));
  assert.equal(triggerEval.sufficiency.stoppingReason, "unsupported_semantics");

  // Confirm deriveTaskEvidenceObligations covers all 7 domain-neutral categories + optional/required distinction
  const archPlan = createTaskPlan({ query: "Explain the repository architecture and application entry points" });
  const archObs = deriveTaskEvidenceObligations(archPlan);
  assert.ok(archObs.some((o) => o.kind === "architecture_structure" && o.priority === "required"));
  assert.ok(archObs.some((o) => o.kind === "relationship_path" && o.priority === "optional"));

  console.log("[PASS] 1. Pure obligation derivation, exact-identity evaluation, delivery independence, stale/truncated/ambiguous/unsupported contracts");
}

async function testEndToEndQueriesAndContinuationAndSemanticIntegrity() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase-e2-e2e-"));
  const project = path.join(tmp, "workspace");
  const dataDir = path.join(tmp, "db");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });

  const files = {
    "src/ledger.ts": [
      "export async function writeLedgerEntry(amount: number) {",
      "  return { recorded: true, amount };",
      "}",
    ].join("\n") + "\n",
    "src/gateway.ts": [
      'import { writeLedgerEntry } from "./ledger";',
      "export async function authorizeCharge(amount: number) {",
      "  const entry = await writeLedgerEntry(amount);",
      "  return { authorized: true, entry };",
      "}",
    ].join("\n") + "\n",
    "src/tasks.ts": [
      'import { authorizeCharge } from "./gateway";',
      'import { createAsyncThunk } from "@reduxjs/toolkit";',
      'export const dispatchPaymentTask = createAsyncThunk("pay/run", async (amount: number) => {',
      "  const result = await authorizeCharge(amount);",
      "  return result;",
      "});",
    ].join("\n") + "\n",
    "src/hof_fixtures.ts": [
      'import { authorizeCharge } from "./gateway";',
      'import { debounce } from "lodash";',
      "function customFactory<T>(fn: (arg: T) => Promise<unknown>) { return { handler: fn }; }",
      "declare const items: number[];",
      "declare const bus: { on(ev: string, fn: () => unknown): unknown };",
      "export const debouncedCharge = debounce(async (amount: number) => {",
      "  return authorizeCharge(amount);",
      "}, 25);",
      "export const factoryContainer = customFactory(async (amount: number) => authorizeCharge(amount));",
      "export const mappedResults = items.map((n) => authorizeCharge(n));",
      'export const subscribedHook = bus.on("charge", () => authorizeCharge(10));',
      "export const timerHandle = setTimeout(() => authorizeCharge(5), 10);",
      "export const callbackList = [() => authorizeCharge(1)];",
    ].join("\n") + "\n",
    "src/controller.tsx": [
      'import { dispatchPaymentTask } from "./tasks";',
      "declare function dispatch(action: unknown): void;",
      "export function CheckoutController() {",
      "  const handlePayClick = () => {",
      "    dispatch(dispatchPaymentTask(42));",
      "  };",
      "  return handlePayClick;",
      "}",
    ].join("\n") + "\n",
    "src/shipping.ts": [
      "export function computeShippingFee(weightKg: number) {",
      "  return Math.max(5, weightKg * 2);",
      "}",
    ].join("\n") + "\n",
    "src/unlinked.ts": [
      "export function unlinkedAuditHook(id: string) {",
      "  return { audited: id };",
      "}",
    ].join("\n") + "\n",
    "src/alpha.ts": [
      "export function duplicateHandler(x: number) { return x + 1; }",
    ].join("\n") + "\n",
    "src/beta.ts": [
      "export function duplicateHandler(x: number) { return x + 2; }",
    ].join("\n") + "\n",
    "src/index.ts": [
      'export { CheckoutController } from "./controller";',
      'export { computeShippingFee } from "./shipping";',
      'export { authorizeCharge } from "./gateway";',
    ].join("\n") + "\n",
  };

  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(project, rel), content);
  }

  let controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    let handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    const root = handle.canonicalRoot;
    const queryService = new ProjectQueryService(controller);

    // 1. Symbol location
    const locResp = await queryService.buildContext({
      query: "Where is computeShippingFee defined?",
      maxTokens: 3000,
    });
    const locCov = locResp.contextPack.evidenceCoverage;
    assert.ok(locCov && locCov.sufficiency, "Symbol location must include evidenceCoverage.sufficiency");
    assert.equal(locCov.sufficiency.scope, "task_plan");
    assert.equal(locCov.sufficiency.status, "sufficient");
    assert.equal(locCov.sufficiency.stoppingReason, "required_obligations_satisfied");
    assert.ok(
      locCov.obligations.some((o) => o.kind === "entity_identity" && o.status === "satisfied" && o.verification === "verified")
    );
    assert.ok(
      locCov.obligations.some((o) => o.kind === "source_proof" && o.status === "satisfied" && o.verification === "verified")
    );

    // 2. Multi-hop workflow explanation (complete 2-hop verified chain vs partial path)
    const flowResp = await queryService.buildContext({
      query: "Trace handlePayClick through dispatchPaymentTask and authorizeCharge to writeLedgerEntry",
      maxTokens: 6000,
    });
    const flowCov = flowResp.contextPack.evidenceCoverage;
    const flowPathOb = flowCov.obligations.find((o) => o.kind === "relationship_path");
    assert.ok(flowPathOb, "Flow trace query must emit relationship_path obligation");
    assert.equal(flowPathOb.priority, "required");
    assert.equal(flowPathOb.verification, "verified");
    assert.equal(flowPathOb.status, "satisfied");
    assert.equal(flowCov.sufficiency.status, "sufficient");

    const partialFlowResp = await queryService.buildContext({
      query: "Trace handlePayClick through dispatchPaymentTask to unlinkedAuditHook",
      maxTokens: 4000,
    });
    const partialPathOb = partialFlowResp.contextPack.evidenceCoverage.obligations.find(
      (o) => o.kind === "relationship_path"
    );
    assert.ok(partialPathOb);
    assert.equal(partialPathOb.verification, "verified");
    assert.equal(partialPathOb.status, "partial");
    assert.ok(partialPathOb.reasons.includes("partial_path_only"));
    assert.notEqual(partialFlowResp.contextPack.evidenceCoverage.sufficiency.status, "sufficient");

    // 3. Impact & exhaustive reference analysis
    const impactResp = await queryService.buildContext({
      query: "What is the impact of changing authorizeCharge? Find all callers and dependents",
      maxTokens: 4000,
    });
    const impactCov = impactResp.contextPack.evidenceCoverage;
    const impactIncoming = impactCov.obligations.find((o) => o.kind === "incoming_usages");
    assert.ok(impactIncoming, "Impact query must emit incoming_usages obligation");
    assert.equal(impactIncoming.priority, "required");
    assert.equal(impactIncoming.verification, "verified");
    assert.ok(impactIncoming.counts.verified >= 1);

    // 4. Architecture overview (task-scoped, NEVER globally exhaustive)
    const archResp = await queryService.buildContext({
      query: "Explain the repository architecture and application entry points",
      maxTokens: 4000,
    });
    const archCov = archResp.contextPack.evidenceCoverage;
    const archOb = archCov.obligations.find((o) => o.kind === "architecture_structure");
    assert.ok(archOb, "Architecture query must emit architecture_structure obligation");
    assert.equal(archOb.priority, "required");
    assert.equal(archOb.verification, "verified");
    assert.equal(archOb.enumeration, "partial", "Architecture overview must never claim global exhaustion");
    assert.equal(archCov.sufficiency.scope, "task_plan");
    assert.equal(archCov.sufficiency.exhaustive, false);

    // 5. Ambiguous query (duplicateHandler in src/alpha.ts & src/beta.ts) vs disambiguated query
    const ambResp = await queryService.buildContext({
      query: "Where is duplicateHandler defined?",
      focusSymbols: ["duplicateHandler"],
      maxTokens: 3000,
    });
    const ambCov = ambResp.contextPack.evidenceCoverage;
    const ambIdOb = ambCov.obligations.find((o) => o.kind === "entity_identity");
    assert.equal(ambIdOb.verification, "ambiguous");
    assert.equal(ambIdOb.status, "ambiguous");
    assert.equal(ambCov.sufficiency.status, "blocked");
    assert.equal(ambCov.sufficiency.stoppingReason, "ambiguous_target");

    const disambResp = await queryService.buildContext({
      query: "Where is duplicateHandler defined?",
      focusPaths: ["src/alpha.ts"],
      focusSymbols: ["duplicateHandler"],
      maxTokens: 3000,
    });
    assert.equal(disambResp.contextPack.evidenceCoverage.sufficiency.status, "sufficient");

    // 6. Unsupported trigger_conditions query
    const trigResp = await queryService.buildContext({
      query: "When does authorizeCharge trigger?",
      task: {
        targets: [{ kind: "symbol", value: "authorizeCharge" }],
        facets: ["identity", "definition", "trigger_conditions"],
      },
      maxTokens: 3500,
    });
    const trigCov = trigResp.contextPack.evidenceCoverage;
    const trigStateOb = trigCov.obligations.find((o) => o.kind === "state_transition");
    assert.ok(trigStateOb, "trigger_conditions must emit state_transition obligation");
    assert.equal(trigStateOb.enumeration, "unsupported");
    assert.ok(trigStateOb.status === "unsupported" || trigStateOb.status === "partial");
    assert.equal(trigCov.sufficiency.stoppingReason, "unsupported_semantics");

    // 7. Exhausted resource budget (`maxExcerpts: 0` / very tight budget) + Navigate & Continuation draining
    const navResp = await queryService.navigate({
      query: "Trace handlePayClick through dispatchPaymentTask and authorizeCharge to writeLedgerEntry",
      maxTokens: 2000,
    });
    assert.equal(navResp.navigation.coverage.complete, "unknown", "Navigate must always report complete: 'unknown'");
    assert.ok(navResp.navigation.coverage.sufficiency, "Navigate must surface compact task-relative sufficiency");
    assert.equal(navResp.navigation.coverage.sufficiency.scope, "task_plan");

    // Drain EVERY continuation page on a budgeted ContextPack and assert complete === "unknown" on every page!
    const tightResp = await queryService.buildContext({
      query: "Trace handlePayClick through dispatchPaymentTask and authorizeCharge to writeLedgerEntry",
      maxTokens: 1500,
    });
    let cursor = tightResp.contextPack.continuation?.cursor ?? navResp.navigation.continuation?.cursor;
    assert.ok(cursor, "Expected a continuation cursor to test continuation draining semantics");
    const projectId = tightResp.project.projectId;
    let drainedPages = 0;
    while (cursor && drainedPages < 25) {
      const page = await queryService.continueEvidence({ projectId, cursor, maxTokens: 1500 });
      drainedPages++;
      assert.equal(
        page.complete,
        "unknown",
        `Draining continuation page ${drainedPages} (nextCursor=${page.nextCursor}) MUST keep complete === 'unknown'`
      );
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null, "Continuation should drain cleanly to nextCursor === null");
    assert.ok(drainedPages >= 1);

    // 8. E.1 Semantic Integrity Check A: Higher-order callback attribution rejects arbitrary factories/registrations/maps/objects
    const tasksFile = await core.getFileByPath(root, "src/tasks.ts");
    const hofFile = await core.getFileByPath(root, "src/hof_fixtures.ts");
    assert.ok(tasksFile && hofFile);
    const taskRefs = await core.queryOutgoingReferences(root, tasksFile.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    const hofRefs = await core.queryOutgoingReferences(root, hofFile.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    const allCheckRefs = [...taskRefs, ...hofRefs];
    const findTaskRef = (owner) =>
      allCheckRefs.find(
        (r) => r.refKind === "calls_symbol" && r.targetSymbolName === "authorizeCharge" && r.fromSymbolName === owner
      );
    const thunkRef = findTaskRef("dispatchPaymentTask");
    const debounceRef = findTaskRef("debouncedCharge");
    const factoryRef = findTaskRef("factoryContainer");
    const mapRef = findTaskRef("mappedResults");
    const busRef = findTaskRef("subscribedHook");
    const timerRef = findTaskRef("timerHandle");
    const cfgRef = findTaskRef("callbackList");
    assert.ok(thunkRef && debounceRef && factoryRef && mapRef && busRef && timerRef && cfgRef);

    const edgesToVerify = [
      { id: "thunk", ref: thunkRef },
      { id: "debounce", ref: debounceRef },
      { id: "factory", ref: factoryRef },
      { id: "map", ref: mapRef },
      { id: "bus", ref: busRef },
      { id: "timer", ref: timerRef },
      { id: "cfg", ref: cfgRef },
    ].map(({ id, ref }) => ({
      edgeId: id,
      fromNodeId: `sym:${ref.fromSymbolId}`,
      toNodeId: `sym:${ref.targetSymbolId}`,
      edgeType: ref.refKind,
      sourceRecordId: ref.referenceId,
      resolutionStatus: "resolved",
    }));

    const storageFacade = {
      getFileByPath: (rel) => core.getFileByPath(root, rel),
      getClassificationsByFileIds: (ids) => core.getClassificationsByFileIds(root, ids),
      getParseResultsByFileIds: (ids) => core.getParseResultsByFileIds(root, ids),
    };
    const cache = new ContextSourceReadCache();
    await verifyRelationshipSites(root, storageFacade, cache, edgesToVerify, 512 * 1024, undefined, {
      maxVerifiedCandidates: 16,
    });
    await cache.verifyReusedSources();

    const verifiedById = new Map(edgesToVerify.map((e) => [e.edgeId, Boolean(e.verifiedSite)]));
    assert.equal(verifiedById.get("thunk"), true, "createAsyncThunk supported callable wrapper should verify");
    assert.equal(verifiedById.get("debounce"), true, "debounce supported callable wrapper should verify");
    assert.equal(verifiedById.get("factory"), false, "Arbitrary customFactory callback MUST NOT verify");
    assert.equal(verifiedById.get("map"), false, "Array.map callback MUST NOT verify");
    assert.equal(verifiedById.get("bus"), false, "eventBus.on callback MUST NOT verify");
    assert.equal(verifiedById.get("timer"), false, "setTimeout callback MUST NOT verify");
    assert.equal(verifiedById.get("cfg"), false, "Plain object literal callback container MUST NOT verify");

    // 9. E.1/H.1 Semantic Integrity Check B: REFERENCE_EXTRACTOR_VERSION & STAGE_VERSION bump invalidates stale artifacts on reopen
    assert.equal(REFERENCE_EXTRACTOR_VERSION, 4, "REFERENCE_EXTRACTOR_VERSION must be bumped to 4 after H.1 extractor change");
    assert.equal(REFERENCE_INDEX_STAGE_VERSION, 5, "REFERENCE_INDEX_STAGE_VERSION must be bumped to 5 after H.1 extractor change");
    const beforeState = await core.getReferenceIndexFile(root, tasksFile.fileId);
    assert.equal(beforeState.extractorVersion, 4);

    // Simulate a pre-E.1 indexed database: both the persisted stage_state (stageVersion=3, v2 fingerprint)
    // and the file's reference_index_files row (extractorVersion=2) with a stale hijacked `fromSymbolName: "result"`.
    const refStageBefore = await core.getStageState(root, REFERENCE_INDEX_STAGE_ID);
    assert.ok(refStageBefore);
    await core.updateStageState(root, {
      stageId: REFERENCE_INDEX_STAGE_ID,
      stageVersion: 3,
      status: "completed",
      inputRevision: refStageBefore.inputRevision,
      outputRevision: refStageBefore.outputRevision,
      inputFingerprint: "pre_e1_extractor_v2_fingerprint",
      startedAtMs: refStageBefore.startedAtMs ?? Date.now(),
      completedAtMs: refStageBefore.completedAtMs ?? Date.now(),
    });
    await core.replaceFileReferences(root, {
      fileId: tasksFile.fileId,
      parseFingerprint: beforeState.parseFingerprint,
      exportSurfaceFingerprint: beforeState.exportSurfaceFingerprint,
      extractorVersion: 2,
      resolverVersion: beforeState.resolverVersion,
      references: [
        {
          referenceId: "stale_v2_hijacked_ref",
          fromSymbolId: thunkRef.fromSymbolId,
          fromSymbolName: "result",
          fromSymbolLine: 8,
          targetFileId: thunkRef.targetFileId,
          targetSymbolId: thunkRef.targetSymbolId,
          targetSymbolName: "authorizeCharge",
          refKind: "calls_symbol",
          resolutionStatus: "resolved",
          targetResolutionKind: "function_implementation",
          provenance: "call_expr",
          confidence: 0.95,
          resolutionReason: "resolved_import",
          sourceName: "authorizeCharge",
          isShadowedRoot: false,
          candidateCount: 1,
          startOffset: thunkRef.startOffset,
          endOffset: thunkRef.endOffset,
          line: thunkRef.line,
        },
      ],
    });
    const poisonedState = await core.getReferenceIndexFile(root, tasksFile.fileId);
    assert.equal(poisonedState.extractorVersion, 2);
    const poisonedRefs = await core.queryOutgoingReferences(root, tasksFile.fileId, { limit: 20 });
    assert.equal(poisonedRefs.length, 1);
    assert.equal(poisonedRefs[0].fromSymbolName, "result", "Seeded stale v2 hijacked reference must exist before reopen");

    // Reopen project through lifecycle controller -> must automatically re-extract stale v2 file to v3!
    await controller.shutdown();
    controller = new ProjectLifecycleController({ dataDir, watch: false });
    handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);

    const refreshedState = await core.getReferenceIndexFile(handle.canonicalRoot, tasksFile.fileId);
    assert.equal(refreshedState.extractorVersion, 4, "Stale v2 reference artifact must be automatically re-extracted to v4");
    const refreshedRefs = await core.queryOutgoingReferences(handle.canonicalRoot, tasksFile.fileId, {
      resolvedOnly: true,
      limit: 100,
    });
    assert.ok(
      !refreshedRefs.some((r) => r.referenceId === "stale_v2_hijacked_ref" || r.fromSymbolName === "result"),
      "Stale v2 hijacked local-variable reference must be cleared upon re-extraction"
    );
    assert.ok(
      refreshedRefs.some(
        (r) =>
          r.fromSymbolName === "dispatchPaymentTask" &&
          r.refKind === "calls_symbol" &&
          r.targetSymbolName === "authorizeCharge"
      ),
      "Clean v3 enclosing callable reference must be restored automatically"
    );

    console.log(
      `[PASS] 2. End-to-end obligations (location, 2-hop vs partial path, impact, architecture, ambiguous, unsupported, continuation drained ${drainedPages} pages with complete='unknown'), HOF callback rejection & v2->v3 stale reference invalidation`
    );
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  testUnitContracts();
  await testEndToEndQueriesAndContinuationAndSemanticIntegrity();
  console.log("PASS: Phase E.2 evidence obligations, query sufficiency & E.1 semantic integrity suite passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
