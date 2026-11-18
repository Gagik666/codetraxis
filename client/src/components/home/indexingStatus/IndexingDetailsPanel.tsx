import { useEffect, useState } from "react";
import { useDispatch } from "react-redux";
import type {
  IndexingStageStatus,
  ProjectStageStatusSnapshot,
} from "../../../axios/indexing/indexingApi";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import type { AppDispatch } from "../../../redux/Store";
import {
  selectActiveIndexingConnectionStatus,
  selectActiveIndexingSnapshot,
  selectIndexingDetailsOpen,
  setIndexingDetailsOpen,
} from "../../../redux/indexingSlice/IndexingSlice";
import styles from "./IndexingStatus.module.css";

interface IndexingDetailsPanelProps {
  onRetryStage: (stageId: string) => Promise<void>;
}

function getStageStatusPresentation(status: IndexingStageStatus): {
  icon: string;
  label: string;
  color: string;
} {
  switch (status) {
    case "completed":
      return { icon: "✓", label: "Completed", color: "#4ade80" };
    case "running":
      return { icon: "●", label: "Running", color: "#60a5fa" };
    case "queued":
      return { icon: "◔", label: "Queued", color: "#93c5fd" };
    case "pending":
      return { icon: "○", label: "Pending", color: "#94a3b8" };
    case "failed":
      return { icon: "✕", label: "Failed", color: "#f87171" };
    case "cancelled":
      return { icon: "⏸", label: "Cancelled", color: "#fbbf24" };
    case "stale":
      return { icon: "⚠", label: "Stale", color: "#fbbf24" };
    case "blocked":
      return { icon: "⊘", label: "Blocked", color: "#fb923c" };
  }
}

function formatTime(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString();
}

function StageRow({
  stage,
  retrying,
  onRetry,
}: {
  stage: ProjectStageStatusSnapshot;
  retrying: boolean;
  onRetry: (stageId: string) => void;
}) {
  const [expandedError, setExpandedError] = useState(false);
  const pres = getStageStatusPresentation(stage.status);
  const p = stage.progress;

  const canRetry = stage.status === "failed" || stage.status === "cancelled";

  return (
    <div className={styles.stageRow} data-testid={`stage-row-${stage.stageId}`}>
      <div className={styles.stageTop}>
        <div className={styles.stageNameWrap}>
          <span className={styles.stageIcon} style={{ color: pres.color }} aria-hidden="true">
            {pres.icon}
          </span>
          <span className={styles.stageName}>{stage.displayName}</span>
          {stage.reusedOnRestart && <span className={styles.modeTag}>Reused</span>}
          {stage.isIncremental && stage.status === "running" && (
            <span className={styles.modeTag}>Incremental</span>
          )}
        </div>
        <div className={styles.stageMetaRight}>
          {p.warningsCount > 0 && <span className={styles.warnChip}>{p.warningsCount} warn</span>}
          <span style={{ color: pres.color }}>{pres.label}</span>
        </div>
      </div>

      {stage.status === "running" && (
        <div className={styles.progressTrack} role="progressbar" aria-valuenow={p.progressPercent ?? undefined}>
          {p.progressPercent !== null ? (
            <div className={styles.progressFill} style={{ width: `${p.progressPercent}%` }} />
          ) : (
            <div className={styles.progressIndeterminate} />
          )}
        </div>
      )}

      {(p.processedItems > 0 ||
        p.totalItems !== null ||
        p.reusedItems > 0 ||
        p.skippedItems > 0 ||
        p.failedItems > 0) && (
        <div className={styles.stageCounters}>
          <span>
            {p.totalItems !== null
              ? `${p.processedItems.toLocaleString()} / ${p.totalItems.toLocaleString()} items`
              : `${p.processedItems.toLocaleString()} items`}
          </span>
          {p.reusedItems > 0 && <span>Reused: {p.reusedItems.toLocaleString()}</span>}
          {p.skippedItems > 0 && <span>Skipped: {p.skippedItems.toLocaleString()}</span>}
          {p.failedItems > 0 && <span>Failed: {p.failedItems.toLocaleString()}</span>}
        </div>
      )}

      {(stage.errorSummary || canRetry) && (
        <div className={styles.errorBox}>
          <span
            style={{ cursor: stage.errorSummary ? "pointer" : "default", overflowWrap: "anywhere" }}
            onClick={() => stage.errorSummary && setExpandedError((v) => !v)}
          >
            {stage.errorSummary
              ? expandedError
                ? stage.errorSummary
                : stage.errorSummary.slice(0, 90) + (stage.errorSummary.length > 90 ? "…" : "")
              : "Stage halted"}
          </span>
          {canRetry && (
            <button
              type="button"
              className={styles.retryBtn}
              disabled={retrying}
              onClick={() => onRetry(stage.stageId)}
            >
              {retrying ? "Retrying..." : "Retry"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export const IndexingDetailsPanel = ({ onRetryStage }: IndexingDetailsPanelProps) => {
  const dispatch = useDispatch<AppDispatch>();
  const snapshot = useAppSelector(selectActiveIndexingSnapshot);
  const detailsOpen = useAppSelector(selectIndexingDetailsOpen);
  const connStatus = useAppSelector(selectActiveIndexingConnectionStatus);
  const [retryingStageId, setRetryingStageId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  useEffect(() => {
    if (!detailsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        dispatch(setIndexingDetailsOpen(false));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detailsOpen, dispatch]);

  if (!detailsOpen || !snapshot) {
    return null;
  }

  const activeStage = snapshot.currentStageId
    ? snapshot.stages.find((s) => s.stageId === snapshot.currentStageId) ?? null
    : null;

  const handleRetry = async (stageId: string) => {
    setRetryingStageId(stageId);
    setRetryError(null);
    try {
      await onRetryStage(stageId);
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : "Failed to schedule stage retry");
    } finally {
      setRetryingStageId(null);
    }
  };

  return (
    <div
      className={styles.panel}
      role="dialog"
      aria-label="Project Indexing Details"
      data-testid="indexing-details-panel"
    >
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleRow}>
          <h3 className={styles.panelTitle}>Project Indexing — {snapshot.projectName}</h3>
          <div className={styles.panelSub}>
            <span className={styles.modeTag}>
              {snapshot.isInitialIndexing ? "Initial indexing" : "Incremental lifecycle"}
            </span>
            {snapshot.reusedExistingIndex && (
              <span className={styles.modeTag}>Existing index reused</span>
            )}
            {snapshot.recoveredFromInterruption && (
              <span className={styles.modeTag}>Recovered after restart</span>
            )}
            <span>Rev {snapshot.revision}</span>
            <span>Stream: {connStatus}</span>
          </div>
        </div>
        <button
          type="button"
          className={styles.closeBtn}
          aria-label="Close indexing details"
          onClick={() => dispatch(setIndexingDetailsOpen(false))}
        >
          ×
        </button>
      </div>

      <div className={styles.summaryStrip}>
        <span>
          {snapshot.completedStages} of {snapshot.totalStages} stages completed
        </span>
        <span>Last ready: {formatTime(snapshot.readyAt)}</span>
      </div>

      {activeStage && (activeStage.status === "running" || activeStage.status === "queued") && (
        <div className={styles.summaryStrip}>
          <span>Current: {activeStage.displayName}</span>
          <span>
            {activeStage.progress.totalItems !== null
              ? `${activeStage.progress.processedItems.toLocaleString()} / ${activeStage.progress.totalItems.toLocaleString()} files`
              : `${activeStage.progress.processedItems.toLocaleString()} processed`}
          </span>
        </div>
      )}

      {retryError && <div className={styles.errorBox}>{retryError}</div>}

      <div className={styles.stagesList}>
        {snapshot.stages.map((st) => (
          <StageRow
            key={st.stageId}
            stage={st}
            retrying={retryingStageId === st.stageId}
            onRetry={handleRetry}
          />
        ))}
      </div>

      {snapshot.warnings.length > 0 && (
        <div className={styles.warningsSection}>
          <strong>Warnings ({snapshot.warnings.length})</strong>
          {snapshot.warnings.map((w, idx) => (
            <div key={`${w.stageId}:${w.kind}:${idx}`} className={styles.warningLine}>
              {w.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
