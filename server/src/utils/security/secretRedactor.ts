export const REDACTED_SECRET_MARKER = "[REDACTED]";

const SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.htpasswd$/i,
  /^credentials(?:\.[^.]+)?$/i,
  /^service[-_]?account.*\.json$/i,
  /secrets?\.(?:json|ya?ml|toml|ini|conf|txt)$/i,
];

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".aws",
  ".ssh",
  "secrets",
  ".secrets",
  "private-keys",
  "private_keys",
]);

const SENSITIVE_KEY_NAME_RE =
  /(?:pass(?:word|wd|phrase)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?secret|auth(?:orization)?|cookie|session[-_]?id|bearer|signing[-_]?key|encryption[-_]?key|credential)/i;

/**
 * Determines whether a project-relative path or classification metadata identifies a secret/credential artifact.
 */
export function isSensitivePath(relativePath: string, artifactKind?: string | null): boolean {
  if (artifactKind === "environment-config") {
    return true;
  }
  const normalized = relativePath.trim().replace(/\\/g, "/");
  if (!normalized) return false;
  // A workspace MCP configuration can contain credentials for unrelated tools.
  if (/(?:^|\/)\.agents\/mcp_config\.json(?:$|\.)/i.test(normalized)) return true;

  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (SENSITIVE_DIR_SEGMENTS.has(segments[i]!.toLowerCase())) {
      return true;
    }
  }

  const base = segments[segments.length - 1] ?? "";
  for (const re of SENSITIVE_BASENAME_PATTERNS) {
    if (re.test(base)) {
      return true;
    }
  }

  return /private[-_.]?key/i.test(base);
}

export interface TextRedactionResult {
  text: string;
  redacted: boolean;
  redactionCount: number;
  categories: string[];
}

/**
 * Scrubs high-confidence credentials, tokens, private keys, and sensitive assignments from text excerpts.
 */
export function redactSensitiveText(input: string, preserveLines = false,
  onSpan?: (startLine:number, endLine:number, category:string) => void): TextRedactionResult {
  if (!input) {
    return { text: input, redacted: false, redactionCount: 0, categories: [] };
  }

  let out = input;
  let redactionCount = 0;
  const categories = new Set<string>();

  // Offsets refer to the string at the start of this replacement pass. Line
  // numbers remain stable across passes when sanitizing a complete source file.
  function spanRecorder() {
    let position = 0;
    let line = 1;
    return (offset:number, match:string, category:string) => {
      if (!onSpan) return;
      for (; position < offset; position++) if (out.charCodeAt(position) === 10) line++;
      onSpan(line, line + (match.match(/\n/g)?.length ?? 0), category);
    };
  }
  const applyReplace = (pattern: RegExp, category: string, replacer: string | ((...args: string[]) => string)) => {
    const record = spanRecorder();
    out = out.replace(pattern, (...args: unknown[]) => {
      redactionCount++;
      categories.add(category);
      record(Number(args[args.length - 2]), String(args[0]), category);
      const replacement = typeof replacer === "function"
        ? replacer(...(args.slice(0, -2) as string[])) : replacer;
      if (!preserveLines) return replacement;
      const removed = (String(args[0]).match(/\n/g)?.length ?? 0) - (replacement.match(/\n/g)?.length ?? 0);
      return replacement + "\n".repeat(Math.max(0, removed));
    });
  };

  // 1. PEM private keys (multi-line)
  applyReplace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    "private_key",
    REDACTED_SECRET_MARKER
  );

  // 2. Authorization / Cookie HTTP headers
  applyReplace(
    /\b(Authorization|Proxy-Authorization|Set-Cookie|Cookie)\s*:\s*([^\r\n]+)/gi,
    "auth_header",
    (_full, header) => `${header}: ${REDACTED_SECRET_MARKER}`
  );

  // 3. Bearer / Basic / Digest / Token scheme credentials
  applyReplace(
    /\b(Bearer|Basic|Digest)\s+([A-Za-z0-9\-._~+/]+=*)/gi,
    "auth_scheme",
    (_full, scheme) => `${scheme} ${REDACTED_SECRET_MARKER}`
  );
  applyReplace(
    /\b(Token)\s+([A-Za-z0-9\-._~+/=]{12,})/gi,
    "auth_token",
    (_full, scheme) => `${scheme} ${REDACTED_SECRET_MARKER}`
  );

  // 4. JWTs
  applyReplace(
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "jwt",
    REDACTED_SECRET_MARKER
  );

  // 5. Known API / Cloud / VCS token prefixes
  applyReplace(
    /\b(?:sk_(?:live|test|proj)_[A-Za-z0-9_-]{12,}|rk_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    "provider_token",
    REDACTED_SECRET_MARKER
  );

  // 6. Database / URL credentials (scheme://user:password@host)
  applyReplace(
    /\b([a-z][a-z0-9+.-]{1,15}:\/\/[^:\s/@]+:)([^@\s]+)@/gi,
    "url_credentials",
    (_full, prefix) => `${prefix}${REDACTED_SECRET_MARKER}@`
  );

  const recordAssignment = spanRecorder();
  // 7. Code / Env / Config assignments (e.g. const API_SECRET = "abc", API_KEY=xyz)
  out = out.replace(
    /(\b[A-Za-z_][A-Za-z0-9_.-]{1,48}\b)(\s*[:=]\s*)(["'`])([^"'`\r\n]{4,})\3/g,
    (full, key: string, sep: string, quote: string, val: string, offset:number) => {
      if (!SENSITIVE_KEY_NAME_RE.test(key) || val === REDACTED_SECRET_MARKER) {
        return full;
      }
      redactionCount++;
      categories.add("secret_assignment");
      recordAssignment(offset + key.length + sep.length + quote.length, val, "secret_assignment");
      return `${key}${sep}${quote}${REDACTED_SECRET_MARKER}${quote}`;
    }
  );

  const recordPair = spanRecorder();
  // 8. Query-style or bare KEY=VALUE pairs
  out = out.replace(
    /([?&;,\s]|^)([A-Za-z_][A-Za-z0-9_.-]{1,48})=([^&#\s"';,]{4,})/g,
    (full, prefix: string, key: string, val: string, offset:number) => {
      if (!SENSITIVE_KEY_NAME_RE.test(key) || val === REDACTED_SECRET_MARKER) {
        return full;
      }
      redactionCount++;
      categories.add("secret_kv");
      recordPair(offset + prefix.length + key.length + 1, val, "secret_kv");
      return `${prefix}${key}=${REDACTED_SECRET_MARKER}`;
    }
  );

  return {
    text: out,
    redacted: redactionCount > 0,
    redactionCount,
    categories: Array.from(categories).sort(),
  };
}
