import { FileIcon } from "../../../assets/icons/leftMenuIcons/FileIcon";
import { GraphIcon } from "../../../assets/icons/leftMenuIcons/GraphIcon";
import { DebugIcon } from "../../../assets/icons/leftMenuIcons/DebugIcon";
import { COLORS } from "../../../constants/colors/colors";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import { selectAgentStatus } from "../../../redux/debugSlice/DebugSlice";
import styles from "./LeftMenu.module.css";

export type LeftMenuMode = "files" | "graph" | "debug";

interface LeftMenuProps {
  mode: LeftMenuMode;
  onModeChange: (mode: LeftMenuMode) => void;
}

export const LeftMenu = ({ mode, onModeChange }: LeftMenuProps) => {
  const agentStatus = useAppSelector(selectAgentStatus);

  return (
    <nav
      className={styles.container}
      aria-label="Primary Workspace Navigation"
      style={{
        backgroundColor: COLORS.boxBackgroundDark,
        borderRightColor: COLORS.borderColor,
      }}
    >
      <button
        type="button"
        className={`${styles.iconContainer} ${mode === "files" ? styles.iconActive : ""}`}
        onClick={() => onModeChange("files")}
        title="Files"
        aria-label="Files"
        aria-pressed={mode === "files"}
        data-testid="left-menu-files"
      >
        <FileIcon color={COLORS.iconActiveColor} />
      </button>

      <button
        type="button"
        className={`${styles.iconContainer} ${mode === "graph" ? styles.iconActive : ""}`}
        onClick={() => onModeChange("graph")}
        title="Project Graph"
        aria-label="Project Graph"
        aria-pressed={mode === "graph"}
        data-testid="left-menu-graph"
      >
        <GraphIcon color={COLORS.iconActiveColor} size="20px" />
      </button>

      <button
        type="button"
        className={`${styles.iconContainer} ${mode === "debug" ? styles.iconActive : ""}`}
        onClick={() => onModeChange("debug")}
        title="Debug"
        aria-label="Debug"
        aria-pressed={mode === "debug"}
        data-testid="left-menu-debug"
        data-agent-status={agentStatus}
      >
        <DebugIcon color={COLORS.iconActiveColor} size="20px" />
      </button>
    </nav>
  );
};
