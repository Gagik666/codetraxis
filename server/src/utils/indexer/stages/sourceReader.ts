import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

export const DEFAULT_MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });

export type SourceReadResult =
  | {
      kind: "ok";
      absolutePath: string;
      text: string;
      contentHash: string;
      sizeBytes: number;
      modifiedMs: number;
    }
  | {
      kind: "skipped_oversized";
      sizeBytes: number;
      modifiedMs: number;
      reason: string;
    }
  | {
      kind: "unreadable";
      sizeBytes: number;
      modifiedMs: number;
      reason: string;
    }
  | {
      kind: "missing";
    };

export interface SourceVerificationResult {
  matches: boolean;
  reason?: string;
}

function isWithinRoot(canonicalRoot: string, targetPath: string): boolean {
  const normalizedRoot = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;
  return targetPath === canonicalRoot || targetPath.startsWith(normalizedRoot);
}

function computeSha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function decodeUtf8Text(buffer: Buffer): { ok: true; text: string } | { ok: false; reason: string } {
  if (buffer.includes(0)) {
    return { ok: false, reason: "binary_nul_byte_detected" };
  }
  try {
    const text = utf8StrictDecoder.decode(buffer);
    return { ok: true, text };
  } catch {
    return { ok: false, reason: "invalid_utf8_encoding" };
  }
}

export async function readBoundedSourceFile(
  canonicalRoot: string,
  relativePath: string,
  maxFileBytes: number = DEFAULT_MAX_SOURCE_FILE_BYTES
): Promise<SourceReadResult> {
  const resolvedRoot = path.resolve(canonicalRoot);
  const candidatePath = path.resolve(resolvedRoot, relativePath);

  if (!isWithinRoot(resolvedRoot, candidatePath)) {
    return {
      kind: "unreadable",
      sizeBytes: 0,
      modifiedMs: 0,
      reason: "path_outside_project_root",
    };
  }

  let lstatInfo: Awaited<ReturnType<typeof fs.lstat>>;
  let verifiedRealTarget: string;
  try {
    lstatInfo = await fs.lstat(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    return {
      kind: "unreadable",
      sizeBytes: 0,
      modifiedMs: 0,
      reason: `stat_failed:${code ?? "unknown"}`,
    };
  }

  try {
    const realTarget = await fs.realpath(candidatePath);
    verifiedRealTarget = realTarget;
    const realRoot = await fs.realpath(resolvedRoot);
    if (!isWithinRoot(realRoot, realTarget)) {
      return {
        kind: "unreadable",
        sizeBytes: 0,
        modifiedMs: Math.trunc(lstatInfo.mtimeMs),
        reason: lstatInfo.isSymbolicLink()
          ? "symlink_escapes_project_root"
          : "realpath_escapes_project_root",
      };
    }
    if (lstatInfo.isSymbolicLink()) {
      lstatInfo = await fs.stat(realTarget);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      kind: "unreadable",
      sizeBytes: 0,
      modifiedMs: 0,
      reason: `realpath_unreadable:${code ?? "unknown"}`,
    };
  }

  if (!lstatInfo.isFile()) {
    return {
      kind: "unreadable",
      sizeBytes: 0,
      modifiedMs: Math.trunc(lstatInfo.mtimeMs),
      reason: "not_a_regular_file",
    };
  }

  const sizeBytes = lstatInfo.size;
  const modifiedMs = Math.trunc(lstatInfo.mtimeMs);

  if (sizeBytes > maxFileBytes) {
    return {
      kind: "skipped_oversized",
      sizeBytes,
      modifiedMs,
      reason: `exceeds_max_file_bytes:${maxFileBytes}`,
    };
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await fs.readFile(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "unreadable",
      sizeBytes,
      modifiedMs,
      reason: `read_failed:${code ?? "unknown"}`,
    };
  }

  if (rawBuffer.byteLength > maxFileBytes) {
    return {
      kind: "skipped_oversized",
      sizeBytes: rawBuffer.byteLength,
      modifiedMs,
      reason: `exceeds_max_file_bytes:${maxFileBytes}`,
    };
  }

  try {
    const realTargetAfter = await fs.realpath(candidatePath);
    const after = await fs.stat(realTargetAfter);
    if (
      realTargetAfter !== verifiedRealTarget ||
      !after.isFile() ||
      after.size !== sizeBytes ||
      Math.trunc(after.mtimeMs) !== modifiedMs ||
      rawBuffer.byteLength !== sizeBytes
    ) {
      return {
        kind: "unreadable",
        sizeBytes: rawBuffer.byteLength,
        modifiedMs: Math.trunc(after.mtimeMs),
        reason: "file_changed_during_read",
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return {
      kind: "unreadable",
      sizeBytes: rawBuffer.byteLength,
      modifiedMs,
      reason: `post_read_stat_failed:${code ?? "unknown"}`,
    };
  }

  const decoded = decodeUtf8Text(rawBuffer);
  if (!decoded.ok) {
    return {
      kind: "unreadable",
      sizeBytes: rawBuffer.byteLength,
      modifiedMs,
      reason: decoded.reason,
    };
  }

  const contentHash = computeSha256(rawBuffer);

  return {
    kind: "ok",
    absolutePath: candidatePath,
    text: decoded.text,
    contentHash,
    sizeBytes: rawBuffer.byteLength,
    modifiedMs,
  };
}

/**
 * Re-verifies exact bytes before persisting AST artifacts so concurrent file modifications
 * cannot commit a stale AST paired with outdated metadata or content hashes.
 */
export async function verifySourceUnchangedBeforeCommit(
  canonicalRoot: string,
  relativePath: string,
  expectedHash: string,
  maxFileBytes: number = DEFAULT_MAX_SOURCE_FILE_BYTES
): Promise<SourceVerificationResult> {
  const reread = await readBoundedSourceFile(canonicalRoot, relativePath, maxFileBytes);
  if (reread.kind === "missing") {
    return { matches: false, reason: "file_deleted_during_parse" };
  }
  if (reread.kind !== "ok") {
    return { matches: false, reason: `file_state_changed:${reread.kind}` };
  }
  if (reread.contentHash !== expectedHash) {
    return { matches: false, reason: "content_hash_changed_during_parse" };
  }
  return { matches: true };
}
