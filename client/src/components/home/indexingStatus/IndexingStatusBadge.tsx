import { useDispatch } from "react-redux";
import type { ProjectIndexingOverallStatus } from "../../../axios/indexing/indexingApi";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import type { AppDispatch } from "../../../redux/Store";
import {
  dismissIndexingNotification,
  selectActiveIndexingSnapshot,
  selectIndexingDetailsOpen,
  selectIndexingNotification,
  toggleIndexingDetailsOpen,
} from "../../../redux/indexingSlice/IndexingSlice";
import styles from "./IndexingStatus.module.css";

function getOverallLabel(status: ProjectIndexingOverallStatus): string {
  switch (status) {
    case "initializing":
      return "Initializing";
    case "indexing":
      return "Indexing";
    case "updating":
      return "Updating index";
    case "ready":
      return "Ready";
    case "partially_ready":
      return "Partially ready";
    case "stale":
      return "Stale";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

function getDotColor(status: ProjectIndexingOverallStatus): string {
  switch (status) {
    case "ready":
      return "#4ade80";
    case "indexing":
    case "updating":
    case "initializing":
      return "#60a5fa";
    case "stale":
    case "partially_ready":
      return "#fbbf24";
    case "failed":
    case "stopped":
      return "#f87171";
  }
}

export const IndexingStatusBadge = () => {
  const dispatch = useDispatch<AppDispatch>();
  const snapshot = useAppSelector(selectActiveIndexingSnapshot);
  const detailsOpen = useAppSelector(selectIndexingDetailsOpen);
  const notification = useAppSelector(selectIndexingNotification);

  if (!snapshot) {
    return null;
  }

  const isBusy =
    snapshot.overallStatus === "indexing" ||
    snapshot.overallStatus === "updating" ||
    snapshot.overallStatus === "initializing";

  const warningTotal = snapshot.warnings.reduce((sum, w) => sum + w.count, 0);
  const errorTotal = snapshot.errors.length;

  return (
    <div className={styles.wrapper}>
      <button
        type="button"
        className={`${styles.badge} ${styles[`badge_${snapshot.overallStatus}`]}`}
        onClick={() => dispatch(toggleIndexingDetailsOpen())}
        aria-expanded={detailsOpen}
        aria-label="Toggle project indexing status panel"
        data-testid="indexing-status-badge"
      >
        {isBusy ? (
          <span className={styles.dotSpin} aria-hidden="true" />
        ) : (
          <span
            className={styles.dot}
            style={{ backgroundColor: getDotColor(snapshot.overallStatus) }}
            aria-hidden="true"
          />
        )}
        <span>{getOverallLabel(snapshot.overallStatus)}</span>
        <span className={styles.countChip}>
          {snapshot.completedStages}/{snapshot.totalStages}
        </span>
        {errorTotal > 0 && <span className={styles.errChip}>{errorTotal} err</span>}
        {errorTotal === 0 && warningTotal > 0 && (
          <span className={styles.warnChip}>{warningTotal} warn</span>
        )}
      </button>

      {notification && (
        <div
          role="status"
          data-testid="indexing-notification"
          className={`${styles.toast} ${notification.kind !== "info" ? styles[`toast_${notification.kind}`] : ""}`}
        >
          <span>{notification.message}</span>
          <button
            type="button"
            className={styles.toastClose}
            aria-label="Dismiss indexing notification"
            onClick={() => dispatch(dismissIndexingNotification())}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
};
