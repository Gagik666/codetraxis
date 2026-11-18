import { useState } from "react";
import type { EditorDescriptor, SupportedEditorId } from "../../../../../axios/editor/editorApi";
import type {
  GraphEdge,
  GraphNavigationTarget,
  GraphNode,
  GraphNodeDetailsResponse,
  GraphUnresolvedDependencyRecord,
} from "../../../../../axios/graph/graphApi";
import styles from "./ProjectGraph.module.css";

interface GraphDetailsPanelProps {
  open: boolean;
  selectedNode: GraphNode | null;
  details: GraphNodeDetailsResponse | null;
  detailsLoading: boolean;
  expandingNodeId: string | null;
  isExpanded: boolean;
  unresolvedFallback: GraphUnresolvedDependencyRecord[];
  availableEditors: EditorDescriptor[];
  preferredEditorId: SupportedEditorId | null;
  selectedEditorId?: SupportedEditorId;
  onSelectEditor?: (editorId: SupportedEditorId) => void;
  openingExternal: boolean;
  externalFeedback: { ok: boolean; message: string } | null;
  onClose: () => void;
  onExpandNode: (nodeId: string, direction?: "outgoing" | "incoming" | "both", depth?: number) => void;
  onCollapseNode: (nodeId: string) => void;
  onFocusNode: (nodeId: string) => void;
  onSelectConnectedNode: (nodeId: string) => void;
  onOpenSource: (target: GraphNavigationTarget) => void;
  onOpenInEditor: (target: GraphNavigationTarget, editorId?: SupportedEditorId) => void;
  onSetPathFrom: (nodeId: string) => void;
  onSetPathTo: (nodeId: string) => void;
}

export const GraphDetailsPanel = ({
  open,
  selectedNode,
  details,
  detailsLoading,
  expandingNodeId,
  isExpanded,
  unresolvedFallback,
  availableEditors,
  preferredEditorId,
  selectedEditorId,
  onSelectEditor,
  openingExternal,
  externalFeedback,
  onClose,
  onExpandNode,
  onCollapseNode,
  onFocusNode,
  onSelectConnectedNode,
  onOpenSource,
  onOpenInEditor,
  onSetPathFrom,
  onSetPathTo,
}: GraphDetailsPanelProps) => {
  const [localChosenEditorId, setLocalChosenEditorId] = useState<SupportedEditorId | "">("");

  if (!open) return null;

  const node = details?.node ?? selectedNode;
  const unresolved = details?.unresolvedDependencies ?? unresolvedFallback;
  const connectedMap = new Map<string, GraphNode>(
    (details?.connectedNodes ?? []).map((n) => [n.nodeId, n])
  );

  const navTarget: GraphNavigationTarget | null =
    node?.navigation ??
    (node?.nodeType === "file" && node.relativePath
      ? {
          filePath: node.relativePath,
          fileId: node.fileId,
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 1,
        }
      : null);

  const installedEditors = availableEditors.filter((e) => e.available);
  const effectiveEditorId: SupportedEditorId | undefined =
    (localChosenEditorId || undefined) ??
    selectedEditorId ??
    preferredEditorId ??
    installedEditors[0]?.id;
  const activeEditorLabel =
    availableEditors.find((e) => e.id === effectiveEditorId)?.label ?? "Editor";

  const renderEdgeItem = (edge: GraphEdge, dir: "in" | "out") => {
    const partnerId = dir === "in" ? edge.fromNodeId : edge.toNodeId;
    const partner = partnerId ? connectedMap.get(partnerId) : null;
    const label = partner
      ? partner.label
      : edge.sourceSpecifier ?? partnerId ?? "unresolved target";

    return (
      <div
        key={`${dir}:${edge.edgeId}`}
        className={styles.edgeRow}
        onClick={() => {
          if (partnerId) onSelectConnectedNode(partnerId);
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
          <strong style={{ color: "#dcdcdc", fontSize: 11 }}>{label}</strong>
          <span className={styles.typeBadge}>{edge.edgeType}</span>
        </div>
        <div style={{ fontSize: 10, color: "#888" }}>
          {edge.sourceSpecifier ? `${edge.sourceSpecifier} · ` : ""}
          {edge.startLine ? `line ${edge.startLine} · ` : ""}
          {edge.resolutionStatus ?? "resolved"}
          {edge.isTypeOnly ? " · type-only" : ""}
        </div>
      </div>
    );
  };

  return (
    <aside className={styles.detailsPanel} data-testid="graph-details-panel">
      <div className={styles.panelHeader}>
        <span>Node Details</span>
        <button
          type="button"
          className={styles.btn}
          onClick={onClose}
          aria-label="Close node details"
          style={{ height: 22, padding: "0 6px" }}
        >
          ×
        </button>
      </div>

      {!node ? (
        <div style={{ padding: 14, color: "#838184", fontSize: 11 }}>
          Click a node on the canvas to inspect its relationships, symbol metadata, and source location.
        </div>
      ) : (
        <div className={styles.detailsBody}>
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <strong style={{ fontSize: 13, color: "#f0f0f0", overflowWrap: "anywhere" }}>
                {node.label}
              </strong>
              <span className={styles.typeBadge}>{node.nodeType}</span>
            </div>
            {details && (
              <div style={{ fontSize: 10, color: "#8f9d6a", marginTop: 3 }}>
                {details.resolutionSummary}
              </div>
            )}
          </div>

          {navTarget && (
            <div className={styles.actionsSection}>
              <span className={styles.sectionTitle}>Source</span>
              <div className={styles.actionsRow}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  data-testid="graph-open-source-btn"
                  title="Open inside CodeTraxis source viewer"
                  onClick={() => onOpenSource(navTarget)}
                >
                  Open Source
                </button>
                <button
                  type="button"
                  className={styles.btn}
                  data-testid="graph-open-editor-btn"
                  disabled={openingExternal}
                  title={
                    installedEditors.length > 0
                      ? `Open in ${activeEditorLabel} at L${navTarget.startLine}:C${navTarget.startColumn}`
                      : "Attempt opening in external editor"
                  }
                  onClick={() => onOpenInEditor(navTarget, effectiveEditorId)}
                >
                  {openingExternal ? "Opening…" : `Open in ${activeEditorLabel}`}
                </button>
              </div>
              {installedEditors.length > 1 && (
                <div className={styles.editorPickerRow}>
                  <span className={styles.editorPickerLabel}>Editor</span>
                  <select
                    className={`${styles.select} ${styles.editorSelectFull}`}
                    aria-label="Choose external code editor"
                    data-testid="graph-editor-select"
                    value={effectiveEditorId ?? ""}
                    onChange={(e) => {
                      const nextId = e.target.value as SupportedEditorId;
                      setLocalChosenEditorId(nextId);
                      onSelectEditor?.(nextId);
                    }}
                  >
                    {installedEditors.map((ed) => (
                      <option key={ed.id} value={ed.id}>
                        {ed.label}{ed.isPreferred ? " (Detected)" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {externalFeedback && (
                <div
                  data-testid="graph-editor-feedback"
                  className={
                    externalFeedback.ok ? styles.editorFeedbackOk : styles.editorFeedbackErr
                  }
                >
                  {externalFeedback.message}
                </div>
              )}
            </div>
          )}

          <div className={styles.actionsSection}>
            <span className={styles.sectionTitle}>Explore & Path</span>
            <div className={styles.actionsRow}>
              <button
                type="button"
                className={styles.btn}
                disabled={expandingNodeId === node.nodeId}
                data-testid="graph-expand-node-btn"
                title="Expand immediate connected neighbors"
                onClick={() => onExpandNode(node.nodeId, "both", 1)}
              >
                {expandingNodeId === node.nodeId ? "Expanding…" : "Expand"}
              </button>
              {isExpanded && (
                <button
                  type="button"
                  className={styles.btn}
                  data-testid="graph-collapse-node-btn"
                  title="Collapse unshared leaf neighbors"
                  onClick={() => onCollapseNode(node.nodeId)}
                >
                  Collapse
                </button>
              )}
              <button
                type="button"
                className={styles.btn}
                title="Expand 2 levels outward"
                onClick={() => onExpandNode(node.nodeId, "both", 2)}
              >
                +1 Level
              </button>
              <button
                type="button"
                className={styles.btn}
                title="Load immediate outgoing dependencies"
                onClick={() => onExpandNode(node.nodeId, "outgoing", 1)}
              >
                Dependencies
              </button>
              <button
                type="button"
                className={styles.btn}
                title="Load immediate incoming dependents"
                onClick={() => onExpandNode(node.nodeId, "incoming", 1)}
              >
                Dependents
              </button>
              <button
                type="button"
                className={styles.btn}
                title="Center canvas on this node"
                onClick={() => onFocusNode(node.nodeId)}
              >
                Focus
              </button>
              <button
                type="button"
                className={styles.btn}
                data-testid="graph-set-path-from-btn"
                title="Set as path trace starting node"
                onClick={() => onSetPathFrom(node.nodeId)}
              >
                Path From
              </button>
              <button
                type="button"
                className={styles.btn}
                data-testid="graph-set-path-to-btn"
                title="Set as path trace destination node"
                onClick={() => onSetPathTo(node.nodeId)}
              >
                Path To
              </button>
            </div>
          </div>

          <div className={styles.metaGrid}>
            <span className={styles.metaKey}>Node ID</span>
            <span className={styles.metaVal}>{node.nodeId}</span>
            <span className={styles.metaKey}>Path</span>
            <span className={styles.metaVal}>{node.relativePath ?? "—"}</span>
            <span className={styles.metaKey}>Language</span>
            <span className={styles.metaVal}>{node.language ?? "—"}</span>
            <span className={styles.metaKey}>File Role</span>
            <span className={styles.metaVal}>{node.fileRole ?? "—"}</span>
            <span className={styles.metaKey}>Symbol Kind</span>
            <span className={styles.metaVal}>
              {node.symbolKind
                ? `${node.symbolKind}${node.semanticRole ? ` (${node.semanticRole})` : ""}`
                : "—"}
            </span>
            <span className={styles.metaKey}>Parent</span>
            <span className={styles.metaVal}>{node.parentSymbolName ?? "—"}</span>
            <span className={styles.metaKey}>Package</span>
            <span className={styles.metaVal}>{node.packageName ?? "—"}</span>
            <span className={styles.metaKey}>Source Pos</span>
            <span className={styles.metaVal}>
              {navTarget ? `L${navTarget.startLine}:C${navTarget.startColumn}` : "—"}
            </span>
            <span className={styles.metaKey}>Relations</span>
            <span className={styles.metaVal}>
              {details
                ? `${details.incomingCount} in · ${details.outgoingCount} out · ${details.dependencyCount} deps`
                : detailsLoading
                  ? "Loading counts…"
                  : `${node.inDegree ?? 0} in · ${node.outDegree ?? 0} out`}
            </span>
          </div>

          {unresolved.length > 0 && (
            <div className={styles.sectionBox}>
              <span className={styles.sectionTitle} style={{ color: "#f59e0b" }}>
                Unresolved Dependencies ({unresolved.length})
              </span>
              {unresolved.map((u) => (
                <div key={u.dependencyId} className={styles.unresolvedBox}>
                  <strong style={{ color: "#fde68a" }}>{u.sourceSpecifier}</strong>
                  <span style={{ color: "#d4d4d4" }}>
                    Status: {u.resolutionStatus} · Line {u.startLine}
                  </span>
                  {u.diagnostic && <span style={{ color: "#fca5a5" }}>{u.diagnostic}</span>}
                  {u.candidatePaths.length > 0 && (
                    <span style={{ color: "#a3a3a3" }}>
                      Candidates: {u.candidatePaths.slice(0, 3).join(", ")}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {details && details.outgoingEdges.length > 0 && (
            <div className={styles.sectionBox}>
              <span className={styles.sectionTitle}>
                Outgoing Relationships ({details.outgoingEdges.length})
              </span>
              {details.outgoingEdges.slice(0, 25).map((e) => renderEdgeItem(e, "out"))}
            </div>
          )}

          {details && details.incomingEdges.length > 0 && (
            <div className={styles.sectionBox}>
              <span className={styles.sectionTitle}>
                Incoming Relationships ({details.incomingEdges.length})
              </span>
              {details.incomingEdges.slice(0, 25).map((e) => renderEdgeItem(e, "in"))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
