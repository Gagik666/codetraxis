import fs from "node:fs";
import path from "node:path";
import { loadGitignore } from "./gitignoreLoader";
import { getGitStatusMap, type GitStatus, type GitStatusMap } from "../git/getGitStatus";
import {
    isCoreAvailable,
    scanProject,
    scanProjectSync,
    type ScanNode,
} from "../../native/codetraxisCore";

export type TreeNode = {
    name: string;
    path: string;       // относительный путь от корня проекта
    type: "folder" | "file";
    gitStatus?: GitStatus;
    size?: number;
    modifiedMs?: number;
    children?: TreeNode[];
};

export type FileTree = {
    app: {
        name: string;
        rootPath: string;
    };
    tree: TreeNode[];
};

// Агрегируем git-статус папки по дочерним элементам:
// если внутри есть изменения — папка тоже подсвечивается
const FOLDER_STATUS_PRIORITY: GitStatus[] = [
    "conflicted",
    "deleted",
    "modified",
    "added",
    "renamed",
    "untracked",
];

const aggregateFolderStatus = (children: TreeNode[]): GitStatus | undefined => {
    for (const status of FOLDER_STATUS_PRIORITY) {
        if (hasStatus(children, status)) return status;
    }
    return undefined;
};

const hasStatus = (nodes: TreeNode[], status: GitStatus): boolean => {
    return nodes.some(
        (n) =>
            n.gitStatus === status ||
            (n.children && hasStatus(n.children, status))
    );
};

/**
 * Pure JavaScript fallback directory walker.
 */
const buildNodesJs = (
    dir: string,
    rootDir: string,
    ig: ReturnType<typeof loadGitignore>,
    statusMap: GitStatusMap
): TreeNode[] => {
    const items = fs.readdirSync(dir, { withFileTypes: true });

    return items
        .filter((item) => {
            const fullPath = path.join(dir, item.name);
            const relativePath = path
                .relative(rootDir, fullPath)
                .replace(/\\/g, "/");
            return !ig.ignores(relativePath);
        })
        .map((item) => {
            const fullPath = path.join(dir, item.name);
            const relativePath = path
                .relative(rootDir, fullPath)
                .replace(/\\/g, "/");

            if (item.isDirectory()) {
                const children = buildNodesJs(fullPath, rootDir, ig, statusMap);
                const gitStatus = aggregateFolderStatus(children);
                return {
                    name: item.name,
                    path: relativePath,
                    type: "folder",
                    ...(gitStatus ? { gitStatus } : {}),
                    children,
                };
            }

            const gitStatus = statusMap[relativePath];
            return {
                name: item.name,
                path: relativePath,
                type: "file",
                ...(gitStatus ? { gitStatus } : {}),
            };
        });
};

/**
 * Transforms Rust ScanNode hierarchy into CodeTraxis TreeNode hierarchy with Git statuses.
 */
export function convertScanNodesToTreeNodes(
    nodes: ScanNode[],
    statusMap: GitStatusMap
): TreeNode[] {
    return nodes.map((node) => {
        if (node.type === "folder") {
            const children = node.children
                ? convertScanNodesToTreeNodes(node.children, statusMap)
                : [];
            const gitStatus = aggregateFolderStatus(children);
            return {
                name: node.name,
                path: node.path,
                type: "folder",
                ...(gitStatus ? { gitStatus } : {}),
                children,
            };
        }

        const gitStatus = statusMap[node.path];
        return {
            name: node.name,
            path: node.path,
            type: "file",
            ...(gitStatus ? { gitStatus } : {}),
            ...(typeof node.size === "number" ? { size: node.size } : {}),
            ...(typeof node.modifiedMs === "number" ? { modifiedMs: node.modifiedMs } : {}),
        };
    });
}

/**
 * Synchronous file tree generator.
 * Uses Rust Core scanner when available, with automatic JavaScript fallback.
 */
export const buildTree = (targetDir?: string): FileTree => {
    const workingDir = path.resolve(targetDir || process.cwd());
    const statusMap = getGitStatusMap(workingDir);

    if (isCoreAvailable()) {
        try {
            const scanResult = scanProjectSync(workingDir);
            return {
                app: {
                    name: path.basename(workingDir),
                    rootPath: workingDir,
                },
                tree: convertScanNodesToTreeNodes(scanResult.tree, statusMap),
            };
        } catch {
            // Gracefully fall back to JavaScript implementation
        }
    }

    const ig = loadGitignore(workingDir);
    return {
        app: {
            name: path.basename(workingDir),
            rootPath: workingDir,
        },
        tree: buildNodesJs(workingDir, workingDir, ig, statusMap),
    };
};

/**
 * Asynchronous file tree generator offloading traversal to Rust Core via libuv worker thread.
 * Automatically falls back to JavaScript if Rust Core is unavailable.
 */
export const buildTreeAsync = async (targetDir?: string): Promise<FileTree> => {
    const workingDir = path.resolve(targetDir || process.cwd());
    const statusMap = getGitStatusMap(workingDir);

    if (isCoreAvailable()) {
        try {
            const scanResult = await scanProject(workingDir);
            return {
                app: {
                    name: path.basename(workingDir),
                    rootPath: workingDir,
                },
                tree: convertScanNodesToTreeNodes(scanResult.tree, statusMap),
            };
        } catch {
            // Gracefully fall back to JavaScript implementation
        }
    }

    const ig = loadGitignore(workingDir);
    return {
        app: {
            name: path.basename(workingDir),
            rootPath: workingDir,
        },
        tree: buildNodesJs(workingDir, workingDir, ig, statusMap),
    };
};
