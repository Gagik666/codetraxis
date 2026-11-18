import express, { type Request, type Response, type Router } from "express";
import type { z } from "zod";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import {
  cleanupLocalRuntimeFiles,
  enforceLocalApiHttpSecurity,
  LocalApiExecutionGuard,
  type LocalApiSecurityConfig,
} from "./localApiSecurity";
import { ProjectQueryService } from "./projectQueryService";
import {
  buildBoundedJsonPayload,
  ContextRequestSchema,
  FileContextRequestSchema,
  FindSymbolRequestSchema,
  GraphNeighborsRequestSchema,
  GraphPathRequestSchema,
  LOCAL_API_MAX_BODY_BYTES,
  LocalApiError,
  normalizeLocalApiError,
  SearchRequestSchema,
} from "./skillTypes";

export interface SkillsHttpRouterHandle {
  router: Router;
  securityConfig: LocalApiSecurityConfig;
  queryService: ProjectQueryService;
  close(): Promise<void>;
}

function parseWithSchema<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  raw: unknown
): z.infer<TSchema> {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new LocalApiError("INVALID_INPUT", "Request validation failed.", {
      retryable: false,
      details: {
        issues: res.error.issues.slice(0, 8).map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
    });
  }
  return res.data;
}

function getOptionalQueryString(req: Request, key: string): string | undefined {
  const val = req.query[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function getOptionalQueryPositiveInt(req: Request, key: string, max: number): number | undefined {
  const raw = getOptionalQueryString(req, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0 || num > max) {
    throw new LocalApiError("INVALID_INPUT", `Query parameter '${key}' must be an integer between 1 and ${max}.`);
  }
  return num;
}

function getOptionalQueryBoolean(req: Request, key: string): boolean | undefined {
  const raw = getOptionalQueryString(req, key);
  if (raw === undefined) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new LocalApiError("INVALID_INPUT", `Query parameter '${key}' must be a boolean.`);
}

export function createSkillsHttpRouter(options: {
  lifecycle: ProjectLifecycleController;
  securityConfig: LocalApiSecurityConfig;
}): SkillsHttpRouterHandle {
  const { lifecycle, securityConfig } = options;
  const router = express.Router();
  const guard = new LocalApiExecutionGuard(securityConfig);
  const queryService = new ProjectQueryService(lifecycle);

  router.use(express.json({ limit: LOCAL_API_MAX_BODY_BYTES }));

  // Handle oversized / malformed JSON parse errors cleanly with normalized envelope
  router.use((err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    if (err instanceof Error) {
      const anyErr = err as Error & { type?: string; status?: number };
      if (anyErr.type === "entity.too.large" || anyErr.status === 413) {
        res.status(413).json({
          error: {
            code: "BUDGET_EXCEEDED",
            message: `Request body exceeds limit (${LOCAL_API_MAX_BODY_BYTES} bytes).`,
            retryable: false,
          },
        });
        return;
      }
      if (anyErr.type === "entity.parse.failed" || anyErr.status === 400) {
        res.status(400).json({
          error: {
            code: "INVALID_INPUT",
            message: "Malformed JSON request payload.",
            retryable: false,
          },
        });
        return;
      }
    }
    next(err);
  });

  // Enforce Host/Origin, Bearer capability token, expiration, and un-spoofable rate limits
  router.use((req: Request, res: Response, next) => {
    if (!enforceLocalApiHttpSecurity(req, res, securityConfig)) {
      return;
    }
    const bucketKey = `${req.ip ?? "127.0.0.1"}:${securityConfig.serverInstanceId}`;
    if (!guard.checkHttpRateLimit(bucketKey)) {
      res.status(429).json({
        error: {
          code: "BUDGET_EXCEEDED",
          message: "Rate limit exceeded for CodeTraxis local skills API.",
          retryable: true,
        },
      });
      return;
    }
    next();
  });

  const handleRoute =
    (fn: (req: Request, signal: AbortSignal) => Promise<Record<string, unknown>>) =>
    async (req: Request, res: Response) => {
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      try {
        const rawPayload = await guard.runQuery((signal) => fn(req, signal), {
          externalSignal: ac.signal,
        });
        const bounded = buildBoundedJsonPayload(rawPayload);
        res.json(bounded);
      } catch (err) {
        const { status, envelope } = normalizeLocalApiError(err);
        if (!res.headersSent) {
          res.status(status).json(envelope);
        }
      }
    };

  router.get(
    "/status",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      return queryService.getStatus(projectId);
    })
  );

  router.get(
    "/overview",
    handleRoute(async (req, signal) => {
      const projectId = getOptionalQueryString(req, "projectId");
      const maxTokens = getOptionalQueryPositiveInt(req, "maxTokens", 8000);
      return queryService.getOverview({ projectId, maxTokens }, signal);
    })
  );

  router.post(
    "/search",
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(SearchRequestSchema, req.body ?? {});
      return queryService.searchKnowledge(input, signal);
    })
  );

  router.post(
    "/context",
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(ContextRequestSchema, req.body ?? {});
      return queryService.buildContext(input, signal);
    })
  );

  router.post(
    "/symbols/find",
    handleRoute(async (req) => {
      const input = parseWithSchema(FindSymbolRequestSchema, req.body ?? {});
      return queryService.findSymbols(input);
    })
  );

  router.get(
    "/symbols/:symbolId",
    handleRoute(async (req, signal) => {
      const rawParam = Array.isArray(req.params.symbolId)
        ? req.params.symbolId[0]
        : req.params.symbolId;
      const symbolId = rawParam ? decodeURIComponent(rawParam) : "";
      const projectId = getOptionalQueryString(req, "projectId");
      const maxTokens = getOptionalQueryPositiveInt(req, "maxTokens", 16_000);
      const maxExcerpts = getOptionalQueryPositiveInt(req, "maxExcerpts", 16);
      return queryService.getSymbolContext(
        { projectId, symbolId, maxTokens, maxExcerpts },
        signal
      );
    })
  );

  router.post(
    "/files/context",
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(FileContextRequestSchema, req.body ?? {});
      return queryService.getFileContext(input, signal);
    })
  );

  router.get(
    "/files/:fileId/dependencies",
    handleRoute(async (req) => {
      const rawParam = Array.isArray(req.params.fileId)
        ? req.params.fileId[0]
        : req.params.fileId;
      const fileId = Number(rawParam);
      if (!Number.isInteger(fileId) || fileId <= 0) {
        throw new LocalApiError("INVALID_INPUT", "fileId route parameter must be a positive integer.");
      }
      const projectId = getOptionalQueryString(req, "projectId");
      const includeTypeOnly = getOptionalQueryBoolean(req, "includeTypeOnly");
      const includeUnresolved = getOptionalQueryBoolean(req, "includeUnresolved");
      const limit = getOptionalQueryPositiveInt(req, "limit", 200);
      return queryService.getFileDependencies({
        projectId,
        fileId,
        includeTypeOnly,
        includeUnresolved,
        limit,
      });
    })
  );

  router.get(
    "/files/:fileId/dependents",
    handleRoute(async (req) => {
      const rawParam = Array.isArray(req.params.fileId)
        ? req.params.fileId[0]
        : req.params.fileId;
      const fileId = Number(rawParam);
      if (!Number.isInteger(fileId) || fileId <= 0) {
        throw new LocalApiError("INVALID_INPUT", "fileId route parameter must be a positive integer.");
      }
      const projectId = getOptionalQueryString(req, "projectId");
      const includeTypeOnly = getOptionalQueryBoolean(req, "includeTypeOnly");
      const limit = getOptionalQueryPositiveInt(req, "limit", 200);
      return queryService.getFileDependents({
        projectId,
        fileId,
        includeTypeOnly,
        limit,
      });
    })
  );

  router.post(
    "/graph/path",
    handleRoute(async (req) => {
      const input = parseWithSchema(GraphPathRequestSchema, req.body ?? {});
      return queryService.traceGraphPath(input);
    })
  );

  router.post(
    "/graph/neighbors",
    handleRoute(async (req) => {
      const input = parseWithSchema(GraphNeighborsRequestSchema, req.body ?? {});
      return queryService.getGraphNeighbors(input);
    })
  );

  router.get(
    "/runtime/network",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      const method = getOptionalQueryString(req, "method");
      const status = getOptionalQueryString(req, "status");
      const state = getOptionalQueryString(req, "state");
      const search = getOptionalQueryString(req, "search");
      const limit = getOptionalQueryPositiveInt(req, "limit", 100);
      const offsetRaw = getOptionalQueryString(req, "offset");
      const offset = offsetRaw !== undefined ? Number(offsetRaw) : undefined;
      if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
        throw new LocalApiError("INVALID_INPUT", "Query parameter 'offset' must be a non-negative integer.");
      }
      return queryService.getRuntimeNetworkEvents({
        projectId,
        method,
        status,
        state,
        search,
        limit,
        offset,
      });
    })
  );

  router.get(
    "/runtime/console",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      const level = getOptionalQueryString(req, "level");
      const search = getOptionalQueryString(req, "search");
      const limit = getOptionalQueryPositiveInt(req, "limit", 100);
      const offsetRaw = getOptionalQueryString(req, "offset");
      const offset = offsetRaw !== undefined ? Number(offsetRaw) : undefined;
      if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
        throw new LocalApiError("INVALID_INPUT", "Query parameter 'offset' must be a non-negative integer.");
      }
      return queryService.getRuntimeConsoleEvents({
        projectId,
        level,
        search,
        limit,
        offset,
      });
    })
  );

  // Explicit 404 JSON envelope for unknown routes under /api/skills/v1
  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: "INVALID_INPUT",
        message: "Unknown CodeTraxis local skills API endpoint.",
        retryable: false,
      },
    });
  });

  return {
    router,
    securityConfig,
    queryService,
    close: async () => {
      cleanupLocalRuntimeFiles(securityConfig);
    },
  };
}
