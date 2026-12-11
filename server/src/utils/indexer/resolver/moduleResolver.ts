import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import type {
  DependencyKind,
  ResolutionStatus,
  StoredFileRecord,
  StoredModuleExportRecord,
  StoredModuleImportRecord,
} from "../../../native/codetraxisCore";
import type { StageStorageFacade } from "../stageTypes";
import type {
  PackageManifestInfo,
  ParsedTsConfig,
  ProjectResolutionConfig,
  ResolutionMode,
  TsPathMapping,
} from "./configLoader";

export const MODULE_RESOLVER_VERSION = 3;
const MAX_CACHE_ENTRIES = 50_000;
const MAX_PKG_MANIFEST_CACHE = 2_000;

const BUILTIN_MODULE_SET = new Set<string>(builtinModules);

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts", ".json"];
const JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".json"];
const RECOGNIZED_SPECIFIER_EXTENSIONS = new Set<string>([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".json5",
  ".wasm",
  ".node",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
]);

export interface FileInventoryIndex {
  byRelPath: Map<string, StoredFileRecord>;
  byLowerRelPath: Map<string, string[]>;
  byFileId: Map<number, StoredFileRecord>;
  size: number;
}

export interface ModuleResolveOutput {
  targetFileId: number | null;
  resolutionStatus: ResolutionStatus;
  resolutionMode: ResolutionMode;
  resolvedPackageName: string | null;
  resolvedSubpath: string | null;
  diagnostic: string | null;
  candidatePaths: string[];
}

interface CachedExternalPackage {
  exists: boolean;
  exportsField: unknown;
  main: string | null;
  module: string | null;
  types: string | null;
}

export interface ResolverMetrics {
  cacheHits: number;
  cacheMisses: number;
  externalPkgReads: number;
}

class BoundedLruMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  public get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  public set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
  }

  public clear(): void {
    this.map.clear();
  }
}

export async function loadFileInventoryIndex(
  storage: StageStorageFacade
): Promise<FileInventoryIndex> {
  const byRelPath = new Map<string, StoredFileRecord>();
  const byLowerRelPath = new Map<string, string[]>();
  const byFileId = new Map<number, StoredFileRecord>();

  let afterFileId = 0;
  for (;;) {
    const batch = await storage.listFilesCursor({
      afterFileId,
      limit: 1000,
      entryType: "file",
    });
    if (batch.length === 0) break;
    afterFileId = batch[batch.length - 1]!.fileId;

    for (const rec of batch) {
      byRelPath.set(rec.relativePath, rec);
      byFileId.set(rec.fileId, rec);
      const lower = rec.relativePath.toLowerCase();
      const arr = byLowerRelPath.get(lower);
      if (arr) {
        arr.push(rec.relativePath);
      } else {
        byLowerRelPath.set(lower, [rec.relativePath]);
      }
    }
    if (batch.length < 1000) break;
  }

  return {
    byRelPath,
    byLowerRelPath,
    byFileId,
    size: byRelPath.size,
  };
}

export function mapImportKindToDependencyKind(
  imp: StoredModuleImportRecord
): DependencyKind {
  if (
    imp.importKind === "dynamic_import" ||
    imp.importKind === "dynamic_import_nonliteral"
  ) {
    return "dynamic_import";
  }
  if (imp.importKind === "require" || imp.importKind === "require_nonliteral") {
      return "require";
  }
  if (imp.importKind === "equals") {
    return "require";
  }
  if (imp.sourceSpecifier.startsWith("#")) {
    return "package_import";
  }
  if (imp.isTypeOnly) {
    return "type_import";
  }
  if (imp.importKind === "side_effect") {
    return "side_effect_import";
  }
  return "static_import";
}

export function mapExportKindToDependencyKind(
  exp: StoredModuleExportRecord
): DependencyKind {
  if (exp.exportKind === "export_all" || exp.exportKind === "export_all_as") {
    return "re_export_all";
  }
  return "re_export_named";
}

function splitBareSpecifier(specifier: string): {
  packageName: string;
  subpath: string | null;
} {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length >= 2) {
      const packageName = `${parts[0]}/${parts[1]}`;
      const subpath = parts.length > 2 ? parts.slice(2).join("/") : null;
      return { packageName, subpath };
    }
    return { packageName: specifier, subpath: null };
  }
  const slashIdx = specifier.indexOf("/");
  if (slashIdx === -1) {
    return { packageName: specifier, subpath: null };
  }
  return {
    packageName: specifier.slice(0, slashIdx),
    subpath: specifier.slice(slashIdx + 1) || null,
  };
}

function isBuiltinModule(specifier: string): boolean {
  if (specifier.startsWith("node:")) {
    return true;
  }
  return BUILTIN_MODULE_SET.has(specifier);
}

function normalizePosix(p: string): string {
  return path.posix.normalize(p.replace(/\\/g, "/")).replace(/^\/+/, "");
}

function configFilePriority(configPath: string): number {
  const base = path.posix.basename(configPath);
  if (base === "tsconfig.json") return 3;
  if (base === "jsconfig.json") return 2;
  return 1;
}

function findNearestTsConfig(
  importerRelPath: string,
  config: ProjectResolutionConfig
): ParsedTsConfig | null {
  const dir = path.posix.dirname(importerRelPath);
  const importerDir = dir === "." ? "" : dir;
  let best: ParsedTsConfig | null = null;
  let bestLen = -1;
  let bestPrio = -1;
  for (const cfg of config.tsConfigs) {
    const matches = !cfg.configDir
      ? true
      : importerDir === cfg.configDir || importerDir.startsWith(`${cfg.configDir}/`);
    if (!matches) continue;

    const dirLen = cfg.configDir.length;
    const prio = configFilePriority(cfg.configPath);
    if (dirLen > bestLen || (dirLen === bestLen && prio > bestPrio)) {
      best = cfg;
      bestLen = dirLen;
      bestPrio = prio;
    }
  }
  return best ?? config.rootConfig;
}

function findNearestManifest(
  importerRelPath: string,
  config: ProjectResolutionConfig
): PackageManifestInfo | null {
  const dir = path.posix.dirname(importerRelPath);
  const importerDir = dir === "." ? "" : dir;
  let best: PackageManifestInfo | null = null;
  let bestLen = -1;
  for (const m of config.manifests) {
    if (!m.packageDir) {
      if (bestLen < 0) {
        best = m;
        bestLen = 0;
      }
      continue;
    }
    if (
      importerDir === m.packageDir ||
      importerDir.startsWith(`${m.packageDir}/`)
    ) {
      if (m.packageDir.length > bestLen) {
        best = m;
        bestLen = m.packageDir.length;
      }
    }
  }
  return best ?? config.rootManifest;
}

function matchExportTargetFromValue(
  val: unknown,
  preferredConditions: string[]
): string | null {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    for (const item of val) {
      const m = matchExportTargetFromValue(item, preferredConditions);
      if (m) return m;
    }
    return null;
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    for (const cond of preferredConditions) {
      if (cond in obj) {
        const m = matchExportTargetFromValue(obj[cond], preferredConditions);
        if (m) return m;
      }
    }
    if ("default" in obj) {
      return matchExportTargetFromValue(obj.default, preferredConditions);
    }
  }
  return null;
}

function resolvePackageExportsTarget(
  exportsField: unknown,
  subpath: string | null,
  isTypeOnly: boolean,
  isRequire: boolean
): { matched: boolean; targetRel: string | null; explicitlyBlocked: boolean } {
  if (exportsField === null || exportsField === undefined) {
    return { matched: false, targetRel: null, explicitlyBlocked: false };
  }

  const conditions = isTypeOnly
    ? ["types", "import", "node", "default"]
    : isRequire
      ? ["node", "require", "default"]
      : ["import", "node", "module", "default"];

  const lookupKey = subpath ? `./${subpath}` : ".";

  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    if (lookupKey !== ".") {
      return { matched: false, targetRel: null, explicitlyBlocked: true };
    }
    return {
      matched: true,
      targetRel: matchExportTargetFromValue(exportsField, conditions),
      explicitlyBlocked: false,
    };
  }

  if (typeof exportsField === "object") {
    const obj = exportsField as Record<string, unknown>;
    const keys = Object.keys(obj);
    const isSubpathMap = keys.some((k) => k === "." || k.startsWith("./"));
    if (!isSubpathMap) {
      if (lookupKey !== ".") {
        return { matched: false, targetRel: null, explicitlyBlocked: true };
      }
      const target = matchExportTargetFromValue(obj, conditions);
      return { matched: target !== null, targetRel: target, explicitlyBlocked: target === null };
    }

    if (lookupKey in obj) {
      const entry = obj[lookupKey];
      if (entry === null) {
        return { matched: false, targetRel: null, explicitlyBlocked: true };
      }
      const target = matchExportTargetFromValue(entry, conditions);
      return { matched: target !== null, targetRel: target, explicitlyBlocked: target === null };
    }

    // Wildcard export pattern (e.g. "./*": "./dist/*.js")
    for (const [pat, entry] of Object.entries(obj)) {
      const starIdx = pat.indexOf("*");
      if (starIdx === -1) continue;
      const prefix = pat.slice(0, starIdx);
      const suffix = pat.slice(starIdx + 1);
      if (
        lookupKey.startsWith(prefix) &&
        lookupKey.endsWith(suffix) &&
        lookupKey.length >= prefix.length + suffix.length
      ) {
        const captured = lookupKey.slice(
          prefix.length,
          lookupKey.length - suffix.length
        );
        const rawTarget = matchExportTargetFromValue(entry, conditions);
        if (rawTarget) {
          return {
            matched: true,
            targetRel: rawTarget.replace("*", captured),
            explicitlyBlocked: false,
          };
        }
      }
    }

    return { matched: false, targetRel: null, explicitlyBlocked: true };
  }

  return { matched: false, targetRel: null, explicitlyBlocked: false };
}

function resolvePackageImportsMapping(
  importsField: Record<string, unknown> | null,
  specifier: string,
  isTypeOnly: boolean,
  isRequire: boolean
): string | null {
  if (!importsField) return null;
  const conditions = isTypeOnly
    ? ["types", "import", "node", "default"]
    : isRequire
      ? ["node", "require", "default"]
      : ["import", "node", "module", "default"];

  if (specifier in importsField) {
    return matchExportTargetFromValue(importsField[specifier], conditions);
  }
  for (const [pat, entry] of Object.entries(importsField)) {
    const starIdx = pat.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = pat.slice(0, starIdx);
    const suffix = pat.slice(starIdx + 1);
    if (
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length
    ) {
      const captured = specifier.slice(
        prefix.length,
        specifier.length - suffix.length
      );
      const mapped = matchExportTargetFromValue(entry, conditions);
      if (mapped) return mapped.replace("*", captured);
    }
  }
  return null;
}

export class ProjectModuleResolver {
  private readonly cache = new BoundedLruMap<string, ModuleResolveOutput>(
    MAX_CACHE_ENTRIES
  );
  private readonly extPkgCache = new BoundedLruMap<string, CachedExternalPackage>(
    MAX_PKG_MANIFEST_CACHE
  );
  public readonly metrics: ResolverMetrics = {
    cacheHits: 0,
    cacheMisses: 0,
    externalPkgReads: 0,
  };

  constructor(
    private readonly config: ProjectResolutionConfig,
    private readonly inventory: FileInventoryIndex
  ) {}

  public clearCaches(): void {
    this.cache.clear();
    this.extPkgCache.clear();
  }

  public resolveSpecifier(input: {
    importerRelPath: string;
    specifier: string;
    dependencyKind: DependencyKind;
    isTypeOnly: boolean;
  }): ModuleResolveOutput {
    const importerDirRaw = path.posix.dirname(input.importerRelPath);
    const importerDir = importerDirRaw === "." ? "" : importerDirRaw;
    const tsCfg = findNearestTsConfig(input.importerRelPath, this.config);
    const mode: ResolutionMode = tsCfg?.resolutionMode ?? this.config.defaultMode;
    const isRequire = input.dependencyKind === "require";

    const cacheKey = `${mode}|${tsCfg?.configPath ?? ""}|${importerDir}|${input.specifier}|${input.isTypeOnly ? 1 : 0}|${isRequire ? 1 : 0}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.metrics.cacheHits += 1;
      return cached;
    }
    this.metrics.cacheMisses += 1;

    const result = this.resolveUncached({
      importerRelPath: input.importerRelPath,
      importerDir,
      specifier: input.specifier,
      mode,
      tsCfg,
      isTypeOnly: input.isTypeOnly,
      isRequire,
    });
    this.cache.set(cacheKey, result);
    return result;
  }

  private resolveUncached(params: {
    importerRelPath: string;
    importerDir: string;
    specifier: string;
    mode: ResolutionMode;
    tsCfg: ParsedTsConfig | null;
    isTypeOnly: boolean;
    isRequire: boolean;
  }): ModuleResolveOutput {
    const {
      importerDir,
      specifier,
      mode,
      tsCfg,
      isTypeOnly,
      isRequire,
    } = params;

    if (specifier === "<dynamic>") {
      return {
        targetFileId: null,
        resolutionStatus: "unsupported",
        resolutionMode: mode,
        resolvedPackageName: null,
        resolvedSubpath: null,
        diagnostic: "non_literal_dynamic_specifier",
        candidatePaths: [],
      };
    }

    if (
      /^(https?:|data:|virtual:|webpack:|file:)/i.test(specifier) ||
      specifier.includes("!")
    ) {
      return {
        targetFileId: null,
        resolutionStatus: "unsupported",
        resolutionMode: mode,
        resolvedPackageName: null,
        resolvedSubpath: null,
        diagnostic: "unsupported_specifier_scheme",
        candidatePaths: [],
      };
    }

    if (isBuiltinModule(specifier)) {
      const normalizedPkg = specifier.startsWith("node:")
        ? specifier
        : `node:${specifier}`;
      return {
        targetFileId: null,
        resolutionStatus: "resolved_external",
        resolutionMode: mode,
        resolvedPackageName: normalizedPkg,
        resolvedSubpath: null,
        diagnostic: null,
        candidatePaths: [],
      };
    }

    // `#...` package subpath imports
    if (specifier.startsWith("#")) {
      const nearestPkg = findNearestManifest(params.importerRelPath, this.config);
      const mapped = resolvePackageImportsMapping(
        nearestPkg?.importsField ?? null,
        specifier,
        isTypeOnly,
        isRequire
      );
      if (!mapped) {
        return {
          targetFileId: null,
          resolutionStatus: "unresolved",
          resolutionMode: mode,
          resolvedPackageName: null,
          resolvedSubpath: null,
          diagnostic: "package_imports_no_match",
          candidatePaths: [],
        };
      }
      if (mapped.startsWith("./") || mapped.startsWith("../")) {
        const baseDir = nearestPkg?.packageDir ?? "";
        const relTarget = baseDir
          ? path.posix.join(baseDir, mapped)
          : mapped;
        return this.resolveInternalPath(normalizePosix(relTarget), mode, isTypeOnly);
      }
      return this.resolveExternalOrWorkspaceSpecifier(
        mapped,
        mode,
        isTypeOnly,
        isRequire,
        []
      );
    }

    // Relative or project-root-relative internal paths
    if (
      specifier.startsWith("./") ||
      specifier.startsWith("../") ||
      specifier.startsWith("/")
    ) {
      if (specifier.startsWith("/")) {
        const absResolved = path.posix.normalize(specifier);
        const relTarget = normalizePosix(absResolved);
        return this.resolveInternalPath(relTarget, mode, isTypeOnly);
      }

      const rawJoined = importerDir
        ? path.posix.join(importerDir, specifier)
        : specifier;
      const normalized = path.posix.normalize(rawJoined);
      if (normalized === ".." || normalized.startsWith("../")) {
        return {
          targetFileId: null,
          resolutionStatus: "blocked",
          resolutionMode: mode,
          resolvedPackageName: null,
          resolvedSubpath: null,
          diagnostic: "path_escapes_project_root",
          candidatePaths: [],
        };
      }

      // Check tsconfig rootDirs overlays when importer resides in a configured rootDir
      if (tsCfg && tsCfg.rootDirs.length > 1) {
        const matches: Array<{ file: StoredFileRecord; candidates: string[] }> = [];
        const allCands: string[] = [];
        for (const rootDir of tsCfg.rootDirs) {
          const prefix = rootDir ? `${rootDir}/` : "";
          const relInsideRoot = prefix
            ? importerDir.startsWith(rootDir)
              ? importerDir.slice(rootDir.length).replace(/^\//, "")
              : null
            : importerDir;
          if (relInsideRoot !== null) {
            for (const candRoot of tsCfg.rootDirs) {
              const candBase = candRoot ? `${candRoot}/` : "";
              const probeRaw = path.posix.normalize(
                path.posix.join(candBase + relInsideRoot, specifier)
              );
              if (!probeRaw.startsWith("..")) {
                const probeRes = this.resolveInternalPath(
                  normalizePosix(probeRaw),
                  mode,
                  isTypeOnly
                );
                allCands.push(...probeRes.candidatePaths);
                if (
                  probeRes.resolutionStatus === "resolved_internal" &&
                  probeRes.targetFileId !== null
                ) {
                  const rec = this.inventory.byFileId.get(probeRes.targetFileId);
                  if (rec && !matches.some((m) => m.file.fileId === rec.fileId)) {
                    matches.push({ file: rec, candidates: probeRes.candidatePaths });
                  }
                }
              }
            }
            break;
          }
        }
        if (matches.length > 1) {
          return {
            targetFileId: null,
            resolutionStatus: "ambiguous",
            resolutionMode: mode,
            resolvedPackageName: null,
            resolvedSubpath: null,
            diagnostic: `ambiguous_rootDirs:${matches.map((m) => m.file.relativePath).join("|")}`,
            candidatePaths: dedupLimitCandidates(allCands),
          };
        }
        if (matches.length === 1) {
          return {
            targetFileId: matches[0]!.file.fileId,
            resolutionStatus: "resolved_internal",
            resolutionMode: mode,
            resolvedPackageName: null,
            resolvedSubpath: null,
            diagnostic: null,
            candidatePaths: dedupLimitCandidates(allCands),
          };
        }
      }

      return this.resolveInternalPath(normalizePosix(normalized), mode, isTypeOnly);
    }

    // Bare specifier: try tsconfig `paths` -> `baseUrl` -> workspace package -> external package
    const triedCandidates: string[] = [];
    if (tsCfg && tsCfg.paths.length > 0) {
      const pathRes = this.tryResolveTsPaths(
        specifier,
        tsCfg.paths,
        mode,
        isTypeOnly,
        triedCandidates
      );
      if (pathRes) return pathRes;
    }

    if (tsCfg && tsCfg.baseUrl !== null && mode !== "ts_classic") {
      const baseCandidate = tsCfg.baseUrl
        ? normalizePosix(`${tsCfg.baseUrl}/${specifier}`)
        : normalizePosix(specifier);
      const internal = this.resolveInternalPath(baseCandidate, mode, isTypeOnly);
      triedCandidates.push(...internal.candidatePaths);
      if (
        internal.resolutionStatus === "resolved_internal" ||
        internal.resolutionStatus === "ambiguous"
      ) {
        return {
          ...internal,
          candidatePaths: dedupLimitCandidates(triedCandidates),
        };
      }
    }

    return this.resolveExternalOrWorkspaceSpecifier(
      specifier,
      mode,
      isTypeOnly,
      isRequire,
      triedCandidates
    );
  }

  private tryResolveTsPaths(
    specifier: string,
    mappings: TsPathMapping[],
    mode: ResolutionMode,
    isTypeOnly: boolean,
    triedCandidates: string[]
  ): ModuleResolveOutput | null {
    for (const m of mappings) {
      let matched = false;
      let captured = "";
      if (!m.hasWildcard) {
        matched = specifier === m.pattern;
      } else if (
        specifier.startsWith(m.prefix) &&
        specifier.endsWith(m.suffix) &&
        specifier.length >= m.prefix.length + m.suffix.length
      ) {
        matched = true;
        captured = specifier.slice(
          m.prefix.length,
          specifier.length - m.suffix.length
        );
      }
      if (!matched) continue;

      for (const rawTarget of m.targets) {
        const substituted = m.hasWildcard
          ? rawTarget.replace("*", captured)
          : rawTarget;
        const normalized = normalizePosix(substituted);
        const res = this.resolveInternalPath(normalized, mode, isTypeOnly);
        triedCandidates.push(...res.candidatePaths);
        if (
          res.resolutionStatus === "resolved_internal" ||
          res.resolutionStatus === "ambiguous" ||
          res.resolutionStatus === "blocked"
        ) {
          return {
            ...res,
            candidatePaths: dedupLimitCandidates(triedCandidates),
          };
        }
      }
    }
    return null;
  }

  private resolveInternalPath(
    baseRelPath: string,
    mode: ResolutionMode,
    isTypeOnly: boolean
  ): ModuleResolveOutput {
    const candidates = this.buildInternalCandidatePaths(baseRelPath, mode, isTypeOnly);
    const exactMatch = this.findFirstMatch(candidates);
    if (exactMatch) {
      // Check case ambiguity if multiple inventory entries match case-insensitively at same stem
      const lower = exactMatch.relativePath.toLowerCase();
      const caseVariants = this.inventory.byLowerRelPath.get(lower);
      if (caseVariants && caseVariants.length > 1) {
        return {
          targetFileId: null,
          resolutionStatus: "ambiguous",
          resolutionMode: mode,
          resolvedPackageName: null,
          resolvedSubpath: null,
          diagnostic: `ambiguous_case:${caseVariants.join("|")}`,
          candidatePaths: dedupLimitCandidates(candidates),
        };
      }
      return {
        targetFileId: exactMatch.fileId,
        resolutionStatus: "resolved_internal",
        resolutionMode: mode,
        resolvedPackageName: null,
        resolvedSubpath: null,
        diagnostic: null,
        candidatePaths: dedupLimitCandidates(candidates),
      };
    }

    // Distinguish case-mismatch / excluded discovery paths on disk cleanly on misses
    for (const c of candidates) {
      const caseMatch = this.inventory.byLowerRelPath.get(c.toLowerCase());
      if (caseMatch && caseMatch.length > 0) {
        return {
          targetFileId: null,
          resolutionStatus: "unresolved",
          resolutionMode: mode,
          resolvedPackageName: null,
          resolvedSubpath: null,
          diagnostic: `case_mismatch:${caseMatch[0]}`,
          candidatePaths: dedupLimitCandidates(candidates),
        };
      }
    }

    const blockedDiag = this.checkBlockedOrExcludedOnDisk(candidates);
    if (blockedDiag) {
      return {
        targetFileId: null,
        resolutionStatus: "blocked",
        resolutionMode: mode,
        resolvedPackageName: null,
        resolvedSubpath: null,
        diagnostic: blockedDiag,
        candidatePaths: dedupLimitCandidates(candidates),
      };
    }

    return {
      targetFileId: null,
      resolutionStatus: "unresolved",
      resolutionMode: mode,
      resolvedPackageName: null,
      resolvedSubpath: null,
      diagnostic: "module_not_found",
      candidatePaths: dedupLimitCandidates(candidates),
    };
  }

  private buildInternalCandidatePaths(
    baseRelPath: string,
    mode: ResolutionMode,
    isTypeOnly: boolean
  ): string[] {
    const candidates: string[] = [];
    const ext = path.posix.extname(baseRelPath).toLowerCase();
    const configuredExts = mode === "js_esm" || mode === "js_cjs"
      ? JS_EXTENSIONS
      : TS_EXTENSIONS;
    const exts = isTypeOnly
      ? configuredExts
      : configuredExts.filter((candidateExt) => !candidateExt.startsWith(".d."));

    if (ext && RECOGNIZED_SPECIFIER_EXTENSIONS.has(ext)) {
      candidates.push(baseRelPath);
      // TS ESM / Bundler allows `./foo.js` -> `./foo.ts` / `./foo.tsx`, `.mjs` -> `.mts`, `.cjs` -> `.cts`
      if (mode === "ts_nodenext" || mode === "ts_bundler") {
        const stem = baseRelPath.slice(0, -ext.length);
        if (ext === ".js") {
          candidates.push(`${stem}.ts`, `${stem}.tsx`);
          if (isTypeOnly) candidates.push(`${stem}.d.ts`);
        } else if (ext === ".jsx") {
          candidates.push(`${stem}.tsx`, `${stem}.ts`);
        } else if (ext === ".mjs") {
          candidates.push(`${stem}.mts`);
          if (isTypeOnly) candidates.push(`${stem}.d.mts`);
        } else if (ext === ".cjs") {
          candidates.push(`${stem}.cts`);
          if (isTypeOnly) candidates.push(`${stem}.d.cts`);
        }
      }
      return candidates;
    }

    // Compound non-terminal suffixes (e.g. `./domain.slice`, `./view.styles`) may match verbatim
    // if a literal file exists, or probe standard code extensions and directory index files.
    if (ext) {
      candidates.push(baseRelPath);
    }

    for (const e of exts) {
      candidates.push(`${baseRelPath}${e}`);
    }

    // Check directory package.json main/module/types if present in inventory
    const dirPkgPath = baseRelPath ? `${baseRelPath}/package.json` : "package.json";
    if (this.inventory.byRelPath.has(dirPkgPath)) {
      const m = this.config.manifests.find((x) => x.manifestPath === dirPkgPath);
      if (m) {
        const entryFields = isTypeOnly
          ? [m.types, m.module, m.main]
          : [m.module, m.main];
        for (const entryField of entryFields) {
          if (entryField && typeof entryField === "string") {
            const norm = normalizePosix(
              baseRelPath ? path.posix.join(baseRelPath, entryField) : entryField
            );
            candidates.push(norm);
            for (const e of exts) {
              candidates.push(`${norm}${e}`);
            }
          }
        }
      }
    }

    for (const e of exts) {
      candidates.push(baseRelPath ? `${baseRelPath}/index${e}` : `index${e}`);
    }

    return candidates;
  }

  private findFirstMatch(candidates: string[]): StoredFileRecord | null {
    for (const cand of candidates) {
      const rec = this.inventory.byRelPath.get(cand);
      if (rec) return rec;
    }
    return null;
  }

  private checkBlockedOrExcludedOnDisk(candidates: string[]): string | null {
    const absRoot = path.resolve(this.config.canonicalRoot);
    let realRootCached: string | null = null;

    for (const cand of candidates.slice(0, 6)) {
      if (cand.startsWith("node_modules/") || cand.startsWith(".git/")) {
        return "excluded_by_discovery";
      }
      const absCand = path.resolve(absRoot, cand);
      try {
        const lstat = fs.lstatSync(absCand);
        if (lstat.isSymbolicLink()) {
          realRootCached = realRootCached ?? fs.realpathSync(absRoot);
          const realTarget = fs.realpathSync(absCand);
          const normRoot = realRootCached.endsWith(path.sep)
            ? realRootCached
            : realRootCached + path.sep;
          if (realTarget !== realRootCached && !realTarget.startsWith(normRoot)) {
            return "symlink_escapes_project_root";
          }
        }
        return "excluded_by_discovery";
      } catch {
        // File genuinely does not exist on disk
      }
    }
    return null;
  }

  private resolveExternalOrWorkspaceSpecifier(
    specifier: string,
    mode: ResolutionMode,
    isTypeOnly: boolean,
    isRequire: boolean,
    priorCandidates: string[]
  ): ModuleResolveOutput {
    const { packageName, subpath } = splitBareSpecifier(specifier);

    // 1. Workspace internal package
    const ws = this.config.workspacePackages.get(packageName);
    if (ws) {
      const m = ws.manifest;
      const expRes = resolvePackageExportsTarget(
        m.exportsField,
        subpath,
        isTypeOnly,
        isRequire
      );
      if (expRes.explicitlyBlocked) {
        return {
          targetFileId: null,
          resolutionStatus: "blocked",
          resolutionMode: mode,
          resolvedPackageName: packageName,
          resolvedSubpath: subpath,
          diagnostic: "workspace_subpath_not_exported",
          candidatePaths: dedupLimitCandidates(priorCandidates),
        };
      }

      const targetRelInPkg = expRes.matched && expRes.targetRel
        ? expRes.targetRel
        : subpath
          ? subpath
          : isTypeOnly
            ? m.types ?? m.source ?? m.module ?? m.main ?? "index"
            : m.source ?? m.module ?? m.main ?? "index";
      const joined = normalizePosix(
        path.posix.join(m.packageDir, targetRelInPkg)
      );
      const internal = this.resolveInternalPath(joined, mode, isTypeOnly);
      return {
        ...internal,
        resolvedPackageName: packageName,
        resolvedSubpath: subpath,
        candidatePaths: dedupLimitCandidates([
          ...priorCandidates,
          ...internal.candidatePaths,
        ]),
      };
    }

    // 2. Direct single-file check for node_modules/<pkg>/package.json (no recursive scanning!)
    const directPkg = this.readExternalPackageDirect(packageName);
    const isDeclared = this.config.declaredExternalPackages.has(packageName);

    if (directPkg.exists) {
      if (directPkg.exportsField !== null && directPkg.exportsField !== undefined) {
        const expCheck = resolvePackageExportsTarget(
          directPkg.exportsField,
          subpath,
          isTypeOnly,
          isRequire
        );
        if (expCheck.explicitlyBlocked) {
          return {
            targetFileId: null,
            resolutionStatus: "blocked",
            resolutionMode: mode,
            resolvedPackageName: packageName,
            resolvedSubpath: subpath,
            diagnostic: "package_subpath_not_exported",
            candidatePaths: dedupLimitCandidates(priorCandidates),
          };
        }
      }
      return {
        targetFileId: null,
        resolutionStatus: "resolved_external",
        resolutionMode: mode,
        resolvedPackageName: packageName,
        resolvedSubpath: subpath,
        diagnostic: null,
        candidatePaths: dedupLimitCandidates(priorCandidates),
      };
    }

    if (isDeclared) {
      return {
        targetFileId: null,
        resolutionStatus: "resolved_external",
        resolutionMode: mode,
        resolvedPackageName: packageName,
        resolvedSubpath: subpath,
        diagnostic: null,
        candidatePaths: dedupLimitCandidates(priorCandidates),
      };
    }

    return {
      targetFileId: null,
      resolutionStatus: "unresolved",
      resolutionMode: mode,
      resolvedPackageName: packageName,
      resolvedSubpath: subpath,
      diagnostic: "missing_package_or_undeclared",
      candidatePaths: dedupLimitCandidates(priorCandidates),
    };
  }

  private readExternalPackageDirect(packageName: string): CachedExternalPackage {
    const cached = this.extPkgCache.get(packageName);
    if (cached) return cached;

    this.metrics.externalPkgReads += 1;
    const pkgJsonPath = path.resolve(
      this.config.canonicalRoot,
      "node_modules",
      packageName,
      "package.json"
    );
    let result: CachedExternalPackage = {
      exists: false,
      exportsField: null,
      main: null,
      module: null,
      types: null,
    };

    try {
      const stat = fs.statSync(pkgJsonPath);
      if (stat.isFile() && stat.size <= 512 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8")) as Record<
          string,
          unknown
        >;
        result = {
          exists: true,
          exportsField: parsed.exports ?? null,
          main: typeof parsed.main === "string" ? parsed.main : null,
          module: typeof parsed.module === "string" ? parsed.module : null,
          types:
            typeof parsed.types === "string"
              ? parsed.types
              : typeof parsed.typings === "string"
                ? parsed.typings
                : null,
        };
      }
    } catch {
      // Package not installed locally under node_modules
    }

    this.extPkgCache.set(packageName, result);
    return result;
  }
}

function dedupLimitCandidates(paths: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 64) break;
  }
  return out;
}
