import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDispatch } from "react-redux";
import {
  graphApi,
  type GraphCatalogItem,
  type GraphNavigationTarget,
  type GraphNode,
  type GraphSearchItem,
} from "../../../../../axios/graph/graphApi";
import { type SupportedEditorId } from "../../../../../axios/editor/editorApi";
import { indexingApi } from "../../../../../axios/indexing/indexingApi";
import { useAppSelector } from "../../../../../hooks/redux/useRedux";
import { useExternalEditor } from "../../../../../hooks/useExternalEditor";
import type { AppDispatch } from "../../../../../redux/Store";
import { selectActiveIndexingSnapshot, selectSelectedIndexingProjectId } from "../../../../../redux/indexingSlice/IndexingSlice";
import {
  collapseGraphNode,
  markProjectGraphStale,
  mergeNeighborhoodLoaded,
  resetGraphFilters,
  resetGraphPositions,
  selectActiveGraphEntry,
  selectGraphNode,
  selectVisibleSubgraph,
  setActiveGraphProject,
  setFocusNode,
  setGraphError,
  setGraphFilters,
  setGraphLayoutMode,
  setGraphLoading,
  setGraphOverviewLoaded,
  setGraphPositions,
  setNodeDetailsLoaded,
  setNodeDetailsLoading,
  setPathTraceEndpoints,
  setPathTraceLoading,
  setPathTraceMode,
  setPathTraceResult,
  updateNodePosition,
  type GraphFiltersState,
  type GraphLayoutMode,
} from "../../../../../redux/graphSlice/GraphSlice";
import { computeGraphLayout, type ComputeLayoutRequest } from "./layout/graphLayoutEngine";
import type { LayoutWorkerResponse } from "./layout/graphLayoutWorker";
import { ProjectGraphCanvas, type ProjectGraphCanvasHandle } from "./ProjectGraphCanvas";
import { GraphToolbar } from "./GraphToolbar";
import { GraphLeftNavigator } from "./GraphLeftNavigator";
import { GraphDetailsPanel } from "./GraphDetailsPanel";
import styles from "./ProjectGraph.module.css";

interface ProjectGraphWorkspaceProps {
  preferredProjectId?: string | null;
  onNavigateToSource: (target: GraphNavigationTarget) => void;
}

function getAxiosErrorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const maybeResp = (err as { response?: { data?: { error?: { message?: string } } } }).response;
    const apiMsg = maybeResp?.data?.error?.message;
    if (apiMsg) return apiMsg;
  }
  return err instanceof Error ? err.message : "Failed to load Project Graph.";
}

export const ProjectGraphWorkspace = ({
  preferredProjectId = null,
  onNavigateToSource,
}: ProjectGraphWorkspaceProps) => {
  const dispatch = useDispatch<AppDispatch>();
  const indexingProjectId = useAppSelector(selectSelectedIndexingProjectId);
  const indexingSnapshot = useAppSelector(selectActiveIndexingSnapshot);
  const entry = useAppSelector(selectActiveGraphEntry);
  const visible = useAppSelector(selectVisibleSubgraph);

  const [fallbackProjectId, setFallbackProjectId] = useState<string | null>(null);
  const [leftNavOpen, setLeftNavOpen] = useState(true);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [catalogKind, setCatalogKind] = useState<
    "directory" | "file" | "symbol" | "external_package"
  >("file");
  const [catalogItems, setCatalogItems] = useState<GraphCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<GraphSearchItem[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);

  const {
    availableEditors,
    preferredEditorId,
    activeEditorId,
    selectEditor,
    opening: openingExternal,
    feedback: externalFeedback,
    clearFeedback: clearExternalFeedback,
    openInEditor,
  } = useExternalEditor();

  const canvasRef = useRef<ProjectGraphCanvasHandle | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const layoutJobIdRef = useRef(0);
  const pendingFitAfterLayoutRef = useRef(false);
  const inFlightControllerRef = useRef<AbortController | null>(null);

  const resolvedProjectId = preferredProjectId ?? indexingProjectId ?? fallbackProjectId;

  useEffect(() => {
    if (preferredProjectId || indexingProjectId) return;
    let active = true;
    indexingApi
      .fetchActiveProjects()
      .then((res) => {
        if (active && res.activeProjectId) {
          setFallbackProjectId(res.activeProjectId);
        }
      })
      .catch(() => {
        // Active project may still be starting
      });
    return () => {
      active = false;
    };
  }, [preferredProjectId, indexingProjectId]);

  useEffect(() => {
    dispatch(setActiveGraphProject(resolvedProjectId ?? null));
    return () => {
      inFlightControllerRef.current?.abort();
    };
  }, [resolvedProjectId, dispatch]);

  // Monitor Phase 9 indexing snapshot for graph staleness or revision bumps
  const indexingGraphStage = indexingSnapshot?.stages.find((s) => s.stageId === "project-graph");
  const indexingStageStatus = indexingGraphStage?.status ?? null;
  const indexingStageRev = indexingGraphStage?.outputRevision ?? 0;
  const entryGraphRev = entry?.graphRevision ?? 0;
  const entryStale = entry?.stale ?? false;
  const entryGraphStatus = entry?.graphStatus ?? "";

  useEffect(() => {
    if (!resolvedProjectId || !indexingStageStatus || entryGraphRev === 0) return;
    if (indexingStageStatus === "stale" || indexingStageStatus === "running") {
      if (!entryStale || entryGraphStatus !== indexingStageStatus) {
        dispatch(
          markProjectGraphStale({
            projectId: resolvedProjectId,
            stale: true,
            graphStatus: indexingStageStatus,
          })
        );
      }
    } else if (
      indexingStageStatus === "completed" &&
      indexingStageRev > entryGraphRev
    ) {
      if (!entryStale || entryGraphStatus !== "stale") {
        dispatch(
          markProjectGraphStale({
            projectId: resolvedProjectId,
            stale: true,
            graphStatus: "stale",
          })
        );
      }
    }
  }, [
    resolvedProjectId,
    indexingStageStatus,
    indexingStageRev,
    entryGraphRev,
    entryStale,
    entryGraphStatus,
    dispatch,
  ]);

  // Spawn reusable Web Worker for layout calculations
  useEffect(() => {
    if (typeof Worker === "undefined") return undefined;
    try {
      const worker = new Worker(new URL("./layout/graphLayoutWorker.ts", import.meta.url), {
        type: "module",
      });
      workerRef.current = worker;
      return () => {
        worker.terminate();
        workerRef.current = null;
      };
    } catch {
      return undefined;
    }
  }, []);

  // Recompute positions for newly added or unpositioned visible nodes via Worker
  const visibleNodeCount = visible.nodes.length;
  const layoutMode = entry?.layoutMode ?? "dependency_flow";
  const focusedNodeId = entry?.focusedNodeId ?? null;
  const rootNodeId = entry?.rootNodeId ?? null;

  useEffect(() => {
    if (!resolvedProjectId || !entry || visibleNodeCount === 0) return;
    const missingPositions = visible.nodes.some((n) => !entry.positionsById[n.nodeId]);
    if (!missingPositions && Object.keys(entry.positionsById).length > 0) {
      return;
    }

    const request: ComputeLayoutRequest = {
      nodes: visible.nodes.map((n) => ({
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        label: n.label,
        parentDir: n.parentDir,
        relativePath: n.relativePath,
      })),
      edges: visible.edges.map((e) => ({
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        edgeType: e.edgeType,
      })),
      mode: layoutMode,
      existingPositions: entry.positionsById,
      rootNodeId,
      focusNodeId: focusedNodeId,
      preserveExisting: true,
    };

    const jobId = ++layoutJobIdRef.current;
    const worker = workerRef.current;

    if (worker) {
      const onMsg = (ev: MessageEvent<LayoutWorkerResponse>) => {
        if (ev.data.jobId !== layoutJobIdRef.current) return;
        worker.removeEventListener("message", onMsg);
        dispatch(
          setGraphPositions({
            projectId: resolvedProjectId,
            positions: ev.data.positions,
          })
        );
        if (pendingFitAfterLayoutRef.current) {
          pendingFitAfterLayoutRef.current = false;
          requestAnimationFrame(() => canvasRef.current?.fitView());
        }
      };
      worker.addEventListener("message", onMsg);
      worker.postMessage({ jobId, request });
      return () => {
        worker.removeEventListener("message", onMsg);
      };
    } else {
      const positions = computeGraphLayout(request);
      if (jobId === layoutJobIdRef.current) {
        dispatch(setGraphPositions({ projectId: resolvedProjectId, positions }));
        if (pendingFitAfterLayoutRef.current) {
          pendingFitAfterLayoutRef.current = false;
          requestAnimationFrame(() => canvasRef.current?.fitView());
        }
      }
      return undefined;
    }
  }, [
    resolvedProjectId,
    entry,
    visible.nodes,
    visible.edges,
    visibleNodeCount,
    layoutMode,
    focusedNodeId,
    rootNodeId,
    dispatch,
  ]);

  const loadOverview = useCallback(
    async (preservePositions = false) => {
      if (!resolvedProjectId) return;
      inFlightControllerRef.current?.abort();
      const ctrl = new AbortController();
      inFlightControllerRef.current = ctrl;

      dispatch(setGraphLoading({ projectId: resolvedProjectId, loading: true }));
      try {
        const res = await graphApi.fetchOverview(
          resolvedProjectId,
          { maxNodes: 120, maxEdges: 400, includeUnresolved: true },
          ctrl.signal
        );
        if (ctrl.signal.aborted) return;
        dispatch(
          setGraphOverviewLoaded({
            projectId: resolvedProjectId,
            storageProjectId: res.storageProjectId,
            projectName: res.projectName,
            graphRevision: res.graphRevision,
            graphStatus: res.graphStatus,
            stale: res.stale,
            rootNodeId: res.rootNodeId,
            nodes: res.nodes,
            edges: res.edges,
            unresolvedDependencies: res.unresolvedDependencies,
            stats: res.stats,
            truncated: res.truncated,
            truncationReason: res.truncationReason,
            preservePositions,
          })
        );
      } catch (err) {
        if (ctrl.signal.aborted) return;
        dispatch(
          setGraphError({
            projectId: resolvedProjectId,
            error: getAxiosErrorMessage(err),
          })
        );
      }
    },
    [resolvedProjectId, dispatch]
  );

  // Fetch initial bounded overview when opening Graph tab for a project
  useEffect(() => {
    if (!resolvedProjectId) return;
    if (entry && (entry.nodeOrder.length > 0 || entry.loading || entry.error)) {
      return;
    }
    void loadOverview(false);
  }, [resolvedProjectId, entry, loadOverview]);

  // Fetch catalog for Left Navigator cleanly
  useEffect(() => {
    if (!resolvedProjectId || !leftNavOpen) return;
    const ctrl = new AbortController();
    Promise.resolve().then(() => {
      if (!ctrl.signal.aborted) setCatalogLoading(true);
    });
    graphApi
      .fetchCatalog(resolvedProjectId, catalogKind, 50, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setCatalogItems(res.items);
          setCatalogLoading(false);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setCatalogLoading(false);
        }
      });
    return () => ctrl.abort();
  }, [resolvedProjectId, catalogKind, leftNavOpen, entry?.graphRevision]);

  // Debounced Graph search
  useEffect(() => {
    if (!resolvedProjectId || !searchQuery.trim()) {
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      setSearchLoading(true);
      graphApi
        .searchNodes(
          resolvedProjectId,
          { q: searchQuery.trim(), limit: 25 },
          ctrl.signal
        )
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setSearchResults(res.items);
            setSearchLoading(false);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            setSearchLoading(false);
          }
        });
    }, 220);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [resolvedProjectId, searchQuery]);

  const loadNodeDetails = useCallback(
    async (nodeId: string) => {
      if (!resolvedProjectId) return;
      dispatch(setNodeDetailsLoading({ projectId: resolvedProjectId, loading: true }));
      try {
        const details = await graphApi.fetchNodeDetails(resolvedProjectId, nodeId);
        dispatch(setNodeDetailsLoaded({ projectId: resolvedProjectId, details }));
        return details;
      } catch {
        dispatch(setNodeDetailsLoading({ projectId: resolvedProjectId, loading: false }));
        return null;
      }
    },
    [resolvedProjectId, dispatch]
  );

  const expandNeighborhood = useCallback(
    async (
      nodeId: string,
      direction: "outgoing" | "incoming" | "both" = "both",
      depth = 1,
      focusOnRoot = false
    ) => {
      if (!resolvedProjectId || !entry) return;
      const cacheKey = `${nodeId}:${depth}:${direction}@${entry.graphRevision}`;
      if (entry.loadedNeighborhoodKeys[cacheKey] && entry.nodesById[nodeId]) {
        if (focusOnRoot) {
          dispatch(selectGraphNode({ projectId: resolvedProjectId, nodeId }));
          dispatch(setFocusNode({ projectId: resolvedProjectId, nodeId }));
          canvasRef.current?.centerOnNode(nodeId);
        }
        return;
      }

      dispatch(setGraphLoading({ projectId: resolvedProjectId, loading: false, expandingNodeId: nodeId }));
      try {
        const res = await graphApi.fetchNeighborhood(resolvedProjectId, {
          nodeId,
          depth,
          direction,
          maxNodes: 80,
          maxEdges: 250,
          includeUnresolved: true,
        });
        dispatch(
          mergeNeighborhoodLoaded({
            projectId: resolvedProjectId,
            rootNodeId: nodeId,
            neighborhoodKey: cacheKey,
            graphRevision: res.graphRevision,
            graphStatus: res.graphStatus,
            stale: res.stale,
            nodes: res.nodes,
            edges: res.edges,
            unresolvedDependencies: res.unresolvedDependencies,
            truncated: res.truncated,
            truncationReason: res.truncationReason,
            focusOnRoot,
          })
        );
        if (focusOnRoot) {
          setTimeout(() => canvasRef.current?.centerOnNode(nodeId), 50);
        }
      } catch (err) {
        dispatch(setGraphError({ projectId: resolvedProjectId, error: getAxiosErrorMessage(err) }));
      }
    },
    [resolvedProjectId, entry, dispatch]
  );

  const handleSelectNode = useCallback(
    (nodeId: string | null) => {
      if (!resolvedProjectId) return;
      clearExternalFeedback();
      dispatch(selectGraphNode({ projectId: resolvedProjectId, nodeId }));
      if (nodeId) {
        setDetailsOpen(true);
        void loadNodeDetails(nodeId);
      }
    },
    [resolvedProjectId, dispatch, loadNodeDetails, clearExternalFeedback]
  );

  const handleOpenInExternalEditor = useCallback(
    async (target: GraphNavigationTarget, editorId?: SupportedEditorId) => {
      await openInEditor({
        projectId: resolvedProjectId,
        relativePath: target.filePath,
        line: Math.max(1, target.startLine || 1),
        column: Math.max(1, target.startColumn || 1),
        editorId,
      });
    },
    [resolvedProjectId, openInEditor]
  );

  const handleDoubleClickNode = useCallback(
    async (node: GraphNode) => {
      if (node.nodeType === "directory" || node.nodeType === "project") {
        await expandNeighborhood(node.nodeId, "outgoing", 1, true);
        return;
      }
      if (node.nodeType === "external_package") {
        setDetailsOpen(true);
        handleSelectNode(node.nodeId);
        await expandNeighborhood(node.nodeId, "incoming", 1, true);
        return;
      }
      if (node.nodeType === "file" && node.relativePath) {
        onNavigateToSource({
          filePath: node.relativePath,
          fileId: node.fileId,
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 1,
        });
        return;
      }
      if (node.nodeType === "symbol") {
        const nav = node.navigation ?? (await loadNodeDetails(node.nodeId))?.node.navigation ?? null;
        if (nav) {
          onNavigateToSource(nav);
        } else if (node.relativePath) {
          onNavigateToSource({
            filePath: node.relativePath,
            fileId: node.fileId,
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 1,
          });
        }
      }
    },
    [expandNeighborhood, handleSelectNode, loadNodeDetails, onNavigateToSource]
  );

  const handleSelectSearchResult = useCallback(
    async (item: GraphSearchItem) => {
      if (!resolvedProjectId) return;
      setDetailsOpen(true);
      dispatch(selectGraphNode({ projectId: resolvedProjectId, nodeId: item.node.nodeId }));
      await expandNeighborhood(item.node.nodeId, "both", 1, true);
      void loadNodeDetails(item.node.nodeId);
    },
    [resolvedProjectId, dispatch, expandNeighborhood, loadNodeDetails]
  );

  const handleTracePath = useCallback(async () => {
    if (!resolvedProjectId || !entry?.pathTrace.fromNodeId || !entry.pathTrace.toNodeId) return;
    dispatch(setPathTraceLoading({ projectId: resolvedProjectId, loading: true }));
    try {
      const result = await graphApi.tracePath(resolvedProjectId, {
        fromNodeId: entry.pathTrace.fromNodeId,
        toNodeId: entry.pathTrace.toNodeId,
        direction: entry.pathTrace.direction,
        maxDepth: entry.pathTrace.maxDepth,
      });
      dispatch(
        setPathTraceResult({
          projectId: resolvedProjectId,
          result,
          error: result.found ? null : "No dependency path found between selected nodes.",
        })
      );
      if (result.found) {
        setTimeout(() => canvasRef.current?.fitView(), 60);
      }
    } catch (err) {
      dispatch(
        setPathTraceResult({
          projectId: resolvedProjectId,
          result: null,
          error: getAxiosErrorMessage(err),
        })
      );
    }
  }, [resolvedProjectId, entry, dispatch]);

  const handleFiltersChange = useCallback(
    (next: Partial<GraphFiltersState>) => {
      if (!resolvedProjectId) return;
      dispatch(setGraphFilters({ projectId: resolvedProjectId, filters: next }));
    },
    [resolvedProjectId, dispatch]
  );

  const handleLayoutChange = useCallback(
    (mode: GraphLayoutMode) => {
      if (!resolvedProjectId) return;
      pendingFitAfterLayoutRef.current = true;
      dispatch(setGraphLayoutMode({ projectId: resolvedProjectId, mode }));
      dispatch(resetGraphPositions(resolvedProjectId));
    },
    [resolvedProjectId, dispatch]
  );

  const selectedNode = useMemo(() => {
    if (!entry?.selectedNodeId) return null;
    return entry.nodesById[entry.selectedNodeId] ?? null;
  }, [entry]);

  if (!resolvedProjectId) {
    return (
      <div className={styles.workspace} data-testid="project-graph-workspace">
        <div className={styles.centerState}>Waiting for active project registration…</div>
      </div>
    );
  }

  const fromLabel = entry?.pathTrace.fromNodeId
    ? entry.nodesById[entry.pathTrace.fromNodeId]?.label ?? entry.pathTrace.fromNodeId
    : "Select source";
  const toLabel = entry?.pathTrace.toNodeId
    ? entry.nodesById[entry.pathTrace.toNodeId]?.label ?? entry.pathTrace.toNodeId
    : "Select destination";

  return (
    <div className={styles.workspace} data-testid="project-graph-workspace">
      <GraphToolbar
        searchQuery={searchQuery}
        searchResults={searchQuery.trim() ? searchResults : []}
        searchLoading={searchLoading}
        onSearchQueryChange={(q) => {
          setSearchQuery(q);
          if (!q.trim()) setSearchResults([]);
        }}
        onSelectSearchResult={(item) => void handleSelectSearchResult(item)}
        layoutMode={layoutMode}
        onLayoutModeChange={handleLayoutChange}
        filters={
          entry?.filters ?? {
            nodeTypes: ["project", "directory", "file", "symbol", "external_package"],
            symbolKinds: [],
            edgeCategories: ["structural", "imports", "reexports", "symbol_imports", "package_deps"],
            dependencyStatuses: ["resolved", "unresolved", "ambiguous", "blocked", "unsupported"],
          }
        }
        onFiltersChange={handleFiltersChange}
        onResetFilters={() => dispatch(resetGraphFilters(resolvedProjectId))}
        pathModeActive={entry?.pathTrace.active ?? false}
        onTogglePathMode={() =>
          dispatch(
            setPathTraceMode({
              projectId: resolvedProjectId,
              active: !(entry?.pathTrace.active ?? false),
            })
          )
        }
        leftNavOpen={leftNavOpen}
        onToggleLeftNav={() => setLeftNavOpen((v) => !v)}
        detailsOpen={detailsOpen}
        onToggleDetails={() => setDetailsOpen((v) => !v)}
        hasSelectedNode={Boolean(entry?.selectedNodeId)}
        onFocusSelected={() => {
          if (entry?.selectedNodeId) {
            dispatch(setFocusNode({ projectId: resolvedProjectId, nodeId: entry.selectedNodeId }));
            canvasRef.current?.centerOnNode(entry.selectedNodeId);
          }
        }}
        onZoomIn={() => canvasRef.current?.zoomBy(1.2)}
        onZoomOut={() => canvasRef.current?.zoomBy(0.83)}
        onFitView={() => canvasRef.current?.fitView()}
        onResetLayout={() => dispatch(resetGraphPositions(resolvedProjectId))}
        onRefresh={() => void loadOverview(false)}
      />

      {entry?.stale && (
        <div className={styles.bannerWarn} data-testid="graph-stale-banner">
          <span>Project Graph updated or stale (Rev {entry.graphRevision}). Refresh to sync view.</span>
          <button type="button" className={styles.btn} onClick={() => void loadOverview(true)}>
            Sync Graph
          </button>
        </div>
      )}

      {entry?.truncated && entry.truncationReason && !entry.stale && (
        <div className={styles.bannerWarn}>
          <span>{entry.truncationReason}</span>
        </div>
      )}

      {entry?.error && (
        <div className={styles.bannerError} data-testid="graph-error-banner">
          <span>{entry.error}</span>
          <button type="button" className={styles.btn} onClick={() => void loadOverview(false)}>
            Retry
          </button>
        </div>
      )}

      {entry?.pathTrace.active && (
        <div className={styles.pathBar} data-testid="graph-path-bar">
          <strong>Path Trace:</strong>
          <span className={styles.pathEndpoint}>From: {fromLabel}</span>
          <span>→</span>
          <span className={styles.pathEndpoint}>To: {toLabel}</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnActive}`}
            data-testid="graph-trace-run-btn"
            disabled={!entry.pathTrace.fromNodeId || !entry.pathTrace.toNodeId || entry.pathTrace.loading}
            onClick={() => void handleTracePath()}
          >
            {entry.pathTrace.loading ? "Tracing…" : "Find Path"}
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => {
              dispatch(
                setPathTraceEndpoints({
                  projectId: resolvedProjectId,
                  fromNodeId: null,
                  toNodeId: null,
                })
              );
              dispatch(setPathTraceResult({ projectId: resolvedProjectId, result: null, error: null }));
            }}
          >
            Clear
          </button>
          {entry.pathTrace.result?.found && (
            <span style={{ color: "#fbbf24" }} data-testid="graph-path-summary">
              {entry.pathTrace.result.hopCount} hop(s):{" "}
              {entry.pathTrace.result.edges
                .map((e) => `${e.edgeType}${e.sourceSpecifier ? ` (${e.sourceSpecifier})` : ""}`)
                .join(" → ")}
            </span>
          )}
          {entry.pathTrace.error && (
            <span style={{ color: "#fca5a5" }} data-testid="graph-path-error">
              {entry.pathTrace.error}
            </span>
          )}
        </div>
      )}

      <div className={styles.mainBody}>
        <GraphLeftNavigator
          open={leftNavOpen}
          kind={catalogKind}
          items={catalogItems}
          loading={catalogLoading}
          stats={entry?.stats ?? null}
          selectedNodeId={entry?.selectedNodeId ?? null}
          onKindChange={setCatalogKind}
          onSelectCatalogItem={(nid) => {
            setDetailsOpen(true);
            dispatch(selectGraphNode({ projectId: resolvedProjectId, nodeId: nid }));
            void expandNeighborhood(nid, "both", 1, true);
            void loadNodeDetails(nid);
          }}
          onClose={() => setLeftNavOpen(false)}
        />

        <div style={{ position: "relative", flex: 1, display: "flex", minWidth: 0, minHeight: 0 }}>
          <ProjectGraphCanvas
            ref={canvasRef}
            nodes={visible.nodes}
            edges={visible.edges}
            positionsById={entry?.positionsById ?? {}}
            selectedNodeId={entry?.selectedNodeId ?? null}
            highlightedNodeIds={visible.highlightedNodeIds}
            highlightedEdgeIds={visible.highlightedEdgeIds}
            pathNodeIds={visible.pathNodeIds}
            pathEdgeIds={visible.pathEdgeIds}
            expandedNodeIds={entry?.expandedNodeIds ?? {}}
            unresolvedByImporterId={entry?.unresolvedByImporterId ?? {}}
            onSelectNode={handleSelectNode}
            onDoubleClickNode={(n) => void handleDoubleClickNode(n)}
            onNodeDragEnd={(nodeId, x, y) =>
              dispatch(updateNodePosition({ projectId: resolvedProjectId, nodeId, x, y }))
            }
          />

          {entry?.loading && (
            <div className={styles.centerState} data-testid="graph-loading-overlay">
              Loading Project Graph…
            </div>
          )}

          {!entry?.loading && !entry?.error && visible.nodes.length === 0 && (
            <div className={styles.centerState} data-testid="graph-empty-state">
              <span>No graph nodes match the active filters or project has no indexed nodes.</span>
              <button
                type="button"
                className={styles.btn}
                onClick={() => dispatch(resetGraphFilters(resolvedProjectId))}
              >
                Reset Filters
              </button>
            </div>
          )}
        </div>

        <GraphDetailsPanel
          open={detailsOpen}
          selectedNode={selectedNode}
          details={entry?.selectedDetails ?? null}
          detailsLoading={entry?.detailsLoading ?? false}
          expandingNodeId={entry?.expandingNodeId ?? null}
          isExpanded={Boolean(selectedNode && entry?.expandedNodeIds[selectedNode.nodeId])}
          unresolvedFallback={
            selectedNode ? entry?.unresolvedByImporterId[selectedNode.nodeId] ?? [] : []
          }
          availableEditors={availableEditors}
          preferredEditorId={preferredEditorId}
          selectedEditorId={activeEditorId}
          onSelectEditor={selectEditor}
          openingExternal={openingExternal}
          externalFeedback={externalFeedback}
          onClose={() => setDetailsOpen(false)}
          onExpandNode={(nid, dir, depth) => void expandNeighborhood(nid, dir, depth, false)}
          onCollapseNode={(nid) => dispatch(collapseGraphNode({ projectId: resolvedProjectId, nodeId: nid }))}
          onFocusNode={(nid) => {
            dispatch(setFocusNode({ projectId: resolvedProjectId, nodeId: nid }));
            canvasRef.current?.centerOnNode(nid);
          }}
          onSelectConnectedNode={(nid) => {
            handleSelectNode(nid);
            if (entry?.nodesById[nid]) {
              canvasRef.current?.centerOnNode(nid);
            } else {
              void expandNeighborhood(nid, "both", 1, true);
            }
          }}
          onOpenSource={onNavigateToSource}
          onOpenInEditor={(target, editorId) => void handleOpenInExternalEditor(target, editorId)}
          onSetPathFrom={(nid) => {
            dispatch(setPathTraceMode({ projectId: resolvedProjectId, active: true }));
            dispatch(setPathTraceEndpoints({ projectId: resolvedProjectId, fromNodeId: nid }));
          }}
          onSetPathTo={(nid) => {
            dispatch(setPathTraceMode({ projectId: resolvedProjectId, active: true }));
            dispatch(setPathTraceEndpoints({ projectId: resolvedProjectId, toNodeId: nid }));
          }}
        />
      </div>
    </div>
  );
};
