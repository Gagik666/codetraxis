// ─── ANSI colors ─────────────────────────────────────────────────────────────
const c = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
  neonCyan: "\x1b[96m",
  neonBlue: "\x1b[38;5;117m",
  neonPurple: "\x1b[38;5;141m",
  electricBlue: "\x1b[38;5;81m",
};

export type WatcherLogLevel = "normal" | "debug" | "silent";

export interface LogEventDetails {
  kind: string;
  path: string;
  source: "rust" | "chokidar";
  coalesced: boolean;
  eventCount?: number;
  isAgentTransaction?: boolean;
}

export class WatcherLogger {
  private level: WatcherLogLevel;

  constructor(overrideLevel?: WatcherLogLevel) {
    if (overrideLevel) {
      this.level = overrideLevel;
    } else {
      this.level = WatcherLogger.detectLevel();
    }
  }

  public static detectLevel(): WatcherLogLevel {
    const envVal = (
      process.env.CODETRAXIS_WATCHER_LOG ||
      process.env.CODETRAXIS_LOG ||
      ""
    ).toLowerCase().trim();

    if (envVal === "debug" || envVal === "verbose" || process.env.CODETRAXIS_DEBUG === "true") {
      return "debug";
    }
    if (envVal === "silent" || envVal === "none") {
      return "silent";
    }
    return "normal";
  }

  public getLevel(): WatcherLogLevel {
    return this.level;
  }

  public setLevel(level: WatcherLogLevel): void {
    this.level = level;
  }

  public isDebug(): boolean {
    return this.level === "debug";
  }

  public isSilent(): boolean {
    return this.level === "silent";
  }

  /**
   * Log individual filesystem events.
   * In Normal Mode: DOES NOTHING (quiet during normal operation).
   * In Debug Mode: Logs event kind, path, source backend, and coalesced status.
   */
  public logFileEvent(details: LogEventDetails): void {
    if (this.level !== "debug") {
      return;
    }

    const { kind, path, source, coalesced, eventCount, isAgentTransaction } = details;
    const shortPath = path.length > 55 ? "..." + path.slice(-52) : path;
    const tag = isAgentTransaction ? `${c.magenta}[agent]${c.reset} ` : "";
    const sourceTag = `${c.dim}[${source}]${c.reset}`;
    const coalescedTag = coalesced
      ? ` ${c.dim}(coalesced #${eventCount ?? 2})${c.reset}`
      : "";

    let icon = `~`;
    let color = c.neonCyan;
    if (kind === "add" || kind === "addDir") {
      icon = `+`;
      color = c.neonPurple;
    } else if (kind === "unlink" || kind === "unlinkDir") {
      icon = `-`;
      color = c.yellow;
    } else if (kind === "rename") {
      icon = `→`;
      color = c.electricBlue;
    }

    console.log(
      `  ${sourceTag} ${tag}${color}${c.bold}${icon} ${kind}${c.reset} ${c.dim}${shortPath}${c.reset}${coalescedTag}`
    );
  }

  /**
   * Log critical or important notices (start/stop/rescan/errors).
   */
  public logStart(backend: "rust" | "chokidar", targetDir: string): void {
    if (this.level === "debug") {
      console.log(`  ${c.dim}[watcher:debug] Started ${backend} watcher for ${targetDir}${c.reset}`);
    }
  }

  public logStop(backend: "rust" | "chokidar"): void {
    if (this.level === "debug") {
      console.log(`  ${c.dim}[watcher:debug] Stopped ${backend} watcher${c.reset}`);
    }
  }

  public logRescan(reason: string): void {
    if (this.level === "silent") return;
    console.log(`  ${c.yellow}↺${c.reset} ${c.dim}Rescan requested: ${reason}${c.reset}`);
  }

  public logError(message: string, error?: unknown): void {
    if (this.level === "silent") return;
    if (error !== undefined) {
      console.error(`  ${c.yellow}⚠${c.reset}  ${c.dim}Watcher error: ${message}${c.reset}`, error);
    } else {
      console.error(`  ${c.yellow}⚠${c.reset}  ${c.dim}Watcher error: ${message}${c.reset}`);
    }
  }

  public logAgentBatchComplete(eventCount: number): void {
    if (this.level === "debug") {
      console.log(
        `  ${c.magenta}[agent]${c.reset} ${c.dim}Agent transaction completed: ${eventCount} events coalesced -> 1 tree refresh${c.reset}`
      );
    }
  }
}
