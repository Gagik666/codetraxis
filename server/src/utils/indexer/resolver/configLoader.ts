import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { StageStorageFacade } from "../stageTypes";

export const RESOLVER_CONFIG_LOADER_VERSION = 1;
const MAX_CONFIG_FILE_BYTES = 1024 * 1024; // 1 MiB safety limit
const MAX_EXTENDS_DEPTH = 16;
const MAX_DISCOVERED_CONFIGS = 64;

export type ResolutionMode =
  | "ts_bundler"
  | "ts_nodenext"
  | "ts_node10"
  | "ts_classic"
  | "js_esm"
  | "js_cjs";

export interface TsPathMapping {
  pattern: string;
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[]; // Normalized project-relative patterns
}

export interface ParsedTsConfig {
  configPath: string;
  configDir: string;
  resolutionMode: ResolutionMode;
  moduleKind: string | null;
  baseUrl: string | null; // Project-relative directory ("" for root)
  rootDirs: string[]; // Project-relative directories
  paths: TsPathMapping[];
  extendsChain: string[];
}

export interface PackageManifestInfo {
  manifestPath: string;
  packageDir: string; // Project-relative dir ("" for root)
  name: string | null;
  type: "module" | "commonjs" | null;
  main: string | null;
  module: string | null;
  types: string | null;
  source: string | null;
  browser: string | Record<string, string | false> | null;
  exportsField: unknown;
  importsField: Record<string, unknown> | null;
  declaredDependencies: Set<string>;
  workspacePatterns: string[];
}

export interface WorkspacePackageEntry {
  name: string;
  manifest: PackageManifestInfo;
}

export interface ProjectResolutionConfig {
  canonicalRoot: string;
  defaultMode: ResolutionMode;
  rootConfig: ParsedTsConfig | null;
  tsConfigs: ParsedTsConfig[];
  manifests: PackageManifestInfo[];
  rootManifest: PackageManifestInfo | null;
  workspacePackages: Map<string, WorkspacePackageEntry>;
  declaredExternalPackages: Set<string>;
  diagnostics: string[];
  configFingerprint: string;
}

function normalizeRelPosix(rel: string): string {
  const cleaned = rel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  return path.posix.normalize(cleaned);
}

function joinRelPosix(baseDir: string, target: string): string {
  const joined = baseDir ? path.posix.join(baseDir, target) : target;
  return normalizeRelPosix(joined);
}

function isWithinRoot(canonicalRoot: string, candidatePath: string): boolean {
  const normRoot = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;
  return candidatePath === canonicalRoot || candidatePath.startsWith(normRoot);
}

/**
 * Strips JSONC comments (// line and block comments) and trailing commas safely
 * without modifying string literals.
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = "";
  let i = 0;
  const len = input.length;
  let inString = false;
  let escaped = false;

  while (i < len) {
    const ch = input[i]!;
    const next = i + 1 < len ? input[i + 1] : "";

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && input[i] !== "\n" && input[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas outside strings
  let finalOut = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      finalOut += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      finalOut += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k += 1;
      if (k < out.length && (out[k] === "}" || out[k] === "]")) {
        continue;
      }
    }
    finalOut += ch;
  }

  return finalOut;
}

async function readBoundedJsonFile(
  canonicalRoot: string,
  relativePath: string,
  allowJsonc: boolean
): Promise<{ ok: true; data: Record<string, unknown>; rawHash: string } | { ok: false; error: string }> {
  const absRoot = path.resolve(canonicalRoot);
  const absPath = path.resolve(absRoot, relativePath);
  if (!isWithinRoot(absRoot, absPath)) {
    return { ok: false, error: `config_outside_root:${relativePath}` };
  }

  try {
    const st = await fs.lstat(absPath);
    if (st.isSymbolicLink()) {
      const realTarget = await fs.realpath(absPath);
      const realRoot = await fs.realpath(absRoot);
      if (!isWithinRoot(realRoot, realTarget)) {
        return { ok: false, error: `config_symlink_escape:${relativePath}` };
      }
    }
    const stat = await fs.stat(absPath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) {
      return { ok: false, error: `config_oversized_or_nonfile:${relativePath}` };
    }
    const buf = await fs.readFile(absPath);
    const rawHash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
    const text = buf.toString("utf-8");
    const prepared = allowJsonc ? stripJsonCommentsAndTrailingCommas(text) : text;
    const parsed = JSON.parse(prepared) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `config_invalid_object:${relativePath}` };
    }
    return { ok: true, data: parsed as Record<string, unknown>, rawHash };
  } catch (err) {
    const msg = err instanceof Error ? err.message.split("\n")[0] : "read_parse_error";
    return { ok: false, error: `config_parse_failed:${relativePath}:${msg}` };
  }
}

function mapModuleResolutionMode(
  rawModuleResolution: unknown,
  rawModule: unknown,
  rootPackageType: "module" | "commonjs" | null
): ResolutionMode {
  const mr =
    typeof rawModuleResolution === "string"
      ? rawModuleResolution.trim().toLowerCase()
      : "";
  if (mr === "bundler") return "ts_bundler";
  if (mr === "nodenext" || mr === "node16") return "ts_nodenext";
  if (mr === "node" || mr === "node10") return "ts_node10";
  if (mr === "classic") return "ts_classic";

  const mod = typeof rawModule === "string" ? rawModule.trim().toLowerCase() : "";
  if (mod === "nodenext" || mod === "node16") return "ts_nodenext";

  if (rootPackageType === "module" && !mr) {
    return "ts_bundler";
  }
  return "ts_bundler";
}

function compilePathMappings(
  rawPaths: unknown,
  pathResolutionBaseRel: string
): TsPathMapping[] {
  if (!rawPaths || typeof rawPaths !== "object" || Array.isArray(rawPaths)) {
    return [];
  }
  const mappings: TsPathMapping[] = [];
  for (const [pattern, targetList] of Object.entries(rawPaths as Record<string, unknown>)) {
    if (!Array.isArray(targetList)) continue;
    const starIdx = pattern.indexOf("*");
    const hasWildcard = starIdx !== -1;
    const prefix = hasWildcard ? pattern.slice(0, starIdx) : pattern;
    const suffix = hasWildcard ? pattern.slice(starIdx + 1) : "";
    const targets: string[] = [];

    for (const rawT of targetList) {
      if (typeof rawT !== "string") continue;
      const resolvedPattern = joinRelPosix(pathResolutionBaseRel, rawT);
      if (resolvedPattern) {
        targets.push(resolvedPattern);
      }
    }

    if (targets.length > 0) {
      mappings.push({ pattern, prefix, suffix, hasWildcard, targets });
    }
  }

  // Exact matches first, then longest prefix+suffix wildcard matches
  mappings.sort((a, b) => {
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    return b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length);
  });

  return mappings;
}

async function resolveTsConfigWithExtends(
  canonicalRoot: string,
  configRelPath: string,
  diagnostics: string[],
  hashes: string[],
  stack: Set<string>,
  depth: number
): Promise<Record<string, unknown> | null> {
  if (depth > MAX_EXTENDS_DEPTH) {
    diagnostics.push(`tsconfig_extends_depth_exceeded:${configRelPath}`);
    return null;
  }
  if (stack.has(configRelPath)) {
    diagnostics.push(`tsconfig_circular_extends:${configRelPath}`);
    return null;
  }

  stack.add(configRelPath);
  try {
    const read = await readBoundedJsonFile(canonicalRoot, configRelPath, true);
    if (!read.ok) {
      diagnostics.push(read.error);
      return null;
    }
    hashes.push(`${configRelPath}:${read.rawHash}`);
    const data = read.data;
    const configDir = path.posix.dirname(configRelPath);
    const normDir = configDir === "." ? "" : configDir;

    let mergedOptions: Record<string, unknown> = {};
    const extendsList: string[] =
      typeof data.extends === "string"
        ? [data.extends]
        : Array.isArray(data.extends)
          ? data.extends.filter((x): x is string => typeof x === "string")
          : [];

    for (const extTarget of extendsList) {
      if (extTarget.startsWith("./") || extTarget.startsWith("../") || extTarget.startsWith("/")) {
        const joined = extTarget.startsWith("/")
          ? normalizeRelPosix(extTarget)
          : joinRelPosix(normDir, extTarget);
        const candidates = joined.endsWith(".json") ? [joined] : [joined, `${joined}.json`];
        let loadedParent: Record<string, unknown> | null = null;
        for (const cand of candidates) {
          const res = await resolveTsConfigWithExtends(
            canonicalRoot,
            cand,
            diagnostics,
            hashes,
            stack,
            depth + 1
          );
          if (res) {
            loadedParent = res;
            break;
          }
        }
        if (loadedParent && typeof loadedParent.compilerOptions === "object" && loadedParent.compilerOptions) {
          mergedOptions = {
            ...mergedOptions,
            ...(loadedParent.compilerOptions as Record<string, unknown>),
          };
        }
      } else {
        // Direct package extends check (e.g., "@tsconfig/node20/tsconfig.json") without recursive node_modules scan
        const pkgExtRel = normalizeRelPosix(`node_modules/${extTarget}`);
        const cands = pkgExtRel.endsWith(".json")
          ? [pkgExtRel]
          : [pkgExtRel, `${pkgExtRel}.json`, `${pkgExtRel}/tsconfig.json`];
        let loadedPkgParent: Record<string, unknown> | null = null;
        for (const cand of cands) {
          const check = await readBoundedJsonFile(canonicalRoot, cand, true);
          if (check.ok) {
            hashes.push(`${cand}:${check.rawHash}`);
            loadedPkgParent = check.data;
            break;
          }
        }
        if (
          loadedPkgParent &&
          typeof loadedPkgParent.compilerOptions === "object" &&
          loadedPkgParent.compilerOptions
        ) {
          mergedOptions = {
            ...mergedOptions,
            ...(loadedPkgParent.compilerOptions as Record<string, unknown>),
          };
        } else {
          diagnostics.push(`tsconfig_package_extends_unresolved:${extTarget}`);
        }
      }
    }

    const ownOpts =
      data.compilerOptions &&
      typeof data.compilerOptions === "object" &&
      !Array.isArray(data.compilerOptions)
        ? (data.compilerOptions as Record<string, unknown>)
        : {};

    // Resolve paths/baseUrl relative to the config where they are defined
    const finalOpts: Record<string, unknown> = {
      ...mergedOptions,
      ...ownOpts,
    };
    if (typeof ownOpts.baseUrl === "string") {
      finalOpts.__resolvedBaseUrl = joinRelPosix(normDir, ownOpts.baseUrl);
    } else if (typeof mergedOptions.__resolvedBaseUrl === "string") {
      finalOpts.__resolvedBaseUrl = mergedOptions.__resolvedBaseUrl;
    }

    if (ownOpts.paths !== undefined) {
      const pathBase =
        typeof ownOpts.baseUrl === "string"
          ? joinRelPosix(normDir, ownOpts.baseUrl)
          : typeof finalOpts.__resolvedBaseUrl === "string"
            ? (finalOpts.__resolvedBaseUrl as string)
            : normDir;
      finalOpts.__compiledPaths = compilePathMappings(ownOpts.paths, pathBase);
    } else if (mergedOptions.__compiledPaths) {
      finalOpts.__compiledPaths = mergedOptions.__compiledPaths;
    }

    if (Array.isArray(ownOpts.rootDirs)) {
      finalOpts.__resolvedRootDirs = ownOpts.rootDirs
        .filter((d): d is string => typeof d === "string")
        .map((d) => joinRelPosix(normDir, d));
    }

    return { ...data, compilerOptions: finalOpts };
  } finally {
    stack.delete(configRelPath);
  }
}

function parsePackageManifest(
  manifestPath: string,
  data: Record<string, unknown>
): PackageManifestInfo {
  const rawDir = path.posix.dirname(manifestPath);
  const packageDir = rawDir === "." ? "" : rawDir;
  const declared = new Set<string>();
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const depObj = data[field];
    if (depObj && typeof depObj === "object" && !Array.isArray(depObj)) {
      for (const pkgName of Object.keys(depObj)) {
        declared.add(pkgName);
      }
    }
  }

  let workspacePatterns: string[] = [];
  if (Array.isArray(data.workspaces)) {
    workspacePatterns = data.workspaces.filter((w): w is string => typeof w === "string");
  } else if (
    data.workspaces &&
    typeof data.workspaces === "object" &&
    Array.isArray((data.workspaces as { packages?: unknown }).packages)
  ) {
    workspacePatterns = (data.workspaces as { packages: unknown[] }).packages.filter(
      (w): w is string => typeof w === "string"
    );
  }

  return {
    manifestPath,
    packageDir,
    name: typeof data.name === "string" ? data.name : null,
    type: data.type === "module" || data.type === "commonjs" ? data.type : null,
    main: typeof data.main === "string" ? data.main : null,
    module: typeof data.module === "string" ? data.module : null,
    types:
      typeof data.types === "string"
        ? data.types
        : typeof data.typings === "string"
          ? data.typings
          : null,
    source: typeof data.source === "string" ? data.source : null,
    browser:
      typeof data.browser === "string" ||
      (data.browser && typeof data.browser === "object" && !Array.isArray(data.browser))
        ? (data.browser as string | Record<string, string | false>)
        : null,
    exportsField: data.exports ?? null,
    importsField:
      data.imports && typeof data.imports === "object" && !Array.isArray(data.imports)
        ? (data.imports as Record<string, unknown>)
        : null,
    declaredDependencies: declared,
    workspacePatterns,
  };
}

function matchesWorkspacePattern(packageDir: string, patterns: string[]): boolean {
  if (!packageDir || patterns.length === 0) return false;
  for (const rawPat of patterns) {
    const pat = normalizeRelPosix(rawPat);
    if (!pat) continue;
    if (pat === packageDir) return true;
    if (pat.endsWith("/*")) {
      const prefix = pat.slice(0, -1); // includes trailing "/"
      if (packageDir.startsWith(prefix) && !packageDir.slice(prefix.length).includes("/")) {
        return true;
      }
    } else if (pat.endsWith("/**")) {
      const prefix = pat.slice(0, -3);
      if (packageDir === prefix || packageDir.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

export async function loadProjectResolutionConfig(
  canonicalRoot: string,
  storage: StageStorageFacade
): Promise<ProjectResolutionConfig> {
  const diagnostics: string[] = [];
  const hashes: string[] = [];

  // Fetch all *.json files in inventory boundedly (only config filenames we care about)
  const configFiles: string[] = [];
  const manifestFiles: string[] = [];

  let offset = 0;
  for (;;) {
    const jsonFiles = await storage.getFilesByExtension("json", {
      limit: 500,
      offset,
    });
    if (jsonFiles.length === 0) break;
    for (const f of jsonFiles) {
      if (f.entryType !== "file") continue;
      if (f.fileName === "package.json" && manifestFiles.length < MAX_DISCOVERED_CONFIGS) {
        manifestFiles.push(f.relativePath);
      } else if (
        (f.fileName === "tsconfig.json" ||
          f.fileName === "jsconfig.json" ||
          /^tsconfig\..+\.json$/i.test(f.fileName)) &&
        configFiles.length < MAX_DISCOVERED_CONFIGS
      ) {
        configFiles.push(f.relativePath);
      }
    }
    if (jsonFiles.length < 500) break;
    offset += 500;
  }

  manifestFiles.sort();
  configFiles.sort();

  const manifests: PackageManifestInfo[] = [];
  const declaredExternalPackages = new Set<string>();
  let rootManifest: PackageManifestInfo | null = null;

  for (const mPath of manifestFiles) {
    const read = await readBoundedJsonFile(canonicalRoot, mPath, false);
    if (!read.ok) {
      diagnostics.push(read.error);
      continue;
    }
    hashes.push(`${mPath}:${read.rawHash}`);
    const parsed = parsePackageManifest(mPath, read.data);
    manifests.push(parsed);
    for (const dep of parsed.declaredDependencies) {
      declaredExternalPackages.add(dep);
    }
    if (mPath === "package.json") {
      rootManifest = parsed;
    }
  }

  const workspacePackages = new Map<string, WorkspacePackageEntry>();
  if (rootManifest && rootManifest.workspacePatterns.length > 0) {
    for (const m of manifests) {
      if (
        m.packageDir &&
        m.name &&
        matchesWorkspacePattern(m.packageDir, rootManifest.workspacePatterns)
      ) {
        workspacePackages.set(m.name, { name: m.name, manifest: m });
      }
    }
  }
  // Also allow intra-monorepo non-root named packages referenced locally if rootManifest exists without workspaces
  const tsConfigs: ParsedTsConfig[] = [];
  let rootConfig: ParsedTsConfig | null = null;

  for (const cPath of configFiles) {
    const stack = new Set<string>();
    const resolved = await resolveTsConfigWithExtends(
      canonicalRoot,
      cPath,
      diagnostics,
      hashes,
      stack,
      0
    );
    if (!resolved) continue;
    const opts = (resolved.compilerOptions ?? {}) as Record<string, unknown>;
    const rawDir = path.posix.dirname(cPath);
    const configDir = rawDir === "." ? "" : rawDir;
    const resolutionMode = mapModuleResolutionMode(
      opts.moduleResolution,
      opts.module,
      rootManifest?.type ?? null
    );
    const parsedTs: ParsedTsConfig = {
      configPath: cPath,
      configDir,
      resolutionMode,
      moduleKind: typeof opts.module === "string" ? opts.module : null,
      baseUrl: typeof opts.__resolvedBaseUrl === "string" ? opts.__resolvedBaseUrl : null,
      rootDirs: Array.isArray(opts.__resolvedRootDirs)
        ? (opts.__resolvedRootDirs as string[])
        : [],
      paths: Array.isArray(opts.__compiledPaths)
        ? (opts.__compiledPaths as TsPathMapping[])
        : [],
      extendsChain: Array.from(stack),
    };
    tsConfigs.push(parsedTs);
    if (cPath === "tsconfig.json" || (cPath === "jsconfig.json" && !rootConfig)) {
      rootConfig = parsedTs;
    }
  }

  const defaultMode: ResolutionMode =
    rootConfig?.resolutionMode ??
    (rootManifest?.type === "module" ? "js_esm" : "js_cjs");

  const configFingerprint = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        loaderVersion: RESOLVER_CONFIG_LOADER_VERSION,
        defaultMode,
        hashes: hashes.sort(),
      })
    )
    .digest("hex")
    .slice(0, 32);

  return {
    canonicalRoot,
    defaultMode,
    rootConfig,
    tsConfigs,
    manifests,
    rootManifest,
    workspacePackages,
    declaredExternalPackages,
    diagnostics,
    configFingerprint,
  };
}
