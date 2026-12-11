import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type {
  GraphEdge,
  GraphEdgeType,
  GraphNode,
  GraphNodeDetailsResponse,
  GraphNodeType,
  GraphPathResponse,
  GraphStatsResult,
  GraphUnresolvedDependencyRecord,
} from "../../axios/graph/graphApi";
import type { RootState } from "../Store";

export type GraphLayoutMode = "dependency_flow" | "directory_tree" | "force" | "radial";

export type SymbolKindFilter =
  | "component"
  | "hook"
  | "function"
  | "class"
  | "interface"
  | "type"
  | "variable";

export type EdgeCategoryFilter =
  | "structural"
  | "imports"
  | "reexports"
  | "symbol_imports"
  | "symbol_references"
  | "package_deps";

export type DependencyStatusFilter =
  | "resolved"
  | "unresolved"
  | "ambiguous"
  | "blocked"
  | "unsupported";

export interface GraphPosition {
  x: number;
  y: number;
}

export interface GraphFiltersState {
  nodeTypes: GraphNodeType[];
  symbolKinds: SymbolKindFilter[];
  edgeCategories: EdgeCategoryFilter[];
  dependencyStatuses: DependencyStatusFilter[];
}

export interface GraphPathTraceState {
  active: boolean;
  fromNodeId: string | null;
  toNodeId: string | null;
  direction: "outgoing" | "both";
  maxDepth: number;
  loading: boolean;
  error: string | null;
  result: GraphPathResponse | null;
}

export interface ProjectGraphEntry {
  projectId: string;
  storageProjectId: string | null;
  projectName: string | null;
  graphRevision: number;
  graphStatus: string;
  stale: boolean;
  rootNodeId: string | null;
  stats: GraphStatsResult | null;
  nodesById: Record<string, GraphNode>;
  nodeOrder: string[];
  edgesById: Record<string, GraphEdge>;
  edgeOrder: string[];
  unresolvedByImporterId: Record<string, GraphUnresolvedDependencyRecord[]>;
  positionsById: Record<string, GraphPosition>;
  expandedNodeIds: Record<string, boolean>;
  loadedNeighborhoodKeys: Record<string, boolean>;
  selectedNodeId: string | null;
  selectedDetails: GraphNodeDetailsResponse | null;
  detailsLoading: boolean;
  focusedNodeId: string | null;
  layoutMode: GraphLayoutMode;
  filters: GraphFiltersState;
  pathTrace: GraphPathTraceState;
  loading: boolean;
  expandingNodeId: string | null;
  error: string | null;
  truncated: boolean;
  truncationReason: string | null;
}

export interface GraphState {
  activeProjectId: string | null;
  projectsById: Record<string, ProjectGraphEntry>;
}

export const ALL_NODE_TYPES: GraphNodeType[] = [
  "project",
  "directory",
  "file",
  "symbol",
  "external_package",
];

export const ALL_EDGE_CATEGORIES: EdgeCategoryFilter[] = [
  "structural",
  "imports",
  "reexports",
  "symbol_imports",
  "symbol_references",
  "package_deps",
];

export const ALL_DEPENDENCY_STATUSES: DependencyStatusFilter[] = [
  "resolved",
  "unresolved",
  "ambiguous",
  "blocked",
  "unsupported",
];

export const DEFAULT_GRAPH_FILTERS: GraphFiltersState = {
  nodeTypes: [...ALL_NODE_TYPES],
  symbolKinds: [],
  edgeCategories: [...ALL_EDGE_CATEGORIES],
  dependencyStatuses: [...ALL_DEPENDENCY_STATUSES],
};

function createEmptyProjectEntry(projectId: string): ProjectGraphEntry {
  return {
    projectId,
    storageProjectId: null,
    projectName: null,
    graphRevision: 0,
    graphStatus: "initializing",
    stale: false,
    rootNodeId: null,
    stats: null,
    nodesById: {},
    nodeOrder: [],
    edgesById: {},
    edgeOrder: [],
    unresolvedByImporterId: {},
    positionsById: {},
    expandedNodeIds: {},
    loadedNeighborhoodKeys: {},
    selectedNodeId: null,
    selectedDetails: null,
    detailsLoading: false,
    focusedNodeId: null,
    layoutMode: "dependency_flow",
    filters: {
      nodeTypes: [...DEFAULT_GRAPH_FILTERS.nodeTypes],
      symbolKinds: [],
      edgeCategories: [...DEFAULT_GRAPH_FILTERS.edgeCategories],
      dependencyStatuses: [...DEFAULT_GRAPH_FILTERS.dependencyStatuses],
    },
    pathTrace: {
      active: false,
      fromNodeId: null,
      toNodeId: null,
      direction: "outgoing",
      maxDepth: 4,
      loading: false,
      error: null,
      result: null,
    },
    loading: false,
    expandingNodeId: null,
    error: null,
    truncated: false,
    truncationReason: null,
  };
}

const initialState: GraphState = {
  activeProjectId: null,
  projectsById: {},
};

const MAX_UI_NODES = 400;
const MAX_UI_EDGES = 1500;

function ensureEntry(state: GraphState, projectId: string): ProjectGraphEntry {
  if (!state.projectsById[projectId]) {
    state.projectsById[projectId] = createEmptyProjectEntry(projectId);
  }
  return state.projectsById[projectId]!;
}

function mergeNodesAndEdges(
  entry: ProjectGraphEntry,
  nodes: GraphNode[],
  edges: GraphEdge[],
  unresolved?: GraphUnresolvedDependencyRecord[]
): void {
  for (const node of nodes) {
    if (!entry.nodesById[node.nodeId]) {
      if (entry.nodeOrder.length >= MAX_UI_NODES) {
        entry.truncated = true;
        entry.truncationReason = `Browser subgraph budget (${MAX_UI_NODES} nodes) reached. Collapse unused nodes or filter.`;
        continue;
      }
      entry.nodeOrder.push(node.nodeId);
    }
    entry.nodesById[node.nodeId] = {
      ...entry.nodesById[node.nodeId],
      ...node,
    };
  }

  for (const edge of edges) {
    if (!entry.edgesById[edge.edgeId]) {
      if (entry.edgeOrder.length >= MAX_UI_EDGES) {
        entry.truncated = true;
        entry.truncationReason = `Browser subgraph edge budget (${MAX_UI_EDGES} edges) reached.`;
        continue;
      }
      entry.edgeOrder.push(edge.edgeId);
    }
    entry.edgesById[edge.edgeId] = edge;
  }

  if (unresolved) {
    for (const item of unresolved) {
      const existing = entry.unresolvedByImporterId[item.importerNodeId] ?? [];
      if (!existing.some((x) => x.dependencyId === item.dependencyId)) {
        entry.unresolvedByImporterId[item.importerNodeId] = [...existing, item];
      }
    }
  }
}

export function edgeMatchesCategories(
  edgeType: GraphEdgeType,
  categories: EdgeCategoryFilter[]
): boolean {
  if (categories.length === 0) return false;
  switch (edgeType) {
    case "contains_directory":
    case "contains_file":
    case "declares_symbol":
    case "contains_symbol":
      return categories.includes("structural");
    case "imports_module":
      return categories.includes("imports");
    case "reexports_module":
      return categories.includes("reexports");
    case "imports_symbol":
      return categories.includes("symbol_imports");
    case "calls_symbol":
    case "references_symbol":
    case "binds_handler":
    case "renders_component":
    case "dispatches_thunk":
      return categories.includes("symbol_references");
    case "depends_on_package":
      return categories.includes("package_deps");
    case "unresolved_dependency":
      return categories.includes("imports") || categories.includes("reexports") || categories.includes("package_deps");
  }
}

export function edgeMatchesDependencyStatus(
  edge: GraphEdge,
  statuses: DependencyStatusFilter[]
): boolean {
  if (!edge.resolutionStatus) {
    return statuses.includes("resolved");
  }
  const rs = edge.resolutionStatus;
  if (rs === "resolved_internal" || rs === "resolved_external") {
    return statuses.includes("resolved");
  }
  if (rs === "unresolved") return statuses.includes("unresolved");
  if (rs === "ambiguous") return statuses.includes("ambiguous");
  if (rs === "blocked") return statuses.includes("blocked");
  if (rs === "unsupported") return statuses.includes("unsupported");
  return statuses.includes("unresolved");
}

export function symbolMatchesFilter(
  node: GraphNode,
  symbolKinds: SymbolKindFilter[]
): boolean {
  if (node.nodeType !== "symbol" || symbolKinds.length === 0) return true;
  const kind = (node.symbolKind ?? "").toLowerCase();
  const role = (node.semanticRole ?? "").toLowerCase();

  for (const sk of symbolKinds) {
    if (sk === "component" && (role.includes("component") || kind === "component")) return true;
    if (sk === "hook" && (role.includes("hook") || node.label.startsWith("use"))) return true;
    if (sk === "function" && (kind === "function" || kind === "method" || kind === "arrow_function")) {
      return true;
    }
    if (sk === "class" && kind === "class") return true;
    if (sk === "interface" && kind === "interface") return true;
    if (sk === "type" && (kind === "type" || kind === "type_alias" || kind === "enum")) return true;
    if (sk === "variable" && (kind === "variable" || kind === "const")) return true;
  }
  return false;
}

const graphSlice = createSlice({
  name: "graphSlice",
  initialState,
  reducers: {
    setActiveGraphProject(state, action: PayloadAction<string | null>) {
      state.activeProjectId = action.payload;
      if (action.payload) {
        ensureEntry(state, action.payload);
      }
    },

    setGraphLoading(
      state,
      action: PayloadAction<{ projectId: string; loading: boolean; expandingNodeId?: string | null }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.loading = action.payload.loading;
      if (action.payload.expandingNodeId !== undefined) {
        entry.expandingNodeId = action.payload.expandingNodeId;
      }
      if (action.payload.loading) {
        entry.error = null;
      }
    },

    setGraphError(state, action: PayloadAction<{ projectId: string; error: string | null }>) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.loading = false;
      entry.expandingNodeId = null;
      entry.error = action.payload.error;
    },

    setGraphOverviewLoaded(
      state,
      action: PayloadAction<{
        projectId: string;
        storageProjectId: string;
        projectName: string;
        graphRevision: number;
        graphStatus: string;
        stale: boolean;
        rootNodeId: string;
        nodes: GraphNode[];
        edges: GraphEdge[];
        unresolvedDependencies: GraphUnresolvedDependencyRecord[];
        stats: GraphStatsResult;
        truncated: boolean;
        truncationReason: string | null;
        preservePositions?: boolean;
      }>
    ) {
      const p = action.payload;
      const entry = ensureEntry(state, p.projectId);
      if (p.graphRevision < entry.graphRevision && entry.nodeOrder.length > 0) {
        return;
      }

      const prevPositions = p.preservePositions ? entry.positionsById : {};
      entry.storageProjectId = p.storageProjectId;
      entry.projectName = p.projectName;
      entry.graphRevision = p.graphRevision;
      entry.graphStatus = p.graphStatus;
      entry.stale = p.stale;
      entry.rootNodeId = p.rootNodeId;
      entry.stats = p.stats;
      entry.nodesById = {};
      entry.nodeOrder = [];
      entry.edgesById = {};
      entry.edgeOrder = [];
      entry.unresolvedByImporterId = {};
      entry.positionsById = prevPositions;
      entry.expandedNodeIds = p.rootNodeId ? { [p.rootNodeId]: true } : {};
      entry.loadedNeighborhoodKeys = {};
      entry.loading = false;
      entry.expandingNodeId = null;
      entry.error = null;
      entry.truncated = p.truncated;
      entry.truncationReason = p.truncationReason;

      mergeNodesAndEdges(entry, p.nodes, p.edges, p.unresolvedDependencies);
    },

    mergeNeighborhoodLoaded(
      state,
      action: PayloadAction<{
        projectId: string;
        rootNodeId: string;
        neighborhoodKey?: string;
        graphRevision: number;
        graphStatus: string;
        stale: boolean;
        nodes: GraphNode[];
        edges: GraphEdge[];
        unresolvedDependencies?: GraphUnresolvedDependencyRecord[];
        truncated: boolean;
        truncationReason: string | null;
        focusOnRoot?: boolean;
      }>
    ) {
      const p = action.payload;
      const entry = ensureEntry(state, p.projectId);
      if (p.graphRevision < entry.graphRevision) {
        return;
      }

      entry.graphRevision = p.graphRevision;
      entry.graphStatus = p.graphStatus;
      entry.stale = p.stale;
      entry.loading = false;
      entry.expandingNodeId = null;
      entry.error = null;
      entry.expandedNodeIds[p.rootNodeId] = true;
      if (p.neighborhoodKey) {
        entry.loadedNeighborhoodKeys[p.neighborhoodKey] = true;
      }
      if (p.truncated) {
        entry.truncated = true;
        entry.truncationReason = p.truncationReason;
      }
      if (p.focusOnRoot) {
        entry.selectedNodeId = p.rootNodeId;
        entry.focusedNodeId = p.rootNodeId;
      }

      mergeNodesAndEdges(entry, p.nodes, p.edges, p.unresolvedDependencies);
    },

    collapseGraphNode(state, action: PayloadAction<{ projectId: string; nodeId: string }>) {
      const entry = state.projectsById[action.payload.projectId];
      if (!entry) return;
      const targetId = action.payload.nodeId;
      delete entry.expandedNodeIds[targetId];

      // Remove neighborhood cache entries rooted at targetId
      for (const k of Object.keys(entry.loadedNeighborhoodKeys)) {
        if (k.startsWith(`${targetId}:`)) {
          delete entry.loadedNeighborhoodKeys[k];
        }
      }

      // Remove direct children/neighbors that are ONLY connected via targetId and not selected/root
      const keepIds = new Set<string>();
      if (entry.rootNodeId) keepIds.add(entry.rootNodeId);
      if (entry.selectedNodeId) keepIds.add(entry.selectedNodeId);
      keepIds.add(targetId);

      // Compute degree with other nodes
      const otherConnections: Record<string, number> = {};
      for (const eid of entry.edgeOrder) {
        const edge = entry.edgesById[eid];
        if (!edge || !edge.toNodeId) continue;
        if (edge.fromNodeId !== targetId && edge.toNodeId !== targetId) {
          otherConnections[edge.fromNodeId] = (otherConnections[edge.fromNodeId] ?? 0) + 1;
          otherConnections[edge.toNodeId] = (otherConnections[edge.toNodeId] ?? 0) + 1;
        }
      }

      const toRemove = new Set<string>();
      for (const eid of entry.edgeOrder) {
        const edge = entry.edgesById[eid];
        if (!edge || !edge.toNodeId) continue;
        const candidate =
          edge.fromNodeId === targetId
            ? edge.toNodeId
            : edge.toNodeId === targetId
              ? edge.fromNodeId
              : null;
        if (
          candidate &&
          !keepIds.has(candidate) &&
          !entry.expandedNodeIds[candidate] &&
          (otherConnections[candidate] ?? 0) === 0
        ) {
          toRemove.add(candidate);
        }
      }

      if (toRemove.size > 0) {
        entry.nodeOrder = entry.nodeOrder.filter((nid) => {
          if (toRemove.has(nid)) {
            delete entry.nodesById[nid];
            delete entry.positionsById[nid];
            return false;
          }
          return true;
        });
        entry.edgeOrder = entry.edgeOrder.filter((eid) => {
          const edge = entry.edgesById[eid];
          if (!edge) return false;
          if (toRemove.has(edge.fromNodeId) || (edge.toNodeId && toRemove.has(edge.toNodeId))) {
            delete entry.edgesById[eid];
            return false;
          }
          return true;
        });
      }
    },

    selectGraphNode(state, action: PayloadAction<{ projectId: string; nodeId: string | null }>) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.selectedNodeId = action.payload.nodeId;
      if (!action.payload.nodeId) {
        entry.selectedDetails = null;
      }
    },

    setNodeDetailsLoading(
      state,
      action: PayloadAction<{ projectId: string; loading: boolean }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.detailsLoading = action.payload.loading;
    },

    setNodeDetailsLoaded(
      state,
      action: PayloadAction<{ projectId: string; details: GraphNodeDetailsResponse }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.detailsLoading = false;
      if (entry.selectedNodeId === action.payload.details.node.nodeId) {
        entry.selectedDetails = action.payload.details;
      }
      // Hydrate node metadata in subgraph map cleanly
      const nid = action.payload.details.node.nodeId;
      if (entry.nodesById[nid]) {
        entry.nodesById[nid] = {
          ...entry.nodesById[nid],
          ...action.payload.details.node,
        };
      }
      if (action.payload.details.unresolvedDependencies.length > 0) {
        entry.unresolvedByImporterId[nid] = action.payload.details.unresolvedDependencies;
      }
    },

    setFocusNode(state, action: PayloadAction<{ projectId: string; nodeId: string | null }>) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.focusedNodeId = action.payload.nodeId;
    },

    setGraphLayoutMode(
      state,
      action: PayloadAction<{ projectId: string; mode: GraphLayoutMode }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.layoutMode = action.payload.mode;
    },

    setGraphPositions(
      state,
      action: PayloadAction<{ projectId: string; positions: Record<string, GraphPosition> }>
    ) {
      const entry = state.projectsById[action.payload.projectId];
      if (!entry) return;
      entry.positionsById = {
        ...entry.positionsById,
        ...action.payload.positions,
      };
    },

    updateNodePosition(
      state,
      action: PayloadAction<{ projectId: string; nodeId: string; x: number; y: number }>
    ) {
      const entry = state.projectsById[action.payload.projectId];
      if (!entry) return;
      entry.positionsById[action.payload.nodeId] = {
        x: action.payload.x,
        y: action.payload.y,
      };
    },

    resetGraphPositions(state, action: PayloadAction<string>) {
      const entry = state.projectsById[action.payload];
      if (!entry) return;
      entry.positionsById = {};
    },

    setGraphFilters(
      state,
      action: PayloadAction<{ projectId: string; filters: Partial<GraphFiltersState> }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.filters = {
        ...entry.filters,
        ...action.payload.filters,
      };
    },

    resetGraphFilters(state, action: PayloadAction<string>) {
      const entry = ensureEntry(state, action.payload);
      entry.filters = {
        nodeTypes: [...DEFAULT_GRAPH_FILTERS.nodeTypes],
        symbolKinds: [],
        edgeCategories: [...DEFAULT_GRAPH_FILTERS.edgeCategories],
        dependencyStatuses: [...DEFAULT_GRAPH_FILTERS.dependencyStatuses],
      };
    },

    setPathTraceMode(state, action: PayloadAction<{ projectId: string; active: boolean }>) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.pathTrace.active = action.payload.active;
      if (!action.payload.active) {
        entry.pathTrace.error = null;
      }
    },

    setPathTraceEndpoints(
      state,
      action: PayloadAction<{
        projectId: string;
        fromNodeId?: string | null;
        toNodeId?: string | null;
        direction?: "outgoing" | "both";
        maxDepth?: number;
      }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      if (action.payload.fromNodeId !== undefined) {
        entry.pathTrace.fromNodeId = action.payload.fromNodeId;
      }
      if (action.payload.toNodeId !== undefined) {
        entry.pathTrace.toNodeId = action.payload.toNodeId;
      }
      if (action.payload.direction !== undefined) {
        entry.pathTrace.direction = action.payload.direction;
      }
      if (action.payload.maxDepth !== undefined) {
        entry.pathTrace.maxDepth = action.payload.maxDepth;
      }
      entry.pathTrace.error = null;
    },

    setPathTraceLoading(
      state,
      action: PayloadAction<{ projectId: string; loading: boolean }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.pathTrace.loading = action.payload.loading;
      if (action.payload.loading) {
        entry.pathTrace.error = null;
      }
    },

    setPathTraceResult(
      state,
      action: PayloadAction<{ projectId: string; result: GraphPathResponse | null; error?: string | null }>
    ) {
      const entry = ensureEntry(state, action.payload.projectId);
      entry.pathTrace.loading = false;
      entry.pathTrace.result = action.payload.result;
      entry.pathTrace.error = action.payload.error ?? null;
      if (action.payload.result?.found) {
        mergeNodesAndEdges(entry, action.payload.result.nodes, action.payload.result.edges);
      }
    },

    markProjectGraphStale(
      state,
      action: PayloadAction<{ projectId: string; stale: boolean; graphStatus?: string }>
    ) {
      const entry = state.projectsById[action.payload.projectId];
      if (!entry) return;
      entry.stale = action.payload.stale;
      if (action.payload.graphStatus) {
        entry.graphStatus = action.payload.graphStatus;
      }
      if (action.payload.stale) {
        entry.loadedNeighborhoodKeys = {};
      }
    },
  },
});

export const {
  setActiveGraphProject,
  setGraphLoading,
  setGraphError,
  setGraphOverviewLoaded,
  mergeNeighborhoodLoaded,
  collapseGraphNode,
  selectGraphNode,
  setNodeDetailsLoading,
  setNodeDetailsLoaded,
  setFocusNode,
  setGraphLayoutMode,
  setGraphPositions,
  updateNodePosition,
  resetGraphPositions,
  setGraphFilters,
  resetGraphFilters,
  setPathTraceMode,
  setPathTraceEndpoints,
  setPathTraceLoading,
  setPathTraceResult,
  markProjectGraphStale,
} = graphSlice.actions;

export const selectGraphState = (state: RootState) => state.graphReducer;

export const selectActiveGraphEntry = createSelector([selectGraphState], (graph) => {
  if (!graph.activeProjectId) return null;
  return graph.projectsById[graph.activeProjectId] ?? null;
});

export const selectVisibleSubgraph = createSelector([selectActiveGraphEntry], (entry) => {
  if (!entry) {
    return {
      nodes: [] as GraphNode[],
      edges: [] as GraphEdge[],
      visibleNodeIds: new Set<string>(),
      highlightedNodeIds: new Set<string>(),
      highlightedEdgeIds: new Set<string>(),
      pathNodeIds: new Set<string>(),
      pathEdgeIds: new Set<string>(),
    };
  }

  const { filters, selectedNodeId, pathTrace } = entry;
  const visibleNodeIds = new Set<string>();
  const nodes: GraphNode[] = [];

  for (const nid of entry.nodeOrder) {
    const node = entry.nodesById[nid];
    if (!node) continue;
    if (!filters.nodeTypes.includes(node.nodeType)) continue;
    if (!symbolMatchesFilter(node, filters.symbolKinds)) continue;
    visibleNodeIds.add(nid);
    nodes.push(node);
  }

  const edges: GraphEdge[] = [];
  for (const eid of entry.edgeOrder) {
    const edge = entry.edgesById[eid];
    if (!edge) continue;
    if (!visibleNodeIds.has(edge.fromNodeId)) continue;
    if (edge.toNodeId !== null && !visibleNodeIds.has(edge.toNodeId)) continue;
    if (!edgeMatchesCategories(edge.edgeType, filters.edgeCategories)) continue;
    if (!edgeMatchesDependencyStatus(edge, filters.dependencyStatuses)) continue;
    edges.push(edge);
  }

  const highlightedNodeIds = new Set<string>();
  const highlightedEdgeIds = new Set<string>();
  if (selectedNodeId && visibleNodeIds.has(selectedNodeId)) {
    highlightedNodeIds.add(selectedNodeId);
    for (const edge of edges) {
      if (edge.fromNodeId === selectedNodeId || edge.toNodeId === selectedNodeId) {
        highlightedEdgeIds.add(edge.edgeId);
        highlightedNodeIds.add(edge.fromNodeId);
        if (edge.toNodeId) highlightedNodeIds.add(edge.toNodeId);
      }
    }
  }

  const pathNodeIds = new Set<string>();
  const pathEdgeIds = new Set<string>();
  if (pathTrace.result?.found) {
    for (const pn of pathTrace.result.nodes) {
      if (visibleNodeIds.has(pn.nodeId)) pathNodeIds.add(pn.nodeId);
    }
    for (const pe of pathTrace.result.edges) {
      pathEdgeIds.add(pe.edgeId);
    }
  }

  return {
    nodes,
    edges,
    visibleNodeIds,
    highlightedNodeIds,
    highlightedEdgeIds,
    pathNodeIds,
    pathEdgeIds,
  };
});

export default graphSlice.reducer;
