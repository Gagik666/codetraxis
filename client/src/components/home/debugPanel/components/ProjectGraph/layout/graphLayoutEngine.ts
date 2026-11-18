import type { GraphEdge, GraphNode } from "../../../../../../axios/graph/graphApi";
import type { GraphLayoutMode, GraphPosition } from "../../../../../../redux/graphSlice/GraphSlice";

export interface LayoutInputNode {
  nodeId: string;
  nodeType: GraphNode["nodeType"];
  label: string;
  parentDir: string | null;
  relativePath: string | null;
}

export interface LayoutInputEdge {
  fromNodeId: string;
  toNodeId: string | null;
  edgeType: GraphEdge["edgeType"];
}

export interface ComputeLayoutRequest {
  nodes: LayoutInputNode[];
  edges: LayoutInputEdge[];
  mode: GraphLayoutMode;
  existingPositions: Record<string, GraphPosition>;
  rootNodeId?: string | null;
  focusNodeId?: string | null;
  preserveExisting?: boolean;
}

const NODE_WIDTH = 172;
const NODE_HEIGHT = 48;
const X_GAP = 250;
const Y_GAP = 92;

function deterministicHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildAdjacency(
  nodeIds: Set<string>,
  edges: LayoutInputEdge[]
): {
  outgoing: Map<string, string[]>;
  incoming: Map<string, string[]>;
} {
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const id of nodeIds) {
    outgoing.set(id, []);
    incoming.set(id, []);
  }
  for (const e of edges) {
    if (!e.toNodeId) continue;
    if (!nodeIds.has(e.fromNodeId) || !nodeIds.has(e.toNodeId)) continue;
    if (e.fromNodeId === e.toNodeId) continue;
    outgoing.get(e.fromNodeId)!.push(e.toNodeId);
    incoming.get(e.toNodeId)!.push(e.fromNodeId);
  }
  return { outgoing, incoming };
}

function resolveOverlapPass(
  positions: Record<string, GraphPosition>,
  nodeOrder: string[],
  pinned: Set<string>
): void {
  const minDx = NODE_WIDTH + 28;
  const minDy = NODE_HEIGHT + 22;

  for (let pass = 0; pass < 6; pass++) {
    let moved = false;
    for (let i = 0; i < nodeOrder.length; i++) {
      const aId = nodeOrder[i]!;
      const pa = positions[aId];
      if (!pa) continue;
      for (let j = i + 1; j < nodeOrder.length; j++) {
        const bId = nodeOrder[j]!;
        const pb = positions[bId];
        if (!pb) continue;

        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX < minDx && absY < minDy) {
          const pushX = (minDx - absX) * 0.55;
          const pushY = (minDy - absY) * 0.55;
          const dirX = dx >= 0 ? 1 : -1;
          const dirY = dy >= 0 ? 1 : -1;
          const aPinned = pinned.has(aId);
          const bPinned = pinned.has(bId);

          if (!bPinned && aPinned) {
            pb.x += dirX * pushX * 1.4;
            pb.y += dirY * pushY * 1.4;
          } else if (!aPinned && bPinned) {
            pa.x -= dirX * pushX * 1.4;
            pa.y -= dirY * pushY * 1.4;
          } else if (!aPinned && !bPinned) {
            if (pushX < pushY) {
              pa.x -= dirX * pushX * 0.5;
              pb.x += dirX * pushX * 0.5;
            } else {
              pa.y -= dirY * pushY * 0.5;
              pb.y += dirY * pushY * 0.5;
            }
          }
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
}

function placeOnlyNewNodesNearNeighbors(
  req: ComputeLayoutRequest,
  out: Record<string, GraphPosition>,
  pinned: Set<string>
): boolean {
  if (!req.preserveExisting) return false;
  const positionedCount = req.nodes.filter((n) => Boolean(req.existingPositions[n.nodeId])).length;
  if (positionedCount === 0) return false;

  for (const n of req.nodes) {
    if (req.existingPositions[n.nodeId]) {
      out[n.nodeId] = { ...req.existingPositions[n.nodeId]! };
      pinned.add(n.nodeId);
    }
  }

  if (positionedCount === req.nodes.length) {
    return true;
  }

  const nodeIds = new Set(req.nodes.map((n) => n.nodeId));
  const { outgoing, incoming } = buildAdjacency(nodeIds, req.edges);
  const unpositioned = req.nodes.filter((n) => !out[n.nodeId]);

  for (let i = 0; i < unpositioned.length; i++) {
    const node = unpositioned[i]!;
    const outIds = outgoing.get(node.nodeId) ?? [];
    const inIds = incoming.get(node.nodeId) ?? [];

    const anchors: Array<{ pos: GraphPosition; dir: number }> = [];
    for (const id of inIds) {
      if (out[id]) anchors.push({ pos: out[id]!, dir: 1 });
    }
    for (const id of outIds) {
      if (out[id]) anchors.push({ pos: out[id]!, dir: -1 });
    }

    if (anchors.length > 0) {
      let sumX = 0;
      let sumY = 0;
      let dirSum = 0;
      for (const a of anchors) {
        sumX += a.pos.x;
        sumY += a.pos.y;
        dirSum += a.dir;
      }
      const avgX = sumX / anchors.length;
      const avgY = sumY / anchors.length;
      const angle = ((deterministicHash(node.nodeId) % 360) * Math.PI) / 180;
      const radiusOffset = 140 + (i % 5) * 44;

      if (req.mode === "dependency_flow" || req.mode === "directory_tree") {
        const sign = dirSum >= 0 ? 1 : -1;
        out[node.nodeId] = {
          x: avgX + sign * X_GAP,
          y: avgY + ((i % 7) - 3) * Y_GAP,
        };
      } else {
        out[node.nodeId] = {
          x: avgX + Math.cos(angle) * radiusOffset,
          y: avgY + Math.sin(angle) * radiusOffset,
        };
      }
    } else {
      const h = deterministicHash(node.nodeId);
      const col = i % 4;
      const row = Math.floor(i / 4);
      out[node.nodeId] = {
        x: 120 + col * X_GAP + (h % 23),
        y: 120 + row * Y_GAP,
      };
    }
  }

  resolveOverlapPass(
    out,
    req.nodes.map((n) => n.nodeId),
    pinned
  );
  return true;
}

function layoutDependencyFlow(req: ComputeLayoutRequest): Record<string, GraphPosition> {
  const out: Record<string, GraphPosition> = {};
  const nodeIds = new Set(req.nodes.map((n) => n.nodeId));
  const { outgoing, incoming } = buildAdjacency(nodeIds, req.edges);

  // Layer nodes deterministically with cycle-safe Kahn relaxation
  const typeWeight: Record<GraphNode["nodeType"], number> = {
    project: 0,
    directory: 1,
    file: 2,
    symbol: 3,
    external_package: 4,
  };

  const layer = new Map<string, number>();
  for (const n of req.nodes) {
    layer.set(n.nodeId, typeWeight[n.nodeType]);
  }

  // Push dependency/structural edges rightwards up to bounded 6 passes (cycle safe)
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const edge of req.edges) {
      if (!edge.toNodeId) continue;
      if (!nodeIds.has(edge.fromNodeId) || !nodeIds.has(edge.toNodeId)) continue;
      const fromL = layer.get(edge.fromNodeId) ?? 0;
      const toL = layer.get(edge.toNodeId) ?? 0;
      if (toL <= fromL && fromL < 7) {
        layer.set(edge.toNodeId, fromL + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const byLayer = new Map<number, LayoutInputNode[]>();
  for (const n of req.nodes) {
    const l = layer.get(n.nodeId) ?? 0;
    const arr = byLayer.get(l) ?? [];
    arr.push(n);
    byLayer.set(l, arr);
  }

  const sortedLayers = Array.from(byLayer.keys()).sort((a, b) => a - b);
  for (const l of sortedLayers) {
    const group = byLayer.get(l)!;
    group.sort((a, b) => {
      const aDeg = (outgoing.get(a.nodeId)?.length ?? 0) + (incoming.get(a.nodeId)?.length ?? 0);
      const bDeg = (outgoing.get(b.nodeId)?.length ?? 0) + (incoming.get(b.nodeId)?.length ?? 0);
      return bDeg - aDeg || a.label.localeCompare(b.label);
    });
    const startY = -((group.length - 1) * Y_GAP) / 2;
    group.forEach((n, idx) => {
      out[n.nodeId] = {
        x: l * X_GAP,
        y: startY + idx * Y_GAP,
      };
    });
  }

  return out;
}

function layoutDirectoryTree(req: ComputeLayoutRequest): Record<string, GraphPosition> {
  const out: Record<string, GraphPosition> = {};
  const depthOf = (n: LayoutInputNode): number => {
    if (n.nodeType === "project") return 0;
    if (n.nodeType === "external_package") return 4;
    const baseDepth = n.relativePath ? n.relativePath.split("/").filter(Boolean).length : 1;
    if (n.nodeType === "symbol") return Math.min(6, baseDepth + 1);
    return Math.min(5, baseDepth);
  };

  const buckets = new Map<number, LayoutInputNode[]>();
  for (const n of req.nodes) {
    const d = depthOf(n);
    const list = buckets.get(d) ?? [];
    list.push(n);
    buckets.set(d, list);
  }

  for (const d of Array.from(buckets.keys()).sort((a, b) => a - b)) {
    const group = buckets.get(d)!;
    group.sort((a, b) =>
      (a.relativePath ?? a.label).localeCompare(b.relativePath ?? b.label)
    );
    const startY = -((group.length - 1) * Y_GAP) / 2;
    group.forEach((n, idx) => {
      out[n.nodeId] = {
        x: d * X_GAP,
        y: startY + idx * Y_GAP,
      };
    });
  }

  return out;
}

function layoutRadial(req: ComputeLayoutRequest): Record<string, GraphPosition> {
  const out: Record<string, GraphPosition> = {};
  const nodeIds = new Set(req.nodes.map((n) => n.nodeId));
  const { outgoing, incoming } = buildAdjacency(nodeIds, req.edges);

  const centerId =
    (req.focusNodeId && nodeIds.has(req.focusNodeId) ? req.focusNodeId : null) ??
    (req.rootNodeId && nodeIds.has(req.rootNodeId) ? req.rootNodeId : null) ??
    req.nodes[0]?.nodeId ??
    null;

  if (!centerId) return out;

  const dist = new Map<string, number>([[centerId, 0]]);
  const q: string[] = [centerId];
  let head = 0;
  while (head < q.length) {
    const cur = q[head++]!;
    const cd = dist.get(cur)!;
    const neighbors = [...(outgoing.get(cur) ?? []), ...(incoming.get(cur) ?? [])];
    for (const nb of neighbors) {
      if (!dist.has(nb)) {
        dist.set(nb, cd + 1);
        q.push(nb);
      }
    }
  }

  for (const n of req.nodes) {
    if (!dist.has(n.nodeId)) dist.set(n.nodeId, 3);
  }

  const rings = new Map<number, LayoutInputNode[]>();
  for (const n of req.nodes) {
    const r = dist.get(n.nodeId)!;
    const list = rings.get(r) ?? [];
    list.push(n);
    rings.set(r, list);
  }

  for (const r of Array.from(rings.keys()).sort((a, b) => a - b)) {
    const group = rings.get(r)!;
    if (r === 0) {
      out[group[0]!.nodeId] = { x: 0, y: 0 };
      continue;
    }
    const radius = Math.max(190, r * 210, (group.length * 105) / (2 * Math.PI));
    group.sort((a, b) => a.label.localeCompare(b.label));
    group.forEach((n, idx) => {
      const angle = (2 * Math.PI * idx) / group.length;
      out[n.nodeId] = {
        x: Math.round(Math.cos(angle) * radius),
        y: Math.round(Math.sin(angle) * radius),
      };
    });
  }

  return out;
}

function layoutForce(req: ComputeLayoutRequest): Record<string, GraphPosition> {
  const out: Record<string, GraphPosition> = {};
  const count = req.nodes.length;
  if (count === 0) return out;

  const nodeIds = new Set(req.nodes.map((n) => n.nodeId));
  const initialRing = layoutRadial(req);
  for (const n of req.nodes) {
    out[n.nodeId] = req.existingPositions[n.nodeId]
      ? { ...req.existingPositions[n.nodeId]! }
      : { ...(initialRing[n.nodeId] ?? { x: 0, y: 0 }) };
  }

  const validEdges = req.edges.filter(
    (e) =>
      e.toNodeId !== null &&
      e.fromNodeId !== e.toNodeId &&
      nodeIds.has(e.fromNodeId) &&
      nodeIds.has(e.toNodeId)
  );

  // Bounded iterations proportional to subgraph size
  const iterations = Math.min(55, Math.max(20, Math.round(2200 / Math.max(25, count))));
  const k = 220;
  const kSq = k * k;
  const dispX = new Map<string, number>();
  const dispY = new Map<string, number>();

  for (let iter = 0; iter < iterations; iter++) {
    const temp = (1 - iter / iterations) * 90 + 10;
    for (const n of req.nodes) {
      dispX.set(n.nodeId, 0);
      dispY.set(n.nodeId, 0);
    }

    // Repulsion between nodes
    for (let i = 0; i < count; i++) {
      const a = req.nodes[i]!.nodeId;
      const pa = out[a]!;
      for (let j = i + 1; j < count; j++) {
        const b = req.nodes[j]!.nodeId;
        const pb = out[b]!;
        let dx = pa.x - pb.x;
        let dy = pa.y - pb.y;
        const distSq = dx * dx + dy * dy + 0.01;
        if (distSq > 900 * 900) continue; // spatial cutoff keeps O(N^2) fast
        const dist = Math.sqrt(distSq);
        const force = kSq / dist;
        dx = (dx / dist) * force;
        dy = (dy / dist) * force;
        dispX.set(a, dispX.get(a)! + dx);
        dispY.set(a, dispY.get(a)! + dy);
        dispX.set(b, dispX.get(b)! - dx);
        dispY.set(b, dispY.get(b)! - dy);
      }
    }

    // Edge spring attraction
    for (const e of validEdges) {
      const a = e.fromNodeId;
      const b = e.toNodeId!;
      const pa = out[a]!;
      const pb = out[b]!;
      const dx = pa.x - pb.x;
      const dy = pa.y - pb.y;
      const dist = Math.sqrt(dx * dx + dy * dy + 0.01);
      const force = (dist * dist) / (k * 1.35);
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      dispX.set(a, dispX.get(a)! - fx);
      dispY.set(a, dispY.get(a)! - fy);
      dispX.set(b, dispX.get(b)! + fx);
      dispY.set(b, dispY.get(b)! + fy);
    }

    // Apply bounded displacements
    for (const n of req.nodes) {
      const id = n.nodeId;
      const vx = dispX.get(id)!;
      const vy = dispY.get(id)!;
      const mag = Math.sqrt(vx * vx + vy * vy + 0.01);
      const step = Math.min(mag, temp);
      out[id]!.x += (vx / mag) * step;
      out[id]!.y += (vy / mag) * step;
    }
  }

  resolveOverlapPass(
    out,
    req.nodes.map((n) => n.nodeId),
    new Set()
  );

  for (const id of Object.keys(out)) {
    out[id] = {
      x: Math.round(out[id]!.x),
      y: Math.round(out[id]!.y),
    };
  }
  return out;
}

export function computeGraphLayout(req: ComputeLayoutRequest): Record<string, GraphPosition> {
  if (req.nodes.length === 0) return {};

  const incrementalOut: Record<string, GraphPosition> = {};
  const pinned = new Set<string>();
  if (placeOnlyNewNodesNearNeighbors(req, incrementalOut, pinned)) {
    return incrementalOut;
  }

  switch (req.mode) {
    case "directory_tree":
      return layoutDirectoryTree(req);
    case "force":
      return layoutForce(req);
    case "radial":
      return layoutRadial(req);
    case "dependency_flow":
    default:
      return layoutDependencyFlow(req);
  }
}
