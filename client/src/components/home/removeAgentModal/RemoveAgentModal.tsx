import { useEffect, useState } from "react";
import {
  agentApi,
  type SkillClientStatusInfo,
  type SupportedSkillClient,
} from "../../../axios/agent/agentApi";
import styles from "./RemoveAgentModal.module.css";

interface RemoveAgentModalProps {
  onClose: () => void;
  onConfirm: () => Promise<void>;
  onSkillsChanged?: () => void;
}

const CLIENT_LABELS: Record<SupportedSkillClient, string> = {
  codex: "Codex",
  claude: "Claude Code",
  cursor: "Cursor",
  kiro: "Kiro",
  antigravity: "Antigravity",
};

export const RemoveAgentModal = ({ onClose, onConfirm, onSkillsChanged }: RemoveAgentModalProps) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtimeInstalled, setRuntimeInstalled] = useState(true);
  const [removeRuntime, setRemoveRuntime] = useState(true);
  const [installedSkills, setInstalledSkills] = useState<SkillClientStatusInfo[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<SupportedSkillClient[]>([]);
  const [modifiedWarning, setModifiedWarning] = useState<
    Array<{ client: SupportedSkillClient; modifiedFiles: string[]; customFiles: string[] }> | null
  >(null);

  useEffect(() => {
    let active = true;
    agentApi
      .integrations()
      .then((res) => {
        if (!active) return;
        setRuntimeInstalled(res.runtimeAgent.installed);
        setRemoveRuntime(res.runtimeAgent.installed);
        const installed = res.skills.clients.filter((c) => c.installed);
        setInstalledSkills(installed);
        setSelectedSkills(installed.map((c) => c.client));
      })
      .catch(() => {
        // Fallback keeps original runtime agent removal flow working
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleSkill = (client: SupportedSkillClient) => {
    setModifiedWarning(null);
    setSelectedSkills((prev) =>
      prev.includes(client) ? prev.filter((c) => c !== client) : [...prev, client]
    );
  };

  const executeRemoval = async (skillOpts: { force?: boolean; preserveModified?: boolean } = {}) => {
    if (!removeRuntime && selectedSkills.length === 0) {
      setError("Select at least one component to remove.");
      return;
    }

    setLoading(true);
    setError(null);
    setModifiedWarning(null);

    const errors: string[] = [];

    // 1. Runtime Debug Agent removal (independent)
    if (removeRuntime && runtimeInstalled) {
      try {
        await onConfirm();
        setRuntimeInstalled(false);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : "Failed to remove Runtime Debug Agent.");
      }
    }

    // 2. CodeTraxis AI Agent Skills removal (independent)
    let pendingConfirmation = false;
    if (selectedSkills.length > 0) {
      try {
        const res = await agentApi.uninstallSkills(selectedSkills, skillOpts);
        if (!res.success) {
          if (res.requiresConfirmation && res.modifiedByClient) {
            pendingConfirmation = true;
            setModifiedWarning(res.modifiedByClient);
          } else {
            errors.push(res.error ?? "Failed to remove CodeTraxis Agent Skill.");
          }
        } else {
          onSkillsChanged?.();
          setInstalledSkills((prev) => prev.filter((s) => !selectedSkills.includes(s.client)));
          setSelectedSkills([]);
        }
      } catch (e) {
        errors.push(e instanceof Error ? e.message : "Skill uninstall network error.");
      }
    }

    setLoading(false);
    if (errors.length > 0) {
      setError(errors.join(" "));
      return;
    }
    if (!pendingConfirmation) {
      onClose();
    }
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} data-testid="remove-agent-modal">
        <div className={styles.header}>
          <div className={styles.iconWrap}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="#f87171" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="3 6 5 6 21 6"/>
              <path d="M19 6l-1 14H6L5 6"/>
              <path d="M10 11v6M14 11v6"/>
              <path d="M9 6V4h6v2"/>
            </svg>
          </div>
          <div>
            <div className={styles.title}>Remove CodeTraxis Integrations</div>
            <div className={styles.subtitle}>Other user skills and directories remain untouched</div>
          </div>
        </div>

        <div className={styles.body}>
          {runtimeInstalled && (
            <div className={styles.sectionBox}>
              <label className={styles.checkRow}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={removeRuntime}
                    onChange={(e) => setRemoveRuntime(e.target.checked)}
                  />
                  <strong>Runtime Debug Agent</strong>
                </span>
                <code className={styles.code}>codetraxisAgent/</code>
              </label>
            </div>
          )}

          {installedSkills.length > 0 && (
            <div className={styles.sectionBox}>
              <div style={{ fontSize: 11, color: "#9ca3af", marginBottom: 8, fontWeight: 600 }}>
                CodeTraxis AI Agent Skills
              </div>
              <p>Disconnecting a Skill also revokes tokenless navigation for this project.</p>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {installedSkills.map((info) => (
                  <label key={info.client} className={styles.checkRow}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <input
                        type="checkbox"
                        checked={selectedSkills.includes(info.client)}
                        onChange={() => toggleSkill(info.client)}
                      />
                      <span>{CLIENT_LABELS[info.client]}</span>
                      {info.modifiedFiles.length > 0 && (
                        <span style={{ fontSize: 10, color: "#fbbf24" }}>
                          ({info.modifiedFiles.length} modified)
                        </span>
                      )}
                    </span>
                    <code className={styles.code}>{info.relativeDirectory}</code>
                  </label>
                ))}
              </div>
            </div>
          )}

          {!runtimeInstalled && installedSkills.length === 0 && (
            <div>No CodeTraxis runtime agent or AI Agent Skills are currently installed in this project.</div>
          )}
        </div>

        {modifiedWarning && (
          <div className={styles.warnBox} data-testid="remove-skill-modified-warning">
            <div>
              <strong>User modifications detected inside CodeTraxis Skill:</strong>
              {modifiedWarning.map((item) => (
                <div key={item.client}>
                  • {CLIENT_LABELS[item.client]}: {item.modifiedFiles.join(", ")}
                </div>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className={styles.btnKeep}
                disabled={loading}
                onClick={() => void executeRemoval({ preserveModified: true })}
              >
                Keep Modified Files
              </button>
              <button
                type="button"
                className={styles.btnRemove}
                style={{ padding: "5px 12px", fontSize: 11.5 }}
                disabled={loading}
                onClick={() => void executeRemoval({ force: true })}
              >
                Delete Modified Files Too
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className={styles.error}>
            <span>{error}</span>
          </div>
        )}

        <div className={styles.footer}>
          <button className={styles.btnCancel} onClick={onClose} disabled={loading}>
            Cancel
          </button>
          <button
            className={styles.btnRemove}
            data-testid="remove-agent-confirm-btn"
            onClick={() => void executeRemoval()}
            disabled={loading || (!removeRuntime && selectedSkills.length === 0)}
          >
            {loading ? "Removing…" : "Remove Selected"}
          </button>
        </div>
      </div>
    </div>
  );
};
