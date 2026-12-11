import fs from "node:fs";
import path from "node:path";
import { CLIENT_RELATIVE_SKILL_DIRS, SKILL_NAME } from "./skillTypes";

export const CODETRAXIS_OWNERSHIP_MARKER = "codetraxis-managed-skill";

const MANAGED_SKILL_ROOTS = Array.from(
  new Set(Object.values(CLIENT_RELATIVE_SKILL_DIRS).map((value) => value.replace(/\\/g, "/")))
).sort();

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function isRegularContainedFile(projectRoot: string, relativePath: string): boolean {
  const root = path.resolve(projectRoot);
  const candidate = path.resolve(root, ...relativePath.split("/"));
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;

  let cursor = root;
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) return false;
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) return false;
  }
  return fs.lstatSync(candidate).isFile();
}

/** Exact project-relative roots that the installer is allowed to own. */
export function getManagedSkillCandidateRoots(): readonly string[] {
  return MANAGED_SKILL_ROOTS;
}

/**
 * A bundle is managed only at an installer-defined root with a regular,
 * non-symlinked ownership document. No per-file hashes are needed for indexing.
 */
export function isManagedSkillBundleRoot(projectRoot: string, relativeRoot: string): boolean {
  const normalizedRoot = normalizeRelativePath(relativeRoot);
  if (!MANAGED_SKILL_ROOTS.includes(normalizedRoot)) return false;
  const metadataRel = `${normalizedRoot}/metadata.json`;
  if (!isRegularContainedFile(projectRoot, metadataRel)) return false;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(projectRoot, ...metadataRel.split("/")), "utf8")
    ) as { ownershipMarker?: unknown; skillName?: unknown };
    return (
      parsed.ownershipMarker === CODETRAXIS_OWNERSHIP_MARKER &&
      (parsed.skillName === undefined || parsed.skillName === SKILL_NAME)
    );
  } catch {
    return false;
  }
}

export function getManagedSkillBundleRoots(projectRoot: string): string[] {
  return MANAGED_SKILL_ROOTS.filter((root) => isManagedSkillBundleRoot(projectRoot, root));
}

export function findManagedSkillBundleRoot(
  projectRoot: string,
  relativePath: string
): string | null {
  const normalized = normalizeRelativePath(relativePath);
  for (const root of MANAGED_SKILL_ROOTS) {
    if (
      (normalized === root || normalized.startsWith(`${root}/`)) &&
      isManagedSkillBundleRoot(projectRoot, root)
    ) {
      return root;
    }
  }
  return null;
}

export function findManagedSkillCandidateRoot(relativePath: string): string | null {
  const normalized = normalizeRelativePath(relativePath);
  return (
    MANAGED_SKILL_ROOTS.find(
      (root) => normalized === root || normalized.startsWith(`${root}/`)
    ) ?? null
  );
}

export function isManagedSkillMetadataPath(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  return MANAGED_SKILL_ROOTS.some((root) => normalized === `${root}/metadata.json`);
}
