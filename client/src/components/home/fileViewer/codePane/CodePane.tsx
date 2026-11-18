import { useEffect, useRef } from "react";
import type { OnMount } from "@monaco-editor/react";
import { LazyEditor } from "../../../../helper/editor/LazyEditor";
import { COLORS } from "../../../../constants/colors/colors";
import type { SourceNavigationTarget } from "../../../../redux/fileSlice/types";
import styles from "./CodePane.module.css";

interface ICodePaneProps {
  filePath: string;
  content: string;
  language: string;
  /** В split-режиме minimap убирается чтобы не давить ширину */
  compact?: boolean;
  navigationTarget?: SourceNavigationTarget | null;
}

type MonacoEditorInstance = Parameters<OnMount>[0];

function applyNavigationHighlight(
  editor: MonacoEditorInstance | null,
  filePath: string,
  target?: SourceNavigationTarget | null
): void {
  if (!editor || !target || target.path !== filePath) return;
  const startLine = Math.max(1, target.startLine);
  const startColumn = Math.max(1, target.startColumn ?? 1);
  const endLine = Math.max(startLine, target.endLine ?? startLine);
  const endColumn = Math.max(1, target.endColumn ?? startColumn + 1);

  editor.revealRangeInCenter({
    startLineNumber: startLine,
    startColumn,
    endLineNumber: endLine,
    endColumn,
  });
  editor.setSelection({
    startLineNumber: startLine,
    startColumn,
    endLineNumber: endLine,
    endColumn,
  });
  editor.focus();
}

export const CodePane = ({
  filePath,
  content,
  language,
  compact = false,
  navigationTarget = null,
}: ICodePaneProps) => {
  const editorRef = useRef<MonacoEditorInstance | null>(null);

  const handleMount: OnMount = (editor) => {
    editorRef.current = editor;
    applyNavigationHighlight(editor, filePath, navigationTarget);
  };

  useEffect(() => {
    applyNavigationHighlight(editorRef.current, filePath, navigationTarget);
  }, [filePath, navigationTarget]);

  return (
    <div className={styles.container}>
      <LazyEditor
        path={filePath}
        language={language}
        value={content}
        theme="vs-dark"
        fallbackHeight="100%"
        onMount={handleMount}
        loading={
          <div className={styles.loading} style={{ color: COLORS.secondaryText }}>
            Загрузка редактора...
          </div>
        }
        options={{
          readOnly: true,
          minimap: { enabled: !compact },
          fontSize: 14,
          wordWrap: "on",
          automaticLayout: true,
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          renderLineHighlight: "line",
          padding: { top: 12, bottom: 12 },
        }}
      />
    </div>
  );
};
