import { callLocalApi } from "../apiClient.mjs";

export async function runIndexingCommand({ subcommand, conn, projectId, timeoutMs, compact }) {
  if (subcommand && subcommand !== "status") {
    throw Object.assign(new Error(`Unknown indexing subcommand '${subcommand}'. Expected: status.`), {
      code: "INVALID_ARGUMENTS",
    });
  }

  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const raw = await callLocalApi(conn, "GET", `/status${qs}`, undefined, timeoutMs);
  const project = raw.project || {};
  const snap = raw.indexingSnapshot || null;

  return {
    command: "indexing.status",
    data: {
      projectId: project.projectId ?? null,
      projectName: project.projectName ?? null,
      overallStatus: snap?.overallStatus ?? project.status ?? "unknown",
      ready: Boolean(project.ready),
      stale: Boolean(project.stale),
      completedStages: snap?.completedStages ?? null,
      totalStages: snap?.totalStages ?? null,
      currentStageId: snap?.currentStageId ?? null,
      staleStages: project.staleStages ?? [],
      failedStages: project.failedStages ?? [],
      ...(compact
        ? {}
        : {
            stages: snap?.stages ?? raw.pipeline?.stages ?? null,
          }),
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: project.revision ?? null,
        readOnly: true,
      },
    },
  };
}
