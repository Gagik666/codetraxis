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
const { configureStore } = clientRequire("@reduxjs/toolkit");

const OUT_DIR = path.resolve("client/node_modules/.cache/p10-ui-test");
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
      contents: "export default new Proxy({}, { get: (_t, prop) => String(prop) });",
      loader: "js",
    }));
  },
};

try {
  await esbuild.build({
    entryPoints: {
      store: path.resolve("client/src/redux/Store.ts"),
      graphSlice: path.resolve("client/src/redux/graphSlice/GraphSlice.ts"),
      debugSlice: path.resolve("client/src/redux/debugSlice/DebugSlice.ts"),
      fileSlice: path.resolve("client/src/redux/fileSlice/FileSlice.ts"),
      indexingSlice: path.resolve("client/src/redux/indexingSlice/IndexingSlice.ts"),
      layoutEngine: path.resolve(
        "client/src/components/home/debugPanel/components/ProjectGraph/layout/graphLayoutEngine.ts"
      ),
      detailsPanel: path.resolve(
        "client/src/components/home/debugPanel/components/ProjectGraph/GraphDetailsPanel.tsx"
      ),
      leftNav: path.resolve(
        "client/src/components/home/debugPanel/components/ProjectGraph/GraphLeftNavigator.tsx"
      ),
      toolbar: path.resolve(
        "client/src/components/home/debugPanel/components/ProjectGraph/GraphToolbar.tsx"
      ),
      leftMenu: path.resolve("client/src/components/home/leftMenu/LeftMenu.tsx"),
      debugPanel: path.resolve("client/src/components/home/debugPanel/DebugPanel.tsx"),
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

  const storeMod = await import(pathToFileURL(path.join(OUT_DIR, "store.js")).href);
  const graphMod = await import(pathToFileURL(path.join(OUT_DIR, "graphSlice.js")).href);
  const debugMod = await import(pathToFileURL(path.join(OUT_DIR, "debugSlice.js")).href);
  const fileMod = await import(pathToFileURL(path.join(OUT_DIR, "fileSlice.js")).href);
  const indexingMod = await import(pathToFileURL(path.join(OUT_DIR, "indexingSlice.js")).href);
  const layoutMod = await import(pathToFileURL(path.join(OUT_DIR, "layoutEngine.js")).href);
  const detailsMod = await import(pathToFileURL(path.join(OUT_DIR, "detailsPanel.js")).href);
  const leftNavMod = await import(pathToFileURL(path.join(OUT_DIR, "leftNav.js")).href);
  const toolbarMod = await import(pathToFileURL(path.join(OUT_DIR, "toolbar.js")).href);
  const leftMenuMod = await import(pathToFileURL(path.join(OUT_DIR, "leftMenu.js")).href);
  const debugPanelMod = await import(pathToFileURL(path.join(OUT_DIR, "debugPanel.js")).href);

  const {
    setActiveGraphProject,
    setGraphLoading,
    setGraphError,
    setGraphOverviewLoaded,
    mergeNeighborhoodLoaded,
    collapseGraphNode,
    selectGraphNode,
    setNodeDetailsLoaded,
    setGraphFilters,
    resetGraphFilters,
    setPathTraceMode,
    setPathTraceEndpoints,
    setPathTraceResult,
    markProjectGraphStale,
    selectActiveGraphEntry,
    selectVisibleSubgraph,
  } = graphMod;

  function makeTestStore() {
    return configureStore({
      reducer: {
        graphReducer: graphMod.default,
        debugReducer: debugMod.default,
        fileReducer: fileMod.default,
        indexingReducer: indexingMod.default,
        treeReducer: (state = { tree: null, projectId: "proj-1", loading: false }) => state,
      },
    });
  }

  function sampleNode(nodeId, nodeType, label, extra = {}) {
    return {
      nodeId,
      nodeType,
      entityType: nodeType,
      entityId: extra.entityId ?? nodeId,
      label,
      fileId: extra.fileId ?? null,
      relativePath: extra.relativePath ?? null,
      parentDir: extra.parentDir ?? null,
      language: extra.language ?? "typescript",
      fileRole: extra.fileRole ?? "source",
      symbolKind: extra.symbolKind ?? null,
      semanticRole: extra.semanticRole ?? null,
      isExported: extra.isExported ?? true,
      isTest: false,
      packageName: extra.packageName ?? null,
      navigation: extra.navigation ?? null,
    };
  }

  function sampleEdge(edgeId, fromNodeId, toNodeId, edgeType, extra = {}) {
    return {
      edgeId,
      fromNodeId,
      toNodeId,
      edgeType,
      sourceRecordId: edgeId,
      sourceSpecifier: extra.sourceSpecifier ?? null,
      dependencyKind: extra.dependencyKind ?? null,
      resolutionStatus: extra.resolutionStatus ?? "resolved_internal",
      isTypeOnly: extra.isTypeOnly ?? false,
      importedName: extra.importedName ?? null,
      localName: extra.localName ?? null,
      sourceExportName: extra.sourceExportName ?? null,
      startLine: extra.startLine ?? null,
      resolvedPackageName: extra.resolvedPackageName ?? null,
      diagnostic: extra.diagnostic ?? null,
    };
  }

  const dummyStats = {
    projectId: "proj-1",
    projectNodeCount: 1,
    directoryNodeCount: 1,
    fileNodeCount: 2,
    symbolNodeCount: 2,
    externalPackageNodeCount: 1,
    totalNodeCount: 7,
    containsDirectoryEdgeCount: 1,
    containsFileEdgeCount: 2,
    declaresSymbolEdgeCount: 2,
    containsSymbolEdgeCount: 0,
    importsModuleEdgeCount: 1,
    reexportsModuleEdgeCount: 0,
    dependsOnPackageEdgeCount: 1,
    importsSymbolEdgeCount: 1,
    unresolvedDependencyCount: 1,
    totalEdgeCount: 9,
    trackedFileStateCount: 2,
    durationMs: 1,
  };

  console.log("[1/5] Node types, edge types, duplicate prevention & selection highlighting...");
  const store = makeTestStore();
  store.dispatch(setActiveGraphProject("proj-1"));

  const nProj = sampleNode("proj:p1", "project", "MyApp");
  const nDir = sampleNode("dir:src", "directory", "src", { relativePath: "src" });
  const nFileA = sampleNode("file:1", "file", "App.tsx", { fileId: 1, relativePath: "src/App.tsx", language: "tsx" });
  const nFileB = sampleNode("file:2", "file", "useAuth.ts", { fileId: 2, relativePath: "src/useAuth.ts" });
  const nSymComp = sampleNode("sym:s1", "symbol", "App", {
    fileId: 1,
    relativePath: "src/App.tsx",
    symbolKind: "function",
    semanticRole: "react_component",
    navigation: { filePath: "src/App.tsx", fileId: 1, startLine: 10, startColumn: 1, endLine: 20, endColumn: 2 },
  });
  const nSymHook = sampleNode("sym:s2", "symbol", "useAuth", {
    fileId: 2,
    relativePath: "src/useAuth.ts",
    symbolKind: "function",
    semanticRole: "react_hook",
  });
  const nPkg = sampleNode("pkg:react", "external_package", "react", { packageName: "react", language: null, fileRole: null });

  const eDir = sampleEdge("e:dir", "proj:p1", "dir:src", "contains_directory");
  const eFileA = sampleEdge("e:fa", "dir:src", "file:1", "contains_file");
  const eImp = sampleEdge("e:imp", "file:1", "file:2", "imports_module", { sourceSpecifier: "./useAuth", startLine: 2 });
  const ePkg = sampleEdge("e:pkg", "file:1", "pkg:react", "depends_on_package", {
    sourceSpecifier: "react",
    resolutionStatus: "resolved_external",
    resolvedPackageName: "react",
    startLine: 1,
  });
  const eUnres = sampleEdge("e:unres", "file:1", null, "unresolved_dependency", {
    sourceSpecifier: "./missingMod",
    resolutionStatus: "unresolved",
    startLine: 3,
    diagnostic: "Cannot resolve './missingMod'",
  });

  store.dispatch(
    setGraphOverviewLoaded({
      projectId: "proj-1",
      storageProjectId: "p1",
      projectName: "MyApp",
      graphRevision: 2,
      graphStatus: "completed",
      stale: false,
      rootNodeId: "proj:p1",
      nodes: [nProj, nDir, nFileA, nFileB, nSymComp, nSymHook, nPkg, nFileA], // intentional duplicate nFileA
      edges: [eDir, eFileA, eImp, ePkg, eUnres, eImp], // intentional duplicate eImp
      unresolvedDependencies: [],
      stats: dummyStats,
      truncated: false,
      truncationReason: null,
    })
  );

  let entry = selectActiveGraphEntry(store.getState());
  assert.equal(entry.nodeOrder.length, 7, "Duplicate nodeId must be deduplicated");
  assert.equal(entry.edgeOrder.length, 5, "Duplicate edgeId must be deduplicated");

  // Single click selection highlights connected nodes & edges
  store.dispatch(selectGraphNode({ projectId: "proj-1", nodeId: "file:1" }));
  let vis = selectVisibleSubgraph(store.getState());
  assert.ok(vis.highlightedNodeIds.has("file:1"));
  assert.ok(vis.highlightedNodeIds.has("file:2"));
  assert.ok(vis.highlightedNodeIds.has("pkg:react"));
  assert.ok(vis.highlightedEdgeIds.has("e:imp"));
  assert.ok(vis.highlightedEdgeIds.has("e:unres"));

  console.log("[2/5] Filters (nodeTypes, symbolKinds, edgeCategories, dependencyStatuses) & empty state...");
  // Filter symbols to components only
  store.dispatch(setGraphFilters({ projectId: "proj-1", filters: { symbolKinds: ["component"] } }));
  vis = selectVisibleSubgraph(store.getState());
  assert.ok(vis.visibleNodeIds.has("sym:s1"), "Component symbol should pass component filter");
  assert.ok(!vis.visibleNodeIds.has("sym:s2"), "Hook symbol filtered out by component-only filter");

  // Filter dependencyStatuses to unresolved only
  store.dispatch(
    setGraphFilters({
      projectId: "proj-1",
      filters: { symbolKinds: [], dependencyStatuses: ["unresolved"] },
    })
  );
  vis = selectVisibleSubgraph(store.getState());
  assert.equal(vis.edges.length, 1);
  assert.equal(vis.edges[0].edgeId, "e:unres");

  // Empty nodeTypes filter -> 0 visible nodes
  store.dispatch(setGraphFilters({ projectId: "proj-1", filters: { nodeTypes: [] } }));
  vis = selectVisibleSubgraph(store.getState());
  assert.equal(vis.nodes.length, 0);

  store.dispatch(resetGraphFilters("proj-1"));
  vis = selectVisibleSubgraph(store.getState());
  assert.equal(vis.nodes.length, 7);

  console.log("[3/5] Neighborhood expand/collapse, stale revision guard & path tracing highlight...");
  const nLeaf = sampleNode("file:99", "file", "leafHelper.ts", { fileId: 99, relativePath: "src/leafHelper.ts" });
  const eLeaf = sampleEdge("e:leaf", "file:2", "file:99", "imports_module", { sourceSpecifier: "./leafHelper" });
  store.dispatch(
    mergeNeighborhoodLoaded({
      projectId: "proj-1",
      rootNodeId: "file:2",
      neighborhoodKey: "file:2:1:both@2",
      graphRevision: 2,
      graphStatus: "completed",
      stale: false,
      nodes: [nFileB, nLeaf],
      edges: [eLeaf],
      truncated: false,
      truncationReason: null,
    })
  );
  entry = selectActiveGraphEntry(store.getState());
  assert.equal(entry.nodeOrder.length, 8);
  assert.equal(entry.expandedNodeIds["file:2"], true);

  // Stale lower revision response must be ignored cleanly
  store.dispatch(
    mergeNeighborhoodLoaded({
      projectId: "proj-1",
      rootNodeId: "file:99",
      graphRevision: 1,
      graphStatus: "completed",
      stale: false,
      nodes: [sampleNode("file:stale", "file", "old.ts")],
      edges: [],
      truncated: false,
      truncationReason: null,
    })
  );
  assert.equal(selectActiveGraphEntry(store.getState()).nodesById["file:stale"], undefined);

  // Collapse file:2 removes unexpanded leaf neighbor file:99
  store.dispatch(collapseGraphNode({ projectId: "proj-1", nodeId: "file:2" }));
  entry = selectActiveGraphEntry(store.getState());
  assert.equal(entry.nodesById["file:99"], undefined, "Collapse prunes unshared unexpanded neighbor");
  assert.ok(entry.nodesById["file:2"], "Collapsed node itself remains visible");

  // Path trace highlighting
  store.dispatch(setPathTraceMode({ projectId: "proj-1", active: true }));
  store.dispatch(setPathTraceEndpoints({ projectId: "proj-1", fromNodeId: "file:1", toNodeId: "file:2" }));
  store.dispatch(
    setPathTraceResult({
      projectId: "proj-1",
      result: {
        found: true,
        fromNodeId: "file:1",
        toNodeId: "file:2",
        hopCount: 1,
        nodes: [nFileA, nFileB],
        edges: [eImp],
        visitedCount: 2,
        truncated: false,
        durationMs: 1,
        projectId: "proj-1",
        graphRevision: 2,
        stale: false,
      },
    })
  );
  vis = selectVisibleSubgraph(store.getState());
  assert.ok(vis.pathNodeIds.has("file:1") && vis.pathNodeIds.has("file:2"));
  assert.ok(vis.pathEdgeIds.has("e:imp"));

  // Multi-project isolation + stale mark
  store.dispatch(markProjectGraphStale({ projectId: "proj-1", stale: true, graphStatus: "stale" }));
  assert.equal(selectActiveGraphEntry(store.getState()).stale, true);
  store.dispatch(setActiveGraphProject("proj-2"));
  assert.equal(selectActiveGraphEntry(store.getState()).nodeOrder.length, 0);
  store.dispatch(setGraphError({ projectId: "proj-2", error: "Project graph unavailable" }));
  assert.equal(selectActiveGraphEntry(store.getState()).error, "Project graph unavailable");
  store.dispatch(setActiveGraphProject("proj-1"));

  console.log("[4/5] Layout engine (all 4 modes + coordinate preservation) & React component SSR rendering...");
  const reqNodes = vis.nodes.map((n) => ({
    nodeId: n.nodeId,
    nodeType: n.nodeType,
    label: n.label,
    parentDir: n.parentDir,
    relativePath: n.relativePath,
  }));
  const reqEdges = vis.edges.map((e) => ({
    fromNodeId: e.fromNodeId,
    toNodeId: e.toNodeId,
    edgeType: e.edgeType,
  }));

  for (const mode of ["dependency_flow", "directory_tree", "force", "radial"]) {
    const pos = layoutMod.computeGraphLayout({
      nodes: reqNodes,
      edges: reqEdges,
      mode,
      existingPositions: {},
      rootNodeId: "proj:p1",
      focusNodeId: "file:1",
    });
    for (const n of reqNodes) {
      assert.ok(Number.isFinite(pos[n.nodeId]?.x) && Number.isFinite(pos[n.nodeId]?.y), `Invalid pos in ${mode}`);
    }
  }

  // Coordinate preservation check when expanding incremental neighbor
  const existingPos = {
    "proj:p1": { x: 111, y: 222 },
    "file:1": { x: 333, y: 444 },
  };
  const preserved = layoutMod.computeGraphLayout({
    nodes: reqNodes,
    edges: reqEdges,
    mode: "dependency_flow",
    existingPositions: existingPos,
    preserveExisting: true,
  });
  assert.deepEqual(preserved["proj:p1"], { x: 111, y: 222 }, "Existing coordinates must be preserved cleanly");
  assert.deepEqual(preserved["file:1"], { x: 333, y: 444 }, "Existing coordinates must be preserved cleanly");
  assert.ok(Number.isFinite(preserved["file:2"]?.x), "New unpositioned nodes get placed near anchors");

  // Render Details Panel with node details & unresolved dependencies
  store.dispatch(
    setNodeDetailsLoaded({
      projectId: "proj-1",
      details: {
        projectId: "proj-1",
        storageProjectId: "p1",
        graphRevision: 2,
        graphStatus: "completed",
        stale: false,
        node: nFileA,
        incomingCount: 1,
        outgoingCount: 3,
        dependencyCount: 3,
        incomingEdges: [eFileA],
        outgoingEdges: [eImp, ePkg, eUnres],
        connectedNodes: [nDir, nFileB, nPkg],
        unresolvedDependencies: [
          {
            dependencyId: "u1",
            importerFileId: 1,
            importerNodeId: "file:1",
            importerRelativePath: "src/App.tsx",
            sourceSpecifier: "./missingMod",
            dependencyKind: "es_import",
            resolutionStatus: "unresolved",
            isTypeOnly: false,
            importedName: "foo",
            localName: "foo",
            startLine: 3,
            diagnostic: "Target missing",
            candidatePaths: ["src/missingMod.ts", "src/missingMod/index.ts"],
          },
        ],
        resolutionSummary: "1 unresolved or ambiguous import(s)",
      },
    })
  );

  const detailsHtml = renderToStaticMarkup(
    React.createElement(detailsMod.GraphDetailsPanel, {
      open: true,
      selectedNode: nFileA,
      details: selectActiveGraphEntry(store.getState()).selectedDetails,
      detailsLoading: false,
      expandingNodeId: null,
      isExpanded: false,
      unresolvedFallback: [],
      availableEditors: [
        { id: "cursor", label: "Cursor", available: true, isPreferred: true, executable: "/usr/local/bin/cursor" },
        { id: "vscode", label: "Visual Studio Code", available: true, isPreferred: false, executable: "/usr/local/bin/code" },
      ],
      preferredEditorId: "cursor",
      openingExternal: false,
      externalFeedback: { ok: true, message: "Opened in Cursor (L1:C1)" },
      onClose: () => {},
      onExpandNode: () => {},
      onCollapseNode: () => {},
      onFocusNode: () => {},
      onSelectConnectedNode: () => {},
      onOpenSource: () => {},
      onOpenInEditor: () => {},
      onSetPathFrom: () => {},
      onSetPathTo: () => {},
    })
  );
  assert.ok(detailsHtml.includes("Open Source"));
  assert.ok(detailsHtml.includes("Open in Cursor"));
  assert.ok(detailsHtml.includes("Cursor (Detected)"));
  assert.ok(detailsHtml.includes("graph-editor-select"));
  assert.ok(detailsHtml.includes("Opened in Cursor (L1:C1)"));
  assert.ok(detailsHtml.includes("./missingMod"));
  assert.ok(detailsHtml.includes("src/missingMod.ts"));
  assert.ok(detailsHtml.includes("Unresolved Dependencies (1)"));

  const noOriginDetailsHtml = renderToStaticMarkup(
    React.createElement(detailsMod.GraphDetailsPanel, {
      open: true,
      selectedNode: nFileA,
      details: selectActiveGraphEntry(store.getState()).selectedDetails,
      detailsLoading: false,
      expandingNodeId: null,
      isExpanded: false,
      unresolvedFallback: [],
      availableEditors: [
        { id: "vscode", label: "Visual Studio Code", available: true, isPreferred: false, executable: "/usr/local/bin/code" },
        { id: "cursor", label: "Cursor", available: true, isPreferred: false, executable: "/usr/local/bin/cursor" },
      ],
      preferredEditorId: null,
      openingExternal: false,
      externalFeedback: null,
      onClose: () => {},
      onExpandNode: () => {},
      onCollapseNode: () => {},
      onFocusNode: () => {},
      onSelectConnectedNode: () => {},
      onOpenSource: () => {},
      onOpenInEditor: () => {},
      onSetPathFrom: () => {},
      onSetPathTo: () => {},
    })
  );
  assert.equal(noOriginDetailsHtml.includes("(Detected)"), false, "Must not label fallback editor as Detected when origin is unknown");

  // Redesigned toolbar segmented layout controls
  const toolbarHtml = renderToStaticMarkup(
    React.createElement(toolbarMod.GraphToolbar, {
      searchQuery: "",
      searchResults: [],
      searchLoading: false,
      onSearchQueryChange: () => {},
      onSelectSearchResult: () => {},
      layoutMode: "radial",
      onLayoutModeChange: () => {},
      filters: {
        nodeTypes: ["file"],
        symbolKinds: ["component"],
        edgeCategories: ["imports"],
        dependencyStatuses: ["resolved"],
      },
      onFiltersChange: () => {},
      onResetFilters: () => {},
      pathModeActive: true,
      onTogglePathMode: () => {},
      leftNavOpen: true,
      onToggleLeftNav: () => {},
      detailsOpen: true,
      onToggleDetails: () => {},
      hasSelectedNode: true,
      onFocusSelected: () => {},
      onZoomIn: () => {},
      onZoomOut: () => {},
      onFitView: () => {},
      onResetLayout: () => {},
      onRefresh: () => {},
    })
  );
  assert.ok(toolbarHtml.includes("graph-layout-dependency_flow"));
  assert.ok(toolbarHtml.includes("graph-layout-directory_tree"));
  assert.ok(toolbarHtml.includes("graph-layout-force"));
  assert.ok(toolbarHtml.includes("graph-layout-radial"));

  // Left navigator render
  const navHtml = renderToStaticMarkup(
    React.createElement(leftNavMod.GraphLeftNavigator, {
      open: true,
      kind: "file",
      items: [{ node: nFileA, inDegree: 1, outDegree: 3 }],
      loading: false,
      stats: dummyStats,
      selectedNodeId: "file:1",
      onKindChange: () => {},
      onSelectCatalogItem: () => {},
      onClose: () => {},
    })
  );
  assert.ok(navHtml.includes("App.tsx"));
  assert.ok(navHtml.includes("2 files"));

  // Sidebar LeftMenu & DebugPanel tab check (Graph moved to LeftMenu; removed from DebugPanel!)
  console.log("[5/5] Sidebar Graph navigation + DebugPanel tabs preservation + loading states...");
  const fullStore = storeMod.default;
  const leftMenuHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      { store: fullStore },
      React.createElement(leftMenuMod.LeftMenu, { mode: "graph", onModeChange: () => {} })
    )
  );
  assert.ok(leftMenuHtml.includes("<button"));
  assert.ok(leftMenuHtml.includes('aria-pressed="true"'));
  assert.ok(leftMenuHtml.includes("left-menu-files"));
  assert.ok(leftMenuHtml.includes("left-menu-graph"));
  assert.ok(leftMenuHtml.includes("left-menu-debug"));

  const debugHtml = renderToStaticMarkup(
    React.createElement(Provider, { store: fullStore }, React.createElement(debugPanelMod.DebugPanel))
  );
  assert.ok(debugHtml.includes("debug-tab-all"));
  assert.ok(debugHtml.includes("debug-tab-network"));
  assert.ok(debugHtml.includes("debug-tab-console"));
  assert.equal(debugHtml.includes("debug-tab-graph"), false, "Graph must NOT appear in DebugPanel top tabs");
  assert.equal(fullStore.getState().debugReducer.events.length, 0);

  // Check loading state cleanly on store
  store.dispatch(setGraphLoading({ projectId: "proj-1", loading: true }));
  assert.equal(selectActiveGraphEntry(store.getState()).loading, true);

  console.log("ALL Phase 10 frontend Graph UI & Redux tests PASSED.");
} finally {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
}
