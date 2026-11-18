import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const clientRequire = createRequire(path.resolve("client/package.json"));
const esbuild = clientRequire("esbuild");
const React = clientRequire("react");
const { Provider } = clientRequire("react-redux");
const { renderToStaticMarkup } = clientRequire("react-dom/server");

const OUT_DIR = path.resolve("client/node_modules/.cache/p9-ui-test");
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const cssMockPlugin = {
  name: "css-modules-mock",
  setup(build) {
    build.onResolve({ filter: /\.module\.css$/ }, (args) => ({
      path: args.path,
      namespace: "css-mock",
    }));
    build.onLoad({ filter: /.*/, namespace: "css-mock" }, () => ({
      contents:
        "export default new Proxy({}, { get: (_t, prop) => String(prop) });",
      loader: "js",
    }));
  },
};

await esbuild.build({
  entryPoints: {
    store: path.resolve("client/src/redux/Store.ts"),
    indexingSlice: path.resolve("client/src/redux/indexingSlice/IndexingSlice.ts"),
    debugSlice: path.resolve("client/src/redux/debugSlice/DebugSlice.ts"),
    badge: path.resolve("client/src/components/home/indexingStatus/IndexingStatusBadge.tsx"),
    panel: path.resolve("client/src/components/home/indexingStatus/IndexingDetailsPanel.tsx"),
  },
  outdir: OUT_DIR,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  jsx: "automatic",
  external: ["react", "react-dom", "react-redux", "@reduxjs/toolkit", "axios"],
  plugins: [cssMockPlugin],
});

const { configureStore } = clientRequire("@reduxjs/toolkit");
const storeMod = await import(pathToFileURL(path.join(OUT_DIR, "store.js")).href);
const sliceMod = await import(pathToFileURL(path.join(OUT_DIR, "indexingSlice.js")).href);
const debugMod = await import(pathToFileURL(path.join(OUT_DIR, "debugSlice.js")).href);
const badgeMod = await import(pathToFileURL(path.join(OUT_DIR, "badge.js")).href);
const panelMod = await import(pathToFileURL(path.join(OUT_DIR, "panel.js")).href);

const { default: AppStore } = storeMod;
const {
  setSelectedIndexingProject,
  setIndexingConnectionStatus,
  setIndexingSnapshot,
  applyIndexingEvent,
  setIndexingDetailsOpen,
  dismissIndexingNotification,
  selectActiveIndexingSnapshot,
  selectActiveIndexingConnectionStatus,
  selectIndexingNotification,
} = sliceMod;
const { IndexingStatusBadge } = badgeMod;
const { IndexingDetailsPanel } = panelMod;

const STAGE_IDS = [
  "project-discovery",
  "file-classification",
  "source-parsing",
  "symbol-index",
  "dependency-index",
  "project-graph",
  "knowledge-index",
];

function makeStage(stageId, order, status = "completed", extra = {}) {
  return {
    stageId,
    displayName: stageId,
    order,
    version: 1,
    status,
    isIncremental: false,
    reusedOnRestart: false,
    recoveredFromCrash: false,
    startedAtMs: 1000,
    updatedAtMs: 1100,
    completedAtMs: status === "completed" ? 1100 : null,
    inputRevision: 1,
    outputRevision: status === "completed" ? 1 : 0,
    retryCount: 0,
    progress: {
      processedItems: status === "completed" ? 10 : 0,
      totalItems: status === "completed" ? 10 : null,
      createdItems: 0,
      updatedItems: 0,
      deletedItems: 0,
      reusedItems: 0,
      skippedItems: 0,
      failedItems: 0,
      warningsCount: 0,
      progressPercent: status === "completed" ? 100 : null,
      phase: status,
      message: null,
      ...(extra.progress ?? {}),
    },
    errorSummary: extra.errorSummary ?? null,
    invalidationReason: extra.invalidationReason ?? null,
  };
}

function makeSnapshot(projectId, overallStatus, stages, extra = {}) {
  return {
    projectId,
    storageProjectId: `${projectId}-storage`,
    projectName: `Project-${projectId}`,
    overallStatus,
    isInitialIndexing: extra.isInitialIndexing ?? false,
    reusedExistingIndex: extra.reusedExistingIndex ?? false,
    recoveredFromInterruption: extra.recoveredFromInterruption ?? false,
    completedStages: stages.filter((s) => s.status === "completed").length,
    totalStages: stages.length,
    currentStageId: stages.find((s) => s.status === "running")?.stageId ?? null,
    startedAt: 1000,
    updatedAt: 1200,
    readyAt: overallStatus === "ready" ? 1200 : null,
    revision: extra.revision ?? 1,
    eventSequence: extra.eventSequence ?? 1,
    stages,
    warnings: extra.warnings ?? [],
    errors: extra.errors ?? [],
  };
}

function createIsolatedStore() {
  return configureStore({
    reducer: {
      indexingReducer: sliceMod.default,
      debugReducer: debugMod.default,
    },
  });
}

function renderWithStore(store, element) {
  return renderToStaticMarkup(React.createElement(Provider, { store }, element));
}

function runAllOverallAndStageStatusRenderTests() {
  console.log("[1/5] UI rendering across all 8 overall project statuses & all 8 stage statuses...");
  const overallStatuses = [
    ["initializing", "Initializing"],
    ["indexing", "Indexing"],
    ["updating", "Updating index"],
    ["ready", "Ready"],
    ["partially_ready", "Partially ready"],
    ["stale", "Stale"],
    ["failed", "Failed"],
    ["stopped", "Stopped"],
  ];

  for (const [status, expectedLabel] of overallStatuses) {
    const store = createIsolatedStore();
    const stages = STAGE_IDS.map((id, i) =>
      makeStage(id, i, status === "ready" ? "completed" : i === 0 ? "running" : "pending")
    );
    store.dispatch(setSelectedIndexingProject("proj-a"));
    store.dispatch(setIndexingSnapshot(makeSnapshot("proj-a", status, stages)));

    const badgeHtml = renderWithStore(store, React.createElement(IndexingStatusBadge));
    assert.ok(badgeHtml.includes(expectedLabel), `Badge should render '${expectedLabel}' for '${status}'`);
    assert.ok(badgeHtml.includes('data-testid="indexing-status-badge"'));
  }

  // Test all 8 stage statuses inside open IndexingDetailsPanel
  const stageStatuses = [
    ["completed", "Completed", false],
    ["running", "Running", false],
    ["queued", "Queued", false],
    ["pending", "Pending", false],
    ["failed", "Failed", true],
    ["cancelled", "Cancelled", true],
    ["stale", "Stale", false],
    ["blocked", "Blocked", false],
  ];

  const store = createIsolatedStore();
  const stages = [
    makeStage(STAGE_IDS[0], 0, "completed"),
    makeStage(STAGE_IDS[1], 1, "running", {
      progress: { processedItems: 50, totalItems: 100, progressPercent: 50 },
    }),
    makeStage(STAGE_IDS[2], 2, "queued"),
    makeStage(STAGE_IDS[3], 3, "pending"),
    makeStage(STAGE_IDS[4], 4, "failed", { errorSummary: "Missing dependency entry" }),
    makeStage(STAGE_IDS[5], 5, "cancelled"),
    makeStage(STAGE_IDS[6], 6, "stale"),
  ];
  // Add an 8th synthetic stage slot check via blocked status
  stages[3] = makeStage(STAGE_IDS[3], 3, "blocked");
  store.dispatch(setSelectedIndexingProject("proj-stages"));
  store.dispatch(
    setIndexingSnapshot(
      makeSnapshot("proj-stages", "failed", stages, {
        reusedExistingIndex: true,
        recoveredFromInterruption: true,
        warnings: [{ stageId: "source-parsing", kind: "syntax", count: 2, message: "2 syntax issues" }],
        errors: [{ stageId: STAGE_IDS[4], message: "Missing dependency entry", retryable: true }],
      })
    )
  );
  store.dispatch(setIndexingDetailsOpen(true));

  const panelHtml = renderWithStore(
    store,
    React.createElement(IndexingDetailsPanel, { onRetryStage: async () => {} })
  );

  for (const id of STAGE_IDS) {
    assert.ok(panelHtml.includes(`data-testid="stage-row-${id}"`), `Missing stage row ${id}`);
  }
  for (const [stStatus, stLabel] of stageStatuses) {
    if (stStatus === "pending") continue; // replaced slot 3 with blocked; test pending separately below
    assert.ok(panelHtml.includes(stLabel), `Panel should render stage label '${stLabel}'`);
  }
  assert.ok(panelHtml.includes("50 / 100 items"));
  assert.ok(panelHtml.includes('aria-valuenow="50"'));
  assert.ok(panelHtml.includes("Existing index reused"));
  assert.ok(panelHtml.includes("Recovered after restart"));
  assert.ok(panelHtml.includes("Missing dependency entry"));
  assert.ok(panelHtml.includes("Warnings (1)"));
  // Retry button appears ONLY for failed & cancelled stages (2 times here)
  const retryButtonCount = (panelHtml.match(/>Retry</g) || []).length;
  assert.equal(retryButtonCount, 2, "Retry button must render ONLY on failed and cancelled stages");

  // Pending-only check & unknown total (indeterminate progress bar, no fake percentage)
  const storeIndet = createIsolatedStore();
  const indetStages = [
    makeStage(STAGE_IDS[0], 0, "running", {
      progress: { processedItems: 34, totalItems: null, progressPercent: null, reusedItems: 5, skippedItems: 2, failedItems: 1 },
    }),
    ...STAGE_IDS.slice(1).map((id, i) => makeStage(id, i + 1, "pending")),
  ];
  storeIndet.dispatch(setSelectedIndexingProject("proj-indet"));
  storeIndet.dispatch(setIndexingSnapshot(makeSnapshot("proj-indet", "indexing", indetStages)));
  storeIndet.dispatch(setIndexingDetailsOpen(true));
  const indetHtml = renderWithStore(
    storeIndet,
    React.createElement(IndexingDetailsPanel, { onRetryStage: async () => {} })
  );
  assert.ok(indetHtml.includes("Pending"));
  assert.ok(indetHtml.includes("34 items"));
  assert.ok(!indetHtml.includes("aria-valuenow="), "Indeterminate progress must NOT fabricate aria-valuenow percentage");
  assert.ok(indetHtml.includes("Reused: 5"));
  assert.ok(indetHtml.includes("Skipped: 2"));
  assert.ok(indetHtml.includes("Failed: 1"));
}

function runSequenceMonotonicityAndMultiProjectIsolationTests() {
  console.log("[2/5] Redux slice: stale/duplicate event filtering & multi-project isolation...");
  const store = createIsolatedStore();
  const stagesA = STAGE_IDS.map((id, i) => makeStage(id, i, "running"));
  const stagesB = STAGE_IDS.map((id, i) => makeStage(id, i, "completed"));

  store.dispatch(
    setIndexingSnapshot(makeSnapshot("proj-A", "indexing", stagesA, { revision: 2, eventSequence: 10 }))
  );
  store.dispatch(
    setIndexingSnapshot(makeSnapshot("proj-B", "ready", stagesB, { revision: 5, eventSequence: 30 }))
  );
  store.dispatch(setSelectedIndexingProject("proj-A"));

  // Stale lower revision event on proj-A must be ignored
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_ready",
      projectId: "proj-A",
      storageProjectId: "proj-A-storage",
      canonicalRoot: "/tmp/a",
      overallStatus: "ready",
      isInitialIndexing: true,
      completedStages: 7,
      totalStages: 7,
      currentStageId: null,
      revision: 1,
      eventSequence: 999,
      timestamp: 2000,
    })
  );
  assert.equal(selectActiveIndexingSnapshot(store.getState()).overallStatus, "indexing");

  // Duplicate/lower eventSequence on same revision must be ignored
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_ready",
      projectId: "proj-A",
      storageProjectId: "proj-A-storage",
      canonicalRoot: "/tmp/a",
      overallStatus: "ready",
      isInitialIndexing: true,
      completedStages: 7,
      totalStages: 7,
      currentStageId: null,
      revision: 2,
      eventSequence: 10,
      timestamp: 2000,
    })
  );
  assert.equal(selectActiveIndexingSnapshot(store.getState()).overallStatus, "indexing");

  // Valid higher eventSequence on proj-A updates proj-A without touching proj-B
  store.dispatch(
    applyIndexingEvent({
      type: "stage_completed",
      projectId: "proj-A",
      storageProjectId: "proj-A-storage",
      canonicalRoot: "/tmp/a",
      overallStatus: "updating",
      isInitialIndexing: false,
      completedStages: 3,
      totalStages: 7,
      currentStageId: STAGE_IDS[3],
      revision: 2,
      eventSequence: 11,
      timestamp: 2100,
      stage: makeStage(STAGE_IDS[2], 2, "completed"),
    })
  );
  assert.equal(selectActiveIndexingSnapshot(store.getState()).overallStatus, "updating");

  // Switching to proj-B reads isolated proj-B snapshot cleanly
  store.dispatch(setSelectedIndexingProject("proj-B"));
  const activeB = selectActiveIndexingSnapshot(store.getState());
  assert.equal(activeB.projectId, "proj-B");
  assert.equal(activeB.overallStatus, "ready");
  assert.equal(activeB.revision, 5);
}

function runNotificationPolicyTests() {
  console.log("[3/5] Notification policy: initial start/ready toasts, incremental silence, failed error suppression...");
  const store = createIsolatedStore();
  store.dispatch(setSelectedIndexingProject("proj-N"));
  const initialStages = STAGE_IDS.map((id, i) => makeStage(id, i, "pending"));
  store.dispatch(
    setIndexingSnapshot(
      makeSnapshot("proj-N", "initializing", initialStages, {
        isInitialIndexing: true,
        revision: 1,
        eventSequence: 1,
      })
    )
  );
  assert.equal(selectIndexingNotification(store.getState()), null);

  // Initial indexing started -> triggers info notification once
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_started",
      projectId: "proj-N",
      storageProjectId: "proj-N-storage",
      canonicalRoot: "/tmp/n",
      overallStatus: "indexing",
      isInitialIndexing: true,
      completedStages: 0,
      totalStages: 7,
      currentStageId: STAGE_IDS[0],
      revision: 1,
      eventSequence: 2,
      timestamp: 1010,
    })
  );
  const startNotice = selectIndexingNotification(store.getState());
  assert.equal(startNotice?.kind, "info");
  assert.equal(startNotice?.message, "Project indexing started");

  // Ready completion -> triggers success notification once
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_ready",
      projectId: "proj-N",
      storageProjectId: "proj-N-storage",
      canonicalRoot: "/tmp/n",
      overallStatus: "ready",
      isInitialIndexing: true,
      completedStages: 7,
      totalStages: 7,
      currentStageId: null,
      revision: 1,
      eventSequence: 3,
      timestamp: 1500,
    })
  );
  const readyNotice = selectIndexingNotification(store.getState());
  assert.equal(readyNotice?.kind, "success");
  assert.equal(readyNotice?.message, "Project indexed successfully");

  store.dispatch(dismissIndexingNotification());
  assert.equal(selectIndexingNotification(store.getState()), null);

  // Subsequent incremental edit -> updating -> ready must NOT spam full indexing toasts
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_updated",
      projectId: "proj-N",
      storageProjectId: "proj-N-storage",
      canonicalRoot: "/tmp/n",
      overallStatus: "updating",
      isInitialIndexing: false,
      completedStages: 5,
      totalStages: 7,
      currentStageId: STAGE_IDS[5],
      revision: 2,
      eventSequence: 4,
      timestamp: 2000,
    })
  );
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_ready",
      projectId: "proj-N",
      storageProjectId: "proj-N-storage",
      canonicalRoot: "/tmp/n",
      overallStatus: "ready",
      isInitialIndexing: false,
      completedStages: 7,
      totalStages: 7,
      currentStageId: null,
      revision: 2,
      eventSequence: 5,
      timestamp: 2100,
    })
  );
  assert.equal(selectIndexingNotification(store.getState()), null, "Incremental update must not re-fire initial toast");

  // Failed state must NOT show success toast and MUST surface error toast
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_failed",
      projectId: "proj-N",
      storageProjectId: "proj-N-storage",
      canonicalRoot: "/tmp/n",
      overallStatus: "failed",
      isInitialIndexing: false,
      completedStages: 2,
      totalStages: 7,
      currentStageId: STAGE_IDS[2],
      revision: 3,
      eventSequence: 6,
      timestamp: 2500,
      stage: makeStage(STAGE_IDS[2], 2, "failed", { errorSummary: "Disk full" }),
    })
  );
  const failNotice = selectIndexingNotification(store.getState());
  assert.equal(failNotice?.kind, "error");
  assert.ok(failNotice?.message.includes("Disk full"));
}

function runReloadAndDebugIsolationTests() {
  console.log("[4/5] Reload snapshot recovery & Debug Console/Network Redux isolation...");
  const store = AppStore;
  const freshSnap = makeSnapshot(
    "proj-reload",
    "ready",
    STAGE_IDS.map((id, i) => makeStage(id, i, "completed")),
    { revision: 9, eventSequence: 42 }
  );
  store.dispatch(setSelectedIndexingProject("proj-reload"));
  store.dispatch(setIndexingConnectionStatus({ projectId: "proj-reload", status: "connected" }));
  store.dispatch(setIndexingSnapshot(freshSnap));

  assert.equal(selectActiveIndexingConnectionStatus(store.getState()), "connected");
  assert.equal(selectActiveIndexingSnapshot(store.getState()).revision, 9);

  // Verify Debug Console / Network runtime slice stays completely empty & isolated from indexing events!
  const debugState = store.getState().debugReducer;
  assert.equal(debugState.events.length, 0, "Indexing events must NEVER leak into Debug Console/Network timeline");
  assert.equal(debugState.connectionStatus, "disconnected");
  assert.equal(debugState.agentStatus, "not-installed");
}

function runBadgeDismissAndEmptyStateTests() {
  console.log("[5/5] Unselected / empty snapshot badge behavior & Stopped state...");
  const store = createIsolatedStore();
  const emptyBadge = renderWithStore(store, React.createElement(IndexingStatusBadge));
  assert.equal(emptyBadge, "", "Badge must render nothing before a project snapshot exists");

  store.dispatch(setSelectedIndexingProject("proj-stop"));
  store.dispatch(
    setIndexingSnapshot(
      makeSnapshot("proj-stop", "indexing", STAGE_IDS.map((id, i) => makeStage(id, i, "running")), {
        revision: 1,
        eventSequence: 1,
      })
    )
  );
  store.dispatch(
    applyIndexingEvent({
      type: "indexing_stopped",
      projectId: "proj-stop",
      storageProjectId: "proj-stop-storage",
      canonicalRoot: "/tmp/stop",
      overallStatus: "stopped",
      isInitialIndexing: true,
      completedStages: 0,
      totalStages: 7,
      currentStageId: null,
      revision: 1,
      eventSequence: 2,
      timestamp: 3000,
    })
  );
  assert.equal(selectActiveIndexingSnapshot(store.getState()).overallStatus, "stopped");
  assert.equal(selectActiveIndexingConnectionStatus(store.getState()), "disconnected");
}

runAllOverallAndStageStatusRenderTests();
runSequenceMonotonicityAndMultiProjectIsolationTests();
runNotificationPolicyTests();
runReloadAndDebugIsolationTests();
runBadgeDismissAndEmptyStateTests();

fs.rmSync(OUT_DIR, { recursive: true, force: true });
console.log("ALL Phase 9 frontend Redux/UI indexing tests PASSED.");
