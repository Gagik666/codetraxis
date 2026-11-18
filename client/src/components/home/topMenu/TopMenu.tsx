import { COLORS } from "../../../constants/colors/colors";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import { selectAppTree } from "../../../redux/treeSlice/TreeSlice";
import { selectAgentStatus, selectConnectionStatus } from "../../../redux/debugSlice/DebugSlice";
import { IndexingStatusBadge } from "../indexingStatus/IndexingStatusBadge";
import styles from "./TopMenu.module.css";

interface TopMenuProps {
  installedSkillsCount?: number;
  onAddAgent: () => void;
  onRemoveAgent: () => void;
}

export const TopMenu = ({
  installedSkillsCount = 0,
  onAddAgent,
  onRemoveAgent,
}: TopMenuProps) => {
  const appTree = useAppSelector(selectAppTree);
  const agentStatus = useAppSelector(selectAgentStatus);
  const connectionStatus = useAppSelector(selectConnectionStatus);

  const getStatusIcon = () => {
    switch (connectionStatus) {
      case "connected":
        return "●";
      case "connecting":
      case "reconnecting":
        return "◐";
      case "disconnected":
        return "○";
      default:
        return "○";
    }
  };

  const getStatusColor = () => {
    switch (connectionStatus) {
      case "connected":
        return "#4ade80";
      case "connecting":
        return "#fbbf24";
      case "reconnecting":
        return "#fb923c";
      case "disconnected":
        return "#ef4444";
      default:
        return "#64748b";
    }
  };

  const getStatusText = () => {
    switch (connectionStatus) {
      case "connected":
        return "Agent";
      case "connecting":
        return "Connecting...";
      case "reconnecting":
        return "Reconnecting...";
      case "disconnected":
        return "Disconnected";
      default:
        return "Agent";
    }
  };

  return (
    <div
      style={{
        backgroundColor: COLORS.boxBackgroundDark,
        borderBottomColor: COLORS.borderColor,
      }}
      className={styles.container}
    >
      <div className={styles.leftSlot}>
        <IndexingStatusBadge />
      </div>

      <p
        style={{
          color: COLORS.secondaryText,
          backgroundColor: COLORS.boxBackgroundLight,
        }}
        className={styles.title}
      >
        {appTree ? appTree.app.name : "Loading..."}
      </p>

      <div className={styles.rightSlot}>
        {installedSkillsCount > 0 && agentStatus !== "installed" && (
          <button
            type="button"
            className={styles.skillsBadgeBtn}
            onClick={onRemoveAgent}
            data-testid="top-menu-skills-remove-btn"
            title="Manage or remove installed CodeTraxis AI Agent Skills"
          >
            <span>Skills ({installedSkillsCount}) ×</span>
          </button>
        )}

        <button
          type="button"
          className={styles.addAgentBtn}
          onClick={onAddAgent}
          data-testid="top-menu-add-agent-btn"
          title="Install Runtime Debug Agent or AI Agent Skills"
        >
          {agentStatus === "installing"
            ? "Установка..."
            : agentStatus === "installed"
              ? "+ AI Skills"
              : "+ Add Agent"}
        </button>

        {agentStatus === "installed" && (
          <div className={styles.agentActive}>
            <div className={styles.statusBadge}>
              <span
                className={styles.statusIcon}
                style={{ color: getStatusColor() }}
              >
                {getStatusIcon()}
              </span>
              <span className={styles.statusText}>{getStatusText()}</span>
            </div>
            <button
              type="button"
              className={styles.removeAgentBtn}
              onClick={onRemoveAgent}
              data-testid="top-menu-remove-agent-btn"
              title="Удалить Debug Agent или AI Skills из проекта"
            >
              ×
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
