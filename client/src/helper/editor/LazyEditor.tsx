import { lazy, Suspense } from "react";
import type { EditorProps } from "@monaco-editor/react";

// Monaco lazy-loaded — keeps it out of the main bundle
const MonacoEditor = lazy(() => import("@monaco-editor/react"));

interface LazyEditorProps extends EditorProps {
  fallbackHeight?: string | number;
}

export const LazyEditor = ({ fallbackHeight = "100%", ...props }: LazyEditorProps) => (
  <Suspense
    fallback={
      <div
        style={{
          height: fallbackHeight,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "#555",
          fontSize: 12,
          fontFamily: "monospace",
        }}
      >
        Loading editor…
      </div>
    }
  >
    <MonacoEditor {...props} />
  </Suspense>
);
