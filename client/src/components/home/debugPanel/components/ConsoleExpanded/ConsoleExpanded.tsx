import type { ConsoleEvent } from "../../../../../redux/debugSlice/types";
import type { NetworkItemUIState } from "../../utils/types";
import { JsonOrText } from "../JsonOrText/JsonOrText";
import styles from "./ConsoleExpanded.module.css";

export interface ConsoleExpandedProps {
  event: ConsoleEvent;
  uiState?: NetworkItemUIState;
  onJsonPathToggle?: (id: string, section: string, path: string, expanded: boolean) => void;
}

export const ConsoleExpanded = ({
  event,
  uiState,
  onJsonPathToggle,
}: ConsoleExpandedProps) => (
  <div className={styles.expanded}>
    {event.args.map((arg, i) => {
      const section = `arg-${i}`;
      return (
        <div key={i} className={styles.argRow}>
          <span className={styles.argIdx}>{i}</span>
          <div className={styles.argVal}>
            <JsonOrText
              value={arg}
              eventId={event.id}
              section={section}
              expandedPaths={uiState?.expandedJsonPathsBySection?.[section]}
              onJsonPathToggle={onJsonPathToggle}
            />
          </div>
        </div>
      );
    })}
  </div>
);
