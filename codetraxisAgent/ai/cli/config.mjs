import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.mjs";

export const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_MAX_BYTES = 180 * 1024;
export const COMPACT_MAX_BYTES = 48 * 1024;

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=")) {
      throw new CliError(
        "INVALID_ARGUMENTS",
        "Passing tokens via CLI arguments is forbidden. Use CODETRAXIS_LOCAL_API_TOKEN or ~/.codetraxis runtime metadata."
      );
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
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

  return { positionals, flags };
}

export function readSkillBinding(skillRootDir) {
  try {
    if (!skillRootDir) return { projectId: undefined, installPath: undefined, skillWorkspaceRoot: undefined };
    const metaPath = path.join(skillRootDir, "metadata.json");
    if (!fs.existsSync(metaPath)) {
      return { projectId: undefined, installPath: undefined, skillWorkspaceRoot: undefined };
    }
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const projectId =
      typeof parsed?.projectId === "string" && parsed.projectId.trim()
        ? parsed.projectId.trim()
        : undefined;
    const installPath =
      typeof parsed?.installPath === "string" && parsed.installPath.trim()
        ? parsed.installPath.trim()
        : undefined;

    let skillWorkspaceRoot;
    if (installPath && !installPath.startsWith("..") && !path.isAbsolute(installPath)) {
      const segments = installPath.split("/").filter(Boolean);
      if (segments.length >= 2 && segments[segments.length - 2] === "skills") {
        skillWorkspaceRoot = path.resolve(skillRootDir, ...segments.map(() => ".."));
      }
    }
    return { projectId, installPath, skillWorkspaceRoot };
  } catch {
    return { projectId: undefined, installPath: undefined, skillWorkspaceRoot: undefined };
  }
}

export function readBoundProjectId(skillRootDir) {
  return readSkillBinding(skillRootDir).projectId;
}

export function parsePositiveIntFlag(value, flagName) {
  if (value === undefined) return undefined;
  if (value === true) {
    throw new CliError("INVALID_ARGUMENTS", `Flag --${flagName} requires an integer value.`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new CliError("INVALID_ARGUMENTS", `Flag --${flagName} must be a positive integer.`);
  }
  return n;
}

export function parseNonNegativeIntFlag(value, flagName) {
  if (value === undefined) return undefined;
  if (value === true) {
    throw new CliError("INVALID_ARGUMENTS", `Flag --${flagName} requires an integer value.`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new CliError("INVALID_ARGUMENTS", `Flag --${flagName} must be a non-negative integer.`);
  }
  return n;
}

export function parseCsvFlag(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function requireStringFlag(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new CliError("INVALID_ARGUMENTS", `${label} is required.`);
  }
  return value.trim();
}
