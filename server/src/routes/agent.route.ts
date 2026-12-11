import {WorkspaceMcp} from "../mcp/registration";
import { Router } from "express";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { findEntryFile, installAgent, removeAgent } from "../utils/agent/agentInstaller";
import { beginAgentTransaction, endAgentTransaction } from "../utils/watcher/watcherService";
import type { ProjectLifecycleController } from "../utils/indexer/projectLifecycle";
import type { UiOriginPolicy } from "../utils/security/uiOriginPolicy";
import {
  detectActiveRuntimeProjectId,
  getSkillStatusReport,
  inspectSkillDirectory,
  installSkillForClients,
  parseSkillClientTarget,
  SKILL_NAME,
  SUPPORTED_SKILL_CLIENTS,
  uninstallSkillForClients,
  type SkillClientTargetArg,
  type SupportedSkillClient,
  getClientSkillDir,
  enforceLocalApiHttpSecurity,
  isLoopbackPeer,
  type LocalApiSecurityConfig,
  type LocalNavigationAccess,
} from "../skills";

function parseRequestedSkillClients(rawClients: unknown): SupportedSkillClient[] {
  if (rawClients === "all") {
    return [...SUPPORTED_SKILL_CLIENTS];
  }
  if (typeof rawClients === "string") {
    return parseSkillClientTarget(rawClients as SkillClientTargetArg);
  }
  if (Array.isArray(rawClients) && rawClients.length > 0) {
    const out: SupportedSkillClient[] = [];
    for (const item of rawClients) {
      if (typeof item !== "string") {
        throw new Error("Skill client identifier must be a string.");
      }
      out.push(...parseSkillClientTarget(item));
    }
    return Array.from(new Set(out));
  }
  throw new Error(
    `Select at least one supported AI Agent (${SUPPORTED_SKILL_CLIENTS.join(", ")}).`
  );
}

export function createAgentRoutes(options?: {
  projectId?: string;
  runtimeDir?: string;
  lifecycle?: ProjectLifecycleController;
  localNavigation?: LocalNavigationAccess;
  securityConfig?: LocalApiSecurityConfig;
  originPolicy?: UiOriginPolicy;
  port?: number;
}): Router {
  const router = Router();
  const runtimeAgentProjectId =
    options?.projectId ??
    (process.env.CODETRAXIS_PROJECT_ID || crypto.randomBytes(8).toString("hex"));

  router.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || !options?.securityConfig) return next();
    if (!isLoopbackPeer(req) || !options.originPolicy?.validateLaunchOriginHeaders(req).allowed) {
      res.status(403).json({ success: false, error: "Agent management requires a trusted local dashboard request." });
      return;
    }
    if (enforceLocalApiHttpSecurity(req, res, options.securityConfig)) next();
  });

  const resolveSkillProjectId = (targetDir: string): string | null => {
    const resolvedDir = path.resolve(targetDir);
    const canonicalTarget = fsSync.existsSync(resolvedDir)
      ? fsSync.realpathSync(resolvedDir)
      : resolvedDir;

    if (options?.lifecycle) {
      const openMatch = options.lifecycle
        .listOpenProjects()
        .find((p) => p.canonicalRoot === canonicalTarget);
      if (openMatch?.projectId) {
        return openMatch.projectId;
      }
      const fromRuntime = detectActiveRuntimeProjectId(options?.runtimeDir, canonicalTarget);
      return fromRuntime ?? null;
    }

    return (
      detectActiveRuntimeProjectId(options?.runtimeDir, canonicalTarget) ??
      options?.projectId ??
      null
    );
  };

  function workspaceMcp(root:string, id:string | null) {
    if (!id || !options?.securityConfig || !options.localNavigation || !options.port) return;
    return new WorkspaceMcp(root, options.securityConfig.runtimeDir, id, options.localNavigation);
  }
  /**
   * GET /api/agent/integrations
   * Returns status of both independent components:
   *   1. Runtime Debug Agent (codetraxisAgent/)
   *   2. CodeTraxis AI Agent Skills (.agents/, .claude/, .cursor/, .kiro/)
   */
  router.get("/integrations", async (_req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();
    const entryFile = await findEntryFile(targetDir);
    let runtimeInstalled = false;
    if (entryFile) {
      try {
        const source = await fs.readFile(entryFile, "utf-8");
        runtimeInstalled = source.includes("./codetraxisAgent");
      } catch {
        runtimeInstalled = false;
      }
    }

    const skillReport = await getSkillStatusReport({
      projectRoot: targetDir,
      ...(options?.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
    });
    res.json({
      projectId: resolveSkillProjectId(targetDir) ?? runtimeAgentProjectId,
      runtimeAgentProjectId,
      mcp:workspaceMcp(targetDir,resolveSkillProjectId(targetDir))?.status(),
      skillName: SKILL_NAME,
      localNavigationEnabled: options?.localNavigation?.enabled(resolveSkillProjectId(targetDir) ?? "") ?? false,
      runtimeAgent: {
        installed: runtimeInstalled,
        entryFile: runtimeInstalled ? entryFile ?? undefined : undefined,
      },
      skills: skillReport,
    });
  });

  /**
   * POST /api/agent/skills/install
   * Installs or safely updates CodeTraxis Agent Skills independently of Runtime Agent.
   */
  router.post("/skills/install", async (req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const force = body.force === true;
    if (body.enableLocalNavigation !== undefined && typeof body.enableLocalNavigation !== "boolean") {
      res.status(400).json({ success: false, error: "enableLocalNavigation must be a boolean." });
      return;
    }
    let clients: SupportedSkillClient[];
    try {
      clients = parseRequestedSkillClients(body.clients);
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err instanceof Error ? err.message : "Invalid Skill client selection.",
      });
      return;
    }

    // Inspect modifications before mutating so user edits are surfaced clearly
    if (!force) {
      const conflicts: Array<{ client: SupportedSkillClient; files: string[]; customConflict: boolean }> = [];
      for (const client of clients) {
        const dir = getClientSkillDir(targetDir, client);
        const inspection = inspectSkillDirectory(dir);
        if (inspection.symlinkEntries.length > 0) {
          res.status(400).json({
            success: false,
            error: `Security: Refusing to follow symbolic links in '${dir}'.`,
          });
          return;
        }
        if (inspection.exists && !inspection.isOwnedByCodeTraxis) {
          conflicts.push({ client, files: inspection.conflictingFiles, customConflict: true });
        } else if (inspection.modifiedManagedFiles.length > 0) {
          conflicts.push({ client, files: inspection.modifiedManagedFiles, customConflict: false });
        }
      }
      if (conflicts.length > 0) {
        res.json({
          success: false,
          requiresConfirmation: true,
          conflicts,
          error: `User-modified or non-CodeTraxis files detected (${conflicts
            .map((c) => `${c.client}: ${c.files.join(", ")}`)
            .join("; ")}). Confirm overwrite to proceed.`,
        });
        return;
      }
    }

    try {
      const skillProjectId = resolveSkillProjectId(targetDir);
      if (!skillProjectId) {
        res.status(409).json({ success: false, error: "Open this project in CodeTraxis before connecting an AI Agent." });
        return;
      }
      const enable = body.enableLocalNavigation === true;
      if (enable && (!options?.securityConfig || !options.localNavigation || !options.port ||
          !options.lifecycle?.listOpenProjects().some(project => project.projectId === skillProjectId))) {
        res.status(409).json({ success: false, error: "Local navigation requires the authenticated dashboard and an open project." });
        return;
      }
      const mode = body.antigravityTransport;
      if (mode !== undefined && (!clients.includes("antigravity") || !["mcp","rest"].includes(String(mode)) ||
          (body.diagnostics !== undefined && typeof body.diagnostics !== "boolean"))) {
        throw Error("Invalid Antigravity connection options.");
      }
      const mcp = workspaceMcp(targetDir,skillProjectId);
      if (mode && (!mcp || !options?.lifecycle?.listOpenProjects().some(p=>p.projectId===skillProjectId))) {
        throw Error("Open this project in the local dashboard before connecting Antigravity.");
      }
      const useLocalNavigation = enable || options?.localNavigation?.enabled(skillProjectId) === true;
      const installed = installSkillForClients({
        projectRoot: targetDir,
        client: clients,
        projectId: skillProjectId,
        force,
        connectionPort: options?.port,
        localNavigation: useLocalNavigation,
        ...(options?.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
      });
      const statusReport = await getSkillStatusReport({
        projectRoot: targetDir,
        ...(options?.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
      });
      let probeVerified: boolean | undefined;
      if (mode && mcp) {
        mcp.change(options!.port!,body.diagnostics === true,mode === "rest");
        const traceDir = path.dirname(mcp.binding);
        if (body.diagnostics) fsSync.mkdirSync(traceDir,{recursive:true,mode:0o700});
        options!.localNavigation!.setTraceFile(skillProjectId,body.diagnostics ? path.join(traceDir,skillProjectId+".navigation.jsonl") : undefined);
        if (mode === "mcp") {
          probeVerified = await mcp.probe();
          mcp.access.setProbeResult(skillProjectId,probeVerified);
        }
      }
      if (enable) options!.localNavigation!.enable(skillProjectId);
      res.json({
        success: true,
        installed,
        mcp:mode && mcp ? {...mcp.status(),probeVerified} : undefined,
        runtimeApi: statusReport.runtime,
        localNavigationEnabled: useLocalNavigation,
      });
    } catch (err) {
      res.json({
        success: false,
        error: err instanceof Error ? err.message : "Failed to install CodeTraxis Agent Skill.",
      });
    }
  });

  /**
   * DELETE /api/agent/skills/uninstall
   * Safely uninstalls only CodeTraxis-managed Skill files, preserving custom skills
   * and refusing silent deletion of user-modified files without explicit confirmation.
   */
  router.delete("/skills/uninstall", async (req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const force = body.force === true;
    const preserveModified = body.preserveModified === true;

    let clients: SupportedSkillClient[];
    try {
      clients = parseRequestedSkillClients(body.clients);
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err instanceof Error ? err.message : "Invalid Skill client selection.",
      });
      return;
    }

    // Detect modified CodeTraxis-owned files only when removal would actually delete shared directory files
    if (!force && !preserveModified) {
      const remainingByDir = new Map<string, Set<SupportedSkillClient>>();
      const modifiedByClient: Array<{ client: SupportedSkillClient; modifiedFiles: string[]; customFiles: string[] }> = [];
      for (const client of clients) {
        const dir = getClientSkillDir(targetDir, client);
        const inspection = inspectSkillDirectory(dir);
        if (inspection.exists && !inspection.isOwnedByCodeTraxis) {
          res.json({
            success: false,
            error: `Refusing to remove '${dir}': directory is not owned by CodeTraxis.`,
          });
          return;
        }
        let owners = remainingByDir.get(dir);
        if (!owners) {
          const metaPath = `${dir}/metadata.json`;
          let parsedOwners: SupportedSkillClient[] = [client];
          try {
            const raw = JSON.parse(await fs.readFile(metaPath, "utf8")) as { installedForClients?: unknown };
            if (Array.isArray(raw.installedForClients) && raw.installedForClients.length > 0) {
              parsedOwners = raw.installedForClients.filter((c): c is SupportedSkillClient =>
                (SUPPORTED_SKILL_CLIENTS as readonly string[]).includes(String(c))
              );
            }
          } catch {
            // handled when absent or legacy
          }
          owners = new Set(parsedOwners);
          remainingByDir.set(dir, owners);
        }
        owners.delete(client);

        if (owners.size === 0 && inspection.modifiedManagedFiles.length > 0) {
          modifiedByClient.push({
            client,
            modifiedFiles: inspection.modifiedManagedFiles,
            customFiles: inspection.customFiles,
          });
        }
      }
      if (modifiedByClient.length > 0) {
        res.json({
          success: false,
          requiresConfirmation: true,
          modifiedByClient,
          error: `User-modified files detected in CodeTraxis Skill (${modifiedByClient
            .map((m) => `${m.client}: ${m.modifiedFiles.join(", ")}`)
            .join("; ")}). Choose to preserve or confirm removal.`,
        });
        return;
      }
    }

    try {
      if (clients.includes("antigravity")) {
        const mcp = workspaceMcp(targetDir,resolveSkillProjectId(targetDir));
        if (mcp && (fsSync.existsSync(mcp.binding) || mcp.access.hasBridge(mcp.id))) {
          mcp.change(options!.port!,false,true);
        }
        if (mcp) mcp.access.setTraceFile(mcp.id);
      }
      const uninstalled = uninstallSkillForClients({
        projectRoot: targetDir,
        client: clients,
        force,
        preserveModified,
      });
      const projectId = resolveSkillProjectId(targetDir);
      if (projectId) options?.localNavigation?.revoke(projectId);
      res.json({
        success: true,
        uninstalled,
      });
    } catch (err) {
      res.json({
        success: false,
        error: err instanceof Error ? err.message : "Failed to uninstall CodeTraxis Agent Skill.",
      });
    }
  });

  router.delete("/skills/local-navigation", (_req, res) => {
    if (!options?.securityConfig || !options.localNavigation) {
      return res.status(403).json({ success: false, error: "Local navigation management is unavailable." });
    }
    const projectId = resolveSkillProjectId(process.env.WORKING_DIR || process.cwd());
    if (projectId) options.localNavigation.revoke(projectId);
    return res.json({ success: true, localNavigationEnabled: false });
  });

  /**
   * POST /api/agent/install
   * Устанавливает агент в target-проект.
   */
  router.post("/install", async (_req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();

    beginAgentTransaction();
    try {
      const result = await installAgent(targetDir, runtimeAgentProjectId);
      res.json(result);
    } finally {
      endAgentTransaction();
    }
  });

  /**
   * GET /api/agent/config
   * Возвращает targetDir который сервер использует для поиска entry-файла.
   */
  router.get("/config", (_req, res) => {
    res.json({
      targetDir: process.env.WORKING_DIR || process.cwd(),
      workingDir: process.env.WORKING_DIR ?? null,
      cwd: process.cwd(),
    });
  });

  /**
   * GET /api/agent/status
   * Проверяет, установлен ли Runtime Debug Agent.
   */
  router.get("/status", async (_req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();
    const entryFile = await findEntryFile(targetDir);

    if (!entryFile) {
      res.json({ installed: false });
      return;
    }

    try {
      const source = await fs.readFile(entryFile, "utf-8");
      const installed = source.includes("./codetraxisAgent");
      res.json({ installed, entryFile: installed ? entryFile : undefined });
    } catch {
      res.json({ installed: false });
    }
  });

  /**
   * DELETE /api/agent/uninstall
   * Удаляет Runtime Debug Agent из target-проекта: убирает строку импорта и удаляет codetraxisAgent/.
   */
  router.delete("/uninstall", async (_req, res) => {
    const targetDir = process.env.WORKING_DIR || process.cwd();
    beginAgentTransaction();
    try {
      const result = await removeAgent(targetDir);
      res.json(result);
    } finally {
      endAgentTransaction();
    }
  });

  return router;
}

export default createAgentRoutes();
