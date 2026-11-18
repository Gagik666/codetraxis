import crypto from "node:crypto";
import path from "node:path";
import type {
  ChangeEventInput,
  IndexStage,
  InvalidationDecision,
  InvalidationScope,
  StageFingerprintContext,
  StageInvalidationPolicy,
  UpstreamStageOutput,
} from "./stageTypes";

export const MAX_SCOPE_AFFECTED_PATHS = 2_000;

export function createEmptyInvalidationScope(): InvalidationScope {
  return {
    fullReset: false,
    affectedPaths: [],
    reasons: [],
    renames: [],
  };
}

export function mergeInvalidationScopes(
  current: InvalidationScope | undefined,
  incoming: InvalidationScope
): InvalidationScope {
  if (!current) {
    const dedupPaths = Array.from(new Set(incoming.affectedPaths));
    const renames = (incoming.renames ?? []).slice(0, MAX_SCOPE_AFFECTED_PATHS);
    if (incoming.fullReset || dedupPaths.length > MAX_SCOPE_AFFECTED_PATHS) {
      return {
        fullReset: true,
        affectedPaths: [],
        reasons: Array.from(new Set(incoming.reasons)).slice(0, 8),
        renames: [],
      };
    }
    return {
      fullReset: false,
      affectedPaths: dedupPaths,
      reasons: Array.from(new Set(incoming.reasons)).slice(0, 8),
      renames,
    };
  }

  const reasons = Array.from(new Set([...current.reasons, ...incoming.reasons])).slice(0, 8);
  if (current.fullReset || incoming.fullReset) {
    return {
      fullReset: true,
      affectedPaths: [],
      reasons,
      renames: [],
    };
  }

  const mergedPaths = new Set<string>(current.affectedPaths);
  for (const p of incoming.affectedPaths) {
    mergedPaths.add(p);
    if (mergedPaths.size > MAX_SCOPE_AFFECTED_PATHS) {
      return {
        fullReset: true,
        affectedPaths: [],
        reasons,
        renames: [],
      };
    }
  }

  const mergedRenames = [...(current.renames ?? []), ...(incoming.renames ?? [])];
  if (mergedRenames.length > MAX_SCOPE_AFFECTED_PATHS) {
    return {
      fullReset: true,
      affectedPaths: [],
      reasons,
      renames: [],
    };
  }

  return {
    fullReset: false,
    affectedPaths: Array.from(mergedPaths),
    reasons,
    renames: mergedRenames,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/**
 * Computes a deterministic SHA-256 input fingerprint for a stage.
 * Avoids relying solely on file timestamps and excludes global revision noise
 * so unrelated file edits do not falsely invalidate unrelated stages.
 */
export async function computeStageInputFingerprint(
  stage: IndexStage,
  context: StageFingerprintContext
): Promise<string> {
  const upstreamEntries = Array.from(context.upstreamOutputs.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, out]: [string, UpstreamStageOutput]) => ({
      id,
      v: out.stageVersion,
      rev: out.outputRevision,
      fp: out.inputFingerprint,
    }));

  const fileHashEntries = Array.from(context.relevantFileHashes.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([p, hash]) => [p, hash]);

  let customContribution: unknown = null;
  if (typeof stage.computeFingerprintInput === "function") {
    customContribution = await stage.computeFingerprintInput(context);
  }

  const canonicalPayload = stableStringify({
    stageId: stage.id,
    stageVersion: stage.version,
    projectId: context.projectId,
    upstream: upstreamEntries,
    relevantHashes: fileHashEntries,
    custom: customContribution,
  });

  return crypto.createHash("sha256").update(canonicalPayload).digest("hex");
}

function isGitignorePath(relPath: string): boolean {
  return relPath === ".gitignore" || relPath.endsWith("/.gitignore");
}

function matchesPolicy(
  policy: StageInvalidationPolicy,
  change: ChangeEventInput
): InvalidationDecision {
  const normalizedPath = change.path.replace(/\\/g, "/");

  if (change.kind === "rescan") {
    if (policy.invalidateOnRescan) {
      return {
        invalidate: true,
        reason: "Full tree rescan requested",
        fullReset: true,
      };
    }
    return { invalidate: false };
  }

  if (isGitignorePath(normalizedPath)) {
    if (policy.invalidateOnGitignore) {
      return {
        invalidate: true,
        reason: `Gitignore rules modified (${normalizedPath})`,
        fullReset: true,
      };
    }
  }

  if (
    policy.invalidateOnTreeStructureChange &&
    (change.kind === "add" ||
      change.kind === "addDir" ||
      change.kind === "unlink" ||
      change.kind === "unlinkDir" ||
      change.kind === "rename")
  ) {
    return {
      invalidate: true,
      reason: `Tree structure ${change.kind}: ${normalizedPath}`,
      affectedPaths: change.oldPath ? [change.oldPath, normalizedPath] : [normalizedPath],
      renames:
        change.kind === "rename" && change.oldPath
          ? [{ oldPath: change.oldPath.replace(/\\/g, "/"), newPath: normalizedPath }]
          : [],
    };
  }

  const checkPaths = change.oldPath ? [normalizedPath, change.oldPath] : [normalizedPath];

  if (policy.watchedFiles && policy.watchedFiles.length > 0) {
    for (const candidate of checkPaths) {
      const base = path.posix.basename(candidate);
      if (
        policy.watchedFiles.includes(candidate) ||
        policy.watchedFiles.includes(base)
      ) {
        return {
          invalidate: true,
          reason: `Watched config/file changed: ${candidate}`,
          affectedPaths: [candidate],
        };
      }
    }
  }

  if (policy.watchedExtensions && policy.watchedExtensions.length > 0) {
    for (const candidate of checkPaths) {
      const ext = path.posix.extname(candidate).slice(1).toLowerCase();
      if (ext && policy.watchedExtensions.includes(ext)) {
        return {
          invalidate: true,
          reason: `Matched watched extension .${ext}: ${candidate}`,
          affectedPaths: [candidate],
        };
      }
    }
  }

  if (policy.watchedPrefixes && policy.watchedPrefixes.length > 0) {
    for (const candidate of checkPaths) {
      if (policy.watchedPrefixes.some((prefix) => candidate.startsWith(prefix))) {
        return {
          invalidate: true,
          reason: `Matched watched prefix: ${candidate}`,
          affectedPaths: [candidate],
        };
      }
    }
  }

  return { invalidate: false };
}

/**
 * Evaluates a batch of changes against a single stage's declared invalidation policy.
 */
export function evaluateStageChanges(
  stage: IndexStage,
  projectId: string,
  canonicalRoot: string,
  changes: ChangeEventInput[]
): InvalidationDecision {
  const policy = stage.invalidationPolicy;
  if (!policy) {
    return { invalidate: false };
  }

  let matched = false;
  let fullReset = false;
  const affectedPaths = new Set<string>();
  const reasons = new Set<string>();
  const renames: Array<{ oldPath: string; newPath: string }> = [];

  for (const change of changes) {
    let decision: InvalidationDecision = { invalidate: false };

    if (typeof policy.matchesChange === "function") {
      const customResult = policy.matchesChange({
        projectId,
        canonicalRoot,
        change,
      });
      if (typeof customResult === "boolean") {
        decision = customResult
          ? {
              invalidate: true,
              reason: `Custom policy matched ${change.kind}: ${change.path}`,
              affectedPaths: [change.path],
              renames:
                change.kind === "rename" && change.oldPath
                  ? [{ oldPath: change.oldPath, newPath: change.path }]
                  : [],
            }
          : { invalidate: false };
      } else {
        decision = customResult;
      }
    } else {
      decision = matchesPolicy(policy, change);
    }

    if (decision.invalidate) {
      matched = true;
      if (decision.fullReset) {
        fullReset = true;
      }
      if (decision.reason) {
        reasons.add(decision.reason);
      }
      if (!fullReset) {
        if (decision.renames && decision.renames.length > 0) {
          renames.push(...decision.renames);
        }
        for (const p of decision.affectedPaths ?? [change.path]) {
          if (p) {
            affectedPaths.add(p);
            if (affectedPaths.size > MAX_SCOPE_AFFECTED_PATHS) {
              fullReset = true;
              affectedPaths.clear();
              renames.length = 0;
              break;
            }
          }
        }
      }
    }
  }

  if (!matched) {
    return { invalidate: false };
  }

  return {
    invalidate: true,
    fullReset,
    affectedPaths: fullReset ? [] : Array.from(affectedPaths),
    renames: fullReset ? [] : renames,
    reason: Array.from(reasons).slice(0, 3).join("; ") || "Input change invalidated stage",
  };
}
