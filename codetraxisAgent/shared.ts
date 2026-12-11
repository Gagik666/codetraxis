/* eslint-disable no-undef */
/**
 * codetraxis debug agent — shared bridge, bounded serialization, and queue.
 * __PORT__ is replaced at install time with the actual server port.
 * __PROJECT_ID__ is replaced at install time with the server's unique project ID.
 */

export type TreeViewerEvent = Record<string, unknown>;

export type CaptureProfile =
  | "console"
  | "networkRequest"
  | "networkResponse"
  | "socketIO";

export interface SerializationBudget {
  maxDepth: number;
  maxNodes: number;
  maxKeys: number;
  maxArrayItems: number;
  maxStringChars: number;
  maxBytes: number;
}

export interface BatchConfig {
  flushIntervalMs: number;
  maxEvents: number;
  maxBytes: number;
}

export interface RedactionConfig {
  enabled: boolean;
  redactKeys: string[];
  allowKeys: string[];
  redactQueryParams: string[];
  redactPatterns: boolean;
  replacement: string;
}

export interface CaptureConfig {
  profiles: Record<CaptureProfile, SerializationBudget>;
  maxEventBytes: number;
  maxBodyChars: number;
  maxBodyBytes: number;
  batch: BatchConfig;
  queue: {
    maxEvents: number;
    maxBytes: number;
  };
  redaction: RedactionConfig;
  /** @deprecated Network instrumentation always captures bounded request call sites. */
  captureCallSiteStack?: boolean;
  /** @deprecated Retained for configuration compatibility; the effective mode is always "all". */
  captureCallSiteStackMode?: CallSiteCaptureMode;
}

export type CallSiteCaptureMode = "off" | "failures" | "all";

export const REDACTED_VALUE = "[REDACTED]";

export const DEFAULT_REDACT_KEYS: string[] = [
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "xapikey",
  "xauthtoken",
  "xcsrftoken",
  "xsrftoken",
  "xsessionid",
  "xaccesskey",
  "xsecretkey",
  "xsignature",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "clientsecret",
  "appsecret",
  "apisecret",
  "privatekey",
  "signingkey",
  "encryptionkey",
  "masterkey",
  "webhooksecret",
  "pin",
  "cvv",
  "cvc",
  "ssn",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "csrftoken",
  "xsrftoken",
  "oauthtoken",
  "oauth",
  "jwt",
  "apikey",
  "secretkey",
  "accesskey",
  "sessionid",
  "sid",
  "authkey",
  "sessionkey",
];

export const DEFAULT_ALLOW_KEYS: string[] = [
  "tokencount",
  "maxtokens",
  "prompttokens",
  "completiontokens",
  "totaltokens",
  "inputtokens",
  "outputtokens",
  "cachedtokens",
  "tokenizer",
  "cookieenabled",
  "keycode",
  "key",
  "primarykey",
  "sortkey",
  "cachekey",
  "publickey",
  "hasauth",
  "isauthenticated",
  "tokenlimit",
  "tokenbudget",
];

export const DEFAULT_REDACT_QUERY_PARAMS: string[] = [
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "apikey",
  "secret",
  "clientsecret",
  "password",
  "passwd",
  "pwd",
  "privatekey",
  "signature",
  "sig",
  "xamzsecuritytoken",
  "xamzsignature",
  "sessionid",
  "sid",
  "jwt",
];

/**
 * Centralized capture budgets.
 * - maxBodyChars = 50000 preserves existing text/JSON truncation compatibility.
 * - maxBodyBytes = 50000 bounds streaming UTF-8 reads in Fetch.
 * - Console / SocketIO / Network budgets prevent exponential object blowup.
 * - Batching: 20 ms flush window, up to 50 events or 256 KB per frame.
 * - Queue caps both event count (200) and total retained UTF-8 bytes (2 MB).
 * - Redaction is enabled by default across all outgoing captured events.
 */
export const DEFAULT_CAPTURE_CONFIG: CaptureConfig = {
  profiles: {
    console: {
      maxDepth: 4,
      maxNodes: 250,
      maxKeys: 30,
      maxArrayItems: 50,
      maxStringChars: 4000,
      maxBytes: 32 * 1024,
    },
    networkRequest: {
      maxDepth: 4,
      maxNodes: 250,
      maxKeys: 40,
      maxArrayItems: 50,
      maxStringChars: 8000,
      maxBytes: 64 * 1024,
    },
    networkResponse: {
      maxDepth: 4,
      maxNodes: 300,
      maxKeys: 50,
      maxArrayItems: 100,
      maxStringChars: 50000,
      maxBytes: 96 * 1024,
    },
    socketIO: {
      maxDepth: 4,
      maxNodes: 250,
      maxKeys: 40,
      maxArrayItems: 50,
      maxStringChars: 4000,
      maxBytes: 64 * 1024,
    },
  },
  maxEventBytes: 128 * 1024,
  maxBodyChars: 50000,
  maxBodyBytes: 50000,
  batch: {
    flushIntervalMs: 20,
    maxEvents: 50,
    maxBytes: 256 * 1024,
  },
  queue: {
    maxEvents: 200,
    maxBytes: 2 * 1024 * 1024,
  },
  redaction: {
    enabled: true,
    redactKeys: DEFAULT_REDACT_KEYS,
    allowKeys: DEFAULT_ALLOW_KEYS,
    redactQueryParams: DEFAULT_REDACT_QUERY_PARAMS,
    redactPatterns: true,
    replacement: REDACTED_VALUE,
  },
  captureCallSiteStack: true,
  captureCallSiteStackMode: "all",
};

export interface QueueStats {
  queuedEvents: number;
  queuedBytes: number;
  droppedEvents: number;
  droppedBytes: number;
  droppedBySource: Record<string, number>;
}

export interface TreeViewerBridge {
  send: (event: TreeViewerEvent) => void;
  flush: () => void;
  dispose: () => void;
  uid: () => string;
  safeSerialize: (value: unknown, profile?: CaptureProfile | SerializationBudget) => unknown;
  truncate: (value: string, max?: number) => string;
  config: CaptureConfig;
  getQueueStats: () => QueueStats;
  isBatchingEnabled: () => boolean;
  isWeb: boolean;
  /** Registers a listener invoked when the server pushes a new call-site capture mode. */
  onCaptureModeChange: (listener: (mode: CallSiteCaptureMode) => void) => void;
}

const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

export function estimateByteLength(str: string): number {
  if (textEncoder) {
    try {
      return textEncoder.encode(str).length;
    } catch { /* fallback below */ }
  }
  return str.length * 2;
}

function resolveBudget(
  profileOrBudget?: CaptureProfile | SerializationBudget,
  config: CaptureConfig = DEFAULT_CAPTURE_CONFIG,
): SerializationBudget {
  if (!profileOrBudget) return config.profiles.console;
  if (typeof profileOrBudget === "string") {
    return config.profiles[profileOrBudget] ?? config.profiles.console;
  }
  return profileOrBudget;
}

function truncateString(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
}

function getBinaryTag(value: unknown): string | null {
  if (typeof ArrayBuffer !== "undefined") {
    if (value instanceof ArrayBuffer) {
      return `[binary: ArrayBuffer ${value.byteLength} bytes]`;
    }
    if (ArrayBuffer.isView(value)) {
      const name = value.constructor?.name || "TypedArray";
      return `[binary: ${name} ${value.byteLength} bytes]`;
    }
  }
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
    return `[binary: SharedArrayBuffer ${value.byteLength} bytes]`;
  }
  if (typeof File !== "undefined" && value instanceof File) {
    return `[File: ${value.name} | ${value.type || "application/octet-stream"} | ${value.size} bytes]`;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return `[Blob: ${value.type || "application/octet-stream"} | ${value.size} bytes]`;
  }
  return null;
}

const PROTECTED_MARKER_RE =
  /^(\[REDACTED\]|\[circular\]|\[Invalid Date\]|\[unserializable[^\]]*\]|\[unavailable[^\]]*\]|\[truncated[^\]]*\]|\[binary:[^\]]*\]|\[File:[^\]]*\]|\[Blob:[^\]]*\]|\[Function[^\]]*\]|\[Symbol[^\]]*\]|\[BigInt:[^\]]*\]|\[unsupported[^\]]*\]|\[stream read error\])$/;

const TRUNCATED_SUFFIX = "…[truncated]";

function splitKeyWords(key: string): string[] {
  if (!key) return [];
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function compactKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getRedactionConfig(configOrRedaction?: CaptureConfig | RedactionConfig): RedactionConfig {
  if (!configOrRedaction) return DEFAULT_CAPTURE_CONFIG.redaction;
  if ("enabled" in configOrRedaction) return configOrRedaction;
  return configOrRedaction.redaction ?? DEFAULT_CAPTURE_CONFIG.redaction;
}

/**
 * Determines whether a key / parameter name represents sensitive credentials/PII.
 * Uses word-boundary camelCase/snake/kebab splitting to prevent false positives
 * such as `tokenCount`, `maxTokens`, `keyCode`, `primaryKey`, or `cookieEnabled`.
 */
export function isSensitiveKey(
  key: string,
  redaction: RedactionConfig = DEFAULT_CAPTURE_CONFIG.redaction,
): boolean {
  if (!redaction.enabled || !key) return false;

  const compact = compactKey(key);
  if (!compact) return false;

  const allow = redaction.allowKeys ?? DEFAULT_ALLOW_KEYS;
  for (let i = 0; i < allow.length; i++) {
    if (compactKey(allow[i]) === compact) return false;
  }

  const exactKeys = redaction.redactKeys ?? DEFAULT_REDACT_KEYS;
  for (let i = 0; i < exactKeys.length; i++) {
    if (compactKey(exactKeys[i]) === compact) return true;
  }

  const words = splitKeyWords(key);
  if (words.length === 0) return false;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (
      w === "password" ||
      w === "passwd" ||
      w === "passphrase" ||
      w === "secret" ||
      w === "authorization" ||
      w === "jwt" ||
      w === "cvv" ||
      w === "cvc" ||
      w === "ssn"
    ) {
      return true;
    }
    if (w === "cookie" || w === "cookies") {
      const next = words[i + 1];
      if (next !== "enabled" && next !== "consent" && next !== "banner" && next !== "count") {
        return true;
      }
    }
  }

  const last = words[words.length - 1];
  if (last === "token") {
    return true;
  }

  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i];
    const b = words[i + 1];
    if (
      (a === "api" && b === "key") ||
      (a === "access" && b === "key") ||
      (a === "secret" && b === "key") ||
      (a === "private" && b === "key") ||
      (a === "signing" && b === "key") ||
      (a === "encryption" && b === "key") ||
      (a === "master" && b === "key") ||
      (a === "auth" && b === "key") ||
      (a === "session" && b === "key") ||
      (a === "session" && b === "id")
    ) {
      return true;
    }
  }

  return false;
}

function scrubStringCore(text: string, redaction: RedactionConfig): string {
  const replacement = redaction.replacement || REDACTED_VALUE;
  let out = text;

  if (redaction.redactPatterns !== false) {
    // 1. PEM private keys
    out = out.replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      replacement,
    );

    // 2. Authorization / Cookie headers inside free-form logs
    out = out.replace(
      /\b(Authorization|Proxy-Authorization|Set-Cookie|Cookie)\s*:\s*([^\r\n]+)/gi,
      `$1: ${replacement}`,
    );

    // 3. HTTP auth schemes (Bearer / Basic / Digest / long Token)
    out = out.replace(
      /\b(Bearer|Basic|Digest)\s+([A-Za-z0-9\-._~+/]+=*)/gi,
      `$1 ${replacement}`,
    );
    out = out.replace(
      /\b(Token)\s+([A-Za-z0-9\-._~+/=]{12,})/gi,
      `$1 ${replacement}`,
    );

    // 4. JWTs (header.payload.signature)
    out = out.replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      replacement,
    );

    // 5. High-confidence API / cloud / VCS tokens
    out = out.replace(
      /\b(?:sk_(?:live|test|proj)_[A-Za-z0-9_-]{12,}|rk_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
      replacement,
    );

    // 6. Query-like or key=value credential pairs inside strings
    out = out.replace(
      /([?&;,\s]|^)([A-Za-z_][A-Za-z0-9_.-]{1,40})=([^&#\s"';,]+)/g,
      (full, prefix: string, key: string) =>
        isSensitiveKey(key, redaction) ? `${prefix}${key}=${replacement}` : full,
    );
  }

  // 7. JSON-encoded string or truncated JSON fragments containing sensitive keys
  out = out.replace(
    /"([^"\\]{1,64})"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false)/g,
    (full, key: string, sep: string, rawVal: string) => {
      if (!isSensitiveKey(key, redaction)) return full;
      if (rawVal === "null") return full;
      return `"${key}"${sep}${JSON.stringify(replacement)}`;
    },
  );

  return out;
}

/**
 * Redacts high-confidence secrets inside arbitrary strings while preserving
 * agent status placeholders (`[truncated:*]`, `[binary:*]`, `[unavailable]`, etc.).
 */
export function redactStringValue(
  value: string,
  redaction: RedactionConfig = DEFAULT_CAPTURE_CONFIG.redaction,
): string {
  if (!redaction.enabled || !value) return value;
  if (PROTECTED_MARKER_RE.test(value)) return value;

  if (value.endsWith(TRUNCATED_SUFFIX)) {
    const core = value.slice(0, -TRUNCATED_SUFFIX.length);
    return `${scrubStringCore(core, redaction)}${TRUNCATED_SUFFIX}`;
  }
  return scrubStringCore(value, redaction);
}

/**
 * Redacts credentials inside URLs (userinfo passwords and sensitive query params)
 * while preserving non-sensitive query params, hash fragments, and relative URLs.
 */
export function redactUrl(
  rawUrl: string,
  redaction: RedactionConfig = DEFAULT_CAPTURE_CONFIG.redaction,
): string {
  if (!redaction.enabled || !rawUrl || typeof rawUrl !== "string") return rawUrl;
  const replacement = redaction.replacement || REDACTED_VALUE;

  try {
    // Scrub userinfo password if present (scheme://user:pass@host...)
    let url = rawUrl.replace(
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@:?#]+):([^/@?#]+)@/,
      `$1:${replacement}@`,
    );

    const hashIdx = url.indexOf("#");
    const hashPart = hashIdx >= 0 ? url.slice(hashIdx) : "";
    const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;

    const qIdx = beforeHash.indexOf("?");
    if (qIdx < 0) {
      return redactStringValue(url, redaction);
    }

    const base = beforeHash.slice(0, qIdx);
    const query = beforeHash.slice(qIdx + 1);
    if (!query) return url;

    const extraParams = redaction.redactQueryParams ?? DEFAULT_REDACT_QUERY_PARAMS;
    const isParamSensitive = (paramName: string): boolean => {
      if (isSensitiveKey(paramName, redaction)) return true;
      const c = compactKey(paramName);
      for (let i = 0; i < extraParams.length; i++) {
        if (compactKey(extraParams[i]) === c) return true;
      }
      return false;
    };

    const parts = query.split("&");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const rawKey = part.slice(0, eq);
      let decodedKey = rawKey;
      try { decodedKey = decodeURIComponent(rawKey); } catch { /* keep raw */ }
      if (isParamSensitive(decodedKey)) {
        parts[i] = `${rawKey}=${replacement}`;
      } else {
        const rawVal = part.slice(eq + 1);
        parts[i] = `${rawKey}=${redactStringValue(rawVal, redaction)}`;
      }
    }

    url = `${base}?${parts.join("&")}${hashPart}`;
    return url;
  } catch {
    return rawUrl;
  }
}

/**
 * Returns a redacted shallow clone of HTTP headers without mutating the input object.
 */
export function redactHeaders(
  headers: Record<string, string> | undefined,
  redaction: RedactionConfig = DEFAULT_CAPTURE_CONFIG.redaction,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") return headers;
  if (!redaction.enabled) {
    return { ...headers };
  }
  const replacement = redaction.replacement || REDACTED_VALUE;
  const out: Record<string, string> = {};
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = headers[k];
    if (v === undefined || v === null) continue;
    if (isSensitiveKey(k, redaction)) {
      out[k] = replacement;
    } else {
      out[k] = redactStringValue(String(v), redaction);
    }
  }
  return out;
}

function redactSerializedValue(
  value: unknown,
  redaction: RedactionConfig,
  ancestors: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (!redaction.enabled) return value;
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactStringValue(value, redaction);
  if (typeof value !== "object") return value;
  if (depth > 8) return value;

  const obj = value;
  if (ancestors.has(obj)) return "[circular]";
  ancestors.add(obj);

  const replacement = redaction.replacement || REDACTED_VALUE;

  try {
    if (Array.isArray(obj)) {
      const out = new Array(obj.length);
      for (let i = 0; i < obj.length; i++) {
        out[i] = redactSerializedValue(obj[i], redaction, ancestors, depth + 1);
      }
      return out;
    }

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return "[unserializable:proxy-keys]";
    }

    const rec = obj as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    // Special-case Map-shaped serializer output `{ __type: "Map", entries: [[k, v], ...] }`
    if (rec.__type === "Map" && Array.isArray(rec.entries)) {
      const nextEntries = rec.entries.map((pair) => {
        if (!Array.isArray(pair) || pair.length < 2) {
          return redactSerializedValue(pair, redaction, ancestors, depth + 1);
        }
        const [mk, mv] = pair;
        const rk = redactSerializedValue(mk, redaction, ancestors, depth + 1);
        if (typeof mk === "string" && isSensitiveKey(mk, redaction) && mv != null) {
          return [rk, replacement];
        }
        return [rk, redactSerializedValue(mv, redaction, ancestors, depth + 1)];
      });
      return { ...rec, entries: nextEntries };
    }

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      let val: unknown;
      try {
        val = rec[k];
      } catch {
        out[k] = "[unserializable:getter]";
        continue;
      }

      if (isSensitiveKey(k, redaction)) {
        if (val === null || val === undefined) {
          out[k] = val;
        } else {
          out[k] = replacement;
        }
        continue;
      }

      if (k.toLowerCase() === "credentials") {
        if (val === "include" || val === "same-origin" || val === "omit" || val == null) {
          out[k] = val;
        } else if (typeof val === "object") {
          out[k] = redactSerializedValue(val, redaction, ancestors, depth + 1);
        } else {
          out[k] = replacement;
        }
        continue;
      }

      out[k] = redactSerializedValue(val, redaction, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

const STRUCTURAL_EVENT_KEYS = new Set([
  "id",
  "type",
  "subtype",
  "streamId",
  "sequence",
  "timestamp",
  "transport",
  "transportState",
  "httpStatus",
  "httpOutcome",
  "isFatal",
  "method",
  "level",
  "status",
  "duration",
  "kind",
]);

/**
 * Centralized event-level redaction gate invoked immediately before serialization/queue/WS send.
 * Never mutates the input object.
 */
export function redactEvent(
  event: TreeViewerEvent,
  config: CaptureConfig = DEFAULT_CAPTURE_CONFIG,
): TreeViewerEvent {
  const redaction = getRedactionConfig(config);
  if (!redaction.enabled || !event || typeof event !== "object") {
    return event;
  }

  const out: TreeViewerEvent = {};
  const keys = Object.keys(event);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = event[k];

    if (STRUCTURAL_EVENT_KEYS.has(k)) {
      out[k] = v;
      continue;
    }

    if (k === "state" && (v === "pending" || v === "success" || v === "error")) {
      out[k] = v;
      continue;
    }

    if (k === "url" && typeof v === "string") {
      out[k] = redactUrl(v, redaction);
      continue;
    }

    if (
      (k === "requestHeaders" || k === "responseHeaders") &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      out[k] = redactHeaders(v as Record<string, string>, redaction);
      continue;
    }

    if (isSensitiveKey(k, redaction) && v != null) {
      out[k] = redaction.replacement || REDACTED_VALUE;
      continue;
    }

    out[k] = redactSerializedValue(v, redaction);
  }
  return out;
}

/**
 * Bounded, cycle-safe serializer with integrated sensitive data redaction.
 * - Uses a single active-ancestor WeakSet per top-level call (add on enter, delete on exit),
 *   so repeated non-circular references serialize normally while true cycles are caught.
 * - Enforces maxDepth, maxNodes, maxKeys, maxArrayItems, maxStringChars, and maxBytes.
 * - Never invokes user toJSON() methods, mutates inputs, or leaks sensitive values.
 */
export function safeSerializeValue(
  value: unknown,
  profileOrBudget?: CaptureProfile | SerializationBudget,
  config: CaptureConfig = DEFAULT_CAPTURE_CONFIG,
): unknown {
  const budget = resolveBudget(profileOrBudget, config);
  const redaction = getRedactionConfig(config);
  const replacement = redaction.replacement || REDACTED_VALUE;
  const ancestors = new WeakSet<object>();
  const ctx = { nodes: 0, bytes: 0 };

  const addBytes = (n: number): boolean => {
    ctx.bytes += n;
    return ctx.bytes <= budget.maxBytes;
  };

  const walk = (val: unknown, depth: number): unknown => {
    try {
      if (ctx.nodes >= budget.maxNodes) return "[truncated:node-limit]";
      if (ctx.bytes >= budget.maxBytes) return "[truncated:size-limit]";
      ctx.nodes++;

      if (val === null || val === undefined) {
        addBytes(4);
        return val;
      }

      const t = typeof val;
      if (t === "string") {
        const rawStr = val as string;
        const pre =
          rawStr.length > budget.maxStringChars + 2048
            ? rawStr.slice(0, budget.maxStringChars + 2048)
            : rawStr;
        const scrubbed = redactStringValue(pre, redaction);
        const s =
          rawStr.length > budget.maxStringChars
            ? truncateString(scrubbed, budget.maxStringChars)
            : scrubbed;
        addBytes(s.length + 2);
        return s;
      }
      if (t === "number" || t === "boolean") {
        addBytes(8);
        return val;
      }
      if (t === "bigint") {
        const s = `[BigInt: ${(val as bigint).toString()}]`;
        addBytes(s.length);
        return s;
      }
      if (t === "function") {
        let name = "";
        try { name = (val as Function).name ? `: ${(val as Function).name}` : ""; } catch { /* ignore */ }
        const s = `[Function${name}]`;
        addBytes(s.length);
        return s;
      }
      if (t === "symbol") {
        let desc = "";
        try { desc = (val as symbol).description ? `: ${String((val as symbol).description)}` : ""; } catch { /* ignore */ }
        const s = `[Symbol${desc}]`;
        addBytes(s.length);
        return s;
      }
      if (t !== "object") {
        return "[unserializable]";
      }

      const obj = val as object;

      const binaryTag = getBinaryTag(obj);
      if (binaryTag) {
        addBytes(binaryTag.length);
        return binaryTag;
      }

      if (obj instanceof Date) {
        let s: string;
        try {
          s = Number.isNaN(obj.getTime()) ? "[Invalid Date]" : obj.toISOString();
        } catch {
          s = "[Invalid Date]";
        }
        addBytes(s.length);
        return s;
      }

      if (obj instanceof RegExp) {
        const s = obj.toString();
        addBytes(s.length);
        return s;
      }

      if (obj instanceof Error) {
        let name = "Error";
        let message = "";
        try { name = truncateString(String(obj.name ?? "Error"), 200); } catch { /* ignore */ }
        try {
          message = redactStringValue(
            truncateString(String(obj.message ?? ""), budget.maxStringChars),
            redaction,
          );
        } catch { /* ignore */ }
        addBytes(name.length + message.length + 24);
        return { __error: true, name, message };
      }

      if (ancestors.has(obj)) {
        addBytes(10);
        return "[circular]";
      }

      if (depth >= budget.maxDepth) {
        addBytes(17);
        return "[truncated:depth]";
      }

      ancestors.add(obj);
      try {
        if (Array.isArray(obj)) {
          const out: unknown[] = [];
          const limit = Math.min(obj.length, budget.maxArrayItems);
          for (let i = 0; i < limit; i++) {
            if (ctx.nodes >= budget.maxNodes || ctx.bytes >= budget.maxBytes) {
              out.push("[truncated:budget]");
              break;
            }
            let item: unknown;
            try {
              item = obj[i];
            } catch {
              item = "[unserializable:element]";
            }
            out.push(walk(item, depth + 1));
          }
          if (obj.length > limit) {
            out.push(`[truncated:items:${obj.length - limit}]`);
          }
          return out;
        }

        if (typeof Map !== "undefined" && obj instanceof Map) {
          const entries: unknown[] = [];
          let count = 0;
          try {
            for (const [k, v] of obj.entries()) {
              if (count >= budget.maxArrayItems || ctx.nodes >= budget.maxNodes || ctx.bytes >= budget.maxBytes) {
                entries.push("[truncated:map-entries]");
                break;
              }
              const rk = walk(k, depth + 1);
              if (typeof k === "string" && redaction.enabled && isSensitiveKey(k, redaction) && v != null) {
                addBytes(replacement.length + 2);
                entries.push([rk, replacement]);
              } else {
                entries.push([rk, walk(v, depth + 1)]);
              }
              count++;
            }
          } catch {
            entries.push("[unserializable:map]");
          }
          return { __type: "Map", size: obj.size, entries };
        }

        if (typeof Set !== "undefined" && obj instanceof Set) {
          const values: unknown[] = [];
          let count = 0;
          try {
            for (const v of obj.values()) {
              if (count >= budget.maxArrayItems || ctx.nodes >= budget.maxNodes || ctx.bytes >= budget.maxBytes) {
                values.push("[truncated:set-values]");
                break;
              }
              values.push(walk(v, depth + 1));
              count++;
            }
          } catch {
            values.push("[unserializable:set]");
          }
          return { __type: "Set", size: obj.size, values };
        }

        let keys: string[];
        try {
          keys = Object.keys(obj);
        } catch {
          return "[unserializable:proxy-keys]";
        }

        const out: Record<string, unknown> = {};
        const limit = Math.min(keys.length, budget.maxKeys);
        for (let i = 0; i < limit; i++) {
          if (ctx.nodes >= budget.maxNodes || ctx.bytes >= budget.maxBytes) {
            out["..."] = "[truncated:budget]";
            break;
          }
          const k = keys[i];
          addBytes(k.length + 4);
          let propVal: unknown;
          try {
            propVal = (obj as Record<string, unknown>)[k];
          } catch {
            out[k] = "[unserializable:getter]";
            continue;
          }
          if (redaction.enabled && isSensitiveKey(k, redaction)) {
            if (propVal === null || propVal === undefined) {
              out[k] = propVal;
            } else {
              addBytes(replacement.length + 2);
              out[k] = replacement;
            }
            continue;
          }
          if (redaction.enabled && k.toLowerCase() === "credentials") {
            if (
              propVal === "include" ||
              propVal === "same-origin" ||
              propVal === "omit" ||
              propVal === null ||
              propVal === undefined
            ) {
              out[k] = propVal;
            } else if (typeof propVal === "object") {
              out[k] = walk(propVal, depth + 1);
            } else {
              addBytes(replacement.length + 2);
              out[k] = replacement;
            }
            continue;
          }
          out[k] = walk(propVal, depth + 1);
        }
        if (keys.length > limit) {
          out["..."] = `[truncated:keys:${keys.length - limit}]`;
        }
        return out;
      } finally {
        ancestors.delete(obj);
      }
    } catch {
      return "[unserializable]";
    }
  };

  return walk(value, 0);
}

interface QueuedItem {
  payload: string;
  bytes: number;
  source: string;
  id?: string;
  sequence: number;
}

export function createTreeViewerBridge(
  serverPort: string,
  projectId: string,
  customConfig?: Partial<CaptureConfig>,
): TreeViewerBridge {
  const g = globalThis as Record<string, any>;
  const config: CaptureConfig = {
    ...DEFAULT_CAPTURE_CONFIG,
    ...customConfig,
    profiles: {
      ...DEFAULT_CAPTURE_CONFIG.profiles,
      ...(customConfig?.profiles ?? {}),
    },
    batch: {
      ...DEFAULT_CAPTURE_CONFIG.batch,
      ...(customConfig?.batch ?? {}),
    },
    queue: {
      ...DEFAULT_CAPTURE_CONFIG.queue,
      ...(customConfig?.queue ?? {}),
    },
    redaction: {
      ...DEFAULT_CAPTURE_CONFIG.redaction,
      ...(customConfig?.redaction ?? {}),
    },
  };

  const isWeb: boolean =
    typeof g.document !== "undefined" &&
    typeof g.addEventListener === "function";

  const uid = () =>
    `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

  const streamId = uid();
  let nextSequence = 1;

  let ws: WebSocket | null = null;
  let wsReady = false;
  let batchingEnabled = false;
  let disposed = false;

  const batchBuffer: QueuedItem[] = [];
  let batchBytes = 0;
  let flushTimer: any = null;

  const queue: QueuedItem[] = [];
  let queueBytes = 0;
  let droppedEvents = 0;
  let droppedBytes = 0;
  const droppedBySource: Record<string, number> = {};

  let retryCount = 0;
  let retryTimer: any = null;
  let heartbeatTimer: any = null;

  const recordDrop = (source: string, bytes: number) => {
    droppedEvents++;
    droppedBytes += bytes;
    droppedBySource[source] = (droppedBySource[source] ?? 0) + 1;
  };

  const getHost = (): string => {
    if (typeof g.__TREE_VIEWER_HOST__ === "string" && g.__TREE_VIEWER_HOST__) {
      return g.__TREE_VIEWER_HOST__ as string;
    }
    if (isWeb && g.location?.hostname) return g.location.hostname as string;
    return "localhost";
  };

  const log = (msg: string) => {
    if (typeof console !== "undefined" && console.log) {
      console.log(`[codetraxis] ${msg}`);
    }
  };

  const scheduleReconnect = () => {
    if (disposed || retryTimer) return;
    const delay = Math.min(1000 * Math.pow(2, retryCount), 30000);
    retryCount++;
    log(`Reconnecting in ${delay}ms (attempt ${retryCount})...`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const startHeartbeat = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (wsReady && ws && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
        } catch { /* ignore */ }
      }
    }, 30000);
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const clearFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const buildBatchPayload = (items: QueuedItem[]): string => {
    const firstSeq = items[0].sequence;
    const lastSeq = items[items.length - 1].sequence;
    const body = items.map((it) => it.payload).join(",");
    return (
      `{"kind":"event_batch","protocolVersion":2,"batchId":${JSON.stringify(uid())},` +
      `"streamId":${JSON.stringify(streamId)},"firstSequence":${firstSeq},` +
      `"lastSequence":${lastSeq},"createdAt":${Date.now()},"events":[${body}]}`
    );
  };

  const sendItemsOverWire = (items: QueuedItem[]): boolean => {
    if (items.length === 0) return true;
    if (!wsReady || !ws || ws.readyState !== 1) return false;

    if (batchingEnabled) {
      // Split into chunks respecting config.batch.maxEvents and config.batch.maxBytes
      let idx = 0;
      while (idx < items.length) {
        const chunk: QueuedItem[] = [];
        let chunkBytes = 200; // envelope overhead headroom
        while (idx < items.length && chunk.length < config.batch.maxEvents) {
          const next = items[idx];
          if (chunk.length > 0 && chunkBytes + next.bytes + 1 > config.batch.maxBytes) {
            break;
          }
          chunk.push(next);
          chunkBytes += next.bytes + 1;
          idx++;
        }
        try {
          ws.send(buildBatchPayload(chunk));
        } catch {
          wsReady = false;
          // Re-queue unsent tail (including current failed chunk)
          const unsentStart = idx - chunk.length;
          for (let j = unsentStart; j < items.length; j++) {
            const it = items[j];
            enqueue(it.payload, it.bytes, it.source, it.id, it.sequence);
          }
          return false;
        }
      }
      return true;
    }

    // Legacy individual-event mode
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      try {
        ws.send(it.payload);
      } catch {
        wsReady = false;
        for (let j = i; j < items.length; j++) {
          const rem = items[j];
          enqueue(rem.payload, rem.bytes, rem.source, rem.id, rem.sequence);
        }
        return false;
      }
    }
    return true;
  };

  const flushQueue = () => {
    if (!wsReady || !ws || ws.readyState !== 1 || queue.length === 0) return;
    const pending = queue.splice(0, queue.length);
    queueBytes = 0;
    sendItemsOverWire(pending);
  };

  const enqueue = (
    payload: string,
    bytes: number,
    source: string,
    id: string | undefined,
    sequence: number,
  ) => {
    if (bytes > config.queue.maxBytes) {
      recordDrop(source, bytes);
      return;
    }

    // Coalesce pending -> completed network event if still queued
    if (source === "network" && id) {
      const idx = queue.findIndex((q) => q.source === "network" && q.id === id);
      if (idx !== -1) {
        const old = queue[idx];
        const nextBytes = queueBytes - old.bytes + bytes;
        if (nextBytes <= config.queue.maxBytes) {
          queue[idx] = { payload, bytes, source, id, sequence };
          queueBytes = nextBytes;
          return;
        }
      }
    }

    while (
      queue.length > 0 &&
      (queue.length >= config.queue.maxEvents || queueBytes + bytes > config.queue.maxBytes)
    ) {
      const evicted = queue.shift()!;
      queueBytes = Math.max(0, queueBytes - evicted.bytes);
      recordDrop(evicted.source, evicted.bytes);
    }

    if (queue.length < config.queue.maxEvents && queueBytes + bytes <= config.queue.maxBytes) {
      queue.push({ payload, bytes, source, id, sequence });
      queueBytes += bytes;
    } else {
      recordDrop(source, bytes);
    }
  };

  const flushBatch = () => {
    clearFlushTimer();
    if (batchBuffer.length === 0) return;

    const items = batchBuffer.splice(0, batchBuffer.length);
    batchBytes = 0;

    if (wsReady && ws && ws.readyState === 1) {
      sendItemsOverWire(items);
    } else {
      for (const it of items) {
        enqueue(it.payload, it.bytes, it.source, it.id, it.sequence);
      }
    }
  };

  const scheduleFlush = () => {
    if (flushTimer || disposed) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushBatch();
    }, config.batch.flushIntervalMs);
  };

  const captureModeListeners: Array<(mode: CallSiteCaptureMode) => void> = [];
  const onCaptureModeChange = (listener: (mode: CallSiteCaptureMode) => void): void => {
    captureModeListeners.push(listener);
  };

  const handleServerMessage = (raw: unknown) => {
    if (typeof raw !== "string") return;
    try {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (
        msg &&
        msg.kind === "protocol_control" &&
        msg.action === "capture_config"
      ) {
        // Project/session-scoped opt-in pushed by the local CodeTraxis server.
        const m = msg.captureCallSiteStackMode;
        if (m === "off" || m === "failures" || m === "all") {
          config.captureCallSiteStackMode = m;
        } else if (m === null) {
          delete config.captureCallSiteStackMode;
        } else {
          return;
        }
        const effective = resolveCallSiteCaptureMode(config);
        for (const l of captureModeListeners) {
          try { l(effective); } catch { /* listener must never break the control channel */ }
        }
        return;
      }
      if (
        msg &&
        msg.kind === "protocol_control" &&
        msg.action === "capabilities" &&
        Array.isArray(msg.capabilities) &&
        msg.capabilities.includes("event_batch_v1")
      ) {
        if (!batchingEnabled) {
          batchingEnabled = true;
          flushQueue();
          flushBatch();
        }
      }
    } catch { /* ignore malformed control frame */ }
  };

  const connect = () => {
    if (disposed) return;
    try {
      const WS =
        typeof WebSocket !== "undefined"
          ? WebSocket
          : (g.WebSocket as typeof WebSocket | undefined);
      if (!WS) {
        log("WebSocket not available");
        return;
      }

      const url = `ws://${getHost()}:${serverPort}/agent?projectId=${projectId}`;
      log(`Connecting to ${url}...`);

      ws = new WS(url);

      ws.onopen = () => {
        wsReady = true;
        batchingEnabled = false;
        retryCount = 0;
        log("Connected successfully");
        flushQueue();
        flushBatch();
        startHeartbeat();
      };

      ws.onmessage = (evt: MessageEvent) => {
        handleServerMessage(evt?.data);
      };

      ws.onclose = (e) => {
        wsReady = false;
        batchingEnabled = false;
        stopHeartbeat();
        log(`Connection closed (code: ${e.code})`);
        scheduleReconnect();
      };

      ws.onerror = () => {
        wsReady = false;
        batchingEnabled = false;
        stopHeartbeat();
        log("Connection error");
      };
    } catch (err) {
      log(`Connection failed: ${err}`);
      scheduleReconnect();
    }
  };

  connect();

  if (isWeb && typeof g.addEventListener === "function") {
    try {
      g.addEventListener("pagehide", () => {
        flushBatch();
      });
    } catch { /* ignore */ }
  }

  const truncate = (value: string, max = config.maxBodyChars): string =>
    truncateString(value, max);

  const safeSerialize = (
    value: unknown,
    profileOrBudget?: CaptureProfile | SerializationBudget,
  ): unknown => safeSerializeValue(value, profileOrBudget, config);

  const enforceEventByteBudget = (event: TreeViewerEvent): { payload: string; bytes: number } | null => {
    let payload = JSON.stringify(event);
    let bytes = estimateByteLength(payload);
    if (bytes <= config.maxEventBytes) {
      return { payload, bytes };
    }

    // Shrink large fields on a shallow copy without mutating caller object
    const shrunk: TreeViewerEvent = { ...event };
    if (typeof shrunk.responseBody === "string" && shrunk.responseBody.length > 4000) {
      shrunk.responseBody = truncateString(shrunk.responseBody, 4000);
    } else if (shrunk.responseBody !== undefined) {
      shrunk.responseBody = "[truncated:event-size-limit]";
    }
    if (typeof shrunk.requestBody === "string" && shrunk.requestBody.length > 4000) {
      shrunk.requestBody = truncateString(shrunk.requestBody, 4000);
    } else if (shrunk.requestBody !== undefined) {
      shrunk.requestBody = "[truncated:event-size-limit]";
    }
    if (Array.isArray(shrunk.args)) {
      shrunk.args = ["[truncated:event-size-limit]"];
    }

    payload = JSON.stringify(shrunk);
    bytes = estimateByteLength(payload);
    if (bytes <= config.maxEventBytes) {
      return { payload, bytes };
    }
    return null;
  };

  const send = (event: TreeViewerEvent) => {
    if (disposed) return;
    try {
      const source = typeof event.type === "string" ? event.type : "unknown";
      const id = typeof event.id === "string" ? event.id : undefined;
      const sequence = nextSequence++;
      const eventWithSeq: TreeViewerEvent = {
        ...event,
        streamId: typeof event.streamId === "string" && event.streamId ? event.streamId : streamId,
        sequence: typeof event.sequence === "number" ? event.sequence : sequence,
      };
      const sanitizedEvent = redactEvent(eventWithSeq, config);

      const serialized = enforceEventByteBudget(sanitizedEvent);
      if (!serialized) {
        recordDrop(source, config.maxEventBytes);
        return;
      }

      if (!wsReady || !ws || ws.readyState !== 1) {
        if (batchBuffer.length > 0) {
          flushBatch();
        }
        enqueue(serialized.payload, serialized.bytes, source, id, sequence);
        return;
      }

      // If adding this event would exceed batch byte budget, flush existing buffer first
      if (
        batchBuffer.length > 0 &&
        (batchBuffer.length >= config.batch.maxEvents ||
          batchBytes + serialized.bytes + 200 > config.batch.maxBytes)
      ) {
        flushBatch();
      }

      batchBuffer.push({
        payload: serialized.payload,
        bytes: serialized.bytes,
        source,
        id,
        sequence,
      });
      batchBytes += serialized.bytes + 1;

      if (
        batchBuffer.length >= config.batch.maxEvents ||
        batchBytes + 200 >= config.batch.maxBytes
      ) {
        flushBatch();
      } else {
        scheduleFlush();
      }
    } catch { /* never propagate instrumentation error */ }
  };

  const flush = () => {
    if (disposed) return;
    flushBatch();
  };

  const dispose = () => {
    if (disposed) return;
    flushBatch();
    disposed = true;
    clearFlushTimer();
    stopHeartbeat();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    wsReady = false;
    batchingEnabled = false;
    try {
      ws?.close();
    } catch { /* ignore */ }
    ws = null;
  };

  const getQueueStats = (): QueueStats => ({
    queuedEvents: queue.length,
    queuedBytes: queueBytes,
    droppedEvents,
    droppedBytes,
    droppedBySource: { ...droppedBySource },
  });

  const isBatchingEnabled = (): boolean => batchingEnabled;

  return {
    send,
    flush,
    dispose,
    uid,
    safeSerialize,
    truncate,
    config,
    getQueueStats,
    isBatchingEnabled,
    isWeb,
    onCaptureModeChange,
  };
}

/**
 * Framework/dev-server system traffic that should never appear in the panel:
 * Next.js HMR sockets, webpack hot-update chunks, static asset loads, etc.
 */
const SYSTEM_URL_PATTERNS = [
  "_next/hmr",
  "_next/webpack-hmr",
  "webpack-hmr",
  "__webpack_hmr",
  "sockjs-node",
  "_next/static",
  ".hot-update.",
  "__nextjs_original-stack-frame",
  "on-demand-entries-ping",
];

// ─── Call-site stack capture (mode resolution, probe, sanitization) ──────────

/** Legacy compatibility helper. Active network instrumentation always captures call sites. */
export function resolveCallSiteCaptureMode(
  _config?: Partial<CaptureConfig> | null,
): CallSiteCaptureMode {
  return "all";
}

/** Active network instrumentation retains bounded call sites for every request outcome. */
export function shouldRetainCallSite(_mode: CallSiteCaptureMode, _requestFailed: boolean): boolean {
  return true;
}

/**
 * Injectable stack probe. The ONLY place that constructs an Error for call-site capture,
 * keeping capture bounded and directly testable.
 */
export const callSiteCaptureProbe = {
  __tv_probeStack(): string | undefined {
    return new Error().stack;
  },
};

/** Captures the current JS stack synchronously for active network instrumentation. */
export function __tv_captureCallSite(_config?: Partial<CaptureConfig> | null): string | undefined {
  try {
    const s = callSiteCaptureProbe.__tv_probeStack();
    return typeof s === "string" && s ? s : undefined;
  } catch {
    return undefined;
  }
}

// Per-request call-site context handed from the Axios `_request` entry to the transport
// (xhr.send / fetch) invoked SYNCHRONOUSLY inside the wrapped adapter. The slot is set and
// restored (try/finally, stack discipline) around that single synchronous adapter call and can be
// consumed at most once, so it cannot leak into other requests or outlive the adapter invocation.
let activeCallSiteContext: { stack: string; consumed: boolean } | null = null;

export function __tv_runWithCallSiteContext<T>(stack: string, fn: () => T): T {
  const prev = activeCallSiteContext;
  activeCallSiteContext = { stack, consumed: false };
  try {
    return fn();
  } finally {
    activeCallSiteContext = prev;
  }
}

export function consumeCallSiteContext(): string | undefined {
  const ctx = activeCallSiteContext;
  if (!ctx || ctx.consumed) return undefined;
  ctx.consumed = true;
  return ctx.stack;
}

export const MAX_CALL_SITE_USEFUL_FRAMES = 14;
export const MAX_CALL_SITE_STACK_CHARS = 2048;

const FRAME_LINE_RE = /^\s*(?:at\s+|[^@\s()]*@)/;
const HARD_INTERNAL_FRAME_RE =
  /InternalBytecode\.js|\(native\)|\[native code\]|codetraxisAgent[\\/]|__tv_|tvFetch|tvXhr/;
// Unambiguous Axios adapter/internal frames (never removed when they are the only evidence).
const AXIOS_INTERNAL_FRAME_RE =
  /\b(?:dispatchXhrRequest|sendRequest|dispatchRequest|\?anon_\d+_httpMethod|httpMethod|\?anon_\d+_request)\b/;
const BUNDLE_QUERY_ALLOW = new Set(["platform", "dev", "minify", "modulesOnly", "runModule"]);

/** Strips credentials/fragment and every query parameter except bundle-identification flags. */
export function sanitizeStackUrlsInLine(line: string): string {
  return line.replace(
    /(https?:\/\/)([^\s/?#)]*@)?([^\s/?#)]+)([^\s?#)]*)(\?[^\s#)]*?)?(#[^\s)]*?)?(:\d+:\d+)?(?=\)|\s|$)/gi,
    (_m, scheme: string, _userinfo, host: string, path: string, query: string | undefined, _frag, pos: string | undefined) => {
      let q = "";
      if (query && query.length > 1) {
        const kept = query
          .slice(1)
          .split("&")
          .filter((kv) => BUNDLE_QUERY_ALLOW.has(kv.split("=")[0]));
        if (kept.length > 0) q = `?${kept.join("&")}`;
      }
      return `${scheme}${host}${path}${q}${pos ?? ""}`;
    },
  );
}

/**
 * Filters BEFORE truncating: removes internal/native/agent frames (and unambiguous Axios adapter
 * internals when application frames remain), then keeps at most MAX_CALL_SITE_USEFUL_FRAMES frames
 * and MAX_CALL_SITE_STACK_CHARS characters (whole lines only, original frame text preserved).
 */
export function sanitizeCallSiteStack(
  rawStack: string | undefined,
  config: CaptureConfig = DEFAULT_CAPTURE_CONFIG,
  maxFrames: number = MAX_CALL_SITE_USEFUL_FRAMES,
): string | undefined {
  if (!rawStack || typeof rawStack !== "string") return undefined;
  const redaction = getRedactionConfig(config);
  const frames: string[] = [];
  for (const line of rawStack.split(/\r?\n/)) {
    if (!line || !line.trim() || !FRAME_LINE_RE.test(line)) continue;
    if (HARD_INTERNAL_FRAME_RE.test(line)) continue;
    frames.push(line.trim());
  }
  if (frames.length === 0) return undefined;
  const withoutAxios = frames.filter((l) => !AXIOS_INTERNAL_FRAME_RE.test(l));
  const useful = (withoutAxios.length > 0 ? withoutAxios : frames).slice(0, Math.max(1, maxFrames));
  const out: string[] = [];
  let total = 0;
  for (const raw of useful) {
    const scrubbed = redactStringValue(sanitizeStackUrlsInLine(raw), redaction);
    if (total + scrubbed.length + 1 > MAX_CALL_SITE_STACK_CHARS) break;
    out.push(scrubbed);
    total += scrubbed.length + 1;
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

export interface RuntimeMeta {
  engine: "hermes" | "jsc" | "unknown";
  platform: "ios" | "android" | "web" | "unknown";
  dev: boolean | null;
  buildId?: string;
}

let cachedRuntimeMeta: RuntimeMeta | null = null;

/** Small, non-secret runtime descriptor used server-side only as an untrusted symbolication hint. */
export function getRuntimeMeta(): RuntimeMeta {
  if (cachedRuntimeMeta) return cachedRuntimeMeta;
  const g = globalThis as Record<string, any>;
  let engine: RuntimeMeta["engine"] = "unknown";
  let platform: RuntimeMeta["platform"] = "unknown";
  try {
    if (typeof g.HermesInternal === "object" && g.HermesInternal !== null) engine = "hermes";
    else if (typeof g.navigator === "object" && g.navigator?.product === "ReactNative") engine = "jsc";
  } catch { /* ignore */ }
  try {
    if (typeof g.document !== "undefined" && typeof g.window !== "undefined" && engine === "unknown") {
      platform = "web";
    } else if (typeof g.__turboModuleProxy === "function") {
      const pc = g.__turboModuleProxy("PlatformConstants");
      const c = typeof pc?.getConstants === "function" ? pc.getConstants() : null;
      if (c && typeof c.systemName === "string") platform = "ios";
      else if (c && (c.Release !== undefined || c.Brand !== undefined)) platform = "android";
    }
  } catch { /* platform stays unknown */ }
  let dev: boolean | null = null;
  try { if (typeof g.__DEV__ === "boolean") dev = g.__DEV__; } catch { /* ignore */ }
  let buildId: string | undefined;
  try {
    const b = g.__CODETRAXIS_BUILD_ID__;
    if (typeof b === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(b)) buildId = b;
  } catch { /* ignore */ }
  cachedRuntimeMeta = { engine, platform, dev, ...(buildId ? { buildId } : {}) };
  return cachedRuntimeMeta;
}

/** Test hook: clears the cached runtime meta. */
export function __tv_resetRuntimeMetaCache(): void {
  cachedRuntimeMeta = null;
}

export function isSystemUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  for (const p of SYSTEM_URL_PATTERNS) {
    if (url.indexOf(p) !== -1) return true;
  }
  return false;
}

/**
 * Serialize any request body type into something JSON-safe and redacted.
 * FormData -> plain object (File/Blob entries shown as metadata strings).
 * ArrayBuffer / Blob / TypedArray -> "[binary: ... N bytes]".
 * URLSearchParams -> scrubbed decoded key=value string without mutating caller input.
 * String -> JSON.parse attempt (only if within maxBodyChars), fallback to truncated scrubbed string.
 */
export function parseRequestBody(
  body: unknown,
  maxChars = DEFAULT_CAPTURE_CONFIG.maxBodyChars,
  config: CaptureConfig = DEFAULT_CAPTURE_CONFIG,
): unknown {
  if (body == null) return body;

  const binaryTag = getBinaryTag(body);
  if (binaryTag) return binaryTag;

  const redaction = getRedactionConfig(config);
  const replacement = redaction.replacement || REDACTED_VALUE;

  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const result: Record<string, unknown> = {};
    let count = 0;
    body.forEach((value, key) => {
      if (count++ >= 50) {
        result["..."] = "[truncated:form-fields]";
        return;
      }
      const bin = getBinaryTag(value);
      if (bin) {
        result[key] = bin;
      } else if (redaction.enabled && isSensitiveKey(key, redaction)) {
        result[key] = replacement;
      } else {
        result[key] = redactStringValue(truncateString(String(value), 4000), redaction);
      }
    });
    return result;
  }

  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    if (!redaction.enabled) {
      return truncateString(body.toString(), maxChars);
    }
    const pairs: string[] = [];
    body.forEach((value, key) => {
      if (isSensitiveKey(key, redaction)) {
        pairs.push(`${encodeURIComponent(key)}=${replacement}`);
      } else {
        pairs.push(
          `${encodeURIComponent(key)}=${encodeURIComponent(
            redactStringValue(String(value), redaction),
          )}`,
        );
      }
    });
    return truncateString(pairs.join("&"), maxChars);
  }

  if (typeof body === "string") {
    const clipped = body.length > maxChars ? truncateString(body, maxChars) : body;
    const scrubbed = redactStringValue(clipped, redaction);
    if (body.length > maxChars) {
      return scrubbed;
    }
    try {
      const parsed = JSON.parse(scrubbed);
      return redaction.enabled ? redactSerializedValue(parsed, redaction) : parsed;
    } catch {
      return scrubbed;
    }
  }

  return body;
}
