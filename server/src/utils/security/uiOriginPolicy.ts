import type { Request } from "express";
import { isAllowedLoopbackHost } from "../../skills/localApiSecurity";

export interface UiOriginPolicyOptions {
  port?: number;
  isDevelopment?: boolean;
  /** Explicit override for allowed origins (strictly replaces default origins when non-empty). */
  explicitOrigins?: string[];
  /** Explicit dev origins (included only when isDevelopment is true). */
  devOrigins?: string[];
  /** Read explicit origins from env (default: process.env.CODETRAXIS_UI_ORIGINS / CODETRAXIS_DEV_ORIGINS). */
  env?: NodeJS.ProcessEnv;
}

export interface UiOriginPolicy {
  readonly port: number;
  readonly isDevelopment: boolean;
  readonly productionOrigins: readonly string[];
  readonly devOrigins: readonly string[];
  readonly allowedOrigins: ReadonlySet<string>;
  isAllowedOrigin(origin: string | undefined): boolean;
  isAllowedReferer(referer: string | undefined): boolean;
  validateCorsOrigin(origin: string | undefined): { allowed: boolean; reason?: string };
  validateSessionBootstrap(req: Pick<Request, "headers">): { allowed: boolean; reason?: string };
  validateLaunchOriginHeaders(req: Pick<Request, "headers">): { allowed: boolean; reason?: string };
}

/**
 * Parses and normalizes an exact HTTP/HTTPS origin (`scheme://host[:port]`).
 * Rejects wildcards, paths, query strings, hashes, and non-HTTP schemes.
 */
export function normalizeExactHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return [];
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const norm = normalizeExactHttpOrigin(part);
    if (norm && !result.includes(norm)) {
      result.push(norm);
    }
  }
  return result;
}

function extractOriginFromReferer(refererHeader: string | undefined): string | null {
  if (!refererHeader) return null;
  try {
    const parsed = new URL(refererHeader.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function expectedOriginsForHostHeader(hostHeader: string | undefined): string[] {
  if (!hostHeader || !isAllowedLoopbackHost(hostHeader)) return [];
  const cleanHost = hostHeader.trim().toLowerCase();
  return [`http://${cleanHost}`, `https://${cleanHost}`];
}

export function createUiOriginPolicy(options: UiOriginPolicyOptions = {}): UiOriginPolicy {
  const env = options.env ?? process.env;
  const port =
    typeof options.port === "number" && Number.isInteger(options.port) && options.port > 0
      ? options.port
      : parseInt(env.PORT ?? "3333", 10) || 3333;
  const isDevelopment =
    options.isDevelopment ?? env.NODE_ENV?.trim().toLowerCase() === "development";

  const envExplicit = parseOriginList(env.CODETRAXIS_UI_ORIGINS);
  const optionExplicit = (options.explicitOrigins ?? [])
    .map(normalizeExactHttpOrigin)
    .filter((x): x is string => x !== null);

  const productionOrigins: string[] =
    optionExplicit.length > 0
      ? Array.from(new Set(optionExplicit))
      : envExplicit.length > 0
        ? envExplicit
        : [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

  const envDevOrigins = parseOriginList(env.CODETRAXIS_DEV_ORIGINS);
  const optionDevOrigins = (options.devOrigins ?? [])
    .map(normalizeExactHttpOrigin)
    .filter((x): x is string => x !== null);

  const devOrigins: string[] = isDevelopment
    ? optionDevOrigins.length > 0
      ? Array.from(new Set(optionDevOrigins))
      : envDevOrigins.length > 0
        ? envDevOrigins
        : ["http://localhost:5173"]
    : [];

  const allowedOrigins = new Set<string>([...productionOrigins, ...devOrigins]);

  const isAllowedOrigin = (origin: string | undefined): boolean => {
    if (!origin) return false;
    const norm = normalizeExactHttpOrigin(origin);
    if (!norm) return false;
    return allowedOrigins.has(norm);
  };

  const isAllowedReferer = (referer: string | undefined): boolean => {
    const refOrigin = extractOriginFromReferer(referer);
    if (!refOrigin) return false;
    return allowedOrigins.has(refOrigin);
  };

  const validateCorsOrigin = (
    origin: string | undefined
  ): { allowed: boolean; reason?: string } => {
    // Non-browser / direct same-origin requests without an Origin header pass CORS
    // without emitting Access-Control-Allow-Origin; sensitive endpoints validate further.
    if (origin === undefined) {
      return { allowed: true };
    }
    if (!isAllowedOrigin(origin)) {
      return {
        allowed: false,
        reason: `Origin '${origin}' is not in the explicit CodeTraxis UI allowlist.`,
      };
    }
    return { allowed: true };
  };

  const validateSessionBootstrap = (
    req: Pick<Request, "headers">
  ): { allowed: boolean; reason?: string } => {
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isAllowedLoopbackHost(hostHeader)) {
      return { allowed: false, reason: "Forbidden Host header for CodeTraxis session bootstrap." };
    }

    const fetchSite =
      typeof req.headers["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].trim().toLowerCase()
        : undefined;
    if (fetchSite === "cross-site") {
      return {
        allowed: false,
        reason: "Cross-site requests cannot bootstrap CodeTraxis session credentials.",
      };
    }

    const fetchMode =
      typeof req.headers["sec-fetch-mode"] === "string"
        ? req.headers["sec-fetch-mode"].trim().toLowerCase()
        : undefined;
    if (fetchMode && fetchMode !== "same-origin" && fetchMode !== "cors") {
      return {
        allowed: false,
        reason: "Navigation or no-cors requests cannot retrieve CodeTraxis session credentials.",
      };
    }

    const fetchDest =
      typeof req.headers["sec-fetch-dest"] === "string"
        ? req.headers["sec-fetch-dest"].trim().toLowerCase()
        : undefined;
    if (fetchDest && fetchDest !== "empty") {
      return {
        allowed: false,
        reason: "Document or embed destinations cannot retrieve CodeTraxis session credentials.",
      };
    }

    const uiHeader =
      typeof req.headers["x-codetraxis-client"] === "string"
        ? req.headers["x-codetraxis-client"].trim().toLowerCase()
        : "";
    if (uiHeader !== "web-ui") {
      return { allowed: false, reason: "Missing required CodeTraxis UI request header." };
    }

    const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer : undefined;
    if (refererHeader && !isAllowedReferer(refererHeader)) {
      return { allowed: false, reason: "Forbidden Referer header for session bootstrap." };
    }

    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (originHeader !== undefined) {
      if (!isAllowedOrigin(originHeader)) {
        return {
          allowed: false,
          reason: "Forbidden Origin header for CodeTraxis session bootstrap.",
        };
      }
      return { allowed: true };
    }

    // Chromium omits `Origin` on same-origin GET requests; only accept missing `Origin`
    // when verified browser same-origin Fetch Metadata + matching allowed Referer are present.
    const refOrigin = extractOriginFromReferer(refererHeader);
    const hostOrigins = expectedOriginsForHostHeader(hostHeader);
    const sameOriginRefererMatch =
      Boolean(refOrigin) &&
      allowedOrigins.has(refOrigin!) &&
      (hostOrigins.includes(refOrigin!) || (isDevelopment && devOrigins.includes(refOrigin!)));

    if (
      fetchSite === "same-origin" &&
      fetchDest === "empty" &&
      (fetchMode === "cors" || fetchMode === "same-origin") &&
      sameOriginRefererMatch
    ) {
      return { allowed: true };
    }

    return {
      allowed: false,
      reason: "Origin header is required for CodeTraxis browser session bootstrap.",
    };
  };

  const validateLaunchOriginHeaders = (
    req: Pick<Request, "headers">
  ): { allowed: boolean; reason?: string } => {
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isAllowedLoopbackHost(hostHeader)) {
      return { allowed: false, reason: "Forbidden Host header for local CodeTraxis editor API." };
    }

    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (originHeader !== undefined && !isAllowedOrigin(originHeader)) {
      return { allowed: false, reason: "Forbidden Origin header for local CodeTraxis editor API." };
    }

    const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer : undefined;
    if (refererHeader && !isAllowedReferer(refererHeader)) {
      return { allowed: false, reason: "Forbidden Referer header for local CodeTraxis editor API." };
    }

    const fetchSite =
      typeof req.headers["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].trim().toLowerCase()
        : undefined;
    if (fetchSite === "cross-site") {
      return {
        allowed: false,
        reason: "Cross-site requests to local CodeTraxis editor API are not permitted.",
      };
    }

    return { allowed: true };
  };

  return {
    port,
    isDevelopment,
    productionOrigins,
    devOrigins,
    allowedOrigins,
    isAllowedOrigin,
    isAllowedReferer,
    validateCorsOrigin,
    validateSessionBootstrap,
    validateLaunchOriginHeaders,
  };
}
