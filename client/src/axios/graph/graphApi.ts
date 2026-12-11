import { smartAxios } from "../axios";

export type GraphNodeType =
  | "project"
  | "directory"
  | "file"
  | "symbol"
  | "external_package";

export type GraphEdgeType =
  | "contains_directory"
  | "contains_file"
  | "declares_symbol"
  | "contains_symbol"
  | "imports_module"
  | "reexports_module"
  | "depends_on_package"
  | "imports_symbol"
  | "calls_symbol"
  | "references_symbol"
  | "binds_handler"
  | "renders_component"
  | "dispatches_thunk"
  | "unresolved_dependency";

export interface GraphNavigationTarget {
  filePath: string;
  fileId: number | null;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface GraphNode {
  nodeId: string;
  nodeType: GraphNodeType;
  entityType: GraphNodeType;
  entityId: string;
  label: string;
  fileId: number | null;
  relativePath: string | null;
  parentDir: string | null;
  language: string | null;
  fileRole: string | null;
  symbolKind: string | null;
  semanticRole: string | null;
  isExported: boolean | null;
  isTest: boolean | null;
  packageName: string | null;
  inDegree?: number;
  outDegree?: number;
  parentSymbolName?: string | null;
  navigation?: GraphNavigationTarget | null;
}

export interface GraphEdge {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string | null;
  edgeType: GraphEdgeType;
  sourceRecordId: string | null;
  sourceSpecifier: string | null;
  dependencyKind: string | null;
  resolutionStatus: string | null;
  isTypeOnly: boolean | null;
  importedName: string | null;
  localName: string | null;
  sourceExportName: string | null;
  startLine: number | null;
  resolvedPackageName: string | null;
  diagnostic: string | null;
  evidenceProvenance?: "static_reference_index" | null;
}

export interface GraphUnresolvedDependencyRecord {
  dependencyId: string;
  importerFileId: number;
  importerNodeId: string;
  importerRelativePath: string;
  sourceSpecifier: string;
  dependencyKind: string;
  resolutionStatus: string;
  isTypeOnly: boolean;
  importedName: string | null;
  localName: string | null;
  startLine: number;
  diagnostic: string | null;
  candidatePaths: string[];
}

export interface GraphStatsResult {
  projectId: string;
  projectNodeCount: number;
  directoryNodeCount: number;
  fileNodeCount: number;
  symbolNodeCount: number;
  externalPackageNodeCount: number;
  totalNodeCount: number;
  containsDirectoryEdgeCount: number;
  containsFileEdgeCount: number;
  declaresSymbolEdgeCount: number;
  containsSymbolEdgeCount: number;
  importsModuleEdgeCount: number;
  reexportsModuleEdgeCount: number;
  dependsOnPackageEdgeCount: number;
  importsSymbolEdgeCount: number;
  symbolReferenceEdgeCount: number;
  unresolvedDependencyCount: number;
  totalEdgeCount: number;
  trackedFileStateCount: number;
  durationMs: number;
}

export interface GraphOverviewResponse {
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
  durationMs: number;
}

export interface GraphNeighborhoodResponse {
  projectId: string;
  storageProjectId: string;
  graphRevision: number;
  graphStatus: string;
  stale: boolean;
  rootNodeId: string;
  depth: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  unresolvedDependencies: GraphUnresolvedDependencyRecord[];
  truncated: boolean;
  truncationReason: string | null;
  durationMs: number;
}

export interface GraphNodeDetailsResponse {
  projectId: string;
  storageProjectId: string;
  graphRevision: number;
  graphStatus: string;
  stale: boolean;
  node: GraphNode;
  incomingCount: number;
  outgoingCount: number;
  dependencyCount: number;
  incomingEdges: GraphEdge[];
  outgoingEdges: GraphEdge[];
  connectedNodes: GraphNode[];
  unresolvedDependencies: GraphUnresolvedDependencyRecord[];
  resolutionSummary: string;
}

export interface GraphSearchItem {
  node: GraphNode;
  matchSource: "symbol" | "file" | "knowledge" | "package" | "directory";
  score: number;
}

export interface GraphSearchResponse {
  projectId: string;
  graphRevision: number;
  stale: boolean;
  query: string;
  totalMatched: number;
  items: GraphSearchItem[];
}

export interface GraphPathResponse {
  found: boolean;
  fromNodeId: string;
  toNodeId: string;
  hopCount: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  visitedCount: number;
  truncated: boolean;
  durationMs: number;
  projectId: string;
  graphRevision: number;
  stale: boolean;
}

export interface GraphCatalogItem {
  node: GraphNode;
  inDegree: number;
  outDegree: number;
}

export interface GraphCatalogResponse {
  projectId: string;
  graphRevision: number;
  stale: boolean;
  kind: "directory" | "file" | "symbol" | "external_package";
  items: GraphCatalogItem[];
}

function encodeId(id: string): string {
  return encodeURIComponent(id);
}

export const graphApi = {
  async fetchOverview(
    projectId: string,
    opts?: { maxNodes?: number; maxEdges?: number; includeUnresolved?: boolean },
    signal?: AbortSignal
  ): Promise<GraphOverviewResponse> {
    const res = await smartAxios.get<GraphOverviewResponse>(
      `/api/projects/${encodeId(projectId)}/graph/overview`,
      { params: opts, signal }
    );
    return res.data;
  },

  async fetchNodeDetails(
    projectId: string,
    nodeId: string,
    signal?: AbortSignal
  ): Promise<GraphNodeDetailsResponse> {
    const res = await smartAxios.get<GraphNodeDetailsResponse>(
      `/api/projects/${encodeId(projectId)}/graph/nodes/${encodeId(nodeId)}`,
      { signal }
    );
    return res.data;
  },

  async fetchNeighborhood(
    projectId: string,
    params: {
      nodeId: string;
      depth?: number;
      direction?: "outgoing" | "incoming" | "both";
      edgeTypes?: GraphEdgeType[];
      nodeTypes?: GraphNodeType[];
      includeTypeOnly?: boolean;
      includeUnresolved?: boolean;
      maxNodes?: number;
      maxEdges?: number;
    },
    signal?: AbortSignal
  ): Promise<GraphNeighborhoodResponse> {
    const queryParams: Record<string, string | number | boolean | undefined> = {
      nodeId: params.nodeId,
      depth: params.depth,
      direction: params.direction,
      edgeTypes: params.edgeTypes?.join(","),
      nodeTypes: params.nodeTypes?.join(","),
      includeTypeOnly: params.includeTypeOnly,
      includeUnresolved: params.includeUnresolved,
      maxNodes: params.maxNodes,
      maxEdges: params.maxEdges,
    };
    const res = await smartAxios.get<GraphNeighborhoodResponse>(
      `/api/projects/${encodeId(projectId)}/graph/neighborhood`,
      { params: queryParams, signal }
    );
    return res.data;
  },

  async searchNodes(
    projectId: string,
    params: {
      q: string;
      nodeTypes?: GraphNodeType[];
      symbolKinds?: string[];
      semanticRoles?: string[];
      limit?: number;
    },
    signal?: AbortSignal
  ): Promise<GraphSearchResponse> {
    const queryParams: Record<string, string | number | undefined> = {
      q: params.q,
      nodeTypes: params.nodeTypes?.join(","),
      symbolKinds: params.symbolKinds?.join(","),
      semanticRoles: params.semanticRoles?.join(","),
      limit: params.limit,
    };
    const res = await smartAxios.get<GraphSearchResponse>(
      `/api/projects/${encodeId(projectId)}/graph/search`,
      { params: queryParams, signal }
    );
    return res.data;
  },

  async tracePath(
    projectId: string,
    params: {
      fromNodeId: string;
      toNodeId: string;
      maxDepth?: number;
      direction?: "outgoing" | "both";
      edgeTypes?: GraphEdgeType[];
    },
    signal?: AbortSignal
  ): Promise<GraphPathResponse> {
    const queryParams: Record<string, string | number | undefined> = {
      fromNodeId: params.fromNodeId,
      toNodeId: params.toNodeId,
      maxDepth: params.maxDepth,
      direction: params.direction,
      edgeTypes: params.edgeTypes?.join(","),
    };
    const res = await smartAxios.get<GraphPathResponse>(
      `/api/projects/${encodeId(projectId)}/graph/path`,
      { params: queryParams, signal }
    );
    return res.data;
  },

  async fetchCatalog(
    projectId: string,
    kind: "directory" | "file" | "symbol" | "external_package",
    limit = 40,
    signal?: AbortSignal
  ): Promise<GraphCatalogResponse> {
    const res = await smartAxios.get<GraphCatalogResponse>(
      `/api/projects/${encodeId(projectId)}/graph/catalog`,
      { params: { kind, limit }, signal }
    );
    return res.data;
  },
};
