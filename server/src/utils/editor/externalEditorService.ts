import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ProjectLifecycleController } from "../indexer/projectLifecycle";
import { validateRegisteredProjectIdParam } from "../indexer/indexingStatusService";

export type SupportedEditorId =
  | "cursor"
  | "vscode"
  | "windsurf"
  | "antigravity"
  | "zed"
  | "webstorm"
  | "subl";

export type EditorDetectionSource = "ide_session" | "env_config" | "none";

export type EditorSupportLevel =
  | "verified_cli"
  | "cli_unverified"
  | "app_only_unverified"
  | "unavailable";

export interface EditorDescriptor {
  id: SupportedEditorId;
  label: string;
  /** True only when a launchable file-opening CLI executable with supported line/col flags is present. */
  available: boolean;
  appInstalled: boolean;
  cliAvailable: boolean;
  fileOpenArgsSupported: boolean;
  guiLaunchVerified: boolean;
  supportLevel: EditorSupportLevel;
  isPreferred: boolean;
  executable: string | null;
  cliExecutable: string | null;
  appPath: string | null;
  note?: string;
}

export interface AvailableEditorsResponse {
  /** Reliably detected originating editor if available on this host; null otherwise. */
  preferredEditorId: SupportedEditorId | null;
  detectedOriginEditorId: SupportedEditorId | null;
  detectionSource: EditorDetectionSource;
  /** Deterministic fallback when originating editor cannot be reliably determined. */
  fallbackEditorId: SupportedEditorId | null;
  editors: EditorDescriptor[];
}

export interface ExternalEditorOpenRequest {
  projectId?: string;
  relativePath: string;
  line?: number;
  column?: number;
  editorId?: string;
}

export interface ExternalEditorOpenResult {
  opened: boolean;
  editorId: SupportedEditorId;
  editorLabel: string;
  selectionReason: "explicit" | "detected_origin" | "fallback";
  relativePath: string;
  absolutePath: string;
  line: number;
  column: number;
}

export class ExternalEditorError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "ExternalEditorError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface AllowlistedEditorSpec {
  id: SupportedEditorId;
  label: string;
  cliNames: string[];
  /** Verified macOS CLI executable shims inside .app bundles (never raw Electron GUI binaries). */
  macCliExecutables: string[];
  /** macOS .app bundle paths inspected purely to detect whether the desktop app is installed. */
  macAppBundlePaths: string[];
  /** Whether documented CLI arguments for file+line+column navigation exist for this CLI. */
  cliFileOpenArgsDocumented: boolean;
  buildArgs: (absPath: string, line: number, column: number) => string[];
}

const EDITOR_ALLOWLIST: readonly AllowlistedEditorSpec[] = [
  {
    id: "cursor",
    label: "Cursor",
    cliNames: ["cursor"],
    macCliExecutables: ["/Applications/Cursor.app/Contents/Resources/app/bin/cursor"],
    macAppBundlePaths: ["/Applications/Cursor.app"],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => ["--goto", `${absPath}:${line}:${column}`],
  },
  {
    id: "vscode",
    label: "Visual Studio Code",
    cliNames: ["code", "code-insiders"],
    macCliExecutables: [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders",
    ],
    macAppBundlePaths: [
      "/Applications/Visual Studio Code.app",
      "/Applications/Visual Studio Code - Insiders.app",
    ],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => ["--goto", `${absPath}:${line}:${column}`],
  },
  {
    id: "windsurf",
    label: "Windsurf",
    cliNames: ["windsurf"],
    macCliExecutables: ["/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"],
    macAppBundlePaths: ["/Applications/Windsurf.app"],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => ["--goto", `${absPath}:${line}:${column}`],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    cliNames: ["antigravity"],
    macCliExecutables: ["/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"],
    macAppBundlePaths: ["/Applications/Antigravity.app"],
    // No verified Antigravity editor CLI wrapper is documented/verified on this platform yet
    cliFileOpenArgsDocumented: false,
    buildArgs: (absPath, line, column) => ["--goto", `${absPath}:${line}:${column}`],
  },
  {
    id: "zed",
    label: "Zed",
    cliNames: ["zed"],
    macCliExecutables: ["/Applications/Zed.app/Contents/MacOS/cli"],
    macAppBundlePaths: ["/Applications/Zed.app"],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => [`${absPath}:${line}:${column}`],
  },
  {
    id: "webstorm",
    label: "WebStorm",
    cliNames: ["webstorm", "wstorm"],
    macCliExecutables: ["/Applications/WebStorm.app/Contents/MacOS/webstorm"],
    macAppBundlePaths: ["/Applications/WebStorm.app"],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => ["--line", String(line), "--column", String(column), absPath],
  },
  {
    id: "subl",
    label: "Sublime Text",
    cliNames: ["subl"],
    macCliExecutables: ["/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"],
    macAppBundlePaths: ["/Applications/Sublime Text.app"],
    cliFileOpenArgsDocumented: true,
    buildArgs: (absPath, line, column) => [`${absPath}:${line}:${column}`],
  },
];

/**
 * Deterministic fallback order when no originating editor can be reliably detected
 * from environment signals or explicit configuration.
 */
export const FALLBACK_EDITOR_PRIORITY: readonly SupportedEditorId[] = [
  "vscode",
  "cursor",
  "windsurf",
  "antigravity",
  "zed",
  "webstorm",
  "subl",
];

const ALLOWLIST_BY_ID = new Map<SupportedEditorId, AllowlistedEditorSpec>(
  EDITOR_ALLOWLIST.map((e) => [e.id, e])
);

const EDITOR_SPECS_IN_PRIORITY_ORDER: readonly AllowlistedEditorSpec[] = FALLBACK_EDITOR_PRIORITY
  .map((id) => ALLOWLIST_BY_ID.get(id))
  .filter((spec): spec is AllowlistedEditorSpec => spec !== undefined);

export type SpawnDetachedFn = (
  command: string,
  args: string[]
) => Pick<ChildProcess, "pid" | "unref" | "once">;

export interface ExternalEditorServiceOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fileExists?: (filePath: string) => boolean;
  dirExists?: (dirPath: string) => boolean;
  resolveCliOnPath?: (cliName: string) => Promise<string | null>;
  spawnDetached?: SpawnDetachedFn;
  fallbackWorkingDir?: () => string;
}

function defaultDirExists(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isUsableExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultFileExists(filePath: string): boolean {
  return isUsableExecutableFile(filePath, process.platform);
}

function defaultResolveCliOnPath(
  cliName: string,
  platform: NodeJS.Platform
): Promise<string | null> {
  const lookupBin = platform === "win32" ? "where" : "which";
  return new Promise((resolve) => {
    execFile(lookupBin, [cliName], { timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      const candidates = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const candidate of candidates) {
        if (isUsableExecutableFile(candidate, platform)) {
          resolve(candidate);
          return;
        }
      }
      resolve(null);
    });
  });
}

function defaultSpawnDetached(command: string, args: string[]): ChildProcess {
  return spawn(command, args, {
    detached: true,
    stdio: "ignore",
    shell: false,
  });
}

export interface OriginEditorDetection {
  editorId: SupportedEditorId | null;
  source: EditorDetectionSource;
}

function mapEditorCommandTokenToId(rawValue: string | undefined): SupportedEditorId | null {
  if (!rawValue) return null;
  const trimmed = rawValue.trim();
  // Reject shell metacharacters or compound command strings
  if (!trimmed || /[;|&`$<>()]/.test(trimmed)) return null;
  const firstToken = trimmed.split(/\s+/)[0] ?? "";
  const editorBase = path.basename(firstToken).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  if (editorBase === "cursor") return "cursor";
  if (editorBase === "code" || editorBase === "code-insiders") return "vscode";
  if (editorBase === "windsurf") return "windsurf";
  if (editorBase === "antigravity") return "antigravity";
  if (editorBase === "zed") return "zed";
  if (editorBase === "webstorm" || editorBase === "wstorm") return "webstorm";
  if (editorBase === "subl") return "subl";
  return null;
}

/**
 * Determines the originating or explicitly configured allowlisted editor from
 * inherited process environment variables. Returns `source: "none"` and
 * `editorId: null` whenever the originating editor cannot be reliably identified,
 * rather than guessing from PATH order.
 */
export function detectOriginEditorFromEnv(env: NodeJS.ProcessEnv): OriginEditorDetection {
  const explicitOverride = mapEditorCommandTokenToId(env.CODETRAXIS_EDITOR);
  if (explicitOverride) {
    return { editorId: explicitOverride, source: "env_config" };
  }

  const bundleId = (env.__CFBundleIdentifier ?? "").toLowerCase();
  const askPass = (env.VSCODE_GIT_ASKPASS_NODE ?? env.VSCODE_GIT_ASKPASS_MAIN ?? "").toLowerCase();
  const ipcHook = (env.VSCODE_IPC_HOOK_CLI ?? "").toLowerCase();
  const ipcMainHook = (env.VSCODE_IPC_HOOK ?? "").toLowerCase();
  const termProg = (env.TERM_PROGRAM ?? "").toLowerCase();
  const terminalEmulator = (env.TERMINAL_EMULATOR ?? "").toLowerCase();

  // Check IDE-specific forks before generic VS Code host markers.
  if (
    env.CURSOR_TRACE_ID ||
    env.CURSOR_CLI ||
    bundleId.includes("cursor") ||
    askPass.includes("cursor") ||
    ipcHook.includes("cursor") ||
    ipcMainHook.includes("/cursor/")
  ) {
    return { editorId: "cursor", source: "ide_session" };
  }
  if (
    bundleId.includes("windsurf") ||
    askPass.includes("windsurf") ||
    ipcHook.includes("windsurf") ||
    ipcMainHook.includes("/windsurf/")
  ) {
    return { editorId: "windsurf", source: "ide_session" };
  }
  // Standalone Antigravity IDE (distinct from VS Code hosting the Antigravity extension)
  if (
    bundleId.includes("antigravity") ||
    askPass.includes("antigravity") ||
    ipcHook.includes("antigravity") ||
    ipcMainHook.includes("/antigravity/")
  ) {
    return { editorId: "antigravity", source: "ide_session" };
  }
  if (env.ZED_TERM || bundleId.includes("zed")) {
    return { editorId: "zed", source: "ide_session" };
  }
  if (
    bundleId.includes("webstorm") ||
    (terminalEmulator.includes("jetbrains") &&
      (env.JETBRAINS_IDE ?? "").toLowerCase().includes("webstorm"))
  ) {
    return { editorId: "webstorm", source: "ide_session" };
  }
  if (
    bundleId.includes("vscode") ||
    termProg === "vscode" ||
    Boolean(env.VSCODE_PID) ||
    ipcHook.includes("vscode") ||
    ipcMainHook.includes("/code/")
  ) {
    return { editorId: "vscode", source: "ide_session" };
  }

  // Fallback to standard editor env variables only when pointing directly to an allowlisted binary
  for (const envVar of [env.VISUAL, env.EDITOR, env.REACT_EDITOR]) {
    const mapped = mapEditorCommandTokenToId(envVar);
    if (mapped) {
      return { editorId: mapped, source: "env_config" };
    }
  }

  return { editorId: null, source: "none" };
}

/**
 * Infers which allowlisted code editor launched CodeTraxis / the user's workspace
 * from inherited terminal/IDE environment variables without trusting client input.
 */
export function detectPreferredEditorFromEnv(env: NodeJS.ProcessEnv): SupportedEditorId | null {
  return detectOriginEditorFromEnv(env).editorId;
}

export class ExternalEditorService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly dirExists: (dirPath: string) => boolean;
  private readonly resolveCliOnPath: (cliName: string) => Promise<string | null>;
  private readonly spawnDetached: SpawnDetachedFn;
  private readonly fallbackWorkingDir: () => string;

  constructor(
    private readonly lifecycle: ProjectLifecycleController,
    options: ExternalEditorServiceOptions = {}
  ) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.fileExists = options.fileExists ?? defaultFileExists;
    this.dirExists =
      options.dirExists ??
      (options.fileExists
        ? (d) => options.fileExists!(d)
        : defaultDirExists);
    this.resolveCliOnPath =
      options.resolveCliOnPath ?? ((cli) => defaultResolveCliOnPath(cli, this.platform));
    this.spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
    this.fallbackWorkingDir =
      options.fallbackWorkingDir ?? (() => process.env.WORKING_DIR || process.cwd());
  }

  private async resolveEditorCapabilities(spec: AllowlistedEditorSpec): Promise<{
    cliExecutable: string | null;
    appPath: string | null;
    appInstalled: boolean;
    cliAvailable: boolean;
    fileOpenArgsSupported: boolean;
    guiLaunchVerified: boolean;
    supportLevel: EditorSupportLevel;
    available: boolean;
    note?: string;
  }> {
    let cliExecutable: string | null = null;
    for (const cli of spec.cliNames) {
      const found = await this.resolveCliOnPath(cli);
      if (found) {
        cliExecutable = found;
        break;
      }
    }
    if (!cliExecutable && this.platform === "darwin") {
      for (const appBin of spec.macCliExecutables) {
        if (this.fileExists(appBin)) {
          cliExecutable = appBin;
          break;
        }
      }
    }

    let appPath: string | null = null;
    if (this.platform === "darwin") {
      for (const bundlePath of spec.macAppBundlePaths) {
        if (this.dirExists(bundlePath)) {
          appPath = bundlePath;
          break;
        }
      }
    }

    const cliAvailable = cliExecutable !== null;
    const appInstalled = appPath !== null || cliAvailable;
    const fileOpenArgsSupported = cliAvailable && spec.cliFileOpenArgsDocumented;
    // Desktop GUI window launch & focus are never verified in automated headless checks.
    const guiLaunchVerified = false;

    let supportLevel: EditorSupportLevel = "unavailable";
    let note: string | undefined;
    if (cliAvailable && fileOpenArgsSupported) {
      supportLevel = "verified_cli";
    } else if (cliAvailable && !fileOpenArgsSupported) {
      supportLevel = "cli_unverified";
      note = "CLI binary found, but file-opening arguments are not yet verified.";
    } else if (appInstalled && !cliAvailable) {
      supportLevel = "app_only_unverified";
      note = "Desktop application is installed, but no verified file-opening CLI executable was found.";
    }

    return {
      cliExecutable,
      appPath,
      appInstalled,
      cliAvailable,
      fileOpenArgsSupported,
      guiLaunchVerified,
      supportLevel,
      available: cliAvailable && fileOpenArgsSupported,
      note,
    };
  }

  public async listEditors(): Promise<AvailableEditorsResponse> {
    const originDetection = detectOriginEditorFromEnv(this.env);
    const resolved = await Promise.all(
      EDITOR_SPECS_IN_PRIORITY_ORDER.map(async (spec) => ({
        spec,
        caps: await this.resolveEditorCapabilities(spec),
      }))
    );

    let detectedOriginEditorId: SupportedEditorId | null = null;
    let detectionSource: EditorDetectionSource = "none";

    if (originDetection.editorId) {
      const match = resolved.find(
        (r) => r.spec.id === originDetection.editorId && r.caps.available
      );
      if (match) {
        detectedOriginEditorId = match.spec.id;
        detectionSource = originDetection.source;
      }
    }

    const fallbackEditorId = resolved.find((r) => r.caps.available)?.spec.id ?? null;

    return {
      preferredEditorId: detectedOriginEditorId,
      detectedOriginEditorId,
      detectionSource,
      fallbackEditorId,
      editors: resolved.map(({ spec, caps }) => ({
        id: spec.id,
        label: spec.label,
        available: caps.available,
        appInstalled: caps.appInstalled,
        cliAvailable: caps.cliAvailable,
        fileOpenArgsSupported: caps.fileOpenArgsSupported,
        guiLaunchVerified: caps.guiLaunchVerified,
        supportLevel: caps.supportLevel,
        isPreferred: spec.id === detectedOriginEditorId,
        executable: caps.available ? caps.cliExecutable : null,
        cliExecutable: caps.cliExecutable,
        appPath: caps.appPath,
        note: caps.note,
      })),
    };
  }

  private resolveProjectRoot(requestedProjectId?: string): string {
    const openProjects = this.lifecycle.listOpenProjects();
    if (requestedProjectId !== undefined && requestedProjectId !== "") {
      const cleanId = validateRegisteredProjectIdParam(requestedProjectId);
      const matched = openProjects.find(
        (p) => p.runtimeProjectId === cleanId || p.projectId === cleanId
      );
      if (!matched) {
        throw new ExternalEditorError(
          "PROJECT_NOT_REGISTERED",
          `Project '${cleanId}' is not currently registered or open.`,
          404
        );
      }
      return matched.canonicalRoot;
    }

    if (openProjects.length === 1) {
      return openProjects[0]!.canonicalRoot;
    }
    if (openProjects.length > 1) {
      throw new ExternalEditorError(
        "PROJECT_REQUIRED",
        "Multiple projects are open. Provide projectId.",
        400
      );
    }

    const fallback = path.resolve(this.fallbackWorkingDir());
    return fs.existsSync(fallback) ? fs.realpathSync(fallback) : fallback;
  }

  public validateAndResolveTargetFile(projectRoot: string, rawRelPath: string): string {
    if (typeof rawRelPath !== "string" || !rawRelPath.trim()) {
      throw new ExternalEditorError("INVALID_PATH", "relativePath is required.", 400);
    }
    if (/[\0\r\n]/.test(rawRelPath)) {
      throw new ExternalEditorError("INVALID_PATH", "Invalid control characters in file path.", 400);
    }

    const trimmed = rawRelPath.trim();
    const normalizedRel = this.platform !== "win32" ? trimmed.replace(/\\/g, "/") : trimmed;
    if (path.isAbsolute(normalizedRel) || normalizedRel.startsWith("//")) {
      throw new ExternalEditorError(
        "ACCESS_DENIED",
        "Absolute paths from client requests are not permitted.",
        403
      );
    }

    const canonicalRoot = fs.existsSync(projectRoot)
      ? fs.realpathSync(projectRoot)
      : path.resolve(projectRoot);
    const resolvedCandidate = path.resolve(canonicalRoot, normalizedRel);

    if (
      resolvedCandidate !== canonicalRoot &&
      !resolvedCandidate.startsWith(canonicalRoot + path.sep)
    ) {
      throw new ExternalEditorError(
        "ACCESS_DENIED",
        "Path escapes active project root.",
        403
      );
    }

    if (!fs.existsSync(resolvedCandidate)) {
      throw new ExternalEditorError(
        "FILE_NOT_FOUND",
        `Target file '${trimmed}' does not exist in active project.`,
        404
      );
    }

    const realTarget = fs.realpathSync(resolvedCandidate);
    if (!realTarget.startsWith(canonicalRoot + path.sep)) {
      throw new ExternalEditorError(
        "ACCESS_DENIED",
        "Symlink target escapes active project root.",
        403
      );
    }

    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      throw new ExternalEditorError(
        "INVALID_TARGET",
        "Target path must be a regular file.",
        400
      );
    }

    return realTarget;
  }

  public async openFile(request: ExternalEditorOpenRequest): Promise<ExternalEditorOpenResult> {
    const projectRoot = this.resolveProjectRoot(request.projectId);
    const canonicalRoot = fs.existsSync(projectRoot)
      ? fs.realpathSync(projectRoot)
      : path.resolve(projectRoot);
    const absPath = this.validateAndResolveTargetFile(canonicalRoot, request.relativePath);
    if (!path.isAbsolute(absPath)) {
      throw new ExternalEditorError("ACCESS_DENIED", "Target resolution did not yield an absolute path.", 403);
    }
    const relNormalized = path.relative(canonicalRoot, absPath).split(path.sep).join("/");

    const line =
      typeof request.line === "number" && Number.isFinite(request.line) && request.line >= 1
        ? Math.min(1_000_000, Math.trunc(request.line))
        : 1;
    const column =
      typeof request.column === "number" && Number.isFinite(request.column) && request.column >= 1
        ? Math.min(10_000, Math.trunc(request.column))
        : 1;

    const { detectedOriginEditorId, fallbackEditorId, editors } = await this.listEditors();

    let selectedId: SupportedEditorId | null = null;
    let selectionReason: ExternalEditorOpenResult["selectionReason"] = "fallback";

    if (request.editorId !== undefined && request.editorId !== "") {
      if (typeof request.editorId !== "string") {
        throw new ExternalEditorError("UNSUPPORTED_EDITOR", "editorId must be a string.", 400);
      }
      const rawId = request.editorId.trim() as SupportedEditorId;
      if (!ALLOWLIST_BY_ID.has(rawId)) {
        throw new ExternalEditorError(
          "UNSUPPORTED_EDITOR",
          `Editor '${request.editorId}' is not in the allowlisted editors list.`,
          400
        );
      }
      const requestedEntry = editors.find((e) => e.id === rawId);
      if (!requestedEntry || !requestedEntry.available || !requestedEntry.executable) {
        const label = ALLOWLIST_BY_ID.get(rawId)!.label;
        const detail =
          requestedEntry?.note ?? `${label} verified file-opening CLI is not installed or unavailable.`;
        throw new ExternalEditorError("EDITOR_UNAVAILABLE", detail, 422);
      }
      selectedId = rawId;
      selectionReason = "explicit";
    } else if (detectedOriginEditorId) {
      selectedId = detectedOriginEditorId;
      selectionReason = "detected_origin";
    } else if (fallbackEditorId) {
      selectedId = fallbackEditorId;
      selectionReason = "fallback";
    }

    if (!selectedId) {
      throw new ExternalEditorError(
        "NO_EDITOR_AVAILABLE",
        "No supported external code editor CLI (VS Code, Cursor, Windsurf, Antigravity, Zed, WebStorm, Sublime Text) was detected.",
        422
      );
    }

    const spec = ALLOWLIST_BY_ID.get(selectedId)!;
    const editorInfo = editors.find((e) => e.id === selectedId)!;
    const executable = editorInfo.executable!;
    const safeArgs = spec.buildArgs(absPath, line, column);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      try {
        const child = this.spawnDetached(executable, safeArgs);
        child.once("error", (err: Error) => {
          if (!settled) {
            settled = true;
            reject(
              new ExternalEditorError(
                "EDITOR_LAUNCH_FAILED",
                `Failed to launch ${spec.label}: ${err.message}`,
                500
              )
            );
          }
        });
        child.unref();
        // Yield briefly on next tick to catch synchronous spawn ENOENT errors without blocking
        setImmediate(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(
            new ExternalEditorError(
              "EDITOR_LAUNCH_FAILED",
              `Failed to launch ${spec.label}: ${err instanceof Error ? err.message : String(err)}`,
              500
            )
          );
        }
      }
    });

    return {
      opened: true,
      editorId: spec.id,
      editorLabel: spec.label,
      selectionReason,
      relativePath: relNormalized,
      absolutePath: absPath,
      line,
      column,
    };
  }
}
