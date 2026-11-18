import express, { type Request, type Response, type Router } from "express";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import {
  IndexingStatusError,
  ProjectIndexingStatusService,
} from "../utils/indexer/indexingStatusService";

function getRouteParam(req: Request, key: string): string {
  const val = req.params[key];
  return Array.isArray(val) ? (val[0] ?? "") : (val ?? "");
}

function sendErrorResponse(res: Response, err: unknown): void {
  if (err instanceof IndexingStatusError) {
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
      message: err instanceof Error ? err.message : "Unexpected indexing status error.",
    },
  });
}

export function createIndexingRoutes(lifecycle: ProjectLifecycleController): Router {
  const router = express.Router();
  const statusService = new ProjectIndexingStatusService(lifecycle);

  router.get("/active", (_req: Request, res: Response) => {
    const projects = statusService.listActiveProjects();
    res.json({
      activeProjectId: projects[0]?.projectId ?? null,
      projects,
    });
  });

  router.get("/:projectId/indexing/status", (req: Request, res: Response) => {
    try {
      const projectId = getRouteParam(req, "projectId");
      const snapshot = statusService.getSnapshot(projectId);
      res.json(snapshot);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  });

  router.get("/:projectId/indexing/events", (req: Request, res: Response) => {
    const projectId = getRouteParam(req, "projectId");
    let snapshot;
    try {
      snapshot = statusService.getSnapshot(projectId);
    } catch (err) {
      sendErrorResponse(res, err);
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeEvent = (eventName: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const initialPayload = {
      type: "indexing_snapshot",
      projectId: snapshot.projectId,
      storageProjectId: snapshot.storageProjectId,
      revision: snapshot.revision,
      eventSequence: snapshot.eventSequence,
      timestamp: Date.now(),
      overallStatus: snapshot.overallStatus,
      isInitialIndexing: snapshot.isInitialIndexing,
      completedStages: snapshot.completedStages,
      totalStages: snapshot.totalStages,
      currentStageId: snapshot.currentStageId,
      snapshot,
    };
    writeEvent("indexing_snapshot", initialPayload);

    const unsubscribe = statusService.subscribeProjectEvents(projectId, (event) => {
      writeEvent(event.type, event);
    });

    const keepaliveTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(": keepalive\n\n");
      }
    }, 25_000);
    keepaliveTimer.unref?.();

    res.on("close", () => {
      clearInterval(keepaliveTimer);
      unsubscribe();
    });
  });

  router.post("/:projectId/indexing/stages/:stageId/retry", async (req: Request, res: Response) => {
    try {
      const projectId = getRouteParam(req, "projectId");
      const stageId = getRouteParam(req, "stageId");
      const snapshot = await statusService.retryStage(projectId, stageId);
      res.json(snapshot);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  });

  return router;
}
