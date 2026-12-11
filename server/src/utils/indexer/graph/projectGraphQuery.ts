import crypto from "node:crypto";
import {
  findGraphPath,
  getFilesRelatedToSymbol,
  getGraphEdges,
  getGraphEdgesPage,
  getGraphNeighborhood,
  getGraphNode,
  getGraphNodeByEntity,
  getGraphStats,
  getSymbolsInFile,
  listHighDegreeNodes,
  listIsolatedFiles,
  listUnresolvedDependenciesGraph,
  verifyProjectGraph,
  type GraphEdge,
  type GraphEdgePageResult,
  type GraphEdgeQueryOptions,
  type GraphNeighborhoodOptions,
  type GraphNeighborhoodResult,
  type GraphNode,
  type GraphNodeDegreeRecord,
  type GraphNodeType,
  type GraphPathOptions,
  type GraphPathResult,
  type GraphQueryFilterOptions,
  type GraphRelatedFileRecord,
  type GraphStatsResult,
  type GraphUnresolvedDependencyRecord,
  type GraphVerificationResult,
} from "../../../native/codetraxisCore";

export const PROJECT_GRAPH_HARD_MAX_DEPTH = 5;
export const PROJECT_GRAPH_HARD_MAX_NODES = 1_000;
export const PROJECT_GRAPH_HARD_MAX_EDGES = 5_000;

function sha256Prefix24(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 24);
}

export function makeProjectNodeId(projectId: string): string {
  return `proj:${projectId}`;
}

export function makeDirectoryNodeId(projectId: string, relativePath: string): string {
  const norm = relativePath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return `dir:${sha256Prefix24(`${projectId}\0directory\0${norm}`)}`;
}

export function makeFileNodeId(fileId: number): string {
  return `file:${fileId}`;
}

export function makeSymbolNodeId(symbolId: string): string {
  return `sym:${symbolId}`;
}

export function makePackageNodeId(projectId: string, packageName: string): string {
  return `pkg:${sha256Prefix24(`${projectId}\0external_package\0${packageName}`)}`;
}

/**
 * Bounded query service over an open project's persisted Phase 6 Project Graph.
 */
export class ProjectGraphQueryService {
  constructor(private readonly projectRoot: string) {}

  public getNode(nodeId: string): Promise<GraphNode | null> {
    return getGraphNode(this.projectRoot, nodeId);
  }

  public getNodeByEntity(entityType: GraphNodeType, entityId: string): Promise<GraphNode | null> {
    return getGraphNodeByEntity(this.projectRoot, entityType, entityId);
  }

  public getEdges(nodeId: string, options?: GraphEdgeQueryOptions): Promise<GraphEdge[]> {
    return getGraphEdges(this.projectRoot, nodeId, options);
  }

  public getEdgesPage(
    nodeId: string,
    options?: GraphEdgeQueryOptions
  ): Promise<GraphEdgePageResult> {
    return getGraphEdgesPage(this.projectRoot, nodeId, options);
  }

  public getOutgoingEdges(
    nodeId: string,
    options?: Omit<GraphEdgeQueryOptions, "direction">
  ): Promise<GraphEdge[]> {
    return getGraphEdges(this.projectRoot, nodeId, { ...options, direction: "outgoing" });
  }

  public getIncomingEdges(
    nodeId: string,
    options?: Omit<GraphEdgeQueryOptions, "direction">
  ): Promise<GraphEdge[]> {
    return getGraphEdges(this.projectRoot, nodeId, { ...options, direction: "incoming" });
  }

  public getNeighborhood(options: GraphNeighborhoodOptions): Promise<GraphNeighborhoodResult> {
    return getGraphNeighborhood(this.projectRoot, options);
  }

  public findPath(options: GraphPathOptions): Promise<GraphPathResult> {
    return findGraphPath(this.projectRoot, options);
  }

  public getStats(): Promise<GraphStatsResult> {
    return getGraphStats(this.projectRoot);
  }

  public listIsolatedFiles(options?: GraphQueryFilterOptions): Promise<GraphNode[]> {
    return listIsolatedFiles(this.projectRoot, options);
  }

  public listHighDegreeNodes(options?: GraphQueryFilterOptions): Promise<GraphNodeDegreeRecord[]> {
    return listHighDegreeNodes(this.projectRoot, options);
  }

  public getSymbolsInFile(
    fileId: number,
    limit?: number,
    offset?: number
  ): Promise<GraphNode[]> {
    return getSymbolsInFile(this.projectRoot, fileId, limit, offset);
  }

  public getFilesRelatedToSymbol(
    symbolId: string,
    limit?: number
  ): Promise<GraphRelatedFileRecord[]> {
    return getFilesRelatedToSymbol(this.projectRoot, symbolId, limit);
  }

  public listUnresolvedDependencies(
    options?: GraphQueryFilterOptions
  ): Promise<GraphUnresolvedDependencyRecord[]> {
    return listUnresolvedDependenciesGraph(this.projectRoot, options);
  }

  public verify(expectedGraphVersion: number): Promise<GraphVerificationResult> {
    return verifyProjectGraph(this.projectRoot, expectedGraphVersion);
  }
}

export function createProjectGraphQueryService(projectRoot: string): ProjectGraphQueryService {
  return new ProjectGraphQueryService(projectRoot);
}
