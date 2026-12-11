import type { GraphEdge, GraphNode, GraphNeighborhoodResult } from "../../../native/codetraxisCore";
import type { TaskDecomposition, StructuralRole } from "./taskPlanner";

/** A neighborhood is a Rust traversal. Interpret each edge relative to its own
 * endpoints, including edges beyond the first hop and edges traversed backwards. */
export interface GraphStep {
  edge: GraphEdge;
  origin: GraphNode;
  peer: GraphNode;
  outgoing: boolean;
  depth: number;
}

export function neighborhoodSteps(hood: GraphNeighborhoodResult, direction: "incoming" | "both"): GraphStep[] {
  const nodes = new Map(hood.nodes.map(node => [node.nodeId, node]));
  const adjacent = new Map<string, GraphEdge[]>();
  for (const edge of hood.edges) {
    if (!edge.toNodeId || !nodes.has(edge.toNodeId) || !nodes.has(edge.fromNodeId)) continue;
    for (const id of direction === "incoming" ? [edge.toNodeId] : [edge.fromNodeId, edge.toNodeId]) {
      const list = adjacent.get(id) ?? [];
      list.push(edge);
      adjacent.set(id, list);
    }
  }
  const queue = [{ id: hood.rootNodeId, depth: 0 }];
  const visited = new Set([hood.rootNodeId]);
  const seenEdges = new Set<string>();
  const steps: GraphStep[] = [];
  for (const { id, depth } of queue) {
    for (const edge of adjacent.get(id) ?? []) {
      if (seenEdges.has(edge.edgeId)) continue;
      seenEdges.add(edge.edgeId);
      const outgoing = edge.fromNodeId === id;
      const peerId = outgoing ? edge.toNodeId! : edge.fromNodeId;
      steps.push({ edge, origin: nodes.get(id)!, peer: nodes.get(peerId)!, outgoing, depth: depth + 1 });
      if (!visited.has(peerId)) {
        visited.add(peerId);
        queue.push({ id: peerId, depth: depth + 1 });
      }
    }
  }
  return steps;
}

export function explorationDepth(plan: TaskDecomposition, maxDepth: number, connectedHops: number,
  connectedRoles: ReadonlySet<StructuralRole>): number {
  if (!plan.isNaturalLanguageTask) return maxDepth;
  const missingRole = plan.roles.some(role => !connectedRoles.has(role));
  const needsChain = plan.relationships.length > 0 || plan.operations.length > 0;
  return missingRole || (needsChain && connectedHops < maxDepth) ? maxDepth : Math.min(1, maxDepth);
}
