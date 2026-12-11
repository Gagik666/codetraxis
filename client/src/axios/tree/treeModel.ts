export type TType = "folder" | "file";

export type TGitStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted"
  | "clean";

export type TTreeNode = {
    name: string;
    path: string;
    type: TType;
    gitStatus?: TGitStatus;
    size?: number;
    modifiedMs?: number;
    children?: TTreeNode[];
};

export interface ITreeModel {
    app: {
        name: string;
        rootPath: string;
    };
    projectId?: string;
    revision?: number;
    tree: TTreeNode[];
}

export type TreePatchOp =
  | {
      op: "add";
      path: string;
      parentPath: string;
      node: TTreeNode;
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
        gitStatus?: TGitStatus | null;
      };
    }
  | {
      op: "move";
      oldPath: string;
      newPath: string;
      oldParentPath: string;
      newParentPath: string;
      node: TTreeNode;
    }
  | {
      op: "updateGitStatus";
      statuses: Record<string, TGitStatus | null>;
    }
  | {
      op: "rescan";
      reason?: string;
    };

export interface TreePatchMessage {
  type: "tree_patch";
  projectId: string;
  baseRevision: number;
  revision: number;
  timestamp: number;
  operations: TreePatchOp[];
}

export interface TreeResyncMessage {
  type: "tree_resync";
  projectId: string;
  revision: number;
  app: {
    name: string;
    rootPath: string;
  };
  tree: TTreeNode[];
}
