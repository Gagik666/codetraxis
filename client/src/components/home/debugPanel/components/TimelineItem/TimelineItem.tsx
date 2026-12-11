import React, { useRef, useLayoutEffect } from "react";
import type {
  DebugEvent,
  NetworkEvent,
  NetworkSourceLocation,
  ConsoleEvent,
} from "../../../../../redux/debugSlice/types";
import { formatTime, formatDelta } from "../../utils/formatters";
import { getTitleColor, getTitle, getPreview } from "../../utils/colors";
import type {
  NetTab,
  ResponseView,
  NetworkItemUIState,
} from "../../utils/types";
import { NetworkExpanded } from "../NetworkExpanded/NetworkExpanded";
import { ConsoleExpanded } from "../ConsoleExpanded/ConsoleExpanded";
import styles from "./TimelineItem.module.css";

export interface TimelineItemProps {
  event: DebugEvent;
  prevTs?: number;
  isOpen: boolean;
  uiState?: NetworkItemUIState;
  onToggle: (id: string) => void;
  onTabChange?: (id: string, tab: NetTab) => void;
  onResponseViewChange?: (id: string, view: ResponseView) => void;
  onJsonPathToggle?: (id: string, section: string, path: string, expanded: boolean) => void;
  onMeasure?: (id: string, height: number) => void;
  onOpenSource?: (location: NetworkSourceLocation) => void | Promise<void>;
}

const TimelineItemComponent: React.FC<TimelineItemProps> = ({
  event,
  prevTs,
  isOpen,
  uiState,
  onToggle,
  onTabChange,
  onResponseViewChange,
  onJsonPathToggle,
  onMeasure,
  onOpenSource,
}) => {
  const itemRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = itemRef.current;
    if (!onMeasure || !el) return;

    const reportHeight = () => {
      const rectH = el.getBoundingClientRect().height;
      const h = rectH > 0 ? rectH : el.offsetHeight;
      if (h > 0) {
        onMeasure(event.id, h);
      }
    };

    reportHeight();

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(() => {
      reportHeight();
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
    };
  }, [event.id, event, isOpen, onMeasure]);

  const title = getTitle(event);
  const preview = getPreview(event);
  const titleClr = getTitleColor(event);
  const delta = prevTs != null ? formatDelta(event.timestamp - prevTs) : null;

  return (
    <div
      ref={itemRef}
      data-event-id={event.id}
      className={`${styles.item} ${isOpen ? styles.itemOpen : ""}`}
    >
      <div className={styles.itemHeader} onClick={() => onToggle(event.id)}>
        <span className={styles.timestamp}>{formatTime(event.timestamp)}</span>
        <span className={styles.delta}>{delta ?? ""}</span>
        <span className={styles.titleBadge} style={{ color: titleClr }}>
          {title}
        </span>
        {!isOpen && <span className={styles.preview}>{preview}</span>}
        <span className={styles.spacer} />
        <svg
          className={`${styles.chevron} ${isOpen ? styles.chevronOpen : ""}`}
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </div>
      {isOpen && (
        <>
          {event.type === "network" && (
            <NetworkExpanded
              event={event as NetworkEvent}
              uiState={uiState}
              onTabChange={onTabChange}
              onResponseViewChange={onResponseViewChange}
              onJsonPathToggle={onJsonPathToggle}
              onOpenSource={onOpenSource}
            />
          )}
          {event.type === "console" && (
            <ConsoleExpanded
              event={event as ConsoleEvent}
              uiState={uiState}
              onJsonPathToggle={onJsonPathToggle}
            />
          )}
        </>
      )}
    </div>
  );
};

export const TimelineItem = React.memo(
  TimelineItemComponent,
  (prev, next) =>
    prev.event === next.event &&
    prev.prevTs === next.prevTs &&
    prev.isOpen === next.isOpen &&
    prev.uiState === next.uiState &&
    prev.onToggle === next.onToggle &&
    prev.onTabChange === next.onTabChange &&
    prev.onResponseViewChange === next.onResponseViewChange &&
    prev.onJsonPathToggle === next.onJsonPathToggle &&
    prev.onOpenSource === next.onOpenSource &&
    prev.onMeasure === next.onMeasure
);

TimelineItem.displayName = "TimelineItem";
