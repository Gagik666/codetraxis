import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import {
  LOCAL_API_DEFAULT_TIMEOUT_MS,
  LOCAL_API_DEFAULT_TOKEN_TTL_MS,
  LOCAL_API_MAX_CONCURRENT_QUERIES,
  LOCAL_API_RATE_LIMIT_MAX_REQUESTS,
  LOCAL_API_RATE_LIMIT_WINDOW_MS,
  LocalApiError,
} from "./skillTypes";

export interface LocalApiSecurityConfig {
  serverInstanceId: string;
  token: string;
  tokenSource: "env" | "ephemeral";
  issuedAtMs: number;
  expiresAtMs: number;
  runtimeDir: string;
  runtimeInfoPath: string | null;
  activeRuntimePointerPath: string | null;
  maxConcurrentQueries: number;
  defaultQueryTimeoutMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
}

export interface InitializeLocalApiSecurityOptions {
  port?: number;
  token?: string;
  ttlMs?: number;
  expiresAtMs?: number;
  writeRuntimeFile?: boolean;
  runtimeDir?: string;
  projectIds?: string[];
  projects?: RuntimeProjectDescriptor[];
  maxConcurrentQueries?: number;
  defaultQueryTimeoutMs?: number;
  rateLimitWindowMs?: number;
  rateLimitMaxRequests?: number;
}

export interface RuntimeProjectDescriptor {
  projectId: string;
  projectName: string;
  canonicalRoot: string;
}

export interface LocalRuntimeDescriptorFile {
  schemaVersion: 1;
  serverInstanceId: string;
  pid: number;
  port: number;
  baseUrl: string;
  token: string;
  tokenSource: "env" | "ephemeral";
  issuedAtMs: number;
  expiresAtMs: number;
  projectIds: string[];
  projects?: RuntimeProjectDescriptor[];
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

// Capture the operator's setting before the dashboard loads a project's .env.
// Each manual test arm can keep its descriptor, credentials and traces private.
const operatorRuntimeDir = process.env.CODETRAXIS_RUNTIME_DIR;
export function getDefaultLocalRuntimeDir(): string {
  if (!operatorRuntimeDir) return path.join(os.homedir(), ".codetraxis");
  if (!path.isAbsolute(operatorRuntimeDir)) throw Error("CODETRAXIS_RUNTIME_DIR must be an absolute path.");
  return operatorRuntimeDir;
}

function writeOwnerOnlyJson(filePath: string, data: LocalRuntimeDescriptorFile): void {
  try {
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore pre-check errors
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows / restricted FS fallback
  }
}

export function initializeLocalApiSecurity(
  options: InitializeLocalApiSecurityOptions = {}
): LocalApiSecurityConfig {
  const envToken = process.env.CODETRAXIS_LOCAL_API_TOKEN?.trim();
  const explicitToken = options.token?.trim();
  const token = explicitToken || envToken || crypto.randomBytes(24).toString("base64url");
  const tokenSource: "env" | "ephemeral" = explicitToken || envToken ? "env" : "ephemeral";
  const serverInstanceId = crypto.randomBytes(8).toString("hex");
  const issuedAtMs = Date.now();
  const expiresAtMs =
    options.expiresAtMs ?? issuedAtMs + (options.ttlMs ?? LOCAL_API_DEFAULT_TOKEN_TTL_MS);
  const runtimeDir = options.runtimeDir ?? getDefaultLocalRuntimeDir();

  let runtimeInfoPath: string | null = null;
  let activeRuntimePointerPath: string | null = null;

  if (options.writeRuntimeFile && options.port !== undefined) {
    try {
      fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(runtimeDir, 0o700);
      } catch {
        // ignore chmod errors on non-POSIX filesystems
      }

      const filePath = path.join(runtimeDir, `local-api-runtime-${options.port}.json`);
      const activePath = path.join(runtimeDir, "local-api-active.json");
      const descriptor: LocalRuntimeDescriptorFile = {
        schemaVersion: 1,
        serverInstanceId,
        pid: process.pid,
        port: options.port,
        baseUrl: `http://127.0.0.1:${options.port}/api/skills/v1`,
        token,
        tokenSource,
        issuedAtMs,
        expiresAtMs,
        projectIds:
          options.projectIds ??
          (options.projects ? options.projects.map((p) => p.projectId) : []),
        ...(options.projects ? { projects: options.projects } : {}),
      };

      writeOwnerOnlyJson(filePath, descriptor);
      writeOwnerOnlyJson(activePath, descriptor);
      runtimeInfoPath = filePath;
      activeRuntimePointerPath = activePath;
    } catch {
      runtimeInfoPath = null;
      activeRuntimePointerPath = null;
    }
  }

  return {
    serverInstanceId,
    token,
    tokenSource,
    issuedAtMs,
    expiresAtMs,
    runtimeDir,
    runtimeInfoPath,
    activeRuntimePointerPath,
    maxConcurrentQueries: options.maxConcurrentQueries ?? LOCAL_API_MAX_CONCURRENT_QUERIES,
    defaultQueryTimeoutMs: options.defaultQueryTimeoutMs ?? LOCAL_API_DEFAULT_TIMEOUT_MS,
    rateLimitWindowMs: options.rateLimitWindowMs ?? LOCAL_API_RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests: options.rateLimitMaxRequests ?? LOCAL_API_RATE_LIMIT_MAX_REQUESTS,
  };
}

export function updateLocalRuntimeProjectIds(
  config: LocalApiSecurityConfig,
  projectIds: string[]
): void {
  const paths = [config.runtimeInfoPath, config.activeRuntimePointerPath].filter(
    (p): p is string => Boolean(p)
  );
  for (const filePath of paths) {
    try {
      if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as LocalRuntimeDescriptorFile;
      if (raw.serverInstanceId !== config.serverInstanceId) continue;
      raw.projectIds = Array.from(new Set(projectIds));
      writeOwnerOnlyJson(filePath, raw);
    } catch {
      // ignore runtime metadata update errors
    }
  }
}

export function updateLocalRuntimeProjects(
  config: LocalApiSecurityConfig,
  projects: RuntimeProjectDescriptor[]
): void {
  const deduped = new Map<string, RuntimeProjectDescriptor>();
  for (const p of projects) {
    if (!p?.projectId || !p?.canonicalRoot) continue;
    deduped.set(p.projectId, {
      projectId: p.projectId,
      projectName: p.projectName || path.basename(p.canonicalRoot),
      canonicalRoot: p.canonicalRoot,
    });
  }
  const uniqueProjects = Array.from(deduped.values());
  const projectIds = uniqueProjects.map((p) => p.projectId);

  const paths = [config.runtimeInfoPath, config.activeRuntimePointerPath].filter(
    (p): p is string => Boolean(p)
  );
  for (const filePath of paths) {
    try {
      if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as LocalRuntimeDescriptorFile;
      if (raw.serverInstanceId !== config.serverInstanceId) continue;
      raw.projectIds = projectIds;
      raw.projects = uniqueProjects;
      writeOwnerOnlyJson(filePath, raw);
    } catch {
      // ignore runtime metadata update errors
    }
  }
}

export function cleanupLocalRuntimeFiles(config: LocalApiSecurityConfig): void {
  if (config.runtimeInfoPath) {
    try {
      if (fs.existsSync(config.runtimeInfoPath)) {
        fs.unlinkSync(config.runtimeInfoPath);
      }
    } catch {
      // ignore cleanup failures
    }
  }

  if (config.activeRuntimePointerPath) {
    try {
      if (fs.existsSync(config.activeRuntimePointerPath)) {
        const raw = JSON.parse(
          fs.readFileSync(config.activeRuntimePointerPath, "utf8")
        ) as Partial<LocalRuntimeDescriptorFile>;
        if (!raw.serverInstanceId || raw.serverInstanceId === config.serverInstanceId) {
          fs.unlinkSync(config.activeRuntimePointerPath);
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

function parseHostnameFromHostHeader(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(0, closeIdx + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const hostname = parseHostnameFromHostHeader(hostHeader);
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function isAllowedLocalOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const presented = match[1]?.trim() ?? "";
  if (!presented) return false;

  const expectedDigest = sha256Digest(expectedToken);
  const presentedDigest = sha256Digest(presented);
  return crypto.timingSafeEqual(expectedDigest, presentedDigest);
}

export function enforceLocalApiHttpSecurity(
  req: Request,
  res: Response,
  config: LocalApiSecurityConfig,
  verifyAdditionalBearer?: (authHeader: string | undefined) => boolean
): boolean {
  if (!isAllowedLoopbackHost(req.headers.host)) {
    res.status(403).json({
      error: {
        code: "ACCESS_DENIED",
        message: "Forbidden Host header for local CodeTraxis query API.",
        retryable: false,
      },
    });
    return false;
  }

  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (!isAllowedLocalOrigin(originHeader)) {
    res.status(403).json({
      error: {
        code: "ACCESS_DENIED",
        message: "Forbidden Origin header for local CodeTraxis query API.",
        retryable: false,
      },
    });
    return false;
  }

  if (Date.now() > config.expiresAtMs) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="codetraxis-local-api", error="invalid_token"');
    res.status(401).json({
      error: {
        code: "UNAUTHORIZED",
        message: "Local CodeTraxis runtime credential has expired. Restart CodeTraxis or refresh runtime credentials.",
        retryable: false,
        details: { expired: true },
      },
    });
    return false;
  }

  const authHeader =
    typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
  if (!verifyBearerToken(authHeader, config.token) && !verifyAdditionalBearer?.(authHeader)) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="codetraxis-local-api"');
    res.status(401).json({
      error: {
        code: "UNAUTHORIZED",
        message: "Unauthorized: valid local Bearer capability token required.",
        retryable: false,
      },
    });
    return false;
  }

  return true;
}

/**
 * Coordinates sliding-window rate limits, bounded query concurrency, and timeouts.
 */
export class LocalApiExecutionGuard {
  private readonly requestTimestampsByKey = new Map<string, number[]>();
  private activeQueries = 0;

  constructor(private readonly config: LocalApiSecurityConfig) {}

  public checkHttpRateLimit(bucketKey: string): boolean {
    const now = Date.now();
    const cutoff = now - this.config.rateLimitWindowMs;
    const list = this.requestTimestampsByKey.get(bucketKey) ?? [];
    const recent = list.filter((ts) => ts > cutoff);
    if (recent.length >= this.config.rateLimitMaxRequests) {
      this.requestTimestampsByKey.set(bucketKey, recent);
      return false;
    }
    recent.push(now);
    this.requestTimestampsByKey.set(bucketKey, recent);
    if (this.requestTimestampsByKey.size > 128) {
      for (const [key, stamps] of this.requestTimestampsByKey.entries()) {
        if (stamps.length === 0 || stamps[stamps.length - 1]! <= cutoff) {
          this.requestTimestampsByKey.delete(key);
        }
      }
    }
    return true;
  }

  public getActiveQueryCount(): number {
    return this.activeQueries;
  }

  public async runQuery<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options: { externalSignal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<T> {
    if (this.activeQueries >= this.config.maxConcurrentQueries) {
      throw new LocalApiError(
        "BUDGET_EXCEEDED",
        `Concurrent local API query limit reached (${this.config.maxConcurrentQueries}). Retry shortly.`,
        { retryable: true, httpStatus: 429, details: { activeQueries: this.activeQueries } }
      );
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options.externalSignal) {
      if (options.externalSignal.aborted) {
        controller.abort();
      } else {
        options.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutMs = options.timeoutMs ?? this.config.defaultQueryTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    this.activeQueries++;
    try {
      const workPromise = fn(controller.signal);
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const rejectAbort = () => {
          reject(
            new LocalApiError(
              "QUERY_TIMEOUT",
              timedOut
                ? `Local query timed out after ${timeoutMs}ms.`
                : "Local query aborted by client.",
              { retryable: true, httpStatus: 504 }
            )
          );
        };
        if (controller.signal.aborted) {
          rejectAbort();
          return;
        }
        controller.signal.addEventListener("abort", rejectAbort, { once: true });
      });

      return await Promise.race([workPromise, abortPromise]);
    } finally {
      clearTimeout(timer);
      this.activeQueries--;
      options.externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
