import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDefaultLocalRuntimeDir, type LocalRuntimeDescriptorFile } from "./localApiSecurity";
import {
  buildStaticSkillTemplateFiles,
  type SkillMetadataDocument,
} from "./skillTemplates";
import {
  SKILL_NAME,
  SKILL_SCHEMA_VERSION,
  SKILL_TEMPLATE_VERSION,
  SUPPORTED_SKILL_CLIENTS,
} from "./skillTypes";
import { CODETRAXIS_OWNERSHIP_MARKER } from "./managedSkillBundles";

export { CODETRAXIS_OWNERSHIP_MARKER } from "./managedSkillBundles";

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function readCodeTraxisPackageVersion(): string {
  try {
    const candidates = [
      path.resolve(__dirname, "../../../package.json"),
      path.resolve(__dirname, "../../../../package.json"),
    ];
    for (const pkgPath of candidates) {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    }
  } catch {
    // ignore package read errors
  }
  return "1.0.6";
}

export function detectActiveRuntimeProjectId(
  runtimeDir?: string,
  projectRoot?: string
): string | null {
  try {
    const dir = runtimeDir ?? getDefaultLocalRuntimeDir();
    if (!fs.existsSync(dir)) return null;

    const candidateFiles: string[] = [];
    const activePath = path.join(dir, "local-api-active.json");
    if (fs.existsSync(activePath)) {
      candidateFiles.push(activePath);
    }
    for (const name of fs.readdirSync(dir).sort()) {
      if (/^local-api-runtime-\d+\.json$/.test(name)) {
        candidateFiles.push(path.join(dir, name));
      }
    }

    const canonicalTarget = projectRoot
      ? (fs.existsSync(path.resolve(projectRoot))
          ? fs.realpathSync(path.resolve(projectRoot))
          : path.resolve(projectRoot))
      : null;

    const fallbackSingleIds: string[] = [];
    for (const filePath of candidateFiles) {
      try {
        if (fs.lstatSync(filePath).isSymbolicLink()) continue;
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<LocalRuntimeDescriptorFile>;
        if (typeof raw.expiresAtMs === "number" && Date.now() > raw.expiresAtMs) {
          continue;
        }
        if (canonicalTarget && Array.isArray(raw.projects) && raw.projects.length > 0) {
          for (const proj of raw.projects) {
            if (!proj?.canonicalRoot || !proj?.projectId) continue;
            const projCanonical = fs.existsSync(proj.canonicalRoot)
              ? fs.realpathSync(proj.canonicalRoot)
              : path.resolve(proj.canonicalRoot);
            if (projCanonical === canonicalTarget) {
              return proj.projectId;
            }
          }
          // When projects metadata is present on this descriptor and didn't match, never bind an unrelated project's ID
          continue;
        }
        if (Array.isArray(raw.projectIds) && raw.projectIds.length === 1 && raw.projectIds[0]) {
          fallbackSingleIds.push(raw.projectIds[0]);
        }
      } catch {
        // ignore invalid descriptor entry
      }
    }

    if (!canonicalTarget && fallbackSingleIds.length > 0) {
      return fallbackSingleIds[0]!;
    }
    // Only use single-ID fallback without projects[] when no projectRoot mismatch occurred
    const uniqueFallbacks = Array.from(new Set(fallbackSingleIds));
    if (canonicalTarget && uniqueFallbacks.length === 1) {
      // Check whether ANY valid descriptor had explicit projects[] that rejected canonicalTarget
      const anyExplicitRoots = candidateFiles.some((fp) => {
        try {
          if (fs.lstatSync(fp).isSymbolicLink()) return false;
          const r = JSON.parse(fs.readFileSync(fp, "utf8")) as Partial<LocalRuntimeDescriptorFile>;
          return Array.isArray(r.projects) && r.projects.length > 0;
        } catch {
          return false;
        }
      });
      if (!anyExplicitRoots) {
        return uniqueFallbacks[0]!;
      }
    }
  } catch {
    // ignore runtime file read issues
  }
  return null;
}

export function detectActiveRuntimePort(
  runtimeDir?: string,
  projectRoot?: string,
  projectId?: string | null
): number | undefined {
  try {
    const dir = runtimeDir ?? getDefaultLocalRuntimeDir();
    if (!fs.existsSync(dir)) return undefined;
    const canonicalTarget = projectRoot
      ? (fs.existsSync(path.resolve(projectRoot))
          ? fs.realpathSync(path.resolve(projectRoot))
          : path.resolve(projectRoot))
      : null;
    const files = fs.readdirSync(dir)
      .filter((name) => /^local-api-runtime-\d+\.json$/.test(name))
      .sort();
    for (const name of files) {
      const filePath = path.join(dir, name);
      if (fs.lstatSync(filePath).isSymbolicLink()) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<LocalRuntimeDescriptorFile>;
      if (typeof raw.expiresAtMs === "number" && Date.now() > raw.expiresAtMs) continue;
      if (!Number.isInteger(raw.port) || Number(raw.port) < 1 || Number(raw.port) > 65_535) continue;
      const projects = Array.isArray(raw.projects) ? raw.projects : [];
      const matches = projects.some((project) => {
        if (projectId && project.projectId !== projectId) return false;
        if (!canonicalTarget) return true;
        if (!project.canonicalRoot) return false;
        const canonicalProject = fs.existsSync(project.canonicalRoot)
          ? fs.realpathSync(project.canonicalRoot)
          : path.resolve(project.canonicalRoot);
        return canonicalProject === canonicalTarget;
      });
      if (matches || (projects.length === 0 && projectId && raw.projectIds?.includes(projectId))) {
        return Number(raw.port);
      }
    }
  } catch {
    // Runtime metadata is optional at generation time. Never embed credentials or fail installation.
  }
  return undefined;
}

export function validateSkillProjectBindingId(projectId?: string | null): string | null {
  if (projectId === undefined || projectId === null || projectId === "") return null;
  const trimmed = projectId.trim();
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(
      `Invalid projectId '${projectId}': must be alphanumeric/dot/underscore/hyphen without path separators.`
    );
  }
  return trimmed;
}

/**
 * Ensures target skill directory and every existing ancestor/descendant inside `projectRoot`
 * stays strictly within `projectRoot` and contains no symbolic links that escape.
 */
export function assertSafeSkillTargetHierarchy(projectRoot: string, targetDir: string): void {
  const absRoot = path.resolve(projectRoot);
  const absTarget = path.resolve(targetDir);
  const canonicalRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;

  // Check relative containment cleanly before inspecting disk
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Security: Target Skill directory '${targetDir}' escapes project root '${projectRoot}'.`
    );
  }

  // Walk every segment from root to targetDir and reject any symlinks or escaping realpaths
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = absRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor)) {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        throw new Error(`Security: Refusing to traverse symbolic link at '${cursor}'.`);
      }
      const realCursor = fs.realpathSync(cursor);
      const rootWithSep = canonicalRoot.endsWith(path.sep)
        ? canonicalRoot
        : `${canonicalRoot}${path.sep}`;
      if (!realCursor.startsWith(rootWithSep)) {
        throw new Error(
          `Security: Resolved Skill path '${realCursor}' escapes project root '${canonicalRoot}'.`
        );
      }
    }
  }
}

function validateManifestRelativePath(relPath: string): void {
  if (!relPath || typeof relPath !== "string" || /[\0\r\n]/.test(relPath)) {
    throw new Error(`Invalid manifest relative path: '${String(relPath)}'`);
  }
  const unified = relPath.replace(/\\/g, "/");
  if (
    unified.startsWith("/") ||
    unified.split("/").some((seg) => seg === "..") ||
    /^[A-Za-z]:/.test(unified)
  ) {
    throw new Error(`Security: Path traversal in Skill manifest entry '${relPath}'.`);
  }
}

export function readExistingSkillMetadata(targetDir: string): SkillMetadataDocument | null {
  const metaPath = path.join(targetDir, "metadata.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const lstat = fs.lstatSync(metaPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<SkillMetadataDocument>;
    if (parsed.ownershipMarker === CODETRAXIS_OWNERSHIP_MARKER) {
      return parsed as SkillMetadataDocument;
    }
    return null;
  } catch {
    return null;
  }
}

export function inspectSkillDirectory(targetDir: string): {
  exists: boolean;
  isOwnedByCodeTraxis: boolean;
  conflictingFiles: string[];
  modifiedManagedFiles: string[];
  unmodifiedManagedFiles: string[];
  customFiles: string[];
  symlinkEntries: string[];
} {
  if (!fs.existsSync(targetDir)) {
    return {
      exists: false,
      isOwnedByCodeTraxis: false,
      conflictingFiles: [],
      modifiedManagedFiles: [],
      unmodifiedManagedFiles: [],
      customFiles: [],
      symlinkEntries: [],
    };
  }

  const lstatDir = fs.lstatSync(targetDir);
  if (lstatDir.isSymbolicLink() || !lstatDir.isDirectory()) {
    return {
      exists: true,
      isOwnedByCodeTraxis: false,
      conflictingFiles: [path.basename(targetDir)],
      modifiedManagedFiles: [],
      unmodifiedManagedFiles: [],
      customFiles: [],
      symlinkEntries: lstatDir.isSymbolicLink() ? [targetDir] : [],
    };
  }

  const topEntries = fs.readdirSync(targetDir);
  if (topEntries.length === 0) {
    return {
      exists: true,
      isOwnedByCodeTraxis: true,
      conflictingFiles: [],
      modifiedManagedFiles: [],
      unmodifiedManagedFiles: [],
      customFiles: [],
      symlinkEntries: [],
    };
  }

  const collectSymlinksOnly = (dir: string, relPrefix = "", symlinks: string[] = []): string[] => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(rel);
      } else if (entry.isDirectory()) {
        collectSymlinksOnly(full, rel, symlinks);
      }
    }
    return symlinks;
  };

  const existingMeta = readExistingSkillMetadata(targetDir);
  if (!existingMeta) {
    const symlinkEntries = collectSymlinksOnly(targetDir);
    return {
      exists: true,
      isOwnedByCodeTraxis: false,
      conflictingFiles: topEntries,
      modifiedManagedFiles: [],
      unmodifiedManagedFiles: [],
      customFiles: topEntries,
      symlinkEntries,
    };
  }

  const trackedByRel = new Map<string, string>();
  for (const item of existingMeta.managedFiles ?? []) {
    validateManifestRelativePath(item.relativePath);
    trackedByRel.set(item.relativePath, item.sha256);
  }

  const modifiedManagedFiles: string[] = [];
  const unmodifiedManagedFiles: string[] = [];
  const customFiles: string[] = [];
  const symlinkEntries: string[] = [];

  const scanFiles = (dir: string, relPrefix = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinkEntries.push(rel);
        customFiles.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        scanFiles(full, rel);
      } else if (entry.isFile()) {
        if (rel === "metadata.json") continue;
        const expectedHash = trackedByRel.get(rel);
        if (expectedHash) {
          const actualHash = sha256Hex(fs.readFileSync(full));
          if (actualHash !== expectedHash) {
            modifiedManagedFiles.push(rel);
          } else {
            unmodifiedManagedFiles.push(rel);
          }
        } else {
          customFiles.push(rel);
        }
      }
    }
  };

  scanFiles(targetDir);

  return {
    exists: true,
    isOwnedByCodeTraxis: true,
    conflictingFiles: [...modifiedManagedFiles],
    modifiedManagedFiles,
    unmodifiedManagedFiles,
    customFiles,
    symlinkEntries,
  };
}

export function checkSkillDirectoryConflicts(targetDir: string): {
  exists: boolean;
  isOwnedByCodeTraxis: boolean;
  conflictingFiles: string[];
} {
  const inspection = inspectSkillDirectory(targetDir);
  return {
    exists: inspection.exists,
    isOwnedByCodeTraxis: inspection.isOwnedByCodeTraxis,
    conflictingFiles: inspection.conflictingFiles,
  };
}

export interface GenerateSkillBundleOptions {
  outputDir: string;
  projectRoot?: string;
  clientId?: string;
  installedForClients?: string[];
  projectId?: string | null;
  force?: boolean;
  dryRun?: boolean;
  runtimeDir?: string;
  connectionPort?: number;
  localNavigation?: boolean;
}

export interface GenerateSkillBundleResult {
  skillName: string;
  skillVersion: string;
  skillSchemaVersion: number;
  outputDir: string;
  projectId: string | null;
  dryRun: boolean;
  writtenFiles: string[];
}

export function generateSkillBundle(
  options: GenerateSkillBundleOptions
): GenerateSkillBundleResult {
  const outputDir = path.resolve(options.outputDir);
  if (path.basename(outputDir) !== SKILL_NAME) {
    throw new Error(
      `Skill directory basename must match skill name '${SKILL_NAME}', got '${path.basename(outputDir)}'.`
    );
  }
  if (options.projectRoot) {
    assertSafeSkillTargetHierarchy(options.projectRoot, outputDir);
  }

  const inspection = inspectSkillDirectory(outputDir);
  if (inspection.symlinkEntries.length > 0) {
    throw new Error(
      `Security: Refusing to operate inside Skill directory containing symbolic links (${inspection.symlinkEntries.join(", ")}).`
    );
  }
  if (inspection.exists && !inspection.isOwnedByCodeTraxis && !options.force) {
    throw new Error(
      `Conflict at '${outputDir}': directory contains non-CodeTraxis files (${inspection.conflictingFiles.join(", ")}). Pass --force to overwrite.`
    );
  }
  if (inspection.modifiedManagedFiles.length > 0 && inspection.isOwnedByCodeTraxis && !options.force) {
    throw new Error(
      `Conflict at '${outputDir}': user-modified files detected (${inspection.modifiedManagedFiles.join(", ")}). Pass --force to replace.`
    );
  }

  const resolvedProjectId =
    options.projectId !== undefined
      ? validateSkillProjectBindingId(options.projectId)
      : detectActiveRuntimeProjectId(options.runtimeDir, options.projectRoot);
  const connectionPort = options.connectionPort ?? detectActiveRuntimePort(
    options.runtimeDir,
    options.projectRoot,
    resolvedProjectId
  );

  const relInstallPath = options.projectRoot
    ? path.relative(path.resolve(options.projectRoot), outputDir).split(path.sep).join("/")
    : undefined;

  const existingMeta = readExistingSkillMetadata(outputDir);
  const localNavigation = options.localNavigation ?? existingMeta?.connection?.localNavigation ?? false;
  const staticFiles = buildStaticSkillTemplateFiles({ projectId: resolvedProjectId, port: connectionPort, localNavigation });
  const mergedClients = Array.from(
    new Set([
      ...(existingMeta?.installedForClients ?? []),
      ...(options.installedForClients ?? (options.clientId ? [options.clientId] : [])),
    ])
  );

  const managedFiles = staticFiles.map((file) => {
    validateManifestRelativePath(file.relativePath);
    return {
      relativePath: file.relativePath,
      sha256: sha256Hex(file.content),
      sizeBytes: Buffer.byteLength(file.content, "utf8"),
    };
  });

  const metadata: SkillMetadataDocument = {
    skillName: SKILL_NAME,
    skillVersion: SKILL_TEMPLATE_VERSION,
    skillSchemaVersion: SKILL_SCHEMA_VERSION,
    codetraxisVersion: readCodeTraxisPackageVersion(),
    ...(options.clientId ? { clientId: options.clientId } : {}),
    ...(mergedClients.length > 0 ? { installedForClients: mergedClients } : {}),
    ...(relInstallPath ? { installPath: relInstallPath } : {}),
    projectId: resolvedProjectId,
    ...(connectionPort ? { connection: { port: connectionPort, ...(localNavigation ? { localNavigation: true } : {}) } } : {}),
    generatedAt: new Date().toISOString(),
    supportedClients: [...SUPPORTED_SKILL_CLIENTS],
    ownershipMarker: CODETRAXIS_OWNERSHIP_MARKER,
    managedFiles,
  };

  const plannedPaths = [
    ...staticFiles.map((f) => path.join(outputDir, f.relativePath)),
    path.join(outputDir, "metadata.json"),
  ];

  if (!options.dryRun) {
    fs.mkdirSync(outputDir, { recursive: true });
    // Remove any obsolete unmodified managed files from prior versions cleanly
    if (existingMeta?.managedFiles?.length) {
      const nextManagedSet = new Set(staticFiles.map((f) => f.relativePath));
      const modifiedSet = new Set(inspection.modifiedManagedFiles);
      for (const oldItem of existingMeta.managedFiles) {
        if (!nextManagedSet.has(oldItem.relativePath) && !modifiedSet.has(oldItem.relativePath)) {
          validateManifestRelativePath(oldItem.relativePath);
          const oldPath = path.join(outputDir, oldItem.relativePath);
          if (fs.existsSync(oldPath) && !fs.lstatSync(oldPath).isSymbolicLink()) {
            try {
              fs.unlinkSync(oldPath);
            } catch {
              // ignore cleanup issues
            }
          }
        }
      }
    }
    for (const file of staticFiles) {
      const targetPath = path.join(outputDir, file.relativePath);
      if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
        throw new Error(`Security: Refusing to write through symbolic link '${targetPath}'.`);
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, file.content, "utf8");
    }
    const metaPath = path.join(outputDir, "metadata.json");
    if (fs.existsSync(metaPath) && fs.lstatSync(metaPath).isSymbolicLink()) {
      throw new Error(`Security: Refusing to write through symbolic link '${metaPath}'.`);
    }
    fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2) + "\n", "utf8");
  }

  return {
    skillName: SKILL_NAME,
    skillVersion: SKILL_TEMPLATE_VERSION,
    skillSchemaVersion: SKILL_SCHEMA_VERSION,
    outputDir,
    projectId: resolvedProjectId,
    dryRun: Boolean(options.dryRun),
    writtenFiles: plannedPaths,
  };
}
