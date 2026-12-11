import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { loadGitignore } from "./gitignoreLoader";
import { getGitStatusMap, type GitStatus, type GitStatusMap } from "../git/getGitStatus";
import {
    isCoreAvailable,
    scanProject,
    scanProjectSync,
    type ScanNode,
    type ScanIssue,
} from "../../native/codetraxisCore";
import { getManagedSkillBundleRoots } from "../../skills/managedSkillBundles";

export type TreeNode = {
    name: string;
    path: string;       // относительный путь от корня проекта
    type: "folder" | "file";
    gitStatus?: GitStatus;
    size?: number;
    modifiedMs?: number;
    contentHash?: string;
    children?: TreeNode[];
};

export type FileTree = {
    app: {
        name: string;
        rootPath: string;
    };
    tree: TreeNode[];
    complete: boolean;
    issues: ScanIssue[];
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

const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;

type JsFallbackScanState = {
    canonicalRoot: string;
    complete: boolean;
    issues: ScanIssue[];
};

const isWithinRoot = (canonicalRoot: string, candidate: string): boolean =>
    candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${path.sep}`);

const recordFallbackIssue = (
    state: JsFallbackScanState,
    relativePath: string,
    kind: string,
    error: unknown
) => {
    state.complete = false;
    state.issues.push({
        path: relativePath,
        kind,
        message: error instanceof Error ? error.message : String(error),
    });
};

/**
 * Pure JavaScript fallback directory walker.
 */
const buildNodesJs = (
    dir: string,
    rootDir: string,
    ig: ReturnType<typeof loadGitignore>,
    statusMap: GitStatusMap,
    state: JsFallbackScanState,
    managedRoots: readonly string[]
): TreeNode[] => {
    let items: fs.Dirent[];
    try {
        items = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        const relativeDir = path.relative(rootDir, dir).replace(/\\/g, "/");
        recordFallbackIssue(state, relativeDir, "walk_error", error);
        return [];
    }

    return items
        .filter((item) => {
            const fullPath = path.join(dir, item.name);
            const relativePath = path
                .relative(rootDir, fullPath)
                .replace(/\\/g, "/");
            return !ig.ignores(relativePath) && !managedRoots.some(
                (root) => relativePath === root || relativePath.startsWith(`${root}/`)
            );
        })
        .flatMap((item): TreeNode[] => {
            const fullPath = path.join(dir, item.name);
            const relativePath = path
                .relative(rootDir, fullPath)
                .replace(/\\/g, "/");

            let lstat: fs.Stats;
            let verifiedReadPath = fullPath;
            try {
                lstat = fs.lstatSync(fullPath);
            } catch (error) {
                recordFallbackIssue(state, relativePath, "metadata_error", error);
                return [];
            }

            if (lstat.isSymbolicLink()) {
                try {
                    const resolved = fs.realpathSync(fullPath);
                    if (!isWithinRoot(state.canonicalRoot, resolved)) return [];
                    verifiedReadPath = resolved;
                    lstat = fs.statSync(resolved);
                } catch {
                    return [];
                }
            }

            if (lstat.isDirectory() && !item.isSymbolicLink()) {
                const children = buildNodesJs(fullPath, rootDir, ig, statusMap, state, managedRoots);
                const gitStatus = aggregateFolderStatus(children);
                return [{
                    name: item.name,
                    path: relativePath,
                    type: "folder",
                    ...(gitStatus ? { gitStatus } : {}),
                    children,
                }];
            }

            if (!lstat.isFile()) return [];

            const gitStatus = statusMap[relativePath];
            const size = lstat.size;
            const modifiedMs = lstat.mtimeMs;
            let contentHash: string | undefined;
            if (size <= MAX_HASHED_FILE_BYTES) {
                try {
                    const content = fs.readFileSync(verifiedReadPath);
                    const resolvedAfter = item.isSymbolicLink()
                        ? fs.realpathSync(fullPath)
                        : fullPath;
                    const after = fs.statSync(verifiedReadPath);
                    if (
                        resolvedAfter !== verifiedReadPath ||
                        after.dev !== lstat.dev ||
                        after.ino !== lstat.ino ||
                        after.size !== lstat.size ||
                        after.mtimeMs !== lstat.mtimeMs ||
                        content.byteLength !== lstat.size
                    ) {
                        recordFallbackIssue(
                            state,
                            relativePath,
                            "content_changed_during_read",
                            "File identity or metadata changed while hashing"
                        );
                    } else {
                        contentHash = crypto.createHash("sha256").update(content).digest("hex");
                    }
                } catch (error) {
                    recordFallbackIssue(state, relativePath, "content_read_error", error);
                }
            }

            return [{
                name: item.name,
                path: relativePath,
                type: "file",
                ...(gitStatus ? { gitStatus } : {}),
                size,
                modifiedMs,
                ...(contentHash ? { contentHash } : {}),
            }];
        });
};

export function buildTreeWithJsFallback(
    workingDir: string,
    statusMap: GitStatusMap,
    rustScanError?: unknown
): FileTree {
    const canonicalRoot = fs.realpathSync(workingDir);
    const state: JsFallbackScanState = {
        canonicalRoot,
        complete: true,
        issues: rustScanError
            ? [{
                path: "",
                kind: "rust_scan_fallback",
                message: rustScanError instanceof Error ? rustScanError.message : String(rustScanError),
            }]
            : [],
    };
    const ig = loadGitignore(workingDir);
    const managedRoots = getManagedSkillBundleRoots(workingDir);
    return {
        app: {
            name: path.basename(workingDir),
            rootPath: workingDir,
        },
        tree: buildNodesJs(workingDir, workingDir, ig, statusMap, state, managedRoots),
        complete: state.complete,
        issues: state.issues,
    };
}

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
            ...(typeof node.contentHash === "string" ? { contentHash: node.contentHash } : {}),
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
    let rustScanError: unknown;

    if (isCoreAvailable()) {
        try {
            const scanResult = scanProjectSync(workingDir, {
                includeContentHashes: true,
                exclude: getManagedSkillBundleRoots(workingDir),
            });
            return {
                app: {
                    name: path.basename(workingDir),
                    rootPath: workingDir,
                },
                tree: convertScanNodesToTreeNodes(scanResult.tree, statusMap),
                complete: scanResult.complete,
                issues: scanResult.issues,
            };
        } catch (error) {
            // Gracefully fall back to JavaScript implementation
            rustScanError = error;
        }
    }

    return buildTreeWithJsFallback(workingDir, statusMap, rustScanError);
};

/**
 * Asynchronous file tree generator offloading traversal to Rust Core via libuv worker thread.
 * Automatically falls back to JavaScript if Rust Core is unavailable.
 */
export const buildTreeAsync = async (targetDir?: string): Promise<FileTree> => {
    const workingDir = path.resolve(targetDir || process.cwd());
    const statusMap = getGitStatusMap(workingDir);
    let rustScanError: unknown;

    if (isCoreAvailable()) {
        try {
            const scanResult = await scanProject(workingDir, {
                includeContentHashes: true,
                exclude: getManagedSkillBundleRoots(workingDir),
            });
            return {
                app: {
                    name: path.basename(workingDir),
                    rootPath: workingDir,
                },
                tree: convertScanNodesToTreeNodes(scanResult.tree, statusMap),
                complete: scanResult.complete,
                issues: scanResult.issues,
            };
        } catch (error) {
            // Gracefully fall back to JavaScript implementation
            rustScanError = error;
        }
    }

    return buildTreeWithJsFallback(workingDir, statusMap, rustScanError);
};
