import {
  findSymbolsByName,
  getFileByPath,
  getParentSymbol,
  getSymbolsByFileId,
  isCoreAvailable,
  listExportedSymbols,
  listFilesCursor,
  listHighDegreeNodes,
  listUnresolvedDependenciesGraph,
  searchKnowledgeUnits,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNeighborhoodResult,
  type GraphNode,
  type GraphNodeType,
  type GraphPathResult,
  type GraphStatsResult,
  type GraphUnresolvedDependencyRecord,
} from "../../../native/codetraxisCore";
import { isSensitivePath } from "../../security/secretRedactor";
import { normalizeGraphNodeId } from "../../../skills/graphIdentifiers";
import { validateRegisteredProjectIdParam } from "../indexingStatusService";
import type { OpenProjectDescriptor, ProjectLifecycleController } from "../projectLifecycle";
import { PROJECT_GRAPH_STAGE_ID } from "../stages/projectGraphStage";
import { makePackageNodeId, makeProjectNodeId, makeFileNodeId, makeSymbolNodeId, makeDirectoryNodeId } from "./projectGraphQuery";

export const GRAPH_UI_DEFAULT_OVERVIEW_MAX_NODES = 120;
export const GRAPH_UI_HARD_MAX_NODES = 250;
export const GRAPH_UI_DEFAULT_OVERVIEW_MAX_EDGES = 400;
export const GRAPH_UI_HARD_MAX_EDGES = 1_000;
export const GRAPH_UI_MAX_EXPAND_DEPTH = 3;
export const GRAPH_UI_MAX_PATH_DEPTH = 5;
export const GRAPH_UI_QUERY_TIMEOUT_MS = 5_000;

export class GraphHttpError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "GraphHttpError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface GraphNavigationTarget {
  filePath: string;
  fileId: number | null;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface GraphAnnotatedNode extends GraphNode {
  inDegree?: number;
  outDegree?: number;
  parentSymbolName?: string | null;
  navigation?: GraphNavigationTarget | null;
}

export interface GraphOverviewResponse {
  projectId: string;
  storageProjectId: string;
  projectName: string;
  graphRevision: number;
  graphStatus: string;
  stale: boolean;
  rootNodeId: string;
  nodes: GraphAnnotatedNode[];
  edges: GraphEdge[];
  unresolvedDependencies: GraphUnresolvedDependencyRecord[];
  stats: GraphStatsResult;
  truncated: boolean;
  truncationReason: string | null;
  durationMs: number;
}

export interface GraphNeighborhoodHttpResponse {
  projectId: string;
  storageProjectId: string;
  graphRevision: number;
  graphStatus: string;
  stale: boolean;
  rootNodeId: string;
  depth: number;
  nodes: GraphAnnotatedNode[];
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
  node: GraphAnnotatedNode;
  incomingCount: number;
  outgoingCount: number;
  dependencyCount: number;
  incomingEdges: GraphEdge[];
  outgoingEdges: GraphEdge[];
  connectedNodes: GraphAnnotatedNode[];
  unresolvedDependencies: GraphUnresolvedDependencyRecord[];
  resolutionSummary: string;
}

export interface GraphSearchItem {
  node: GraphAnnotatedNode;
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

export interface GraphCatalogItem {
  node: GraphAnnotatedNode;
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

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new GraphHttpError("REQUEST_CANCELLED", "Graph query was cancelled.", 499);
  }
}

async function withTimeoutAndAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  timeoutMs: number = GRAPH_UI_QUERY_TIMEOUT_MS
): Promise<T> {
  assertNotAborted(signal);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbortHandler: (() => void) | null = null;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new GraphHttpError("QUERY_TIMEOUT", "Graph query timed out.", 504));
        }, timeoutMs);

        if (signal) {
          onAbortHandler = () => {
            reject(new GraphHttpError("REQUEST_CANCELLED", "Graph query was cancelled.", 499));
          };
          signal.addEventListener("abort", onAbortHandler, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbortHandler) {
      signal.removeEventListener("abort", onAbortHandler);
    }
  }
}

function isVisibleNode(node: GraphNode): boolean {
  if (node.relativePath && isSensitivePath(node.relativePath)) {
    return false;
  }
  return true;
}

function validateNodeIdParam(raw: string): string {
  try {
    return normalizeGraphNodeId(raw);
  } catch (error) {
    throw new GraphHttpError("INVALID_INPUT", (error as Error).message, 400);
  }
}

export class ProjectGraphHttpService {
  constructor(private readonly lifecycle: ProjectLifecycleController) {}

  private resolveProject(projectId: string): {
    descriptor: OpenProjectDescriptor;
    storageProjectId: string;
    primaryProjectId: string;
    canonicalRoot: string;
    graphRevision: number;
    graphStatus: string;
    stale: boolean;
  } {
    const cleanId = validateRegisteredProjectIdParam(projectId);
    const open = this.lifecycle.listOpenProjects();
    const matched = open.find(
      (p) => p.runtimeProjectId === cleanId || p.projectId === cleanId
    );
    if (!matched) {
      throw new GraphHttpError(
        "PROJECT_NOT_REGISTERED",
        `Project '${cleanId}' is not currently registered or open.`,
        404
      );
    }
    if (!isCoreAvailable()) {
      throw new GraphHttpError(
        "GRAPH_UNAVAILABLE",
        "Native storage core is unavailable.",
        503
      );
    }

    const snap = this.lifecycle.pipelineManager.getProjectIndexingSnapshot(matched.canonicalRoot);
    const graphStage = snap?.stages.find((s) => s.stageId === PROJECT_GRAPH_STAGE_ID);
    const graphStatus = graphStage?.status ?? (snap?.overallStatus ?? "initializing");
    const stale =
      graphStatus === "stale" ||
      snap?.overallStatus === "stale" ||
      snap?.overallStatus === "updating";
    const graphRevision = graphStage?.outputRevision || snap?.revision || 0;
    const storageProjectId =
      matched.projectId ?? snap?.storageProjectId ?? matched.runtimeProjectId ?? cleanId;
    const primaryProjectId = matched.runtimeProjectId ?? matched.projectId ?? cleanId;

    return {
      descriptor: matched,
      storageProjectId,
      primaryProjectId,
      canonicalRoot: matched.canonicalRoot,
      graphRevision,
      graphStatus,
      stale,
    };
  }

  private async ensureGraphAvailable(
    ctx: ReturnType<ProjectGraphHttpService["resolveProject"]>
  ): Promise<GraphStatsResult> {
    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const stats = await graphSvc.getStats();
    if (stats.totalNodeCount === 0 && (ctx.graphStatus === "pending" || ctx.graphStatus === "queued" || ctx.graphStatus === "running")) {
      throw new GraphHttpError(
        "GRAPH_NOT_READY",
        "Project graph is still building. Wait for indexing to complete and refresh.",
        409
      );
    }
    if (stats.totalNodeCount === 0 && ctx.graphStatus === "failed") {
      throw new GraphHttpError(
        "GRAPH_FAILED",
        "Project graph stage failed. Retry indexing or inspect status details.",
        409
      );
    }
    return stats;
  }

  public async getStats(
    projectId: string,
    signal?: AbortSignal
  ): Promise<{
    projectId: string;
    storageProjectId: string;
    graphRevision: number;
    graphStatus: string;
    stale: boolean;
    stats: GraphStatsResult;
  }> {
    const ctx = this.resolveProject(projectId);
    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const stats = await withTimeoutAndAbort(graphSvc.getStats(), signal);
    return {
      projectId: ctx.primaryProjectId,
      storageProjectId: ctx.storageProjectId,
      graphRevision: ctx.graphRevision,
      graphStatus: ctx.graphStatus,
      stale: ctx.stale,
      stats,
    };
  }

  public async getOverview(
    projectId: string,
    options?: { maxNodes?: number; maxEdges?: number; includeUnresolved?: boolean },
    signal?: AbortSignal
  ): Promise<GraphOverviewResponse> {
    const started = Date.now();
    const ctx = this.resolveProject(projectId);
    const stats = await withTimeoutAndAbort(this.ensureGraphAvailable(ctx), signal);

    const maxNodes = Math.max(
      20,
      Math.min(GRAPH_UI_HARD_MAX_NODES, options?.maxNodes ?? GRAPH_UI_DEFAULT_OVERVIEW_MAX_NODES)
    );
    const maxEdges = Math.max(
      40,
      Math.min(GRAPH_UI_HARD_MAX_EDGES, options?.maxEdges ?? GRAPH_UI_DEFAULT_OVERVIEW_MAX_EDGES)
    );

    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const rootNodeId = makeProjectNodeId(stats.projectId || ctx.storageProjectId);

    const rootNeighborhood: GraphNeighborhoodResult = await withTimeoutAndAbort(
      graphSvc.getNeighborhood({
        rootNodeId,
        depth: 2,
        direction: "outgoing",
        nodeTypes: ["project", "directory", "file", "external_package"],
        maxNodes: Math.min(80, maxNodes),
        maxEdges: Math.min(220, maxEdges),
      }),
      signal
    );

    const nodeMap = new Map<string, GraphAnnotatedNode>();
    const edgeMap = new Map<string, GraphEdge>();

    for (const node of rootNeighborhood.nodes) {
      if (isVisibleNode(node)) {
        nodeMap.set(node.nodeId, { ...node });
      }
    }
    for (const edge of rootNeighborhood.edges) {
      edgeMap.set(edge.edgeId, edge);
    }

    // Add top high-degree architectural files & packages for immediate dependency insight
    const remainingNodeBudget = Math.max(0, maxNodes - nodeMap.size);
    if (remainingNodeBudget > 0) {
      const topHubs = await withTimeoutAndAbort(
        listHighDegreeNodes(ctx.canonicalRoot, {
          nodeTypes: ["file", "external_package"],
          limit: Math.min(40, remainingNodeBudget),
        }),
        signal
      );

      for (const hub of topHubs) {
        if (nodeMap.size >= maxNodes) break;
        if (!isVisibleNode(hub.node)) continue;
        const existing = nodeMap.get(hub.node.nodeId);
        if (existing) {
          existing.inDegree = hub.inDegree;
          existing.outDegree = hub.outDegree;
        } else {
          nodeMap.set(hub.node.nodeId, {
            ...hub.node,
            inDegree: hub.inDegree,
            outDegree: hub.outDegree,
          });
        }
      }

      // Connect visible file/package hubs with direct module/package edges among already-loaded nodes
      const hubFileIds = topHubs
        .filter((h) => h.node.nodeType === "file" && isVisibleNode(h.node))
        .slice(0, 18);
      for (const hub of hubFileIds) {
        assertNotAborted(signal);
        if (edgeMap.size >= maxEdges) break;
        const relEdges = await graphSvc.getEdges(hub.node.nodeId, {
          direction: "outgoing",
          edgeTypes: ["imports_module", "reexports_module", "depends_on_package"],
          includeUnresolved: false,
          limit: 30,
        });
        for (const e of relEdges) {
          if (edgeMap.size >= maxEdges) break;
          if (!e.toNodeId) continue;
          if (nodeMap.has(e.fromNodeId) && nodeMap.has(e.toNodeId)) {
            edgeMap.set(e.edgeId, e);
          } else if (nodeMap.size < maxNodes) {
            const target = await graphSvc.getNode(e.toNodeId);
            if (target && isVisibleNode(target)) {
              nodeMap.set(target.nodeId, target);
              edgeMap.set(e.edgeId, e);
            }
          }
        }
      }
    }

    let unresolvedDependencies: GraphUnresolvedDependencyRecord[] = [];
    if (options?.includeUnresolved !== false && stats.unresolvedDependencyCount > 0) {
      const rawUnresolved = await withTimeoutAndAbort(
        listUnresolvedDependenciesGraph(ctx.canonicalRoot, { limit: 40 }),
        signal
      );
      unresolvedDependencies = rawUnresolved.filter(
        (u) => !isSensitivePath(u.importerRelativePath)
      );
      // Include unresolved edges whose importer file is in visible nodes so badges render on canvas
      for (const u of unresolvedDependencies) {
        if (edgeMap.size >= maxEdges) break;
        if (nodeMap.has(u.importerNodeId)) {
          const edgeId = `edge:unresolved:${u.dependencyId}`;
          edgeMap.set(edgeId, {
            edgeId,
            fromNodeId: u.importerNodeId,
            toNodeId: null,
            edgeType: "unresolved_dependency",
            sourceRecordId: u.dependencyId,
            sourceSpecifier: u.sourceSpecifier,
            dependencyKind: u.dependencyKind,
            resolutionStatus: u.resolutionStatus,
            isTypeOnly: u.isTypeOnly,
            importedName: u.importedName,
            localName: u.localName,
            sourceExportName: null,
            startLine: u.startLine,
            resolvedPackageName: null,
            diagnostic: u.diagnostic,
          });
        }
      }
    }

    const nodes = Array.from(nodeMap.values());
    const edges = Array.from(edgeMap.values()).filter(
      (e) =>
        nodeMap.has(e.fromNodeId) &&
        (e.toNodeId === null || nodeMap.has(e.toNodeId))
    );

    const truncated =
      rootNeighborhood.truncated ||
      stats.totalNodeCount > nodes.length ||
      stats.totalEdgeCount > edges.length;

    return {
      projectId: ctx.primaryProjectId,
      storageProjectId: ctx.storageProjectId,
      projectName: ctx.descriptor.projectName,
      graphRevision: ctx.graphRevision,
      graphStatus: ctx.graphStatus,
      stale: ctx.stale,
      rootNodeId,
      nodes,
      edges,
      unresolvedDependencies,
      stats,
      truncated,
      truncationReason: truncated
        ? `Showing compact subgraph (${nodes.length} of ${stats.totalNodeCount} nodes). Expand nodes or search to explore more.`
        : null,
      durationMs: Date.now() - started,
    };
  }

  public async getNeighborhood(
    projectId: string,
    options: {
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
  ): Promise<GraphNeighborhoodHttpResponse> {
    const ctx = this.resolveProject(projectId);
    const rootNodeId = validateNodeIdParam(options.nodeId);
    const depth = Math.max(
      1,
      Math.min(GRAPH_UI_MAX_EXPAND_DEPTH, options.depth ?? 1)
    );
    const maxNodes = Math.max(
      10,
      Math.min(GRAPH_UI_HARD_MAX_NODES, options.maxNodes ?? 80)
    );
    const maxEdges = Math.max(
      20,
      Math.min(GRAPH_UI_HARD_MAX_EDGES, options.maxEdges ?? 250)
    );

    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const root = await withTimeoutAndAbort(graphSvc.getNode(rootNodeId), signal);
    if (!root) {
      throw new GraphHttpError("NODE_NOT_FOUND", `Graph node '${rootNodeId}' was not found.`, 404);
    }
    if (!isVisibleNode(root)) {
      throw new GraphHttpError("ACCESS_DENIED", "Access to sensitive node is blocked.", 403);
    }

    const res = await withTimeoutAndAbort(
      graphSvc.getNeighborhood({
        rootNodeId,
        depth,
        direction: options.direction ?? "both",
        edgeTypes: options.edgeTypes,
        nodeTypes: options.nodeTypes,
        includeTypeOnly: options.includeTypeOnly,
        maxNodes,
        maxEdges,
      }),
      signal
    );

    const visibleNodes: GraphAnnotatedNode[] = [];
    const allowedIds = new Set<string>();
    for (const node of res.nodes) {
      if (isVisibleNode(node)) {
        allowedIds.add(node.nodeId);
        visibleNodes.push({ ...node });
      }
    }

    const edgeMap = new Map<string, GraphEdge>();
    for (const edge of res.edges) {
      if (
        allowedIds.has(edge.fromNodeId) &&
        (edge.toNodeId === null || allowedIds.has(edge.toNodeId))
      ) {
        edgeMap.set(edge.edgeId, edge);
      }
    }

    let unresolvedDependencies: GraphUnresolvedDependencyRecord[] = [];
    if (options.includeUnresolved !== false && root.nodeType === "file" && root.fileId !== null) {
      unresolvedDependencies = await withTimeoutAndAbort(
        listUnresolvedDependenciesGraph(ctx.canonicalRoot, {
          fileId: root.fileId,
          limit: 40,
        }),
        signal
      );
      for (const u of unresolvedDependencies) {
        const edgeId = `edge:unresolved:${u.dependencyId}`;
        if (!edgeMap.has(edgeId) && edgeMap.size < maxEdges) {
          edgeMap.set(edgeId, {
            edgeId,
            fromNodeId: u.importerNodeId,
            toNodeId: null,
            edgeType: "unresolved_dependency",
            sourceRecordId: u.dependencyId,
            sourceSpecifier: u.sourceSpecifier,
            dependencyKind: u.dependencyKind,
            resolutionStatus: u.resolutionStatus,
            isTypeOnly: u.isTypeOnly,
            importedName: u.importedName,
            localName: u.localName,
            sourceExportName: null,
            startLine: u.startLine,
            resolvedPackageName: null,
            diagnostic: u.diagnostic,
          });
        }
      }
    }

    return {
      projectId: ctx.primaryProjectId,
      storageProjectId: ctx.storageProjectId,
      graphRevision: ctx.graphRevision,
      graphStatus: ctx.graphStatus,
      stale: ctx.stale,
      rootNodeId: res.rootNodeId,
      depth: res.depth,
      nodes: visibleNodes,
      edges: Array.from(edgeMap.values()),
      unresolvedDependencies,
      truncated: res.truncated,
      truncationReason: res.truncationReason,
      durationMs: res.durationMs,
    };
  }

  public async getNodeDetails(
    projectId: string,
    nodeId: string,
    signal?: AbortSignal
  ): Promise<GraphNodeDetailsResponse> {
    const ctx = this.resolveProject(projectId);
    const cleanNodeId = validateNodeIdParam(nodeId);
    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);

    const node = await withTimeoutAndAbort(graphSvc.getNode(cleanNodeId), signal);
    if (!node) {
      throw new GraphHttpError("NODE_NOT_FOUND", `Graph node '${cleanNodeId}' was not found.`, 404);
    }
    if (!isVisibleNode(node)) {
      throw new GraphHttpError("ACCESS_DENIED", "Access to sensitive node is blocked.", 403);
    }

    const [incomingEdgesRaw, outgoingEdgesRaw] = await Promise.all([
      withTimeoutAndAbort(
        graphSvc.getIncomingEdges(cleanNodeId, {
          includeUnresolved: false,
          limit: 120,
        }),
        signal
      ),
      withTimeoutAndAbort(
        graphSvc.getOutgoingEdges(cleanNodeId, {
          includeUnresolved: true,
          limit: 120,
        }),
        signal
      ),
    ]);

    const connectedMap = new Map<string, GraphAnnotatedNode>();
    const edgePartnerIds = new Set<string>();
    for (const e of incomingEdgesRaw) {
      edgePartnerIds.add(e.fromNodeId);
    }
    for (const e of outgoingEdgesRaw) {
      if (e.toNodeId) edgePartnerIds.add(e.toNodeId);
    }
    edgePartnerIds.delete(cleanNodeId);

    const partnerLookups = Array.from(edgePartnerIds).slice(0, 60);
    await Promise.all(
      partnerLookups.map(async (pid) => {
        const pn = await graphSvc.getNode(pid);
        if (pn && isVisibleNode(pn)) {
          connectedMap.set(pn.nodeId, pn);
        }
      })
    );

    const incomingEdges = incomingEdgesRaw.filter(
      (e) => connectedMap.has(e.fromNodeId) || e.fromNodeId === cleanNodeId
    );
    const outgoingEdges = outgoingEdgesRaw.filter(
      (e) => e.toNodeId === null || connectedMap.has(e.toNodeId) || e.toNodeId === cleanNodeId
    );

    let parentSymbolName: string | null = null;
    let navigation: GraphNavigationTarget | null = null;
    let unresolvedDependencies: GraphUnresolvedDependencyRecord[] = [];

    if (node.nodeType === "file" && node.relativePath) {
      navigation = {
        filePath: node.relativePath,
        fileId: node.fileId,
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 1,
      };
      if (node.fileId !== null) {
        unresolvedDependencies = await withTimeoutAndAbort(
          listUnresolvedDependenciesGraph(ctx.canonicalRoot, {
            fileId: node.fileId,
            limit: 50,
          }),
          signal
        );
      }
    } else if (node.nodeType === "symbol" && node.fileId !== null) {
      const syms = await withTimeoutAndAbort(
        getSymbolsByFileId(ctx.canonicalRoot, node.fileId, { limit: 300, offset: 0 }),
        signal
      );
      const matchedSym = syms.find((s) => s.symbolId === node.entityId);
      if (matchedSym && node.relativePath) {
        navigation = {
          filePath: node.relativePath,
          fileId: node.fileId,
          startLine: Math.max(1, matchedSym.startLine),
          startColumn: Math.max(1, matchedSym.startColumn + 1),
          endLine: Math.max(1, matchedSym.endLine),
          endColumn: Math.max(1, matchedSym.endColumn + 1),
        };
        if (matchedSym.parentSymbolId) {
          const parentSym = await getParentSymbol(
            ctx.canonicalRoot,
            matchedSym.symbolId
          ).catch(() => null);
          parentSymbolName = parentSym?.name ?? null;
        }
      }
    }

    const dependencyEdges = outgoingEdges.filter(
      (e) =>
        e.edgeType === "imports_module" ||
        e.edgeType === "reexports_module" ||
        e.edgeType === "depends_on_package" ||
        e.edgeType === "imports_symbol" ||
        e.edgeType === "calls_symbol" ||
        e.edgeType === "references_symbol" ||
        e.edgeType === "binds_handler" ||
        e.edgeType === "renders_component" ||
        e.edgeType === "dispatches_thunk" ||
        e.edgeType === "unresolved_dependency"
    );

    let resolutionSummary = "Indexed in Project Graph";
    if (node.nodeType === "external_package") {
      resolutionSummary = `External package (${incomingEdges.length} importing references)`;
    } else if (unresolvedDependencies.length > 0) {
      resolutionSummary = `${unresolvedDependencies.length} unresolved or ambiguous import(s)`;
    }

    return {
      projectId: ctx.primaryProjectId,
      storageProjectId: ctx.storageProjectId,
      graphRevision: ctx.graphRevision,
      graphStatus: ctx.graphStatus,
      stale: ctx.stale,
      node: {
        ...node,
        inDegree: incomingEdges.length,
        outDegree: outgoingEdges.length,
        parentSymbolName,
        navigation,
      },
      incomingCount: incomingEdges.length,
      outgoingCount: outgoingEdges.length,
      dependencyCount: dependencyEdges.length,
      incomingEdges,
      outgoingEdges,
      connectedNodes: Array.from(connectedMap.values()),
      unresolvedDependencies,
      resolutionSummary,
    };
  }

  public async searchNodes(
    projectId: string,
    options: {
      query: string;
      nodeTypes?: GraphNodeType[];
      symbolKinds?: string[];
      semanticRoles?: string[];
      limit?: number;
    },
    signal?: AbortSignal
  ): Promise<GraphSearchResponse> {
    const ctx = this.resolveProject(projectId);
    const cleanQuery = options.query.trim();
    if (!cleanQuery) {
      return {
        projectId: ctx.primaryProjectId,
        graphRevision: ctx.graphRevision,
        stale: ctx.stale,
        query: "",
        totalMatched: 0,
        items: [],
      };
    }

    const limit = Math.max(1, Math.min(50, options.limit ?? 25));
    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const itemMap = new Map<string, GraphSearchItem>();
    const lowerQ = cleanQuery.toLowerCase();

    const wantType = (nt: GraphNodeType) =>
      !options.nodeTypes || options.nodeTypes.length === 0 || options.nodeTypes.includes(nt);

    // 1. Reuse Symbol Index exact/prefix/substring lookup
    if (wantType("symbol")) {
      const syms = await withTimeoutAndAbort(
        findSymbolsByName(ctx.canonicalRoot, {
          name: cleanQuery,
          exact: false,
          limit: 30,
        }),
        signal
      ).catch(() => []);

      for (const s of syms) {
        assertNotAborted(signal);
        if (
          options.symbolKinds &&
          options.symbolKinds.length > 0 &&
          !options.symbolKinds.includes(s.kind)
        ) {
          continue;
        }
        if (
          options.semanticRoles &&
          options.semanticRoles.length > 0 &&
          (!s.semanticRole || !options.semanticRoles.includes(s.semanticRole))
        ) {
          continue;
        }

        const gNode = await graphSvc.getNode(makeSymbolNodeId(s.symbolId));
        if (!gNode || !isVisibleNode(gNode)) continue;

        const exactBonus = s.name.toLowerCase() === lowerQ ? 40 : 20;
        if (!itemMap.has(gNode.nodeId)) {
          itemMap.set(gNode.nodeId, {
            node: {
              ...gNode,
              navigation: gNode.relativePath
                ? {
                    filePath: gNode.relativePath,
                    fileId: s.fileId,
                    startLine: Math.max(1, s.startLine),
                    startColumn: Math.max(1, s.startColumn + 1),
                    endLine: Math.max(1, s.endLine),
                    endColumn: Math.max(1, s.endColumn + 1),
                  }
                : null,
            },
            matchSource: "symbol",
            score: 80 + exactBonus,
          });
        }
      }
    }

    // 2. Reuse Knowledge Layer FTS5/unit search (files, symbols, modules, packages)
    const ftsToken = cleanQuery.replace(/["'*():^]/g, " ").trim();
    const knowledgeHits = await withTimeoutAndAbort(
      searchKnowledgeUnits(ctx.canonicalRoot, {
        exactTerms: [cleanQuery],
        ftsQuery: ftsToken ? `${ftsToken}*` : undefined,
        likeTerms: [cleanQuery],
        limit: 30,
      }),
      signal
    ).catch(() => []);

    for (const hit of knowledgeHits) {
      assertNotAborted(signal);
      let candidateNodeId: string | null = null;
      if (hit.unit.entityType === "file" && hit.unit.fileId !== null) {
        candidateNodeId = makeFileNodeId(hit.unit.fileId);
      } else if (hit.unit.entityType === "symbol") {
        candidateNodeId = makeSymbolNodeId(hit.unit.entityId);
      } else if (hit.unit.entityType === "external_package") {
        candidateNodeId = makePackageNodeId(ctx.storageProjectId, hit.unit.entityId);
      } else if (hit.unit.entityType === "directory") {
        candidateNodeId = makeDirectoryNodeId(ctx.storageProjectId, hit.unit.entityId);
      }
      if (!candidateNodeId || itemMap.has(candidateNodeId)) continue;

      const gNode = await graphSvc.getNode(candidateNodeId);
      if (!gNode || !isVisibleNode(gNode)) continue;
      if (!wantType(gNode.nodeType)) continue;
      if (
        gNode.nodeType === "symbol" &&
        options.symbolKinds &&
        options.symbolKinds.length > 0 &&
        (!gNode.symbolKind || !options.symbolKinds.includes(gNode.symbolKind))
      ) {
        continue;
      }

      itemMap.set(gNode.nodeId, {
        node: {
          ...gNode,
          navigation:
            gNode.nodeType === "file" && gNode.relativePath
              ? {
                  filePath: gNode.relativePath,
                  fileId: gNode.fileId,
                  startLine: 1,
                  startColumn: 1,
                  endLine: 1,
                  endColumn: 1,
                }
              : null,
        },
        matchSource:
          gNode.nodeType === "external_package"
            ? "package"
            : gNode.nodeType === "directory"
              ? "directory"
              : "knowledge",
        score: hit.matchSource === "exact" ? 115 : Math.max(40, Math.round(90 - Math.abs(hit.bm25Rank))),
      });
    }

    // 3. Direct exact file path check + bounded file cursor match for exact filename queries
    if (wantType("file") || wantType("directory")) {
      const exactFile = await getFileByPath(ctx.canonicalRoot, cleanQuery).catch(() => null);
      if (exactFile && !isSensitivePath(exactFile.relativePath)) {
        const fidNode = await graphSvc.getNode(makeFileNodeId(exactFile.fileId));
        if (fidNode && wantType(fidNode.nodeType) && !itemMap.has(fidNode.nodeId)) {
          itemMap.set(fidNode.nodeId, {
            node: {
              ...fidNode,
              navigation: {
                filePath: exactFile.relativePath,
                fileId: exactFile.fileId,
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 1,
              },
            },
            matchSource: "file",
            score: 120,
          });
        }
      }

      if (itemMap.size < limit) {
        let cursorAfter = 0;
        for (let page = 0; page < 4 && itemMap.size < limit; page++) {
          const rows = await listFilesCursor(ctx.canonicalRoot, {
            afterFileId: cursorAfter,
            limit: 250,
          }).catch(() => []);
          if (rows.length === 0) break;
          cursorAfter = rows[rows.length - 1]!.fileId;

          for (const rec of rows) {
            if (itemMap.size >= limit) break;
            if (isSensitivePath(rec.relativePath)) continue;
            if (
              rec.relativePath.toLowerCase().includes(lowerQ) ||
              rec.fileName.toLowerCase().includes(lowerQ)
            ) {
              const targetId =
                rec.entryType === "folder"
                  ? makeDirectoryNodeId(ctx.storageProjectId, rec.relativePath)
                  : makeFileNodeId(rec.fileId);
              if (itemMap.has(targetId)) continue;
              const gNode = await graphSvc.getNode(targetId);
              if (gNode && isVisibleNode(gNode) && wantType(gNode.nodeType)) {
                itemMap.set(gNode.nodeId, {
                  node: {
                    ...gNode,
                    navigation:
                      gNode.nodeType === "file"
                        ? {
                            filePath: rec.relativePath,
                            fileId: rec.fileId,
                            startLine: 1,
                            startColumn: 1,
                            endLine: 1,
                            endColumn: 1,
                          }
                        : null,
                  },
                  matchSource: rec.entryType === "folder" ? "directory" : "file",
                  score: rec.fileName.toLowerCase() === lowerQ ? 105 : 70,
                });
              }
            }
          }
          if (rows.length < 250) break;
        }
      }
    }

    // 4. External package lookup when searching package names
    if (wantType("external_package") && itemMap.size < limit) {
      const pkgHubs = await listHighDegreeNodes(ctx.canonicalRoot, {
        nodeTypes: ["external_package"],
        limit: 80,
      }).catch(() => []);
      for (const h of pkgHubs) {
        if (itemMap.size >= limit) break;
        if (itemMap.has(h.node.nodeId)) continue;
        const name = (h.node.packageName ?? h.node.label).toLowerCase();
        if (name.includes(lowerQ)) {
          itemMap.set(h.node.nodeId, {
            node: { ...h.node, inDegree: h.inDegree, outDegree: h.outDegree },
            matchSource: "package",
            score: name === lowerQ ? 110 : 75,
          });
        }
      }
    }

    const sorted = Array.from(itemMap.values())
      .sort((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label))
      .slice(0, limit);

    return {
      projectId: ctx.primaryProjectId,
      graphRevision: ctx.graphRevision,
      stale: ctx.stale,
      query: cleanQuery,
      totalMatched: sorted.length,
      items: sorted,
    };
  }

  public async tracePath(
    projectId: string,
    options: {
      fromNodeId: string;
      toNodeId: string;
      maxDepth?: number;
      direction?: "outgoing" | "both";
      edgeTypes?: GraphEdgeType[];
    },
    signal?: AbortSignal
  ): Promise<
    GraphPathResult & {
      projectId: string;
      graphRevision: number;
      stale: boolean;
    }
  > {
    const ctx = this.resolveProject(projectId);
    const fromNodeId = validateNodeIdParam(options.fromNodeId);
    const toNodeId = validateNodeIdParam(options.toNodeId);

    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const [fromNode, toNode] = await Promise.all([
      withTimeoutAndAbort(graphSvc.getNode(fromNodeId), signal),
      withTimeoutAndAbort(graphSvc.getNode(toNodeId), signal),
    ]);

    if (!fromNode) {
      throw new GraphHttpError("NODE_NOT_FOUND", `Source node '${fromNodeId}' not found.`, 404);
    }
    if (!toNode) {
      throw new GraphHttpError("NODE_NOT_FOUND", `Destination node '${toNodeId}' not found.`, 404);
    }
    if (!isVisibleNode(fromNode) || !isVisibleNode(toNode)) {
      throw new GraphHttpError("ACCESS_DENIED", "Access to sensitive node in path trace is blocked.", 403);
    }

    const maxDepth = Math.max(1, Math.min(GRAPH_UI_MAX_PATH_DEPTH, options.maxDepth ?? 4));
    const res = await withTimeoutAndAbort(
      graphSvc.findPath({
        fromNodeId,
        toNodeId,
        maxDepth,
        direction: options.direction ?? "outgoing",
        edgeTypes: options.edgeTypes ?? [
          "imports_module",
          "reexports_module",
          "depends_on_package",
          "imports_symbol",
          "calls_symbol",
          "references_symbol",
          "binds_handler",
          "renders_component",
          "dispatches_thunk",
          "declares_symbol",
        ],
        maxVisitedNodes: 500,
      }),
      signal
    );

    const visibleNodes = res.nodes.filter(isVisibleNode);
    const visibleIds = new Set(visibleNodes.map((n) => n.nodeId));
    const visibleEdges = res.edges.filter(
      (e) => visibleIds.has(e.fromNodeId) && e.toNodeId !== null && visibleIds.has(e.toNodeId)
    );

    return {
      ...res,
      nodes: visibleNodes,
      edges: visibleEdges,
      projectId: ctx.primaryProjectId,
      graphRevision: ctx.graphRevision,
      stale: ctx.stale,
    };
  }

  public async getCatalog(
    projectId: string,
    options: { kind: "directory" | "file" | "symbol" | "external_package"; limit?: number },
    signal?: AbortSignal
  ): Promise<GraphCatalogResponse> {
    const ctx = this.resolveProject(projectId);
    const limit = Math.max(1, Math.min(80, options.limit ?? 40));
    const graphSvc = this.lifecycle.getProjectGraph(ctx.canonicalRoot);
    const items: GraphCatalogItem[] = [];

    if (options.kind === "symbol") {
      const exported = await withTimeoutAndAbort(
        listExportedSymbols(ctx.canonicalRoot, { limit: limit * 2, offset: 0 }),
        signal
      ).catch(() => []);
      for (const s of exported) {
        if (items.length >= limit) break;
        const gNode = await graphSvc.getNode(makeSymbolNodeId(s.symbolId));
        if (!gNode || !isVisibleNode(gNode)) continue;
        items.push({
          node: {
            ...gNode,
            navigation: gNode.relativePath
              ? {
                  filePath: gNode.relativePath,
                  fileId: s.fileId,
                  startLine: Math.max(1, s.startLine),
                  startColumn: Math.max(1, s.startColumn + 1),
                  endLine: Math.max(1, s.endLine),
                  endColumn: Math.max(1, s.endColumn + 1),
                }
              : null,
          },
          inDegree: 0,
          outDegree: 0,
        });
      }
    } else {
      const hubs = await withTimeoutAndAbort(
        listHighDegreeNodes(ctx.canonicalRoot, {
          nodeTypes: [options.kind],
          limit,
        }),
        signal
      );
      for (const h of hubs) {
        if (!isVisibleNode(h.node)) continue;
        items.push({
          node: {
            ...h.node,
            inDegree: h.inDegree,
            outDegree: h.outDegree,
          },
          inDegree: h.inDegree,
          outDegree: h.outDegree,
        });
      }
    }

    return {
      projectId: ctx.primaryProjectId,
      graphRevision: ctx.graphRevision,
      stale: ctx.stale,
      kind: options.kind,
      items,
    };
  }
}
