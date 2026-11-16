import path from "node:path";
import fs from "node:fs";

/**
 * Information returned by CodeTraxis Rust Core.
 */
export interface CoreInfo {
  name: string;
  version: string;
  runtime: string;
  engine: string;
}

/**
 * Node in the hierarchical file tree returned by Rust Core.
 */
export interface ScanNode {
  name: string;
  path: string;
  type: "file" | "folder";
  size?: number | null;
  modifiedMs?: number | null;
  children?: ScanNode[];
}

/**
 * Flat filesystem entry record.
 */
export interface ScanEntry {
  name: string;
  path: string;
  type: "file" | "folder";
  size?: number | null;
  modifiedMs?: number | null;
  depth: number;
}

/**
 * Configuration options for directory scanning.
 */
export interface ScanOptions {
  respectGitignore?: boolean;
  exclude?: string[];
  includeHidden?: boolean;
  followSymlinks?: boolean;
  maxDepth?: number;
  includeEntries?: boolean;
}

/**
 * Result returned by the project directory scanner.
 */
export interface ScanResult {
  rootPath: string;
  totalFiles: number;
  totalFolders: number;
  durationMs: number;
  tree: ScanNode[];
  entries?: ScanEntry[];
}

/**
 * Normalized filesystem event delivered by Rust Core watcher.
 */
export interface WatchEvent {
  kind: "add" | "addDir" | "unlink" | "unlinkDir" | "change" | "rename" | "rescan" | "error" | string;
  path: string;
  isDir: boolean;
  message?: string | null;
}

/**
 * Options for configuring the native project watcher.
 */
export interface WatchOptions {
  respectGitignore?: boolean;
  exclude?: string[];
  debounceMs?: number;
  maxQueueSize?: number;
  maxDepth?: number;
}

/**
 * Active native watcher instance returned by startProjectWatcher.
 */
export interface NativeWatcher {
  stop(): void;
  isActive(): boolean;
  isRescanNeeded?(): boolean;
  clearRescanFlag?(): void;
}

/**
 * Internal interface describing raw exports from the native addon.
 */
interface NativeBinding {
  getCoreInfo(): CoreInfo;
  scanProject(rootPath: string, options?: ScanOptions): Promise<ScanResult>;
  scanProjectSync(rootPath: string, options?: ScanOptions): ScanResult;
  scanSubtree(
    rootPath: string,
    subPath: string,
    options?: ScanOptions
  ): Promise<ScanResult>;
  scanSubtreeSync(
    rootPath: string,
    subPath: string,
    options?: ScanOptions
  ): ScanResult;
  getEntryMetadata(
    rootPath: string,
    relPath: string
  ): ScanNode | null;
  startProjectWatcher(
    rootPath: string,
    options: WatchOptions | null | undefined,
    callback: (event: WatchEvent) => void
  ): NativeWatcher;
}

let nativeBinding: NativeBinding | null = null;
let loadError: Error | null = null;

function resolveCandidates(): string[] {
  const platform = process.platform;
  let dynamicLibName: string;
  if (platform === "darwin") {
    dynamicLibName = "libcodetraxis_core.dylib";
  } else if (platform === "win32") {
    dynamicLibName = "codetraxis_core.dll";
  } else {
    dynamicLibName = "libcodetraxis_core.so";
  }

  return [
    // 1. Packaged colocated with codetraxisCore.js (e.g. in server/dist/native/)
    path.resolve(__dirname, "./codetraxis_core.node"),
    path.resolve(__dirname, "../codetraxis_core.node"),
    // 2. Direct .node file in native/codetraxis-core/ (created by npm run build:core)
    path.resolve(__dirname, "../../../native/codetraxis-core/codetraxis_core.node"),
    // 3. Relative to server dist in production
    path.resolve(__dirname, "../../native/codetraxis-core/codetraxis_core.node"),
    // 4. Fallback: cargo target/release dynamic library
    path.resolve(__dirname, `../../../native/codetraxis-core/target/release/${dynamicLibName}`),
    // 5. Fallback: cargo target/debug dynamic library
    path.resolve(__dirname, `../../../native/codetraxis-core/target/debug/${dynamicLibName}`),
  ];
}

function loadNativeBinding(): NativeBinding | null {
  const candidates = resolveCandidates();

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }

    try {
      if (candidate.endsWith(".node")) {
        // Standard Node.js native addon
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require(candidate) as NativeBinding;
      }

      // Dynamic library loaded directly via process.dlopen
      const mod = { exports: {} as Partial<NativeBinding> };
      process.dlopen(mod as unknown as NodeModule, candidate);
      if (
        typeof mod.exports.getCoreInfo === "function" &&
        typeof mod.exports.scanProject === "function"
      ) {
        return mod.exports as NativeBinding;
      }
    } catch (err) {
      loadError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (!loadError) {
    loadError = new Error(
      `Native module "codetraxis_core" not found. Searched in:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nRun "npm run build:core" to compile the Rust module.`
    );
  }

  return null;
}

// Attempt to load binding once at module initialization time
try {
  nativeBinding = loadNativeBinding();
} catch (err) {
  loadError = err instanceof Error ? err : new Error(String(err));
  nativeBinding = null;
}

/**
 * Checks whether the Rust Core native addon is successfully loaded.
 */
export function isCoreAvailable(): boolean {
  return nativeBinding !== null;
}

/**
 * Returns the error that occurred when attempting to load the native module, or null if loaded.
 */
export function getCoreLoadError(): Error | null {
  return loadError;
}

/**
 * Smoke-test API: retrieves core identification information from Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function getCoreInfo(): CoreInfo {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.getCoreInfo();
}

/**
 * Asynchronously scans a project directory on a libuv background thread via Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export async function scanProject(
  rootPath: string,
  options?: ScanOptions
): Promise<ScanResult> {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanProject(rootPath, options);
}

/**
 * Synchronously scans a project directory using Rust Core.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function scanProjectSync(
  rootPath: string,
  options?: ScanOptions
): ScanResult {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanProjectSync(rootPath, options);
}

/**
 * Asynchronously scans a subdirectory within a project on a libuv worker thread.
 */
export async function scanSubtree(
  rootPath: string,
  subPath: string,
  options?: ScanOptions
): Promise<ScanResult> {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanSubtree(rootPath, subPath, options);
}

/**
 * Synchronously scans a subdirectory within a project using Rust Core.
 */
export function scanSubtreeSync(
  rootPath: string,
  subPath: string,
  options?: ScanOptions
): ScanResult {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.scanSubtreeSync(rootPath, subPath, options);
}

/**
 * Fast $O(1)$ metadata retrieval for a single filesystem entry without tree traversal.
 */
export function getEntryMetadata(
  rootPath: string,
  relPath: string
): ScanNode | null {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.getEntryMetadata(rootPath, relPath);
}

/**
 * Starts watching a project directory using Rust Core notify implementation.
 *
 * Throws a descriptive Error if the native addon is not available.
 */
export function startProjectWatcher(
  rootPath: string,
  options: WatchOptions | null | undefined,
  callback: (event: WatchEvent) => void
): NativeWatcher {
  if (!nativeBinding) {
    throw new Error(
      `CodeTraxis Rust Core is not available: ${loadError?.message ?? "unknown load error"}`
    );
  }
  return nativeBinding.startProjectWatcher(rootPath, options, callback);
}
