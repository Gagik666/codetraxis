import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "./errors.mjs";

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError("INVALID_RUNTIME_METADATA", "Configured CodeTraxis API URL is invalid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError("INVALID_RUNTIME_METADATA", "CodeTraxis API URL must use http or https.");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/api/skills/v1";
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isPathInsideOrEqual(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const realCandidate = safeRealpath(candidatePath);
  const realRoot = safeRealpath(rootPath);
  const rel = path.relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isDescriptorExpired(runtimeInfo) {
  return typeof runtimeInfo?.expiresAtMs === "number" && Date.now() > runtimeInfo.expiresAtMs;
}

function isLocalProcessAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readRuntimeFileSafe(filePath) {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new CliError(
      "INVALID_RUNTIME_METADATA",
      `Security: Refusing to follow symbolic link runtime metadata file '${path.basename(filePath)}'.`
    );
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Runtime descriptor must be a JSON object");
    }
    return { ...parsed, _mtimeMs: lstat.mtimeMs, _isActivePointer: path.basename(filePath) === "local-api-active.json" };
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(
      "INVALID_RUNTIME_METADATA",
      "CodeTraxis local runtime metadata could not be parsed."
    );
  }
}

function buildConnectionFromDescriptor(desc, matchedProjectId = undefined, envTokenOverride = undefined) {
  const token =
    envTokenOverride || (typeof desc?.token === "string" ? desc.token.trim() : "");
  const baseUrl = normalizeBaseUrl(desc?.baseUrl || "");
  if (!token || !baseUrl) {
    throw new CliError(
      "UNAUTHORIZED",
      "Incomplete CodeTraxis local API authentication credentials."
    );
  }
  return {
    baseUrl,
    token,
    port: desc?.port ?? null,
    matchedProjectId,
    source: "runtime-file",
  };
}

export function resolveRuntimeConnection(flags = {}, context = {}) {
  const envUrl = process.env.CODETRAXIS_LOCAL_API_URL?.trim();
  const envToken = process.env.CODETRAXIS_LOCAL_API_TOKEN?.trim();
  const explicitPort =
    (typeof flags.port === "string" ? flags.port.trim() : "") ||
    process.env.CODETRAXIS_LOCAL_API_PORT?.trim() ||
    "";
  const runtimeDir =
    process.env.CODETRAXIS_RUNTIME_DIR?.trim() || path.join(os.homedir(), ".codetraxis");

  const explicitProjectId =
    typeof context.explicitProjectId === "string" && context.explicitProjectId.trim()
      ? context.explicitProjectId.trim()
      : undefined;
  const boundProjectId =
    typeof context.boundProjectId === "string" && context.boundProjectId.trim()
      ? context.boundProjectId.trim()
      : typeof context.projectId === "string" && context.projectId.trim()
        ? context.projectId.trim()
        : undefined;

  if (envUrl && envToken) {
    return {
      baseUrl: normalizeBaseUrl(envUrl),
      token: envToken,
      matchedProjectId: explicitProjectId ?? boundProjectId,
      source: "env",
    };
  }

  let parsedDescriptors = [];
  let uniqueDescriptors = [];
  let liveDescriptors = [];

  if (explicitPort) {
    const portPath = path.join(runtimeDir, `local-api-runtime-${explicitPort}.json`);
    if (!fs.existsSync(portPath)) {
      throw new CliError(
        "SERVER_UNAVAILABLE",
        `No CodeTraxis local runtime found on port ${explicitPort}.`,
        {
          hint: "Start CodeTraxis on the target project or omit --port to auto-discover the active instance.",
        }
      );
    }
    const desc = readRuntimeFileSafe(portPath);
    uniqueDescriptors = [desc];
    if (isDescriptorExpired(desc)) {
      throw new CliError(
        "RUNTIME_EXPIRED",
        "CodeTraxis local runtime credentials have expired. Restart CodeTraxis to rotate credentials."
      );
    }
    if (!isLocalProcessAlive(desc.pid)) {
      throw new CliError(
        "SERVER_UNAVAILABLE",
        `Stale CodeTraxis runtime metadata on port ${explicitPort} points to a stopped process.`
      );
    }
    liveDescriptors = [desc];
  } else {
    // Discover active + per-port runtime files across running CodeTraxis instances
    const candidateFiles = [];
    const activePath = path.join(runtimeDir, "local-api-active.json");
    if (fs.existsSync(activePath)) {
      candidateFiles.push(activePath);
    }
    if (fs.existsSync(runtimeDir)) {
      try {
        for (const name of fs.readdirSync(runtimeDir).sort()) {
          if (/^local-api-runtime-\d+\.json$/.test(name)) {
            candidateFiles.push(path.join(runtimeDir, name));
          }
        }
      } catch {
        // ignore directory scan errors when activePath was present
      }
    }

    if (candidateFiles.length === 0) {
      throw new CliError(
        "SERVER_UNAVAILABLE",
        "CodeTraxis local runtime is not active or reachable from this environment.",
        {
          hint: "Start CodeTraxis on the host project (codetraxis .) or set CODETRAXIS_LOCAL_API_URL & CODETRAXIS_LOCAL_API_TOKEN when running remotely or inside a sandbox.",
        }
      );
    }

    let parseError = null;
    for (const filePath of candidateFiles) {
      try {
        parsedDescriptors.push(readRuntimeFileSafe(filePath));
      } catch (err) {
        if (!parseError) parseError = err;
      }
    }

    if (parsedDescriptors.length === 0) {
      throw parseError || new CliError("INVALID_RUNTIME_METADATA", "Unable to read CodeTraxis runtime metadata.");
    }

    // Deduplicate instances by serverInstanceId/baseUrl, preferring fresher or per-port runtime files over local-api-active.json
    const uniqueMap = new Map();
    for (const desc of parsedDescriptors) {
      const key = desc.serverInstanceId || desc.baseUrl || JSON.stringify(desc);
      const prev = uniqueMap.get(key);
      if (
        !prev ||
        desc._mtimeMs > prev._mtimeMs ||
        (desc._mtimeMs === prev._mtimeMs && !desc._isActivePointer && prev._isActivePointer)
      ) {
        uniqueMap.set(key, desc);
      }
    }
    uniqueDescriptors = Array.from(uniqueMap.values());
    const nonExpired = uniqueDescriptors.filter((d) => !isDescriptorExpired(d));

    if (nonExpired.length === 0) {
      throw new CliError(
        "RUNTIME_EXPIRED",
        "CodeTraxis local runtime credentials have expired. Restart CodeTraxis to rotate credentials."
      );
    }

    liveDescriptors = nonExpired.filter((d) => isLocalProcessAlive(d.pid));
    if (liveDescriptors.length === 0) {
      throw new CliError(
        "SERVER_UNAVAILABLE",
        "Stale CodeTraxis runtime metadata found for stopped server process(es). Restart CodeTraxis on this project."
      );
    }
  }

  const callerRoot = safeRealpath(context.skillWorkspaceRoot || context.cwd || process.cwd());

  const findById = (descriptors, targetId) =>
    descriptors.filter(
      (d) =>
        (Array.isArray(d.projectIds) && d.projectIds.includes(targetId)) ||
        (Array.isArray(d.projects) && d.projects.some((p) => p.projectId === targetId))
    );

  // Branch A: Explicit --project-id caller override -> strict ID validation
  if (explicitProjectId) {
    const idMatches = findById(liveDescriptors, explicitProjectId);
    if (idMatches.length === 0) {
      const expiredIdMatch = findById(uniqueDescriptors, explicitProjectId).some((d) =>
        isDescriptorExpired(d)
      );
      if (expiredIdMatch) {
        throw new CliError(
          "RUNTIME_EXPIRED",
          "CodeTraxis runtime credentials for this project have expired. Restart CodeTraxis."
        );
      }
      throw new CliError(
        "PROJECT_NOT_REGISTERED",
        `Project '${explicitProjectId}' is not active in any running CodeTraxis instance.`
      );
    }
    return buildConnectionFromDescriptor(idMatches[0], explicitProjectId, envToken);
  }

  // Branch B: Resolve dynamically from canonical workspace root when runtime descriptors expose project roots.
  // This safely recovers from stale metadata.json projectId without sacrificing isolation.
  const anyHasKnownRoots = liveDescriptors.some(
    (d) => Array.isArray(d.projects) && d.projects.length > 0
  );

  if (anyHasKnownRoots) {
    const rootMatches = [];
    for (const desc of liveDescriptors) {
      if (!Array.isArray(desc.projects) || desc.projects.length === 0) continue;
      for (const proj of desc.projects) {
        if (isPathInsideOrEqual(callerRoot, proj.canonicalRoot)) {
          rootMatches.push({ desc, proj });
        }
      }
    }

    if (rootMatches.length === 1) {
      return buildConnectionFromDescriptor(rootMatches[0].desc, rootMatches[0].proj.projectId, envToken);
    }

    if (rootMatches.length > 1) {
      if (boundProjectId) {
        const narrowed = rootMatches.filter((m) => m.proj.projectId === boundProjectId);
        if (narrowed.length === 1) {
          return buildConnectionFromDescriptor(narrowed[0].desc, narrowed[0].proj.projectId, envToken);
        }
      }
      throw new CliError(
        "NO_ACTIVE_PROJECT",
        `Multiple CodeTraxis projects match '${callerRoot}'. Specify --project-id or --port explicitly.`
      );
    }

    // 0 canonical root matches: fail closed (never silently fall back to an unrelated open project!)
    const activeNames = liveDescriptors
      .flatMap((d) => (d.projects ?? []).map((p) => p.projectName || p.projectId))
      .filter(Boolean);
    if (context.skillWorkspaceRoot && boundProjectId) {
      throw new CliError(
        "PROJECT_NOT_REGISTERED",
        `Workspace '${callerRoot}' does not match any active CodeTraxis project (Skill metadata projectId '${boundProjectId}' cannot be used outside its registered project root).`
      );
    }
    throw new CliError(
      "NO_ACTIVE_PROJECT",
      `Current directory '${callerRoot}' is outside active CodeTraxis project(s)${activeNames.length ? ` (${activeNames.join(", ")})` : ""}. Open this project in CodeTraxis or pass --project-id.`
    );
  }

  // Branch C: Legacy/synthetic test descriptors lacking projects[].canonicalRoot -> strict boundProjectId validation
  if (boundProjectId) {
    const idMatches = findById(liveDescriptors, boundProjectId);
    if (idMatches.length === 0) {
      throw new CliError(
        "PROJECT_NOT_REGISTERED",
        `Project '${boundProjectId}' is not active in any running CodeTraxis instance.`
      );
    }
    return buildConnectionFromDescriptor(idMatches[0], boundProjectId, envToken);
  }

  if (liveDescriptors.length > 1) {
    throw new CliError(
      "NO_ACTIVE_PROJECT",
      "Multiple CodeTraxis runtime instances detected without root bindings. Pass --port or --project-id."
    );
  }

  return buildConnectionFromDescriptor(liveDescriptors[0], undefined, envToken);
}
