import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from "react";
import type { GraphEdge, GraphNode, GraphNodeType, GraphUnresolvedDependencyRecord } from "../../../../../axios/graph/graphApi";
import type { GraphPosition } from "../../../../../redux/graphSlice/GraphSlice";
import styles from "./ProjectGraph.module.css";

export interface ProjectGraphCanvasHandle {
  fitView: () => void;
  zoomBy: (factor: number) => void;
  centerOnNode: (nodeId: string) => void;
}

interface ProjectGraphCanvasProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  positionsById: Record<string, GraphPosition>;
  selectedNodeId: string | null;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  pathNodeIds: Set<string>;
  pathEdgeIds: Set<string>;
  expandedNodeIds: Record<string, boolean>;
  unresolvedByImporterId: Record<string, GraphUnresolvedDependencyRecord[]>;
  onSelectNode: (nodeId: string | null) => void;
  onDoubleClickNode: (node: GraphNode) => void;
  onNodeDragEnd: (nodeId: string, x: number, y: number) => void;
}

interface Viewport {
  offsetX: number;
  offsetY: number;
  scale: number;
}

const NODE_W = 166;
const NODE_H = 44;

const NODE_STYLE: Record<
  GraphNodeType,
  { fill: string; stroke: string; badge: string; text: string; accent: string }
> = {
  project: {
    fill: "#242c3a",
    stroke: "#7587a6",
    badge: "PRJ",
    text: "#edf2ff",
    accent: "#7587a6",
  },
  directory: {
    fill: "#2b261d",
    stroke: "#cda869",
    badge: "DIR",
    text: "#f7ecd2",
    accent: "#cda869",
  },
  file: {
    fill: "#1f2720",
    stroke: "#8f9d6a",
    badge: "FILE",
    text: "#eef5e6",
    accent: "#8f9d6a",
  },
  symbol: {
    fill: "#28212e",
    stroke: "#9b859d",
    badge: "SYM",
    text: "#f4ecff",
    accent: "#9b859d",
  },
  external_package: {
    fill: "#2d201c",
    stroke: "#cf6a4c",
    badge: "PKG",
    text: "#ffeae4",
    accent: "#cf6a4c",
  },
};

function getEdgeStyle(edge: GraphEdge): { color: string; dashed: number[]; width: number } {
  switch (edge.edgeType) {
    case "imports_module":
      return { color: "#6c9be0", dashed: [], width: 1.5 };
    case "reexports_module":
      return { color: "#5ec2b0", dashed: [5, 4], width: 1.5 };
    case "depends_on_package":
      return { color: "#cf6a4c", dashed: [6, 3], width: 1.4 };
    case "imports_symbol":
      return { color: "#b18cd9", dashed: [3, 3], width: 1.4 };
    case "calls_symbol":
      return { color: "#d58bd2", dashed: [], width: 1.7 };
    case "references_symbol":
      return { color: "#b18cd9", dashed: [2, 3], width: 1.3 };
    case "binds_handler":
      return { color: "#e0a45c", dashed: [5, 3], width: 1.5 };
    case "renders_component":
      return { color: "#70c1b3", dashed: [], width: 1.6 };
    case "dispatches_thunk":
      return { color: "#e07878", dashed: [6, 3], width: 1.6 };
    case "unresolved_dependency":
      return { color: "#f59e0b", dashed: [4, 4], width: 1.6 };
    case "contains_directory":
    case "contains_file":
    case "declares_symbol":
    case "contains_symbol":
    default:
      return { color: "#50545d", dashed: [2, 3], width: 1.1 };
  }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawHexagon(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  const cut = 12;
  ctx.beginPath();
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w - cut, y);
  ctx.lineTo(x + w, y + h / 2);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x + cut, y + h);
  ctx.lineTo(x, y + h / 2);
  ctx.closePath();
}

function drawNodeShape(
  ctx: CanvasRenderingContext2D,
  node: GraphNode,
  x: number,
  y: number
): void {
  if (node.nodeType === "external_package") {
    drawHexagon(ctx, x, y, NODE_W, NODE_H);
  } else if (node.nodeType === "symbol") {
    drawRoundedRect(ctx, x, y, NODE_W, NODE_H, 20);
  } else if (node.nodeType === "project") {
    drawRoundedRect(ctx, x, y, NODE_W, NODE_H, 10);
  } else if (node.nodeType === "directory") {
    drawRoundedRect(ctx, x, y, NODE_W, NODE_H, 4);
  } else {
    drawRoundedRect(ctx, x, y, NODE_W, NODE_H, 7);
  }
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let cut = text;
  while (cut.length > 2 && ctx.measureText(`${cut}…`).width > maxW) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

export const ProjectGraphCanvas = forwardRef<ProjectGraphCanvasHandle, ProjectGraphCanvasProps>(
  function ProjectGraphCanvas(
    {
      nodes,
      edges,
      positionsById,
      selectedNodeId,
      highlightedNodeIds,
      highlightedEdgeIds,
      pathNodeIds,
      pathEdgeIds,
      expandedNodeIds,
      unresolvedByImporterId,
      onSelectNode,
      onDoubleClickNode,
      onNodeDragEnd,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [viewport, setViewport] = useState<Viewport>({ offsetX: 300, offsetY: 220, scale: 1 });
    const [hoverInfo, setHoverInfo] = useState<{
      x: number;
      y: number;
      title: string;
      subtitle: string;
    } | null>(null);
    const [legendOpen, setLegendOpen] = useState(true);

    const dragStateRef = useRef<{
      kind: "none" | "pan" | "node";
      startClientX: number;
      startClientY: number;
      moved: boolean;
      startOffsetX: number;
      startOffsetY: number;
      nodeId: string | null;
      nodeOrigX: number;
      nodeOrigY: number;
    }>({
      kind: "none",
      startClientX: 0,
      startClientY: 0,
      moved: false,
      startOffsetX: 0,
      startOffsetY: 0,
      nodeId: null,
      nodeOrigX: 0,
      nodeOrigY: 0,
    });

    const tempDragPosRef = useRef<Record<string, GraphPosition>>({});
    const autoFitRevisionRef = useRef<number>(0);

    const getPos = useCallback(
      (nid: string): GraphPosition => {
        return tempDragPosRef.current[nid] ?? positionsById[nid] ?? { x: 0, y: 0 };
      },
      [positionsById]
    );

    const fitView = useCallback(() => {
      const container = containerRef.current;
      if (!container || nodes.length === 0) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of nodes) {
        const p = getPos(n.nodeId);
        minX = Math.min(minX, p.x - NODE_W / 2);
        minY = Math.min(minY, p.y - NODE_H / 2);
        maxX = Math.max(maxX, p.x + NODE_W / 2);
        maxY = Math.max(maxY, p.y + NODE_H / 2);
      }

      const contentW = Math.max(120, maxX - minX);
      const contentH = Math.max(80, maxY - minY);
      const pad = 64;
      const scale = Math.max(
        0.25,
        Math.min(1.4, Math.min((rect.width - pad) / contentW, (rect.height - pad) / contentH))
      );
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      setViewport({
        scale,
        offsetX: rect.width / 2 - cx * scale,
        offsetY: rect.height / 2 - cy * scale,
      });
    }, [nodes, getPos]);

    const centerOnNode = useCallback(
      (nodeId: string) => {
        const container = containerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const p = getPos(nodeId);
        setViewport((prev) => ({
          ...prev,
          offsetX: rect.width / 2 - p.x * prev.scale,
          offsetY: rect.height / 2 - p.y * prev.scale,
        }));
      },
      [getPos]
    );

    useImperativeHandle(
      ref,
      () => ({
        fitView,
        zoomBy(factor: number) {
          const container = containerRef.current;
          if (!container) return;
          const rect = container.getBoundingClientRect();
          const cx = rect.width / 2;
          const cy = rect.height / 2;
          setViewport((prev) => {
            const nextScale = Math.max(0.2, Math.min(2.6, prev.scale * factor));
            const ratio = nextScale / prev.scale;
            return {
              scale: nextScale,
              offsetX: cx - (cx - prev.offsetX) * ratio,
              offsetY: cy - (cy - prev.offsetY) * ratio,
            };
          });
        },
        centerOnNode,
      }),
      [fitView, centerOnNode]
    );

    // Fit initial load once positions arrive
    useEffect(() => {
      if (nodes.length > 0 && Object.keys(positionsById).length >= nodes.length && autoFitRevisionRef.current === 0) {
        autoFitRevisionRef.current = 1;
        fitView();
      }
      if (nodes.length === 0) {
        autoFitRevisionRef.current = 0;
      }
    }, [nodes.length, positionsById, fitView]);

    // Precompute pair multiplicity so multiple imports between same nodes curve apart cleanly
    const edgeCurveMap = useMemo(() => {
      const buckets = new Map<string, GraphEdge[]>();
      for (const e of edges) {
        if (!e.toNodeId) continue;
        const a = e.fromNodeId < e.toNodeId ? e.fromNodeId : e.toNodeId;
        const b = e.fromNodeId < e.toNodeId ? e.toNodeId : e.fromNodeId;
        const key = `${a}::${b}`;
        const list = buckets.get(key) ?? [];
        list.push(e);
        buckets.set(key, list);
      }
      const offsets = new Map<string, number>();
      for (const list of buckets.values()) {
        if (list.length === 1) {
          offsets.set(list[0]!.edgeId, 0);
        } else {
          const mid = (list.length - 1) / 2;
          list.forEach((e, idx) => {
            offsets.set(e.edgeId, (idx - mid) * 28);
          });
        }
      }
      return offsets;
    }, [edges]);

    const drawFrame = useCallback(() => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const rect = container.getBoundingClientRect();
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, rect.width, rect.height);

      // Subtle coordinate grid
      ctx.strokeStyle = "rgba(255, 255, 255, 0.03)";
      ctx.lineWidth = 1;
      const gridStep = Math.max(24, 48 * viewport.scale);
      const startX = ((viewport.offsetX % gridStep) + gridStep) % gridStep;
      const startY = ((viewport.offsetY % gridStep) + gridStep) % gridStep;
      ctx.beginPath();
      for (let gx = startX; gx < rect.width; gx += gridStep) {
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, rect.height);
      }
      for (let gy = startY; gy < rect.height; gy += gridStep) {
        ctx.moveTo(0, gy);
        ctx.lineTo(rect.width, gy);
      }
      ctx.stroke();

      ctx.translate(viewport.offsetX, viewport.offsetY);
      ctx.scale(viewport.scale, viewport.scale);

      const hasPathHighlight = pathNodeIds.size > 0;
      const hasNodeHighlight = Boolean(selectedNodeId && highlightedNodeIds.size > 0);
      const hasFocusFilter = hasPathHighlight || hasNodeHighlight;

      // 1. Edges
      for (const edge of edges) {
        if (!edge.toNodeId) {
          // Render unresolved dependency warning stub attached to source file node
          const p = getPos(edge.fromNodeId);
          ctx.save();
          ctx.strokeStyle = "#f59e0b";
          ctx.setLineDash([4, 3]);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(p.x + NODE_W / 2, p.y + 8);
          ctx.lineTo(p.x + NODE_W / 2 + 28, p.y + 18);
          ctx.stroke();
          ctx.fillStyle = "#f59e0b";
          ctx.beginPath();
          ctx.arc(p.x + NODE_W / 2 + 30, p.y + 18, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
          continue;
        }

        const fromP = getPos(edge.fromNodeId);
        const toP = getPos(edge.toNodeId);
        const isOnPath = pathEdgeIds.has(edge.edgeId);
        const isEdgeHighlighted = isOnPath || highlightedEdgeIds.has(edge.edgeId);

        const st = getEdgeStyle(edge);
        ctx.save();
        if (hasFocusFilter && !isEdgeHighlighted) {
          ctx.globalAlpha = 0.2;
        } else if (isOnPath) {
          ctx.globalAlpha = 1;
        } else {
          ctx.globalAlpha = 0.85;
        }

        ctx.strokeStyle = isOnPath ? "#fbbf24" : isEdgeHighlighted ? "#a8c7fa" : st.color;
        ctx.lineWidth = isOnPath ? 2.6 : isEdgeHighlighted ? st.width + 0.7 : st.width;
        ctx.setLineDash(st.dashed);

        const dx = toP.x - fromP.x;
        const dy = toP.y - fromP.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const nx = -dy / dist;
        const ny = dx / dist;
        const curveOffset = edgeCurveMap.get(edge.edgeId) ?? 0;

        const ctrlX = (fromP.x + toP.x) / 2 + nx * curveOffset;
        const ctrlY = (fromP.y + toP.y) / 2 + ny * curveOffset;

        ctx.beginPath();
        ctx.moveTo(fromP.x, fromP.y);
        if (curveOffset === 0) {
          ctx.lineTo(toP.x, toP.y);
        } else {
          ctx.quadraticCurveTo(ctrlX, ctrlY, toP.x, toP.y);
        }
        ctx.stroke();

        // Directional arrowhead near destination border
        if (viewport.scale > 0.4) {
          const endAngle = Math.atan2(toP.y - ctrlY, toP.x - ctrlX);
          const tipX = toP.x - Math.cos(endAngle) * (NODE_W * 0.42);
          const tipY = toP.y - Math.sin(endAngle) * (NODE_H * 0.45);
          ctx.setLineDash([]);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.moveTo(tipX, tipY);
          ctx.lineTo(tipX - 8 * Math.cos(endAngle - 0.35), tipY - 8 * Math.sin(endAngle - 0.35));
          ctx.lineTo(tipX - 8 * Math.cos(endAngle + 0.35), tipY - 8 * Math.sin(endAngle + 0.35));
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }

      // 2. Nodes
      for (const node of nodes) {
        const pos = getPos(node.nodeId);
        const x = pos.x - NODE_W / 2;
        const y = pos.y - NODE_H / 2;
        const palette = NODE_STYLE[node.nodeType] ?? NODE_STYLE.file;
        const isSelected = node.nodeId === selectedNodeId;
        const isOnPath = pathNodeIds.has(node.nodeId);
        const isProminent =
          isSelected ||
          isOnPath ||
          highlightedNodeIds.has(node.nodeId);
        const unresolvedCount = unresolvedByImporterId[node.nodeId]?.length ?? 0;

        ctx.save();
        if (hasFocusFilter && !isProminent) {
          ctx.globalAlpha = 0.25;
        }

        drawNodeShape(ctx, node, x, y);
        ctx.fillStyle = palette.fill;
        ctx.fill();

        ctx.lineWidth = isSelected ? 2.5 : isOnPath ? 2.2 : 1.3;
        ctx.strokeStyle = isSelected ? "#60a5fa" : isOnPath ? "#fbbf24" : palette.stroke;
        ctx.stroke();

        if (node.nodeType === "project") {
          drawRoundedRect(ctx, x - 3, y - 3, NODE_W + 6, NODE_H + 6, 12);
          ctx.strokeStyle = "rgba(117, 135, 166, 0.45)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // Left accent badge
        ctx.fillStyle = palette.accent;
        ctx.font = "600 9px 'Fira Code', monospace";
        ctx.fillText(palette.badge, x + 10, y + 15);

        if (expandedNodeIds[node.nodeId]) {
          ctx.fillStyle = "#8f9d6a";
          ctx.fillText("●", x + NODE_W - 14, y + 14);
        }

        if (unresolvedCount > 0) {
          ctx.fillStyle = "#f59e0b";
          ctx.fillText(`!${unresolvedCount}`, x + NODE_W - 28, y + 15);
        }

        // Primary label
        ctx.fillStyle = palette.text;
        ctx.font = "600 11px 'Fira Code', sans-serif";
        ctx.fillText(truncateText(ctx, node.label, NODE_W - 20), x + 10, y + 30);

        // Secondary hint at readable zoom
        if (viewport.scale >= 0.75 && node.relativePath && node.nodeType !== "directory") {
          ctx.fillStyle = "#838184";
          ctx.font = "400 9px 'Fira Code', monospace";
          const sub = node.symbolKind ? `${node.symbolKind}` : node.relativePath;
          ctx.fillText(truncateText(ctx, sub, NODE_W - 52), x + 42, y + 15);
        }

        ctx.restore();
      }

      ctx.restore();
    }, [
      nodes,
      edges,
      viewport,
      selectedNodeId,
      highlightedNodeIds,
      highlightedEdgeIds,
      pathNodeIds,
      pathEdgeIds,
      expandedNodeIds,
      unresolvedByImporterId,
      edgeCurveMap,
      getPos,
    ]);

    useEffect(() => {
      const raf = requestAnimationFrame(drawFrame);
      return () => cancelAnimationFrame(raf);
    }, [drawFrame]);

    useEffect(() => {
      const el = containerRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      const obs = new ResizeObserver(() => {
        drawFrame();
      });
      obs.observe(el);
      return () => obs.disconnect();
    }, [drawFrame]);

    const screenToWorld = (clientX: number, clientY: number): GraphPosition => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return { x: 0, y: 0 };
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      return {
        x: (sx - viewport.offsetX) / viewport.scale,
        y: (sy - viewport.offsetY) / viewport.scale,
      };
    };

    const hitTestNode = (wx: number, wy: number): GraphNode | null => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i]!;
        const p = getPos(n.nodeId);
        if (
          wx >= p.x - NODE_W / 2 &&
          wx <= p.x + NODE_W / 2 &&
          wy >= p.y - NODE_H / 2 &&
          wy <= p.y + NODE_H / 2
        ) {
          return n;
        }
      }
      return null;
    };

    const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const world = screenToWorld(e.clientX, e.clientY);
      const hit = hitTestNode(world.x, world.y);

      if (hit) {
        const orig = getPos(hit.nodeId);
        dragStateRef.current = {
          kind: "node",
          startClientX: e.clientX,
          startClientY: e.clientY,
          moved: false,
          startOffsetX: viewport.offsetX,
          startOffsetY: viewport.offsetY,
          nodeId: hit.nodeId,
          nodeOrigX: orig.x,
          nodeOrigY: orig.y,
        };
      } else {
        dragStateRef.current = {
          kind: "pan",
          startClientX: e.clientX,
          startClientY: e.clientY,
          moved: false,
          startOffsetX: viewport.offsetX,
          startOffsetY: viewport.offsetY,
          nodeId: null,
          nodeOrigX: 0,
          nodeOrigY: 0,
        };
      }
    };

    const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const ds = dragStateRef.current;
      const dx = e.clientX - ds.startClientX;
      const dy = e.clientY - ds.startClientY;

      if (ds.kind === "pan") {
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) ds.moved = true;
        setViewport((prev) => ({
          ...prev,
          offsetX: ds.startOffsetX + dx,
          offsetY: ds.startOffsetY + dy,
        }));
        return;
      }

      if (ds.kind === "node" && ds.nodeId) {
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) ds.moved = true;
        tempDragPosRef.current[ds.nodeId] = {
          x: Math.round(ds.nodeOrigX + dx / viewport.scale),
          y: Math.round(ds.nodeOrigY + dy / viewport.scale),
        };
        drawFrame();
        return;
      }

      const world = screenToWorld(e.clientX, e.clientY);
      const hit = hitTestNode(world.x, world.y);
      if (hit) {
        const rect = containerRef.current?.getBoundingClientRect();
        const rawX = e.clientX - (rect?.left ?? 0) + 12;
        const maxLeft = Math.max(8, (rect?.width ?? 500) - 210);
        setHoverInfo({
          x: Math.min(rawX, maxLeft),
          y: e.clientY - (rect?.top ?? 0) + 12,
          title: `${hit.nodeType}: ${hit.label}`,
          subtitle: hit.relativePath ?? hit.packageName ?? hit.nodeId,
        });
      } else if (hoverInfo) {
        setHoverInfo(null);
      }
    };

    const handleMouseUp = () => {
      const ds = dragStateRef.current;
      dragStateRef.current = { ...ds, kind: "none", nodeId: null };

      if (ds.kind === "node" && ds.nodeId) {
        if (ds.moved) {
          const finalPos = tempDragPosRef.current[ds.nodeId];
          delete tempDragPosRef.current[ds.nodeId];
          if (finalPos) {
            onNodeDragEnd(ds.nodeId, finalPos.x, finalPos.y);
          }
        } else {
          delete tempDragPosRef.current[ds.nodeId];
          onSelectNode(ds.nodeId);
        }
      } else if (ds.kind === "pan" && !ds.moved) {
        onSelectNode(null);
      }
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const world = screenToWorld(e.clientX, e.clientY);
      const hit = hitTestNode(world.x, world.y);
      if (hit) {
        onDoubleClickNode(hit);
      }
    };

    const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;

      setViewport((prev) => {
        const nextScale = Math.max(0.2, Math.min(2.6, prev.scale * factor));
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          offsetX: sx - (sx - prev.offsetX) * ratio,
          offsetY: sy - (sy - prev.offsetY) * ratio,
        };
      });
    };

    return (
      <div ref={containerRef} className={styles.canvasWrap} data-testid="project-graph-canvas-wrap">
        <canvas
          ref={canvasRef}
          className={styles.canvas}
          data-testid="project-graph-canvas"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => {
            setHoverInfo(null);
            if (dragStateRef.current.kind !== "none") {
              handleMouseUp();
            }
          }}
          onDoubleClick={handleDoubleClick}
          onWheel={handleWheel}
        />

        <div className={styles.overlayTopLeft}>
          <span className={styles.statPill} data-testid="graph-visible-counts">
            {nodes.length} nodes · {edges.length} edges
          </span>
          <span className={styles.statPill}>{Math.round(viewport.scale * 100)}%</span>
        </div>

        {hoverInfo && (
          <div
            style={{
              position: "absolute",
              left: hoverInfo.x,
              top: hoverInfo.y,
              background: "#161618",
              border: "1px solid #3a3d45",
              borderRadius: 5,
              padding: "5px 8px",
              pointerEvents: "none",
              zIndex: 25,
              fontSize: 10,
              maxWidth: 240,
            }}
          >
            <div style={{ fontWeight: 600, color: "#ececec" }}>{hoverInfo.title}</div>
            <div style={{ color: "#8d8d8d", overflowWrap: "anywhere" }}>{hoverInfo.subtitle}</div>
          </div>
        )}

        <div className={styles.legendCard}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
            <strong style={{ color: "#dcdcdc", fontSize: 10 }}>Legend</strong>
            <button
              type="button"
              className={styles.btn}
              style={{ height: 18, padding: "0 5px", fontSize: 9 }}
              onClick={() => setLegendOpen((v) => !v)}
            >
              {legendOpen ? "Hide" : "Show"}
            </button>
          </div>
          {legendOpen && (
            <>
              <div className={styles.legendRow}>
                <span><i className={styles.legendDot} style={{ background: "#7587a6" }} />Project</span>
                <span><i className={styles.legendDot} style={{ background: "#cda869" }} />Dir</span>
                <span><i className={styles.legendDot} style={{ background: "#8f9d6a" }} />File</span>
                <span><i className={styles.legendDot} style={{ background: "#9b859d", borderRadius: 9 }} />Symbol</span>
                <span><i className={styles.legendDot} style={{ background: "#cf6a4c" }} />Pkg</span>
              </div>
              <div className={styles.legendRow} style={{ color: "#909090" }}>
                <span>― Import</span>
                <span>╌ Re-export</span>
                <span>┄ Structural</span>
                <span style={{ color: "#f59e0b" }}>! Unresolved</span>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
);
