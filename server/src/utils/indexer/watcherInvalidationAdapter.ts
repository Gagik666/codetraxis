import type { CoalescedEventItem, FlushSummary } from "../watcher/eventCoalescer";
import type { ChangeEventInput } from "./stageTypes";

export interface WatcherInvalidationSink {
  invalidateFromChange(
    projectRoot: string,
    changes: ChangeEventInput[],
    options?: { revision?: number; autoSchedule?: boolean }
  ): Promise<unknown>;
}

export interface WatcherAdapterOptions {
  /** Coalesce burst batches before dispatching invalidations (0 = immediate, default = 100ms). */
  coalesceMs?: number;
  /** Whether incoming changes should automatically enqueue stale stages (default = true). */
  autoSchedule?: boolean;
}

interface PendingProjectBatch {
  projectRoot: string;
  revision?: number;
  changesByKey: Map<string, ChangeEventInput>;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_PENDING_CHANGES_PER_PROJECT = 10_000;

/**
 * Thin, non-blocking bridge connecting existing File Watcher / IncrementalTreeEngine events
 * into the Index Pipeline Engine without spawning extra FS watchers or flooding runtime debug logs.
 */
export class WatcherInvalidationAdapter {
  private readonly coalesceMs: number;
  private readonly autoSchedule: boolean;
  private readonly pendingByRoot = new Map<string, PendingProjectBatch>();
  private inFlightFlush: Promise<void> = Promise.resolve();
  private totalRawEvents = 0;
  private totalBatchesDispatched = 0;

  constructor(
    private readonly sink: WatcherInvalidationSink,
    options: WatcherAdapterOptions = {}
  ) {
    this.coalesceMs = options.coalesceMs ?? 100;
    this.autoSchedule = options.autoSchedule ?? true;
  }

  /**
   * Maps raw Watcher / Coalescer events into normalized pipeline ChangeEventInputs.
   */
  public static mapCoalescedItems(
    events: CoalescedEventItem[],
    summaryTreeChanged?: boolean,
    revision?: number
  ): ChangeEventInput[] {
    const out: ChangeEventInput[] = [];
    for (const ev of events) {
      if (ev.kind === "cancelled" || ev.kind === "error") continue;
      if (ev.kind === "rescan") {
        out.push({ kind: "rescan", path: "", isDir: false, revision });
        continue;
      }
      if (!ev.path) continue;
      if (
        ev.kind === "add" ||
        ev.kind === "addDir" ||
        ev.kind === "change" ||
        ev.kind === "unlink" ||
        ev.kind === "unlinkDir" ||
        ev.kind === "rename"
      ) {
        out.push({
          kind: ev.kind,
          path: ev.path,
          ...(ev.oldPath ? { oldPath: ev.oldPath } : {}),
          isDir: ev.isDir,
          revision,
        });
      }
    }
    if (out.length === 0 && summaryTreeChanged) {
      out.push({ kind: "rescan", path: "", isDir: false, revision });
    }
    return out;
  }

  public recordFlushSummary(
    projectRoot: string,
    summary: FlushSummary,
    revision?: number
  ): Promise<void> {
    const mapped = WatcherInvalidationAdapter.mapCoalescedItems(
      summary.events,
      summary.treeChanged,
      revision
    );
    return this.recordChanges(projectRoot, mapped, revision);
  }

  public recordChanges(
    projectRoot: string,
    changes: ChangeEventInput[],
    revision?: number
  ): Promise<void> {
    if (changes.length === 0) {
      return Promise.resolve();
    }

    this.totalRawEvents += changes.length;

    let entry = this.pendingByRoot.get(projectRoot);
    if (!entry) {
      entry = {
        projectRoot,
        revision,
        changesByKey: new Map(),
        timer: null,
      };
      this.pendingByRoot.set(projectRoot, entry);
    }

    if (revision !== undefined) {
      entry.revision =
        entry.revision === undefined ? revision : Math.max(entry.revision, revision);
    }

    for (const ch of changes) {
      if (
        entry.changesByKey.has("__RESCAN__") ||
        entry.changesByKey.size >= MAX_PENDING_CHANGES_PER_PROJECT
      ) {
        entry.changesByKey.clear();
        entry.changesByKey.set("__RESCAN__", {
          kind: "rescan",
          path: "",
          isDir: false,
          revision: entry.revision,
        });
        break;
      }
      const dedupKey = ch.kind === "rescan" ? "__RESCAN__" : `${ch.kind}::${ch.path}`;
      entry.changesByKey.set(dedupKey, ch);
    }

    if (this.coalesceMs <= 0) {
      return this.flushProject(projectRoot);
    }

    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    entry.timer = setTimeout(() => {
      void this.flushProject(projectRoot);
    }, this.coalesceMs);

    return Promise.resolve();
  }

  public flushProject(projectRoot: string): Promise<void> {
    const entry = this.pendingByRoot.get(projectRoot);
    if (!entry) return Promise.resolve();

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    const batch = Array.from(entry.changesByKey.values());
    const revision = entry.revision;
    entry.changesByKey.clear();
    this.pendingByRoot.delete(projectRoot);

    if (batch.length === 0) return Promise.resolve();

    this.totalBatchesDispatched++;
    const next = this.inFlightFlush.then(async () => {
      await this.sink.invalidateFromChange(projectRoot, batch, {
        revision,
        autoSchedule: this.autoSchedule,
      });
    });
    this.inFlightFlush = next.catch(() => {});
    return next;
  }

  public async flushAll(): Promise<void> {
    const roots = Array.from(this.pendingByRoot.keys());
    for (const r of roots) {
      await this.flushProject(r);
    }
    await this.inFlightFlush;
  }

  public dispose(): void {
    for (const entry of this.pendingByRoot.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingByRoot.clear();
  }

  public getMetrics() {
    return {
      totalRawEvents: this.totalRawEvents,
      totalBatchesDispatched: this.totalBatchesDispatched,
      pendingProjects: this.pendingByRoot.size,
    };
  }
}
