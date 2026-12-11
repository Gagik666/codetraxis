import { useState, useMemo } from "react";
import { createPortal } from "react-dom";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../../../redux/Store";
import {
  clearEvents,
  setFilter,
  selectAllEvents,
  selectFilter,
  selectFilteredEvents,
  selectFilterCounts,
  selectAvailableNetworkMethods,
} from "../../../redux/debugSlice/DebugSlice";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import type { TimelineExpansionController } from "./utils/types";
import { FILTERS } from "./utils/filters";
import { TimelineItem } from "./components/TimelineItem/TimelineItem";
import { EmptyState } from "./components/EmptyState/EmptyState";
import { TypesPanel } from "./components/TypesPanel/TypesPanel";
import { StreamGapBanners } from "./components/StreamGapBanners/StreamGapBanners";
import { useVirtualTimeline } from "./hooks/useVirtualTimeline";
import { useTimelineExpansionState } from "./hooks/useTimelineExpansionState";
import { useExternalEditor } from "../../../hooks/useExternalEditor";
import styles from "./DebugPanel.module.css";

export interface DebugPanelProps {
  expansion?: TimelineExpansionController;
}

export const DebugPanel = ({ expansion: externalExpansion }: DebugPanelProps = {}) => {
  const dispatch = useDispatch<AppDispatch>();
  const allEvents = useAppSelector(selectAllEvents);
  const filter = useAppSelector(selectFilter);
  const filteredEvents = useAppSelector(selectFilteredEvents);
  const filterCounts = useAppSelector(selectFilterCounts);
  const availableMethods = useAppSelector(selectAvailableNetworkMethods);
  const { openInEditor } = useExternalEditor();

  const [searchQuery, setSearchQuery] = useState("");
  const [typesOpen, setTypesOpen] = useState(false);
  const [selectedMethods, setSelectedMethods] = useState<Set<string>>(new Set());

  // Fallback internal state keeps standalone DebugPanel mounts working while
  // letting Home own expansion state across Files/Debug view navigation.
  const internalExpansion = useTimelineExpansionState({
    events: allEvents,
    enabled: !externalExpansion,
  });
  const expansion = externalExpansion ?? internalExpansion;

  const methodFiltered = useMemo(() => {
    if (filter !== "network" || selectedMethods.size === 0) {
      return filteredEvents;
    }
    return filteredEvents.filter((e) => {
      if (e.type !== "network") return false;
      return e.method && selectedMethods.has(e.method.toUpperCase());
    });
  }, [filteredEvents, filter, selectedMethods]);

  const events = useMemo(() => {
    if (!searchQuery) return methodFiltered;
    const query = searchQuery.toLowerCase();
    return methodFiltered.filter((event) => {
      if (event.type === "console") {
        return event.args.some((arg) =>
          String(arg).toLowerCase().includes(query)
        );
      }
      if (event.type === "network") {
        return (
          event.url.toLowerCase().includes(query) ||
          (event.method && event.method.toLowerCase().includes(query))
        );
      }
      return false;
    });
  }, [methodFiltered, searchQuery]);

  const {
    containerRef,
    visibleItems,
    topSpacerHeight,
    bottomSpacerHeight,
    newEventsCount,
    scrollToTop,
    handleMeasure,
    handleScroll,
  } = useVirtualTimeline({ items: events });

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <span className={styles.headerTitle}>Timeline</span>
        <input
          type="text"
          className={styles.searchInput}
          placeholder="Поиск..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        <div className={styles.filterBar}>
          {FILTERS.map((f) => {
            const count = filterCounts[f.key] ?? 0;
            return (
              <button
                key={f.key}
                data-testid={`debug-tab-${f.key}`}
                className={`${styles.filterBtn} ${filter === f.key ? styles.filterBtnActive : ""}`}
                onClick={() => {
                  dispatch(setFilter(f.key));
                }}
              >
                {f.label}
                {count > 0 && (
                  <span
                    className={`${styles.filterCount} ${filter === f.key ? styles.filterCountActive : ""}`}
                  >
                    {count > 999 ? "999+" : count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className={styles.headerActions}>
          <button
            className={`${styles.iconBtn} ${styles.typesBtn} ${typesOpen ? styles.typesBtnActive : ""}`}
            title="Open Types panel"
            onClick={() => setTypesOpen((v) => !v)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          </button>
          <button
            className={styles.iconBtn}
            title="Clear"
            onClick={() => {
              dispatch(clearEvents());
              expansion.clearAll();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14H6L5 6" />
              <path d="M10 11v6M14 11v6" />
              <path d="M9 6V4h6v2" />
            </svg>
          </button>
        </div>
      </div>

      <StreamGapBanners />

      {newEventsCount > 0 && (
        <button
          className={styles.newEventsBadge}
          onClick={scrollToTop}
          title="Click to jump to newest events"
        >
          ↓ {newEventsCount} new event{newEventsCount === 1 ? "" : "s"}
        </button>
      )}

      {filter === "network" && availableMethods.length > 0 && (
        <div className={styles.methodsBar}>
          {availableMethods.map((method) => (
            <label key={method} className={styles.methodCheckbox}>
              <input
                type="checkbox"
                checked={selectedMethods.has(method)}
                onChange={(e) => {
                  const next = new Set(selectedMethods);
                  if (e.target.checked) {
                    next.add(method);
                  } else {
                    next.delete(method);
                  }
                  setSelectedMethods(next);
                }}
              />
              <span>{method}</span>
            </label>
          ))}
        </div>
      )}

      <div
        ref={containerRef}
        className={styles.timeline}
        onScroll={handleScroll}
      >
        {events.length === 0 ? (
          <EmptyState />
        ) : (
          <>
            <div style={{ height: topSpacerHeight, flexShrink: 0 }} />
            {visibleItems.map(({ event, index }) => (
              <TimelineItem
                key={event.id}
                event={event}
                prevTs={events[index + 1]?.timestamp}
                isOpen={expansion.expandedIds.has(event.id)}
                uiState={expansion.uiStateById.get(event.id)}
                onToggle={expansion.toggleExpanded}
                onTabChange={expansion.setItemTab}
                onResponseViewChange={expansion.setItemResponseView}
                onJsonPathToggle={expansion.toggleJsonPath}
                onMeasure={handleMeasure}
                onOpenSource={async (location) => {
                  const opened = await openInEditor({
                    projectId: location.projectId,
                    relativePath: location.relativePath,
                    line: location.line,
                    column: location.column,
                  });
                  if (!opened && navigator.clipboard) {
                    await navigator.clipboard.writeText(
                      `${location.relativePath}:${location.line}:${location.column}`
                    ).catch(() => {});
                  }
                }}
              />
            ))}
            <div style={{ height: bottomSpacerHeight, flexShrink: 0 }} />
          </>
        )}
      </div>

      {typesOpen &&
        createPortal(
          <TypesPanel
            initialTab="custom"
            onClose={() => setTypesOpen(false)}
          />,
          document.body,
        )}
    </div>
  );
};
