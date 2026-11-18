import type { StoredDependencyRecord, StoredModuleExportRecord } from "../../../native/codetraxisCore";
import type { StageStorageFacade } from "../stageTypes";

const DEFAULT_MAX_CHAIN_DEPTH = 8;
const HARD_MAX_CHAIN_DEPTH = 32;
const HARD_MAX_CHAIN_EDGES = 500;

export interface ModuleChainNodeEdge {
  depth: number;
  dependency: StoredDependencyRecord;
}

export interface ModuleChainResult {
  rootFileId: number;
  direction: "outgoing" | "incoming";
  maxDepth: number;
  cycleDetected: boolean;
  truncated: boolean;
  visitedFileIds: number[];
  edges: ModuleChainNodeEdge[];
}

export interface BarrelExportTarget {
  exportedName: string;
  targetFileId: number | null;
  viaFileIds: number[];
  isTypeOnly: boolean;
  resolutionStatus: string;
}

export interface BarrelExportChainResult {
  entryFileId: number;
  maxDepth: number;
  cycleDetected: boolean;
  truncated: boolean;
  resolvedExports: BarrelExportTarget[];
}

/**
 * Bounded BFS module dependency chain traversal with explicit cycle detection.
 */
export async function traceModuleDependencyChain(
  storage: StageStorageFacade,
  rootFileId: number,
  options: {
    direction?: "outgoing" | "incoming";
    maxDepth?: number;
    limit?: number;
    includeTypeOnly?: boolean;
  } = {}
): Promise<ModuleChainResult> {
  const direction = options.direction ?? "outgoing";
  const maxDepth = Math.min(
    Math.max(1, options.maxDepth ?? DEFAULT_MAX_CHAIN_DEPTH),
    HARD_MAX_CHAIN_DEPTH
  );
  const limit = Math.min(Math.max(1, options.limit ?? 200), HARD_MAX_CHAIN_EDGES);
  const includeTypeOnly = options.includeTypeOnly ?? true;

  const visited = new Set<number>([rootFileId]);
  const queue: Array<{ fileId: number; depth: number }> = [
    { fileId: rootFileId, depth: 0 },
  ];
  const edges: ModuleChainNodeEdge[] = [];
  let cycleDetected = false;
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;

    const batch =
      direction === "outgoing"
        ? await storage.getFileDependencies(current.fileId, {
            includeTypeOnly,
            limit: 200,
          })
        : await storage.getFileDependents(current.fileId, {
            includeTypeOnly,
            limit: 200,
          });

    for (const dep of batch) {
      if (edges.length >= limit) {
        truncated = true;
        break;
      }
      edges.push({ depth: current.depth + 1, dependency: dep });
      const nextFileId =
        direction === "outgoing" ? dep.targetFileId : dep.importerFileId;
      if (nextFileId !== null && nextFileId !== undefined) {
        if (visited.has(nextFileId)) {
          cycleDetected = true;
        } else {
          visited.add(nextFileId);
          if (current.depth + 1 < maxDepth) {
            queue.push({ fileId: nextFileId, depth: current.depth + 1 });
          }
        }
      }
    }
    if (truncated) break;
  }

  return {
    rootFileId,
    direction,
    maxDepth,
    cycleDetected,
    truncated,
    visitedFileIds: Array.from(visited),
    edges,
  };
}

/**
 * Bounded barrel re-export tracer that follows `export { ... } from '...'` and `export * from '...'`
 * chains cleanly while preventing infinite loops on circular barrels.
 */
export async function traceBarrelExportTargets(
  storage: StageStorageFacade,
  entryFileId: number,
  options: { maxDepth?: number; limit?: number } = {}
): Promise<BarrelExportChainResult> {
  const maxDepth = Math.min(
    Math.max(1, options.maxDepth ?? DEFAULT_MAX_CHAIN_DEPTH),
    HARD_MAX_CHAIN_DEPTH
  );
  const limit = Math.min(Math.max(1, options.limit ?? 200), HARD_MAX_CHAIN_EDGES);

  const visited = new Set<number>([entryFileId]);
  const queue: Array<{
    fileId: number;
    depth: number;
    via: number[];
    filterName: string | null;
    aliasName: string | null;
  }> = [{ fileId: entryFileId, depth: 0, via: [entryFileId], filterName: null, aliasName: null }];

  const resolvedExports: BarrelExportTarget[] = [];
  const seenNames = new Set<string>();
  let cycleDetected = false;
  let truncated = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const exportsList: StoredModuleExportRecord[] = await storage.getExportsByFileId(
      cur.fileId,
      { limit: 200 }
    );
    const deps: StoredDependencyRecord[] = await storage.getFileDependencies(
      cur.fileId,
      { limit: 200 }
    );

    for (const exp of exportsList) {
      if (resolvedExports.length >= limit) {
        truncated = true;
        break;
      }

      if (!exp.sourceSpecifier) {
        // Direct local declaration export
        const nameToMatch = cur.filterName;
        const candidateName = exp.exportedName ?? exp.localName;
        if (!candidateName) continue;
        if (nameToMatch && candidateName !== nameToMatch) continue;
        const exposedName = cur.aliasName ?? candidateName;
        if (seenNames.has(exposedName)) continue;
        seenNames.add(exposedName);
        resolvedExports.push({
          exportedName: exposedName,
          targetFileId: cur.fileId,
          viaFileIds: cur.via,
          isTypeOnly: exp.isTypeOnly,
          resolutionStatus: "resolved_internal",
        });
        continue;
      }

      // Re-export edge
      const matchedDep =
        deps.find(
          (d) =>
            (d.dependencyKind === "re_export_named" ||
              d.dependencyKind === "re_export_all") &&
            d.sourceSpecifier === exp.sourceSpecifier &&
            d.startOffset === exp.startOffset
        ) ?? null;

      if (cur.depth + 1 > maxDepth || !matchedDep || matchedDep.targetFileId === null) {
        const exposed = cur.aliasName ?? exp.exportedName ?? "*";
        if (!seenNames.has(exposed)) {
          seenNames.add(exposed);
          resolvedExports.push({
            exportedName: exposed,
            targetFileId: matchedDep?.targetFileId ?? null,
            viaFileIds: cur.via,
            isTypeOnly: exp.isTypeOnly,
            resolutionStatus: matchedDep?.resolutionStatus ?? "unresolved",
          });
        }
        continue;
      }

      const targetId = matchedDep.targetFileId;
      if (visited.has(targetId)) {
        cycleDetected = true;
        continue;
      }
      visited.add(targetId);

      if (exp.exportKind === "export_all") {
        queue.push({
          fileId: targetId,
          depth: cur.depth + 1,
          via: [...cur.via, targetId],
          filterName: cur.filterName,
          aliasName: cur.aliasName,
        });
      } else if (exp.exportKind === "export_all_as") {
        const exposed = cur.aliasName ?? exp.exportedName ?? "*";
        if (!seenNames.has(exposed)) {
          seenNames.add(exposed);
          resolvedExports.push({
            exportedName: exposed,
            targetFileId: targetId,
            viaFileIds: [...cur.via, targetId],
            isTypeOnly: exp.isTypeOnly,
            resolutionStatus: matchedDep.resolutionStatus,
          });
        }
      } else {
        // named re-export: export { localName as exportedName } from './x'
        const wantedLocal = exp.localName ?? exp.exportedName;
        if (cur.filterName && (exp.exportedName ?? exp.localName) !== cur.filterName) {
          continue;
        }
        queue.push({
          fileId: targetId,
          depth: cur.depth + 1,
          via: [...cur.via, targetId],
          filterName: wantedLocal,
          aliasName: cur.aliasName ?? exp.exportedName ?? wantedLocal,
        });
      }
    }

    if (truncated) break;
  }

  return {
    entryFileId,
    maxDepth,
    cycleDetected,
    truncated,
    resolvedExports,
  };
}
