import path from "node:path";
import fs from "node:fs";
import { ProjectTreeSnapshot } from "./projectTreeSnapshot";
import type {
  TreeNode,
  TreePatchMessage,
  TreePatchOperation,
  TreeResyncMessage,
} from "./treeTypes";
import {
  isCoreAvailable,
  getEntryMetadata as getCoreEntryMetadata,
  scanSubtree as scanCoreSubtree,
  type ScanNode,
} from "../../native/codetraxisCore";
import { buildTreeAsync, convertScanNodesToTreeNodes } from "../file/buildTree";
import { loadGitignore } from "../file/gitignoreLoader";
import {
  getGitStatusForPaths,
  recalculateAncestorStatuses,
} from "./gitStatusTracker";
import { getGitStatusMap, type GitStatus, type GitStatusMap } from "../git/getGitStatus";
import { findManagedSkillBundleRoot } from "../../skills/managedSkillBundles";

export interface IncrementalEngineOptions {
  onPatch?: (patch: TreePatchMessage) => void;
  onResync?: (resync: TreeResyncMessage) => void;
  /** Optional barrier awaited before the baseline scan runs (e.g. watcher coverage ready). */
  beforeInitialize?: () => Promise<void>;
}

interface QueuedEvent {
  kind: string;
  path: string;
  oldPath?: string;
  isDir: boolean;
}

const MAX_INITIAL_BUFFERED_EVENTS = 10_000;

export class IncrementalTreeEngine {
  public readonly projectId: string;
  public readonly rootPath: string;
  public readonly appName: string;

  private snapshot: ProjectTreeSnapshot | null = null;
  private isInitialized = false;
  private isInitializing = false;
  private initPromise: Promise<ProjectTreeSnapshot> | null = null;
  private initialEventBuffer: QueuedEvent[] = [];

  private queue: Promise<void> = Promise.resolve();
  private options: IncrementalEngineOptions;

  constructor(
    projectId: string,
    rootPath: string,
    options: IncrementalEngineOptions = {}
  ) {
    this.projectId = projectId;
    this.rootPath = path.resolve(rootPath);
    this.appName = path.basename(this.rootPath);
    this.options = options;
  }

  public getSnapshot(): ProjectTreeSnapshot | null {
    return this.snapshot;
  }

  public getRevision(): number {
    return this.snapshot ? this.snapshot.getRevision() : 0;
  }

  /**
   * Initializes the tree engine with a baseline project scan.
   * Buffers concurrent events and reconciles them upon scan completion.
   */
  public async initialize(): Promise<ProjectTreeSnapshot> {
    if (this.isInitialized && this.snapshot) {
      return this.snapshot;
    }

    if (this.isInitializing && this.initPromise) {
      return this.initPromise;
    }

    this.isInitializing = true;

    const run = (async (): Promise<ProjectTreeSnapshot> => {
      try {
        if (this.options.beforeInitialize) {
          await this.options.beforeInitialize();
        }
        const fullTree = await buildTreeAsync(this.rootPath);
        this.snapshot = ProjectTreeSnapshot.fromTreeNodes(
          this.projectId,
          this.rootPath,
          this.appName,
          fullTree.tree,
          1,
          fullTree.complete,
          fullTree.issues
        );

        this.isInitialized = true;
        this.isInitializing = false;

        // Reconcile any events that arrived while initial scan was running
        if (this.initialEventBuffer.length > 0) {
          const buffered = [...this.initialEventBuffer];
          this.initialEventBuffer.length = 0;
          await this.handleBatch(buffered);
        }

        return this.snapshot;
      } catch (err) {
        this.isInitializing = false;
        throw err;
      } finally {
        this.initPromise = null;
      }
    })();

    this.initPromise = run;
    return run;
  }

  /**
   * Buffers or applies an incoming batch of filesystem events sequentially.
   */
  public handleBatch(events: QueuedEvent[]): Promise<TreePatchMessage | null> {
    if (events.length === 0) {
      return Promise.resolve(null);
    }

    if (!this.isInitialized || this.isInitializing) {
      if (
        this.initialEventBuffer.some((event) => event.kind === "rescan") ||
        this.initialEventBuffer.length + events.length > MAX_INITIAL_BUFFERED_EVENTS
      ) {
        this.initialEventBuffer = [{ kind: "rescan", path: "", isDir: false }];
      } else {
        this.initialEventBuffer.push(...events);
      }
      return Promise.resolve(null);
    }

    return this.enqueue(async () => {
      return this.processBatchInternal(events);
    });
  }

  /**
   * Serializes async operations to prevent race conditions on the tree snapshot.
   */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  /**
   * Internal processor for an atomic batch of filesystem changes.
   */
  private async processBatchInternal(
    events: QueuedEvent[]
  ): Promise<TreePatchMessage | null> {
    if (!this.snapshot) {
      return null;
    }

    // Check if any event triggers a full resync
    const hasRescan = events.some((e) => e.kind === "rescan");
    const hasGitignoreChange = events.some(
      (e) => e.path === ".gitignore" || e.path.endsWith("/.gitignore")
    );

    if (hasRescan || hasGitignoreChange) {
      return this.performFullResync(
        hasRescan ? "watcher rescan requested" : ".gitignore rules modified"
      );
    }

    const operations: TreePatchOperation[] = [];
    const affectedGitPaths = new Set<string>();

    for (const event of events) {
      const { kind, path: relPath, oldPath, isDir } = event;
      if (!relPath) continue;

      const managedRoot = findManagedSkillBundleRoot(this.rootPath, relPath);
      if (managedRoot) {
        if (kind === "unlinkDir" && relPath === managedRoot && this.snapshot.hasNode(managedRoot)) {
          const parentPath = this.getParentPath(managedRoot);
          this.snapshot.removeNode(managedRoot);
          operations.push({ op: "remove", path: managedRoot, parentPath });
          affectedGitPaths.add(managedRoot);
        }
        continue;
      }

      const parentPath = this.getParentPath(relPath);

      switch (kind) {
        case "unlink":
        case "unlinkDir": {
          if (this.snapshot.hasNode(relPath)) {
            this.snapshot.removeNode(relPath);
            operations.push({
              op: "remove",
              path: relPath,
              parentPath,
            });
            affectedGitPaths.add(relPath);
          }
          break;
        }

        case "addDir": {
          const subtreeNodes = await this.readSubtreeNodes(relPath);
          const dirNode: TreeNode = {
            name: path.basename(relPath),
            path: relPath,
            type: "folder",
            children: subtreeNodes,
          };

          this.insertSubtreeIntoSnapshot(dirNode, parentPath);

          operations.push({
            op: "add",
            path: relPath,
            parentPath,
            node: dirNode,
          });

          affectedGitPaths.add(relPath);
          break;
        }

        case "add": {
          const meta = await this.readEntryMetadata(relPath);
          if (meta) {
            const fileNode: TreeNode = {
              name: meta.name,
              path: meta.path,
              type: meta.type,
              size: typeof meta.size === "number" ? meta.size : undefined,
              modifiedMs:
                typeof meta.modifiedMs === "number" ? meta.modifiedMs : undefined,
            };

            this.snapshot.setNode({
              name: fileNode.name,
              path: fileNode.path,
              type: fileNode.type,
              parentPath,
              size: fileNode.size,
              modifiedMs: fileNode.modifiedMs,
            });

            operations.push({
              op: "add",
              path: relPath,
              parentPath,
              node: fileNode,
            });

            affectedGitPaths.add(relPath);
          }
          break;
        }

        case "change": {
          const meta = await this.readEntryMetadata(relPath);
          if (meta) {
            const existing = this.snapshot.getNode(relPath);
            if (existing) {
              existing.size = typeof meta.size === "number" ? meta.size : undefined;
              existing.modifiedMs =
                typeof meta.modifiedMs === "number" ? meta.modifiedMs : undefined;

              operations.push({
                op: "update",
                path: relPath,
                changes: {
                  size: existing.size,
                  modifiedMs: existing.modifiedMs,
                },
              });
            } else {
              // Node didn't exist in snapshot -> treat as add
              const fileNode: TreeNode = {
                name: meta.name,
                path: meta.path,
                type: meta.type,
                size: typeof meta.size === "number" ? meta.size : undefined,
                modifiedMs:
                  typeof meta.modifiedMs === "number" ? meta.modifiedMs : undefined,
              };

              this.snapshot.setNode({
                name: fileNode.name,
                path: fileNode.path,
                type: fileNode.type,
                parentPath,
                size: fileNode.size,
                modifiedMs: fileNode.modifiedMs,
              });

              operations.push({
                op: "add",
                path: relPath,
                parentPath,
                node: fileNode,
              });
            }
            affectedGitPaths.add(relPath);
          } else {
            // File was modified then removed
            if (this.snapshot.hasNode(relPath)) {
              this.snapshot.removeNode(relPath);
              operations.push({
                op: "remove",
                path: relPath,
                parentPath,
              });
              affectedGitPaths.add(relPath);
            }
          }
          break;
        }

        case "rename": {
          // Verify path on filesystem
          const meta = await this.readEntryMetadata(relPath);
          if (meta) {
            const oldNode = oldPath ? this.snapshot.getNode(oldPath) : undefined;
            if (oldPath && oldNode) {
              const movedNode: TreeNode = meta.type === "folder"
                ? {
                    name: meta.name,
                    path: meta.path,
                    type: "folder",
                    children: await this.readSubtreeNodes(relPath),
                  }
                : {
                    name: meta.name,
                    path: meta.path,
                    type: "file",
                    size: typeof meta.size === "number" ? meta.size : undefined,
                    modifiedMs:
                      typeof meta.modifiedMs === "number" ? meta.modifiedMs : undefined,
                  };
              this.snapshot.removeNode(oldPath);
              this.insertSubtreeIntoSnapshot(movedNode, parentPath);
              operations.push({
                op: "move",
                oldPath,
                newPath: relPath,
                oldParentPath: this.getParentPath(oldPath),
                newParentPath: parentPath,
                node: movedNode,
              });
              affectedGitPaths.add(oldPath);
              affectedGitPaths.add(relPath);
              break;
            }
            const node = this.snapshot.getNode(relPath);
            if (!node) {
              const fileNode: TreeNode = {
                name: meta.name,
                path: meta.path,
                type: meta.type,
                size: typeof meta.size === "number" ? meta.size : undefined,
                modifiedMs:
                  typeof meta.modifiedMs === "number" ? meta.modifiedMs : undefined,
              };
              this.snapshot.setNode({
                name: fileNode.name,
                path: fileNode.path,
                type: fileNode.type,
                parentPath,
                size: fileNode.size,
                modifiedMs: fileNode.modifiedMs,
              });
              operations.push({
                op: "add",
                path: relPath,
                parentPath,
                node: fileNode,
              });
            }
            affectedGitPaths.add(relPath);
          } else {
            if (this.snapshot.hasNode(relPath)) {
              this.snapshot.removeNode(relPath);
              operations.push({
                op: "remove",
                path: relPath,
                parentPath,
              });
              affectedGitPaths.add(relPath);
            }
          }
          break;
        }
      }
    }

    // Git Status Reconciliation for affected paths & ancestor folders
    if (affectedGitPaths.size > 0) {
      const gitStatusDiff = await this.reconcileGitStatuses(affectedGitPaths);
      if (Object.keys(gitStatusDiff).length > 0) {
        operations.push({
          op: "updateGitStatus",
          statuses: gitStatusDiff,
        });
      }
    }

    if (operations.length === 0) {
      return null;
    }

    const baseRevision = this.snapshot.getRevision();
    const revision = this.snapshot.advanceRevision();

    const patchMessage: TreePatchMessage = {
      type: "tree_patch",
      projectId: this.projectId,
      baseRevision,
      revision,
      timestamp: Date.now(),
      operations,
    };

    if (this.options.onPatch) {
      this.options.onPatch(patchMessage);
    }

    return patchMessage;
  }

  /**
   * Performs targeted Git status recalculation for modified files and ancestor directories.
   */
  private async reconcileGitStatuses(
    affectedPaths: Set<string>
  ): Promise<Record<string, GitStatus | null>> {
    if (!this.snapshot) return {};

    const pathArray = Array.from(affectedPaths);
    const directStatuses: GitStatusMap = getGitStatusForPaths(
      this.rootPath,
      pathArray
    );

    const statusDiff: Record<string, GitStatus | null> = {};

    for (const filePath of pathArray) {
      const node = this.snapshot.getNode(filePath);
      const newStatus = directStatuses[filePath]; // undefined if clean

      if (node) {
        if (node.gitStatus !== newStatus) {
          node.gitStatus = newStatus;
          statusDiff[filePath] = newStatus ?? null;
        }
      } else {
        // Deleted or untracked node
        statusDiff[filePath] = newStatus ?? null;
      }
    }

    // Aggregate ancestor folders
    const ancestorDiff = recalculateAncestorStatuses(this.snapshot, affectedPaths);
    Object.assign(statusDiff, ancestorDiff);

    return statusDiff;
  }

  /**
   * Refreshes Git statuses across the entire project repository.
   * Emits an atomic updateGitStatus patch with explicit null for clean paths.
   */
  public async refreshGitStatuses(): Promise<TreePatchMessage | null> {
    return this.enqueue(async () => {
      if (!this.snapshot) return null;

      const fullStatusMap = getGitStatusMap(this.rootPath);
      const statusDiff: Record<string, GitStatus | null> = {};
      const affectedFolders = new Set<string>();

      for (const [nodePath, node] of this.snapshot.getNodesByPath().entries()) {
        if (node.type === "file") {
          const newStatus = fullStatusMap[nodePath]; // undefined if clean
          if (node.gitStatus !== newStatus) {
            node.gitStatus = newStatus;
            statusDiff[nodePath] = newStatus ?? null;
            affectedFolders.add(nodePath);
          }
        }
      }

      const ancestorDiff = recalculateAncestorStatuses(this.snapshot, affectedFolders);
      Object.assign(statusDiff, ancestorDiff);

      if (Object.keys(statusDiff).length === 0) {
        return null;
      }

      const baseRevision = this.snapshot.getRevision();
      const revision = this.snapshot.advanceRevision();

      const patchMessage: TreePatchMessage = {
        type: "tree_patch",
        projectId: this.projectId,
        baseRevision,
        revision,
        timestamp: Date.now(),
        operations: [
          {
            op: "updateGitStatus",
            statuses: statusDiff,
          },
        ],
      };

      if (this.options.onPatch) {
        this.options.onPatch(patchMessage);
      }

      return patchMessage;
    });
  }

  /**
   * Performs complete tree synchronization and recovery, advancing the revision safely.
   */
  public async performFullResync(reason?: string): Promise<TreePatchMessage> {
    const fullTree = await buildTreeAsync(this.rootPath);
    const baseRevision = this.snapshot ? this.snapshot.getRevision() : 0;
    const revision = baseRevision + 1;

    this.snapshot = ProjectTreeSnapshot.fromTreeNodes(
      this.projectId,
      this.rootPath,
      this.appName,
      fullTree.tree,
      revision,
      fullTree.complete,
      fullTree.issues
    );

    const resyncMessage: TreeResyncMessage = {
      type: "tree_resync",
      projectId: this.projectId,
      revision,
      app: fullTree.app,
      tree: fullTree.tree,
    };

    const patchMessage: TreePatchMessage = {
      type: "tree_patch",
      projectId: this.projectId,
      baseRevision,
      revision,
      timestamp: Date.now(),
      operations: [{ op: "rescan", reason }],
    };

    if (this.options.onResync) {
      this.options.onResync(resyncMessage);
    } else if (this.options.onPatch) {
      this.options.onPatch(patchMessage);
    }

    return patchMessage;
  }

  /**
   * Fast entry metadata retrieval using Rust Core when available with JavaScript fallback.
   */
  private async readEntryMetadata(
    relPath: string
  ): Promise<{ name: string; path: string; type: "file" | "folder"; size?: number | null; modifiedMs?: number | null } | null> {
    if (isCoreAvailable()) {
      try {
        const meta = getCoreEntryMetadata(this.rootPath, relPath);
        if (meta) {
          return meta;
        }
      } catch {
        // Fall back to JS
      }
    }

    // JavaScript fallback
    try {
      const fullPath = path.join(this.rootPath, relPath);
      const stat = fs.statSync(fullPath);
      const ig = loadGitignore(this.rootPath);
      if (ig.ignores(relPath)) {
        return null;
      }

      const isDir = stat.isDirectory();
      return {
        name: path.basename(relPath),
        path: relPath,
        type: isDir ? "folder" : "file",
        size: isDir ? null : stat.size,
        modifiedMs: stat.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  /**
   * Recursively scans a subdirectory using Rust Core when available with JavaScript fallback.
   */
  private async readSubtreeNodes(relSubPath: string): Promise<TreeNode[]> {
    if (isCoreAvailable()) {
      try {
        const scanRes = await scanCoreSubtree(this.rootPath, relSubPath);
        return convertScanNodesToTreeNodes(scanRes.tree, {});
      } catch {
        // Fall back to JS
      }
    }

    // JavaScript fallback
    try {
      const ig = loadGitignore(this.rootPath);
      const fullSubPath = path.join(this.rootPath, relSubPath);

      const scanDir = (dir: string): TreeNode[] => {
        const items = fs.readdirSync(dir, { withFileTypes: true });
        return items
          .filter((item) => {
            const rel = path
              .relative(this.rootPath, path.join(dir, item.name))
              .replace(/\\/g, "/");
            return !ig.ignores(rel);
          })
          .map((item) => {
            const fullItem = path.join(dir, item.name);
            const rel = path
              .relative(this.rootPath, fullItem)
              .replace(/\\/g, "/");
            if (item.isDirectory()) {
              return {
                name: item.name,
                path: rel,
                type: "folder" as const,
                children: scanDir(fullItem),
              };
            }
            const stat = fs.statSync(fullItem);
            return {
              name: item.name,
              path: rel,
              type: "file" as const,
              size: stat.size,
              modifiedMs: stat.mtimeMs,
            };
          });
      };

      return scanDir(fullSubPath);
    } catch {
      return [];
    }
  }

  private insertSubtreeIntoSnapshot(node: TreeNode, parentPath: string): void {
    if (!this.snapshot) return;

    this.snapshot.setNode({
      name: node.name,
      path: node.path,
      type: node.type,
      parentPath,
      size: node.size,
      modifiedMs: node.modifiedMs,
      gitStatus: node.gitStatus,
    });

    if (node.type === "folder" && node.children) {
      for (const child of node.children) {
        this.insertSubtreeIntoSnapshot(child, node.path);
      }
    }
  }

  private getParentPath(relPath: string): string {
    const lastSlash = relPath.lastIndexOf("/");
    return lastSlash === -1 ? "" : relPath.slice(0, lastSlash);
  }

  /**
   * Cleans up in-memory snapshot and state when project is closed.
   */
  public dispose(): void {
    this.snapshot = null;
    this.initialEventBuffer = [];
  }
}
