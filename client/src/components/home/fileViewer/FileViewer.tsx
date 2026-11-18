import { useEffect, useMemo, useState } from "react";
import { useDispatch } from "react-redux";
import { COLORS } from "../../../constants/colors/colors";
import { useAppSelector } from "../../../hooks/redux/useRedux";
import { useExternalEditor } from "../../../hooks/useExternalEditor";
import { selectFile, selectFileLoading, selectNavigationTarget, clearFile } from "../../../redux/fileSlice/FileSlice";
import { selectTreeProjectId } from "../../../redux/treeSlice/TreeSlice";
import type { SupportedEditorId } from "../../../axios/editor/editorApi";
import type { AppDispatch } from "../../../redux/Store";
import { CodePane } from "./codePane/CodePane";
import { PreviewPane } from "./previewPane/PreviewPane";
import { ViewModeSwitcher } from "./viewModeSwitcher/ViewModeSwitcher";
import { getLanguageFromPath } from "./utils/fileTypeUtils";
import type { ViewMode } from "./utils/fileTypeUtils";
import styles from "./FileViewer.module.css";

export const FileViewer = () => {
  const dispatch = useDispatch<AppDispatch>();
  const file = useAppSelector(selectFile);
  const loading = useAppSelector(selectFileLoading);
  const navigationTarget = useAppSelector(selectNavigationTarget);
  const projectId = useAppSelector(selectTreeProjectId);
  const [mode, setMode] = useState<ViewMode>("code");

  const {
    availableEditors,
    installedEditors,
    activeEditorId,
    selectEditor,
    opening: launchingEditor,
    feedback: editorStatus,
    clearFeedback,
    openInEditor,
  } = useExternalEditor();

  const filePathKey = file?.path ?? null;
  useEffect(() => {
    clearFeedback();
  }, [filePathKey, clearFeedback]);

  const language = useMemo(
    () => (file ? getLanguageFromPath(file.path) : "plaintext"),
    [file]
  );

  if (loading) {
    return (
      <div className={styles.loading} style={{ color: COLORS.secondaryText }}>
        Загрузка...
      </div>
    );
  }

  if (!file) {
    return (
      <div className={styles.empty} style={{ color: COLORS.secondaryText }}>
        Выберите файл для просмотра
      </div>
    );
  }

  const fileName = file.path.split("/").pop() ?? file.path;
  const fileDirPath = file.path.split("/").slice(0, -1).join("/");
  const activeEditorLabel =
    availableEditors.find((e) => e.id === activeEditorId)?.label ?? "Editor";

  const handleOpenExternal = async () => {
    const targetLine = navigationTarget?.path === file.path ? Math.max(1, navigationTarget.startLine || 1) : 1;
    const targetCol = navigationTarget?.path === file.path ? Math.max(1, navigationTarget.startColumn ?? 1) : 1;
    await openInEditor({
      projectId,
      relativePath: file.path,
      line: targetLine,
      column: targetCol,
      editorId: activeEditorId,
    });
  };

  return (
    <div className={styles.container}>
      {/* ── Header ── */}
      <div
        className={styles.header}
        style={{
          backgroundColor: COLORS.boxBackgroundDark,
          borderBottomColor: COLORS.borderColor,
          color: COLORS.secondaryText,
        }}
      >
        <div className={styles.headerLeft}>
          <span className={styles.fileName}>{fileName}</span>
          {fileDirPath && (
            <span className={styles.filePath}>{fileDirPath}</span>
          )}
          <button
            type="button"
            className={styles.closeBtn}
            title="Закрыть файл"
            onClick={() => dispatch(clearFile())}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="1" y1="1" x2="11" y2="11" />
              <line x1="11" y1="1" x2="1" y2="11" />
            </svg>
          </button>
        </div>

        <div className={styles.headerRight}>
          <div className={styles.editorControlGroup}>
            {editorStatus && (
              <span className={editorStatus.ok ? styles.editorStatusOk : styles.editorStatusErr}>
                {editorStatus.message}
              </span>
            )}
            <button
              type="button"
              className={styles.editorBtn}
              data-testid="file-viewer-open-editor-btn"
              disabled={launchingEditor}
              onClick={() => void handleOpenExternal()}
              title={
                installedEditors.length > 0
                  ? `Open active file in ${activeEditorLabel}`
                  : "Attempt opening active file in external code editor"
              }
            >
              <span>{launchingEditor ? "Opening…" : `Open in ${activeEditorLabel}`}</span>
            </button>
            {installedEditors.length > 1 && (
              <select
                className={styles.editorSelect}
                aria-label="Choose external code editor"
                value={activeEditorId ?? ""}
                onChange={(e) => selectEditor(e.target.value as SupportedEditorId)}
              >
                {installedEditors.map((ed) => (
                  <option key={ed.id} value={ed.id}>
                    {ed.label}{ed.isPreferred ? " (Detected)" : ""}
                  </option>
                ))}
              </select>
            )}
          </div>
          <ViewModeSwitcher mode={mode} onChange={setMode} />
        </div>
      </div>

      {/* ── Panels ── */}
      {mode === "code" && (
        <div className={styles.pane}>
          <CodePane
            filePath={file.path}
            content={file.content}
            language={language}
            navigationTarget={navigationTarget}
          />
        </div>
      )}

      {mode === "preview" && (
        <div className={styles.pane}>
          <PreviewPane filePath={file.path} source={file.content} />
        </div>
      )}

      {mode === "split" && (
        <div className={styles.splitPane}>
          <div className={styles.splitCode}>
            <CodePane
              filePath={file.path}
              content={file.content}
              language={language}
              compact
              navigationTarget={navigationTarget}
            />
          </div>
          <div className={styles.splitPreview}>
            <PreviewPane filePath={file.path} source={file.content} />
          </div>
        </div>
      )}
    </div>
  );
};
