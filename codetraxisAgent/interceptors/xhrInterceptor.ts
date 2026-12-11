/* eslint-disable no-undef */
/**
 * codetraxis agent — XHR interceptor.
 * Patches XMLHttpRequest.prototype so existing references (e.g. axios
 * internals captured at import time) are also intercepted.
 * Works in browser and React Native (which ships its own XHR polyfill).
 */
// Keep imports below to preserve ESLint directive above
import type { TreeViewerBridge } from "../shared";
import {
  parseRequestBody,
  isSystemUrl,
  redactUrl,
  redactHeaders,
  redactStringValue,
  sanitizeCallSiteStack,
  resolveCallSiteCaptureMode,
  shouldRetainCallSite,
  consumeCallSiteContext,
  __tv_captureCallSite,
  getRuntimeMeta,
} from "../shared";

const INSTALLED_KEY = "__tv_xhr_installed__";

function isTextContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct.includes("text/") ||
    ct.includes("application/json") ||
    ct.includes("application/xml") ||
    ct.includes("application/javascript") ||
    ct.includes("+json") ||
    ct.includes("+xml")
  );
}

export function setupXhrInterceptor(bridge: TreeViewerBridge): void {
  if (typeof XMLHttpRequest === "undefined") return;
  const g = globalThis as Record<string, any>;
  if (g[INSTALLED_KEY]) return;
  g[INSTALLED_KEY] = true;

  try {
    const proto = XMLHttpRequest.prototype;

    const _origOpen = proto.open;
    proto.open = function(this: XMLHttpRequest, method: string, url: string, ...rest: unknown[]) {
      try {
        (this as any).__tv_method     = String(method).toUpperCase();
        (this as any).__tv_url        = String(url);
        (this as any).__tv_reqHeaders = undefined;
      } catch { /* ignore */ }
      return (_origOpen as Function).apply(this, [method, url, ...rest]);
    };

    const _origSetHeader = proto.setRequestHeader;
    proto.setRequestHeader = function(this: XMLHttpRequest, name: string, value: string) {
      try {
        if (!(this as any).__tv_reqHeaders) (this as any).__tv_reqHeaders = {} as Record<string, string>;
        (this as any).__tv_reqHeaders[name] = value;
      } catch { /* ignore */ }
      return _origSetHeader.apply(this, [name, value]);
    };

    const _origSend = proto.send;
    proto.send = function(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      let url = "";
      try { url = (this as any).__tv_url ?? ""; } catch { url = ""; }

      // Skip framework/dev-server system traffic (HMR, static chunks, ...).
      if (isSystemUrl(url)) return _origSend.apply(this, [body]);

      let id = "";
      let method = "GET";
      let safeUrl = url;
      let reqHeaders: Record<string, string> | undefined;
      let start = 0;
      let requestBody: unknown;
      // Synchronous bounded call-site capture at send() entry.
      // Prefer the application-level stack handed over by the Axios `_request` instrumentation
      // (consumed once, only valid inside the synchronous adapter call); otherwise capture here.
      const callSiteMode = resolveCallSiteCaptureMode(bridge.config);
      let pendingCallSiteStack: string | undefined =
        consumeCallSiteContext() ?? __tv_captureCallSite(bridge.config);
      // Listeners are scoped to THIS send() so reused XHR objects never replay a previous request.
      const attached: Array<[string, () => void]> = [];
      const detachAll = () => {
        for (const [t, h] of attached) {
          try { this.removeEventListener(t, h); } catch { /* ignore */ }
        }
        attached.length = 0;
      };
      const once = (type: string, fn: () => void) => {
        const handler = () => {
          detachAll();
          fn();
        };
        attached.push([type, handler]);
        this.addEventListener(type, handler);
      };
      const retained = (failed: boolean): string | undefined => {
        const raw = pendingCallSiteStack;
        pendingCallSiteStack = undefined;
        if (!raw || !shouldRetainCallSite(callSiteMode, failed)) return undefined;
        return sanitizeCallSiteStack(raw, bridge.config);
      };

      try {
        const redaction = bridge.config?.redaction;
        id         = bridge.uid();
        method     = (this as any).__tv_method ?? "GET";
        safeUrl    = redactUrl(url, redaction);
        reqHeaders = redactHeaders(
          (this as any).__tv_reqHeaders as Record<string, string> | undefined,
          redaction,
        );
        start      = Date.now();

        if (body != null) {
          try {
            requestBody = bridge.safeSerialize(
              parseRequestBody(body, bridge.config.maxBodyChars, bridge.config),
              "networkRequest",
            );
          } catch { requestBody = "[unserializable-body]"; }
        }

        bridge.send({
          id, type: "network", transport: "xhr", method, url: safeUrl,
          requestBody, requestHeaders: reqHeaders,
          state: "pending", transportState: "pending", httpOutcome: "unknown",
          timestamp: start,
        });

        once("load", () => {
          try {
            let responseBody: unknown;
            const respType = this.responseType || "";
            const contentType = this.getResponseHeader("content-type") || "";

            if (respType === "arraybuffer") {
              const len = this.response && typeof this.response.byteLength === "number"
                ? this.response.byteLength
                : 0;
              responseBody = `[binary: ArrayBuffer ${len} bytes]`;
            } else if (respType === "blob") {
              const size = this.response && typeof this.response.size === "number"
                ? this.response.size
                : 0;
              responseBody = `[binary: Blob ${size} bytes]`;
            } else if (respType === "json") {
              responseBody = bridge.safeSerialize(this.response, "networkResponse");
            } else if (respType === "" || respType === "text") {
              if (isTextContentType(contentType)) {
                try {
                  const text = this.responseText;
                  responseBody = typeof text === "string"
                    ? redactStringValue(bridge.truncate(text, bridge.config.maxBodyChars), redaction)
                    : "[unavailable]";
                } catch {
                  responseBody = "[unavailable: responseText error]";
                }
              } else {
                responseBody = `[binary: ${contentType || "unknown"}]`;
              }
            } else {
              responseBody = `[unsupported responseType: ${respType}]`;
            }

            let responseHeaders: Record<string, string> | undefined;
            try {
              const raw = this.getAllResponseHeaders();
              if (raw) {
                const rawHeaders: Record<string, string> = {};
                raw.trim().split(/\r?\n/).forEach(line => {
                  const idx = line.indexOf(": ");
                  if (idx > 0) rawHeaders[line.slice(0, idx).toLowerCase()] = line.slice(idx + 2);
                });
                responseHeaders = redactHeaders(rawHeaders, redaction);
              }
            } catch { /* ignore */ }

            const hasHttpStatus = typeof this.status === "number" && this.status > 0;
            const httpOk = hasHttpStatus && this.status >= 200 && this.status < 400;
            const callSiteStack = retained(!httpOk);
            bridge.send({
              id, type: "network", transport: "xhr", method, url: safeUrl,
              status: this.status,
              httpStatus: hasHttpStatus ? this.status : undefined,
              requestBody, requestHeaders: reqHeaders,
              responseBody, responseHeaders,
              state: httpOk ? "success" : "error",
              transportState: hasHttpStatus ? "success" : "error",
              httpOutcome: hasHttpStatus ? (httpOk ? "success" : "failure") : "unknown",
              duration: Date.now() - start, timestamp: start,
              ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
            });
          } catch { /* never break application load handler */ }
        });

        once("error", () => {
          try {
            const callSiteStack = retained(true);
            bridge.send({
              id, type: "network", transport: "xhr", method, url: safeUrl,
              requestBody, requestHeaders: reqHeaders,
              state: "error", transportState: "error", httpOutcome: "unknown",
              duration: Date.now() - start, timestamp: start,
              ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
            });
          } catch { /* never break application error handler */ }
        });

        once("timeout", () => {
          try {
            const callSiteStack = retained(true);
            bridge.send({
              id, type: "network", transport: "xhr", method, url: safeUrl,
              requestBody, requestHeaders: reqHeaders,
              state: "error", transportState: "error", httpOutcome: "unknown",
              error: { name: "TimeoutError", message: "XHR request timed out" },
              duration: Date.now() - start, timestamp: start,
              ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
            });
          } catch { /* never break application timeout handler */ }
        });

        once("abort", () => {
          try {
            const callSiteStack = retained(true);
            bridge.send({
              id, type: "network", transport: "xhr", method, url: safeUrl,
              requestBody, requestHeaders: reqHeaders,
              state: "error", transportState: "aborted", httpOutcome: "unknown",
              error: { name: "AbortError", message: "XHR request aborted" },
              duration: Date.now() - start, timestamp: start,
              ...(callSiteStack ? { callSiteStack, runtimeMeta: getRuntimeMeta() } : {}),
            });
          } catch { /* never break application abort handler */ }
        });
      } catch { /* never break original XHR send */ }

      try {
        return _origSend.apply(this, [body]);
      } catch (err) {
        // send() itself threw (e.g. InvalidStateError): no terminal event will fire for this attempt.
        detachAll();
        pendingCallSiteStack = undefined;
        throw err;
      }
    };
  } catch { /* not available */ }
}
