import {focusedByteLimit} from "./evidencePages";
import { createHash } from "node:crypto";
import {recordDiagnostic} from "../mcp/diagnostics";
import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import {
  cleanupLocalRuntimeFiles,
  enforceLocalApiHttpSecurity,
  LocalApiExecutionGuard,
  type LocalApiSecurityConfig,
} from "./localApiSecurity";
import { ProjectQueryService } from "./projectQueryService";
import { ProjectCredentials } from "./projectCredentials";
import { isNativeNavigationRequest, type LocalNavigationAccess } from "./localNavigationAccess";
import { redactSensitiveText } from "../utils/security/secretRedactor";
import {
  buildBoundedJsonPayload,
  ContextRequestSchema,
  FileContextRequestSchema,
  FindSymbolRequestSchema,
  GraphNeighborsRequestSchema,
  GraphPathRequestSchema,
  LOCAL_API_MAX_BODY_BYTES,
  LOCAL_NAVIGATION_PREFIX,
  LocalApiError,
  normalizeLocalApiError,
  SearchRequestSchema,
} from "./skillTypes";

const shellTokens = 2200;
function shellRequest(req: Request) {
  return req.get("X-CodeTraxis-Transport") === "shell";
}
function transportBudget(req: Request, requested?: number) {
  return shellRequest(req) ? Math.min(requested ?? shellTokens, shellTokens) : requested;
}

const continuationSchema = z.object({
  projectId: z.string().min(1).max(128),
  cursor: z.string().regex(/^[a-f0-9-]{36}\.\d{1,6}$/),
  maxTokens: z.number().int().min(400).max(24_000).optional(),
}).strict();

const localPostSchemas = new Map<string, z.ZodTypeAny>([
  ["/context/continue", continuationSchema],
  ["/context", ContextRequestSchema.omit({ includeRuntime: true, correlateRuntime: true, runtimeStreamId: true, task: true }).strict()],
  ["/search", SearchRequestSchema.strict()],
  ["/symbols/find", FindSymbolRequestSchema.extend({ limit: z.number().int().min(1).max(100).optional() }).strict()],
  ["/files/context", FileContextRequestSchema.strict().refine(
    input => (input.fileId === undefined && input.relativePath === undefined && !!input.focus?.symbolId) ||
      ((input.fileId === undefined) !== (input.relativePath === undefined)),
    "Supply exactly one file selector."
  )],
  ["/graph/path", GraphPathRequestSchema.strict()],
  ["/graph/neighbors", GraphNeighborsRequestSchema.strict()],
  ["/literals/search", z.object({ projectId: z.string().max(128), query: z.string().min(1).max(256), limit: z.number().int().min(1).max(40).optional() }).strict()],
]);

function localGetParameters(path: string): readonly string[] | undefined {
  if (path === "/status") return ["projectId"];
  if (/^\/symbols\/(?:sym(?::|%3[Aa]))?[A-Za-z0-9_-]{1,128}\/references$/.test(path)) return ["projectId", "limit", "includeSource"];
  if (/^\/symbols\/(?:sym(?::|%3[Aa]))?[A-Za-z0-9_-]{1,128}$/.test(path)) return ["projectId", "maxTokens", "maxExcerpts"];
  if (/^\/files\/[1-9][0-9]{0,15}\/(dependencies|dependents)$/.test(path)) {
    if (!Number.isSafeInteger(Number(path.split("/")[2]))) return undefined;
    return ["projectId", "includeTypeOnly", "includeUnresolved", "limit"];
  }
  return undefined;
}

// Express has already decoded this path parameter. Graph nodes use sym:<symbolId>.
function symbolRouteId(value: unknown): string {
  const id = typeof value === "string" ? value.replace(/^sym:/, "") : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new LocalApiError("INVALID_INPUT", "Provide a symbolId or a sym: node ID.");
  }
  return id;
}

function redactNavigationResult(value: unknown): unknown {
  if (typeof value === "string") return redactSensitiveText(value).text;
  if (Array.isArray(value)) return value.map(redactNavigationResult);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactNavigationResult(child)]));
}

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
  localNavigation?: LocalNavigationAccess;
}): SkillsHttpRouterHandle {
  const { lifecycle, securityConfig } = options;
  const router = express.Router();
  const guard = new LocalApiExecutionGuard(securityConfig);
  const queryService = new ProjectQueryService(lifecycle);
  const navigationQueries = new ProjectQueryService(lifecycle);
  const contextSurface = (req: Request) => isLocal(req) ? navigationQueries : queryService;
  const credentials = new ProjectCredentials();
  const readOnlyPosts = new Set(localPostSchemas.keys());
  const localGuard = new LocalApiExecutionGuard(securityConfig);
  const isLocal = (req: Request) => req.baseUrl.toLowerCase() === LOCAL_NAVIGATION_PREFIX;
  const deny = (res: Response, error: LocalApiError) => {
    const { status, envelope } = normalizeLocalApiError(error);
    res.status(status).json(envelope);
  };

  router.use((req, res, next) => {
    if (!isLocal(req)) return next();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!isNativeNavigationRequest(req)) {
      return deny(res, new LocalApiError("ACCESS_DENIED", "Local navigation requires a native loopback request."));
    }
    if (!localGuard.checkHttpRateLimit("local-navigation")) {
      return deny(res, new LocalApiError("BUDGET_EXCEEDED", "Local navigation rate limit exceeded."));
    }
    if (req.method === "GET" && localGetParameters(req.path)) return next();
    if (req.method === "POST" && localPostSchemas.has(req.path)) {
      if (req.is("application/json") && (!req.headers["content-encoding"] || req.headers["content-encoding"] === "identity")) return next();
      return deny(res, new LocalApiError("INVALID_INPUT", "Send application/json."));
    }
    res.status(404).json({ error: { code: "INVALID_INPUT", message: "Endpoint is not available for local navigation.", retryable: false } });
  });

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
    if (isLocal(req)) {
      try {
        const post = req.method === "POST";
        const projectId = post ? req.body?.projectId : req.query.projectId;
        if (post) {
          if (Object.keys(req.query).length) throw new LocalApiError("INVALID_INPUT", "Use JSON body parameters for POST.");
          parseWithSchema(localPostSchemas.get(req.path)!, req.body);
        } else {
          if (req.body !== undefined) throw new LocalApiError("INVALID_INPUT", "GET requests do not support a body.");
          const allowed = localGetParameters(req.path)!;
          for (const [key, value] of Object.entries(req.query)) {
            if (!allowed.includes(key) || typeof value !== "string" ||
                (key !== "projectId" && !(/^(?:includeTypeOnly|includeUnresolved|includeSource)$/.test(key)
                  ? /^(?:true|false|0|1)$/.test(value) : /^[1-9][0-9]{0,5}$/.test(value)))) {
              throw new LocalApiError("INVALID_INPUT", "Invalid navigation query parameter.");
            }
          }
        }
        if (typeof projectId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(projectId)) {
          throw new LocalApiError("INVALID_INPUT", "An explicit projectId is required.");
        }
        if (!options.localNavigation?.permits(projectId, req) ||
            !lifecycle.listOpenProjects().some(project => project.projectId === projectId)) {
          throw new LocalApiError("ACCESS_DENIED", "Local navigation access is disabled for this project.");
        }
        const traceFile = options.localNavigation.traceFile(projectId);
        if (traceFile) {
          const started = performance.now();
          res.once("finish", () => {
            if (options.localNavigation?.traceFile(projectId) !== traceFile) return;
            recordDiagnostic(traceFile, {
            transport: ["mcp","mcp-probe"].includes(req.get("X-CodeTraxis-Transport") ?? "")
              ? req.get("X-CodeTraxis-Transport") : "rest",
            endpoint:req.route?.path, status:res.statusCode, durationMs:Math.round(performance.now()-started),
            requestBytes:Number(req.get("content-length") ?? 0), responseBytes:Number(res.get("content-length") ?? 0),
            ...res.locals.evidenceTrace,
            });
          });
        }
        res.locals.localNavigationProject = projectId;
        return next();
      } catch (error) {
        const { status, envelope } = normalizeLocalApiError(error);
        res.status(status).json(envelope);
        return;
      }
    }
    const grant = credentials.authenticate(req.headers.authorization);
    res.setHeader("Cache-Control", "no-store");
    if (!enforceLocalApiHttpSecurity(req, res, securityConfig, () => Boolean(grant))) {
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
    if (grant) {
      const isGet = req.method === "GET" || req.method === "HEAD";
      const path = req.path.toLowerCase().replace(/\/$/, "");
      const allowedMethod = isGet || (req.method === "POST" && readOnlyPosts.has(path));
      const projectId = isGet ? req.query.projectId : req.body?.projectId;
      const alternate = isGet ? req.body?.projectId : req.query.projectId;
      if (!allowedMethod || path.startsWith("/credentials") || projectId !== grant.projectId ||
          (alternate !== undefined && alternate !== grant.projectId)) {
        const { status, envelope } = normalizeLocalApiError(new LocalApiError("ACCESS_DENIED",
          "Agent credentials are read-only and require their exact projectId."));
        res.status(status).json(envelope);
        return;
      }
    }
    next();
  });

  const handleRoute =
    (fn: (req: Request, signal: AbortSignal) => Promise<Record<string, unknown>>, projectEnvelope = true) =>
    async (req: Request, res: Response) => {
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      try {
        const localProject = res.locals.localNavigationProject as string | undefined;
        const rawPayload = await (localProject ? localGuard : guard).runQuery((signal) => fn(req, signal), {
          externalSignal: ac.signal,
        });
        if (localProject && !options.localNavigation?.permits(localProject, req)) {
          throw new LocalApiError("ACCESS_DENIED", "Local navigation access was revoked.");
        }
        const result = localProject ? redactNavigationResult(rawPayload) as Record<string, unknown> : rawPayload;
        const bounded = projectEnvelope ? buildBoundedJsonPayload(result) : { apiVersion: 1, ...result };
        if (localProject && options.localNavigation?.traceFile(localProject)) {
          const json = JSON.stringify(bounded);
          const groups: Record<string,number> = {};
          for (const part of [result, result.contextPack, result.navigation]) {
            if (!part || typeof part !== "object") continue;
            for (const key of ["excerpts","relationships","evidence","source","nodes","edges","matches","files","symbols","results"]) {
              const items = (part as Record<string,unknown>)[key];
              if (Array.isArray(items)) groups[key] = (groups[key] ?? 0) + items.length;
            }
          }
          res.locals.evidenceTrace = {responseSha256:createHash("sha256").update(json).digest("hex"),
            revision:(result.project as {revision?:number})?.revision,
            evidenceCounts:groups};
        }
        if (localProject && req.get("X-CodeTraxis-Transport") === "mcp") options.localNavigation?.observeBridge(localProject);
        const limit = (rawPayload as { [focusedByteLimit]?:number })[focusedByteLimit];
        if (limit !== undefined) {
          const json = JSON.stringify(bounded);
          if (Buffer.byteLength(json) > limit) throw new LocalApiError("BUDGET_EXCEEDED", "Focused response exceeds delivery budget.");
          res.type("application/json").send(json);
        } else if (shellRequest(req) && projectEnvelope) {
          const json = JSON.stringify(bounded);
          if (Buffer.byteLength(json) > shellTokens * 4) {
            throw new LocalApiError("BUDGET_EXCEEDED", "Response exceeds the shell budget. Narrow the target or lower the result limit.");
          }
          res.type("application/json").send(json);
        } else {
          res.json(bounded);
        }
      } catch (err) {
        delete res.locals.evidenceTrace;
        const { status, envelope } = normalizeLocalApiError(err);
        if (!res.headersSent) {
          res.status(status).json(envelope);
        }
      }
    };

  // Only the server credential reaches these routes. Operators provision hosts
  // without sharing the server-wide credential or writing secrets into Skills.
  router.post("/credentials", handleRoute(async (req) => {
    const { projectId, ttlSeconds = 3_600 } = req.body ?? {};
    if (typeof projectId !== "string" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3_600) {
      throw new LocalApiError("INVALID_INPUT", "Provide projectId and an optional ttlSeconds from 1 to 3600.");
    }
    if (!lifecycle.listOpenProjects().some(project => project.projectId === projectId)) {
      throw new LocalApiError("PROJECT_NOT_REGISTERED", "The selected project is not registered.");
    }
    return credentials.issue(projectId, ttlSeconds, securityConfig.expiresAtMs);
  }, false));

  router.delete("/credentials/:credentialId", handleRoute(async (req) => {
    const id = req.params.credentialId;
    return { revoked: typeof id === "string" && credentials.revoke(id) };
  }, false));

  router.get(
    "/status",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      const result = await queryService.getStatus(projectId);
      return isLocal(req) ? { project: result.project } : result;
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

  router.post("/context/continue", handleRoute(async (req, signal) => {
    const input = parseWithSchema(continuationSchema, req.body);
    return contextSurface(req).continueEvidence({...input, maxTokens: transportBudget(req, input.maxTokens)}, signal);
  }));

  router.post(
    "/context",
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(ContextRequestSchema, req.body ?? {});
      input.maxTokens = transportBudget(req, input.maxTokens);
      if (input.view === "navigation") {
        if (input.includeRuntime || input.task?.includeRuntime) {
          throw new LocalApiError("INVALID_INPUT", "Use the ContextPack view for runtime evidence.");
        }
        return contextSurface(req).navigate(input, signal);
      }
      return contextSurface(req).buildContext(input, signal);
    })
  );

  router.post(
    "/symbols/find",
    handleRoute(async (req) => {
      const input = parseWithSchema(FindSymbolRequestSchema, req.body ?? {});
      return queryService.findSymbols(input);
    })
  );

  router.get("/symbols/:symbolId/references", handleRoute(async (req, signal) => {
    const symbolId = symbolRouteId(req.params.symbolId);
    return queryService.findSymbolReferences({
      projectId: getOptionalQueryString(req, "projectId"), symbolId,
      limit: getOptionalQueryPositiveInt(req, "limit", 40),
      includeSource: getOptionalQueryBoolean(req, "includeSource"),
      responseByteLimit: shellRequest(req) ? shellTokens * 4 : undefined,
    }, signal);
  }));

  router.post("/literals/search", handleRoute(async (req) => {
    const input = parseWithSchema(localPostSchemas.get("/literals/search")!, req.body) as {
      projectId: string; query: string; limit?: number;
    };
    if (redactSensitiveText(input.query).redacted) {
      throw new LocalApiError("INVALID_INPUT", "Credential-like literals cannot be queried.");
    }
    return queryService.findLiteralLocations(input);
  }));

  router.get(
    "/symbols/:symbolId",
    handleRoute(async (req, signal) => {
      const symbolId = symbolRouteId(req.params.symbolId);
      const projectId = getOptionalQueryString(req, "projectId");
      const maxTokens = getOptionalQueryPositiveInt(req, "maxTokens", 16_000);
      const maxExcerpts = getOptionalQueryPositiveInt(req, "maxExcerpts", 16);
      return queryService.getSymbolContext(
        { projectId, symbolId, maxTokens: transportBudget(req, maxTokens), maxExcerpts },
        signal
      );
    })
  );

  router.post(
    "/files/context",
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(FileContextRequestSchema, req.body ?? {});
      return contextSurface(req).getFileContext({...input, maxTokens: transportBudget(req, input.maxTokens)}, signal);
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
    handleRoute(async (req, signal) => {
      const input = parseWithSchema(GraphPathRequestSchema, req.body ?? {});
      return queryService.traceGraphPath(input, signal);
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
      const streamId = getOptionalQueryString(req, "streamId");
      const search = getOptionalQueryString(req, "search");
      const correlate = getOptionalQueryBoolean(req, "correlate");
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
        streamId,
        search,
        correlate,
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
      const streamId = getOptionalQueryString(req, "streamId");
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
        streamId,
        search,
        limit,
        offset,
      });
    })
  );

  router.get(
    "/runtime/errors",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      const subtype = getOptionalQueryString(req, "subtype");
      const streamId = getOptionalQueryString(req, "streamId");
      const search = getOptionalQueryString(req, "search");
      const correlate = getOptionalQueryBoolean(req, "correlate");
      const limit = getOptionalQueryPositiveInt(req, "limit", 100);
      const offsetRaw = getOptionalQueryString(req, "offset");
      const offset = offsetRaw !== undefined ? Number(offsetRaw) : undefined;
      if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
        throw new LocalApiError("INVALID_INPUT", "Query parameter 'offset' must be a non-negative integer.");
      }
      return queryService.getRuntimeErrorEvents({
        projectId,
        subtype,
        streamId,
        search,
        correlate,
        limit,
        offset,
      });
    })
  );

  router.get(
    "/runtime/capture-config",
    handleRoute(async (req) => {
      const projectId = getOptionalQueryString(req, "projectId");
      return queryService.getRuntimeCaptureConfig(projectId);
    })
  );

  router.post(
    "/runtime/capture-config",
    handleRoute(async (req) => {
      const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const projectId =
        typeof body.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : getOptionalQueryString(req, "projectId");
      const rawMode = body.captureCallSiteStackMode ?? body.mode;
      if (rawMode !== "off" && rawMode !== "failures" && rawMode !== "all") {
        throw new LocalApiError(
          "INVALID_INPUT",
          "Field 'captureCallSiteStackMode' must be one of: 'off', 'failures', 'all'."
        );
      }
      return queryService.setRuntimeCaptureConfig({
        projectId,
        captureCallSiteStackMode: rawMode,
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
      options.localNavigation?.clear();
      credentials.clear();
      cleanupLocalRuntimeFiles(securityConfig);
    },
  };
}
