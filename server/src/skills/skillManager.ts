import fs from "node:fs";
import path from "node:path";
import { cleanupLegacySkillRuntime } from "./legacyArtifactCleanup";
import { getDefaultLocalRuntimeDir, type LocalRuntimeDescriptorFile } from "./localApiSecurity";
import {
  assertSafeSkillTargetHierarchy,
  detectActiveRuntimeProjectId,
  detectActiveRuntimePort,
  generateSkillBundle,
  inspectSkillDirectory,
  readExistingSkillMetadata,
  validateSkillProjectBindingId,
} from "./skillGenerator";
import {
  CLIENT_RELATIVE_SKILL_DIRS,
  SKILL_NAME,
  SKILL_SCHEMA_VERSION,
  SKILL_TEMPLATE_VERSION,
  SUPPORTED_SKILL_CLIENTS,
  type SupportedSkillClient,
} from "./skillTypes";

export type SkillClientTargetArg = SupportedSkillClient | "all";

export function parseSkillClientTarget(raw: string): SupportedSkillClient[] {
  const norm = raw.trim().toLowerCase();
  if (norm === "all") {
    return [...SUPPORTED_SKILL_CLIENTS];
  }
  if ((SUPPORTED_SKILL_CLIENTS as readonly string[]).includes(norm)) {
    return [norm as SupportedSkillClient];
  }
  throw new Error(
    `Unsupported client '${raw}'. Expected one of: ${SUPPORTED_SKILL_CLIENTS.join(", ")}, all.`
  );
}

export function getClientSkillDir(projectRoot: string, client: SupportedSkillClient): string {
  return path.join(path.resolve(projectRoot), CLIENT_RELATIVE_SKILL_DIRS[client]);
}

export function getDefaultGeneratedBundleDir(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), ".codetraxis", "skills", SKILL_NAME);
}

function retireLegacyRuntime(projectRoot: string): void {
  // Preserve the runtime while any installed wrapper still needs it, including custom edits.
  try {
    const hasLegacyWrapper = SUPPORTED_SKILL_CLIENTS.some(client =>
      fs.lstatSync(path.join(getClientSkillDir(projectRoot, client), "scripts", "offline.mjs"), { throwIfNoEntry: false })
    );
    if (!hasLegacyWrapper) cleanupLegacySkillRuntime(projectRoot);
  } catch {
    // An unreadable legacy location is left intact.
  }
}

export interface InstallSkillResult {
  client: SupportedSkillClient;
  targetDir: string;
  skillVersion: string;
  projectId: string | null;
  dryRun: boolean;
  writtenFiles: string[];
  verification?: SkillInstallVerification;
}

export interface SkillInstallVerification {
  discoverable: boolean;
  skillMdValid: boolean;
  projectBound: boolean;
  endpointPresent: boolean;
  issues: string[];
}

export function verifySkillDirectoryInstall(targetDir: string): SkillInstallVerification {
  const issues: string[] = [];
  const skillMdPath = path.join(targetDir, "SKILL.md");
  let skillMdValid = false;

  if (fs.existsSync(skillMdPath)) {
    const content = fs.readFileSync(skillMdPath, "utf8");
    if (content.startsWith("---\n") && content.includes(`name: ${SKILL_NAME}`)) {
      skillMdValid = true;
    } else {
      issues.push("SKILL.md is missing valid YAML frontmatter name.");
    }
  } else {
    issues.push("SKILL.md is missing.");
  }

  const meta = readExistingSkillMetadata(targetDir);
  const inspection = inspectSkillDirectory(targetDir);
  const projectBound = Boolean(meta?.projectId);
  const endpointPresent = Boolean(meta?.connection?.port);
  const complete = ["SKILL.md", "references/rest-api.md"].every(file => inspection.unmodifiedManagedFiles.includes(file));
  if (!complete) issues.push("Managed REST Skill files are missing or modified.");
  if (!projectBound) issues.push("No project binding is present.");
  if (!endpointPresent) issues.push("Supply the local REST address through the host.");
  return { discoverable: skillMdValid && complete, skillMdValid, projectBound, endpointPresent, issues };
}

export function installSkillForClients(options: {
  projectRoot: string;
  client: SkillClientTargetArg | SupportedSkillClient[];
  projectId?: string | null;
  force?: boolean;
  dryRun?: boolean;
  runtimeDir?: string;
  connectionPort?: number;
  localNavigation?: boolean;
}): InstallSkillResult[] {
  const projectRoot = path.resolve(options.projectRoot);
  const clients = Array.isArray(options.client)
    ? Array.from(new Set(options.client))
    : parseSkillClientTarget(options.client);
  const results: InstallSkillResult[] = [];

  const resolvedProjectId =
    options.projectId !== undefined
      ? validateSkillProjectBindingId(options.projectId)
      : undefined;

  // Validate all targets strictly (symlinks, traversal, conflicts) before mutating any directory
  for (const client of clients) {
    const targetDir = getClientSkillDir(projectRoot, client);
    assertSafeSkillTargetHierarchy(projectRoot, targetDir);
    const inspection = inspectSkillDirectory(targetDir);
    if (inspection.symlinkEntries.length > 0) {
      throw new Error(
        `Security: Refusing to install into '${targetDir}' because it contains symbolic links (${inspection.symlinkEntries.join(", ")}).`
      );
    }
    if (inspection.exists && !inspection.isOwnedByCodeTraxis && !options.force) {
      throw new Error(
        `Refusing to overwrite existing custom Skill at '${targetDir}'. Pass --force to replace.`
      );
    }
    if (inspection.modifiedManagedFiles.length > 0 && inspection.isOwnedByCodeTraxis && !options.force) {
      throw new Error(
        `Refusing to overwrite user-modified files in '${targetDir}' (${inspection.modifiedManagedFiles.join(", ")}). Pass --force to replace.`
      );
    }
  }

  // Group clients by targetDir so shared directories (e.g. codex + antigravity -> .agents/skills/codetraxis) install cleanly without duplicate writes
  const clientsByDir = new Map<string, SupportedSkillClient[]>();
  for (const client of clients) {
    const dir = getClientSkillDir(projectRoot, client);
    const list = clientsByDir.get(dir) ?? [];
    list.push(client);
    clientsByDir.set(dir, list);
  }

  const generatedByDir = new Map<
    string,
    { gen: ReturnType<typeof generateSkillBundle>; verification?: SkillInstallVerification }
  >();

  for (const client of clients) {
    const targetDir = getClientSkillDir(projectRoot, client);
    let cached = generatedByDir.get(targetDir);
    if (!cached) {
      const sharedClients = clientsByDir.get(targetDir) ?? [client];
      const gen = generateSkillBundle({
        outputDir: targetDir,
        projectRoot,
        clientId: sharedClients[0],
        installedForClients: sharedClients,
        projectId: resolvedProjectId,
        force: options.force,
        dryRun: options.dryRun,
        runtimeDir: options.runtimeDir,
        connectionPort: options.connectionPort,
        localNavigation: options.localNavigation,
      });
      const verification = options.dryRun ? undefined : verifySkillDirectoryInstall(targetDir);
      cached = { gen, verification };
      generatedByDir.set(targetDir, cached);
    }

    results.push({
      client,
      targetDir,
      skillVersion: cached.gen.skillVersion,
      projectId: cached.gen.projectId,
      dryRun: cached.gen.dryRun,
      writtenFiles: cached.gen.writtenFiles,
      ...(cached.verification ? { verification: cached.verification } : {}),
    });
  }

  if (!options.dryRun) retireLegacyRuntime(projectRoot);
  return results;
}

function getMetadataReferencedClients(
  meta: ReturnType<typeof readExistingSkillMetadata>,
  fallbackClient: SupportedSkillClient
): SupportedSkillClient[] {
  if (!meta) return [];
  if (!Array.isArray(meta.installedForClients) || meta.installedForClients.length === 0) {
    return [fallbackClient];
  }
  const valid = meta.installedForClients.filter((c): c is SupportedSkillClient =>
    (SUPPORTED_SKILL_CLIENTS as readonly string[]).includes(c)
  );
  return Array.from(new Set(valid));
}

function isClientInstalledWithMetadata(
  client: SupportedSkillClient,
  meta: ReturnType<typeof readExistingSkillMetadata>
): boolean {
  if (!meta) return false;
  if (!Array.isArray(meta.installedForClients) || meta.installedForClients.length === 0) {
    return true;
  }
  return meta.installedForClients.includes(client);
}

export function updateInstalledSkills(options: {
  projectRoot: string;
  client?: SkillClientTargetArg;
  projectId?: string | null;
  force?: boolean;
  dryRun?: boolean;
  runtimeDir?: string;
}): Array<InstallSkillResult & { action: "updated" | "up_to_date" }> {
  const projectRoot = path.resolve(options.projectRoot);
  const targetClients = options.client
    ? parseSkillClientTarget(options.client)
    : SUPPORTED_SKILL_CLIENTS.filter((c) => {
        const dir = getClientSkillDir(projectRoot, c);
        if (!fs.existsSync(dir)) return false;
        const meta = readExistingSkillMetadata(dir);
        return isClientInstalledWithMetadata(c, meta);
      });

  if (targetClients.length === 0) {
    throw new Error(
      `No installed CodeTraxis Skills found under '${projectRoot}'. Run 'codetraxis skill install --client <codex|claude|cursor|kiro|antigravity|all>' first.`
    );
  }

  const out: Array<InstallSkillResult & { action: "updated" | "up_to_date" }> = [];
  const handledDirs = new Map<string, InstallSkillResult & { action: "updated" | "up_to_date" }>();

  for (const client of targetClients) {
    const targetDir = getClientSkillDir(projectRoot, client);
    assertSafeSkillTargetHierarchy(projectRoot, targetDir);

    const cached = handledDirs.get(targetDir);
    if (cached) {
      out.push({ ...cached, client });
      continue;
    }

    const meta = readExistingSkillMetadata(targetDir);
    const liveProjectId = detectActiveRuntimeProjectId(options.runtimeDir, projectRoot);
    const projectIdToBind =
      options.projectId !== undefined
        ? options.projectId
        : liveProjectId ?? meta?.projectId ?? undefined;

    const inspection = inspectSkillDirectory(targetDir);
    const livePort = detectActiveRuntimePort(options.runtimeDir, projectRoot, projectIdToBind ?? null);
    const alreadyCurrent =
      meta &&
      meta.skillVersion === SKILL_TEMPLATE_VERSION &&
      meta.skillSchemaVersion === SKILL_SCHEMA_VERSION &&
      options.projectId === undefined &&
      (!liveProjectId || meta.projectId === liveProjectId) &&
      (!livePort || meta.connection?.port === livePort) &&
      !options.force &&
      inspection.modifiedManagedFiles.length === 0;

    if (alreadyCurrent) {
      const entry: InstallSkillResult & { action: "updated" | "up_to_date" } = {
        client,
        targetDir,
        skillVersion: meta.skillVersion,
        projectId: meta.projectId,
        dryRun: Boolean(options.dryRun),
        writtenFiles: [],
        action: "up_to_date",
      };
      handledDirs.set(targetDir, entry);
      out.push(entry);
      continue;
    }

    const existingOwners = getMetadataReferencedClients(meta, client);
    const clientsToKeep = Array.from(new Set([...existingOwners, client]));
    const installedList = installSkillForClients({
      projectRoot,
      client: clientsToKeep,
      projectId: projectIdToBind,
      force: options.force,
      dryRun: options.dryRun,
      runtimeDir: options.runtimeDir,
    });
    const matched = installedList.find((r) => r.client === client) ?? installedList[0]!;
    const entry = { ...matched, action: "updated" as const };
    handledDirs.set(targetDir, entry);
    out.push(entry);
  }

  return out;
}

export interface UninstallSkillResult {
  client: SupportedSkillClient;
  targetDir: string;
  action: "uninstalled" | "dereferenced" | "absent";
  remainingClients: SupportedSkillClient[];
  removedFiles: string[];
  preservedCustomFiles: string[];
  modifiedFilesDetected: string[];
  preservedModifiedFiles: string[];
  requiresConfirmation?: boolean;
  dryRun: boolean;
}

function removeDirIfEmpty(dir: string): void {
  try {
    if (fs.existsSync(dir)) {
      const lstat = fs.lstatSync(dir);
      if (!lstat.isSymbolicLink() && lstat.isDirectory() && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    }
  } catch {
    // ignore
  }
}

export function uninstallSkillForClients(options: {
  projectRoot: string;
  client: SkillClientTargetArg | SupportedSkillClient[];
  force?: boolean;
  preserveModified?: boolean;
  dryRun?: boolean;
}): UninstallSkillResult[] {
  const projectRoot = path.resolve(options.projectRoot);
  const clients = Array.isArray(options.client)
    ? Array.from(new Set(options.client))
    : parseSkillClientTarget(options.client);
  const results: UninstallSkillResult[] = [];

  for (const client of clients) {
    const targetDir = getClientSkillDir(projectRoot, client);
    assertSafeSkillTargetHierarchy(projectRoot, targetDir);

    if (!fs.existsSync(targetDir)) {
      results.push({
        client,
        targetDir,
        action: "absent",
        remainingClients: [],
        removedFiles: [],
        preservedCustomFiles: [],
        modifiedFilesDetected: [],
        preservedModifiedFiles: [],
        dryRun: Boolean(options.dryRun),
      });
      continue;
    }

    const meta = readExistingSkillMetadata(targetDir);
    if (!meta) {
      throw new Error(
        `Refusing to uninstall '${targetDir}': not managed by CodeTraxis (missing codetraxis-managed-skill metadata). Remove manually if intended.`
      );
    }

    const inspection = inspectSkillDirectory(targetDir);
    if (inspection.symlinkEntries.length > 0) {
      throw new Error(
        `Security: Refusing to delete files inside '${targetDir}' containing symbolic links (${inspection.symlinkEntries.join(", ")}).`
      );
    }

    const currentClients = getMetadataReferencedClients(meta, client);
    if (!currentClients.includes(client)) {
      results.push({
        client,
        targetDir,
        action: "absent",
        remainingClients: currentClients,
        removedFiles: [],
        preservedCustomFiles: inspection.customFiles,
        modifiedFilesDetected: inspection.modifiedManagedFiles,
        preservedModifiedFiles: [],
        dryRun: Boolean(options.dryRun),
      });
      continue;
    }

    const remainingClients = currentClients.filter((c) => c !== client);

    // Reference-counted shared directory protection: if another client (e.g. antigravity vs codex)
    // still requires .agents/skills/codetraxis, ONLY remove this client's ownership reference!
    if (remainingClients.length > 0) {
      if (!options.dryRun) {
        const metaPath = path.join(targetDir, "metadata.json");
        if (fs.lstatSync(metaPath).isSymbolicLink()) {
          throw new Error(`Security: Refusing to modify symbolic link '${metaPath}'.`);
        }
        const nextMeta = {
          ...meta,
          clientId: remainingClients[0],
          installedForClients: remainingClients,
        };
        fs.writeFileSync(metaPath, JSON.stringify(nextMeta, null, 2) + "\n", "utf8");
      }

      results.push({
        client,
        targetDir,
        action: "dereferenced",
        remainingClients,
        removedFiles: [],
        preservedCustomFiles: inspection.customFiles,
        modifiedFilesDetected: inspection.modifiedManagedFiles,
        preservedModifiedFiles: [],
        dryRun: Boolean(options.dryRun),
      });
      continue;
    }

    const modifiedSet = new Set(inspection.modifiedManagedFiles);
    if (modifiedSet.size > 0 && !options.force && !options.preserveModified) {
      throw new Error(
        `Refusing to silently delete user-modified Skill files at '${targetDir}': ${inspection.modifiedManagedFiles.join(", ")}. Confirm removal (--force) or preserve modified files.`
      );
    }

    const managedRelPaths = new Set([
      ...(meta.managedFiles ?? []).map((m) => m.relativePath),
      "metadata.json",
    ]);

    const removedFiles: string[] = [];
    const preservedModifiedFiles: string[] = [];

    for (const rel of managedRelPaths) {
      if (modifiedSet.has(rel) && (rel.startsWith("scripts/") || (options.preserveModified && !options.force))) {
        preservedModifiedFiles.push(rel);
        continue;
      }
      const fullPath = path.resolve(targetDir, rel);
      const targetWithSep = targetDir.endsWith(path.sep) ? targetDir : `${targetDir}${path.sep}`;
      if (!fullPath.startsWith(targetWithSep)) {
        throw new Error(`Security: Refusing path outside Skill directory: '${fullPath}'`);
      }
      if (fs.existsSync(fullPath)) {
        if (fs.lstatSync(fullPath).isSymbolicLink()) {
          throw new Error(`Security: Refusing to delete symlink '${fullPath}'.`);
        }
        removedFiles.push(fullPath);
        if (!options.dryRun) {
          fs.unlinkSync(fullPath);
        }
      }
    }

    // Never remove shared parent dirs like .agents/skills or .claude/skills — only empty leaf subdirectories inside our own skill folder!
    if (!options.dryRun) {
      removeDirIfEmpty(path.join(targetDir, "scripts", "commands"));
      removeDirIfEmpty(path.join(targetDir, "scripts"));
      removeDirIfEmpty(path.join(targetDir, "references"));
      removeDirIfEmpty(targetDir);
    }

    results.push({
      client,
      targetDir,
      action: "uninstalled",
      remainingClients: [],
      removedFiles,
      preservedCustomFiles: inspection.customFiles,
      modifiedFilesDetected: inspection.modifiedManagedFiles,
      preservedModifiedFiles,
      dryRun: Boolean(options.dryRun),
    });
  }

  if (!options.dryRun) retireLegacyRuntime(projectRoot);
  return results;
}

export async function getSkillStatusReport(options: {
  projectRoot: string;
  runtimeDir?: string;
}) {
  const projectRoot = path.resolve(options.projectRoot);
  const generatedDir = getDefaultGeneratedBundleDir(projectRoot);
  const generatedMeta = readExistingSkillMetadata(generatedDir);

  const clientInstallations = SUPPORTED_SKILL_CLIENTS.map((client) => {
    const dir = getClientSkillDir(projectRoot, client);
    const parentClientDir = path.dirname(path.dirname(dir));
    const parentDetected = fs.existsSync(parentClientDir);
    const exists = fs.existsSync(dir);
    const meta = readExistingSkillMetadata(dir);
    const installed = Boolean(exists && isClientInstalledWithMetadata(client, meta));
    const inspection = exists ? inspectSkillDirectory(dir) : null;
    const verification = installed ? verifySkillDirectoryInstall(dir) : null;
    return {
      client,
      relativeDirectory: CLIENT_RELATIVE_SKILL_DIRS[client],
      directory: dir,
      parentDetected,
      installed,
      sharedWith: meta?.installedForClients ?? [],
      customConflict: Boolean(exists && !meta && fs.readdirSync(dir).length > 0),
      modifiedFiles: inspection?.modifiedManagedFiles ?? [],
      customFiles: inspection?.customFiles ?? [],
      skillVersion: meta?.skillVersion ?? null,
      skillSchemaVersion: meta?.skillSchemaVersion ?? null,
      projectId: meta?.projectId ?? null,
      verified: verification?.discoverable ?? false,
      needsUpdate: Boolean(
        installed &&
          meta &&
          (meta.skillVersion !== SKILL_TEMPLATE_VERSION ||
            meta.skillSchemaVersion !== SKILL_SCHEMA_VERSION)
      ),
    };
  });

  const rDir = options.runtimeDir ?? getDefaultLocalRuntimeDir();
  const activePath = path.join(rDir, "local-api-active.json");
  let runtime: Record<string, unknown> = {
    active: false,
    reachable: false,
    port: null,
    expired: false,
    projectIds: [] as string[],
    projectStatus: null,
  };

  if (fs.existsSync(activePath)) {
    try {
      const desc = JSON.parse(fs.readFileSync(activePath, "utf8")) as LocalRuntimeDescriptorFile;
      const expired = typeof desc.expiresAtMs === "number" && Date.now() > desc.expiresAtMs;
      let reachable = false;
      let projectStatus: unknown = null;

      if (!expired && desc.baseUrl && desc.token) {
        try {
          const resp = await fetch(`${desc.baseUrl}/status`, {
            headers: {
              Authorization: `Bearer ${desc.token}`,
              "X-CodeTraxis-Client": "codetraxis-cli",
            },
            signal: AbortSignal.timeout(2000),
          });
          if (resp.ok) {
            reachable = true;
            projectStatus = await resp.json();
          }
        } catch {
          reachable = false;
        }
      }

      runtime = {
        active: !expired,
        reachable,
        port: desc.port ?? null,
        expired,
        projectIds: desc.projectIds ?? [],
        projectStatus,
      };
    } catch {
      // ignore invalid active runtime descriptor
    }
  }

  return {
    skillName: SKILL_NAME,
    templateVersion: SKILL_TEMPLATE_VERSION,
    schemaVersion: SKILL_SCHEMA_VERSION,
    projectRoot,
    generatedBundle: {
      directory: generatedDir,
      present: Boolean(generatedMeta),
      skillVersion: generatedMeta?.skillVersion ?? null,
      projectId: generatedMeta?.projectId ?? null,
    },
    clients: clientInstallations,
    runtime,
  };
}
