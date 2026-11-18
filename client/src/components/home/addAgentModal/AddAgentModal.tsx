import { useEffect, useState } from "react";
import { useDispatch } from "react-redux";
import type { AppDispatch } from "../../../redux/Store";
import {
  setAgentStatus,
  setAgentError,
  setInstalledInFile,
} from "../../../redux/debugSlice/DebugSlice";
import {
  agentApi,
  type InstallSkillsResult,
  type SkillClientStatusInfo,
  type SupportedSkillClient,
} from "../../../axios/agent/agentApi";
import styles from "./AddAgentModal.module.css";

interface IAddAgentModalProps {
  onClose: () => void;
  onInstalled: () => void;
  onSkillsChanged?: () => void;
}

const FEATURES = [
  { label: "console.log / info / warn / error",    color: "#4a9eff" },
  { label: "fetch  (web & React Native)",           color: "#34d399" },
  { label: "XMLHttpRequest",                        color: "#34d399" },
  { label: "axios  (via XHR / fetch interception)", color: "#34d399" },
];

const CLIENT_LABELS: Record<SupportedSkillClient, string> = {
  codex: "Codex",
  claude: "Claude Code",
  cursor: "Cursor",
  kiro: "Kiro",
  antigravity: "Antigravity",
};

const DEFAULT_SELECTED_SKILLS: SupportedSkillClient[] = ["codex", "claude"];

export const AddAgentModal = ({ onClose, onInstalled, onSkillsChanged }: IAddAgentModalProps) => {
  const dispatch = useDispatch<AppDispatch>();
  const [loading, setLoading] = useState(false);
  const [loadingInfo, setLoadingInfo] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [runtimeInstalled, setRuntimeInstalled] = useState(false);
  const [installRuntime, setInstallRuntime] = useState(true);
  const [clientStatuses, setClientStatuses] = useState<SkillClientStatusInfo[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<SupportedSkillClient[]>(DEFAULT_SELECTED_SKILLS);
  const [localApiActive, setLocalApiActive] = useState<boolean>(false);
  const [skillConflictError, setSkillConflictError] = useState<string | null>(null);
  const [skillResult, setSkillResult] = useState<InstallSkillsResult | null>(null);

  useEffect(() => {
    let active = true;
    agentApi
      .integrations()
      .then((res) => {
        if (!active) return;
        setRuntimeInstalled(res.runtimeAgent.installed);
        setInstallRuntime(!res.runtimeAgent.installed);
        setClientStatuses(res.skills.clients);
        setLocalApiActive(res.skills.runtime.reachable || res.skills.runtime.active);

        const preselected = res.skills.clients
          .filter((c) => c.installed || c.parentDetected)
          .map((c) => c.client);
        if (preselected.length > 0) {
          setSelectedSkills(preselected);
        }
      })
      .catch(() => {
        // Fallback smoothly to default choices
      })
      .finally(() => {
        if (active) setLoadingInfo(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleSkillClient = (client: SupportedSkillClient) => {
    setSkillResult(null);
    setSkillConflictError(null);
    setSelectedSkills((prev) =>
      prev.includes(client) ? prev.filter((c) => c !== client) : [...prev, client]
    );
  };

  const runInstall = async (forceSkillOverwrite = false) => {
    if (!installRuntime && selectedSkills.length === 0) {
      setError("Select Runtime Debug Agent and/or at least one AI Agent Skill.");
      return;
    }

    setLoading(true);
    setError(null);
    setSkillConflictError(null);
    setSkillResult(null);

    let runtimeSucceeded = false;
    let skillSucceeded = false;
    const errors: string[] = [];

    // 1. Runtime Debug Agent (independent step)
    if (installRuntime) {
      dispatch(setAgentStatus("installing"));
      try {
        const result = await agentApi.install();
        if (!result.success) {
          const msg = result.error ?? "Runtime agent installation failed.";
          errors.push(msg);
          dispatch(setAgentError(msg));
        } else {
          runtimeSucceeded = true;
          dispatch(setInstalledInFile(result.entryFile ?? "unknown"));
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Runtime agent network error.";
        errors.push(msg);
        dispatch(setAgentError(msg));
      }
    }

    // 2. CodeTraxis AI Agent Skills (independent step)
    if (selectedSkills.length > 0) {
      try {
        const skRes = await agentApi.installSkills(selectedSkills, forceSkillOverwrite);
        if (!skRes.success) {
          if (skRes.requiresConfirmation) {
            setSkillConflictError(
              skRes.error ?? "User-modified files detected in CodeTraxis Skill directory."
            );
          } else {
            errors.push(skRes.error ?? "Skill installation failed.");
          }
        } else {
          skillSucceeded = true;
          setSkillResult(skRes);
          onSkillsChanged?.();
          const refreshed = await agentApi.integrations().catch(() => null);
          if (refreshed) {
            setClientStatuses(refreshed.skills.clients);
            setRuntimeInstalled(refreshed.runtimeAgent.installed);
          }
        }
      } catch (e) {
        errors.push(e instanceof Error ? e.message : "Skill installation network error.");
      }
    }

    setLoading(false);
    if (errors.length > 0) {
      setError(errors.join(" "));
    }

    // If only runtime debug agent was requested and succeeded cleanly, keep seamless redirect to Debug view.
    if (runtimeSucceeded && selectedSkills.length === 0 && errors.length === 0) {
      onInstalled();
      onClose();
    } else if (runtimeSucceeded && skillSucceeded && errors.length === 0) {
      onInstalled();
    }
  };

  const displayClients: SkillClientStatusInfo[] =
    clientStatuses.length > 0
      ? clientStatuses
      : (["codex", "claude", "cursor", "kiro", "antigravity"] as SupportedSkillClient[]).map((c) => ({
          client: c,
          relativeDirectory:
            c === "codex" || c === "antigravity"
              ? ".agents/skills/codetraxis"
              : `.${c}/skills/codetraxis`,
          directory: "",
          parentDetected: false,
          installed: false,
          customConflict: false,
          modifiedFiles: [],
          customFiles: [],
          skillVersion: null,
          skillSchemaVersion: null,
          projectId: null,
          verified: false,
          needsUpdate: false,
        }));

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} data-testid="add-agent-modal">
        <div className={styles.header}>
          <div className={styles.iconWrap}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="#4a9eff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            </svg>
          </div>
          <div>
            <div className={styles.title}>Add CodeTraxis Integrations</div>
            <div className={styles.subtitle}>Runtime Debug Agent &amp; Portable AI Agent Skills</div>
          </div>
        </div>

        <div className={styles.body}>
          {/* Component 1: Runtime Debug Agent */}
          <div className={styles.componentCard}>
            <div className={styles.componentHeader}>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={installRuntime}
                  onChange={(e) => setInstallRuntime(e.target.checked)}
                />
                <span>Runtime Debug Agent</span>
              </label>
              {runtimeInstalled && <span className={styles.badgeOk}>Installed</span>}
            </div>
            <ul className={styles.featureList} style={{ marginBottom: 8 }}>
              {FEATURES.map((f) => (
                <li key={f.label} className={styles.featureItem}>
                  <span className={styles.dot} style={{ background: f.color }} />
                  <span>{f.label}</span>
                </li>
              ))}
            </ul>
            <div className={styles.note}>
              <span>
                Injects <code className={styles.noteCode}>import "./codetraxisAgent"</code> into your app entry file.
              </span>
            </div>
          </div>

          {/* Component 2: AI Agent Skills */}
          <div className={styles.componentCard}>
            <div className={styles.componentHeader}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "#e2e4ea" }}>
                CodeTraxis AI Agent Skill
              </span>
              <span className={styles.badgeHint}>
                {loadingInfo
                  ? "Checking..."
                  : localApiActive
                    ? "Local API Ready"
                    : "Local API Standby"}
              </span>
            </div>
            <div className={styles.skillGrid}>
              {displayClients.map((info) => (
                <label key={info.client} className={styles.skillRow}>
                  <div className={styles.skillRowLeft}>
                    <input
                      type="checkbox"
                      data-testid={`skill-client-${info.client}`}
                      checked={selectedSkills.includes(info.client)}
                      onChange={() => toggleSkillClient(info.client)}
                    />
                    <div>
                      <div className={styles.skillTitle}>{CLIENT_LABELS[info.client]}</div>
                      <div className={styles.skillPath}>{info.relativeDirectory}</div>
                    </div>
                  </div>
                  {info.installed ? (
                    <span className={styles.badgeOk}>
                      v{info.skillVersion}{info.modifiedFiles.length > 0 ? " (modified)" : ""}
                    </span>
                  ) : info.parentDetected ? (
                    <span className={styles.badgeHint}>Detected</span>
                  ) : null}
                </label>
              ))}
            </div>
          </div>
        </div>

        {skillConflictError && (
          <div className={styles.warnBox}>
            <div>{skillConflictError}</div>
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className={styles.btnConfirm}
                style={{ padding: "5px 12px", fontSize: 11.5 }}
                disabled={loading}
                onClick={() => void runInstall(true)}
              >
                Overwrite Modified Files
              </button>
            </div>
          </div>
        )}

        {skillResult?.installed && (
          <div className={styles.successBox} data-testid="add-agent-skill-result">
            <strong>Installed CodeTraxis Skill cleanly:</strong>
            {skillResult.installed.map((item) => (
              <div key={item.client}>
                • <strong>{CLIENT_LABELS[item.client]}</strong>: {item.verification?.discoverable ? "Verified" : "Installed"} ({item.writtenFiles.length} files)
              </div>
            ))}
            <div>
              • Local API: {skillResult.runtimeApi?.reachable ? "Reachable" : "Configured"}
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
            {skillResult ? "Close" : "Cancel"}
          </button>
          <button
            className={styles.btnConfirm}
            data-testid="add-agent-confirm-btn"
            onClick={() => void runInstall(false)}
            disabled={loading || (!installRuntime && selectedSkills.length === 0)}
          >
            {loading ? "Installing…" : "Install Selected"}
          </button>
        </div>
      </div>
    </div>
  );
};
