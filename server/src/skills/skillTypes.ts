import { z } from "zod";

export const SKILL_NAME = "codetraxis";
export const SKILL_TEMPLATE_VERSION = "4.8.0";
export const SKILL_SCHEMA_VERSION = 3;

export const LOCAL_API_PREFIX = "/api/skills/v1";
export const LOCAL_NAVIGATION_PREFIX = "/api/navigation/v1";
export const LOCAL_API_MAX_BODY_BYTES = 256 * 1024;
export const LOCAL_API_MAX_RESPONSE_BYTES = 256 * 1024;
export const LOCAL_API_MAX_CONCURRENT_QUERIES = 8;
export const LOCAL_API_DEFAULT_TIMEOUT_MS = 15_000;
export const LOCAL_API_RATE_LIMIT_WINDOW_MS = 10_000;
export const LOCAL_API_RATE_LIMIT_MAX_REQUESTS = 240;
export const LOCAL_API_DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const SUPPORTED_SKILL_CLIENTS = ["codex", "claude", "cursor", "kiro", "antigravity"] as const;
export type SupportedSkillClient = (typeof SUPPORTED_SKILL_CLIENTS)[number];

export const CLIENT_RELATIVE_SKILL_DIRS: Record<SupportedSkillClient, string> = {
  codex: `.agents/skills/${SKILL_NAME}`,
  claude: `.claude/skills/${SKILL_NAME}`,
  cursor: `.cursor/skills/${SKILL_NAME}`,
  kiro: `.kiro/skills/${SKILL_NAME}`,
  antigravity: `.agents/skills/${SKILL_NAME}`,
};

export type LocalApiErrorCode =
  | "SERVER_UNAVAILABLE"
  | "UNAUTHORIZED"
  | "NO_ACTIVE_PROJECT"
  | "PROJECT_NOT_REGISTERED"
  | "PROJECT_INDEX_NOT_READY"
  | "RUNTIME_UNAVAILABLE"
  | "SOURCE_SNAPSHOT_CHANGED"
  | "STALE_INDEX"
  | "INVALID_INPUT"
  | "BUDGET_EXCEEDED"
  | "EXCERPT_UNAVAILABLE"
  | "ACCESS_DENIED"
  | "QUERY_TIMEOUT"
  | "INTERNAL_ERROR";

export interface LocalApiErrorEnvelope {
  error: {
    code: LocalApiErrorCode;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
}

export class LocalApiError extends Error {
  public readonly code: LocalApiErrorCode;
  public readonly retryable: boolean;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: LocalApiErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      httpStatus?: number;
      details?: Record<string, unknown>;
    } = {}
  ) {
    super(message);
    this.name = "LocalApiError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.httpStatus = options.httpStatus ?? defaultHttpStatusForCode(code);
    this.details = options.details;
  }
}

export function defaultHttpStatusForCode(code: LocalApiErrorCode): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401;
    case "ACCESS_DENIED":
      return 403;
    case "NO_ACTIVE_PROJECT":
    case "PROJECT_NOT_REGISTERED":
    case "EXCERPT_UNAVAILABLE":
      return 404;
    case "INVALID_INPUT":
      return 400;
    case "STALE_INDEX":
    case "SOURCE_SNAPSHOT_CHANGED":
      return 409;
    case "BUDGET_EXCEEDED":
      return 429;
    case "SERVER_UNAVAILABLE":
    case "PROJECT_INDEX_NOT_READY":
    case "RUNTIME_UNAVAILABLE":
      return 503;
    case "QUERY_TIMEOUT":
      return 504;
    case "INTERNAL_ERROR":
    default:
      return 500;
  }
}

export function normalizeLocalApiError(err: unknown): {
  status: number;
  envelope: LocalApiErrorEnvelope;
} {
  if (err instanceof LocalApiError) {
    return {
      status: err.httpStatus,
      envelope: {
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          ...(err.details ? { details: err.details } : {}),
        },
      },
    };
  }

  if (err instanceof Error) {
    const anyErr = err as Error & { code?: unknown };
    const rawCode = typeof anyErr.code === "string" ? anyErr.code : "";
    if (rawCode === "STAGE_ABORTED" || err.name === "AbortError") {
      return {
        status: 504,
        envelope: {
          error: {
            code: "QUERY_TIMEOUT",
            message: "Local query cancelled or timed out before completion.",
            retryable: true,
          },
        },
      };
    }
    if (rawCode === "PROJECT_NOT_INITIALIZED") {
      return {
        status: 503,
        envelope: {
          error: {
            code: "PROJECT_INDEX_NOT_READY",
            message: "Project index is still initializing.",
            retryable: true,
          },
        },
      };
    }
    if (rawCode === "SOURCE_SNAPSHOT_CHANGED") {
      return {
        status: 409,
        envelope: {
          error: {
            code: "SOURCE_SNAPSHOT_CHANGED",
            message: "Source files changed while project evidence was being assembled.",
            retryable: true,
          },
        },
      };
    }
    if (rawCode === "PROJECT_CLOSING") {
      return {
        status: 404,
        envelope: {
          error: {
            code: "PROJECT_NOT_REGISTERED",
            message: "Project is closing or no longer available.",
            retryable: false,
          },
        },
      };
    }
    return {
      status: 500,
      envelope: {
        error: {
          code: "INTERNAL_ERROR",
          message: err.message || "Unexpected internal local query API error.",
          retryable: false,
        },
      },
    };
  }

  return {
    status: 500,
    envelope: {
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected internal local query API error.",
        retryable: false,
      },
    },
  };
}

export const KNOWLEDGE_UNIT_TYPES = [
  "file",
  "symbol",
  "module",
  "directory",
  "external_package",
  "documentation",
  "project_overview",
] as const;

export const GRAPH_EDGE_TYPES = [
  "contains_directory",
  "contains_file",
  "declares_symbol",
  "contains_symbol",
  "imports_module",
  "reexports_module",
  "depends_on_package",
  "imports_symbol",
  "calls_symbol",
  "references_symbol",
  "binds_handler",
  "renders_component",
  "dispatches_thunk",
  "unresolved_dependency",
] as const;

export const ProjectIdSchema = z.string().min(1).max(128).optional();
const EvidenceFacetSchema = z.enum(["identity","definition","implementation","usages","direct_callers","upward_call_chain","dependencies","dependents","tests","configuration","errors","static_evidence","runtime_evidence","trigger_conditions"]);
const StructuredTaskSchema = z.object({
  targets:z.array(z.object({kind:z.enum(["symbol","file","literal","http_endpoint","free_text"]),value:z.string().min(1).max(512),method:z.string().min(1).max(16).optional()})).max(16).optional(),
  facets:z.array(EvidenceFacetSchema).max(14).optional(),excludeFacets:z.array(EvidenceFacetSchema).max(14).optional(),
  includePaths:z.array(z.string().min(1).max(512)).max(16).optional(),excludePaths:z.array(z.string().min(1).max(512)).max(16).optional(),includeRuntime:z.boolean().optional(),
}).optional();

export const SearchRequestSchema = z.object({
  projectId: ProjectIdSchema,
  query: z.string().min(1).max(300),
  unitTypes: z.array(z.enum(KNOWLEDGE_UNIT_TYPES)).max(7).optional(),
  language: z.string().min(1).max(64).optional(),
  fileRole: z.string().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  includeGraphExpansion: z.boolean().optional(),
  includeDocs: z.boolean().optional(),
  includePackages: z.boolean().optional(),
});

export const ContextRequestSchema = z.object({
  projectId: ProjectIdSchema,
  view: z.enum(["navigation", "contextPack"]).optional(),
  query: z.string().min(1).max(500),
  task: StructuredTaskSchema,
  focusPaths: z.array(z.string().min(1).max(512)).max(12).optional(),
  focusSymbols: z.array(z.string().min(1).max(200)).max(12).optional(),
  maxTokens: z.number().int().min(400).max(24_000).optional(),
  maxFiles: z.number().int().min(1).max(30).optional(),
  maxSymbols: z.number().int().min(1).max(60).optional(),
  maxExcerpts: z.number().int().min(0).max(24).optional(),
  maxDocExcerpts: z.number().int().min(0).max(10).optional(),
  maxGraphDepth: z.number().int().min(0).max(3).optional(),
  unitTypes: z.array(z.enum(KNOWLEDGE_UNIT_TYPES)).max(7).optional(),
  includeRuntime: z.boolean().optional(),
  correlateRuntime: z.boolean().optional(),
  runtimeStreamId: z.string().min(1).max(128).optional(),
});

export const FindSymbolRequestSchema = z.object({
  projectId: ProjectIdSchema,
  query: z.string().max(200).optional(),
  exact: z.boolean().optional(),
  kind: z.string().max(64).optional(),
  semanticRole: z.string().max(64).optional(),
  exportedOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

export const InspectionFocusSchema = z.object({
  task: z.string().trim().min(1).max(2000),
  obligation: z.string().trim().min(1).max(300).optional(),
  symbolId: z.string().regex(/^(?:sym:)?[A-Za-z0-9_-]{1,128}$/).optional(),
  range: z.object({startLine:z.number().int().positive(), endLine:z.number().int().positive()}).strict()
    .refine(range => range.startLine <= range.endLine, "Invalid source range").optional(),
  maxBytes: z.number().int().min(1600).max(64000).optional(),
}).strict();
export type InspectionFocus = z.infer<typeof InspectionFocusSchema>;

export const FileContextRequestSchema = z.object({
  view: z.enum(["inventory","focused"]).optional(),
  focus: InspectionFocusSchema.optional(),
  projectId: ProjectIdSchema,
  fileId: z.number().int().positive().optional(),
  relativePath: z.string().min(1).max(512).optional(),
  maxTokens: z.number().int().min(300).max(16_000).optional(),
  maxSymbols: z.number().int().min(1).max(60).optional(),
  maxExcerpts: z.number().int().min(1).max(12).optional(),
});

export const GraphPathRequestSchema = z.object({
  projectId: ProjectIdSchema,
  includeSource: z.boolean().optional(),
  fromPath: z.string().max(512).optional(),
  toPath: z.string().max(512).optional(),
  fromSymbol: z.string().max(200).optional(),
  toSymbol: z.string().max(200).optional(),
  fromFileId: z.number().int().positive().optional(),
  toFileId: z.number().int().positive().optional(),
  fromNodeId: z.string().max(256).optional(),
  toNodeId: z.string().max(256).optional(),
  maxDepth: z.number().int().min(1).max(5).optional(),
  direction: z.enum(["outgoing", "both"]).optional(),
  edgeTypes: z.array(z.enum(GRAPH_EDGE_TYPES)).max(GRAPH_EDGE_TYPES.length).optional(),
});

export const GraphNeighborsRequestSchema = z.object({
  projectId: ProjectIdSchema,
  symbol: z.string().max(200).optional(),
  nodeId: z.string().max(256).optional(),
  fileId: z.number().int().positive().optional(),
  relativePath: z.string().max(512).optional(),
  direction: z.enum(["outgoing", "incoming", "both"]).optional(),
  depth: z.number().int().min(1).max(2).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export interface ProjectHealthSummary {
  projectId: string | null;
  projectName: string;
  revision: number | null;
  ready: boolean;
  status: "ready" | "indexing" | "partial" | "stale" | "not_ready" | "unavailable";
  stale: boolean;
  staleStages: string[];
  failedStages: string[];
}

export const BaseResponseEnvelopeSchema = z.object({
  apiVersion: z.literal(1),
  project: z.object({
    projectId: z.string().nullable(),
    projectName: z.string(),
    revision: z.number().nullable(),
    ready: z.boolean(),
    status: z.enum(["ready", "indexing", "partial", "stale", "not_ready", "unavailable"]),
    stale: z.boolean(),
    staleStages: z.array(z.string()),
    failedStages: z.array(z.string()),
  }),
}).passthrough();

/**
 * Ensures any JSON response emitted by /api/skills/v1/* is strictly bounded in byte length.
 */
export function buildBoundedJsonPayload(
  payload: Record<string, unknown>,
  maxBytes: number = LOCAL_API_MAX_RESPONSE_BYTES
): Record<string, unknown> {
  const envelope = { apiVersion: 1, ...payload };
  const parsed = BaseResponseEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    throw new LocalApiError("INTERNAL_ERROR", "Response envelope failed schema validation.", {
      retryable: false,
    });
  }

  let serialized = JSON.stringify(envelope);
  let byteLen = Buffer.byteLength(serialized, "utf8");
  if (byteLen <= maxBytes) {
    return envelope;
  }

  const bounded: Record<string, unknown> = { ...envelope };
  const trimKeys = [
    "items",
    "excerpts",
    "relationships",
    "candidates",
    "matches",
    "dependencies",
    "dependents",
    "units",
    "symbols",
    "imports",
    "exports",
    "nodes",
    "edges",
    "citations",
    "omittedItems",
  ];

  for (const key of trimKeys) {
    const val = bounded[key];
    if (!Array.isArray(val) || val.length === 0) continue;
    while (val.length > 0 && byteLen > maxBytes) {
      val.pop();
      bounded.responseTruncated = true;
      serialized = JSON.stringify(bounded);
      byteLen = Buffer.byteLength(serialized, "utf8");
    }
    if (byteLen <= maxBytes) break;
  }

  // Also check nested contextPack / overview object arrays when oversized
  for (const nestedKey of ["contextPack", "overview"]) {
    const nested = bounded[nestedKey];
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) continue;
    const nestedCopy = { ...(nested as Record<string, unknown>) };
    for (const key of trimKeys) {
      const val = nestedCopy[key];
      if (!Array.isArray(val) || val.length === 0) continue;
      while (val.length > 0 && byteLen > maxBytes) {
        val.pop();
        nestedCopy.responseTruncated = true;
        bounded[nestedKey] = nestedCopy;
        bounded.responseTruncated = true;
        serialized = JSON.stringify(bounded);
        byteLen = Buffer.byteLength(serialized, "utf8");
      }
      if (byteLen <= maxBytes) break;
    }
  }

  if (byteLen > maxBytes) {
    throw new LocalApiError(
      "BUDGET_EXCEEDED",
      `Response payload (${byteLen} bytes) exceeds local API limit (${maxBytes} bytes). Narrow query or maxTokens.`,
      { retryable: false, httpStatus: 413, details: { payloadBytes: byteLen, maxBytes } }
    );
  }

  return bounded;
}
