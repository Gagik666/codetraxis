import express, { type NextFunction, type Request, type Response, type Router } from "express";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import { IndexingStatusError } from "../utils/indexer/indexingStatusService";
import {
  ExternalEditorError,
  ExternalEditorService,
} from "../utils/editor/externalEditorService";
import {
  enforceLocalApiHttpSecurity,
  initializeLocalApiSecurity,
  type LocalApiSecurityConfig,
} from "../skills/localApiSecurity";
import {
  createUiOriginPolicy,
  type UiOriginPolicy,
} from "../utils/security/uiOriginPolicy";

export interface EditorRoutesOptions {
  securityConfig?: LocalApiSecurityConfig;
  originPolicy?: UiOriginPolicy;
}

function sendEditorError(res: Response, err: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  if (err instanceof ExternalEditorError || err instanceof IndexingStatusError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
      },
    });
    return;
  }

  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : "Unexpected external editor error.",
    },
  });
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function createEditorRoutes(
  lifecycle: ProjectLifecycleController,
  options: EditorRoutesOptions = {}
): Router {
  const router = express.Router();
  const editorService = new ExternalEditorService(lifecycle);
  const securityConfig =
    options.securityConfig ?? initializeLocalApiSecurity({ writeRuntimeFile: false });
  const originPolicy = options.originPolicy ?? createUiOriginPolicy();

  // Apply strict Host + explicit Origin policy across all editor routes
  router.use((req: Request, res: Response, next: NextFunction) => {
    const check = originPolicy.validateLaunchOriginHeaders(req);
    if (!check.allowed) {
      res.status(403).json({
        error: {
          code: "ACCESS_DENIED",
          message: check.reason ?? "Forbidden origin or host header.",
        },
      });
      return;
    }
    next();
  });

  // Read-only editor availability check (capability states separated honestly)
  router.get("/available", async (_req: Request, res: Response) => {
    try {
      const result = await editorService.listEditors();
      res.json(result);
    } catch (err) {
      sendEditorError(res, err);
    }
  });

  // Strict explicit-origin UI session capability bootstrap using existing localApiSecurity token
  router.get("/session", (req: Request, res: Response) => {
    res.setHeader("Vary", "Origin");
    const sessionCheck = originPolicy.validateSessionBootstrap(req);
    if (!sessionCheck.allowed) {
      res.status(403).json({
        error: {
          code: "ACCESS_DENIED",
          message: sessionCheck.reason ?? "Unauthorized origin for CodeTraxis session bootstrap.",
        },
      });
      return;
    }

    if (Date.now() > securityConfig.expiresAtMs) {
      res.status(401).json({
        error: {
          code: "UNAUTHORIZED",
          message: "Local CodeTraxis runtime credential has expired.",
        },
      });
      return;
    }

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.json({
      token: securityConfig.token,
      expiresAtMs: securityConfig.expiresAtMs,
    });
  });

  // Protected external editor launch endpoint (explicit Origin/Host + mandatory Bearer token + canonical path)
  router.post("/open", async (req: Request, res: Response) => {
    try {
      const originCheck = originPolicy.validateLaunchOriginHeaders(req);
      if (!originCheck.allowed) {
        res.status(403).json({
          error: {
            code: "ACCESS_DENIED",
            message: originCheck.reason ?? "Forbidden origin or host header.",
          },
        });
        return;
      }

      if (!enforceLocalApiHttpSecurity(req, res, securityConfig)) {
        return;
      }

      const contentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"].toLowerCase()
          : "";
      if (!contentType.includes("application/json")) {
        throw new ExternalEditorError(
          "UNSUPPORTED_MEDIA_TYPE",
          "Content-Type must be application/json.",
          415
        );
      }

      if (!isPlainRecord(req.body)) {
        throw new ExternalEditorError("INVALID_INPUT", "Request body must be a JSON object.", 400);
      }
      const body = req.body;

      if (typeof body.relativePath !== "string") {
        throw new ExternalEditorError("INVALID_PATH", "relativePath must be a string.", 400);
      }
      if (body.projectId !== undefined && typeof body.projectId !== "string") {
        throw new ExternalEditorError("INVALID_INPUT", "projectId must be a string.", 400);
      }
      if (body.editorId !== undefined && typeof body.editorId !== "string") {
        throw new ExternalEditorError("UNSUPPORTED_EDITOR", "editorId must be a string.", 400);
      }
      if (
        body.line !== undefined &&
        (typeof body.line !== "number" || !Number.isInteger(body.line) || body.line < 1)
      ) {
        throw new ExternalEditorError(
          "INVALID_INPUT",
          "line must be a positive integer.",
          400
        );
      }
      if (
        body.column !== undefined &&
        (typeof body.column !== "number" || !Number.isInteger(body.column) || body.column < 1)
      ) {
        throw new ExternalEditorError(
          "INVALID_INPUT",
          "column must be a positive integer.",
          400
        );
      }

      const result = await editorService.openFile({
        projectId: body.projectId,
        relativePath: body.relativePath,
        line: body.line,
        column: body.column,
        editorId: body.editorId,
      });
      res.json(result);
    } catch (err) {
      sendEditorError(res, err);
    }
  });

  return router;
}
