import type { ReduxEvent } from "../../../../../redux/debugSlice/types";
import type { NetworkItemUIState } from "../../utils/types";
import { getReduxActionName } from "../../utils/formatters";
import { JsonOrText } from "../JsonOrText/JsonOrText";
import styles from "./ReduxExpanded.module.css";

export interface ReduxExpandedProps {
  event: ReduxEvent;
  uiState?: NetworkItemUIState;
  onJsonPathToggle?: (id: string, section: string, path: string, expanded: boolean) => void;
}

export const ReduxExpanded = ({
  event,
  uiState,
  onJsonPathToggle,
}: ReduxExpandedProps) => {
  const actionName = getReduxActionName(event);
  const payload =
    event.payload !== undefined
      ? event.payload
      : event.action && typeof event.action === "object"
        ? (event.action as { payload?: unknown }).payload
        : undefined;
  const meta =
    event.meta !== undefined
      ? event.meta
      : event.action && typeof event.action === "object"
        ? (event.action as { meta?: unknown }).meta
        : undefined;
  const stateValue = event.snapshot !== undefined ? event.snapshot : event.state;

  const hasPills =
    event.duration != null ||
    Boolean(event.storeId) ||
    Boolean(event.correlationId);

  const hasAnySection =
    actionName ||
    event.summary ||
    (Array.isArray(event.changedSlices) && event.changedSlices.length > 0) ||
    payload !== undefined ||
    meta !== undefined ||
    event.diff !== undefined ||
    stateValue !== undefined;

  return (
    <div className={styles.expanded}>
      {hasPills && (
        <div className={styles.metaPills}>
          <span className={styles.pill}>{event.type}</span>
          {event.storeId && <span className={styles.pill}>store: {event.storeId}</span>}
          {event.correlationId && (
            <span className={styles.pill}>corr: {event.correlationId}</span>
          )}
          {event.duration != null && (
            <span className={styles.pill}>{event.duration}ms</span>
          )}
        </div>
      )}

      {actionName && (
        <div className={styles.row}>
          <span className={styles.label}>Action</span>
          <div className={styles.value}>
            <JsonOrText value={actionName} />
          </div>
        </div>
      )}

      {event.summary && (
        <div className={styles.row}>
          <span className={styles.label}>Summary</span>
          <div className={styles.value}>
            <JsonOrText value={event.summary} />
          </div>
        </div>
      )}

      {Array.isArray(event.changedSlices) && event.changedSlices.length > 0 && (
        <div className={styles.row}>
          <span className={styles.label}>Slices</span>
          <div className={styles.value}>
            <JsonOrText
              value={event.changedSlices}
              eventId={event.id}
              section="slices"
              expandedPaths={uiState?.expandedJsonPathsBySection?.slices}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}

      {payload !== undefined && (
        <div className={styles.row}>
          <span className={styles.label}>Payload</span>
          <div className={styles.value}>
            <JsonOrText
              value={payload}
              eventId={event.id}
              section="payload"
              expandedPaths={uiState?.expandedJsonPathsBySection?.payload}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}

      {meta !== undefined && (
        <div className={styles.row}>
          <span className={styles.label}>Meta</span>
          <div className={styles.value}>
            <JsonOrText
              value={meta}
              eventId={event.id}
              section="meta"
              expandedPaths={uiState?.expandedJsonPathsBySection?.meta}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}

      {event.diff !== undefined && (
        <div className={styles.row}>
          <span className={styles.label}>State Diff</span>
          <div className={styles.value}>
            <JsonOrText
              value={event.diff}
              eventId={event.id}
              section="diff"
              expandedPaths={uiState?.expandedJsonPathsBySection?.diff}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}

      {stateValue !== undefined && (
        <div className={styles.row}>
          <span className={styles.label}>
            {event.snapshot !== undefined ? "Snapshot" : "State"}
          </span>
          <div className={styles.value}>
            <JsonOrText
              value={stateValue}
              eventId={event.id}
              section="state"
              expandedPaths={uiState?.expandedJsonPathsBySection?.state}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}

      {!hasAnySection && (
        <div className={styles.row}>
          <span className={styles.label}>Event</span>
          <div className={styles.value}>
            <JsonOrText
              value={event}
              eventId={event.id}
              section="event"
              expandedPaths={uiState?.expandedJsonPathsBySection?.event}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      )}
    </div>
  );
};
