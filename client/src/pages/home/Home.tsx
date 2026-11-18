import { useEffect, useState } from "react";
import { useDispatch } from "react-redux";
import { COLORS } from "../../constants/colors/colors";
import styles from "./Home.module.css";
import type { AppDispatch } from "../../redux/Store";
import { TopMenu } from "../../components/home/topMenu/TopMenu";
import { getAppTreeThunk } from "../../redux/treeSlice/asyncthunk";
import { LeftMenu } from "../../components/home/leftMenu/LeftMenu";
import type { LeftMenuMode } from "../../components/home/leftMenu/LeftMenu";
import { LeftContentTree } from "../../components/home/leftContentTree/LeftContentTree";
import { useProjectWatcher } from "../../hooks/useProjectWatcher";
import { useProjectIndexing } from "../../hooks/useProjectIndexing";
import { FileViewer } from "../../components/home/fileViewer/FileViewer";
import { DebugPanel } from "../../components/home/debugPanel/DebugPanel";
import { ProjectGraphWorkspace } from "../../components/home/debugPanel/components/ProjectGraph/ProjectGraphWorkspace";
import { IndexingDetailsPanel } from "../../components/home/indexingStatus/IndexingDetailsPanel";
import { useTimelineExpansionState } from "../../components/home/debugPanel/hooks/useTimelineExpansionState";
import { AddAgentModal } from "../../components/home/addAgentModal/AddAgentModal";
import { RemoveAgentModal } from "../../components/home/removeAgentModal/RemoveAgentModal";
import { useDebugSocket } from "../../hooks/useDebugSocket";
import {
  selectAgentStatus,
  selectAllEvents,
  setAgentStatus,
  setInstalledInFile,
  clearEvents,
} from "../../redux/debugSlice/DebugSlice";
import { selectTreeProjectId } from "../../redux/treeSlice/TreeSlice";
import { setNavigationTarget } from "../../redux/fileSlice/FileSlice";
import { getFileContentThunk } from "../../redux/fileSlice/asyncthunk";
import type { GraphNavigationTarget } from "../../axios/graph/graphApi";
import { useAppSelector } from "../../hooks/redux/useRedux";
import { agentApi } from "../../axios/agent/agentApi";

export const Home = () => {
  const dispatch    = useDispatch<AppDispatch>();
  const agentStatus = useAppSelector(selectAgentStatus);
  const treeProjectId = useAppSelector(selectTreeProjectId);
  const allEvents = useAppSelector(selectAllEvents);

  const [showModal, setShowModal]             = useState(false);
  const [showRemoveModal, setShowRemoveModal] = useState(false);
  const [installedSkillsCount, setInstalledSkillsCount] = useState(0);
  const [leftMode, setLeftMode]               = useState<LeftMenuMode>("files");

  const refreshIntegrationsCount = () => {
    agentApi.integrations().then((res) => {
      setInstalledSkillsCount(res.skills.clients.filter((c) => c.installed).length);
    }).catch(() => { /* optional */ });
  };

  // Первоначальная загрузка дерева
  useEffect(() => {
    dispatch(getAppTreeThunk());
  }, [dispatch]);

  // Восстановление статуса агента и установленных AI Skills после перезагрузки страницы
  useEffect(() => {
    agentApi.status().then(result => {
      if (result.installed) {
        dispatch(setInstalledInFile(result.entryFile ?? "unknown"));
      }
    }).catch(() => { /* сервер недоступен — оставляем not-installed */ });
    refreshIntegrationsCount();
  }, [dispatch]);

  // Live watcher — автоматически обновляет дерево при изменениях в проекте
  useProjectWatcher();

  // Debug WebSocket — подключается только когда агент установлен
  const debugProjectId = useDebugSocket(agentStatus === "installed");
  const activeProjectId = debugProjectId ?? treeProjectId ?? null;

  // Authoritative project indexing lifecycle (snapshot + SSE stream)
  const { retryStage } = useProjectIndexing(treeProjectId ?? debugProjectId ?? null);

  // Expansion & per-entry inspection state lives above DebugPanel to survive Files/Debug switches
  const expansion = useTimelineExpansionState({
    events: allEvents,
    projectId: activeProjectId,
  });

  const handleRemoveAgent = async () => {
    try {
      const result = await agentApi.uninstall();
      if (result.success) {
        dispatch(setAgentStatus("not-installed"));
        dispatch(clearEvents());
        setLeftMode("files");
      } else {
        throw new Error(result.error ?? "Ошибка при удалении агента");
      }
    } catch (e) {
      throw e; // пробрасываем в модалку чтобы она показала ошибку
    }
  };

  return (
    <div
      className={styles.container}
      style={{ backgroundColor: COLORS.background }}
    >
      <TopMenu
        installedSkillsCount={installedSkillsCount}
        onAddAgent={() => setShowModal(true)}
        onRemoveAgent={() => setShowRemoveModal(true)}
      />
      <IndexingDetailsPanel onRetryStage={retryStage} />

      <div className={styles.content}>
        <LeftMenu mode={leftMode} onModeChange={setLeftMode} />

        {leftMode === "files" && (
          <>
            <LeftContentTree />
            <FileViewer />
          </>
        )}

        {leftMode === "graph" && (
          <ProjectGraphWorkspace
            preferredProjectId={treeProjectId ?? debugProjectId ?? null}
            onNavigateToSource={(target: GraphNavigationTarget) => {
              dispatch(
                setNavigationTarget({
                  path: target.filePath,
                  startLine: target.startLine,
                  startColumn: target.startColumn,
                  endLine: target.endLine,
                  endColumn: target.endColumn,
                  requestId: Date.now(),
                })
              );
              dispatch(getFileContentThunk(target.filePath));
              setLeftMode("files");
            }}
          />
        )}

        {leftMode === "debug" && <DebugPanel expansion={expansion} />}
      </div>

      {showModal && (
        <AddAgentModal
          onClose={() => setShowModal(false)}
          onInstalled={() => {
            setShowModal(false);
            setLeftMode("debug");
            refreshIntegrationsCount();
          }}
          onSkillsChanged={refreshIntegrationsCount}
        />
      )}

      {showRemoveModal && (
        <RemoveAgentModal
          onClose={() => setShowRemoveModal(false)}
          onConfirm={handleRemoveAgent}
          onSkillsChanged={refreshIntegrationsCount}
        />
      )}
    </div>
  );
};
