import type { GitStatus } from "../git/getGitStatus";

export type NodeType = "file" | "folder";

/**
 * Node representation within the canonical in-memory project tree snapshot.
 */
export interface SnapshotNode {
  name: string;
  path: string; // POSIX relative path from project root (e.g. "src/index.ts")
  type: NodeType;
  parentPath: string; // "" for top-level entries
  size?: number;
  modifiedMs?: number;
  contentHash?: string;
  gitStatus?: GitStatus;
}

/**
 * Public hierarchical TreeNode matching CodeTraxis File Tree model.
 */
export interface TreeNode {
  name: string;
  path: string;
  type: NodeType;
  gitStatus?: GitStatus;
  size?: number;
  modifiedMs?: number;
  contentHash?: string;
  children?: TreeNode[];
}

/**
 * Individual atomic operation within a tree patch.
 */
export type TreePatchOperation =
  | {
      op: "add";
      path: string;
      parentPath: string;
      node: TreeNode;
    }
  | {
      op: "remove";
      path: string;
      parentPath: string;
    }
  | {
      op: "update";
      path: string;
      changes: {
        size?: number;
        modifiedMs?: number;
        gitStatus?: GitStatus | null;
      };
    }
  | {
      op: "move";
      oldPath: string;
      newPath: string;
      oldParentPath: string;
      newParentPath: string;
      node: TreeNode;
    }
  | {
      op: "updateGitStatus";
      statuses: Record<string, GitStatus | null>;
    }
  | {
      op: "rescan";
      reason?: string;
    };

/**
 * WebSocket message carrying an atomic batch of tree patch operations.
 */
export interface TreePatchMessage {
  type: "tree_patch";
  projectId: string;
  baseRevision: number;
  revision: number;
  timestamp: number;
  operations: TreePatchOperation[];
}

/**
 * WebSocket message carrying a full snapshot replacement for recovery.
 */
export interface TreeResyncMessage {
  type: "tree_resync";
  projectId: string;
  revision: number;
  app: {
    name: string;
    rootPath: string;
  };
  tree: TreeNode[];
}
