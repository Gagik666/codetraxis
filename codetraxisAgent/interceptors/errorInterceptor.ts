/* eslint-disable no-undef */
/**
 * codetraxis agent — uncaught error & unhandled rejection interceptor.
 * Captures Browser window errors / unhandledrejection and React Native ErrorUtils
 * with strict size bounds, frame limits, wrapper stripping, and redaction.
 */
import type { TreeViewerBridge } from "../shared";
import { redactStringValue, redactUrl } from "../shared";

const INSTALLED_KEY = "__tv_error_installed__";
const MAX_ERROR_NAME_CHARS = 120;
const MAX_ERROR_MESSAGE_CHARS = 1000;
const MAX_ERROR_CODE_CHARS = 64;
const MAX_STACK_FRAMES = 8;
const MAX_STACK_CHARS = 2000;

export type ErrorSubtype =
  | "uncaught_exception"
  | "unhandled_rejection"
  | "react_native_global_error";

export interface NormalizedErrorPayload {
  name?: string;
  message?: string;
  code?: string;
  stack?: string;
}

function safeReadProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function sanitizeStack(
  rawStack: string,
  bridge: TreeViewerBridge
): string | undefined {
  if (!rawStack || typeof rawStack !== "string") return undefined;
  const redaction = bridge.config?.redaction;
  const lines = rawStack.split(/\r?\n/);
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    // Strip internal codetraxisAgent wrapper frames
    if (
      line.includes("codetraxisAgent/") ||
      line.includes("codetraxisAgent\\") ||
      line.includes("__tv_")
    ) {
      continue;
    }
    // Redact any embedded URLs with credentials/query tokens, then scrub secrets
    let scrubbed = line.replace(/https?:\/\/[^\s)]+/gi, (match) =>
      redactUrl(match, redaction)
    );
    scrubbed = redactStringValue(scrubbed, redaction);
    kept.push(scrubbed);
    // Keep header line (if non-frame) + up to MAX_STACK_FRAMES frames
    const frameCount = kept.filter((l) => /^\s*(?:at\s+|[^@\s]+@)/.test(l)).length;
    if (frameCount >= MAX_STACK_FRAMES) {
      break;
    }
  }

  if (kept.length === 0) return undefined;
  const joined = kept.join("\n");
  return bridge.truncate(joined, MAX_STACK_CHARS);
}

export function normalizeCapturedError(
  err: unknown,
  bridge: TreeViewerBridge,
  fallbackMessage?: string
): NormalizedErrorPayload {
  const redaction = bridge.config?.redaction;

  if (err === null || err === undefined) {
    const msg = fallbackMessage
      ? redactStringValue(bridge.truncate(fallbackMessage, MAX_ERROR_MESSAGE_CHARS), redaction)
      : "Unknown error";
    return { name: "Error", message: msg };
  }

  if (typeof err === "string") {
    return {
      name: "Error",
      message: redactStringValue(bridge.truncate(err, MAX_ERROR_MESSAGE_CHARS), redaction),
    };
  }

  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return {
      name: "Error",
      message: bridge.truncate(String(err), MAX_ERROR_MESSAGE_CHARS),
    };
  }

  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const rawName = safeReadProp(obj, "name");
    const rawMsg = safeReadProp(obj, "message");
    const rawCode = safeReadProp(obj, "code");
    const rawStack = safeReadProp(obj, "stack");

    const name =
      typeof rawName === "string" && rawName.trim()
        ? bridge.truncate(rawName.trim(), MAX_ERROR_NAME_CHARS)
        : "Error";

    let message: string | undefined;
    if (typeof rawMsg === "string" && rawMsg.length > 0) {
      message = redactStringValue(bridge.truncate(rawMsg, MAX_ERROR_MESSAGE_CHARS), redaction);
    } else if (fallbackMessage) {
      message = redactStringValue(
        bridge.truncate(fallbackMessage, MAX_ERROR_MESSAGE_CHARS),
        redaction
      );
    } else {
      try {
        const serialized = bridge.safeSerialize(err, "console");
        const str = typeof serialized === "string" ? serialized : JSON.stringify(serialized);
        message = redactStringValue(bridge.truncate(str, MAX_ERROR_MESSAGE_CHARS), redaction);
      } catch {
        message = "[unserializable error]";
      }
    }

    const code =
      typeof rawCode === "string" || typeof rawCode === "number"
        ? bridge.truncate(String(rawCode), MAX_ERROR_CODE_CHARS)
        : undefined;

    const stack = typeof rawStack === "string" ? sanitizeStack(rawStack, bridge) : undefined;

    return {
      name,
      message,
      ...(code !== undefined ? { code } : {}),
      ...(stack !== undefined ? { stack } : {}),
    };
  }

  return {
    name: "Error",
    message: bridge.truncate(String(err), MAX_ERROR_MESSAGE_CHARS),
  };
}

export function setupErrorInterceptor(bridge: TreeViewerBridge): void {
  const g = globalThis as Record<string, any>;
  if (g[INSTALLED_KEY]) return;
  g[INSTALLED_KEY] = true;

  const emitError = (
    subtype: ErrorSubtype,
    err: unknown,
    fallbackMessage?: string,
    isFatal?: boolean
  ) => {
    try {
      const errorPayload = normalizeCapturedError(err, bridge, fallbackMessage);
      bridge.send({
        id: bridge.uid(),
        type: "error",
        subtype,
        timestamp: Date.now(),
        error: errorPayload,
        ...(isFatal !== undefined ? { isFatal: Boolean(isFatal) } : {}),
      });
    } catch {
      /* never propagate instrumentation error */
    }
  };

  // 1. Browser global error & unhandledrejection listeners
  if (typeof g.addEventListener === "function") {
    g.addEventListener("error", (ev: any) => {
      try {
        // Ignore DOM resource loading failures (e.g. <img>, <link>, <script> load errors without JS error)
        if (!ev || (ev.error == null && !ev.message && !ev.filename)) {
          return;
        }
        const errObj = ev.error ?? (ev.message ? String(ev.message) : undefined);
        if (!errObj) return;
        const fallback = typeof ev.message === "string" ? ev.message : undefined;
        emitError("uncaught_exception", errObj, fallback);
      } catch {
        /* ignore */
      }
    });

    g.addEventListener("unhandledrejection", (ev: any) => {
      try {
        const reason = ev && "reason" in ev ? ev.reason : undefined;
        emitError("unhandled_rejection", reason, "Unhandled promise rejection");
      } catch {
        /* ignore */
      }
    });
  }

  // 2. React Native ErrorUtils global handler (preserves & invokes previous handler once)
  try {
    const errorUtils = g.ErrorUtils;
    if (
      errorUtils &&
      typeof errorUtils.getGlobalHandler === "function" &&
      typeof errorUtils.setGlobalHandler === "function"
    ) {
      const prevHandler = errorUtils.getGlobalHandler();
      let reporting = false;

      errorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
        if (!reporting) {
          reporting = true;
          try {
            emitError("react_native_global_error", error, undefined, isFatal);
          } finally {
            reporting = false;
          }
        }
        if (typeof prevHandler === "function") {
          return prevHandler.call(errorUtils, error, isFatal);
        }
        return undefined;
      });
    }
  } catch {
    /* ignore missing/frozen ErrorUtils */
  }
}
