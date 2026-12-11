// ─── Event types ─────────────────────────────────────────────────────────────

export type ConsoleLevel = "log" | "info" | "warn" | "error";
export type NetworkTransport = "fetch" | "xhr" | "axios";
export type NetworkStatus = "pending" | "success" | "error";
export interface NetworkSourceLocation {
  projectId: string;
  relativePath: string;
  line: number;
  column: number;
  functionName?: string;
  resolution: "source_map" | "metro_symbolication" | "raw_runtime_frame";
}
export type ReduxEventType =
  | "redux.action"
  | "redux.state_diff"
  | "redux.snapshot";

export interface ConsoleEvent {
  id: string;
  type: "console";
  level: ConsoleLevel;
  args: unknown[];
  timestamp: number;
}

export interface NetworkEvent {
  id: string;
  type: "network";
  transport: NetworkTransport;
  method?: string;
  url: string;
  status?: number;
  statusText?: string;
  duration?: number;
  requestBody?: unknown;
  responseBody?: unknown;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  state: NetworkStatus;
  timestamp: number;
  sourceLocation?: NetworkSourceLocation;
}

export interface ReduxActionDescriptor {
  type: string;
  payload?: unknown;
  meta?: unknown;
  error?: boolean;
}

export interface ReduxEvent {
  id: string;
  type: ReduxEventType;
  sequence?: number;
  timestamp: number;
  actionType?: string;
  action?: ReduxActionDescriptor | Record<string, unknown>;
  payload?: unknown;
  meta?: unknown;
  diff?: unknown;
  changedSlices?: string[];
  state?: unknown;
  snapshot?: unknown;
  summary?: string;
  duration?: number;
  correlationId?: string;
  storeId?: string;
}

export interface ErrorEvent {
  id: string;
  type: "error";
  message: string;
  stack?: string;
  source?: string;
  timestamp: number;
}

export type DebugEvent = ConsoleEvent | NetworkEvent | ReduxEvent;

export function isReduxEvent(event: DebugEvent): event is ReduxEvent {
  return isReduxEventType(event.type);
}

export function isReduxEventType(eventType: unknown): eventType is ReduxEventType {
  return (
    eventType === "redux.action" ||
    eventType === "redux.state_diff" ||
    eventType === "redux.snapshot"
  );
}

// ─── Filter ──────────────────────────────────────────────────────────────────

export type DebugFilter = "all" | "console" | "network";

// ─── Agent state ─────────────────────────────────────────────────────────────

export type AgentStatus =
  | "not-installed"
  | "installing"
  | "installed"
  | "error";

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

// ─── Stream Gap ──────────────────────────────────────────────────────────────

export interface StreamGapSummary {
  droppedEvents: number;
  droppedBytes: number;
  droppedFrames: number;
  firstDroppedSequence?: number | null;
  lastDroppedSequence?: number | null;
  timestamp: number;
  acknowledged?: boolean;
}

// ─── Slice state ─────────────────────────────────────────────────────────────

export interface DebugState {
  agentStatus: AgentStatus;
  agentError: string | null;
  connectionStatus: ConnectionStatus;
  events: DebugEvent[];
  filter: DebugFilter;
  /** Файл куда был инжектирован import агента */
  installedInFile: string | null;
  streamGap: StreamGapSummary | null;
  disconnectReason: string | null;
}
