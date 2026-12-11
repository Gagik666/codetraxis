import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Server } from "node:http";
import { redactSensitiveText } from "../security/secretRedactor";

/**
 * CodeTraxis — Phase 4.3: Server Event Gateway & Backpressure
 *
 * Per-viewer bounded outbound delivery queues with backpressure protection.
 *
 * Primary principles:
 *   1. Bounded memory: per-viewer frame/byte caps and process-wide budget prevent
 *      unbounded memory growth on the server.
 *   2. Viewer isolation: each viewer has independent queue state and delivery pump.
 *      A slow viewer accumulates data only in its own queue and never delays fast viewers.
 *   3. Event ordering: within retained frames, exact FIFO order is strictly preserved.
 *   4. Explicit overflow policy: on overflow, oldest frames are dropped and a stream_gap
 *      control frame is emitted to batch viewers before any retained data.
 *   5. Legacy protection: slow legacy viewers (no batch support) are safely disconnected
 *      with close code 1011 rather than silently starved or corrupted.
 *   6. Project isolation: delivery queues belong strictly to their established projectId.
 */

// ══════════════════════════════════════════════════════════════════════════
// Configurable limits & watermarks (documented & benchmarked)
// ══════════════════════════════════════════════════════════════════════════
//
// Accounting model (ws@8.20.0):
//   - Application queue bytes: sum of queued QueuedFrame byte lengths held in
//     per-viewer JS arrays (viewerStates[i].queuedBytes).
//   - WebSocket bufferedAmount: live `ws.bufferedAmount` reported by ws@8.20.0
//     (`socket._writableState.length + sender._bufferedBytes`). This drains
//     asynchronously in kernel/libuv I/O callbacks outside enqueue/dequeue.
//   - Combined tracked pending bytes: `queuedBytes + bufferedAmount` summed
//     across active (non-closing) viewers. Note: Node V8 heap, RSS, and OS
//     kernel SO_SNDBUF are separate runtime layers not equated with these caps.

export const MAX_WS_PAYLOAD_BYTES = 512 * 1024; // 512 KB inbound cap (Phase 4.2)

// Watermarks for per-viewer transport pressure
export const SOFT_WATER_BYTES = 256 * 1024;     // 256 KB soft watermark
export const HIGH_WATER_BYTES = 512 * 1024;     // 512 KB high watermark: pause fast-path direct send
export const LOW_WATER_BYTES = 128 * 1024;      // 128 KB low watermark: resume fast-path when queue empty

// Per-viewer queue caps
export const PER_VIEWER_MAX_QUEUED_FRAMES = 500;
export const PER_VIEWER_MAX_QUEUED_BYTES = 1024 * 1024;       // 1 MB application queue
export const PER_VIEWER_MAX_PENDING_BYTES = 2 * 1024 * 1024;  // 2 MB combined pending (queuedBytes + bufferedAmount)

// Process-wide tracked budgets across active viewers
export const GLOBAL_MAX_QUEUED_BYTES = 16 * 1024 * 1024;      // 16 MB aggregate application queues
export const GLOBAL_MAX_PENDING_BYTES = 16 * 1024 * 1024;     // 16 MB aggregate combined pending (queued + bufferedAmount)

// Delivery pump tuning & bounded close handshake
export const DRAIN_RETRY_MS = 100;
export const DRAIN_SLICE_MAX_FRAMES = 16;
export const DRAIN_SLICE_MAX_BYTES = 256 * 1024;
export const CLOSE_HANDSHAKE_TIMEOUT_MS = 250;

// Close code for slow consumer disconnection
export const WS_CLOSE_SLOW_CONSUMER = 1011;

// ══════════════════════════════════════════════════════════════════════════
// Internal types
// ══════════════════════════════════════════════════════════════════════════

export interface QueuedFrame {
  payload: string;
  isBatch: boolean;
  eventCount: number;
  sizeBytes: number;
  firstSequence?: number;
  lastSequence?: number;
}

export interface StreamGapInfo {
  reason: "slow_viewer";
  droppedFrames: number;
  droppedEvents: number;
  droppedBytes: number;
  firstDroppedSequence: number | null;
  lastDroppedSequence: number | null;
}

export interface ViewerDeliveryState {
  socket: WebSocket;
  projectId: string;
  supportsBatch: boolean;

  // Outbound queue
  queue: QueuedFrame[];
  queuedFrames: number;
  queuedEvents: number;
  queuedBytes: number;

  // Transport pressure
  bufferedAmount: number;
  totalPendingBytes: number;

  // Hysteresis watermark state
  inHighWater: boolean;

  // Cumulative drop counters
  droppedFrames: number;
  droppedEvents: number;
  droppedBytes: number;
  droppedFirstSequence: number | null;
  droppedLastSequence: number | null;
  overflowCount: number;

  // Diagnostics
  maxObservedBacklog: number;
  lastDeliveryError: string | null;

  // Delivery pump
  isDraining: boolean;
  drainTimer: ReturnType<typeof setTimeout> | null;
  drainImmediate: ReturnType<typeof setImmediate> | null;

  // Shutdown lifecycle (idempotent)
  closing: boolean;
  terminated: boolean;
  cleanedUp: boolean;
  metricsFinalized: boolean;
  closeReason: string | null;
  forceCloseTimer: ReturnType<typeof setTimeout> | null;

  // Pending gap to send before next retained frame
  pendingGap: StreamGapInfo | null;
}

interface AgentSocket extends WebSocket {
  projectId?: string;
}

interface ViewerSocket extends WebSocket {
  projectId?: string;
  supportsBatch?: boolean;
}

interface EventBatchFrame {
  kind: "event_batch";
  protocolVersion: number;
  batchId?: string;
  streamId?: string;
  firstSequence?: number;
  lastSequence?: number;
  createdAt?: number;
  events: unknown[];
}

// ══════════════════════════════════════════════════════════════════════════
// Registry & accounting
// ══════════════════════════════════════════════════════════════════════════

const viewersByProject = new Map<string, Set<ViewerSocket>>();
const agentsByProject = new Map<string, Set<AgentSocket>>();
const viewerStates = new Map<WebSocket, ViewerDeliveryState>();
const projectSequences = new Map<string, number>();

export const MAX_RETAINED_RUNTIME_EVENTS = 250;
export const MAX_RETAINED_PROJECT_BYTES = 512 * 1024;
export const MAX_GLOBAL_RETAINED_EVENTS = 1000;
export const MAX_GLOBAL_RETAINED_BYTES = 2 * 1024 * 1024;

export type CallSiteCaptureMode = "off" | "failures" | "all";

export interface RetainedRuntimeMeta {
  engine: "hermes" | "jsc" | "unknown";
  platform: "ios" | "android" | "web" | "unknown";
  dev: boolean | null;
  buildId?: string;
}

interface RetainedRuntimeRecord {
  id: string | null;
  type: "network" | "console" | "error";
  subtype: string | null;
  streamId: string | null;
  sequence: number | null;
  serverReceivedAt: number;
  serverArrivalSequence: number;
  transport: string | null;
  method: string | null;
  url: string | null;
  status: number | null;
  httpStatus: number | null;
  statusText: string | null;
  state: string | null;
  transportState: string | null;
  httpOutcome: string | null;
  durationMs: number | null;
  timestamp: number | null;
  level: string | null;
  requestBodyPreview: string | null;
  responseBodyPreview: string | null;
  messagePreview: string | null;
  errorName: string | null;
  errorMessage: string | null;
  errorCode: string | null;
  errorStack: string | null;
  callSiteStack: string | null;
  runtimeMeta: RetainedRuntimeMeta | null;
  sourceLocation: {
    projectId: string;
    relativePath: string;
    line: number;
    column: number;
    functionName?: string;
    resolution: string;
  } | null;
  isFatal: boolean | null;
  priority: "high" | "normal";
  approxBytes: number;
}

interface RetainedProjectBucket {
  events: RetainedRuntimeRecord[];
  totalBytes: number;
  lastUpdatedMs: number;
  evictedNormalCount: number;
  evictedHighCount: number;
}

const retainedEventsByProject = new Map<string, RetainedProjectBucket>();
let globalRetainedEventCount = 0;
let globalRetainedBytes = 0;
let nextServerArrivalSequence = 1;

const RETAINED_MAX_USEFUL_FRAMES = 14;
const RETAINED_MAX_STACK_CHARS = 2048;
const RETAINED_INTERNAL_FRAME_RE =
  /InternalBytecode\.js|\(native\)|\[native code\]|codetraxisAgent[\\/]|__tv_|tvFetch|tvXhr/;
const RETAINED_AXIOS_INTERNAL_FRAME_RE =
  /\b(?:dispatchXhrRequest|sendRequest|dispatchRequest|\?anon_\d+_httpMethod|httpMethod|\?anon_\d+_request)\b/;

function normalizeRuntimeMeta(raw: unknown): RetainedRuntimeMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const engine: RetainedRuntimeMeta["engine"] =
    obj.engine === "hermes" || obj.engine === "jsc" ? obj.engine : "unknown";
  const platform: RetainedRuntimeMeta["platform"] =
    obj.platform === "ios" || obj.platform === "android" || obj.platform === "web"
      ? obj.platform
      : "unknown";
  const dev = typeof obj.dev === "boolean" ? obj.dev : null;
  const buildId =
    typeof obj.buildId === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(obj.buildId)
      ? obj.buildId
      : undefined;
  return { engine, platform, dev, ...(buildId ? { buildId } : {}) };
}

function formatBoundedPreview(value: unknown, maxLen = 400): string | null {
  if (value === undefined || value === null) return null;
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  const scrubbed = redactSensitiveText(raw).text;
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen - 3)}...` : scrubbed;
}

function sanitizeRetainedStack(rawStack: unknown, isCallSite = false): string | null {
  if (typeof rawStack !== "string" || !rawStack.trim()) return null;
  const lines = rawStack.split(/\r?\n/);
  const candidateLines: string[] = [];
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    if (RETAINED_INTERNAL_FRAME_RE.test(line)) {
      continue;
    }
    const scrubbedUrlLine = line.replace(
      /https?:\/\/[^\s)]+/gi,
      (m) => {
        try {
          const u = new URL(m);
          if (u.password) u.password = "[REDACTED]";
          if (u.username) u.username = "[REDACTED]";
          u.hash = "";
          u.searchParams.forEach((_, k) => {
            if (/token|key|secret|pass|auth|sig|jwt|sid|cookie|session/i.test(k)) {
              u.searchParams.set(k, "[REDACTED]");
            }
          });
          return u.toString();
        } catch {
          return m;
        }
      }
    );
    candidateLines.push(redactSensitiveText(scrubbedUrlLine).text);
  }
  if (candidateLines.length === 0) return null;
  let pool = candidateLines;
  if (isCallSite) {
    const withoutAxios = candidateLines.filter((l) => !RETAINED_AXIOS_INTERNAL_FRAME_RE.test(l));
    if (withoutAxios.length > 0) pool = withoutAxios;
  }
  const kept: string[] = [];
  let frameCount = 0;
  let totalChars = 0;
  for (const l of pool) {
    const isFrame = /^\s*(?:at\s+|[^@\s()]*@)/.test(l);
    if (isFrame && frameCount >= RETAINED_MAX_USEFUL_FRAMES) break;
    if (totalChars + l.length + 1 > RETAINED_MAX_STACK_CHARS) break;
    kept.push(l);
    totalChars += l.length + 1;
    if (isFrame) frameCount++;
  }
  if (kept.length === 0) return null;
  const joined = kept.join("\n");
  return joined.length > RETAINED_MAX_STACK_CHARS
    ? `${joined.slice(0, RETAINED_MAX_STACK_CHARS - 3)}...`
    : joined;
}

function normalizeStreamId(raw: unknown, fallback?: string | null): string | null {
  if (typeof raw === "string" && raw.trim()) return raw.trim().slice(0, 128);
  if (typeof fallback === "string" && fallback.trim()) return fallback.trim().slice(0, 128);
  return null;
}

function normalizeSequence(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  return null;
}

function normalizeSourceLocation(raw: unknown): RetainedRuntimeRecord["sourceLocation"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const relativePath = typeof value.relativePath === "string" ? value.relativePath.trim() : "";
  const line = value.line;
  const column = value.column;
  if (
    !relativePath || relativePath.startsWith("/") || relativePath.includes("..") ||
    typeof value.projectId !== "string" ||
    typeof line !== "number" || !Number.isInteger(line) || line < 1 ||
    typeof column !== "number" || !Number.isInteger(column) || column < 1 ||
    typeof value.resolution !== "string"
  ) return null;
  return {
    projectId: value.projectId.slice(0, 128),
    relativePath: relativePath.slice(0, 512),
    line,
    column,
    ...(typeof value.functionName === "string" && value.functionName.trim()
      ? { functionName: value.functionName.trim().slice(0, 160) }
      : {}),
    resolution: value.resolution.slice(0, 48),
  };
}

function normalizeRetainedEvent(
  event: unknown,
  fallbackStreamId?: string | null
): RetainedRuntimeRecord | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const ev = event as Record<string, unknown>;
  if (ev.type !== "network" && ev.type !== "console" && ev.type !== "error") return null;

  const id = typeof ev.id === "string" && ev.id.trim() ? ev.id.trim().slice(0, 128) : null;
  const ts = typeof ev.timestamp === "number" && Number.isFinite(ev.timestamp) ? ev.timestamp : Date.now();
  const streamId = normalizeStreamId(ev.streamId, fallbackStreamId);
  const sequence = normalizeSequence(ev.sequence);
  const serverReceivedAt = Date.now();
  const serverArrivalSequence = nextServerArrivalSequence++;
  const durationRaw = typeof ev.durationMs === "number" ? ev.durationMs : ev.duration;
  const durationMs =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : null;

  if (ev.type === "network") {
    const url = formatBoundedPreview(ev.url, 320);
    const statusText = formatBoundedPreview(ev.statusText, 120);
    const requestBodyPreview = formatBoundedPreview(ev.requestBody, 280);
    const responseBodyPreview = formatBoundedPreview(ev.responseBody, 360);
    const method = typeof ev.method === "string" ? ev.method.slice(0, 24) : "GET";
    const transport =
      typeof ev.transport === "string"
        ? ev.transport.slice(0, 32)
        : typeof ev.source === "string"
          ? ev.source.slice(0, 32)
          : null;
    const status = typeof ev.status === "number" && Number.isFinite(ev.status) ? ev.status : null;
    const state = typeof ev.state === "string" ? ev.state.slice(0, 32) : null;

    const isWebsocket = transport === "websocket";
    const httpStatus = isWebsocket ? null : typeof ev.httpStatus === "number" && Number.isFinite(ev.httpStatus) ? ev.httpStatus : status;
    let transportState = typeof ev.transportState === "string" ? ev.transportState.slice(0, 24) : null;
    if (!transportState) {
      if (state === "pending") transportState = "pending";
      else if (state === "success") transportState = "success";
      else if (state === "error") transportState = httpStatus !== null && httpStatus > 0 ? "success" : "error";
    }
    let httpOutcome: string | null = null;
    if (!isWebsocket) {
      if (typeof ev.httpOutcome === "string" && ["success", "failure", "unknown"].includes(ev.httpOutcome)) {
        httpOutcome = ev.httpOutcome;
      } else if (transportState === "pending" || transportState === "error" || transportState === "aborted") {
        httpOutcome = "unknown";
      } else if (httpStatus !== null && httpStatus > 0) {
        httpOutcome = httpStatus >= 200 && httpStatus < 400 ? "success" : "failure";
      } else {
        httpOutcome = "unknown";
      }
    }

    const rawErr = ev.error && typeof ev.error === "object" && !Array.isArray(ev.error)
      ? (ev.error as Record<string, unknown>)
      : null;
    const errorName = rawErr ? formatBoundedPreview(rawErr.name, 80) : null;
    const errorMessage = rawErr
      ? formatBoundedPreview(rawErr.message ?? rawErr, 240)
      : typeof ev.error === "string"
        ? formatBoundedPreview(ev.error, 240)
        : null;
    const errorCode = rawErr && rawErr.code != null ? formatBoundedPreview(String(rawErr.code), 48) : null;
    const callSiteStack = sanitizeRetainedStack(ev.callSiteStack, true);
    const runtimeMeta = normalizeRuntimeMeta(ev.runtimeMeta);
    const sourceLocation = normalizeSourceLocation(ev.sourceLocation);

    const isHighPriority =
      transportState === "error" ||
      transportState === "aborted" ||
      httpOutcome === "failure" ||
      state === "error" ||
      (status !== null && status >= 400);

    const approxBytes =
      160 +
      (id?.length ?? 0) +
      (streamId?.length ?? 0) +
      (url?.length ?? 0) +
      (statusText?.length ?? 0) +
      (requestBodyPreview?.length ?? 0) +
      (responseBodyPreview?.length ?? 0) +
      (errorMessage?.length ?? 0) +
      (callSiteStack?.length ?? 0) +
      (sourceLocation?.relativePath.length ?? 0);

    return {
      id,
      type: "network",
      subtype: null,
      streamId,
      sequence,
      serverReceivedAt,
      serverArrivalSequence,
      transport,
      method,
      url,
      status,
      httpStatus,
      statusText,
      state,
      transportState,
      httpOutcome,
      durationMs,
      timestamp: ts,
      level: null,
      requestBodyPreview,
      responseBodyPreview,
      messagePreview: null,
      errorName,
      errorMessage,
      errorCode,
      errorStack: null,
      callSiteStack,
      runtimeMeta,
      sourceLocation,
      isFatal: null,
      priority: isHighPriority ? "high" : "normal",
      approxBytes,
    };
  }

  if (ev.type === "error") {
    const rawSubtype = typeof ev.subtype === "string" ? ev.subtype.trim() : "";
    const subtype =
      rawSubtype === "uncaught_exception" ||
      rawSubtype === "unhandled_rejection" ||
      rawSubtype === "react_native_global_error"
        ? rawSubtype
        : "uncaught_exception";
    const errObj =
      ev.error && typeof ev.error === "object" && !Array.isArray(ev.error)
        ? (ev.error as Record<string, unknown>)
        : null;
    const errorName = formatBoundedPreview(errObj?.name ?? ev.name ?? "Error", 120);
    const errorMessage = formatBoundedPreview(
      errObj?.message ?? ev.message ?? (typeof ev.error === "string" ? ev.error : "Unknown error"),
      1000
    );
    const errorCode =
      errObj?.code != null
        ? formatBoundedPreview(String(errObj.code), 64)
        : ev.code != null
          ? formatBoundedPreview(String(ev.code), 64)
          : null;
    const errorStack = sanitizeRetainedStack(errObj?.stack ?? ev.stack, false);
    const runtimeMeta = normalizeRuntimeMeta(ev.runtimeMeta);
    const isFatal = typeof ev.isFatal === "boolean" ? ev.isFatal : null;

    const approxBytes =
      160 +
      (id?.length ?? 0) +
      (streamId?.length ?? 0) +
      (errorName?.length ?? 0) +
      (errorMessage?.length ?? 0) +
      (errorStack?.length ?? 0);

    return {
      id,
      type: "error",
      subtype,
      streamId,
      sequence,
      serverReceivedAt,
      serverArrivalSequence,
      transport: null,
      method: null,
      url: null,
      status: null,
      httpStatus: null,
      statusText: null,
      state: null,
      transportState: null,
      httpOutcome: null,
      durationMs: null,
      timestamp: ts,
      level: "error",
      requestBodyPreview: null,
      responseBodyPreview: null,
      messagePreview: errorMessage,
      errorName,
      errorMessage,
      errorCode,
      errorStack,
      callSiteStack: null,
      runtimeMeta,
      sourceLocation: null,
      isFatal,
      priority: "high",
      approxBytes,
    };
  }

  const messagePreview = formatBoundedPreview(ev.args ?? ev.message, 420);
  const level = typeof ev.level === "string" ? ev.level.slice(0, 24) : "log";
  const approxBytes =
    120 + (id?.length ?? 0) + (streamId?.length ?? 0) + (messagePreview?.length ?? 0);

  return {
    id,
    type: "console",
    subtype: null,
    streamId,
    sequence,
    serverReceivedAt,
    serverArrivalSequence,
    transport: null,
    method: null,
    url: null,
    status: null,
    httpStatus: null,
    statusText: null,
    state: null,
    transportState: null,
    httpOutcome: null,
    durationMs: null,
    timestamp: ts,
    level,
    requestBodyPreview: null,
    responseBodyPreview: null,
    messagePreview,
    errorName: null,
    errorMessage: null,
    errorCode: null,
    errorStack: null,
    callSiteStack: null,
    runtimeMeta: null,
    sourceLocation: null,
    isFatal: null,
    priority: level === "error" ? "high" : "normal",
    approxBytes,
  };
}

function evictIndexFromBucket(
  projectId: string,
  bucket: RetainedProjectBucket,
  evictIdx: number
): void {
  if (evictIdx < 0 || evictIdx >= bucket.events.length) return;
  const [removed] = bucket.events.splice(evictIdx, 1);
  if (!removed) return;
  if (removed.priority === "high") {
    bucket.evictedHighCount += 1;
  } else {
    bucket.evictedNormalCount += 1;
  }
  bucket.totalBytes = Math.max(0, bucket.totalBytes - removed.approxBytes);
  globalRetainedEventCount = Math.max(0, globalRetainedEventCount - 1);
  globalRetainedBytes = Math.max(0, globalRetainedBytes - removed.approxBytes);
  if (bucket.events.length === 0) {
    retainedEventsByProject.delete(projectId);
  }
}

function evictOldestFromBucket(projectId: string, bucket: RetainedProjectBucket): void {
  if (bucket.events.length === 0) return;
  let evictIdx = -1;
  let bestNormalSeq = Infinity;
  let bestHighIdx = 0;
  let bestHighSeq = Infinity;

  for (let i = 0; i < bucket.events.length; i++) {
    const ev = bucket.events[i]!;
    if (ev.priority === "normal") {
      if (ev.serverArrivalSequence < bestNormalSeq) {
        bestNormalSeq = ev.serverArrivalSequence;
        evictIdx = i;
      }
    } else if (ev.serverArrivalSequence < bestHighSeq) {
      bestHighSeq = ev.serverArrivalSequence;
      bestHighIdx = i;
    }
  }
  if (evictIdx < 0) {
    evictIdx = bestHighIdx;
  }
  evictIndexFromBucket(projectId, bucket, evictIdx);
}

function enforceGlobalRetentionBudget(): void {
  while (
    (globalRetainedEventCount > MAX_GLOBAL_RETAINED_EVENTS ||
      globalRetainedBytes > MAX_GLOBAL_RETAINED_BYTES) &&
    retainedEventsByProject.size > 0
  ) {
    let bestNormalPid: string | null = null;
    let bestNormalIdx = -1;
    let bestNormalSeq = Infinity;

    let bestHighPid: string | null = null;
    let bestHighIdx = -1;
    let bestHighSeq = Infinity;

    for (const [pid, b] of retainedEventsByProject.entries()) {
      if (b.events.length === 0) {
        retainedEventsByProject.delete(pid);
        continue;
      }
      for (let i = 0; i < b.events.length; i++) {
        const ev = b.events[i]!;
        if (ev.priority === "normal") {
          if (ev.serverArrivalSequence < bestNormalSeq) {
            bestNormalSeq = ev.serverArrivalSequence;
            bestNormalPid = pid;
            bestNormalIdx = i;
          }
        } else if (ev.serverArrivalSequence < bestHighSeq) {
          bestHighSeq = ev.serverArrivalSequence;
          bestHighPid = pid;
          bestHighIdx = i;
        }
      }
    }

    if (bestNormalPid !== null && bestNormalIdx >= 0) {
      const victimBucket = retainedEventsByProject.get(bestNormalPid);
      if (!victimBucket) break;
      evictIndexFromBucket(bestNormalPid, victimBucket, bestNormalIdx);
    } else if (bestHighPid !== null && bestHighIdx >= 0) {
      const victimBucket = retainedEventsByProject.get(bestHighPid);
      if (!victimBucket) break;
      evictIndexFromBucket(bestHighPid, victimBucket, bestHighIdx);
    } else {
      break;
    }
  }
}

export function upsertRetainedEvent(
  projectId: string,
  event: unknown,
  fallbackStreamId?: string | null
): void {
  const record = normalizeRetainedEvent(event, fallbackStreamId);
  if (!record) return;

  let bucket = retainedEventsByProject.get(projectId);
  if (!bucket) {
    bucket = {
      events: [],
      totalBytes: 0,
      lastUpdatedMs: Date.now(),
      evictedNormalCount: 0,
      evictedHighCount: 0,
    };
    retainedEventsByProject.set(projectId, bucket);
  }
  bucket.lastUpdatedMs = Date.now();

  if (record.id) {
    const idx = bucket.events.findIndex((item) => item.id === record.id);
    if (idx >= 0) {
      const prev = bucket.events[idx]!;
      const delta = record.approxBytes - prev.approxBytes;
      bucket.events[idx] = record;
      bucket.totalBytes = Math.max(0, bucket.totalBytes + delta);
      globalRetainedBytes = Math.max(0, globalRetainedBytes + delta);
      while (bucket.totalBytes > MAX_RETAINED_PROJECT_BYTES && bucket.events.length > 1) {
        evictOldestFromBucket(projectId, bucket);
      }
      enforceGlobalRetentionBudget();
      return;
    }
  }

  bucket.events.push(record);
  bucket.totalBytes += record.approxBytes;
  globalRetainedEventCount += 1;
  globalRetainedBytes += record.approxBytes;

  while (
    (bucket.events.length > MAX_RETAINED_RUNTIME_EVENTS ||
      bucket.totalBytes > MAX_RETAINED_PROJECT_BYTES) &&
    bucket.events.length > 0
  ) {
    evictOldestFromBucket(projectId, bucket);
  }

  enforceGlobalRetentionBudget();
}

export function clearProjectRuntimeRetention(projectIds: string[]): void {
  for (const pid of projectIds.filter(Boolean)) {
    const bucket = retainedEventsByProject.get(pid);
    if (!bucket) continue;
    globalRetainedEventCount = Math.max(0, globalRetainedEventCount - bucket.events.length);
    globalRetainedBytes = Math.max(0, globalRetainedBytes - bucket.totalBytes);
    retainedEventsByProject.delete(pid);
  }
}

export function getProjectCallSiteCaptureMode(projectIds: string[]): CallSiteCaptureMode {
  void projectIds;
  return "all";
}

export function setProjectCallSiteCaptureMode(
  projectIds: string[],
  mode: CallSiteCaptureMode
): { mode: CallSiteCaptureMode; notifiedAgents: number } {
  const uniqueIds = Array.from(new Set(projectIds.filter((id): id is string => Boolean(id && id.trim()))));
  void mode;
  let notifiedAgents = 0;
  const seenSockets = new Set<AgentSocket>();
  const payload = JSON.stringify({
    kind: "protocol_control",
    action: "capture_config",
    captureCallSiteStackMode: "all",
  });
  for (const pid of uniqueIds) {
    const sockets = agentsByProject.get(pid);
    if (!sockets) continue;
    for (const sock of sockets) {
      if (seenSockets.has(sock)) continue;
      seenSockets.add(sock);
      try {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(payload);
          notifiedAgents++;
        }
      } catch {
        /* ignore send errors on closing socket */
      }
    }
  }
  return { mode: "all", notifiedAgents };
}

export function getRuntimeRetentionStats(): {
  projectCount: number;
  totalEvents: number;
  totalBytes: number;
  maxPerProjectEvents: number;
  maxPerProjectBytes: number;
  maxGlobalEvents: number;
  maxGlobalBytes: number;
} {
  return {
    projectCount: retainedEventsByProject.size,
    totalEvents: globalRetainedEventCount,
    totalBytes: globalRetainedBytes,
    maxPerProjectEvents: MAX_RETAINED_RUNTIME_EVENTS,
    maxPerProjectBytes: MAX_RETAINED_PROJECT_BYTES,
    maxGlobalEvents: MAX_GLOBAL_RETAINED_EVENTS,
    maxGlobalBytes: MAX_GLOBAL_RETAINED_BYTES,
  };
}

export function getRuntimeConnectionSummary(projectIds: string[]): {
  agentConnected: boolean;
  connectedAgents: number;
  connectedViewers: number;
  retainedEvents: number;
  retainedBytes: number;
} {
  let connectedAgents = 0;
  let connectedViewers = 0;
  let retainedEvents = 0;
  let retainedBytes = 0;
  const seenIds = new Set(projectIds.filter(Boolean));
  for (const pid of seenIds) {
    connectedAgents += agentsByProject.get(pid)?.size ?? 0;
    connectedViewers += viewersByProject.get(pid)?.size ?? 0;
    const bucket = retainedEventsByProject.get(pid);
    retainedEvents += bucket?.events.length ?? 0;
    retainedBytes += bucket?.totalBytes ?? 0;
  }
  return {
    agentConnected: connectedAgents > 0,
    connectedAgents,
    connectedViewers,
    retainedEvents,
    retainedBytes,
  };
}

export function queryRetainedRuntimeNetworkEvents(
  projectIds: string[],
  options: {
    method?: string;
    status?: string;
    state?: string;
    streamId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}
): {
  totalMatched: number;
  returnedCount: number;
  items: Array<Record<string, unknown>>;
} {
  const seenIds = new Set(projectIds.filter(Boolean));
  const combined: RetainedRuntimeRecord[] = [];
  for (const pid of seenIds) {
    const bucket = retainedEventsByProject.get(pid);
    if (bucket) combined.push(...bucket.events);
  }

  const wantMethod = options.method?.trim().toUpperCase();
  const wantStatus = options.status?.trim().toLowerCase();
  const wantState = options.state?.trim().toLowerCase();
  const wantStreamId = options.streamId?.trim();
  const wantSearch = options.search?.trim().toLowerCase();

  const filtered = combined
    .filter((ev) => {
      if (ev.type !== "network") return false;
      if (wantStreamId && ev.streamId !== wantStreamId) return false;
      if (wantMethod && String(ev.method ?? "").toUpperCase() !== wantMethod) return false;
      if (wantState && String(ev.state ?? "").toLowerCase() !== wantState) return false;
      if (wantStatus) {
        const code = typeof ev.status === "number" ? ev.status : null;
        if (wantStatus === "4xx" && (code === null || code < 400 || code >= 500)) return false;
        if (wantStatus === "5xx" && (code === null || code < 500 || code >= 600)) return false;
        if (wantStatus === "error" && String(ev.state ?? "") !== "error" && ev.httpOutcome !== "failure" && (code === null || code < 400)) {
          return false;
        }
        if (/^\d{3}$/.test(wantStatus) && code !== Number(wantStatus)) return false;
      }
      if (wantSearch) {
        const hay = `${String(ev.url ?? "")} ${String(ev.statusText ?? "")} ${String(ev.errorMessage ?? "")}`.toLowerCase();
        if (!hay.includes(wantSearch)) return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        Number(b.timestamp ?? 0) - Number(a.timestamp ?? 0) ||
        b.serverArrivalSequence - a.serverArrivalSequence
    );

  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  const slice = filtered.slice(offset, offset + limit).map((ev) => ({
    id: ev.id,
    streamId: ev.streamId,
    sequence: ev.sequence,
    serverReceivedAt: ev.serverReceivedAt,
    serverArrivalSequence: ev.serverArrivalSequence,
    transport: ev.transport,
    method: ev.method ?? "GET",
    url: ev.url,
    status: ev.status,
    httpStatus: ev.httpStatus,
    statusText: ev.statusText,
    state: ev.state,
    transportState: ev.transportState,
    httpOutcome: ev.httpOutcome,
    durationMs: ev.durationMs,
    timestamp: ev.timestamp,
    requestBodyPreview: ev.requestBodyPreview,
    responseBodyPreview: ev.responseBodyPreview,
    ...(ev.errorMessage || ev.errorName || ev.errorCode
      ? {
          errorSummary: {
            name: ev.errorName,
            message: ev.errorMessage,
            code: ev.errorCode,
          },
        }
      : {}),
    ...(ev.callSiteStack ? { callSiteStack: ev.callSiteStack } : {}),
    ...(ev.runtimeMeta ? { runtimeMeta: ev.runtimeMeta } : {}),
    ...(ev.sourceLocation ? { sourceLocation: ev.sourceLocation } : {}),
  }));

  return {
    totalMatched: filtered.length,
    returnedCount: slice.length,
    items: slice,
  };
}

export function queryRetainedRuntimeConsoleEvents(
  projectIds: string[],
  options: {
    level?: string;
    streamId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}
): {
  totalMatched: number;
  returnedCount: number;
  items: Array<Record<string, unknown>>;
} {
  const seenIds = new Set(projectIds.filter(Boolean));
  const combined: RetainedRuntimeRecord[] = [];
  for (const pid of seenIds) {
    const bucket = retainedEventsByProject.get(pid);
    if (bucket) combined.push(...bucket.events);
  }

  const wantLevel = options.level?.trim().toLowerCase();
  const wantStreamId = options.streamId?.trim();
  const wantSearch = options.search?.trim().toLowerCase();

  const filtered = combined
    .filter((ev) => {
      if (ev.type !== "console") return false;
      if (wantStreamId && ev.streamId !== wantStreamId) return false;
      if (wantLevel && String(ev.level ?? "").toLowerCase() !== wantLevel) return false;
      const preview = ev.messagePreview ?? "";
      if (wantSearch && !preview.toLowerCase().includes(wantSearch)) return false;
      return true;
    })
    .sort(
      (a, b) =>
        Number(b.timestamp ?? 0) - Number(a.timestamp ?? 0) ||
        b.serverArrivalSequence - a.serverArrivalSequence
    );

  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  const slice = filtered.slice(offset, offset + limit).map((ev) => ({
    id: ev.id,
    streamId: ev.streamId,
    sequence: ev.sequence,
    serverReceivedAt: ev.serverReceivedAt,
    serverArrivalSequence: ev.serverArrivalSequence,
    level: ev.level ?? "log",
    messagePreview: ev.messagePreview,
    timestamp: ev.timestamp,
  }));

  return {
    totalMatched: filtered.length,
    returnedCount: slice.length,
    items: slice,
  };
}

export function queryRetainedRuntimeErrorEvents(
  projectIds: string[],
  options: {
    subtype?: string;
    streamId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}
): {
  totalMatched: number;
  returnedCount: number;
  items: Array<Record<string, unknown>>;
} {
  const seenIds = new Set(projectIds.filter(Boolean));
  const combined: RetainedRuntimeRecord[] = [];
  for (const pid of seenIds) {
    const bucket = retainedEventsByProject.get(pid);
    if (bucket) combined.push(...bucket.events);
  }

  const wantSubtype = options.subtype?.trim().toLowerCase();
  const wantStreamId = options.streamId?.trim();
  const wantSearch = options.search?.trim().toLowerCase();

  const filtered = combined
    .filter((ev) => {
      if (ev.type !== "error") return false;
      if (wantStreamId && ev.streamId !== wantStreamId) return false;
      if (wantSubtype && String(ev.subtype ?? "").toLowerCase() !== wantSubtype) return false;
      if (wantSearch) {
        const hay = `${String(ev.errorName ?? "")} ${String(ev.errorMessage ?? "")} ${String(ev.errorCode ?? "")} ${String(ev.errorStack ?? "")}`.toLowerCase();
        if (!hay.includes(wantSearch)) return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        Number(b.timestamp ?? 0) - Number(a.timestamp ?? 0) ||
        b.serverArrivalSequence - a.serverArrivalSequence
    );

  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  const slice = filtered.slice(offset, offset + limit).map((ev) => ({
    id: ev.id,
    type: "error",
    subtype: ev.subtype ?? "uncaught_exception",
    streamId: ev.streamId,
    sequence: ev.sequence,
    serverReceivedAt: ev.serverReceivedAt,
    serverArrivalSequence: ev.serverArrivalSequence,
    timestamp: ev.timestamp,
    error: {
      name: ev.errorName ?? "Error",
      message: ev.errorMessage ?? "Unknown error",
      ...(ev.errorCode ? { code: ev.errorCode } : {}),
      ...(ev.errorStack ? { stack: ev.errorStack } : {}),
    },
    ...(ev.isFatal !== null ? { isFatal: ev.isFatal } : {}),
    ...(ev.runtimeMeta ? { runtimeMeta: ev.runtimeMeta } : {}),
  }));

  return {
    totalMatched: filtered.length,
    returnedCount: slice.length,
    items: slice,
  };
}

let globalQueuedBytes = 0;
let lifetimeDroppedEventsFromClosed = 0;
let lifetimeOverflowIncidentsFromClosed = 0;
let lifetimeSlowDisconnects = 0;

function nextSequence(projectId: string): number {
  const seq = (projectSequences.get(projectId) ?? 0) + 1;
  projectSequences.set(projectId, seq);
  return seq;
}

export function getGlobalQueuedBytes(): number {
  return globalQueuedBytes;
}

function readSocketBufferedAmount(socket: WebSocket): number {
  try {
    return (socket as { bufferedAmount?: number }).bufferedAmount ?? 0;
  } catch {
    return 0;
  }
}

export function getGlobalBufferedBytes(): number {
  let total = 0;
  for (const [, state] of viewerStates) {
    if (state.closing) continue;
    total += readSocketBufferedAmount(state.socket);
  }
  return total;
}

export function getGlobalPendingBytes(): number {
  let total = 0;
  for (const [, state] of viewerStates) {
    if (state.closing) continue;
    updateBufferedAmount(state);
    total += state.totalPendingBytes;
  }
  return total;
}

function addGlobalQueuedBytes(delta: number): void {
  globalQueuedBytes = Math.max(0, globalQueuedBytes + delta);
}

// ══════════════════════════════════════════════════════════════════════════
// Minimal logger (normal / debug / silent)
// ══════════════════════════════════════════════════════════════════════════

type LogLevel = "normal" | "debug" | "silent";

function hubLogLevel(): LogLevel {
  const envVal = (
    process.env.CODETRAXIS_DEBUG_HUB_LOG ||
    process.env.CODETRAXIS_LOG ||
    ""
  ).toLowerCase().trim();
  if (envVal === "debug" || envVal === "verbose" || process.env.CODETRAXIS_DEBUG === "true") {
    return "debug";
  }
  if (envVal === "silent" || envVal === "none") {
    return "silent";
  }
  return "normal";
}

function hubDebug(...args: unknown[]): void {
  if (hubLogLevel() === "debug") {
    console.log("[codetraxis:debug-hub:debug]", ...args);
  }
}

function hubWarn(...args: unknown[]): void {
  if (hubLogLevel() !== "silent") {
    console.warn("[codetraxis:debug-hub:warn]", ...args);
  }
}

function hubError(...args: unknown[]): void {
  if (hubLogLevel() !== "silent") {
    console.error("[codetraxis:debug-hub:error]", ...args);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// State management & watermarks
// ══════════════════════════════════════════════════════════════════════════

function createViewerState(socket: ViewerSocket, projectId: string): ViewerDeliveryState {
  return {
    socket,
    projectId,
    supportsBatch: !!socket.supportsBatch,
    queue: [],
    queuedFrames: 0,
    queuedEvents: 0,
    queuedBytes: 0,
    bufferedAmount: 0,
    totalPendingBytes: 0,
    inHighWater: false,
    droppedFrames: 0,
    droppedEvents: 0,
    droppedBytes: 0,
    droppedFirstSequence: null,
    droppedLastSequence: null,
    overflowCount: 0,
    maxObservedBacklog: 0,
    lastDeliveryError: null,
    isDraining: false,
    drainTimer: null,
    drainImmediate: null,
    closing: false,
    terminated: false,
    cleanedUp: false,
    metricsFinalized: false,
    closeReason: null,
    forceCloseTimer: null,
    pendingGap: null,
  };
}

function updateBufferedAmount(state: ViewerDeliveryState): void {
  state.bufferedAmount = state.cleanedUp ? 0 : readSocketBufferedAmount(state.socket);
  state.totalPendingBytes = state.queuedBytes + state.bufferedAmount;
}

function checkWatermarks(state: ViewerDeliveryState): void {
  updateBufferedAmount(state);

  if (!state.inHighWater) {
    if (
      state.queuedBytes >= HIGH_WATER_BYTES ||
      state.bufferedAmount >= HIGH_WATER_BYTES ||
      state.queuedFrames >= PER_VIEWER_MAX_QUEUED_FRAMES / 2 ||
      state.totalPendingBytes >= HIGH_WATER_BYTES
    ) {
      state.inHighWater = true;
      hubDebug(`Viewer ${state.projectId} entered high-water state (buffered: ${state.bufferedAmount}, queued: ${state.queuedBytes})`);
    }
  } else {
    if (
      state.queuedBytes <= LOW_WATER_BYTES &&
      state.bufferedAmount <= LOW_WATER_BYTES &&
      state.queuedFrames < PER_VIEWER_MAX_QUEUED_FRAMES / 4
    ) {
      state.inHighWater = false;
      hubDebug(`Viewer ${state.projectId} recovered to low-water state`);
    }
  }
}

function isHardLimitReached(state: ViewerDeliveryState): boolean {
  return (
    state.queuedFrames >= PER_VIEWER_MAX_QUEUED_FRAMES ||
    state.queuedBytes >= PER_VIEWER_MAX_QUEUED_BYTES ||
    state.totalPendingBytes >= PER_VIEWER_MAX_PENDING_BYTES
  );
}

// ══════════════════════════════════════════════════════════════════════════
// Overflow & gap management
// ══════════════════════════════════════════════════════════════════════════

function createGapFrame(gap: StreamGapInfo): string {
  return JSON.stringify({
    kind: "protocol_control",
    action: "stream_gap",
    reason: gap.reason,
    droppedFrames: gap.droppedFrames,
    droppedEvents: gap.droppedEvents,
    droppedBytes: gap.droppedBytes,
    firstDroppedSequence: gap.firstDroppedSequence,
    lastDroppedSequence: gap.lastDroppedSequence,
    timestamp: Date.now(),
  });
}

function recordOverflow(
  state: ViewerDeliveryState,
  dropCount: number,
  dropEvents: number,
  dropBytes: number,
  firstSeq: number | null,
  lastSeq: number | null
): void {
  state.droppedFrames += dropCount;
  state.droppedEvents += dropEvents;
  state.droppedBytes += dropBytes;
  state.overflowCount += 1;

  if (firstSeq != null) {
    state.droppedFirstSequence =
      state.droppedFirstSequence === null ? firstSeq : state.droppedFirstSequence;
  }
  if (lastSeq != null) {
    state.droppedLastSequence = lastSeq;
  }

  state.maxObservedBacklog = Math.max(state.maxObservedBacklog, state.queuedBytes);

  // Coalesce into pendingGap without polluting the application frame queue
  if (state.pendingGap) {
    state.pendingGap.droppedFrames += dropCount;
    state.pendingGap.droppedEvents += dropEvents;
    state.pendingGap.droppedBytes += dropBytes;
    if (firstSeq != null && state.pendingGap.firstDroppedSequence === null) {
      state.pendingGap.firstDroppedSequence = firstSeq;
    }
    if (lastSeq != null) {
      state.pendingGap.lastDroppedSequence = lastSeq;
    }
  } else {
    state.pendingGap = {
      reason: "slow_viewer",
      droppedFrames: dropCount,
      droppedEvents: dropEvents,
      droppedBytes: dropBytes,
      firstDroppedSequence: firstSeq,
      lastDroppedSequence: lastSeq,
    };
  }

  hubDebug(
    `Viewer overflow: dropped ${dropCount} frame(s), ${dropEvents} event(s), ${dropBytes} bytes for project ${state.projectId}`
  );
}

function applyOverflow(state: ViewerDeliveryState): void {
  let droppedFrames = 0;
  let droppedEvents = 0;
  let droppedBytes = 0;
  let firstSeq: number | null = null;
  let lastSeq: number | null = null;

  while (state.queue.length > 0 && isHardLimitReached(state)) {
    const dropped = state.queue.shift()!;
    droppedFrames += 1;
    droppedEvents += dropped.eventCount;
    droppedBytes += dropped.sizeBytes;

    state.queuedFrames -= 1;
    state.queuedEvents -= dropped.eventCount;
    state.queuedBytes -= dropped.sizeBytes;
    updateBufferedAmount(state);
    addGlobalQueuedBytes(-dropped.sizeBytes);

    if (dropped.firstSequence != null) {
      firstSeq = firstSeq === null ? dropped.firstSequence : firstSeq;
      lastSeq = dropped.lastSequence != null ? dropped.lastSequence : lastSeq;
    } else if (dropped.lastSequence != null) {
      lastSeq = dropped.lastSequence;
    }
  }

  if (droppedFrames > 0) {
    recordOverflow(state, droppedFrames, droppedEvents, droppedBytes, firstSeq, lastSeq);

    // Legacy viewers: initiate idempotent shutdown with bounded handshake deadline
    // instead of silently presenting an incomplete stream or leaking an unclosed socket
    if (!state.supportsBatch && !state.closing && state.socket.readyState === WebSocket.OPEN) {
      hubWarn(`Disconnecting slow legacy viewer (project ${state.projectId}) after overflow`);
      shutdownViewer(state.socket, {
        code: WS_CLOSE_SLOW_CONSUMER,
        reason: "slow_consumer",
        immediateTerminate: false,
        closeTimeoutMs: CLOSE_HANDSHAKE_TIMEOUT_MS,
      });
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Low-level socket send helpers
// ══════════════════════════════════════════════════════════════════════════

function trySendSocket(socket: WebSocket, payload: string): boolean {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    socket.send(payload);
    return true;
  } catch (err) {
    hubError("Synchronous send exception:", err);
    return false;
  }
}

function sendWithCallback(
  socket: WebSocket,
  payload: string,
  cb: (err: Error | null) => void
): void {
  if (socket.readyState !== WebSocket.OPEN) {
    cb(new Error("socket not open"));
    return;
  }
  try {
    socket.send(payload, (err?: Error | null) => {
      cb(err ?? null);
    });
  } catch (err) {
    cb(err as Error);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Enqueue & budget accounting
// ══════════════════════════════════════════════════════════════════════════

function isGlobalBudgetExceeded(extraQueueBytes: number): boolean {
  if (getGlobalQueuedBytes() + extraQueueBytes > GLOBAL_MAX_QUEUED_BYTES) {
    return true;
  }
  if (getGlobalPendingBytes() + extraQueueBytes > GLOBAL_MAX_PENDING_BYTES) {
    return true;
  }
  return false;
}

function enforceGlobalBudget(extraQueueBytes: number, protectedState?: ViewerDeliveryState): void {
  const maxEvictions = viewerStates.size;
  for (let i = 0; i < maxEvictions; i++) {
    if (!isGlobalBudgetExceeded(extraQueueBytes)) {
      return;
    }
    const evicted = disconnectSlowestViewer(protectedState);
    if (!evicted) {
      return;
    }
  }
}

function enqueueFrame(state: ViewerDeliveryState, frame: QueuedFrame): void {
  if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  // Global budget check before admission (covers BOTH queuedBytes and combined pending bytes)
  if (isGlobalBudgetExceeded(frame.sizeBytes)) {
    enforceGlobalBudget(frame.sizeBytes, state);
    if (isGlobalBudgetExceeded(frame.sizeBytes)) {
      // Also allow self-eviction if this state itself is the bottleneck and another cannot absorb
      if (state.totalPendingBytes >= SOFT_WATER_BYTES && getGlobalPendingBytes() + frame.sizeBytes > GLOBAL_MAX_PENDING_BYTES) {
        disconnectSlowestViewer();
        if (state.closing) return;
      }
      if (isGlobalBudgetExceeded(frame.sizeBytes)) {
        recordOverflow(
          state,
          1,
          frame.eventCount,
          frame.sizeBytes,
          frame.firstSequence ?? null,
          frame.lastSequence ?? null
        );
        hubWarn("Global pending budget exceeded — dropping incoming frame");
        return;
      }
    }
  }

  state.queue.push(frame);
  state.queuedFrames += 1;
  state.queuedEvents += frame.eventCount;
  state.queuedBytes += frame.sizeBytes;
  addGlobalQueuedBytes(frame.sizeBytes);
  state.maxObservedBacklog = Math.max(state.maxObservedBacklog, state.queuedBytes);

  updateBufferedAmount(state);

  if (isHardLimitReached(state)) {
    applyOverflow(state);
  }

  if (!state.closing && isGlobalBudgetExceeded(0)) {
    enforceGlobalBudget(0);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Delivery pump (bounded slice per tick + single unref'ed retry timer)
// ══════════════════════════════════════════════════════════════════════════

function clearPumpTimers(state: ViewerDeliveryState): void {
  if (state.drainTimer) {
    clearTimeout(state.drainTimer);
    state.drainTimer = null;
  }
  if (state.drainImmediate) {
    clearImmediate(state.drainImmediate);
    state.drainImmediate = null;
  }
}

function sendFrameTrackError(state: ViewerDeliveryState, payload: string): boolean {
  if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  sendWithCallback(state.socket, payload, (err) => {
    if (err && !state.closing) {
      state.lastDeliveryError = err.message;
    }
  });
  return true;
}

function drainViewer(state: ViewerDeliveryState): void {
  if (state.isDraining || state.closing || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  state.isDraining = true;

  const pumpSlice = (): void => {
    state.drainImmediate = null;

    if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
      state.isDraining = false;
      return;
    }

    checkWatermarks(state);

    // If transport is still congested above high watermark, pause pump and schedule retry
    if (state.bufferedAmount >= HIGH_WATER_BYTES) {
      state.isDraining = false;
      scheduleRetry(state);
      return;
    }

    let sliceFrames = 0;
    let sliceBytes = 0;

    // Step 1: Deliver coalesced stream_gap before any retained data
    if (state.pendingGap) {
      const gapPayload = createGapFrame(state.pendingGap);
      state.pendingGap = null;
      if (!sendFrameTrackError(state, gapPayload)) {
        state.isDraining = false;
        return;
      }
      sliceFrames += 1;
      sliceBytes += Buffer.byteLength(gapPayload, "utf8");
      checkWatermarks(state);
      if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
        state.isDraining = false;
        return;
      }
      if (state.bufferedAmount >= HIGH_WATER_BYTES) {
        state.isDraining = false;
        scheduleRetry(state);
        return;
      }
    }

    // Step 2: Drain up to a bounded slice per event-loop turn while socket remains under high water
    while (
      state.queue.length > 0 &&
      sliceFrames < DRAIN_SLICE_MAX_FRAMES &&
      sliceBytes < DRAIN_SLICE_MAX_BYTES
    ) {
      if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
        state.isDraining = false;
        return;
      }

      const frame = state.queue.shift()!;
      state.queuedFrames -= 1;
      state.queuedEvents -= frame.eventCount;
      state.queuedBytes -= frame.sizeBytes;
      addGlobalQueuedBytes(-frame.sizeBytes);

      if (!sendFrameTrackError(state, frame.payload)) {
        state.isDraining = false;
        updateBufferedAmount(state);
        return;
      }

      sliceFrames += 1;
      sliceBytes += frame.sizeBytes;
      checkWatermarks(state);

      if (state.bufferedAmount >= HIGH_WATER_BYTES) {
        state.isDraining = false;
        scheduleRetry(state);
        return;
      }
    }

    if (state.queue.length === 0 && !state.pendingGap) {
      state.isDraining = false;
      checkWatermarks(state);
      return;
    }

    // More frames remain and socket is below high-water: yield via setImmediate for cross-viewer fairness
    if (!state.closing && state.socket.readyState === WebSocket.OPEN) {
      state.drainImmediate = setImmediate(pumpSlice);
    } else {
      state.isDraining = false;
    }
  };

  pumpSlice();
}

function scheduleRetry(state: ViewerDeliveryState): void {
  if (state.closing || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  if (state.drainTimer) {
    clearTimeout(state.drainTimer);
  }
  state.drainTimer = setTimeout(() => {
    state.drainTimer = null;
    if (!state.closing && state.socket.readyState === WebSocket.OPEN) {
      drainViewer(state);
    }
  }, DRAIN_RETRY_MS);
  if (state.drainTimer && typeof state.drainTimer.unref === "function") {
    state.drainTimer.unref();
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Dispatch to a single viewer
// ══════════════════════════════════════════════════════════════════════════

function deliverToViewer(
  state: ViewerDeliveryState,
  payload: string,
  isBatch: boolean,
  eventCount: number,
  firstSequence?: number,
  lastSequence?: number
): void {
  const socket = state.socket;
  if (state.closing || socket.readyState !== WebSocket.OPEN) {
    return;
  }

  checkWatermarks(state);

  // Fast path: not in high water, queue is empty, and no pending gap → send immediately
  if (!state.inHighWater && state.queue.length === 0 && !state.pendingGap) {
    if (trySendSocket(socket, payload)) {
      checkWatermarks(state);
      if (isGlobalBudgetExceeded(0)) {
        enforceGlobalBudget(0);
      }
      return;
    }
  }

  // Backpressure path: enqueue frame and start or resume drain pump
  const sizeBytes = Buffer.byteLength(payload, "utf8");
  const frame: QueuedFrame = {
    payload,
    isBatch,
    eventCount,
    sizeBytes,
    firstSequence,
    lastSequence,
  };
  enqueueFrame(state, frame);

  if (!state.closing && !state.isDraining && state.socket.readyState === WebSocket.OPEN) {
    drainViewer(state);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// Legacy expansion & global budget defense
// ══════════════════════════════════════════════════════════════════════════

function expandBatchForLegacy(batch: EventBatchFrame): string[] {
  const result: string[] = [];
  for (const ev of batch.events) {
    if (ev && typeof ev === "object") {
      result.push(JSON.stringify(ev));
    }
  }
  return result;
}

function disconnectSlowestViewer(excludeState?: ViewerDeliveryState): boolean {
  let target: WebSocket | null = null;
  let maxBytes = 0;

  for (const [socket, state] of viewerStates) {
    if (state === excludeState || state.closing) continue;
    updateBufferedAmount(state);
    const congested =
      state.inHighWater ||
      state.queuedBytes > 0 ||
      state.bufferedAmount >= SOFT_WATER_BYTES;
    if (congested && state.totalPendingBytes > maxBytes) {
      maxBytes = state.totalPendingBytes;
      target = socket;
    }
  }

  if (!target) {
    return false;
  }

  hubWarn(
    `Terminating slowest viewer under global budget pressure (${maxBytes} pending bytes tracked)`
  );
  // Global hard-limit breach requires immediate socket termination rather than waiting
  // up to ws closeTimeout on a paused TCP peer whose read loop will never ACK a Close frame.
  shutdownViewer(target, {
    code: WS_CLOSE_SLOW_CONSUMER,
    reason: "global_budget_eviction",
    immediateTerminate: true,
  });
  return true;
}

// ══════════════════════════════════════════════════════════════════════════
// Idempotent shutdown & cleanup lifecycle
// ══════════════════════════════════════════════════════════════════════════

interface ShutdownOptions {
  code: number;
  reason: string;
  immediateTerminate?: boolean;
  closeTimeoutMs?: number;
}

function finalizeViewerMetricsOnce(state: ViewerDeliveryState): void {
  if (state.metricsFinalized) return;
  state.metricsFinalized = true;
  lifetimeDroppedEventsFromClosed += state.droppedEvents;
  lifetimeOverflowIncidentsFromClosed += state.overflowCount;
  if (state.closeReason === "slow_consumer" || state.closeReason === "global_budget_eviction") {
    lifetimeSlowDisconnects += 1;
  }
}

function releaseViewerQueueOnce(state: ViewerDeliveryState): void {
  const releasedBytes = state.queuedBytes;
  state.queue = [];
  state.queuedFrames = 0;
  state.queuedEvents = 0;
  state.queuedBytes = 0;
  state.pendingGap = null;
  if (releasedBytes > 0) {
    addGlobalQueuedBytes(-releasedBytes);
  }
}

function removeProjectRegistration(state: ViewerDeliveryState, socket: WebSocket): void {
  const viewers = viewersByProject.get(state.projectId);
  if (viewers) {
    viewers.delete(socket);
    if (viewers.size === 0) {
      viewersByProject.delete(state.projectId);
      const agents = agentsByProject.get(state.projectId);
      if (!agents || agents.size === 0) {
        projectSequences.delete(state.projectId);
      }
    }
  }
}

function shutdownViewer(socket: WebSocket, options: ShutdownOptions): void {
  const state = viewerStates.get(socket);
  if (!state) {
    try {
      if (options.immediateTerminate) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.close(options.code, options.reason);
    } catch { /* ignore */ }
    return;
  }

  if (state.closing) {
    if (options.immediateTerminate && !state.terminated) {
      state.terminated = true;
      if (state.forceCloseTimer) {
        clearTimeout(state.forceCloseTimer);
        state.forceCloseTimer = null;
      }
      try {
        socket.terminate();
      } catch { /* ignore */ }
    }
    return;
  }

  state.closing = true;
  state.closeReason = options.reason;
  state.isDraining = false;

  clearPumpTimers(state);
  removeProjectRegistration(state, socket);
  releaseViewerQueueOnce(state);
  finalizeViewerMetricsOnce(state);
  updateBufferedAmount(state);

  if (options.immediateTerminate) {
    state.terminated = true;
    try {
      socket.terminate();
    } catch { /* ignore */ }
    return;
  }

  // Graceful close followed by bounded forced termination in case peer read loop is paused
  try {
    if (socket.readyState === WebSocket.OPEN) {
      socket.close(options.code, options.reason);
    }
  } catch { /* ignore */ }

  const deadlineMs = options.closeTimeoutMs ?? CLOSE_HANDSHAKE_TIMEOUT_MS;
  state.forceCloseTimer = setTimeout(() => {
    state.forceCloseTimer = null;
    if (!state.cleanedUp && !state.terminated) {
      state.terminated = true;
      try {
        socket.terminate();
      } catch { /* ignore */ }
    }
  }, deadlineMs);
  if (typeof state.forceCloseTimer.unref === "function") {
    state.forceCloseTimer.unref();
  }
}

function cleanupViewerState(socket: WebSocket): void {
  const state = viewerStates.get(socket);
  if (!state || state.cleanedUp) return;

  state.cleanedUp = true;
  state.closing = true;
  state.isDraining = false;

  clearPumpTimers(state);
  if (state.forceCloseTimer) {
    clearTimeout(state.forceCloseTimer);
    state.forceCloseTimer = null;
  }

  releaseViewerQueueOnce(state);
  finalizeViewerMetricsOnce(state);
  removeProjectRegistration(state, socket);

  state.bufferedAmount = 0;
  state.totalPendingBytes = 0;
  viewerStates.delete(socket);
}

// ══════════════════════════════════════════════════════════════════════════
// Diagnostics API
// ══════════════════════════════════════════════════════════════════════════

export interface ViewerDeliveryStats {
  projectId: string;
  supportsBatch: boolean;
  closing: boolean;
  bufferedAmount: number;
  queuedBytes: number;
  totalPendingBytes: number;
  queuedFrames: number;
  queuedEvents: number;
  droppedFrames: number;
  droppedEvents: number;
  droppedBytes: number;
  maxObservedBacklog: number;
  inHighWater: boolean;
  lastDeliveryError: string | null;
}

export interface HubDiagnostics {
  viewers: ViewerDeliveryStats[];
  aggregate: {
    connectedViewers: number;
    closingViewers: number;
    totalQueuedBytes: number;
    totalBufferedAmountBytes: number;
    totalPendingBytes: number;
    closingBufferedAmountBytes: number;
    maxObservedBacklog: number;
    slowViewers: number;
    totalDroppedEvents: number;
    overflowIncidents: number;
    lifetimeDroppedEvents: number;
    lifetimeOverflowIncidents: number;
    lifetimeSlowDisconnects: number;
  };
}

export function getHubDiagnostics(): HubDiagnostics {
  const viewers: ViewerDeliveryStats[] = [];
  let connectedViewers = 0;
  let closingViewers = 0;
  let totalBufferedAmountBytes = 0;
  let totalPendingBytes = 0;
  let closingBufferedAmountBytes = 0;
  let slowViewers = 0;
  let totalDroppedEvents = 0;
  let overflowIncidents = 0;
  let maxBacklog = 0;

  for (const [, state] of viewerStates) {
    updateBufferedAmount(state);

    if (state.closing) {
      closingViewers += 1;
      closingBufferedAmountBytes += state.bufferedAmount;
    } else {
      connectedViewers += 1;
      totalBufferedAmountBytes += state.bufferedAmount;
      totalPendingBytes += state.totalPendingBytes;
      if (state.inHighWater) slowViewers += 1;
      totalDroppedEvents += state.droppedEvents;
      overflowIncidents += state.overflowCount;
      maxBacklog = Math.max(maxBacklog, state.maxObservedBacklog);
    }

    viewers.push({
      projectId: state.projectId,
      supportsBatch: state.supportsBatch,
      closing: state.closing,
      bufferedAmount: state.bufferedAmount,
      queuedBytes: state.queuedBytes,
      totalPendingBytes: state.totalPendingBytes,
      queuedFrames: state.queuedFrames,
      queuedEvents: state.queuedEvents,
      droppedFrames: state.droppedFrames,
      droppedEvents: state.droppedEvents,
      droppedBytes: state.droppedBytes,
      maxObservedBacklog: state.maxObservedBacklog,
      inHighWater: state.inHighWater,
      lastDeliveryError: state.lastDeliveryError,
    });
  }

  return {
    viewers,
    aggregate: {
      connectedViewers,
      closingViewers,
      totalQueuedBytes: globalQueuedBytes,
      totalBufferedAmountBytes,
      totalPendingBytes,
      closingBufferedAmountBytes,
      maxObservedBacklog: maxBacklog,
      slowViewers,
      totalDroppedEvents,
      overflowIncidents,
      lifetimeDroppedEvents: totalDroppedEvents + lifetimeDroppedEventsFromClosed,
      lifetimeOverflowIncidents: overflowIncidents + lifetimeOverflowIncidentsFromClosed,
      lifetimeSlowDisconnects,
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Server initialization
// ══════════════════════════════════════════════════════════════════════════

export interface DebugHubSourceEnrichmentOptions {
  enrichNetworkEvent?: (
    projectId: string,
    event: Record<string, unknown>
  ) => Promise<Record<string, unknown> | null>;
}

export function setupDebugHub(
  httpServer: Server,
  enrichmentOptions: DebugHubSourceEnrichmentOptions = {}
) {
  // ── WebSocket для агента (/agent) ──────────────────────────────────────
  const agentWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  const pendingSourceEnrichment = new Set<string>();

  const scheduleSourceEnrichment = (projectId: string, event: unknown) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    const networkEvent = event as Record<string, unknown>;
    if (!enrichmentOptions.enrichNetworkEvent || networkEvent.type !== "network") return;
    if (typeof networkEvent.id !== "string" || typeof networkEvent.callSiteStack !== "string") return;
    const key = `${projectId}:${networkEvent.id}`;
    if (pendingSourceEnrichment.has(key)) return;
    pendingSourceEnrichment.add(key);
    void enrichmentOptions.enrichNetworkEvent(projectId, networkEvent)
      .then((sourceMetadata) => {
        if (!sourceMetadata) return;
        const enriched = { ...networkEvent, ...sourceMetadata };
        upsertRetainedEvent(projectId, enriched);
        const viewers = viewersByProject.get(projectId);
        if (!viewers) return;
        const serialized = JSON.stringify(enriched);
        const seq = nextSequence(projectId);
        for (const viewer of Array.from(viewers)) {
          const state = viewerStates.get(viewer);
          if (!state || state.closing || viewer.readyState !== WebSocket.OPEN) continue;
          deliverToViewer(state, serialized, false, 1, seq, seq);
        }
      })
      .catch(() => {})
      .finally(() => pendingSourceEnrichment.delete(key));
  };

  agentWss.on("connection", (socket: AgentSocket, req: IncomingMessage) => {
    const { projectId } = extractUrlDetails(req);

    if (!projectId) {
      socket.close(1008, "Missing projectId query param");
      return;
    }

    socket.projectId = projectId;

    if (!agentsByProject.has(projectId)) {
      agentsByProject.set(projectId, new Set());
      projectSequences.set(projectId, 0);
    }
    agentsByProject.get(projectId)!.add(socket);

    // Advertise batching and the always-on call-site capture behavior to new agents.
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            kind: "protocol_control",
            action: "capabilities",
            protocolVersion: 2,
            capabilities: ["event_batch_v1"],
          })
        );
        socket.send(
          JSON.stringify({
            kind: "protocol_control",
            action: "capture_config",
            captureCallSiteStackMode: "all",
          })
        );
      }
    } catch { /* ignore */ }

    socket.on("message", (raw) => {
      const data = raw.toString();
      let parsed: Record<string, unknown> | null = null;
      try {
        const val = JSON.parse(data) as unknown;
        if (!val || typeof val !== "object" || Array.isArray(val)) return;
        parsed = val as Record<string, unknown>;
      } catch {
        return; // Drop malformed JSON
      }

      // Never forward control frames to viewers
      if (parsed.kind === "protocol_control") {
        return;
      }

      if (parsed.kind === "event_batch") {
        if (!isValidBatchFrame(parsed)) return;
        if (parsed.events.length === 0) return;

        const batchStreamId = typeof parsed.streamId === "string" ? parsed.streamId : null;
        for (const ev of parsed.events) {
          upsertRetainedEvent(projectId, ev, batchStreamId);
          scheduleSourceEnrichment(projectId, ev);
        }

        const viewers = viewersByProject.get(projectId);
        if (!viewers || viewers.size === 0) return;

        let legacySerialized: string[] | null = null;

        for (const viewer of Array.from(viewers)) {
          const state = viewerStates.get(viewer);
          if (!state || state.closing || viewer.readyState !== WebSocket.OPEN) continue;

          if (state.supportsBatch) {
            const seq = nextSequence(projectId);
            deliverToViewer(
              state,
              data,
              true,
              parsed.events.length,
              parsed.firstSequence ?? seq,
              parsed.lastSequence ?? seq
            );
          } else {
            // Unwrap for legacy viewers lazily
            if (!legacySerialized) {
              legacySerialized = expandBatchForLegacy(parsed);
            }
            for (const evStr of legacySerialized) {
              const seq = nextSequence(projectId);
              deliverToViewer(state, evStr, false, 1, seq, seq);
            }
          }
        }
        return;
      }

      upsertRetainedEvent(projectId, parsed);
      scheduleSourceEnrichment(projectId, parsed);

      const viewers = viewersByProject.get(projectId);
      if (!viewers || viewers.size === 0) return;

      // Legacy individual event
      const seq = nextSequence(projectId);
      for (const viewer of Array.from(viewers)) {
        const state = viewerStates.get(viewer);
        if (!state || state.closing || viewer.readyState !== WebSocket.OPEN) continue;
        deliverToViewer(state, data, false, 1, seq, seq);
      }
    });

    const cleanupAgent = () => {
      const agents = agentsByProject.get(projectId);
      if (agents) {
        agents.delete(socket);
        if (agents.size === 0) {
          agentsByProject.delete(projectId);
          const viewers = viewersByProject.get(projectId);
          if (!viewers || viewers.size === 0) {
            projectSequences.delete(projectId);
          }
        }
      }
    };

    socket.on("close", cleanupAgent);
    socket.on("error", cleanupAgent);
  });

  // ── WebSocket для viewer (/debug) ──────────────────────────────────────
  const viewerWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  viewerWss.on("connection", (socket: ViewerSocket, req: IncomingMessage) => {
    const { projectId } = extractUrlDetails(req);

    if (!projectId) {
      socket.close(1008, "Missing projectId query param");
      return;
    }

    socket.projectId = projectId;
    socket.supportsBatch = false;

    if (!viewersByProject.has(projectId)) {
      viewersByProject.set(projectId, new Set());
    }
    viewersByProject.get(projectId)!.add(socket);

    const state = createViewerState(socket, projectId);
    viewerStates.set(socket, state);

    // Capability negotiation
    socket.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (
          msg &&
          msg.kind === "protocol_control" &&
          msg.action === "viewer_hello" &&
          msg.protocolVersion === 2 &&
          Array.isArray(msg.capabilities) &&
          msg.capabilities.includes("event_batch_v1")
        ) {
          socket.supportsBatch = true;
          state.supportsBatch = true;
        }
      } catch { /* ignore malformed viewer messages */ }
    });

    const cleanupViewer = () => {
      cleanupViewerState(socket);
    };

    socket.on("close", cleanupViewer);
    socket.on("error", cleanupViewer);
  });

  // ── HTTP upgrade routing ───────────────────────────────────────────────
  httpServer.on("upgrade", (req: IncomingMessage, socket, head) => {
    const { pathname } = extractUrlDetails(req);

    if (pathname === "/agent") {
      agentWss.handleUpgrade(req, socket, head, (ws) => {
        agentWss.emit("connection", ws, req);
      });
    } else if (pathname === "/debug") {
      viewerWss.handleUpgrade(req, socket, head, (ws) => {
        viewerWss.emit("connection", ws, req);
      });
    }
  });
}

// ══════════════════════════════════════════════════════════════════════════
// Protocol helpers
// ══════════════════════════════════════════════════════════════════════════

function extractUrlDetails(req: IncomingMessage): { pathname: string; projectId?: string } {
  if (!req.url) {
    return { pathname: "" };
  }
  try {
    const host = req.headers.host || "127.0.0.1";
    const protocol = (req.socket as { encrypted?: boolean })?.encrypted ? "https" : "http";
    const parsed = new URL(req.url, `${protocol}://${host}`);
    return {
      pathname: parsed.pathname,
      projectId: parsed.searchParams.get("projectId") || undefined,
    };
  } catch {
    const [pathname] = req.url.split("?");
    return { pathname: pathname || "" };
  }
}

function isValidBatchFrame(msg: unknown): msg is EventBatchFrame {
  if (!msg || typeof msg !== "object") return false;
  const frame = msg as Record<string, unknown>;
  return (
    frame.kind === "event_batch" &&
    frame.protocolVersion === 2 &&
    Array.isArray(frame.events)
  );
}
