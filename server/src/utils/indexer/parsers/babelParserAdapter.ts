import crypto from "node:crypto";
import path from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import { performance } from "node:perf_hooks";
import {
  AST_FORMAT_ID,
  AST_NORMALIZATION_VERSION,
  type NormalizedAstDocument,
  type NormalizedAstNode,
  type ParseDiagnostic,
  type ParserAdapter,
  type ParserInput,
  type ParserOutput,
  type SupportedParseLanguage,
} from "./parserTypes";

const BABEL_PARSER_ID = "babel";
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 320;
const MAX_DIAGNOSTICS_PER_FILE = 32;

const MODIFIER_FLAG_KEYS = [
  "async",
  "generator",
  "static",
  "declare",
  "abstract",
  "computed",
  "shorthand",
  "optional",
  "readonly",
  "override",
  "definite",
  "exact",
  "exportKind",
  "importKind",
  "kind",
  "accessibility",
  "operator",
  "method",
  "phase",
] as const;

const IGNORED_NODE_KEYS = new Set([
  "type",
  "start",
  "end",
  "loc",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "errors",
  "comments",
  "tokens",
]);

function resolveBabelParserVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require("@babel/parser/package.json") as { version?: unknown };
    if (typeof pkg?.version === "string" && pkg.version.length > 0) {
      return pkg.version;
    }
  } catch {
    // Fallback if package.json lookup differs under custom bundler layout.
  }
  return "7.x";
}

function getPluginsForFile(
  language: SupportedParseLanguage,
  relativePath: string
): ParserPlugin[] {
  const ext = path.extname(relativePath).toLowerCase();
  const base: ParserPlugin[] = [
    "decorators-legacy",
    "importAttributes",
    "explicitResourceManagement",
  ];

  if (language === "typescript") {
    return ["typescript", ...base];
  }
  if (language === "tsx") {
    return ["typescript", "jsx", ...base];
  }
  if (language === "jsx") {
    return ["jsx", ...base];
  }
  // Plain JS (.mjs/.cjs/.js): enable jsx unless strict module extension forbids ambiguity
  if (ext === ".mjs" || ext === ".cjs") {
    return base;
  }
  return ["jsx", ...base];
}

function resolveSourceType(relativePath: string): "module" | "script" | "unambiguous" {
  const ext = path.extname(relativePath).toLowerCase();
  if (ext === ".mjs" || ext === ".mts") return "module";
  if (ext === ".cjs" || ext === ".cts") return "script";
  return "unambiguous";
}

function getEffectiveParserConfig(language: SupportedParseLanguage, relativePath: string) {
  return {
    extension: path.extname(relativePath).toLowerCase(),
    language,
    sourceType: resolveSourceType(relativePath),
    plugins: getPluginsForFile(language, relativePath),
    errorRecovery: true,
    ranges: false,
    tokens: false,
    attachComment: false,
    allowAwaitOutsideFunction: true,
  } as const;
}

function sanitizeDiagnosticMessage(raw: unknown): string {
  const msg = typeof raw === "string" ? raw : String(raw ?? "Syntax error");
  // Drop any embedded Babel code frame so source snippets are never persisted or logged.
  const firstLine = msg.split(/\r?\n/, 1)[0]?.trim() || "Syntax error";
  if (firstLine.length <= MAX_DIAGNOSTIC_MESSAGE_CHARS) {
    return firstLine;
  }
  return `${firstLine.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS - 3)}...`;
}

interface RawAstRecord {
  type: string;
  start?: number | null;
  end?: number | null;
  loc?: {
    start?: { line?: number; column?: number };
    end?: { line?: number; column?: number };
  } | null;
  name?: unknown;
  value?: unknown;
  [key: string]: unknown;
}

function isAstNodeRecord(value: unknown): value is RawAstRecord {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function createNormalizedShell(raw: RawAstRecord, fieldName?: string): NormalizedAstNode {
  const node: NormalizedAstNode = { t: raw.type };
  if (fieldName) {
    node.k = fieldName;
  }
  if (typeof raw.start === "number") {
    node.s = raw.start;
  }
  if (typeof raw.end === "number") {
    node.e = raw.end;
  }
  if (raw.loc?.start && raw.loc?.end) {
    node.l = [
      raw.loc.start.line ?? 0,
      raw.loc.start.column ?? 0,
      raw.loc.end.line ?? 0,
      raw.loc.end.column ?? 0,
    ];
  }

  if (typeof raw.name === "string") {
    node.n = raw.name;
  } else if (
    (raw.type === "StringLiteral" || raw.type === "DirectiveLiteral") &&
    typeof raw.value === "string"
  ) {
    node.n = raw.value;
  } else if (raw.type === "NumericLiteral" && typeof raw.value === "number") {
    node.n = String(raw.value);
  } else if (raw.type === "BooleanLiteral" && typeof raw.value === "boolean") {
    node.n = String(raw.value);
  } else if (
    (raw.type === "BigIntLiteral" || raw.type === "DecimalLiteral") &&
    typeof raw.value === "string"
  ) {
    node.n = raw.value;
  }

  if (raw.type === "TemplateElement" && raw.value && typeof raw.value === "object") {
    const value = raw.value as { cooked?: unknown; raw?: unknown };
    const semantic: Record<string, string | null> = {};
    if (typeof value.raw === "string") semantic.raw = value.raw;
    if (typeof value.cooked === "string" || value.cooked === null) {
      semantic.cooked = value.cooked;
    }
    if (Object.keys(semantic).length > 0) node.v = semantic;
  } else if (raw.type === "RegExpLiteral") {
    const semantic: Record<string, string> = {};
    if (typeof raw.pattern === "string") semantic.pattern = raw.pattern;
    if (typeof raw.flags === "string") semantic.flags = raw.flags;
    if (Object.keys(semantic).length > 0) node.v = semantic;
  } else if (
    (raw.type === "StringLiteral" || raw.type === "DirectiveLiteral") &&
    raw.extra && typeof raw.extra === "object"
  ) {
    const extra = raw.extra as { raw?: unknown };
    if (typeof extra.raw === "string") node.v = { raw: extra.raw };
  }

  let flags: Record<string, string | boolean> | undefined;
  for (const key of MODIFIER_FLAG_KEYS) {
    const val = raw[key];
    if (typeof val === "boolean" && val) {
      flags = flags ?? {};
      flags[key] = val;
    } else if (typeof val === "string" && val.length > 0) {
      flags = flags ?? {};
      flags[key] = val;
    }
  }
  if (flags) {
    node.m = flags;
  }

  return node;
}

/**
 * Iterative normalization to guarantee bounded stack depth regardless of source nesting.
 */
function normalizeBabelProgram(program: RawAstRecord): {
  root: NormalizedAstNode;
  nodeCount: number;
} {
  const root = createNormalizedShell(program);
  let nodeCount = 0;

  interface StackFrame {
    raw: RawAstRecord;
    target: NormalizedAstNode;
  }

  const stack: StackFrame[] = [{ raw: program, target: root }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    nodeCount += 1;

    const children: Array<{ raw: RawAstRecord; norm: NormalizedAstNode }> = [];
    for (const key of Object.keys(frame.raw)) {
      if (IGNORED_NODE_KEYS.has(key)) {
        continue;
      }
      const val = frame.raw[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (isAstNodeRecord(item)) {
            children.push({
              raw: item,
              norm: createNormalizedShell(item, key),
            });
          }
        }
      } else if (isAstNodeRecord(val)) {
        children.push({
          raw: val,
          norm: createNormalizedShell(val, key),
        });
      }
    }

    if (children.length > 0) {
      frame.target.c = children.map((entry) => entry.norm);
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const entry = children[i];
        if (entry) {
          stack.push({ raw: entry.raw, target: entry.norm });
        }
      }
    }
  }

  return { root, nodeCount };
}

interface BabelParseErrorLike {
  message?: unknown;
  code?: unknown;
  reasonCode?: unknown;
  pos?: unknown;
  loc?: {
    line?: unknown;
    column?: unknown;
  } | null;
}

function extractDiagnostic(err: BabelParseErrorLike): ParseDiagnostic {
  const line = typeof err.loc?.line === "number" ? err.loc.line : 0;
  const column = typeof err.loc?.column === "number" ? err.loc.column : 0;
  const offset = typeof err.pos === "number" ? err.pos : null;
  const code =
    typeof err.reasonCode === "string"
      ? err.reasonCode
      : typeof err.code === "string"
        ? err.code
        : undefined;

  return {
    severity: "error",
    message: sanitizeDiagnosticMessage(err.message),
    line,
    column,
    offset,
    ...(code ? { code } : {}),
  };
}

export class BabelParserAdapter implements ParserAdapter {
  public readonly parserId = BABEL_PARSER_ID;
  public readonly parserVersion: string;
  public readonly astNormalizationVersion = AST_NORMALIZATION_VERSION;
  public readonly supportedLanguages: readonly SupportedParseLanguage[] = [
    "javascript",
    "jsx",
    "typescript",
    "tsx",
  ];

  private readonly configFingerprints = new Map<string, string>();

  constructor() {
    this.parserVersion = resolveBabelParserVersion();
  }

  public supports(language: SupportedParseLanguage): boolean {
    return this.supportedLanguages.includes(language);
  }

  public getConfigFingerprint(
    language?: SupportedParseLanguage,
    relativePath?: string
  ): string {
    const effectivePath = relativePath ?? (language === "tsx" ? "a.tsx" : `a.${language}`);
    const key = language
      ? JSON.stringify(getEffectiveParserConfig(language, effectivePath))
      : "__global__";
    const cached = this.configFingerprints.get(key);
    if (cached) return cached;

    const payload = language
      ? {
          parserId: this.parserId,
          parserVersion: this.parserVersion,
          astFormat: AST_FORMAT_ID,
          astNormalizationVersion: this.astNormalizationVersion,
          effectiveConfig: getEffectiveParserConfig(language, effectivePath),
        }
      : {
          parserId: this.parserId,
          parserVersion: this.parserVersion,
          astFormat: AST_FORMAT_ID,
          astNormalizationVersion: this.astNormalizationVersion,
          effectiveProfiles: [
            ["javascript", "a.js"],
            ["javascript", "a.mjs"],
            ["javascript", "a.cjs"],
            ["jsx", "a.jsx"],
            ["typescript", "a.ts"],
            ["typescript", "a.mts"],
            ["typescript", "a.cts"],
            ["tsx", "a.tsx"],
          ].map(([lang, file]) =>
            getEffectiveParserConfig(lang as SupportedParseLanguage, file)
          ),
        };

    const digest = crypto
      .createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex")
      .slice(0, 16);
    this.configFingerprints.set(key, digest);
    return digest;
  }

  public parse(input: ParserInput): ParserOutput {
    const started = performance.now();
    const effectiveConfig = getEffectiveParserConfig(input.language, input.relativePath);
    const parserConfigFingerprint = this.getConfigFingerprint(input.language, input.relativePath);

    try {
      const fileAst = parse(input.sourceText, {
        sourceType: effectiveConfig.sourceType,
        plugins: effectiveConfig.plugins,
        errorRecovery: effectiveConfig.errorRecovery,
        ranges: effectiveConfig.ranges,
        tokens: effectiveConfig.tokens,
        attachComment: effectiveConfig.attachComment,
        allowAwaitOutsideFunction: effectiveConfig.allowAwaitOutsideFunction,
      });

      const rawErrors = (fileAst as unknown as { errors?: BabelParseErrorLike[] }).errors;
      if (Array.isArray(rawErrors) && rawErrors.length > 0) {
        const diagnostics = rawErrors
          .slice(0, MAX_DIAGNOSTICS_PER_FILE)
          .map(extractDiagnostic);
        return {
          status: "syntax_error",
          parserId: this.parserId,
          parserVersion: this.parserVersion,
          parserConfigFingerprint,
          astNormalizationVersion: this.astNormalizationVersion,
          language: input.language,
          durationMs: performance.now() - started,
          nodeCount: 0,
          diagnostics,
          astDocument: null,
        };
      }

      const rawProgram = fileAst.program as unknown as RawAstRecord;
      const { root, nodeCount } = normalizeBabelProgram(rawProgram);
      const detectedSourceType: "module" | "script" =
        fileAst.program.sourceType === "script" ? "script" : "module";

      const astDocument: NormalizedAstDocument = {
        schemaVersion: this.astNormalizationVersion,
        astFormat: AST_FORMAT_ID,
        parserId: this.parserId,
        parserVersion: this.parserVersion,
        parserConfigFingerprint,
        sourceContentHash:
          input.contentHash ??
          crypto.createHash("sha256").update(input.sourceText, "utf8").digest("hex"),
        language: input.language,
        sourceType: detectedSourceType,
        nodeCount,
        root,
      };

      return {
        status: "completed",
        parserId: this.parserId,
        parserVersion: this.parserVersion,
        parserConfigFingerprint,
        astNormalizationVersion: this.astNormalizationVersion,
        language: input.language,
        durationMs: performance.now() - started,
        nodeCount,
        diagnostics: [],
        astDocument,
      };
    } catch (err) {
      const parseErr = err as BabelParseErrorLike & { name?: unknown };
      const isSyntaxErr =
        parseErr &&
        typeof parseErr === "object" &&
        (typeof parseErr.loc === "object" ||
          typeof parseErr.pos === "number" ||
          parseErr.name === "SyntaxError");

      const diagnostic = extractDiagnostic(parseErr ?? {});
      return {
        status: isSyntaxErr ? "syntax_error" : "failed",
        parserId: this.parserId,
        parserVersion: this.parserVersion,
        parserConfigFingerprint,
        astNormalizationVersion: this.astNormalizationVersion,
        language: input.language,
        durationMs: performance.now() - started,
        nodeCount: 0,
        diagnostics: [diagnostic],
        astDocument: null,
      };
    }
  }
}
