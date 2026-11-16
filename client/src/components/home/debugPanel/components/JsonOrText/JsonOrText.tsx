import JsonView, { type ShouldExpandNodeInitially } from "@uiw/react-json-view";
import { darkTheme } from "@uiw/react-json-view/dark";
import React, { useMemo, useRef, useCallback } from "react";
import { tryParseJson, isHttpUrl } from "../../utils/parsers";
import { encodeJsonPath } from "../../hooks/useTimelineExpansionState";
import { UrlActions } from "../UrlActions/UrlActions";
import styles from "./JsonOrText.module.css";

const EMPTY_PATH_SET: ReadonlySet<string> = new Set();
const ROOT_PATH_KEY = Symbol("root");

export interface JsonOrTextProps {
  value: unknown;
  eventId?: string;
  section?: string;
  expandedPaths?: readonly string[];
  onJsonPathToggle?: (id: string, section: string, path: string, expanded: boolean) => void;
}

export const JsonOrText: React.FC<JsonOrTextProps> = React.memo(
  ({ value, eventId, section, expandedPaths, onJsonPathToggle }) => {
    const parsed = useMemo(() => tryParseJson(value), [value]);
    const persistEnabled = Boolean(eventId && section && onJsonPathToggle);

    const valuePathMapRef = useRef<WeakMap<object, Map<PropertyKey, string>>>(new WeakMap());

    const expandedSet = useMemo(
      () => (expandedPaths && expandedPaths.length > 0 ? new Set(expandedPaths) : EMPTY_PATH_SET),
      [expandedPaths]
    );

    const handleShouldExpand = useCallback<ShouldExpandNodeInitially<object>>(
      (_isExpanded, { keys, value: nodeValue, keyName }) => {
        const path = encodeJsonPath(keys);
        if (nodeValue && typeof nodeValue === "object") {
          let byKey = valuePathMapRef.current.get(nodeValue);
          if (!byKey) {
            byKey = new Map<PropertyKey, string>();
            valuePathMapRef.current.set(nodeValue, byKey);
          }
          byKey.set(keyName !== undefined ? keyName : ROOT_PATH_KEY, path);
        }
        return expandedSet.has(path);
      },
      [expandedSet]
    );

    const handleJsonExpand = useCallback(
      (props: { expand: boolean; value?: object; keyid: string; keyName?: string | number }) => {
        if (!eventId || !section || !onJsonPathToggle || !props.value || typeof props.value !== "object") {
          return;
        }
        const byKey = valuePathMapRef.current.get(props.value);
        const keyLookup: PropertyKey = props.keyName !== undefined ? props.keyName : ROOT_PATH_KEY;
        const path = byKey?.get(keyLookup) ?? byKey?.values().next().value;
        if (!path) return;
        // In @uiw/react-json-view@2.0.0-alpha.41, `expand === false` indicates the node was opened.
        onJsonPathToggle(eventId, section, path, !props.expand);
      },
      [eventId, section, onJsonPathToggle]
    );

    if (parsed) {
      return (
        <JsonView
          value={parsed}
          style={
            {
              ...darkTheme,
              background: "transparent",
              fontSize: 14,
              fontFamily: "inherit",
              lineHeight: 1.7,
              "--w-rjv-color": "#a7a7a7",
              "--w-rjv-key-string": "#7587a6",
              "--w-rjv-type-string-color": "#8f9d6a",
              "--w-rjv-type-int-color": "#cda869",
              "--w-rjv-type-float-color": "#cda869",
              "--w-rjv-type-boolean-color": "#cda869",
              "--w-rjv-type-null-color": "#cf6a4c",
              "--w-rjv-curlybraces-color": "#838184",
              "--w-rjv-brackets-color": "#838184",
              "--w-rjv-colon-color": "#838184",
              "--w-rjv-copied-color": "#8f9d6a",
              "--w-rjv-copied-success-color": "#8f9d6a",
              "--w-rjv-background-color": "transparent",
            } as React.CSSProperties
          }
          collapsed={persistEnabled ? false : true}
          shouldExpandNodeInitially={persistEnabled ? handleShouldExpand : undefined}
          onExpand={persistEnabled ? handleJsonExpand : undefined}
          displayDataTypes={false}
          displayObjectSize
          enableClipboard
          indentWidth={20}
        >
          <JsonView.String
            render={(props, { type, value }) => {
              if (type === "value" && isHttpUrl(value)) {
                const { children, ...rest } = props;
                return (
                  <span
                    {...rest}
                    style={{
                      ...rest.style,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      flexWrap: "wrap",
                    }}
                  >
                    {children}
                    <UrlActions url={value} />
                  </span>
                );
              }
            }}
          />
        </JsonView>
      );
    }
    return <pre className={styles.pre}>{String(value ?? "—")}</pre>;
  }
);

JsonOrText.displayName = "JsonOrText";
