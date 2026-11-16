import { execSync } from "node:child_process";
import type { GitStatus, GitStatusMap } from "../git/getGitStatus";
import { getGitStatusMap } from "../git/getGitStatus";
import type { ProjectTreeSnapshot } from "./projectTreeSnapshot";

export const FOLDER_STATUS_PRIORITY: GitStatus[] = [
  "conflicted",
  "deleted",
  "modified",
  "added",
  "renamed",
  "untracked",
];

const parseCode = (xy: string): GitStatus => {
  const x = xy[0];
  const y = xy[1];

  if (x === "?" && y === "?") return "untracked";
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"))
    return "conflicted";
  if (x === "R" || y === "R") return "renamed";
  if (x === "A") return "added";
  if (x === "D" || y === "D") return "deleted";
  if (x === "M" || y === "M") return "modified";

  return "clean";
};

/**
 * Retrieves Git status for specific paths using targeted pathspecs where supported.
 * Falls back to full git status for large batches or when targeted queries are unavailable.
 */
export function getGitStatusForPaths(rootDir: string, paths: string[]): GitStatusMap {
  if (paths.length === 0) {
    return {};
  }

  // For large bursts, a single full porcelain scan is faster than thousands of CLI arguments
  if (paths.length > 50) {
    return getGitStatusMap(rootDir);
  }

  try {
    const escapedPaths = paths.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(" ");
    const cmd = `git status --porcelain -u -- ${escapedPaths}`;
    const output = execSync(cmd, {
      cwd: rootDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    const map: GitStatusMap = {};

    output
      .split("\n")
      .filter(Boolean)
      .forEach((line) => {
        const xy = line.slice(0, 2);
        const rawPath = line.slice(3).trim();
        const filePath = rawPath.includes(" -> ")
          ? rawPath.split(" -> ")[1]
          : rawPath;

        const status = parseCode(xy);
        if (status !== "clean") {
          map[filePath.replace(/\\/g, "/")] = status;
        }
      });

    return map;
  } catch {
    // If targeted status fails (e.g. invalid git arguments), fall back to repository-wide map
    return getGitStatusMap(rootDir);
  }
}

/**
 * Computes the aggregated Git status for a folder from its immediate children.
 */
export function aggregateFolderStatus(
  childStatuses: (GitStatus | undefined)[]
): GitStatus | undefined {
  for (const priority of FOLDER_STATUS_PRIORITY) {
    if (childStatuses.includes(priority)) {
      return priority;
    }
  }
  return undefined;
}

/**
 * Recalculates aggregated Git status for ancestor folders of changed paths.
 * Updates the snapshot directly and returns all modified statuses for patch inclusion.
 */
export function recalculateAncestorStatuses(
  snapshot: ProjectTreeSnapshot,
  changedPaths: Iterable<string>
): Record<string, GitStatus | null> {
  const statusDiff: Record<string, GitStatus | null> = {};

  // Find all ancestor folder paths
  const ancestorFolders = new Set<string>();
  for (const p of changedPaths) {
    let current = p;
    while (true) {
      const lastSlash = current.lastIndexOf("/");
      if (lastSlash === -1) {
        break;
      }
      current = current.slice(0, lastSlash);
      ancestorFolders.add(current);
    }
  }

  // Sort ancestor folders by depth descending (deepest first so lower aggregates bubble up)
  const sortedAncestors = Array.from(ancestorFolders).sort((a, b) => {
    const depthA = a.split("/").length;
    const depthB = b.split("/").length;
    return depthB - depthA;
  });

  for (const folderPath of sortedAncestors) {
    const node = snapshot.getNode(folderPath);
    if (!node || node.type !== "folder") {
      continue;
    }

    const children = snapshot.getChildren(folderPath);
    const childStatuses = children.map((c) => c.gitStatus);
    const newAggregated = aggregateFolderStatus(childStatuses);

    if (node.gitStatus !== newAggregated) {
      node.gitStatus = newAggregated;
      statusDiff[folderPath] = newAggregated ?? null;
    }
  }

  return statusDiff;
}
