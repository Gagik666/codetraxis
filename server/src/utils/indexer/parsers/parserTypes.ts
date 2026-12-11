import zlib from "node:zlib";

export const AST_NORMALIZATION_VERSION = 2;
export const AST_FORMAT_ID = "normalized-ast-v2";

export type SupportedParseLanguage = "javascript" | "jsx" | "typescript" | "tsx";

export type ParseDiagnosticSeverity = "error" | "warning";

export interface ParseDiagnostic {
  severity: ParseDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  offset: number | null;
  code?: string;
}

export interface NormalizedAstNode {
  /** Node type (e.g. Program, FunctionDeclaration, ImportDeclaration, Identifier). */
  t: string;
  /** Parent property key (e.g. body, declarations, params, specifiers, superClass). */
  k?: string;
  /** 0-based start character/byte offset. */
  s?: number;
  /** 0-based end character/byte offset. */
  e?: number;
  /** Compact [startLine, startCol, endLine, endCol] source span. */
  l?: [number, number, number, number];
  /** Identifier or short primitive literal value. */
  n?: string;
  /** Semantic flags & modifiers needed by downstream symbol/graph stages. */
  m?: Record<string, string | boolean>;
  /** Bounded semantic primitive fields that cannot be represented as child AST nodes. */
  v?: Record<string, string | number | boolean | null>;
  /** Ordered child AST nodes preserving parent/child structure. */
  c?: NormalizedAstNode[];
}

export interface NormalizedAstDocument {
  schemaVersion: number;
  astFormat: string;
  parserId: string;
  parserVersion: string;
  /** Parser configuration that produced this exact AST payload. */
  parserConfigFingerprint: string;
  /** SHA-256 of the UTF-8 source bytes used to produce this AST payload. */
  sourceContentHash: string;
  language: SupportedParseLanguage;
  sourceType: "module" | "script";
  nodeCount: number;
  root: NormalizedAstNode;
}

export interface ParserInput {
  relativePath: string;
  language: SupportedParseLanguage;
  sourceText: string;
  /** Optional verified source hash supplied by the bounded source reader. */
  contentHash?: string;
}

export type ParserOutcome = "completed" | "syntax_error" | "failed";

export interface ParserOutput {
  status: ParserOutcome;
  parserId: string;
  parserVersion: string;
  parserConfigFingerprint: string;
  astNormalizationVersion: number;
  language: SupportedParseLanguage;
  durationMs: number;
  nodeCount: number;
  diagnostics: ParseDiagnostic[];
  astDocument: NormalizedAstDocument | null;
}

export interface ParserAdapter {
  readonly parserId: string;
  readonly parserVersion: string;
  readonly astNormalizationVersion: number;
  readonly supportedLanguages: readonly SupportedParseLanguage[];
  getConfigFingerprint(language?: SupportedParseLanguage, relativePath?: string): string;
  supports(language: SupportedParseLanguage): boolean;
  parse(input: ParserInput): ParserOutput;
}

export type AstCompressionMode = "deflate" | "none";

export interface EncodedAstPayload {
  astFormat: string;
  astNormalizationVersion: number;
  compression: AstCompressionMode;
  uncompressedBytes: number;
  nodeCount: number;
  buffer: Buffer;
}

export function encodeAstDocument(
  doc: NormalizedAstDocument,
  compression: AstCompressionMode = "deflate"
): EncodedAstPayload {
  const rawJson = JSON.stringify(doc);
  const rawBuf = Buffer.from(rawJson, "utf-8");
  const buffer = compression === "deflate" ? zlib.deflateSync(rawBuf, { level: 6 }) : rawBuf;

  return {
    astFormat: doc.astFormat,
    astNormalizationVersion: doc.schemaVersion,
    compression,
    uncompressedBytes: rawBuf.byteLength,
    nodeCount: doc.nodeCount,
    buffer,
  };
}

export const MAX_DECOMPRESSED_AST_BYTES = 32 * 1024 * 1024;

export function decodeAstDocument(
  payload: Buffer,
  compression: string,
  maxBytes: number = MAX_DECOMPRESSED_AST_BYTES
): NormalizedAstDocument {
  let rawBuf: Buffer;
  if (compression === "deflate") {
    rawBuf = zlib.inflateSync(payload, { maxOutputLength: maxBytes });
  } else if (compression === "none") {
    if (payload.byteLength > maxBytes) {
      throw new Error(
        `AST payload uncompressed size (${payload.byteLength}) exceeds limit (${maxBytes})`
      );
    }
    rawBuf = payload;
  } else {
    throw new Error(`Unsupported AST compression mode '${compression}'`);
  }
  const decoded = JSON.parse(rawBuf.toString("utf-8")) as unknown;
  validateNormalizedAstDocument(decoded);
  return decoded;
}

function validateNormalizedAstDocument(value: unknown): asserts value is NormalizedAstDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid normalized AST document");
  }
  const doc = value as Partial<NormalizedAstDocument>;
  if (doc.schemaVersion !== AST_NORMALIZATION_VERSION || doc.astFormat !== AST_FORMAT_ID) {
    throw new Error(
      `Incompatible normalized AST format '${String(doc.astFormat)}' version '${String(doc.schemaVersion)}'`
    );
  }
  if (
    typeof doc.parserId !== "string" ||
    !doc.parserId ||
    typeof doc.parserVersion !== "string" ||
    !doc.parserVersion ||
    typeof doc.parserConfigFingerprint !== "string" ||
    !doc.parserConfigFingerprint ||
    typeof doc.sourceContentHash !== "string" ||
    !/^[a-f0-9]{64}$/i.test(doc.sourceContentHash) ||
    !(["javascript", "jsx", "typescript", "tsx"] as unknown[]).includes(doc.language) ||
    (doc.sourceType !== "module" && doc.sourceType !== "script") ||
    !Number.isSafeInteger(doc.nodeCount) ||
    (doc.nodeCount ?? 0) < 1 ||
    !doc.root ||
    typeof doc.root !== "object" ||
    Array.isArray(doc.root)
  ) {
    throw new Error("Invalid normalized AST document metadata");
  }

  let visited = 0;
  const stack: unknown[] = [doc.root];
  while (stack.length > 0) {
    const raw = stack.pop();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid normalized AST node");
    }
    const node = raw as Partial<NormalizedAstNode>;
    if (typeof node.t !== "string" || node.t.length === 0) {
      throw new Error("Invalid normalized AST node type");
    }
    visited += 1;
    if (visited > doc.nodeCount!) {
      throw new Error("Normalized AST node count exceeds declared count");
    }
    if (node.c !== undefined) {
      if (!Array.isArray(node.c)) throw new Error("Invalid normalized AST children");
      for (const child of node.c) stack.push(child);
    }
  }
  if (visited !== doc.nodeCount) {
    throw new Error("Normalized AST node count mismatch");
  }
}

export class ParserAdapterRegistry {
  private readonly adaptersByLanguage = new Map<SupportedParseLanguage, ParserAdapter>();

  public register(adapter: ParserAdapter): void {
    for (const lang of adapter.supportedLanguages) {
      this.adaptersByLanguage.set(lang, adapter);
    }
  }

  public getForLanguage(language: SupportedParseLanguage): ParserAdapter | null {
    return this.adaptersByLanguage.get(language) ?? null;
  }

  public listAdapters(): ParserAdapter[] {
    return Array.from(new Set(this.adaptersByLanguage.values()));
  }
}
