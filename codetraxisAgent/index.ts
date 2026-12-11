/* eslint-disable no-undef */
/**
 * codetraxis debug agent — entry point.
 * __PORT__ is replaced at install time with the actual server port.
 * __PROJECT_ID__ is replaced at install time with the server's unique project ID.
 * __XHR_LINE__ is replaced with the appropriate XHR setup line (with/without comment).
 */
import {
  createTreeViewerBridge,
  redactUrl,
  redactHeaders,
  resolveCallSiteCaptureMode,
  shouldRetainCallSite,
  sanitizeCallSiteStack,
  consumeCallSiteContext,
  __tv_captureCallSite,
  getRuntimeMeta,
} from "./shared";
import { setupConsoleInterceptor } from "./interceptors/consoleInterceptor";
import { setupErrorInterceptor }   from "./interceptors/errorInterceptor";
import { setupFetchInterceptor }   from "./interceptors/fetchInterceptor";
import { setupXhrInterceptor }     from "./interceptors/xhrInterceptor";
import {
  setupAxiosCallSiteInstrumentation,
  installAxiosCallSiteInstrumentation,
} from "./interceptors/axiosCallSite";

declare const require: ((name: string) => unknown) | undefined;
declare const process: { versions?: { node?: string } } | undefined;

// ─── Optional require ─────────────────────────────────────────────────────────
// Resolves optional peer deps (axios / socket.io-client) at RUNTIME in Node /
// Metro (React Native). The require is called through an aliased variable so web
// bundlers (Turbopack / webpack) do NOT statically analyze it — otherwise they
// emit "Module not found" warnings for packages the app may not have installed.
// In the browser axios already flows through the XHR interceptor, so a failed
// resolve here is harmless.
function optionalRequire(name: string): any {
  try {
    const req: any = typeof require === "function"
      ? require
      : (globalThis as any).require;
    return typeof req === "function" ? req(name) : null;
  } catch {
    return null;
  }
}

// ─── Environment guard ───────────────────────────────────────────────────────
// The agent is a browser / React Native runtime tool. It must NOT execute in a
// Node.js server context (e.g. Next.js Server Components, SSR, route handlers),
// where it would patch server-side fetch/console and try to open a WebSocket
// from the server. We detect a real browser OR React Native, and skip Node.
const __ct_isReactNative =
  typeof navigator !== "undefined" && (navigator as any).product === "ReactNative";
const __ct_isBrowser =
  typeof window !== "undefined" && typeof document !== "undefined";
const __ct_isNodeServer =
  !__ct_isBrowser && !__ct_isReactNative &&
  typeof process !== "undefined" && !!(process as any).versions?.node;

export const treeViewerBridge = __ct_isNodeServer
  ? (null as unknown as ReturnType<typeof createTreeViewerBridge>)
  : createTreeViewerBridge("__PORT__", "__PROJECT_ID__");

if (treeViewerBridge) {
  setupConsoleInterceptor(treeViewerBridge);
  setupErrorInterceptor(treeViewerBridge);
  setupFetchInterceptor(treeViewerBridge);
  setupXhrInterceptor(treeViewerBridge);
  // Capture Axios call sites while Runtime Agent network instrumentation is active.
  try { setupAxiosCallSiteInstrumentation(treeViewerBridge, optionalRequire); } catch { /* never break app */ }

  // ─── Auto-attach default axios instance ────────────────────────────────────
  // If the project uses axios, we attach interceptors to the default instance.
  // For axios.create() instances, call attachAxios(instance) manually.
  try {
    const axiosModule = optionalRequire("axios");
    const axiosInstance = axiosModule?.default ?? axiosModule;
    if (axiosInstance?.interceptors) {
      attachAxios(axiosInstance);
    }
  } catch { /* axios not installed — skip */ }
}

// ─── Auto-patch socket.io-client if present ──────────────────────────────────
// React Native often uses socket.io-client which doesn't go through globalThis.WebSocket.
// We patch Metro's module cache to intercept socket.io imports automatically.
if (treeViewerBridge) try {
  const g = globalThis as Record<string, any>;

  // Metro bundler stores modules in require.cache / metroRequire.cache
  // We patch cached socket.io-client exports directly
  if (typeof g.require === "function") {
    // Try to find socket.io-client in the module cache
    const cache = (g.require as any).cache || {};

    // Scan all cached modules for socket.io-client
    Object.keys(cache).forEach(moduleId => {
      try {
        const module = cache[moduleId];
        if (!module || typeof module !== "object") return;

        // Check if this looks like socket.io-client by inspecting exports
        const exports = module.exports || module;
        const ioFn = exports?.io || exports?.default;

        if (ioFn && typeof ioFn === "function" && !ioFn.__tv_patched__) {
          const originalIO = ioFn;
          const patchedIO = function(this: any, ...args: any[]): any {
            const socket = originalIO.apply(this, args);
            attachSocketIO(socket);
            return socket;
          };

          Object.setPrototypeOf(patchedIO, originalIO);
          Object.keys(originalIO).forEach(k => {
            try { (patchedIO as any)[k] = originalIO[k]; } catch {/* skip */}
          });
          (patchedIO as any).__tv_patched__ = true;

          if (exports.io) exports.io = patchedIO;
          if (exports.default) exports.default = patchedIO;
          if (module.exports) {
            if (module.exports.io) module.exports.io = patchedIO;
            if (module.exports.default) module.exports.default = patchedIO;
          }
        }
      } catch { /* skip this module */ }
    });
  }

  // Also try direct require as fallback (works if socket.io loads after agent)
  try {
    const sio = optionalRequire("socket.io-client");
    const ioFn = sio?.io || sio?.default;
    if (ioFn && typeof ioFn === "function" && !(ioFn as any).__tv_patched__) {
      const originalIO = ioFn;
      const patchedIO = function(this: any, ...args: any[]): any {
        const socket = originalIO.apply(this, args);
        attachSocketIO(socket);
        return socket;
      };
      Object.setPrototypeOf(patchedIO, originalIO);
      Object.keys(originalIO).forEach(k => {
        try { (patchedIO as any)[k] = originalIO[k]; } catch {/* skip */}
      });
      (patchedIO as any).__tv_patched__ = true;

      if (sio.io) sio.io = patchedIO;
      if (sio.default) sio.default = patchedIO;
    }
  } catch { /* socket.io not installed */ }
} catch { /* socket.io-client patching failed — skip */ }

// ─── attachAxios — for axios.create() instances ───────────────────────────────
// Usage: import { attachAxios } from "./codetraxisAgent";
//        attachAxios(myAxiosInstance);
export function attachAxios(instance: any): void {
  if (!treeViewerBridge || !instance?.interceptors) return;

  const INSTALLED_KEY = "__tv_axios_installed__";
  if (instance[INSTALLED_KEY]) return;
  instance[INSTALLED_KEY] = true;

  try {
    installAxiosCallSiteInstrumentation(treeViewerBridge, { explicit: [instance] });
  } catch { /* ignore */ }

  interface AxiosCapturedMeta {
    id: string;
    start: number;
    method: string;
    url: string;
    requestHeaders?: Record<string, string>;
    requestBody?: unknown;
    pendingCallSiteStack?: string;
  }

  const metaByConfig = new WeakMap<object, AxiosCapturedMeta>();

  const joinUrl = (base?: string, url?: string) => {
    const raw = (() => {
      if (!base) return url || "";
      if (!url)  return base;
      try { return new URL(url, base).toString(); } catch { return `${base}${url}`; }
    })();
    return redactUrl(raw, treeViewerBridge.config?.redaction);
  };

  const normalizeHeaders = (h: unknown): Record<string, string> | undefined => {
    if (!h || typeof h !== "object") return undefined;
    try {
      const sourceObj: Record<string, unknown> =
        typeof (h as { toJSON?: unknown }).toJSON === "function"
          ? ((h as { toJSON: () => Record<string, unknown> }).toJSON() ?? {})
          : (h as Record<string, unknown>);
      const out: Record<string, string> = {};
      const keys = Object.keys(sourceObj);
      const limit = Math.min(keys.length, 50);
      for (let i = 0; i < limit; i++) {
        const k = keys[i];
        const v = sourceObj[k];
        if (v != null && typeof v !== "function") {
          out[k] = String(v).slice(0, 2000);
        }
      }
      return redactHeaders(out, treeViewerBridge.config?.redaction);
    } catch { return undefined; }
  };

  const serializeAxiosData = (data: unknown, profile: "networkRequest" | "networkResponse"): unknown => {
    if (data === undefined) return undefined;
    try {
      return treeViewerBridge.safeSerialize(data, profile);
    } catch {
      return "[unserializable]";
    }
  };

  const isHandledByTransportInterceptor = (cfg: any): boolean => {
    try {
      const g = globalThis as Record<string, any>;
      const rawAdapter = cfg?.adapter ?? instance?.defaults?.adapter;
      const adapter =
        typeof rawAdapter === "function" && rawAdapter.__tv_underlying_adapter__
          ? rawAdapter.__tv_underlying_adapter__
          : rawAdapter;
      if (adapter === undefined || adapter === null) return false;
      const xhrActive =
        typeof XMLHttpRequest !== "undefined" && Boolean(g.__tv_xhr_installed__);
      const fetchActive =
        typeof globalThis.fetch === "function" && Boolean(g.__tv_fetch_installed__);
      if (typeof adapter === "function") {
        const aName = adapter.adapterName || adapter.name;
        if ((aName === "xhrAdapter" || aName === "xhr") && xhrActive) return true;
        if ((aName === "fetchAdapter" || aName === "fetch") && fetchActive) return true;
        return false;
      }
      if (adapter === "fetch") return fetchActive;
      if (adapter === "xhr") return xhrActive;
      if (Array.isArray(adapter)) {
        if (adapter.includes("xhr") && xhrActive) return true;
        if (adapter.includes("fetch") && fetchActive && !xhrActive) return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  instance.interceptors.request.use(
    (config: any) => {
      try {
        if (isHandledByTransportInterceptor(config)) {
          return config;
        }
        const callSiteMode = resolveCallSiteCaptureMode(treeViewerBridge.config);
        const pendingCallSiteStack =
          callSiteMode === "off"
            ? undefined
            : (consumeCallSiteContext() ?? __tv_captureCallSite(treeViewerBridge.config));
        const id     = treeViewerBridge.uid();
        const start  = Date.now();
        const method = String(config?.method || "get").toUpperCase();
        const url    = joinUrl(config?.baseURL, config?.url);
        const requestHeaders = normalizeHeaders(config?.headers);
        const requestBody    = serializeAxiosData(config?.data, "networkRequest");

        if (config && typeof config === "object") {
          metaByConfig.set(config, {
            id,
            start,
            method,
            url,
            requestHeaders,
            requestBody,
            pendingCallSiteStack,
          });
        }

        treeViewerBridge.send({
          id, type: "network", transport: "axios",
          method, url, requestHeaders, requestBody,
          state: "pending", transportState: "pending", httpOutcome: "unknown",
          timestamp: start,
        });
      } catch { /* never break axios request */ }
      return config;
    },
    (error: any) => {
      try {
        if (isHandledByTransportInterceptor(error?.config)) {
          return Promise.reject(error);
        }
        const callSiteMode = resolveCallSiteCaptureMode(treeViewerBridge.config);
        const rawStack =
          callSiteMode === "off"
            ? undefined
            : (consumeCallSiteContext() ?? __tv_captureCallSite(treeViewerBridge.config));
        const callSiteStack =
          rawStack && shouldRetainCallSite(callSiteMode, true)
            ? sanitizeCallSiteStack(rawStack, treeViewerBridge.config)
            : undefined;
        treeViewerBridge.send({
          id: treeViewerBridge.uid(), type: "network", transport: "axios",
          state: "error", transportState: "error", httpOutcome: "unknown",
          timestamp: Date.now(),
          error: treeViewerBridge.safeSerialize(error, "networkResponse"),
          ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
        });
      } catch { /* ignore */ }
      return Promise.reject(error);
    },
  );

  instance.interceptors.response.use(
    (response: any) => {
      try {
        const cfg = response?.config;
        const cached = cfg && typeof cfg === "object" ? metaByConfig.get(cfg) : undefined;
        if (!cached && isHandledByTransportInterceptor(cfg)) {
          return response;
        }
        const id     = cached?.id     ?? treeViewerBridge.uid();
        const start  = cached?.start  ?? Date.now();
        const method = cached?.method ?? String(cfg?.method || "get").toUpperCase();
        const url    = cached?.url    ?? joinUrl(cfg?.baseURL, cfg?.url);
        const requestHeaders = cached ? cached.requestHeaders : normalizeHeaders(cfg?.headers);
        const requestBody    = cached ? cached.requestBody    : serializeAxiosData(cfg?.data, "networkRequest");
        const status = typeof response?.status === "number" ? response.status : undefined;
        const httpOutcome =
          typeof status === "number"
            ? status >= 200 && status < 400
              ? "success"
              : "failure"
            : "unknown";
        const callSiteMode = resolveCallSiteCaptureMode(treeViewerBridge.config);
        const rawStack = cached?.pendingCallSiteStack ?? consumeCallSiteContext();
        const callSiteStack =
          rawStack && shouldRetainCallSite(callSiteMode, httpOutcome === "failure")
            ? sanitizeCallSiteStack(rawStack, treeViewerBridge.config)
            : undefined;

        treeViewerBridge.send({
          id, type: "network", transport: "axios",
          method, url,
          status,
          httpStatus: status,
          requestHeaders,
          requestBody,
          responseHeaders: normalizeHeaders(response?.headers),
          responseBody: serializeAxiosData(response?.data, "networkResponse"),
          state: httpOutcome === "failure" ? "error" : "success",
          transportState: "success",
          httpOutcome,
          duration: Date.now() - start, timestamp: start,
          ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
        });
      } catch { /* never break axios response */ }
      return response;
    },
    (error: any) => {
      try {
        const cfg = error?.config;
        const cached = cfg && typeof cfg === "object" ? metaByConfig.get(cfg) : undefined;
        if (!cached && isHandledByTransportInterceptor(cfg)) {
          return Promise.reject(error);
        }
        const id     = cached?.id     ?? treeViewerBridge.uid();
        const start  = cached?.start  ?? Date.now();
        const method = cached?.method ?? String(cfg?.method || "get").toUpperCase();
        const url    = cached?.url    ?? joinUrl(cfg?.baseURL, cfg?.url);
        const requestHeaders = cached ? cached.requestHeaders : normalizeHeaders(cfg?.headers);
        const requestBody    = cached ? cached.requestBody    : serializeAxiosData(cfg?.data, "networkRequest");
        const status = typeof error?.response?.status === "number" ? error.response.status : undefined;
        const hasHttpResponse = typeof status === "number";
        const callSiteMode = resolveCallSiteCaptureMode(treeViewerBridge.config);
        const rawStack = cached?.pendingCallSiteStack ?? consumeCallSiteContext();
        const callSiteStack =
          rawStack && shouldRetainCallSite(callSiteMode, true)
            ? sanitizeCallSiteStack(rawStack, treeViewerBridge.config)
            : undefined;

        treeViewerBridge.send({
          id, type: "network", transport: "axios",
          method, url,
          status,
          httpStatus: status,
          requestHeaders,
          requestBody,
          responseHeaders: normalizeHeaders(error?.response?.headers),
          responseBody: serializeAxiosData(error?.response?.data, "networkResponse"),
          state: "error",
          transportState: hasHttpResponse ? "success" : error?.code === "ECONNABORTED" ? "error" : "error",
          httpOutcome: hasHttpResponse ? (status >= 200 && status < 400 ? "success" : "failure") : "unknown",
          duration: Date.now() - start, timestamp: start,
          error: treeViewerBridge.safeSerialize(
            { message: error?.message, code: error?.code, name: error?.name },
            "networkResponse",
          ),
          ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
        });
      } catch { /* never break axios error rejection */ }
      return Promise.reject(error);
    },
  );
}

// ─── attachSocketIO — for socket.io-client instances ─────────────────────────
// React Native uses socket.io which doesn't go through globalThis.WebSocket.
// Usage: import { attachSocketIO } from "./codetraxisAgent";
//        attachSocketIO(socket);  // call after getChatSocket() or io()
export function attachSocketIO(socket: any): void {
  if (!treeViewerBridge || !socket) return;

  const INSTALLED_KEY = "__tv_sio_installed__";
  if (socket[INSTALLED_KEY]) return;
  socket[INSTALLED_KEY] = true;

  const url: string = redactUrl(
    socket.io?.uri ?? socket.nsp ?? "socket.io",
    treeViewerBridge.config?.redaction,
  );

  // ── Incoming events ──────────────────────────────────────────────────────
  if (typeof socket.onAny === "function") {
    socket.onAny((event: string, ...args: unknown[]) => {
      try {
        const payload = treeViewerBridge.safeSerialize(
          { event, data: args.length === 1 ? args[0] : args },
          "socketIO",
        );
        treeViewerBridge.send({
          id: treeViewerBridge.uid(),
          type: "network",
          transport: "websocket",
          url,
          method: "MESSAGE",
          responseBody: payload,
          state: "success",
          timestamp: Date.now(),
        });
      } catch { /* never break socket.io listener */ }
    });
  }

  // ── Outgoing events ──────────────────────────────────────────────────────
  if (typeof socket.emit === "function") {
    const origEmit = socket.emit;
    socket.emit = function(this: any, event: string, ...args: unknown[]) {
      try {
        if (!["ping", "pong"].includes(event)) {
          const payload = treeViewerBridge.safeSerialize(
            { event, data: args.length <= 1 ? args[0] : args },
            "socketIO",
          );
          treeViewerBridge.send({
            id: treeViewerBridge.uid(),
            type: "network",
            transport: "websocket",
            url,
            method: "SEND",
            requestBody: payload,
            state: "success",
            timestamp: Date.now(),
          });
        }
      } catch { /* never break socket.io emit */ }
      return origEmit.apply(this, [event, ...args]);
    };
  }
}

export {};
