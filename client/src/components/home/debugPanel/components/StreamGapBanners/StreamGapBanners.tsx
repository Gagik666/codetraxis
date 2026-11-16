import React from "react";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../../../../../redux/Store";
import {
  acknowledgeStreamGap,
  selectDisconnectReason,
  selectStreamGap,
} from "../../../../../redux/debugSlice/DebugSlice";
import { useAppSelector } from "../../../../../hooks/redux/useRedux";
import styles from "./StreamGapBanners.module.css";

export const StreamGapBanners: React.FC = React.memo(() => {
  const dispatch = useDispatch<AppDispatch>();
  const streamGap = useAppSelector(selectStreamGap);
  const disconnectReason = useAppSelector(selectDisconnectReason);

  if (!disconnectReason && (!streamGap || streamGap.acknowledged)) {
    return null;
  }

  return (
    <>
      {disconnectReason && (
        <div className={styles.bannerError}>
          <div className={styles.bannerContent}>
            <span className={styles.bannerIcon}>⚠️</span>
            <span className={styles.bannerText}>{disconnectReason}</span>
          </div>
        </div>
      )}

      {streamGap && !streamGap.acknowledged && (
        <div className={styles.bannerWarning}>
          <div className={styles.bannerContent}>
            <span className={styles.bannerIcon}>⚠️</span>
            <span className={styles.bannerText}>
              <strong>Stream Gap:</strong> {streamGap.droppedEvents} live event
              {streamGap.droppedEvents === 1 ? "" : "s"} dropped due to client backpressure.
              <span className={styles.bannerSubtext}>
                ({(streamGap.droppedBytes / 1024).toFixed(1)} KB across {streamGap.droppedFrames} batch frame
                {streamGap.droppedFrames === 1 ? "" : "s"})
              </span>
            </span>
          </div>
          <button
            className={styles.bannerBtn}
            onClick={() => dispatch(acknowledgeStreamGap())}
            title="Acknowledge and dismiss warning"
          >
            Acknowledge
          </button>
        </div>
      )}
    </>
  );
});

StreamGapBanners.displayName = "StreamGapBanners";
