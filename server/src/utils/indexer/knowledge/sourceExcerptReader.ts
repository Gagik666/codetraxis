import type { StageStorageFacade } from "../stageTypes";
import {
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  readBoundedSourceFile,
  verifySourceUnchangedBeforeCommit,
  type SourceReadResult,
} from "../stages/sourceReader";
import { isSensitivePath, redactSensitiveText } from "../../security/secretRedactor";

export interface ExcerptReadRequest {
  fileId: number;
  relativePath: string;
  startLine?: number;
  endLine?: number;
  associatedSymbolIds?: string[];
  kind?: "source" | "documentation";
  expectedContentHash?: string | null;
  maxBytes?: number;
  allowStaleFallback?: boolean;
  redactBeforeSlicing?: boolean;
}

export interface ExcerptReadOutcome {
  availableEndLine?: number;
  redactionForRange?: (startLine:number,endLine:number) => ExcerptReadOutcome["redaction"];
  ok: boolean;
  stale: boolean;
  skippedReason?: string;
  fileId: number;
  relativePath: string;
  startLine: number;
  endLine: number;
  sourceFingerprint: string | null;
  text: string;
  bytesRead: number;
  redaction: {
    redacted: boolean;
    redactionCount: number;
    categories: string[];
  };
}

type CachedSource = {
  canonicalRoot: string;
  fileId: number;
  relativePath: string;
  result: Extract<SourceReadResult, { kind: "ok" }>;
  uses: number;
};

export class SourceSnapshotChangedError extends Error {
  public readonly code = "SOURCE_SNAPSHOT_CHANGED";

  constructor(public readonly relativePaths: string[]) {
    super(`Source changed during ContextPack assembly: ${relativePaths.join(", ")}`);
    this.name = "SourceSnapshotChangedError";
  }
}

function sanitizeSource(text:string) {
  const spans: Array<{first:number; last:number; category:string}> = [];
  const sanitized = redactSensitiveText(text,true,(first,last,category) => spans.push({first,last,category}));
  const lines = sanitized.text.split(/\r?\n/);
  return {lines, availableEndLine:lines.length - Number(!text || text.endsWith("\n")),
    redactionForRange(start:number,end:number) {
      const hits = spans.filter(span => span.first <= end && span.last >= start);
      return {redacted:hits.length > 0, redactionCount:hits.length, categories:[...new Set(hits.map(hit => hit.category))].sort()};
    }};
}

/** Assembly-local verified source reuse. No entries survive a single ContextPack build. */
export class ContextSourceReadCache {
  private readonly entries = new Map<string, CachedSource>();
  private readonly sanitized = new WeakMap<SourceReadResult,ReturnType<typeof sanitizeSource>>();

  sanitizedSource(source: Extract<SourceReadResult,{kind:"ok"}>) {
    let value = this.sanitized.get(source);
    if (!value) {
      value = sanitizeSource(source.text);
      this.sanitized.set(source,value);
    }
    return value;
  }
  private physicalReads = 0;
  private cacheHits = 0;
  private verificationReads = 0;

  private key(canonicalRoot: string, fileId: number, relativePath: string): string {
    return `${canonicalRoot}\0${fileId}\0${relativePath}`;
  }

  public async read(
    canonicalRoot: string,
    fileId: number,
    relativePath: string,
    maxBytes: number
  ): Promise<{ result: SourceReadResult; bytesRead: number }> {
    const key = this.key(canonicalRoot, fileId, relativePath);
    const cached = this.entries.get(key);
    if (cached) {
      cached.uses += 1;
      this.cacheHits += 1;
      return { result: cached.result, bytesRead: 0 };
    }

    const result = await readBoundedSourceFile(canonicalRoot, relativePath, maxBytes);
    this.physicalReads += 1;
    if (result.kind === "ok") {
      this.entries.set(key, {
        canonicalRoot,
        fileId,
        relativePath,
        result,
        uses: 1,
      });
    }
    return {
      result,
      bytesRead: result.kind === "ok" ? result.sizeBytes : 0,
    };
  }

  public fingerprints(): Array<[string, string]> {
    return Array.from(this.entries.values(), entry => [entry.relativePath, entry.result.contentHash]);
  }

  public async verifyReusedSources(): Promise<void> {
    const changed: string[] = [];
    for (const entry of this.entries.values()) {
      this.verificationReads += 1;
      const verification = await verifySourceUnchangedBeforeCommit(
        entry.canonicalRoot,
        entry.relativePath,
        entry.result.contentHash,
        DEFAULT_MAX_SOURCE_FILE_BYTES
      );
      if (!verification.matches) changed.push(entry.relativePath);
    }
    if (changed.length > 0) {
      throw new SourceSnapshotChangedError(changed);
    }
  }

  public getStats(): { physicalReads: number; cacheHits: number; verificationReads: number } {
    return {
      physicalReads: this.physicalReads,
      cacheHits: this.cacheHits,
      verificationReads: this.verificationReads,
    };
  }
}

/**
 * Safely reads, verifies against indexed fingerprints, extracts line ranges, and redacts secrets
 * from project source or documentation files without leaving large buffers resident.
 */
export async function readVerifiedRedactedExcerpt(
  canonicalRoot: string,
  storage: Pick<StageStorageFacade, "getFileByPath" | "getClassificationsByFileIds" | "getParseResultsByFileIds">,
  req: ExcerptReadRequest,
  onStaleDetected?: (relativePath: string) => void,
  sourceCache?: ContextSourceReadCache
): Promise<ExcerptReadOutcome> {
  const maxBytes = Math.min(req.maxBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES, DEFAULT_MAX_SOURCE_FILE_BYTES);

  const fileRec = await storage.getFileByPath(req.relativePath);
  if (!fileRec || fileRec.fileId !== req.fileId) {
    return {
      ok: false,
      stale: true,
      skippedReason: "file_not_in_index",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: req.startLine ?? 1,
      endLine: req.endLine ?? 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }

  const classifications = await storage.getClassificationsByFileIds([req.fileId]);
  const cls = classifications[0] ?? null;

  if (isSensitivePath(req.relativePath, cls?.artifactKind ?? null)) {
    return {
      ok: false,
      stale: false,
      skippedReason: "excluded_sensitive_file",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: true, redactionCount: 1, categories: ["sensitive_file_excluded"] },
    };
  }

  const sourceRead = sourceCache
    ? await sourceCache.read(canonicalRoot, req.fileId, req.relativePath, maxBytes)
    : {
        result: await readBoundedSourceFile(canonicalRoot, req.relativePath, maxBytes),
        bytesRead: 0,
      };
  const readRes = sourceRead.result;
  if (readRes.kind === "missing") {
    onStaleDetected?.(req.relativePath);
    return {
      ok: false,
      stale: true,
      skippedReason: "file_missing_on_disk",
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }
  if (readRes.kind !== "ok") {
    return {
      ok: false,
      stale: false,
      skippedReason: readRes.reason,
      fileId: req.fileId,
      relativePath: req.relativePath,
      startLine: 1,
      endLine: 1,
      sourceFingerprint: null,
      text: "",
      bytesRead: 0,
      redaction: { redacted: false, redactionCount: 0, categories: [] },
    };
  }

  // Verify content hash against ParseResult (for source code) or explicit/indexed hash
  let expectedHash = req.expectedContentHash ?? null;
  if (!expectedHash) {
    const parses = await storage.getParseResultsByFileIds([req.fileId]);
    if (parses[0]?.contentHash) {
      expectedHash = parses[0].contentHash;
    } else if (fileRec.contentHash) {
      expectedHash = fileRec.contentHash;
    }
  }

  const isStale = expectedHash !== null && expectedHash !== readRes.contentHash;
  if (isStale) {
    onStaleDetected?.(req.relativePath);
    if (!req.allowStaleFallback) {
      return {
        ok: false,
        stale: true,
        skippedReason: "stale_source_fingerprint_mismatch",
        fileId: req.fileId,
        relativePath: req.relativePath,
        startLine: req.startLine ?? 1,
        endLine: req.endLine ?? 1,
        sourceFingerprint: readRes.contentHash,
        text: "",
        bytesRead: sourceCache ? sourceRead.bytesRead : readRes.sizeBytes,
        redaction: { redacted: false, redactionCount: 0, categories: [] },
      };
    }
  }

  const fullRedaction = req.redactBeforeSlicing ? (sourceCache?.sanitizedSource(readRes) ?? sanitizeSource(readRes.text)) : undefined;
  const lines = fullRedaction?.lines ?? readRes.text.split(/\r?\n/);
  const totalLines = lines.length;
  const rawStart = Math.max(1, req.startLine ?? 1);
  const rawEnd = Math.min(totalLines, Math.max(rawStart, req.endLine ?? Math.min(totalLines, rawStart + 79)));
  const snippetRaw = lines.slice(rawStart - 1, rawEnd).join("\n");
  const redacted = fullRedaction ? {...fullRedaction.redactionForRange(rawStart,rawEnd), text:snippetRaw} : redactSensitiveText(snippetRaw);

  return {
    ...(fullRedaction && {availableEndLine:fullRedaction.availableEndLine, redactionForRange:fullRedaction.redactionForRange}),
    ok: true,
    stale: isStale,
    fileId: req.fileId,
    relativePath: req.relativePath,
    startLine: rawStart,
    endLine: rawEnd,
    sourceFingerprint: readRes.contentHash,
    text: redacted.text,
    bytesRead: sourceCache ? sourceRead.bytesRead : readRes.sizeBytes,
    redaction: {
      redacted: redacted.redacted,
      redactionCount: redacted.redactionCount,
      categories: redacted.categories,
    },
  };
}
