import path from "node:path";
import { generateSkillBundle } from "./skillGenerator";
import {
  getDefaultGeneratedBundleDir,
  getSkillStatusReport,
  installSkillForClients,
  uninstallSkillForClients,
  updateInstalledSkills,
  type SkillClientTargetArg,
} from "./skillManager";
import { SUPPORTED_SKILL_CLIENTS } from "./skillTypes";

function printSkillHelp(): void {
  process.stdout.write(`
  codetraxis skill — Manage portable CodeTraxis Agent Skills

  Usage:
    codetraxis skill generate [--project <dir>] [--out <dir>] [--project-id <id>] [--force] [--dry-run]
    codetraxis skill install  --client <${SUPPORTED_SKILL_CLIENTS.join("|")}|all> [--project <dir>] [--project-id <id>] [--force] [--dry-run]
    codetraxis skill update   [--client <${SUPPORTED_SKILL_CLIENTS.join("|")}|all>] [--project <dir>] [--project-id <id>] [--force] [--dry-run]
    codetraxis skill status   [--project <dir>] [--json]
    codetraxis skill uninstall --client <${SUPPORTED_SKILL_CLIENTS.join("|")}|all> [--project <dir>] [--dry-run]
    codetraxis skill --help

`);
}

function parseFlags(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { subcommand: positionals[0] ?? "", flags };
}

export async function runSkillCli(argv: string[], defaultCwd = process.cwd()): Promise<number> {
  const { subcommand, flags } = parseFlags(argv);
  if (flags.help || !subcommand || subcommand === "help") {
    printSkillHelp();
    return 0;
  }

  const projectRoot =
    typeof flags.project === "string" && flags.project.trim()
      ? path.resolve(flags.project.trim())
      : path.resolve(defaultCwd);
  const dryRun = Boolean(flags["dry-run"]);
  const force = Boolean(flags.force);
  const projectId =
    typeof flags["project-id"] === "string" ? flags["project-id"].trim() : undefined;

  const preserveModified = Boolean(flags["preserve-modified"]);

  switch (subcommand) {
    case "generate": {
      const outputDir =
        typeof flags.out === "string" && flags.out.trim()
          ? path.resolve(flags.out.trim())
          : getDefaultGeneratedBundleDir(projectRoot);
      const res = generateSkillBundle({ outputDir, projectRoot, projectId, force, dryRun });
      process.stdout.write(
        `${dryRun ? "[dry-run] " : ""}Generated CodeTraxis Skill v${res.skillVersion} at ${res.outputDir} (${res.writtenFiles.length} files${res.projectId ? `, projectId=${res.projectId}` : ""})\n`
      );
      return 0;
    }

    case "install": {
      const client = typeof flags.client === "string" ? flags.client.trim() : "";
      if (!client) {
        throw new Error(
          `Missing required flag --client <${SUPPORTED_SKILL_CLIENTS.join("|")}|all>.`
        );
      }
      const results = installSkillForClients({
        projectRoot,
        client: client as SkillClientTargetArg,
        projectId,
        force,
        dryRun,
      });
      for (const r of results) {
        process.stdout.write(
          `${dryRun ? "[dry-run] " : ""}Installed ${r.client} Skill v${r.skillVersion} -> ${r.targetDir}\n`
        );
      }
      return 0;
    }

    case "update": {
      const client =
        typeof flags.client === "string" ? (flags.client.trim() as SkillClientTargetArg) : undefined;
      const results = updateInstalledSkills({
        projectRoot,
        client,
        projectId,
        force,
        dryRun,
      });
      for (const r of results) {
        process.stdout.write(
          `${dryRun ? "[dry-run] " : ""}${r.action === "up_to_date" ? "Up to date" : "Updated"} ${r.client} Skill (v${r.skillVersion}) at ${r.targetDir}\n`
        );
      }
      return 0;
    }

    case "status": {
      const report = await getSkillStatusReport({ projectRoot });
      if (flags.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else {
        process.stdout.write(
          `CodeTraxis Skill '${report.skillName}' template v${report.templateVersion} (schema v${report.schemaVersion})\n`
        );
        process.stdout.write(
          `Runtime: active=${String(report.runtime.active)}, reachable=${String(report.runtime.reachable)}${report.runtime.port ? `, port=${String(report.runtime.port)}` : ""}\n`
        );
        for (const c of report.clients) {
          const state = c.installed
            ? `installed v${c.skillVersion}${c.needsUpdate ? " (update available)" : ""}${c.projectId ? ` [projectId=${c.projectId}]` : ""}`
            : c.customConflict
              ? "custom/unmanaged conflict"
              : "not installed";
          process.stdout.write(`  - ${c.client.padEnd(12)} ${state} (${c.directory})\n`);
        }
      }
      return 0;
    }

    case "uninstall": {
      const client = typeof flags.client === "string" ? flags.client.trim() : "";
      if (!client) {
        throw new Error(
          `Missing required flag --client <${SUPPORTED_SKILL_CLIENTS.join("|")}|all>.`
        );
      }
      const results = uninstallSkillForClients({
        projectRoot,
        client: client as SkillClientTargetArg,
        force,
        preserveModified,
        dryRun,
      });
      for (const r of results) {
        process.stdout.write(
          `${dryRun ? "[dry-run] " : ""}Uninstalled ${r.client} Skill from ${r.targetDir} (${r.removedFiles.length} managed files${r.preservedCustomFiles.length > 0 ? `, preserved ${r.preservedCustomFiles.length} custom files` : ""})\n`
        );
      }
      return 0;
    }

    default:
      throw new Error(`Unknown skill subcommand '${subcommand}'. Run 'codetraxis skill --help'.`);
  }
}
