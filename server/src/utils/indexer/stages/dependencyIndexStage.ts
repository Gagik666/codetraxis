import crypto from "node:crypto";
import path from "node:path";
import type {
  DependencyCandidateRecord,
  DependencyRecordInput,
  FileDependencyBundleInput,
  StoredModuleExportRecord,
  StoredModuleImportRecord,
} from "../../../native/codetraxisCore";
import { StageCancelledError } from "../stageErrors";
import type {
  ChangeEventInput,
  IndexStage,
  IndexStageContext,
  IndexStageResult,
  InvalidationDecision,
  StageFingerprintContext,
} from "../stageTypes";
import { SYMBOL_INDEX_STAGE_ID } from "./symbolIndexStage";
import {
  RESOLVER_CONFIG_LOADER_VERSION,
  loadProjectResolutionConfig,
  type ProjectResolutionConfig,
} from "../resolver/configLoader";
import {
  MODULE_RESOLVER_VERSION,
  ProjectModuleResolver,
  loadFileInventoryIndex,
  mapExportKindToDependencyKind,
  mapImportKindToDependencyKind,
  type FileInventoryIndex,
} from "../resolver/moduleResolver";

export const DEPENDENCY_INDEX_STAGE_ID = "dependency-index";
export const DEPENDENCY_INDEX_STAGE_VERSION = 2;
const DEFAULT_DEPENDENCY_BATCH_SIZE = 200;
const DECLARATION_PAGE_SIZE = 1_000;
const REVERSE_IMPORTER_PAGE_SIZE = 1_000;

const RELEVANT_EXTENSIONS = new Set([
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "json",
]);

export interface DependencyIndexStageOptions {
  resolverVersion?: number;
  batchSize?: number;
}

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 32);
}

function isConfigFilePath(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return (
    base === "package.json" ||
    base === "tsconfig.json" ||
    base === "jsconfig.json" ||
    /^tsconfig\..+\.json$/i.test(base)
  );
}

function buildDependencyFileInputFingerprint(
  symbolInputFingerprint: string,
  configFingerprint: string,
  resolverVersion: number,
  targetIdentitiesHash: string
): string {
  return sha256Short(
    JSON.stringify({
      symbolInputFingerprint,
      configFingerprint,
      resolverVersion,
      targetIdentitiesHash,
    })
  );
}

function isAbortSignalActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new StageCancelledError(DEPENDENCY_INDEX_STAGE_ID);
  }
}

async function loadAllPages<T>(
  signal: AbortSignal,
  loadPage: (offset: number, limit: number) => Promise<T[]>
): Promise<T[]> {
  const records: T[] = [];
  let offset = 0;
  for (;;) {
    isAbortSignalActive(signal);
    const page = await loadPage(offset, DECLARATION_PAGE_SIZE);
    records.push(...page);
    if (page.length < DECLARATION_PAGE_SIZE) return records;
    offset += page.length;
    await yieldToEventLoop();
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export class DependencyIndexStage implements IndexStage {
  public readonly id = DEPENDENCY_INDEX_STAGE_ID;
  public readonly version = DEPENDENCY_INDEX_STAGE_VERSION;
  public readonly dependencies = [SYMBOL_INDEX_STAGE_ID];
  public readonly priority = 50;
  public readonly resourceProfile = {
    workloadKind: "cpu" as const,
    estimatedMemoryBytes: 32 * 1024 * 1024,
    maxBatchSize: DEFAULT_DEPENDENCY_BATCH_SIZE,
    maxConcurrentStorageOps: 2,
  };

  public readonly invalidationPolicy = {
    invalidateOnGitignore: true,
    invalidateOnRescan: true,
    matchesChange: ({ change }: { change: ChangeEventInput }): InvalidationDecision => {
      if (change.kind === "rescan") {
        return {
          invalidate: true,
          fullReset: true,
          reason: "dependency-index:rescan",
        };
      }
      if (isConfigFilePath(change.path)) {
        return {
          invalidate: true,
          affectedPaths: [change.path],
          reason: `dependency-index:config:${change.path}`,
        };
      }
      if (change.kind === "rename" && change.oldPath) {
        if (change.isDir) {
          return {
            invalidate: true,
            fullReset: true,
            reason: `dependency-index:directory-rename:${change.oldPath}->${change.path}`,
          };
        }
        return {
          invalidate: true,
          affectedPaths: [change.oldPath, change.path],
          renames: [{ oldPath: change.oldPath, newPath: change.path }],
          reason: `dependency-index:rename:${change.path}`,
        };
      }
      const ext = path.extname(change.path).replace(/^\./, "").toLowerCase();
      if (
        ext === "" ||
        RELEVANT_EXTENSIONS.has(ext) ||
        change.isDir ||
        change.kind === "unlink" ||
        change.kind === "unlinkDir"
      ) {
        if (change.isDir || change.kind === "unlinkDir") {
          return {
            invalidate: true,
            fullReset: true,
            reason: `dependency-index:directory-reconcile:${change.kind}:${change.path}`,
          };
        }
        return {
          invalidate: true,
          affectedPaths: [change.path],
          reason: `dependency-index:${change.kind}:${change.path}`,
        };
      }
      return { invalidate: false };
    },
  };

  private readonly resolverVersion: number;
  private readonly batchSize: number;

  constructor(options: DependencyIndexStageOptions = {}) {
    this.resolverVersion = options.resolverVersion ?? MODULE_RESOLVER_VERSION;
    this.batchSize = Math.min(
      Math.max(1, options.batchSize ?? DEFAULT_DEPENDENCY_BATCH_SIZE),
      1_000
    );
  }

  public computeFingerprintInput(
    context: StageFingerprintContext
  ): Record<string, unknown> {
    const sym = context.upstreamOutputs.get(SYMBOL_INDEX_STAGE_ID);
    return {
      stageVersion: this.version,
      resolverVersion: this.resolverVersion,
      configLoaderVersion: RESOLVER_CONFIG_LOADER_VERSION,
      symbolRevision: sym?.outputRevision ?? 0,
      symbolFingerprint: sym?.inputFingerprint ?? "",
    };
  }

  public async execute(context: IndexStageContext): Promise<IndexStageResult> {
    isAbortSignalActive(context.signal);

    const metrics: Record<string, number> = {
      candidatesScanned: 0,
      filesResolved: 0,
      filesReused: 0,
      filesCleared: 0,
      dependenciesTotal: 0,
      resolvedInternal: 0,
      resolvedExternal: 0,
      unresolvedCount: 0,
      ambiguousCount: 0,
      unsupportedCount: 0,
      blockedCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      batchesCommitted: 0,
    };

    // Load project configuration & inventory once per stage execution
    const prevConfigState = await context.storage.getDependencyConfigState();
    const config = await loadProjectResolutionConfig(
      context.canonicalRoot,
      context.storage
    );
    isAbortSignalActive(context.signal);

    const configChanged =
      !prevConfigState ||
      prevConfigState.configFingerprint !== config.configFingerprint;

    if (configChanged) {
      await context.storage.saveDependencyConfigState(
        config.configFingerprint,
        config.defaultMode,
        JSON.stringify({
          defaultMode: config.defaultMode,
          tsConfigCount: config.tsConfigs.length,
          manifestCount: config.manifests.length,
          workspacePackages: Array.from(config.workspacePackages.keys()),
        }),
        config.diagnostics.length > 0 ? JSON.stringify(config.diagnostics) : null
      );
    }

    const inventory = await loadFileInventoryIndex(context.storage);
    isAbortSignalActive(context.signal);

    const resolver = new ProjectModuleResolver(config, inventory);

    try {
      const scope = context.invalidationScope;
      const scopeHasOnlyPaths =
        !configChanged &&
        !scope.fullReset &&
        (scope.affectedPaths.length > 0 || (scope.renames?.length ?? 0) > 0);

      if (scopeHasOnlyPaths) {
        const affectedPaths = Array.from(
          new Set([
            ...scope.affectedPaths,
            ...(scope.renames ?? []).flatMap((r) => [r.oldPath, r.newPath]),
          ])
        );
        await this.processIncrementalAffected(
          context,
          affectedPaths,
          config,
          inventory,
          resolver,
          metrics
        );
      } else {
        await this.processFullCursor(
          context,
          config,
          resolver,
          configChanged || scope.fullReset,
          metrics
        );
      }
    } finally {
      metrics.cacheHits = resolver.metrics.cacheHits;
      metrics.cacheMisses = resolver.metrics.cacheMisses;
      resolver.clearCaches();
    }

    const checkpointMeta = JSON.stringify({
      stageVersion: this.version,
      resolverVersion: this.resolverVersion,
      configFingerprint: config.configFingerprint,
      resolutionMode: config.defaultMode,
      mode: configChanged
        ? "config-refresh"
        : scopeIsIncremental(context)
          ? "incremental"
          : "full",
      filesResolved: metrics.filesResolved,
      filesReused: metrics.filesReused,
      filesCleared: metrics.filesCleared,
      dependenciesTotal: metrics.dependenciesTotal,
      resolvedInternal: metrics.resolvedInternal,
      resolvedExternal: metrics.resolvedExternal,
      unresolvedCount: metrics.unresolvedCount,
    });

    return {
      outputRevision: context.inputRevision,
      checkpointMeta,
      metrics,
    };
  }

  private async processIncrementalAffected(
    context: IndexStageContext,
    affectedPaths: string[],
    config: ProjectResolutionConfig,
    inventory: FileInventoryIndex,
    resolver: ProjectModuleResolver,
    metrics: Record<string, number>
  ): Promise<void> {
    const affectedIdsSet = new Set<number>();

    // 1. Direct files currently in SQLite matching affectedPaths
    for (const rel of affectedPaths) {
      const rec = inventory.byRelPath.get(rel);
      if (rec) affectedIdsSet.add(rec.fileId);
    }

    // 2. Existing importers that already pointed to these target fileIds
    const directIds = Array.from(affectedIdsSet);
    if (directIds.length > 0) {
      for (const targetId of directIds) {
        let offset = 0;
        for (;;) {
          isAbortSignalActive(context.signal);
          const dependents = await context.storage.getFileDependents(targetId, {
            limit: REVERSE_IMPORTER_PAGE_SIZE,
            offset,
          });
          for (const dep of dependents) affectedIdsSet.add(dep.importerFileId);
          if (dependents.length < REVERSE_IMPORTER_PAGE_SIZE) break;
          offset += dependents.length;
          await yieldToEventLoop();
        }
      }
    }

    // 3. Previously unresolved / renamed / newly created target candidates matching affectedPaths
    if (affectedPaths.length > 0) {
      for (let i = 0; i < affectedPaths.length; i += 1000) {
        const slice = affectedPaths.slice(i, i + 1000);
        let afterImporterFileId = 0;
        for (;;) {
          isAbortSignalActive(context.signal);
          const candImporters = await context.storage.findImportersByCandidatePaths(
            slice,
            REVERSE_IMPORTER_PAGE_SIZE,
            afterImporterFileId
          );
          for (const impId of candImporters) affectedIdsSet.add(impId);
          if (candImporters.length < REVERSE_IMPORTER_PAGE_SIZE) break;
          const nextCursor = candImporters[candImporters.length - 1]!;
          if (nextCursor <= afterImporterFileId) {
            throw new Error("candidate importer pagination did not advance");
          }
          afterImporterFileId = nextCursor;
          await yieldToEventLoop();
        }
      }
    }

    const affectedIds = Array.from(affectedIdsSet).sort((a, b) => a - b);
    if (affectedIds.length === 0) return;

    // Fetch exact candidate state for these affected fileIds via bounded point lookups
    const candidates: DependencyCandidateRecord[] = [];
    for (const id of affectedIds) {
      isAbortSignalActive(context.signal);
      const rows = await context.storage.listDependencyCandidatesCursor({
        afterFileId: id - 1,
        limit: 1,
      });
      if (rows[0] && rows[0].fileId === id) {
        candidates.push(rows[0]);
      }
    }

    for (let i = 0; i < candidates.length; i += this.batchSize) {
      const batch = candidates.slice(i, i + this.batchSize);
      await this.processCandidateBatch(
        context,
        batch,
        config,
        resolver,
        true,
        metrics
      );
      await yieldToEventLoop();
    }
  }

  private async processFullCursor(
    context: IndexStageContext,
    config: ProjectResolutionConfig,
    resolver: ProjectModuleResolver,
    forceConfigReevaluate: boolean,
    metrics: Record<string, number>
  ): Promise<void> {
    let afterFileId = 0;
    const limit = Math.min(this.batchSize, context.resourceBudget.maxBatchSize);

    for (;;) {
      isAbortSignalActive(context.signal);
      const candidates = await context.storage.listDependencyCandidatesCursor({
        afterFileId,
        limit,
      });
      if (candidates.length === 0) break;

      afterFileId = candidates[candidates.length - 1]!.fileId;
      await this.processCandidateBatch(
        context,
        candidates,
        config,
        resolver,
        forceConfigReevaluate,
        metrics
      );

      context.reportProgress({
        processedItems: metrics.candidatesScanned,
        createdItems: metrics.filesResolved,
        reusedItems: metrics.filesReused,
        deletedItems: metrics.filesCleared,
        warningsCount:
          metrics.unresolvedCount +
          metrics.ambiguousCount +
          metrics.unsupportedCount +
          metrics.blockedCount,
        phase: "resolving-dependencies",
      });
      await yieldToEventLoop();
    }
  }

  private async processCandidateBatch(
    context: IndexStageContext,
    candidates: DependencyCandidateRecord[],
    config: ProjectResolutionConfig,
    resolver: ProjectModuleResolver,
    forceReevaluate: boolean,
    metrics: Record<string, number>
  ): Promise<void> {
    const toWrite: FileDependencyBundleInput[] = [];
    const toDeleteIds: number[] = [];

    for (const cand of candidates) {
      isAbortSignalActive(context.signal);
      metrics.candidatesScanned += 1;

      if (!cand.symbolInputFingerprint || cand.parseStatus !== "completed") {
        if (cand.indexedInputFingerprint !== null) {
          toDeleteIds.push(cand.fileId);
        }
        continue;
      }

      if (
        !forceReevaluate &&
        cand.indexedSymbolFingerprint === cand.symbolInputFingerprint &&
        cand.indexedConfigFingerprint === config.configFingerprint &&
        cand.indexedResolverVersion === this.resolverVersion
      ) {
        metrics.filesReused += 1;
        continue;
      }

      const [imports, exportsList] = await Promise.all([
        loadAllPages(context.signal, (offset, limit) =>
          context.storage.getImportsByFileId(cand.fileId, { limit, offset })
        ),
        loadAllPages(context.signal, (offset, limit) =>
          context.storage.getExportsByFileId(cand.fileId, { limit, offset })
        ),
      ]);

      const deps = resolveFileDeclarations(
        context.projectId,
        cand,
        imports,
        exportsList,
        resolver
      );

      const targetSummary = deps
        .map((d) => `${d.dependencyId}:${d.resolutionStatus}:${d.targetFileId ?? ""}`)
        .join("|");
      const fileInputFingerprint = buildDependencyFileInputFingerprint(
        cand.symbolInputFingerprint,
        config.configFingerprint,
        this.resolverVersion,
        sha256Short(targetSummary)
      );

      // Even if config changed or target check triggered re-resolution, if output is identical we still record metrics cleanly
      if (
        cand.indexedInputFingerprint === fileInputFingerprint &&
        cand.indexedResolverVersion === this.resolverVersion
      ) {
        metrics.filesReused += 1;
        continue;
      }

      metrics.filesResolved += 1;
      for (const d of deps) {
        metrics.dependenciesTotal += 1;
        if (d.resolutionStatus === "resolved_internal") metrics.resolvedInternal += 1;
        else if (d.resolutionStatus === "resolved_external") metrics.resolvedExternal += 1;
        else if (d.resolutionStatus === "unresolved") metrics.unresolvedCount += 1;
        else if (d.resolutionStatus === "ambiguous") metrics.ambiguousCount += 1;
        else if (d.resolutionStatus === "unsupported") metrics.unsupportedCount += 1;
        else if (d.resolutionStatus === "blocked") metrics.blockedCount += 1;
      }

      toWrite.push({
        fileId: cand.fileId,
        symbolInputFingerprint: cand.symbolInputFingerprint,
        configFingerprint: config.configFingerprint,
        resolverVersion: this.resolverVersion,
        inputFingerprint: fileInputFingerprint,
        dependencies: deps,
      });
    }

    isAbortSignalActive(context.signal);

    if (toDeleteIds.length > 0) {
      const del = await context.storage.deleteDependenciesByFileIds(toDeleteIds);
      metrics.filesCleared += del.deleted;
    }

    if (toWrite.length > 0) {
      isAbortSignalActive(context.signal);
      await context.storage.replaceFileDependenciesBatch(toWrite);
      metrics.batchesCommitted += 1;
    }
  }
}

function scopeIsIncremental(context: IndexStageContext): boolean {
  const s = context.invalidationScope;
  return !s.fullReset && (s.affectedPaths.length > 0 || (s.renames?.length ?? 0) > 0);
}

function resolveFileDeclarations(
  projectId: string,
  cand: DependencyCandidateRecord,
  imports: StoredModuleImportRecord[],
  exportsList: StoredModuleExportRecord[],
  resolver: ProjectModuleResolver
): DependencyRecordInput[] {
  const out: DependencyRecordInput[] = [];
  let depOrdinal = 0;

  for (const imp of imports) {
    const depKind = mapImportKindToDependencyKind(imp);
    const resolved = resolver.resolveSpecifier({
      importerRelPath: cand.relativePath,
      specifier: imp.sourceSpecifier,
      dependencyKind: depKind,
      isTypeOnly: imp.isTypeOnly,
    });
    const depId = sha256Short(
      `dep:v1:${projectId}:${cand.fileId}:imp:${imp.importId}:${depOrdinal++}`
    );
    out.push({
      dependencyId: depId,
      targetFileId: resolved.targetFileId,
      sourceSpecifier: imp.sourceSpecifier,
      dependencyKind: depKind,
      resolutionStatus: resolved.resolutionStatus,
      resolutionMode: resolved.resolutionMode,
      isTypeOnly: imp.isTypeOnly,
      importedName: imp.importedName,
      localName: imp.localName,
      sourceExportName: null,
      startOffset: imp.startOffset,
      endOffset: imp.endOffset,
      startLine: imp.startLine,
      startColumn: imp.startColumn,
      endLine: imp.endLine,
      endColumn: imp.endColumn,
      resolvedPackageName: resolved.resolvedPackageName,
      resolvedSubpath: resolved.resolvedSubpath,
      diagnostic: resolved.diagnostic,
      candidatePaths: resolved.candidatePaths,
    });
  }

  for (const exp of exportsList) {
    if (!exp.sourceSpecifier) continue;
    const depKind = mapExportKindToDependencyKind(exp);
    const resolved = resolver.resolveSpecifier({
      importerRelPath: cand.relativePath,
      specifier: exp.sourceSpecifier,
      dependencyKind: depKind,
      isTypeOnly: exp.isTypeOnly,
    });
    const depId = sha256Short(
      `dep:v1:${projectId}:${cand.fileId}:exp:${exp.exportId}:${depOrdinal++}`
    );
    out.push({
      dependencyId: depId,
      targetFileId: resolved.targetFileId,
      sourceSpecifier: exp.sourceSpecifier,
      dependencyKind: depKind,
      resolutionStatus: resolved.resolutionStatus,
      resolutionMode: resolved.resolutionMode,
      isTypeOnly: exp.isTypeOnly,
      importedName: exp.localName ?? exp.exportedName,
      localName: null,
      sourceExportName: exp.exportedName,
      startOffset: exp.startOffset,
      endOffset: exp.endOffset,
      startLine: exp.startLine,
      startColumn: exp.startColumn,
      endLine: exp.endLine,
      endColumn: exp.endColumn,
      resolvedPackageName: resolved.resolvedPackageName,
      resolvedSubpath: resolved.resolvedSubpath,
      diagnostic: resolved.diagnostic,
      candidatePaths: resolved.candidatePaths,
    });
  }

  return out;
}

export function createDependencyIndexStage(
  options?: DependencyIndexStageOptions
): IndexStage {
  return new DependencyIndexStage(options);
}
