import express, { type Request, type Response, type Router } from "express";
import type { GraphEdgeType, GraphNodeType } from "../native/codetraxisCore";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import {
  GraphHttpError,
  GRAPH_UI_HARD_MAX_EDGES,
  GRAPH_UI_HARD_MAX_NODES,
  GRAPH_UI_MAX_EXPAND_DEPTH,
  GRAPH_UI_MAX_PATH_DEPTH,
  ProjectGraphHttpService,
} from "../utils/indexer/graph/graphHttpService";
import { IndexingStatusError } from "../utils/indexer/indexingStatusService";

const ALLOWED_NODE_TYPES = new Set<GraphNodeType>([
  "project",
  "directory",
  "file",
  "symbol",
  "external_package",
]);

const ALLOWED_EDGE_TYPES = new Set<GraphEdgeType>([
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
]);

function getRouteParam(req: Request, key: string): string {
  const val = req.params[key];
  return Array.isArray(val) ? (val[0] ?? "") : (val ?? "");
}

function getQueryString(req: Request, key: string): string | undefined {
  const raw = req.query[key];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    const trimmed = raw[0].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function getQueryList(req: Request, key: string): string[] | undefined {
  const raw = req.query[key];
  if (!raw) return undefined;
  const parts = Array.isArray(raw)
    ? raw.flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const cleaned = parts.map((s) => s.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function getOptionalInt(req: Request, key: string, min: number, max: number): number | undefined {
  const raw = getQueryString(req, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new GraphHttpError(
      "INVALID_INPUT",
      `Query parameter '${key}' must be an integer between ${min} and ${max}.`,
      400
    );
  }
  return num;
}

function getOptionalBoolean(req: Request, key: string): boolean | undefined {
  const raw = getQueryString(req, key);
  if (raw === undefined) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new GraphHttpError("INVALID_INPUT", `Query parameter '${key}' must be boolean.`, 400);
}

function parseNodeTypes(req: Request): GraphNodeType[] | undefined {
  const list = getQueryList(req, "nodeTypes");
  if (!list) return undefined;
  for (const item of list) {
    if (!ALLOWED_NODE_TYPES.has(item as GraphNodeType)) {
      throw new GraphHttpError("INVALID_INPUT", `Unsupported nodeType '${item}'.`, 400);
    }
  }
  return list as GraphNodeType[];
}

function parseEdgeTypes(req: Request): GraphEdgeType[] | undefined {
  const list = getQueryList(req, "edgeTypes");
  if (!list) return undefined;
  for (const item of list) {
    if (!ALLOWED_EDGE_TYPES.has(item as GraphEdgeType)) {
      throw new GraphHttpError("INVALID_INPUT", `Unsupported edgeType '${item}'.`, 400);
    }
  }
  return list as GraphEdgeType[];
}

function createRequestAbortSignal(req: Request, res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };
  req.on("close", onClose);
  res.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      req.off("close", onClose);
      res.off("close", onClose);
    },
  };
}

function sendGraphError(res: Response, err: unknown): void {
  if (res.headersSent || res.writableEnded) return;

  if (err instanceof GraphHttpError || err instanceof IndexingStatusError) {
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
      message: err instanceof Error ? err.message : "Unexpected graph query error.",
    },
  });
}

export function createGraphRoutes(lifecycle: ProjectLifecycleController): Router {
  const router = express.Router();
  const service = new ProjectGraphHttpService(lifecycle);

  router.get("/:projectId/graph/stats", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const result = await service.getStats(getRouteParam(req, "projectId"), signal);
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/overview", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const result = await service.getOverview(
        getRouteParam(req, "projectId"),
        {
          maxNodes: getOptionalInt(req, "maxNodes", 20, GRAPH_UI_HARD_MAX_NODES),
          maxEdges: getOptionalInt(req, "maxEdges", 40, GRAPH_UI_HARD_MAX_EDGES),
          includeUnresolved: getOptionalBoolean(req, "includeUnresolved"),
        },
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/nodes/:nodeId", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const result = await service.getNodeDetails(
        getRouteParam(req, "projectId"),
        decodeURIComponent(getRouteParam(req, "nodeId")),
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/neighborhood", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const nodeId = getQueryString(req, "nodeId");
      if (!nodeId) {
        throw new GraphHttpError("INVALID_INPUT", "Query parameter 'nodeId' is required.", 400);
      }

      const directionRaw = getQueryString(req, "direction");
      if (
        directionRaw &&
        directionRaw !== "outgoing" &&
        directionRaw !== "incoming" &&
        directionRaw !== "both"
      ) {
        throw new GraphHttpError(
          "INVALID_INPUT",
          "direction must be one of outgoing, incoming, or both.",
          400
        );
      }

      const result = await service.getNeighborhood(
        getRouteParam(req, "projectId"),
        {
          nodeId,
          depth: getOptionalInt(req, "depth", 1, GRAPH_UI_MAX_EXPAND_DEPTH),
          direction: directionRaw as "outgoing" | "incoming" | "both" | undefined,
          edgeTypes: parseEdgeTypes(req),
          nodeTypes: parseNodeTypes(req),
          includeTypeOnly: getOptionalBoolean(req, "includeTypeOnly"),
          includeUnresolved: getOptionalBoolean(req, "includeUnresolved"),
          maxNodes: getOptionalInt(req, "maxNodes", 10, GRAPH_UI_HARD_MAX_NODES),
          maxEdges: getOptionalInt(req, "maxEdges", 20, GRAPH_UI_HARD_MAX_EDGES),
        },
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/search", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const query = getQueryString(req, "q") ?? "";
      const result = await service.searchNodes(
        getRouteParam(req, "projectId"),
        {
          query,
          nodeTypes: parseNodeTypes(req),
          symbolKinds: getQueryList(req, "symbolKinds"),
          semanticRoles: getQueryList(req, "semanticRoles"),
          limit: getOptionalInt(req, "limit", 1, 50),
        },
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/path", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const fromNodeId = getQueryString(req, "fromNodeId");
      const toNodeId = getQueryString(req, "toNodeId");
      if (!fromNodeId || !toNodeId) {
        throw new GraphHttpError(
          "INVALID_INPUT",
          "Query parameters 'fromNodeId' and 'toNodeId' are required.",
          400
        );
      }

      const directionRaw = getQueryString(req, "direction");
      if (directionRaw && directionRaw !== "outgoing" && directionRaw !== "both") {
        throw new GraphHttpError("INVALID_INPUT", "direction must be outgoing or both.", 400);
      }

      const result = await service.tracePath(
        getRouteParam(req, "projectId"),
        {
          fromNodeId,
          toNodeId,
          maxDepth: getOptionalInt(req, "maxDepth", 1, GRAPH_UI_MAX_PATH_DEPTH),
          direction: directionRaw as "outgoing" | "both" | undefined,
          edgeTypes: parseEdgeTypes(req),
        },
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  router.get("/:projectId/graph/catalog", async (req: Request, res: Response) => {
    const { signal, cleanup } = createRequestAbortSignal(req, res);
    try {
      const kindRaw = getQueryString(req, "kind") ?? "file";
      if (
        kindRaw !== "directory" &&
        kindRaw !== "file" &&
        kindRaw !== "symbol" &&
        kindRaw !== "external_package"
      ) {
        throw new GraphHttpError(
          "INVALID_INPUT",
          "kind must be one of directory, file, symbol, or external_package.",
          400
        );
      }

      const result = await service.getCatalog(
        getRouteParam(req, "projectId"),
        {
          kind: kindRaw,
          limit: getOptionalInt(req, "limit", 1, 80),
        },
        signal
      );
      if (!signal.aborted) res.json(result);
    } catch (err) {
      sendGraphError(res, err);
    } finally {
      cleanup();
    }
  });

  return router;
}
