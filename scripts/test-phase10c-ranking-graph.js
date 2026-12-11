#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ProjectLifecycleController } = require("../server/dist/utils/indexer/projectLifecycle");
const { ProjectQueryService } = require("../server/dist/skills/projectQueryService");
const core = require("../server/dist/native/codetraxisCore");

const SEMANTIC_EDGE_TYPES = new Set([
  "calls_symbol",
  "dispatches_thunk",
  "binds_handler",
  "renders_component",
  "references_symbol",
  "imports_symbol",
  "imports_module",
  "reexports_module",
]);

const CONTAINMENT_EDGE_TYPES = new Set([
  "contains_file",
  "contains_symbol",
  "declares_symbol",
]);

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase10c-"));
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");

  const write = (rel, content) => {
    const full = path.join(project, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  // Sensitive file that must never leak
  write(".env", "BILLING_SECRET_KEY=sk_live_supersecret_phase10c\nWEBHOOK_SECRET=whsec_123456\n");

  // --- Workflow 1 (Unseen): Billing charge & retry flow with containment-heavy screen ---
  const helperSpam = Array.from({ length: 32 }, (_, i) => `const helperField${i} = ${i};`).join("\n");
  write(
    "src/screens/BillingCheckoutForm.tsx",
    `import { submitBillingCharge } from "../services/billingService";
import { updateBillingStatus } from "../store/billingSlice";

${helperSpam}

export async function BillingCheckoutForm(customerId: string, amountCents: number) {
  const charge = await submitBillingCharge(customerId, amountCents);
  updateBillingStatus(charge.status);
  return charge;
}
`
  );
  write(
    "src/services/billingService.ts",
    `import { recordLedgerEntry } from "../storage/billingLedgerStore";

export const BILLING_CHARGE_ENDPOINT = "/api/v3/billing/charge";

export async function submitBillingCharge(customerId: string, amountCents: number) {
  const receipt = { endpoint: BILLING_CHARGE_ENDPOINT, customerId, amountCents, status: "paid" };
  await recordLedgerEntry(receipt);
  return receipt;
}
`
  );
  write(
    "src/storage/billingLedgerStore.ts",
    `const ledgerEntries: Array<{ customerId: string; status: string }> = [];

export async function recordLedgerEntry(entry: { customerId: string; status: string }) {
  ledgerEntries.push(entry);
  return ledgerEntries.length;
}
`
  );
  write(
    "src/store/billingSlice.ts",
    `let currentBillingStatus = "idle";

export function updateBillingStatus(nextStatus: string) {
  currentBillingStatus = nextStatus;
  return currentBillingStatus;
}
`
  );

  // --- Adversarial Distractor 1: High lexical density passive types/constants screen ---
  write(
    "src/screens/BillingSummaryGlossary.tsx",
    `export type TBillingChargeStatus = "idle" | "paid" | "failed";
export interface IBillingLedgerPayload { customerId: string; status: string; amountCents: number; }
export const BILLING_CHARGE_LABELS = { paid: "billing charge ledger status", failed: "billing charge retry" };
export const BILLING_STATUS_OPTIONS = ["billing", "charge", "ledger", "status", "submit"];
export const BILLING_LEDGER_DEFAULTS = { billing: true, charge: true, ledger: true, status: "idle" };
export const from = "billing";
export const service = "billingService";
export const status = "billingStatus";
export const codes = { 402: "billing_payment_required" };
`
  );

  // --- Adversarial Distractor 2: Generated integration agent + icon asset ---
  write(
    "codetraxisAgent/index.js",
    `export function captureBillingChargeRequest(requestHeaders) {
  return { billing: true, charge: true, ledger: true, status: true, requestHeaders };
}
`
  );
  write(
    "src/assets/icons/BillingChargeIcon.tsx",
    `export function BillingChargeIcon() {
  return "<svg data-name='billing-charge-ledger-status'/>";
}
`
  );

  // --- Workflow 2 (Unseen): Webhook signature verification ---
  write(
    "src/middleware/webhookVerifier.ts",
    `import { dispatchWebhookEvent } from "../services/webhookDispatcher";

export function verifyWebhookSignature(rawBody: string, signatureHeader: string) {
  const valid = rawBody.length > 0 && signatureHeader.startsWith("sig_");
  if (!valid) return { ok: false, reason: "invalid_signature" };
  return dispatchWebhookEvent(rawBody);
}
`
  );
  write(
    "src/services/webhookDispatcher.ts",
    `export function dispatchWebhookEvent(payload: string) {
  return { ok: true, dispatchedBytes: payload.length };
}
`
  );

  // --- Workflow 3 (Unseen): Unlinked lexical-only files to verify uncertainty preservation ---
  write(
    "src/warehouse/shipmentAuditNote.ts",
    `export function describeShipmentCancellationPolicy() {
  return "warehouse shipment cancellation policy text without calling any service";
}
`
  );
  write(
    "src/warehouse/carrierArchive.ts",
    `export function archiveCancelledShipmentLabel() {
  return "archived shipment cancellation label";
}
`
  );

  const controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const svc = controller.getKnowledgeService(handle.canonicalRoot);
    const queryService = new ProjectQueryService(controller);
    const projectId = handle.projectId;

    // 1. Adversarial Billing Workflow: must rank real workflow ahead of high-density glossary, agent, and icon
    const billingNav = await queryService.navigate({
      projectId,
      query: "Trace billing charge submission from checkout screen through billing service, ledger persistence, and billing status update",
      maxTokens: 3500,
    });
    const nav = billingNav.navigation;
    const navFiles = nav.files.map((f) => f.relativePath);
    assert(navFiles.includes("src/screens/BillingCheckoutForm.tsx"), `Missing BillingCheckoutForm.tsx: ${JSON.stringify(navFiles)}`);
    assert(navFiles.includes("src/services/billingService.ts"), `Missing billingService.ts: ${JSON.stringify(navFiles)}`);
    assert(navFiles.includes("src/storage/billingLedgerStore.ts"), `Missing billingLedgerStore.ts: ${JSON.stringify(navFiles)}`);
    assert(navFiles.includes("src/store/billingSlice.ts"), `Missing billingSlice.ts: ${JSON.stringify(navFiles)}`);
    assert(!navFiles.includes(".env"), "Sensitive .env file must never appear");

    // Top 3 files must NOT include generated agent or icon asset
    const top3Files = navFiles.slice(0, 3);
    assert(!top3Files.some((f) => f.startsWith("codetraxisAgent/")), `Generated agent ranked too high: ${JSON.stringify(top3Files)}`);
    assert(!top3Files.some((f) => f.includes("BillingChargeIcon")), `Icon asset ranked too high: ${JSON.stringify(top3Files)}`);

    // Suggested entry points must be clean, executable workflow symbols (no generated agent, no icon, no passive type/constant, no generic)
    const epNames = nav.suggestedEntryPoints.map((ep) => ep.name);
    const epPaths = nav.suggestedEntryPoints.map((ep) => ep.relativePath);
    assert(epNames.length >= 2, `Expected >=2 suggested entry points, got: ${JSON.stringify(epNames)}`);
    for (const ep of nav.suggestedEntryPoints) {
      assert(!String(ep.relativePath || "").startsWith("codetraxisAgent/"), `Agent symbol leaked into entry points: ${JSON.stringify(ep)}`);
      assert(!["from", "service", "status", "TBillingChargeStatus", "BILLING_CHARGE_LABELS", "BillingChargeIcon"].includes(ep.name),
        `Non-executable/generic/icon symbol leaked into entry points: ${JSON.stringify(ep)}`);
    }
    assert(
      epNames.some((n) => ["BillingCheckoutForm", "submitBillingCharge", "recordLedgerEntry", "updateBillingStatus"].includes(n)),
      `Expected executable billing workflow entry point, got: ${JSON.stringify(epNames)}`
    );
    // File diversity: top entry points shouldn't all collapse onto 1 file when 4 workflow files exist
    assert(new Set(epPaths).size >= 2, `Expected file-diverse entry points, got: ${JSON.stringify(epPaths)}`);

    // Semantic edges must dominate Navigate relationships (containment must NOT consume budget despite 32 helper decls!)
    assert(nav.relationships.length > 0, "Expected semantic relationships for billing workflow");
    const semanticCount = nav.relationships.filter((e) => SEMANTIC_EDGE_TYPES.has(e.edgeType)).length;
    const containmentCount = nav.relationships.filter((e) => CONTAINMENT_EDGE_TYPES.has(e.edgeType)).length;
    assert(
      semanticCount / nav.relationships.length >= 0.8,
      `Expected >=80% semantic edges, got ${semanticCount}/${nav.relationships.length}: ${JSON.stringify(nav.relationships.map((e) => e.edgeType))}`
    );
    assert.equal(containmentCount, 0, `Containment edges must not consume Navigate budget when semantic edges exist`);

    // Navigate serialized payload must obey maxTokens bound
    const navBytes = Buffer.byteLength(JSON.stringify(billingNav), "utf8");
    assert(Math.ceil(navBytes / 4) <= 3500, `Navigate payload exceeded 3500 tokens: ${navBytes} bytes`);

    // 2. Exact lookup preservation: explicitly querying generated agent, icon, or passive constant MUST still succeed
    const exactIcon = await svc.searchProjectKnowledge("BillingChargeIcon", { limit: 10 });
    assert(
      exactIcon.candidates.some((c) => c.unit.title === "BillingChargeIcon" && c.relevanceReasons.includes("exact_symbol_name")),
      "Exact lookup for BillingChargeIcon must still work"
    );
    const exactAgent = await svc.searchProjectKnowledge("codetraxisAgent/index.js", { limit: 10 });
    assert(
      exactAgent.candidates.some((c) => c.unit.relativePath === "codetraxisAgent/index.js"),
      "Exact path lookup for codetraxisAgent/index.js must still work"
    );
    const exactConst = await svc.searchProjectKnowledge("BILLING_CHARGE_LABELS", { limit: 10 });
    assert(
      exactConst.candidates.some((c) => c.unit.title === "BILLING_CHARGE_LABELS" && c.relevanceReasons.includes("exact_symbol_name")),
      "Exact lookup for BILLING_CHARGE_LABELS must still work"
    );

    // 3. Unseen Workflow 2: Webhook verification (middleware -> service)
    const webhookNav = await queryService.navigate({
      projectId,
      query: "Trace webhook signature verification from middleware guard to webhook event dispatcher service",
      maxTokens: 3500,
    });
    const whFiles = webhookNav.navigation.files.map((f) => f.relativePath);
    assert(whFiles.includes("src/middleware/webhookVerifier.ts"), `Expected webhookVerifier.ts: ${JSON.stringify(whFiles)}`);
    assert(whFiles.includes("src/services/webhookDispatcher.ts"), `Expected webhookDispatcher.ts: ${JSON.stringify(whFiles)}`);
    assert(
      webhookNav.navigation.suggestedEntryPoints.some((ep) =>
        ["verifyWebhookSignature", "dispatchWebhookEvent"].includes(ep.name)
      ),
      `Expected webhook entry point, got: ${JSON.stringify(webhookNav.navigation.suggestedEntryPoints)}`
    );
    assert(
      webhookNav.navigation.relationships.some((e) => e.edgeType === "calls_symbol" || e.edgeType === "imports_symbol"),
      `Expected verified call/import edge for webhook flow, got: ${JSON.stringify(webhookNav.navigation.relationships)}`
    );

    // 4. Uncertainty preservation: unlinked lexical-only files must NOT synthesize fake calls_symbol edges
    const unlinkedNav = await queryService.navigate({
      projectId,
      query: "Trace warehouse shipment cancellation policy and archived label flow",
      maxTokens: 3500,
    });
    assert.equal(unlinkedNav.navigation.coverage.complete, "unknown", "Coverage completeness must remain unknown");
    assert(
      !unlinkedNav.navigation.relationships.some((e) => e.edgeType === "calls_symbol" || e.edgeType === "dispatches_thunk"),
      `Must never fabricate call/dispatch edges between lexically similar unlinked files: ${JSON.stringify(unlinkedNav.navigation.relationships)}`
    );

    // 5. Endpoint target lookup still works cleanly
    const endpointPack = await svc.buildProjectContext("POST /api/v3/billing/charge", { maxTokens: 2500 });
    assert(
      (endpointPack.relevantFiles || []).some((f) => f.relativePath === "src/services/billingService.ts"),
      "HTTP endpoint literal lookup must preserve billingService.ts"
    );

    console.log("Phase 10C Semantic Ranking & Graph Relevance regression: PASS");
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
