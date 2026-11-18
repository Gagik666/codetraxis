import React from "react";
import { ApiError } from "./apiClient";

export interface ErrorBannerProps {
  error: Error | ApiError | string | null;
  onDismiss?: () => void;
}

export function ErrorBanner({ error, onDismiss }: ErrorBannerProps) {
  if (!error) return null;
  const message = typeof error === "string" ? error : error.message;
  const code = error instanceof ApiError ? ` [${error.code}]` : "";

  return React.createElement(
    "div",
    { role: "alert", className: "error-banner" },
    `${message}${code}`,
    onDismiss
      ? React.createElement("button", { type: "button", onClick: onDismiss }, "Dismiss")
      : null
  );
}
