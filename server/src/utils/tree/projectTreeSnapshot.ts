import type { SnapshotNode, TreeNode } from "./treeTypes";
import type { ScanIssue } from "../../native/codetraxisCore";

/**
 * In-memory canonical snapshot of a project filesystem tree.
 * Maintains indexed node maps and parent-child sets for $O(1)$ lookups and fast tree reconciliation.
 */
export class ProjectTreeSnapshot {
  public readonly projectId: string;
  public readonly rootPath: string;
  public readonly appName: string;
  private revision: number;
  private readonly scanComplete: boolean;
  private readonly scanIssues: ScanIssue[];

  private nodesByPath = new Map<string, SnapshotNode>();
  private childrenByParent = new Map<string, Set<string>>();

  constructor(
    projectId: string,
    rootPath: string,
    appName: string,
    initialRevision = 1,
    scanComplete = true,
    scanIssues: ScanIssue[] = []
  ) {
    this.projectId = projectId;
    this.rootPath = rootPath;
    this.appName = appName;
    this.revision = initialRevision;
    this.scanComplete = scanComplete;
    this.scanIssues = [...scanIssues];
  }

  public getRevision(): number {
    return this.revision;
  }

  public isScanComplete(): boolean {
    return this.scanComplete;
  }

  public getScanIssues(): readonly ScanIssue[] {
    return this.scanIssues;
  }

  public advanceRevision(): number {
    this.revision++;
    return this.revision;
  }

  public setRevision(rev: number): void {
    this.revision = rev;
  }

  public getNode(path: string): SnapshotNode | undefined {
    return this.nodesByPath.get(path);
  }

  public hasNode(path: string): boolean {
    return this.nodesByPath.has(path);
  }

  public getNodesByPath(): ReadonlyMap<string, SnapshotNode> {
    return this.nodesByPath;
  }

  public getAllPaths(): string[] {
    return Array.from(this.nodesByPath.keys());
  }

  /**
   * Adds or updates a node in the snapshot, indexing parent-child relationships.
   */
  public setNode(node: SnapshotNode): void {
    const prev = this.nodesByPath.get(node.path);
    if (prev && prev.parentPath !== node.parentPath) {
      // Remove from previous parent
      const prevSiblings = this.childrenByParent.get(prev.parentPath);
      if (prevSiblings) {
        prevSiblings.delete(node.path);
      }
    }

    this.nodesByPath.set(node.path, node);

    let siblings = this.childrenByParent.get(node.parentPath);
    if (!siblings) {
      siblings = new Set();
      this.childrenByParent.set(node.parentPath, siblings);
    }
    siblings.add(node.path);
  }

  /**
   * Retrieves immediate child nodes for a given parent path ("" for top-level).
   */
  public getChildren(parentPath = ""): SnapshotNode[] {
    const childPaths = this.childrenByParent.get(parentPath);
    if (!childPaths || childPaths.size === 0) {
      return [];
    }

    const result: SnapshotNode[] = [];
    for (const p of childPaths) {
      const node = this.nodesByPath.get(p);
      if (node) {
        result.push(node);
      }
    }

    result.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === "folder" ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    return result;
  }

  /**
   * Removes a node and all its descendants recursively.
   * Returns an array of all removed paths.
   */
  public removeNode(path: string): string[] {
    const node = this.nodesByPath.get(path);
    if (!node) {
      return [];
    }

    const removedPaths: string[] = [];
    const stack = [path];

    while (stack.length > 0) {
      const currentPath = stack.pop()!;
      const currentNode = this.nodesByPath.get(currentPath);
      if (!currentNode) continue;

      removedPaths.push(currentPath);

      // Collect children if it's a directory
      const childPaths = this.childrenByParent.get(currentPath);
      if (childPaths) {
        for (const cp of childPaths) {
          stack.push(cp);
        }
        this.childrenByParent.delete(currentPath);
      }

      this.nodesByPath.delete(currentPath);
    }

    // Remove original node from its parent
    const siblings = this.childrenByParent.get(node.parentPath);
    if (siblings) {
      siblings.delete(path);
    }

    return removedPaths;
  }

  /**
   * Reconstructs the full hierarchical TreeNode structure.
   */
  public toTree(parentPath = ""): TreeNode[] {
    const children = this.getChildren(parentPath);
    return children.map((child) => this.toTreeNode(child));
  }

  public toTreeNode(node: SnapshotNode): TreeNode {
    if (node.type === "folder") {
      const children = this.toTree(node.path);
      return {
        name: node.name,
        path: node.path,
        type: "folder",
        ...(node.gitStatus ? { gitStatus: node.gitStatus } : {}),
        children,
      };
    }

    return {
      name: node.name,
      path: node.path,
      type: "file",
      ...(node.gitStatus ? { gitStatus: node.gitStatus } : {}),
      ...(typeof node.size === "number" ? { size: node.size } : {}),
      ...(typeof node.modifiedMs === "number" ? { modifiedMs: node.modifiedMs } : {}),
      ...(typeof node.contentHash === "string" ? { contentHash: node.contentHash } : {}),
    };
  }

  public size(): number {
    return this.nodesByPath.size;
  }

  public clear(): void {
    this.nodesByPath.clear();
    this.childrenByParent.clear();
  }

  /**
   * Factory method to build a snapshot from hierarchical TreeNode array.
   */
  public static fromTreeNodes(
    projectId: string,
    rootPath: string,
    appName: string,
    treeNodes: TreeNode[],
    revision = 1,
    scanComplete = true,
    scanIssues: ScanIssue[] = []
  ): ProjectTreeSnapshot {
    const snapshot = new ProjectTreeSnapshot(
      projectId,
      rootPath,
      appName,
      revision,
      scanComplete,
      scanIssues
    );

    function walk(nodes: TreeNode[], parentPath: string) {
      for (const node of nodes) {
        snapshot.setNode({
          name: node.name,
          path: node.path,
          type: node.type,
          parentPath,
          size: node.size,
          modifiedMs: node.modifiedMs,
          contentHash: node.contentHash,
          gitStatus: node.gitStatus,
        });

        if (node.type === "folder" && node.children) {
          walk(node.children, node.path);
        }
      }
    }

    walk(treeNodes, "");
    return snapshot;
  }
}
