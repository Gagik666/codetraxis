import { callLocalApi } from "../apiClient.mjs";

export async function runStatusCommand({ conn, projectId, timeoutMs, compact }) {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const raw = await callLocalApi(conn, "GET", `/status${qs}`, undefined, timeoutMs);
  const project = raw.project || {};
  const snap = raw.indexingSnapshot || null;
  const failedStages = Array.isArray(project.failedStages) ? project.failedStages : [];

  return {
    command: "status",
    data: {
      serverRunning: true,
      localApiReachable: true,
      projectId: project.projectId ?? null,
      activeProject: {
        projectId: project.projectId ?? null,
        projectName: project.projectName ?? null,
        revision: project.revision ?? null,
        status: project.status ?? "unknown",
        ready: Boolean(project.ready),
        stale: Boolean(project.stale),
      },
      indexingReady: Boolean(project.ready),
      indexingStatus: snap?.overallStatus ?? project.status ?? "unknown",
      errors: failedStages,
      ...(compact
        ? {}
        : {
            storage: raw.storage ?? null,
            graph: raw.graph ?? null,
            knowledge: raw.knowledge ?? null,
          }),
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: project.revision ?? null,
      },
    },
  };
}
