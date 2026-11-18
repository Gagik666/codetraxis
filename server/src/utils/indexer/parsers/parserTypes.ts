import zlib from "node:zlib";

export const AST_NORMALIZATION_VERSION = 1;
export const AST_FORMAT_ID = "normalized-ast-v1";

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
  /** Ordered child AST nodes preserving parent/child structure. */
  c?: NormalizedAstNode[];
}

export interface NormalizedAstDocument {
  schemaVersion: number;
  astFormat: string;
  parserId: string;
  parserVersion: string;
  language: SupportedParseLanguage;
  sourceType: "module" | "script";
  nodeCount: number;
  root: NormalizedAstNode;
}

export interface ParserInput {
  relativePath: string;
  language: SupportedParseLanguage;
  sourceText: string;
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
  getConfigFingerprint(language?: SupportedParseLanguage): string;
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
  return JSON.parse(rawBuf.toString("utf-8")) as NormalizedAstDocument;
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
