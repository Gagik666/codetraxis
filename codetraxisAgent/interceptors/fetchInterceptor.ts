/* eslint-disable no-undef */
/**
 * codetraxis agent — fetch interceptor.
 * Uses bounded ReadableStream capture on response.clone() so the application's
 * Response is never consumed, delayed, or buffered unboundedly.
 */
// Keep imports below to preserve ESLint directive above
import type { TreeViewerBridge } from "../shared";
import {
  parseRequestBody,
  isSystemUrl,
  redactUrl,
  redactHeaders,
  redactStringValue,
} from "../shared";

const INSTALLED_KEY = "__tv_fetch_installed__";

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

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const result: Record<string, string> = {};
  try {
    if (headers instanceof Headers) {
      headers.forEach((v, k) => { result[k] = v; });
    } else if (Array.isArray(headers)) {
      (headers as [string, string][]).forEach(([k, v]) => { result[k] = v; });
    } else {
      Object.assign(result, headers as Record<string, string>);
    }
    return result;
  } catch { return undefined; }
}

function decodeUtf8Chunks(chunks: Uint8Array[]): string {
  if (typeof TextDecoder !== "undefined") {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let out = "";
    for (let i = 0; i < chunks.length; i++) {
      out += decoder.decode(chunks[i], { stream: i < chunks.length - 1 });
    }
    out += decoder.decode();
    return out;
  }
  // Minimal ASCII/Latin1 fallback if TextDecoder is absent
  let out = "";
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      out += String.fromCharCode(chunk[i]);
    }
  }
  return out;
}

async function readBoundedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  maxChars: number,
): Promise<string> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
      if (totalBytes >= maxBytes) {
        truncated = true;
        break;
      }
    }

    if (truncated) {
      try { await reader.cancel(); } catch { /* ignore cancel error */ }
    }

    let text = decodeUtf8Chunks(chunks);
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    return truncated ? `${text}…[truncated]` : text;
  } catch {
    try { await reader?.cancel(); } catch { /* ignore */ }
    return "[stream read error]";
  } finally {
    try { reader?.releaseLock(); } catch { /* ignore */ }
  }
}

export function setupFetchInterceptor(bridge: TreeViewerBridge): void {
  const g = globalThis as Record<string, any>;
  if (g[INSTALLED_KEY]) return;
  g[INSTALLED_KEY] = true;

  const originalFetch =
    typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : null;
  if (!originalFetch) return;

  globalThis.fetch = async function tvFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let url = "";
    try {
      url =
        typeof input === "string" ? input
        : input instanceof URL   ? input.href
        : (input as Request)?.url ?? "";
    } catch { url = ""; }

    // Skip framework/dev-server system traffic (HMR, static chunks, ...).
    if (isSystemUrl(url)) return originalFetch(input, init);

    let id = "";
    let method = "GET";
    let start = 0;
    let safeUrl = url;
    let requestHeaders: Record<string, string> | undefined;
    let requestBody: unknown;

    try {
      const redaction = bridge.config?.redaction;
      method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      id = bridge.uid();
      start = Date.now();
      safeUrl = redactUrl(url, redaction);
      requestHeaders = redactHeaders(
        normalizeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
        redaction,
      );

      const rawBody = init?.body;
      if (rawBody != null) {
        try {
          requestBody = bridge.safeSerialize(
            parseRequestBody(rawBody, bridge.config.maxBodyChars, bridge.config),
            "networkRequest",
          );
        } catch { requestBody = "[unserializable-body]"; }
      }

      bridge.send({
        id, type: "network", transport: "fetch", method, url: safeUrl,
        requestHeaders, requestBody, state: "pending", timestamp: start,
      });
    } catch { /* never break original fetch */ }

    let response: Response;
    try {
      response = await originalFetch(input, init);
    } catch (error) {
      try {
        if (id) {
          bridge.send({
            id, type: "network", transport: "fetch", method, url: safeUrl,
            requestHeaders, requestBody, state: "error",
            duration: Date.now() - start, timestamp: start,
            error: bridge.safeSerialize(error, "networkResponse"),
          });
        }
      } catch { /* ignore */ }
      throw error;
    }

    // Capture response asynchronously without delaying application's Response
    try {
      if (id) {
        const redaction = bridge.config?.redaction;
        const duration = Date.now() - start;
        let responseHeaders: Record<string, string> | undefined;
        try {
          const rawHeaders: Record<string, string> = {};
          response.headers.forEach((v, k) => { rawHeaders[k] = v; });
          responseHeaders = redactHeaders(rawHeaders, redaction);
        } catch { /* ignore */ }

        const contentType = response.headers?.get("content-type") || "";
        const baseEvent = {
          id, type: "network", transport: "fetch", method, url: safeUrl,
          status: response.status, requestHeaders, requestBody,
          responseHeaders,
          state: response.ok ? "success" : "error",
          duration, timestamp: start,
        };

        if (!isTextContentType(contentType)) {
          bridge.send({ ...baseEvent, responseBody: `[binary: ${contentType || "unknown"}]` });
        } else {
          let cloned: Response | null = null;
          try {
            if (typeof response.clone === "function") {
              cloned = response.clone();
            }
          } catch { cloned = null; }

          if (!cloned) {
            bridge.send({ ...baseEvent, responseBody: "[unavailable: bounded stream capture unsupported]" });
          } else if (cloned.body === null) {
            bridge.send({ ...baseEvent, responseBody: "" });
          } else if (typeof cloned.body?.getReader === "function") {
            void readBoundedStream(
              cloned.body,
              bridge.config.maxBodyBytes,
              bridge.config.maxBodyChars,
            ).then((rawResponseBody) => {
              try {
                const responseBody = redactStringValue(rawResponseBody, redaction);
                bridge.send({ ...baseEvent, responseBody });
              } catch { /* ignore */ }
            });
          } else {
            // Runtime does not support ReadableStream.getReader() (e.g. React Native/Hermes):
            // Never fall back to unbounded clone().text().
            bridge.send({ ...baseEvent, responseBody: "[unavailable: bounded stream capture unsupported]" });
          }
        }
      }
    } catch { /* never break application response */ }

    return response;
  };
}
