import { callLocalApi } from "../apiClient.mjs";
import { parsePositiveIntFlag } from "../config.mjs";

export async function runProjectCommand({ subcommand, conn, projectId, flags, timeoutMs, compact }) {
  if (subcommand && subcommand !== "overview") {
    throw Object.assign(new Error(`Unknown project subcommand '${subcommand}'. Expected: overview.`), {
      code: "INVALID_ARGUMENTS",
    });
  }

  const maxTokens = parsePositiveIntFlag(flags["max-tokens"], "max-tokens") ?? (compact ? 1200 : 2500);
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const overviewQs = new URLSearchParams();
  if (projectId) overviewQs.set("projectId", projectId);
  overviewQs.set("maxTokens", String(maxTokens));

  const [statusRaw, overviewRaw] = await Promise.all([
    callLocalApi(conn, "GET", `/status${qs}`, undefined, timeoutMs),
    callLocalApi(conn, "GET", `/overview?${overviewQs.toString()}`, undefined, timeoutMs),
  ]);

  const project = statusRaw.project || overviewRaw.project || {};
  const overview = overviewRaw.overview || {};
  const units = Array.isArray(overview.units) ? overview.units : [];
  const externalPackages = units
    .filter((u) => u.unitType === "external_package")
    .map((u) => u.title)
    .filter(Boolean)
    .slice(0, compact ? 10 : 25);

  return {
    command: "project.overview",
    data: {
      projectId: project.projectId ?? null,
      projectName: project.projectName ?? null,
      indexingStatus: statusRaw.indexingSnapshot?.overallStatus ?? project.status ?? "unknown",
      counts: {
        files: statusRaw.storage?.fileCount ?? statusRaw.graph?.fileNodeCount ?? null,
        symbols: statusRaw.storage?.symbolCount ?? statusRaw.graph?.symbolNodeCount ?? null,
        dependencies: statusRaw.storage?.dependencyCount ?? null,
        externalDependencies: statusRaw.storage?.externalDependencyCount ?? null,
        knowledgeUnits: statusRaw.knowledge?.totalUnits ?? statusRaw.storage?.knowledgeUnitCount ?? null,
      },
      technologiesDetectedFromPackages: externalPackages,
      architectureUnits: units
        .slice(0, compact ? 8 : 20)
        .map((u) => (flags.explain ? u : { ...u, relevanceReasons: undefined })),
      ...(compact ? {} : { excerpts: overview.excerpts ?? [], ...(flags.explain ? { citations: overview.citations ?? [] } : {}) }),
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: project.revision ?? null,
        estimatedTokens: overview.estimatedTokenCount ?? null,
      },
    },
  };
}
