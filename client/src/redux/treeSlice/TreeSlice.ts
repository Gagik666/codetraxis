import { getAppTreeThunk } from './asyncthunk';
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { IInitialState } from './types';
import type { RootState } from '../Store';
import type {
  TTreeNode,
  TreePatchMessage,
  TreeResyncMessage,
} from '../../axios/tree/treeModel';

const initialState: IInitialState = {
  appTree: null,
  projectId: null,
  revision: 0,
};

function findNodeDFS(nodes: TTreeNode[], targetPath: string): TTreeNode | null {
  for (const node of nodes) {
    if (node.path === targetPath) {
      return node;
    }
    if (node.type === "folder" && node.children) {
      const found = findNodeDFS(node.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Fast path-guided node lookup: O(depth) instead of O(N) recursive descent.
 * Falls back to DFS if directory hierarchy does not match normalized path.
 */
function findNode(rootNodes: TTreeNode[], targetPath: string): TTreeNode | null {
  if (!targetPath || !rootNodes || rootNodes.length === 0) return null;
  const normalized = targetPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');

  let currentLevel = rootNodes;
  let accumulated = '';
  let found: TTreeNode | null = null;

  for (let i = 0; i < segments.length; i++) {
    accumulated = accumulated ? `${accumulated}/${segments[i]}` : segments[i];
    const isLeaf = i === segments.length - 1;

    const matched = currentLevel.find((n) => n.path === accumulated || n.name === segments[i]);
    if (!matched) {
      return findNodeDFS(rootNodes, targetPath);
    }

    if (isLeaf) {
      found = matched;
      break;
    }

    if (matched.type === 'folder' && matched.children) {
      currentLevel = matched.children;
    } else {
      return findNodeDFS(rootNodes, targetPath);
    }
  }

  return found;
}

function removeNodeDFS(nodes: TTreeNode[], targetPath: string): boolean {
  const idx = nodes.findIndex((n) => n.path === targetPath);
  if (idx !== -1) {
    nodes.splice(idx, 1);
    return true;
  }
  for (const node of nodes) {
    if (node.type === "folder" && node.children) {
      if (removeNodeDFS(node.children, targetPath)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Fast path-guided node removal: locates parent directory in O(depth) and splices child.
 */
function removeNodeFromTree(rootNodes: TTreeNode[], targetPath: string): boolean {
  if (!targetPath || !rootNodes || rootNodes.length === 0) return false;
  const normalized = targetPath.replace(/\\/g, '/').replace(/^\.\//, '');

  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash === -1) {
    const idx = rootNodes.findIndex((n) => n.path === normalized || n.name === normalized);
    if (idx !== -1) {
      rootNodes.splice(idx, 1);
      return true;
    }
  } else {
    const parentPath = normalized.slice(0, lastSlash);
    const parent = findNode(rootNodes, parentPath);
    if (parent && parent.children) {
      const idx = parent.children.findIndex((n) => n.path === normalized || n.path === targetPath);
      if (idx !== -1) {
        parent.children.splice(idx, 1);
        return true;
      }
    }
  }

  return removeNodeDFS(rootNodes, targetPath);
}

function insertNodeIntoTree(
  rootNodes: TTreeNode[],
  parentPath: string,
  newNode: TTreeNode
): void {
  let targetArray: TTreeNode[];
  if (!parentPath) {
    targetArray = rootNodes;
  } else {
    const parent = findNode(rootNodes, parentPath);
    if (!parent) return;
    if (!parent.children) {
      parent.children = [];
    }
    targetArray = parent.children;
  }

  const existingIdx = targetArray.findIndex((n) => n.path === newNode.path);
  if (existingIdx !== -1) {
    targetArray.splice(existingIdx, 1);
  }

  targetArray.push(newNode);
  targetArray.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'folder' ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
}

const TreeSlice = createSlice({
  name: 'treeSlice',
  initialState,
  reducers: {
    applyTreePatch: (state, action: PayloadAction<TreePatchMessage>) => {
      const patch = action.payload;

      if (!state.appTree) {
        return;
      }

      // Ignore patches from other projects
      if (state.projectId && patch.projectId !== state.projectId) {
        return;
      }

      // Duplicate or old patch rejection
      if (patch.revision <= state.revision) {
        return;
      }

      // Revision gap or mismatch check
      if (patch.baseRevision !== state.revision) {
        console.warn(
          `[TreeSlice] Revision mismatch: expected base ${state.revision}, received ${patch.baseRevision}. Requesting full resync.`
        );
        state.revision = 0; // Trigger resync
        return;
      }

      for (const op of patch.operations) {
        switch (op.op) {
          case 'add': {
            insertNodeIntoTree(state.appTree.tree, op.parentPath, op.node);
            break;
          }

          case 'remove': {
            removeNodeFromTree(state.appTree.tree, op.path);
            break;
          }

          case 'update': {
            const node = findNode(state.appTree.tree, op.path);
            if (node) {
              if (op.changes.gitStatus !== undefined) {
                if (op.changes.gitStatus === null || op.changes.gitStatus === 'clean') {
                  delete node.gitStatus;
                } else {
                  node.gitStatus = op.changes.gitStatus;
                }
              }
              if (op.changes.size !== undefined) {
                node.size = op.changes.size ?? undefined;
              }
              if (op.changes.modifiedMs !== undefined) {
                node.modifiedMs = op.changes.modifiedMs ?? undefined;
              }
            }
            break;
          }

          case 'move': {
            removeNodeFromTree(state.appTree.tree, op.oldPath);
            insertNodeIntoTree(
              state.appTree.tree,
              op.newParentPath,
              op.node
            );
            break;
          }

          case 'updateGitStatus': {
            for (const [targetPath, status] of Object.entries(op.statuses)) {
              const node = findNode(state.appTree.tree, targetPath);
              if (node) {
                if (status === null || status === 'clean') {
                  delete node.gitStatus;
                } else {
                  node.gitStatus = status;
                }
              }
            }
            break;
          }

          case 'rescan': {
            state.revision = 0;
            break;
          }
        }
      }

      state.revision = patch.revision;
    },

    setTreeResync: (state, action: PayloadAction<TreeResyncMessage>) => {
      state.appTree = {
        app: action.payload.app,
        tree: action.payload.tree,
        projectId: action.payload.projectId,
        revision: action.payload.revision,
      };
      state.projectId = action.payload.projectId;
      state.revision = action.payload.revision;
    },
  },
  extraReducers: (builder) => {
    builder.addCase(getAppTreeThunk.fulfilled, (state, action) => {
      state.appTree = action.payload;
      state.projectId = action.payload.projectId ?? state.projectId;
      state.revision = action.payload.revision ?? 1;
    });
  },
});

export const { applyTreePatch, setTreeResync } = TreeSlice.actions;

export const selectAppTree = (state: RootState) => state.treeReducer.appTree;
export const selectTreeRevision = (state: RootState) =>
  state.treeReducer.revision;
export const selectTreeProjectId = (state: RootState) =>
  state.treeReducer.projectId;

export default TreeSlice.reducer;
