import {
  getGraphNeighborhood,
  getGraphNodeByEntity,
  getSymbolsByFileId,
  type GraphEdge,
  type GraphNode,
  type StoredSymbolRecord,
} from "../native/codetraxisCore";
import {
  correlateRuntimeStackToWorkspaceAsync,
  type HermesReleaseArtifact,
  type RuntimeSourceCorrelation,
} from "./runtimeSourceCorrelator";
import type { RetainedRuntimeMeta } from "../utils/agent/debugHub";

export type OverlayRelationType =
  | "runtime_observed_at_symbol"
  | "runtime_observed_at_file"
  | "none";

export interface SymbolOwnershipResult {
  status: "resolved" | "ambiguous" | "none_containing" | "skipped_unverified_freshness";
  symbol?: {
    id: string;
    name: string;
    qualifiedName: string;
    kind: string;
    startLine: number;
    endLine: number;
  };
  ambiguousCandidates?: Array<{ id: string; name: string; kind: string }>;
}

export interface StaticRelationSummary {
  provenance: "static_resolved";
  nodeId: string;
  outgoing: Array<{
    edgeType: string;
    targetNodeId: string;
    targetLabel?: string;
    targetPath?: string;
  }>;
  incoming: Array<{
    edgeType: string;
    sourceNodeId: string;
    sourceLabel?: string;
    sourcePath?: string;
  }>;
}

export interface RuntimeGraphOverlayEntry {
  overlayRelation: OverlayRelationType;
  correlation: RuntimeSourceCorrelation & {
    symbol?: SymbolOwnershipResult["symbol"];
    symbolStatus?: SymbolOwnershipResult["status"];
    ambiguousCandidates?: SymbolOwnershipResult["ambiguousCandidates"];
  };
  staticRelations?: StaticRelationSummary;
}

function containsPosition(s: StoredSymbolRecord, line: number, column?: number): boolean {
  if (line < s.startLine || line > s.endLine) return false;
  if (column !== undefined && column >= 0) {
    if (line === s.startLine && column < s.startColumn) return false;
    if (line === s.endLine && column > s.endColumn) return false;
  }
  return true;
}

function symbolSpan(s: StoredSymbolRecord): number {
  if (s.endOffset > s.startOffset) {
    return s.endOffset - s.startOffset;
  }
  return (s.endLine - s.startLine) * 10_000 + Math.max(1, s.endColumn - s.startColumn);
}

const CALLABLE_OR_CONTAINER_KINDS = new Set([
  "function",
  "arrow_function",
  "method",
  "class",
  "component",
  "hook",
]);

export function resolveSymbolOwnershipFromList(
  symbols: StoredSymbolRecord[],
  line: number,
  column?: number
): SymbolOwnershipResult {
  const allContaining = symbols.filter(
    (s) => s.kind !== "parameter" && containsPosition(s, line, column)
  );
  const preferred = allContaining.filter((s) => CALLABLE_OR_CONTAINER_KINDS.has(s.kind));
  const pool = preferred.length > 0 ? preferred : allContaining;
  const candidates = pool
    .map((s) => ({ sym: s, span: symbolSpan(s) }))
    .sort((a, b) => a.span - b.span);

  if (candidates.length === 0) {
    return { status: "none_containing" };
  }

  const minSpan = candidates[0]!.span;
  const tied = candidates.filter((c) => c.span === minSpan).map((c) => c.sym);

  if (tied.length > 1) {
    return {
      status: "ambiguous",
      ambiguousCandidates: tied.slice(0, 5).map((s) => ({
        id: s.symbolId,
        name: s.name,
        kind: s.kind,
      })),
    };
  }

  const winner = tied[0]!;
  return {
    status: "resolved",
    symbol: {
      id: winner.symbolId,
      name: winner.name,
      qualifiedName: winner.qualifiedName,
      kind: winner.kind,
      startLine: winner.startLine,
      endLine: winner.endLine,
    },
  };
}

export async function buildRuntimeGraphOverlay(params: {
  stack: string | null | undefined;
  canonicalRoot: string;
  fileIdByPath: Map<string, number>;
  knownRelativePaths: Set<string>;
  runtimeMeta?: RetainedRuntimeMeta | null;
  metroPort?: number;
  releaseArtifacts?: HermesReleaseArtifact[];
}): Promise<RuntimeGraphOverlayEntry> {
  const {
    stack,
    canonicalRoot,
    fileIdByPath,
    knownRelativePaths,
    runtimeMeta,
    metroPort,
    releaseArtifacts,
  } = params;

  const correlation = await correlateRuntimeStackToWorkspaceAsync({
    stack,
    canonicalRoot,
    knownRelativePaths,
    runtimeMeta,
    metroPort,
    releaseArtifacts,
  });

  if (correlation.status !== "resolved" || !correlation.sourceLocation) {
    return {
      overlayRelation: "none",
      correlation,
    };
  }

  // Requirement 11: Stale or unknown freshness must NOT produce a verified current symbol mapping
  if (correlation.sourceFreshness !== "verified") {
    return {
      overlayRelation: "runtime_observed_at_file",
      correlation: {
        ...correlation,
        symbolStatus: "skipped_unverified_freshness",
      },
    };
  }

  const fileId = fileIdByPath.get(correlation.sourceLocation.filePath);
  if (!fileId || correlation.sourceLocation.line === undefined) {
    return {
      overlayRelation: "runtime_observed_at_file",
      correlation: {
        ...correlation,
        symbolStatus: "none_containing",
      },
    };
  }

  const symbols = await getSymbolsByFileId(canonicalRoot, fileId, { limit: 2000 });
  const ownership = resolveSymbolOwnershipFromList(
    symbols,
    correlation.sourceLocation.line,
    correlation.sourceLocation.column
  );

  if (ownership.status !== "resolved" || !ownership.symbol) {
    return {
      overlayRelation: "runtime_observed_at_file",
      correlation: {
        ...correlation,
        symbolStatus: ownership.status,
        ...(ownership.ambiguousCandidates
          ? { ambiguousCandidates: ownership.ambiguousCandidates }
          : {}),
      },
    };
  }

  // Query bounded 1-hop static Project Graph neighborhood from Rust Core
  let staticRelations: StaticRelationSummary | undefined;
  try {
    const node = await getGraphNodeByEntity(canonicalRoot, "symbol", ownership.symbol.id);
    if (node) {
      const hood = await getGraphNeighborhood(canonicalRoot, {
        rootNodeId: node.nodeId,
        depth: 1,
        maxNodes: 12,
        maxEdges: 16,
      });
      const nodeMap = new Map<string, GraphNode>();
      for (const n of hood.nodes) nodeMap.set(n.nodeId, n);

      const outgoing: StaticRelationSummary["outgoing"] = [];
      const incoming: StaticRelationSummary["incoming"] = [];

      for (const e of hood.edges as GraphEdge[]) {
        if (e.fromNodeId === node.nodeId && e.toNodeId && outgoing.length < 8) {
          const target = nodeMap.get(e.toNodeId);
          outgoing.push({
            edgeType: e.edgeType,
            targetNodeId: e.toNodeId,
            ...(target?.label ? { targetLabel: target.label } : {}),
            ...(target?.relativePath ? { targetPath: target.relativePath } : {}),
          });
        } else if (e.toNodeId === node.nodeId && incoming.length < 8) {
          const src = nodeMap.get(e.fromNodeId);
          incoming.push({
            edgeType: e.edgeType,
            sourceNodeId: e.fromNodeId,
            ...(src?.label ? { sourceLabel: src.label } : {}),
            ...(src?.relativePath ? { sourcePath: src.relativePath } : {}),
          });
        }
      }

      staticRelations = {
        provenance: "static_resolved",
        nodeId: node.nodeId,
        outgoing,
        incoming,
      };
    }
  } catch {
    // Non-fatal: graph overlay falls back to symbol correlation without static neighbors
  }

  return {
    overlayRelation: "runtime_observed_at_symbol",
    correlation: {
      ...correlation,
      symbolStatus: "resolved",
      symbol: ownership.symbol,
    },
    ...(staticRelations ? { staticRelations } : {}),
  };
}
