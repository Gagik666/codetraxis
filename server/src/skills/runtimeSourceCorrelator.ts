import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire, SourceMap } from "node:module";
import path from "node:path";
import type { RetainedRuntimeMeta } from "../utils/agent/debugHub";

export type SourceFreshnessStatus = "verified" | "stale" | "unknown";

export interface RuntimeSourceCorrelation {
  status: "resolved" | "stale" | "ambiguous" | "unresolved";
  method: "source_map" | "metro_symbolication" | "raw_runtime_frame" | "none";
  confidence: "high" | "medium" | "unknown";
  sourceFreshness: SourceFreshnessStatus;
  provenance: "runtime_correlated";
  sourceLocation?: {
    filePath: string;
    line?: number;
    column?: number;
    symbolName?: string;
  };
  reason?: string;
}

export interface ParsedStackFrame {
  rawLocation: string;
  line: number;
  column: number;
  symbolName?: string;
  rawSymbolName?: string;
  frameFamily: "metro_dev" | "hermes_hbc" | "hermes_raw_addr" | "standard";
  isBytecodeOffset?: boolean;
  bundlePath?: string;
  platform?: "ios" | "android" | "web";
  dev?: boolean;
  portHint?: number;
}

export interface HermesReleaseArtifact {
  bundleName: string;
  platform: "ios" | "android" | "web";
  bundlePath: string;
  mapPath: string;
  bundleSha256?: string;
  buildId?: string;
}

const MAX_RAW_STACK_LINES = 64;
const MAX_USEFUL_FRAMES_TO_INSPECT = 16;
const MAX_SOURCEMAP_BYTES = 2 * 1024 * 1024;
const MAX_RELEASE_HBC_SOURCEMAP_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_COMPARE_BYTES = 2 * 1024 * 1024;
const MAX_HBC_INSTRUCTION_TAIL_BYTES = 256;
const BUNDLE_SEARCH_DIRS = ["", "dist", "build", "out", ".next/static", "public"];

const MAX_SOURCEMAP_CACHE_ENTRIES = 12;
const MAX_METRO_CACHE_ENTRIES = 128;
const METRO_CACHE_TTL_MS = 5_000;
const METRO_HTTP_TIMEOUT_MS = 1_500;
const MAX_METRO_RESPONSE_BYTES = 256 * 1024;
const MAX_CONCURRENT_METRO_REQUESTS = 4;

interface CachedSourceMapEntry {
  key: string;
  rawMap: Record<string, unknown>;
  nodeSm?: SourceMap;
  metroCtx?: {
    getOriginalPositionFor: (
      line: number,
      col: number
    ) => { source?: string | null; line?: number | null; column?: number | null; name?: string | null };
  };
  maxGeneratedColumnLine0?: number;
}

const sourceMapCache = new Map<string, CachedSourceMapEntry>();
let sourceMapCacheHits = 0;
let sourceMapCacheMisses = 0;

interface CachedMetroStatus {
  verifiedRoot: string | null;
  expiresAtMs: number;
}
const metroStatusCache = new Map<number, CachedMetroStatus>();

interface CachedMetroFrameResult {
  expiresAtMs: number;
  outcome:
    | { kind: "skip_library" }
    | { kind: "stale" }
    | {
        kind: "resolved";
        freshness: SourceFreshnessStatus;
        loc: { filePath: string; line?: number; column?: number; symbolName?: string };
      }
    | { kind: "unresolved"; reason: string };
}
const metroFrameCache = new Map<string, CachedMetroFrameResult>();
let activeMetroRequests = 0;

export function getSourceCorrelatorCacheStats(): {
  sourceMapEntries: number;
  sourceMapHits: number;
  sourceMapMisses: number;
  metroFrameEntries: number;
} {
  return {
    sourceMapEntries: sourceMapCache.size,
    sourceMapHits: sourceMapCacheHits,
    sourceMapMisses: sourceMapCacheMisses,
    metroFrameEntries: metroFrameCache.size,
  };
}

export function clearSourceCorrelatorCaches(): void {
  sourceMapCache.clear();
  metroStatusCache.clear();
  metroFrameCache.clear();
  sourceMapCacheHits = 0;
  sourceMapCacheMisses = 0;
}

export function normalizeHermesSymbolName(raw?: string): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(/^\?anon_\d+_/, "");
  if (!cleaned || cleaned === "anonymous" || cleaned === "global") return undefined;
  return cleaned;
}

function inferPlatformFromLocation(loc: string): "ios" | "android" | "web" | undefined {
  const m = /[?&]platform=(ios|android|web)\b/i.exec(loc);
  if (m) return m[1]!.toLowerCase() as "ios" | "android" | "web";
  const lower = loc.toLowerCase();
  if (lower.includes("main.jsbundle") || lower.includes(".ios.bundle") || lower.includes("index.ios.")) {
    return "ios";
  }
  if (lower.includes("index.android.bundle") || lower.includes(".android.bundle") || lower.includes("index.android.")) {
    return "android";
  }
  return undefined;
}

function inferDevFromLocation(loc: string): boolean | undefined {
  const m = /[?&]dev=(true|false|1|0)\b/i.exec(loc);
  if (!m) return undefined;
  const v = m[1]!.toLowerCase();
  return v === "true" || v === "1";
}

function isMetroDevBundleUrl(rawLocation: string): boolean {
  return (
    /\.bundle(?:$|\?|\/\/)/i.test(rawLocation) ||
    /[?&]platform=(?:ios|android|web)\b/i.test(rawLocation)
  );
}

function extractMetroBundlePathAndPort(rawLocation: string): { bundlePath: string; portHint?: number } | null {
  try {
    if (/^https?:\/\//i.test(rawLocation)) {
      const u = new URL(rawLocation);
      const portNum = u.port ? Number(u.port) : undefined;
      const portHint =
        portNum && Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
          ? portNum
          : undefined;
      return { bundlePath: `${u.pathname}${u.search}`, portHint };
    }
  } catch {
    return null;
  }
  const slashPath = rawLocation.startsWith("/") ? rawLocation : `/${rawLocation}`;
  return { bundlePath: slashPath };
}

function isInternalOrExternalFrame(rawLocation: string, rawSymbolName?: string): boolean {
  const lower = rawLocation.toLowerCase();
  if (
    lower === "internalbytecode.js" ||
    lower.endsWith("/internalbytecode.js") ||
    lower === "native" ||
    lower === "<anonymous>" ||
    lower === "[native code]" ||
    lower.includes("codetraxisagent/") ||
    lower.includes("codetraxisagent\\") ||
    lower.includes("__tv_") ||
    lower.includes("node_modules/") ||
    lower.includes("node_modules\\") ||
    lower.startsWith("node:")
  ) {
    return true;
  }
  if (rawSymbolName && (rawSymbolName === "__tv_axiosRequest" || rawSymbolName === "__tv_axiosAdapter" || rawSymbolName === "tvFetch")) {
    return true;
  }
  return false;
}

export function parseStackFrames(stack: string): ParsedStackFrame[] {
  const frames: ParsedStackFrame[] = [];
  const lines = stack.split(/\r?\n/);
  const maxLines = Math.min(lines.length, MAX_RAW_STACK_LINES);

  for (let i = 0; i < maxLines; i++) {
    if (frames.length >= MAX_USEFUL_FRAMES_TO_INSPECT) break;
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;

    // Skip bare native frames like "at next (native)" or "at apply (native)"
    if (/^at\s+[^\s(]+\s+\(native\)$/i.test(trimmed) || /^[^@]+@\[native code\]$/i.test(trimmed)) {
      continue;
    }

    let rawSymbolName: string | undefined;
    let rawLocPart: string | undefined;
    let lineNum = 0;
    let colNum = 0;

    // 1. V8 / Hermes: "at fnName (loc:line:col)" or "at (loc:line:col)"
    const v8Parens = /^at\s+(?:async\s+)?(?:([^\s(]+)\s+)?\((.+):(\d+):(\d+)\)$/.exec(trimmed);
    if (v8Parens) {
      rawSymbolName = v8Parens[1];
      rawLocPart = v8Parens[2]!;
      lineNum = Number(v8Parens[3]);
      colNum = Number(v8Parens[4]);
    } else {
      // 2. V8 bare: "at loc:line:col"
      const v8Bare = /^at\s+(?:async\s+)?(.+):(\d+):(\d+)$/.exec(trimmed);
      if (v8Bare && !v8Bare[1]!.includes("(")) {
        rawLocPart = v8Bare[1]!;
        lineNum = Number(v8Bare[2]);
        colNum = Number(v8Bare[3]);
      } else {
        // 3. JSC / Firefox / Hermes: "fnName@loc:line:col"
        const jsc = /^([^@]*)@(.+):(\d+):(\d+)$/.exec(trimmed);
        if (jsc) {
          rawSymbolName = jsc[1] ? jsc[1].trim() : undefined;
          rawLocPart = jsc[2]!;
          lineNum = Number(jsc[3]);
          colNum = Number(jsc[4]);
        }
      }
    }

    if (!rawLocPart || !Number.isInteger(lineNum) || !Number.isInteger(colNum) || lineNum <= 0 || colNum < 0) {
      continue;
    }

    let isAddressAt = false;
    let cleanLoc = rawLocPart.trim();
    if (/^address at\s+/i.test(cleanLoc)) {
      isAddressAt = true;
      cleanLoc = cleanLoc.replace(/^address at\s+/i, "").trim();
    }

    if (isInternalOrExternalFrame(cleanLoc, rawSymbolName)) {
      continue;
    }

    const symbolName = normalizeHermesSymbolName(rawSymbolName);

    if (isAddressAt || /^0x[0-9a-f]+$/i.test(cleanLoc)) {
      if (/^0x[0-9a-f]+$/i.test(cleanLoc)) {
        frames.push({
          rawLocation: cleanLoc,
          line: lineNum,
          column: colNum,
          symbolName,
          rawSymbolName,
          frameFamily: "hermes_raw_addr",
          isBytecodeOffset: true,
        });
        continue;
      }
      frames.push({
        rawLocation: cleanLoc,
        line: lineNum,
        column: colNum,
        symbolName,
        rawSymbolName,
        frameFamily: "hermes_hbc",
        isBytecodeOffset: true,
        platform: inferPlatformFromLocation(cleanLoc),
      });
      continue;
    }

    if (isMetroDevBundleUrl(cleanLoc)) {
      const extracted = extractMetroBundlePathAndPort(cleanLoc);
      frames.push({
        rawLocation: cleanLoc,
        line: lineNum,
        column: colNum,
        symbolName,
        rawSymbolName,
        frameFamily: "metro_dev",
        bundlePath: extracted?.bundlePath,
        portHint: extracted?.portHint,
        platform: inferPlatformFromLocation(cleanLoc),
        dev: inferDevFromLocation(cleanLoc),
      });
      continue;
    }

    frames.push({
      rawLocation: cleanLoc,
      line: lineNum,
      column: colNum,
      symbolName,
      rawSymbolName,
      frameFamily: "standard",
    });
  }

  return frames;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isInsideRealRoot(candidateReal: string, realRoot: string): boolean {
  return candidateReal === realRoot || candidateReal.startsWith(realRoot + path.sep);
}

function hasUnsafePathSyntax(raw: string): boolean {
  if (!raw || raw.includes("\0")) return true;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return true;
  }
  if (/^[a-zA-Z]:[\\/]/.test(decoded) || decoded.startsWith("\\\\")) return true;
  if (/^https?:\/\//i.test(decoded)) return true;
  return false;
}

function normalizeToWorkspaceRelative(
  candidatePath: string,
  realRoot: string,
  knownRelativePaths: Set<string>,
  baseDir?: string
): { relPath: string; realAbsPath: string } | null {
  let clean = candidatePath.trim();
  if (!clean || clean.includes("\0")) return null;

  if (clean.startsWith("file://")) {
    try {
      clean = decodeURIComponent(new URL(clean).pathname);
    } catch {
      return null;
    }
  } else {
    try {
      clean = decodeURIComponent(clean);
    } catch {
      return null;
    }
  }

  clean = clean.replace(/^webpack:\/\/\/?/, "");
  const qIdx = clean.indexOf("?");
  if (qIdx >= 0) clean = clean.slice(0, qIdx);

  if (hasUnsafePathSyntax(clean)) return null;

  const tryCandidateAbs = (absPath: string): { relPath: string; realAbsPath: string } | null => {
    const realAbs = safeRealpath(absPath);
    if (!realAbs || !isInsideRealRoot(realAbs, realRoot)) return null;
    const rel = path.relative(realRoot, realAbs).split(path.sep).join("/");
    if (!knownRelativePaths.has(rel)) return null;
    return { relPath: rel, realAbsPath: realAbs };
  };

  if (path.isAbsolute(clean)) {
    return tryCandidateAbs(path.resolve(clean));
  }

  if (baseDir) {
    const resolvedFromBase = path.resolve(baseDir, clean);
    const hit = tryCandidateAbs(resolvedFromBase);
    if (hit) return hit;
  }

  const posixRel = clean.replace(/^\.\//, "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (posixRel.split("/").includes("..")) return null;
  if (knownRelativePaths.has(posixRel)) {
    return tryCandidateAbs(path.resolve(realRoot, posixRel));
  }
  return null;
}

function verifySourceContentFreshness(
  realWsPath: string,
  rawMap: Record<string, unknown>,
  originFileName: string
): SourceFreshnessStatus {
  const sources = Array.isArray(rawMap.sources) ? rawMap.sources : null;
  const sourcesContent = Array.isArray(rawMap.sourcesContent) ? rawMap.sourcesContent : null;
  if (!sources || !sourcesContent) return "unknown";

  let idx = sources.indexOf(originFileName);
  if (idx < 0) {
    const base = path.posix.basename(originFileName.replace(/\\/g, "/"));
    const matches = sources
      .map((s, i) => (typeof s === "string" && (s === originFileName || s.endsWith(`/${base}`)) ? i : -1))
      .filter((i) => i >= 0);
    if (matches.length === 1) idx = matches[0]!;
  }
  if (idx < 0) return "unknown";
  const mappedContent = sourcesContent[idx];
  if (typeof mappedContent !== "string") return "unknown";

  try {
    const stat = fs.statSync(realWsPath);
    if (!stat.isFile() || stat.size > MAX_SOURCE_COMPARE_BYTES) return "unknown";
    const diskContent = fs.readFileSync(realWsPath, "utf8");
    const normMap = mappedContent.replace(/\r\n/g, "\n");
    const normDisk = diskContent.replace(/\r\n/g, "\n");
    return normMap === normDisk ? "verified" : "stale";
  } catch {
    return "unknown";
  }
}

function getOrLoadCachedSourceMap(
  realMapPath: string,
  maxBytes: number,
  wantMetroHbcContext: boolean,
  projectRootForMetro: string
): CachedSourceMapEntry | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realMapPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > maxBytes) return null;

  const key = `${realMapPath}:${stat.mtimeMs}:${stat.size}`;
  const existing = sourceMapCache.get(key);
  if (existing) {
    sourceMapCacheHits++;
    // Refresh LRU order
    sourceMapCache.delete(key);
    sourceMapCache.set(key, existing);
    if (wantMetroHbcContext && !existing.metroCtx) {
      attachMetroHbcContext(existing, projectRootForMetro);
    }
    return existing;
  }

  sourceMapCacheMisses++;
  try {
    const rawMap = JSON.parse(fs.readFileSync(realMapPath, "utf8")) as Record<string, unknown>;
    if (!rawMap || rawMap.version !== 3 || !Array.isArray(rawMap.sources)) return null;

    if (typeof rawMap.sourceRoot === "string" && rawMap.sourceRoot.trim()) {
      const sr = rawMap.sourceRoot.trim();
      if (hasUnsafePathSyntax(sr) || sr.split(/[\\/]/).includes("..")) {
        return null;
      }
    }

    const nodeSm = new SourceMap(rawMap as never);
    const entry: CachedSourceMapEntry = { key, rawMap, nodeSm };
    if (wantMetroHbcContext) {
      attachMetroHbcContext(entry, projectRootForMetro);
    }

    if (sourceMapCache.size >= MAX_SOURCEMAP_CACHE_ENTRIES) {
      const oldestKey = sourceMapCache.keys().next().value;
      if (oldestKey) sourceMapCache.delete(oldestKey);
    }
    sourceMapCache.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}

function computeMaxGeneratedColumnLine0(mappings: string): number {
  const firstLine = mappings.split(";")[0] ?? "";
  if (!firstLine) return 0;
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let col = 0;
  let maxCol = 0;
  for (const seg of firstLine.split(",")) {
    if (!seg) continue;
    let shift = 0;
    let value = 0;
    for (let i = 0; i < seg.length; i++) {
      const digit = B64.indexOf(seg[i]!);
      if (digit < 0) break;
      const cont = digit & 32;
      value += (digit & 31) << shift;
      shift += 5;
      if (!cont) {
        const neg = (value & 1) === 1;
        const delta = value >> 1;
        col += neg ? -delta : delta;
        if (col > maxCol) maxCol = col;
        break;
      }
    }
  }
  return maxCol;
}

function attachMetroHbcContext(entry: CachedSourceMapEntry, projectRoot: string): void {
  if (typeof entry.rawMap.mappings === "string") {
    entry.maxGeneratedColumnLine0 = computeMaxGeneratedColumnLine0(entry.rawMap.mappings);
  }
  const rootsToTry = [
    projectRoot,
    process.env.CODETRAXIS_METRO_PACKAGE_ROOT,
  ].filter((r): r is string => Boolean(r && r.trim()));

  for (const root of rootsToTry) {
    try {
      const pkgPath = path.join(root, "package.json");
      if (!fs.existsSync(pkgPath)) continue;
      const req = createRequire(pkgPath);
      const { SourceMapConsumer } = req("source-map");
      let MetroSym: {
        createContext: (
          smc: unknown,
          map: unknown,
          opts: { inputLineStart: number; inputColumnStart: number }
        ) => CachedSourceMapEntry["metroCtx"];
      };
      const directSymPath = path.join(root, "node_modules/metro-symbolicate/src/Symbolication.js");
      if (fs.existsSync(directSymPath)) {
        MetroSym = req(directSymPath);
      } else {
        MetroSym = req("metro-symbolicate/private/Symbolication");
      }
      if (MetroSym && typeof MetroSym.createContext === "function" && SourceMapConsumer) {
        entry.metroCtx = MetroSym.createContext(SourceMapConsumer, entry.rawMap, {
          inputLineStart: 1,
          inputColumnStart: 0,
        });
        return;
      }
    } catch {
      continue;
    }
  }
}

function tryResolveViaLocalSourceMap(
  rawLocation: string,
  line: number,
  column: number,
  realRoot: string,
  knownRelativePaths: Set<string>
): {
  status: "resolved" | "stale";
  freshness: SourceFreshnessStatus;
  loc?: { filePath: string; line?: number; column?: number; symbolName?: string };
} | null {
  let pathname = rawLocation;
  if (/^https?:\/\//i.test(rawLocation)) {
    try {
      pathname = decodeURIComponent(new URL(rawLocation).pathname);
    } catch {
      return null;
    }
  } else {
    try {
      pathname = decodeURIComponent(rawLocation);
    } catch {
      return null;
    }
  }

  const relAsset = pathname.replace(/^\/+/, "");
  if (!relAsset || relAsset.includes("\0") || relAsset.split(/[\\/]/).includes("..")) {
    return null;
  }

  for (const dir of BUNDLE_SEARCH_DIRS) {
    const mapCandidate = path.resolve(realRoot, dir, `${relAsset}.map`);
    const realMap = safeRealpath(mapCandidate);
    if (!realMap || !isInsideRealRoot(realMap, realRoot)) continue;

    const cached = getOrLoadCachedSourceMap(realMap, MAX_SOURCEMAP_BYTES, false, realRoot);
    if (!cached || !cached.nodeSm) continue;
    const { rawMap, nodeSm } = cached;

    try {
      const origin = nodeSm.findOrigin(line, column) as
        | { fileName?: string; lineNumber?: number; columnNumber?: number; name?: string }
        | undefined;
      if (!origin || !origin.fileName) continue;

      const sourceRootPrefix =
        typeof rawMap.sourceRoot === "string" && rawMap.sourceRoot.trim()
          ? rawMap.sourceRoot.trim()
          : "";
      const joinedOrigin = sourceRootPrefix
        ? path.posix.join(sourceRootPrefix, origin.fileName)
        : origin.fileName;

      const baseDirsToTry = [path.dirname(realMap), path.resolve(realRoot, dir), realRoot];
      let wsHit: { relPath: string; realAbsPath: string } | null = null;
      for (const bd of baseDirsToTry) {
        wsHit = normalizeToWorkspaceRelative(joinedOrigin, realRoot, knownRelativePaths, bd);
        if (wsHit) break;
      }
      if (!wsHit) continue;

      const freshness = verifySourceContentFreshness(wsHit.realAbsPath, rawMap, origin.fileName);
      if (freshness === "stale") {
        return { status: "stale", freshness: "stale" };
      }

      return {
        status: "resolved",
        freshness,
        loc: {
          filePath: wsHit.relPath,
          line: typeof origin.lineNumber === "number" ? origin.lineNumber : undefined,
          column: typeof origin.columnNumber === "number" ? origin.columnNumber : undefined,
          symbolName: typeof origin.name === "string" && origin.name ? origin.name : undefined,
        },
      };
    } catch {
      continue;
    }
  }
  return null;
}

function loadRegisteredHermesArtifacts(
  realRoot: string,
  explicit?: HermesReleaseArtifact[]
): HermesReleaseArtifact[] {
  if (Array.isArray(explicit) && explicit.length > 0) return explicit;
  const manifestCandidate = path.join(realRoot, ".codetraxis", "hermes-artifacts.json");
  const realManifest = safeRealpath(manifestCandidate);
  if (!realManifest || !isInsideRealRoot(realManifest, realRoot)) return [];
  try {
    const stat = fs.statSync(realManifest);
    if (!stat.isFile() || stat.size > 128 * 1024) return [];
    const parsed = JSON.parse(fs.readFileSync(realManifest, "utf8")) as {
      artifacts?: HermesReleaseArtifact[];
    };
    return Array.isArray(parsed?.artifacts) ? parsed.artifacts : [];
  } catch {
    return [];
  }
}

function tryResolveHermesHbcFrame(params: {
  frame: ParsedStackFrame;
  realRoot: string;
  knownRelativePaths: Set<string>;
  runtimeMeta?: RetainedRuntimeMeta | null;
  releaseArtifacts?: HermesReleaseArtifact[];
}):
  | {
      status: "resolved";
      freshness: SourceFreshnessStatus;
      loc: { filePath: string; line?: number; column?: number; symbolName?: string };
    }
  | { status: "stale" }
  | { status: "skip_frame" }
  | { status: "unresolved"; reason: string } {
  const { frame, realRoot, knownRelativePaths, runtimeMeta, releaseArtifacts } = params;
  const bundleBase = path.posix.basename(frame.rawLocation.replace(/\\/g, "/"));
  if (!bundleBase || bundleBase.includes("..")) {
    return { status: "unresolved", reason: "invalid_hermes_bundle_name" };
  }

  const artifacts = loadRegisteredHermesArtifacts(realRoot, releaseArtifacts);
  if (artifacts.length === 0) {
    return { status: "unresolved", reason: "unverified_release_bundle_identity" };
  }

  const eventPlatform =
    runtimeMeta?.platform && runtimeMeta.platform !== "unknown"
      ? runtimeMeta.platform
      : frame.platform;

  const byName = artifacts.filter(
    (a) => a && typeof a.bundleName === "string" && path.posix.basename(a.bundleName) === bundleBase
  );
  if (byName.length === 0) {
    return { status: "unresolved", reason: "unverified_release_bundle_identity" };
  }

  const byPlatform = eventPlatform
    ? byName.filter((a) => a.platform === eventPlatform)
    : byName;
  if (byPlatform.length === 0) {
    return { status: "unresolved", reason: "wrong_platform_source_map" };
  }

  const matching =
    runtimeMeta?.buildId
      ? byPlatform.filter((a) => a.buildId === runtimeMeta.buildId)
      : byPlatform;
  if (matching.length === 0) {
    return { status: "unresolved", reason: "bundle_build_id_mismatch" };
  }
  if (matching.length > 1) {
    return { status: "unresolved", reason: "ambiguous_release_bundle_artifact" };
  }

  const artifact = matching[0]!;
  if (artifact.buildId && (!runtimeMeta?.buildId || runtimeMeta.buildId !== artifact.buildId)) {
    return { status: "unresolved", reason: "bundle_build_id_mismatch" };
  }

  const realBundle = safeRealpath(path.resolve(realRoot, artifact.bundlePath));
  const realMap = safeRealpath(path.resolve(realRoot, artifact.mapPath));
  if (
    !realBundle ||
    !realMap ||
    !isInsideRealRoot(realBundle, realRoot) ||
    !isInsideRealRoot(realMap, realRoot)
  ) {
    return { status: "unresolved", reason: "release_artifact_outside_project_root" };
  }

  let bundleStat: fs.Stats;
  try {
    bundleStat = fs.statSync(realBundle);
    if (!bundleStat.isFile()) return { status: "unresolved", reason: "missing_release_bundle" };
  } catch {
    return { status: "unresolved", reason: "missing_release_bundle" };
  }

  if (!artifact.bundleSha256 || !/^[a-f0-9]{64}$/i.test(artifact.bundleSha256)) {
    return { status: "unresolved", reason: "unverified_release_bundle_identity" };
  }
  try {
    const actualSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(realBundle))
      .digest("hex");
    if (actualSha.toLowerCase() !== artifact.bundleSha256.toLowerCase()) {
      return { status: "unresolved", reason: "bundle_fingerprint_mismatch" };
    }
  } catch {
    return { status: "unresolved", reason: "bundle_fingerprint_mismatch" };
  }

  const cached = getOrLoadCachedSourceMap(
    realMap,
    MAX_RELEASE_HBC_SOURCEMAP_BYTES,
    true,
    realRoot
  );
  if (!cached) {
    return { status: "unresolved", reason: "missing_or_invalid_hermes_source_map" };
  }

  const { rawMap, metroCtx, maxGeneratedColumnLine0 } = cached;
  const hermesOffsets = rawMap.x_hermes_function_offsets as Record<string, unknown> | undefined;
  if (!hermesOffsets || typeof hermesOffsets !== "object" || Array.isArray(hermesOffsets)) {
    return { status: "unresolved", reason: "missing_hermes_function_offsets" };
  }

  const segKey = String(frame.line - 1);
  const segArr = hermesOffsets[segKey];
  if (frame.line !== 1 || !Array.isArray(segArr) || segArr.length === 0) {
    return { status: "unresolved", reason: "out_of_range_hermes_bytecode_offset" };
  }

  const maxAllowedOffset =
    typeof maxGeneratedColumnLine0 === "number" && maxGeneratedColumnLine0 > 0
      ? Math.min(bundleStat.size, maxGeneratedColumnLine0 + MAX_HBC_INSTRUCTION_TAIL_BYTES)
      : bundleStat.size;
  if (frame.column < 0 || frame.column > maxAllowedOffset) {
    return { status: "unresolved", reason: "out_of_range_hermes_bytecode_offset" };
  }

  if (!metroCtx) {
    return { status: "unresolved", reason: "metro_symbolicate_unavailable" };
  }

  let origin: {
    source?: string | null;
    line?: number | null;
    column?: number | null;
    name?: string | null;
  };
  try {
    origin = metroCtx.getOriginalPositionFor(frame.line, frame.column);
  } catch {
    return { status: "unresolved", reason: "hermes_symbolication_error" };
  }

  if (!origin || !origin.source || typeof origin.line !== "number") {
    return { status: "unresolved", reason: "no_usable_source_map_mapping" };
  }

  if (/node_modules[\\/]/i.test(origin.source)) {
    return { status: "skip_frame" };
  }

  const baseDirsToTry = [path.dirname(realMap), realRoot];
  let wsHit: { relPath: string; realAbsPath: string } | null = null;
  for (const bd of baseDirsToTry) {
    wsHit = normalizeToWorkspaceRelative(origin.source, realRoot, knownRelativePaths, bd);
    if (wsHit) break;
  }
  if (!wsHit) {
    return { status: "unresolved", reason: "uncomposed_or_unindexed_hermes_source_map" };
  }

  const freshness = verifySourceContentFreshness(wsHit.realAbsPath, rawMap, origin.source);
  if (freshness === "stale") {
    return { status: "stale" };
  }

  return {
    status: "resolved",
    freshness,
    loc: {
      filePath: wsHit.relPath,
      line: origin.line,
      column: typeof origin.column === "number" ? origin.column : undefined,
      symbolName:
        (typeof origin.name === "string" && origin.name ? origin.name : undefined) ??
        frame.symbolName,
    },
  };
}

function extractLineFromMetroCodeFrame(
  codeFrameContent: unknown,
  targetLineNumber: number
): string | null {
  if (typeof codeFrameContent !== "string" || !codeFrameContent) return null;
  const plain = codeFrameContent.replace(/\u001b\[[0-9;]*m/g, "");
  for (const rawLine of plain.split(/\r?\n/)) {
    const m = /^\s*>?\s*(\d+)\s*\|\s?(.*)$/.exec(rawLine);
    if (m && Number(m[1]) === targetLineNumber) {
      return m[2]!;
    }
  }
  return null;
}

async function verifyLocalMetroProjectRoot(port: number, realRoot: string): Promise<boolean> {
  const now = Date.now();
  const cached = metroStatusCache.get(port);
  if (cached && cached.expiresAtMs > now) {
    return cached.verifiedRoot === realRoot;
  }

  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      method: "GET",
      signal: AbortSignal.timeout(METRO_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      metroStatusCache.set(port, { verifiedRoot: null, expiresAtMs: now + 1_500 });
      return false;
    }
    const body = (await res.text()).trim();
    const headerRoot = res.headers.get("x-react-native-project-root");
    const realHeaderRoot = headerRoot ? safeRealpath(headerRoot.trim()) : null;
    const verifiedRoot =
      body === "packager-status:running" && realHeaderRoot ? realHeaderRoot : null;
    metroStatusCache.set(port, { verifiedRoot, expiresAtMs: now + METRO_CACHE_TTL_MS });
    return verifiedRoot === realRoot;
  } catch {
    metroStatusCache.set(port, { verifiedRoot: null, expiresAtMs: now + 1_500 });
    return false;
  }
}

async function symbolicateSingleMetroDevFrame(params: {
  frame: ParsedStackFrame;
  port: number;
  realRoot: string;
  knownRelativePaths: Set<string>;
  runtimeMeta?: RetainedRuntimeMeta | null;
}): Promise<CachedMetroFrameResult["outcome"]> {
  const { frame, port, realRoot, knownRelativePaths, runtimeMeta } = params;
  if (!frame.bundlePath || !frame.bundlePath.startsWith("/")) {
    return { kind: "unresolved", reason: "invalid_metro_bundle_path" };
  }

  if (
    runtimeMeta?.platform &&
    runtimeMeta.platform !== "unknown" &&
    frame.platform &&
    runtimeMeta.platform !== frame.platform
  ) {
    return { kind: "unresolved", reason: "wrong_platform_source_map" };
  }

  const cacheKey = `${realRoot}:${port}:${frame.bundlePath}:${frame.line}:${frame.column}`;
  const now = Date.now();
  const cached = metroFrameCache.get(cacheKey);
  if (cached && cached.expiresAtMs > now) {
    return cached.outcome;
  }

  if (activeMetroRequests >= MAX_CONCURRENT_METRO_REQUESTS) {
    return { kind: "unresolved", reason: "metro_symbolication_busy" };
  }

  activeMetroRequests++;
  try {
    const localBundleUrl = `http://127.0.0.1:${port}${frame.bundlePath}`;
    const reqBody = JSON.stringify({
      stack: [
        {
          file: localBundleUrl,
          lineNumber: frame.line,
          column: frame.column,
          methodName: frame.rawSymbolName ?? frame.symbolName ?? "unknown",
        },
      ],
    });
    if (Buffer.byteLength(reqBody) > 16 * 1024) {
      return { kind: "unresolved", reason: "metro_request_too_large" };
    }

    const res = await fetch(`http://127.0.0.1:${port}/symbolicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: reqBody,
      signal: AbortSignal.timeout(METRO_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { kind: "unresolved", reason: "metro_symbolication_http_error" };
    }

    const rawText = await res.text();
    if (Buffer.byteLength(rawText) > MAX_METRO_RESPONSE_BYTES) {
      return { kind: "unresolved", reason: "metro_response_too_large" };
    }

    const parsed = JSON.parse(rawText) as {
      codeFrame?: {
        content?: string;
        location?: { row?: number; column?: number };
        fileName?: string;
      } | null;
      stack?: Array<{
        file?: string | null;
        lineNumber?: number | null;
        column?: number | null;
        methodName?: string | null;
      }>;
    };

    const top = Array.isArray(parsed?.stack) ? parsed.stack[0] : undefined;
    if (!top || typeof top.file !== "string" || !top.file || typeof top.lineNumber !== "number") {
      return { kind: "unresolved", reason: "metro_symbolication_empty" };
    }

    if (/node_modules[\\/]/i.test(top.file) || isInternalOrExternalFrame(top.file)) {
      const outcome: CachedMetroFrameResult["outcome"] = { kind: "skip_library" };
      storeMetroFrameCache(cacheKey, outcome);
      return outcome;
    }

    const wsHit = normalizeToWorkspaceRelative(top.file, realRoot, knownRelativePaths, realRoot);
    if (!wsHit) {
      return { kind: "unresolved", reason: "metro_path_outside_workspace" };
    }

    let diskLines: string[];
    try {
      const stat = fs.statSync(wsHit.realAbsPath);
      if (!stat.isFile() || stat.size > MAX_SOURCE_COMPARE_BYTES) {
        return { kind: "unresolved", reason: "source_file_unavailable" };
      }
      diskLines = fs.readFileSync(wsHit.realAbsPath, "utf8").replace(/\r\n/g, "\n").split("\n");
    } catch {
      return { kind: "unresolved", reason: "source_file_unavailable" };
    }

    if (top.lineNumber < 1 || top.lineNumber > diskLines.length) {
      const outcome: CachedMetroFrameResult["outcome"] = { kind: "stale" };
      storeMetroFrameCache(cacheKey, outcome);
      return outcome;
    }

    let freshness: SourceFreshnessStatus = "unknown";
    const cfLine = extractLineFromMetroCodeFrame(parsed.codeFrame?.content, top.lineNumber);
    if (cfLine !== null) {
      const diskLine = diskLines[top.lineNumber - 1] ?? "";
      if (cfLine.trim() === diskLine.trim()) {
        freshness = "verified";
      } else {
        const outcome: CachedMetroFrameResult["outcome"] = { kind: "stale" };
        storeMetroFrameCache(cacheKey, outcome);
        return outcome;
      }
    }

    const outcome: CachedMetroFrameResult["outcome"] = {
      kind: "resolved",
      freshness,
      loc: {
        filePath: wsHit.relPath,
        line: top.lineNumber,
        column: typeof top.column === "number" && top.column >= 0 ? top.column : undefined,
        symbolName:
          frame.symbolName ??
          normalizeHermesSymbolName(typeof top.methodName === "string" ? top.methodName : undefined),
      },
    };
    storeMetroFrameCache(cacheKey, outcome);
    return outcome;
  } catch {
    return { kind: "unresolved", reason: "metro_or_hermes_symbolication_unavailable" };
  } finally {
    activeMetroRequests = Math.max(0, activeMetroRequests - 1);
  }
}

function storeMetroFrameCache(key: string, outcome: CachedMetroFrameResult["outcome"]): void {
  if (metroFrameCache.size >= MAX_METRO_CACHE_ENTRIES) {
    const oldest = metroFrameCache.keys().next().value;
    if (oldest) metroFrameCache.delete(oldest);
  }
  metroFrameCache.set(key, { expiresAtMs: Date.now() + METRO_CACHE_TTL_MS, outcome });
}

export interface CorrelateStackParams {
  stack: string | null | undefined;
  canonicalRoot: string;
  knownRelativePaths: Set<string>;
  runtimeMeta?: RetainedRuntimeMeta | null;
  metroPort?: number;
  releaseArtifacts?: HermesReleaseArtifact[];
}

export function correlateRuntimeStackToWorkspace(
  params: CorrelateStackParams
): RuntimeSourceCorrelation {
  const { stack, canonicalRoot, knownRelativePaths, runtimeMeta, releaseArtifacts } = params;
  if (!stack || typeof stack !== "string" || !stack.trim()) {
    return {
      status: "unresolved",
      method: "none",
      confidence: "unknown",
      sourceFreshness: "unknown",
      provenance: "runtime_correlated",
      reason: "no_stack_available",
    };
  }

  const realRoot = safeRealpath(canonicalRoot) ?? path.resolve(canonicalRoot);
  const frames = parseStackFrames(stack);
  if (frames.length === 0) {
    return {
      status: "unresolved",
      method: "none",
      confidence: "unknown",
      sourceFreshness: "unknown",
      provenance: "runtime_correlated",
      reason: "no_parseable_frames",
    };
  }

  let sawMetroOrHermes = false;
  let sawStaleMap = false;
  let lastHbcUnresolvedReason: string | undefined;

  for (const f of frames) {
    if (f.frameFamily === "hermes_raw_addr") {
      sawMetroOrHermes = true;
      continue;
    }

    if (f.frameFamily === "hermes_hbc") {
      sawMetroOrHermes = true;
      const hbcRes = tryResolveHermesHbcFrame({
        frame: f,
        realRoot,
        knownRelativePaths,
        runtimeMeta,
        releaseArtifacts,
      });
      if (hbcRes.status === "skip_frame") continue;
      if (hbcRes.status === "stale") {
        sawStaleMap = true;
        continue;
      }
      if (hbcRes.status === "resolved") {
        return {
          status: "resolved",
          method: "source_map",
          confidence: hbcRes.freshness === "verified" ? "high" : "medium",
          sourceFreshness: hbcRes.freshness,
          provenance: "runtime_correlated",
          sourceLocation: hbcRes.loc,
        };
      }
      lastHbcUnresolvedReason = hbcRes.reason;
      continue;
    }

    if (f.frameFamily === "metro_dev") {
      sawMetroOrHermes = true;
      continue;
    }

    // 1. Try local .map resolution for standard web/Node bundles
    const smRes = tryResolveViaLocalSourceMap(
      f.rawLocation,
      f.line,
      f.column,
      realRoot,
      knownRelativePaths
    );
    if (smRes) {
      if (smRes.status === "stale") {
        sawStaleMap = true;
        continue;
      }
      return {
        status: "resolved",
        method: "source_map",
        confidence: smRes.freshness === "verified" ? "high" : "medium",
        sourceFreshness: smRes.freshness,
        provenance: "runtime_correlated",
        sourceLocation: {
          ...smRes.loc!,
          symbolName: smRes.loc!.symbolName ?? f.symbolName,
        },
      };
    }

    // 2. Try direct workspace-relative / file:// path matching against indexed files
    if (!/^https?:\/\//i.test(f.rawLocation)) {
      const wsHit = normalizeToWorkspaceRelative(f.rawLocation, realRoot, knownRelativePaths);
      if (wsHit) {
        return {
          status: "resolved",
          method: "raw_runtime_frame",
          confidence: "medium",
          sourceFreshness: "unknown",
          provenance: "runtime_correlated",
          sourceLocation: {
            filePath: wsHit.relPath,
            line: f.line,
            column: f.column,
            ...(f.symbolName ? { symbolName: f.symbolName } : {}),
          },
        };
      }
    }
  }

  if (sawStaleMap) {
    return {
      status: "stale",
      method: "source_map",
      confidence: "unknown",
      sourceFreshness: "stale",
      provenance: "runtime_correlated",
      reason: "stale_source_map",
    };
  }

  if (lastHbcUnresolvedReason) {
    return {
      status: "unresolved",
      method: "none",
      confidence: "unknown",
      sourceFreshness: "unknown",
      provenance: "runtime_correlated",
      reason: lastHbcUnresolvedReason,
    };
  }

  if (sawMetroOrHermes) {
    return {
      status: "unresolved",
      method: "none",
      confidence: "unknown",
      sourceFreshness: "unknown",
      provenance: "runtime_correlated",
      reason: "metro_or_hermes_symbolication_unavailable",
    };
  }

  return {
    status: "unresolved",
    method: "none",
    confidence: "unknown",
    sourceFreshness: "unknown",
    provenance: "runtime_correlated",
    reason: "no_usable_source_map_mapping",
  };
}

export async function correlateRuntimeStackToWorkspaceAsync(
  params: CorrelateStackParams
): Promise<RuntimeSourceCorrelation> {
  const { stack, canonicalRoot, knownRelativePaths, runtimeMeta, metroPort } = params;
  if (!stack || typeof stack !== "string" || !stack.trim()) {
    return correlateRuntimeStackToWorkspace(params);
  }

  const realRoot = safeRealpath(canonicalRoot) ?? path.resolve(canonicalRoot);
  const frames = parseStackFrames(stack);
  const metroDevFrames = frames.filter((f) => f.frameFamily === "metro_dev");

  if (metroDevFrames.length > 0) {
    const envPort = process.env.CODETRAXIS_METRO_PORT
      ? Number(process.env.CODETRAXIS_METRO_PORT)
      : undefined;
    const candidatePort = metroPort ?? envPort ?? metroDevFrames[0]!.portHint ?? 8081;
    if (
      Number.isInteger(candidatePort) &&
      candidatePort >= 1024 &&
      candidatePort <= 65535 &&
      (await verifyLocalMetroProjectRoot(candidatePort, realRoot))
    ) {
      let sawStaleMetro = false;
      let lastMetroReason: string | undefined;

      for (const f of metroDevFrames) {
        const res = await symbolicateSingleMetroDevFrame({
          frame: f,
          port: candidatePort,
          realRoot,
          knownRelativePaths,
          runtimeMeta,
        });
        if (res.kind === "skip_library") continue;
        if (res.kind === "stale") {
          sawStaleMetro = true;
          continue;
        }
        if (res.kind === "resolved") {
          return {
            status: "resolved",
            method: "metro_symbolication",
            // Conservative medium confidence for active dev Metro bundle (Section 9.4)
            confidence: "medium",
            sourceFreshness: res.freshness,
            provenance: "runtime_correlated",
            sourceLocation: res.loc,
          };
        }
        lastMetroReason = res.reason;
      }

      if (sawStaleMetro) {
        return {
          status: "stale",
          method: "metro_symbolication",
          confidence: "unknown",
          sourceFreshness: "stale",
          provenance: "runtime_correlated",
          reason: "stale_metro_source_map",
        };
      }
      if (lastMetroReason) {
        return {
          status: "unresolved",
          method: "none",
          confidence: "unknown",
          sourceFreshness: "unknown",
          provenance: "runtime_correlated",
          reason: lastMetroReason,
        };
      }
    }
  }

  return correlateRuntimeStackToWorkspace(params);
}
