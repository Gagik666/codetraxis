import type {
  StoredAstArtifactRecord,
  StoredParseResultRecord,
} from "../../../native/codetraxisCore";
import {
  AST_FORMAT_ID,
  AST_NORMALIZATION_VERSION,
  decodeAstDocument,
  type NormalizedAstDocument,
} from "./parserTypes";

export type AstArtifactFailureReason =
  | "parse_not_completed"
  | "missing"
  | "incompatible"
  | "decode_failed"
  | "metadata_mismatch";

export class AstArtifactValidationError extends Error {
  public readonly code = "AST_ARTIFACT_INVALID";

  constructor(
    public readonly fileId: number,
    public readonly reason: AstArtifactFailureReason,
    detail: string
  ) {
    super(`Required AST ${reason} for file_id ${fileId}: ${detail}`);
    this.name = "AstArtifactValidationError";
  }
}

/**
 * Decodes an AST only after proving it belongs to the completed parse record.
 * Parse result and artifact rows are committed atomically by Rust Core; the
 * document metadata binds that pair to the parser configuration and source hash.
 */
export function decodeValidatedAstArtifact(
  parsed: StoredParseResultRecord,
  artifact: StoredAstArtifactRecord | null,
  maxDecompressedBytes: number
): NormalizedAstDocument {
  if (parsed.status !== "completed") {
    throw new AstArtifactValidationError(
      parsed.fileId,
      "parse_not_completed",
      `status=${parsed.status}`
    );
  }
  if (!artifact) {
    throw new AstArtifactValidationError(parsed.fileId, "missing", "artifact row absent");
  }
  if (artifact.fileId !== parsed.fileId || artifact.projectId !== parsed.projectId) {
    throw new AstArtifactValidationError(
      parsed.fileId,
      "metadata_mismatch",
      "artifact identity differs from parse identity"
    );
  }
  if (
    artifact.astFormat !== AST_FORMAT_ID ||
    artifact.astNormalizationVersion !== AST_NORMALIZATION_VERSION ||
    artifact.astNormalizationVersion !== parsed.astNormalizationVersion ||
    artifact.nodeCount !== parsed.nodeCount
  ) {
    throw new AstArtifactValidationError(
      parsed.fileId,
      "incompatible",
      "format, normalization version, or node count differs"
    );
  }

  let doc: NormalizedAstDocument;
  try {
    doc = decodeAstDocument(
      artifact.payload,
      artifact.compression,
      maxDecompressedBytes
    );
  } catch (error) {
    throw new AstArtifactValidationError(
      parsed.fileId,
      "decode_failed",
      error instanceof Error ? error.message : String(error)
    );
  }

  if (
    doc.parserId !== parsed.parserId ||
    doc.parserVersion !== parsed.parserVersion ||
    doc.parserConfigFingerprint !== parsed.parserConfigFingerprint ||
    doc.language !== parsed.language ||
    doc.sourceContentHash !== parsed.contentHash ||
    doc.nodeCount !== parsed.nodeCount
  ) {
    throw new AstArtifactValidationError(
      parsed.fileId,
      "metadata_mismatch",
      "parser, configuration, language, source hash, or node count differs"
    );
  }
  return doc;
}
