#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * CodeTraxis — Phase H.1.1 Forensic Comparison Harness
 *
 * Compares Phase F, M1-only, and combined H.1 on identical frozen fixtures,
 * relationship identities, required obligations, and budgets (1500, 2000, 4000).
 * Captures pre-budget (raw ContextPack) vs post-budget (first page) vs cumulative
 * (continuation drained) evidence delivery.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const evalSrc = fs.readFileSync(path.join(__dirname, "repro-and-eval.cjs"), "utf8");
const fixtureBlock = evalSrc.match(/function writeTree[\s\S]*?(?=function wrapNativeCounter)/)[0];
const { buildAppointmentFixture, buildBillingFixture } = new Function(
  "fs",
  "path",
  fixtureBlock + "\nreturn { buildAppointmentFixture, buildBillingFixture };"
)(fs, path);

const BUDGETS = [1500, 2000, 4000];

const TASKS = [
  {
    fixture: "appt",
    builder: buildAppointmentFixture,
    id: "appt_workflow",
    query:
      "Trace how client appointment history is loaded from the UI screen through Redux, service call, HTTP transport interceptors, and rendered",
    expectedFiles: [
      "src/screens/profileScreens/informationScreen/InformationScreen.tsx",
      "src/screens/profileScreens/historyAppointmentsScreen/HistoryAppointmentsScreen.tsx",
      "src/redux/slices/profileSlice/asyncthunk.ts",
      "src/redux/slices/profileSlice/ProfileSlice.ts",
      "src/axios/services/profileService.ts",
      "src/axios/endpints/profileEndpoints.ts",
      "src/axios/axios.ts",
    ],
    // Frozen ground-truth verified functional edges (independent of arm)
    expectedFunctionalEdges: [
      "dispatches_thunk:InformationScreen.tsx:openHistory->asyncthunk.ts:getAppointmentHistoryByClientThunk",
      "calls_symbol:asyncthunk.ts:getAppointmentHistoryByClientThunk->profileService.ts:getAppointmentHistoryByClient",
      "references_symbol:profileService.ts:getAppointmentHistoryByClient->profileEndpoints.ts:getAppointmentHistoryByClient",
      "references_symbol:profileService.ts:getAppointmentHistoryByClient->axios.ts:smartAxios",
      "references_symbol:ProfileSlice.ts:extraReducers->asyncthunk.ts:getAppointmentHistoryByClientThunk",
      "calls_symbol:HistoryAppointmentsScreen.tsx:HistoryAppointmentsScreen->ProfileSlice.ts:selectHistory",
      "renders_component:HistoryAppointmentsScreen.tsx:HistoryAppointmentsScreen->HistoryAppointmentItem.tsx:HistoryAppointmentItem",
    ],
  },
  {
    fixture: "billing",
    builder: buildBillingFixture,
    id: "billing_workflow",
    query:
      "Trace how customer invoice history is loaded from the billing screen through Redux, API service, Axios retry interceptors, and displayed",
    expectedFiles: [
      "src/screens/billing/LedgerSummaryScreen.tsx",
      "src/screens/billing/InvoiceHistoryScreen.tsx",
      "src/store/billing/billingThunks.ts",
      "src/store/billing/billingSlice.ts",
      "src/http/billingApi.ts",
      "src/http/billingClient.ts",
    ],
    expectedFunctionalEdges: [
      "dispatches_thunk:LedgerSummaryScreen.tsx:onOpenInvoices->billingThunks.ts:loadCustomerInvoicesThunk",
      "calls_symbol:billingThunks.ts:loadCustomerInvoicesThunk->billingApi.ts:fetchCustomerInvoices",
      "references_symbol:billingApi.ts:fetchCustomerInvoices->billingClient.ts:billingClient",
      "references_symbol:billingSlice.ts:extraReducers->billingThunks.ts:loadCustomerInvoicesThunk",
      "calls_symbol:InvoiceHistoryScreen.tsx:InvoiceHistoryScreen->billingSlice.ts:selectCustomerInvoices",
      "renders_component:InvoiceHistoryScreen.tsx:InvoiceHistoryScreen->InvoiceLineItem.tsx:InvoiceLineItem",
    ],
  },
];

function canonicalEdgeKey(r) {
  if (!r?.verifiedSite) return null;
  const s = r.verifiedSite.source;
  const t = r.verifiedSite.target;
  return `${r.edgeType}:${path.basename(s.relativePath)}:${s.name}->${path.basename(t.relativePath)}:${t.name}`;
}

function summarizeObligations(obs) {
  if (!Array.isArray(obs)) return [];
  return obs.map((o) => ({
    kind: o.kind,
    priority: o.priority,
    status: o.status,
    verification: o.verification,
    delivery: o.delivery,
    counts: o.counts,
    reasons: o.reasons,
  }));
}

async function evalArm(armName, distDir) {
  const { ProjectLifecycleController } = require(path.join(distDir, "utils/indexer/projectLifecycle"));
  const { ProjectQueryService } = require(path.join(distDir, "skills/projectQueryService"));
  const core = require(path.join(distDir, "native/codetraxisCore"));

  const out = { arm: armName, distDir, tasks: [] };

  for (const task of TASKS) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), `ct-h11-${armName}-${task.fixture}-`));
    const projDir = path.join(base, "project");
    const dataDir = path.join(base, "data");
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    task.builder(projDir);

    const lc = new ProjectLifecycleController({ dataDir, watch: false });
    try {
      const h = await lc.openProject(projDir, undefined, { dataDir, watch: false });
      await h.startupPromise;
      await lc.pipelineManager.waitForProjectIdle(h.canonicalRoot);
      const pid = lc.pipelineManager.getProjectPipelineStatus(h.canonicalRoot).projectId;
      const ks = lc.getKnowledgeService(h.canonicalRoot);
      const qs = new ProjectQueryService(lc);

      // 1. Pre-budget raw ContextPack (identical across budgets for the same query)
      const rawPack = await ks.buildProjectContext(task.query, {
        maxTokens: 4000,
        maxExcerpts: 8,
        deferTokenBudget: true,
      });
      const rawVerifiedKeys = [...new Set((rawPack.relationships ?? []).map(canonicalEdgeKey).filter(Boolean))];
      const rawExpectedEdgeHits = task.expectedFunctionalEdges.filter((k) => rawVerifiedKeys.includes(k));
      const rawFiles = (rawPack.relevantFiles ?? []).map((f) => f.relativePath);
      const rawFileHits = task.expectedFiles.filter((f) => rawFiles.includes(f));

      const taskReport = {
        id: task.id,
        preBudget: {
          fileRecall: `${rawFileHits.length}/${task.expectedFiles.length}`,
          missingFiles: task.expectedFiles.filter((f) => !rawFiles.includes(f)),
          totalRels: (rawPack.relationships ?? []).length,
          verifiedRels: (rawPack.relationships ?? []).filter((r) => Boolean(r.verifiedSite)).length,
          unverifiedRels: (rawPack.relationships ?? []).filter((r) => !r.verifiedSite).length,
          groundTruthEdgeRecall: `${rawExpectedEdgeHits.length}/${task.expectedFunctionalEdges.length}`,
          verifiedEdgeKeys: rawVerifiedKeys,
          missingGroundTruthEdges: task.expectedFunctionalEdges.filter((k) => !rawVerifiedKeys.includes(k)),
          excerpts: (rawPack.excerpts ?? []).length,
          axiosEvidenceCount: rawPack.frameworkEvidence?.evidence?.length ?? 0,
          obligations: summarizeObligations(rawPack.evidenceCoverage?.obligations),
          sufficiency: rawPack.evidenceCoverage?.sufficiency ?? null,
        },
        byBudget: {},
      };

      // 2. Post-budget ContextPack & Navigate at 1500, 2000, 4000
      for (const maxTokens of BUDGETS) {
        const t0 = performance.now();
        const packResp = await qs.buildContext({
          projectId: pid,
          query: task.query,
          maxTokens,
          maxExcerpts: 8,
        });
        const packMs = Number((performance.now() - t0).toFixed(2));
        const cp = packResp.contextPack;
        const p1Bytes = Buffer.byteLength(JSON.stringify(packResp), "utf8");
        const p1Files = (cp.relevantFiles ?? []).map((f) => f.relativePath);
        const p1Rels = cp.relationships ?? [];
        const p1Verified = p1Rels.filter((r) => Boolean(r.verifiedSite));
        const p1VerifiedKeys = [...new Set(p1Verified.map(canonicalEdgeKey).filter(Boolean))];
        const p1GtHits = task.expectedFunctionalEdges.filter((k) => p1VerifiedKeys.includes(k));
        const p1Excerpts = cp.excerpts ?? [];
        const p1Fw = cp.frameworkEvidence?.evidence ?? [];

        // Follow continuation pages to measure cumulative delivery
        let cumBytes = p1Bytes;
        let contPages = 0;
        let cursor = cp.continuation?.cursor ?? null;
        const cumVerifiedKeys = new Set(p1VerifiedKeys);
        const cumFiles = new Set(p1Files);
        const cumFwCount = new Set(p1Fw.map((e) => e.evidenceId));
        const deferredKinds = {};
        while (cursor && contPages < 12) {
          const pg = await qs.continueEvidence({ projectId: pid, cursor, maxTokens });
          contPages++;
          cumBytes += Buffer.byteLength(JSON.stringify(pg), "utf8");
          for (const ev of pg.evidence ?? []) {
            deferredKinds[ev.kind] = (deferredKinds[ev.kind] || 0) + 1;
            if (ev.kind === "relationship" && ev.item?.verifiedSite) {
              const k = canonicalEdgeKey(ev.item);
              if (k) cumVerifiedKeys.add(k);
            }
            if (ev.kind === "framework" && ev.item?.evidenceId) {
              cumFwCount.add(ev.item.evidenceId);
            }
            if (ev.item?.relativePath) cumFiles.add(ev.item.relativePath);
          }
          cursor = pg.nextCursor ?? null;
        }
        const cumGtHits = task.expectedFunctionalEdges.filter((k) => cumVerifiedKeys.has(k));

        // Navigate at the same budget
        const navResp = await qs.navigate({ projectId: pid, query: task.query, maxTokens });
        const nav = navResp.navigation;
        const navBytes = Buffer.byteLength(JSON.stringify(navResp), "utf8");
        const navFiles = (nav.files ?? []).map((f) => f.relativePath);
        const navRels = nav.relationships ?? [];
        const navVerified = navRels.filter((r) => Boolean(r.verifiedSite));
        const navVerifiedKeys = [...new Set(navVerified.map(canonicalEdgeKey).filter(Boolean))];
        const navGtHits = task.expectedFunctionalEdges.filter((k) => navVerifiedKeys.includes(k));

        taskReport.byBudget[String(maxTokens)] = {
          contextPack: {
            latencyMs: packMs,
            p1Bytes,
            p1EstTokens: Math.ceil(p1Bytes / 4),
            cumBytes,
            cumEstTokens: Math.ceil(cumBytes / 4),
            continuationPages: contPages,
            deferredKinds,
            p1FileRecall: `${task.expectedFiles.filter((f) => p1Files.includes(f)).length}/${task.expectedFiles.length}`,
            missingP1Files: task.expectedFiles.filter((f) => !p1Files.includes(f)),
            p1VerifiedRels: `${p1Verified.length}/${p1Rels.length}`,
            p1GtEdgeRecall: `${p1GtHits.length}/${task.expectedFunctionalEdges.length}`,
            cumGtEdgeRecall: `${cumGtHits.length}/${task.expectedFunctionalEdges.length}`,
            p1VerifiedEdgeKeys: p1VerifiedKeys,
            missingP1GtEdges: task.expectedFunctionalEdges.filter((k) => !p1VerifiedKeys.includes(k)),
            p1Excerpts: p1Excerpts.length,
            p1AxiosCount: p1Fw.length,
            p1AxiosKinds: p1Fw.map((e) => `${e.facet}:${e.kind}`),
            cumAxiosCount: cumFwCount.size,
            obligations: summarizeObligations(cp.evidenceCoverage?.obligations),
            sufficiency: cp.evidenceCoverage?.sufficiency ?? null,
          },
          navigate: {
            p1Bytes: navBytes,
            p1EstTokens: Math.ceil(navBytes / 4),
            p1FileRecall: `${task.expectedFiles.filter((f) => navFiles.includes(f)).length}/${task.expectedFiles.length}`,
            missingP1Files: task.expectedFiles.filter((f) => !navFiles.includes(f)),
            p1VerifiedRels: `${navVerified.length}/${navRels.length}`,
            p1GtEdgeRecall: `${navGtHits.length}/${task.expectedFunctionalEdges.length}`,
            hasTransportEvidence: Boolean(nav.transportEvidence),
            obligations: summarizeObligations(nav.coverage?.taskEvidence?.obligations),
            sufficiency: nav.coverage?.sufficiency ?? null,
          },
        };
      }
      out.tasks.push(taskReport);
    } finally {
      await lc.shutdown().catch(() => {});
      await core.closeAllProjectStorages().catch(() => {});
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
  return out;
}

(async () => {
  const args = process.argv.slice(2);
  const pairs = [];
  for (let i = 0; i < args.length; i += 2) {
    pairs.push([args[i], path.resolve(args[i + 1])]);
  }
  const results = [];
  for (const [name, dist] of pairs) {
    results.push(await evalArm(name, dist));
  }
  console.log(JSON.stringify(results, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
