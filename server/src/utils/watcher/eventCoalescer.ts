export type NormalizedKind =
  | "add"
  | "addDir"
  | "change"
  | "unlink"
  | "unlinkDir"
  | "rename"
  | "rescan"
  | "error";

export type CoalescedKind =
  | "add"
  | "addDir"
  | "change"
  | "unlink"
  | "unlinkDir"
  | "rename"
  | "rescan"
  | "cancelled";

export interface PathState {
  path: string;
  oldPath?: string;
  originalKind: string;
  currentKind: CoalescedKind;
  isDir: boolean;
  eventCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface CoalesceResult {
  path: string;
  kind: string;
  isCoalesced: boolean;
  currentKind: CoalescedKind;
  totalForPath: number;
}

export interface CoalescedEventItem {
  kind: string;
  path: string;
  oldPath?: string;
  isDir: boolean;
}

export interface FlushSummary {
  treeChanged: boolean;
  fileChanges: string[];
  coalescedCount: number;
  totalPaths: number;
  events: CoalescedEventItem[];
}

export interface CoalescerMetrics {
  rawEventsReceived: number;
  coalescedCount: number;
  batchesFlushed: number;
  activeEntriesCount: number;
  overflowRecoveries: number;
}

const MAX_ACCUMULATED_PATHS = 10_000;

export class EventCoalescer {
  private accumulator = new Map<string, PathState>();
  private rescanPending = false;
  private rawEventsReceived = 0;
  private coalescedCount = 0;
  private batchesFlushed = 0;
  private overflowRecoveries = 0;

  /**
   * Records an incoming event and updates the accumulated state for the path.
   */
  public recordEvent(
    kind: string,
    filePath: string,
    isDir: boolean = false,
    oldPath?: string
  ): CoalesceResult {
    this.rawEventsReceived++;

    if (kind === "rescan") {
      this.rescanPending = true;
      return {
        path: filePath,
        kind: "rescan",
        isCoalesced: false,
        currentKind: "rescan",
        totalForPath: 1,
      };
    }

    if (this.rescanPending) {
      return {
        path: filePath,
        kind,
        isCoalesced: true,
        currentKind: "rescan",
        totalForPath: 1,
      };
    }

    const now = Date.now();
    const existing = this.accumulator.get(filePath);

    if (!existing) {
      if (this.accumulator.size >= MAX_ACCUMULATED_PATHS) {
        this.accumulator.clear();
        this.rescanPending = true;
        this.overflowRecoveries++;
        return {
          path: filePath,
          kind,
          isCoalesced: true,
          currentKind: "rescan",
          totalForPath: 1,
        };
      }
      const state: PathState = {
        path: filePath,
        oldPath,
        originalKind: kind,
        currentKind: kind as CoalescedKind,
        isDir,
        eventCount: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      };
      this.accumulator.set(filePath, state);

      return {
        path: filePath,
        kind,
        isCoalesced: false,
        currentKind: state.currentKind,
        totalForPath: 1,
      };
    }

    // Coalesce into existing state
    existing.eventCount++;
    if (oldPath) existing.oldPath = oldPath;
    existing.lastSeenAt = now;
    this.coalescedCount++;

    const prevKind = existing.currentKind;
    let nextKind: CoalescedKind = prevKind;

    switch (prevKind) {
      case "add":
        if (kind === "change") {
          // File was added, now changed -> still logically "add"
          nextKind = "add";
        } else if (kind === "unlink") {
          // File was created and deleted within same window -> ephemeral, cancelled
          nextKind = "cancelled";
        }
        break;

      case "change":
        if (kind === "change") {
          // Duplicate change -> deduplicated
          nextKind = "change";
        } else if (kind === "unlink") {
          // Modified then unlinked -> final state is unlinked
          nextKind = "unlink";
        }
        break;

      case "unlink":
        if (kind === "add") {
          // Atomic editor replace: unlink old + add new -> change
          nextKind = "change";
        } else if (kind === "change") {
          nextKind = "change";
        }
        break;

      case "addDir":
        if (kind === "unlinkDir") {
          nextKind = "cancelled";
        }
        break;

      case "unlinkDir":
        if (kind === "addDir") {
          nextKind = "change";
        }
        break;

      case "rename":
        if (kind === "change" || kind === "rename") {
          nextKind = "rename";
        } else if (kind === "unlink") {
          nextKind = "unlink";
        }
        break;

      case "cancelled":
        // Path came back to life in the same batch
        nextKind = kind as CoalescedKind;
        break;
    }

    existing.currentKind = nextKind;

    return {
      path: filePath,
      kind,
      isCoalesced: true,
      currentKind: nextKind,
      totalForPath: existing.eventCount,
    };
  }

  /**
   * Flushes accumulated events into a consolidated treeChanged flag and unique fileChanges list.
   */
  public flush(): FlushSummary {
    this.batchesFlushed++;
    let treeChanged = this.rescanPending;
    const events: CoalescedEventItem[] = [];

    if (this.rescanPending) {
      events.push({ kind: "rescan", path: "", isDir: false });
    }
    this.rescanPending = false;

    const fileChangesSet = new Set<string>();
    let coalescedInBatch = 0;
    const totalPaths = this.accumulator.size;

    for (const [filePath, state] of this.accumulator.entries()) {
      if (state.eventCount > 1) {
        coalescedInBatch += state.eventCount - 1;
      }

      if (state.currentKind !== "cancelled") {
        events.push({
          kind: state.currentKind,
          path: filePath,
          ...(state.oldPath ? { oldPath: state.oldPath } : {}),
          isDir: state.isDir,
        });
      }

      switch (state.currentKind) {
        case "add":
        case "addDir":
        case "unlink":
        case "unlinkDir":
        case "rename":
          treeChanged = true;
          if (!state.isDir && state.currentKind !== "unlink") {
            fileChangesSet.add(filePath);
          }
          break;

        case "change":
          treeChanged = true; // Git status could have updated
          if (!state.isDir) {
            fileChangesSet.add(filePath);
          }
          break;

        case "cancelled":
          // Ephemeral temporary files: if there was file activity, tree refresh may still be safe
          treeChanged = true;
          break;
        case "rescan":
          treeChanged = true;
          break;
      }
    }

    this.accumulator.clear();

    return {
      treeChanged,
      fileChanges: Array.from(fileChangesSet),
      coalescedCount: coalescedInBatch,
      totalPaths,
      events,
    };
  }

  /**
   * Clears all accumulated events and flags.
   */
  public clear(): void {
    this.accumulator.clear();
    this.rescanPending = false;
  }

  public getPendingCount(): number {
    return this.accumulator.size;
  }

  public getMetrics(): CoalescerMetrics {
    return {
      rawEventsReceived: this.rawEventsReceived,
      coalescedCount: this.coalescedCount,
      batchesFlushed: this.batchesFlushed,
      activeEntriesCount: this.accumulator.size,
      overflowRecoveries: this.overflowRecoveries,
    };
  }
}
