import { pageBoundary, type DeferredEvidence } from "../utils/indexer/knowledge/evidenceContinuation";
import { verifySourceUnchangedBeforeCommit } from "../utils/indexer/stages/sourceReader";
import { LocalApiError } from "./skillTypes";

// Internal delivery constraint survives object spread but never JSON serialization.
export const focusedByteLimit = Symbol("focusedByteLimit");

interface EvidenceSnapshot {
  projectId: string;
  consistency: string;
  expiresAt: number;
  items: DeferredEvidence[];
  bytes: number;
  maxBytes?: number;
  anchor?: {relativePath:string; sourceFingerprint:string}[];
}

/** Project-scoped, bounded snapshots of already sanitized static omissions.
 * Cursors are replayable. Reading one never mutates its position. */
export class EvidencePages {
  private readonly entries = new Map<string, EvidenceSnapshot>();
  private bytes = 0;

  remember(id: string, projectId: string, consistency: string, items: DeferredEvidence[], maxBytes?: number, anchor?: EvidenceSnapshot["anchor"]): void {
    const bytes = Buffer.byteLength(JSON.stringify(items), "utf8");
    if (bytes > 4 * 1024 * 1024) throw new LocalApiError("BUDGET_EXCEEDED", "Continuation exceeds the snapshot limit.");
    while (this.entries.size >= 32 || this.bytes + bytes > 4 * 1024 * 1024) {
      const first = this.entries.entries().next().value!;
      this.bytes -= first[1].bytes;
      this.entries.delete(first[0]);
    }
    this.entries.set(id, { projectId, consistency, items: structuredClone(items), bytes, maxBytes, anchor, expiresAt: Date.now() + 10 * 60_000 });
    this.bytes += bytes;
  }

  async read(cursor: string, projectId: string, consistency: string, root: string, maxTokens: number, signal: AbortSignal | undefined, project: unknown) {
    const [id, offset] = cursor.split(".");
    const snapshot = this.entries.get(id);
    const index = Number(offset);
    if (cursor !== id + "." + index || !snapshot || snapshot.expiresAt <= Date.now() || snapshot.projectId !== projectId || !Number.isSafeInteger(index) || index < 0 || index >= snapshot.items.length) {
      throw new LocalApiError("EXCERPT_UNAVAILABLE", "Continuation unavailable. Repeat the original query.");
    }
    if (snapshot.consistency !== consistency) throw new LocalApiError("PROJECT_INDEX_NOT_READY", "Continuation revision changed. Repeat the original query.");
    maxTokens = Math.min(maxTokens, (snapshot.maxBytes ?? Infinity) / 4);
    const { end, minimumTokens } = pageBoundary(snapshot.items, index, id, projectId, project, maxTokens, signal);
    const evidence = snapshot.items.slice(index, end);
    const next = end === index ? index + 1 : end;
    const result = { ...(snapshot.maxBytes ? {[focusedByteLimit]:Math.floor(maxTokens*4)} : {}), projectId, evidence, complete: "unknown", nextCursor: next < snapshot.items.length ? id + "." + next : null };
    if (end === index) {
      evidence.push({kind: "omission", item: {reason: "item_exceeds_page_budget", retryCursor: cursor, minimumTokens}});
      const minimum = Math.ceil(Buffer.byteLength(JSON.stringify({apiVersion: 1, project, ...result})) / 4);
      if (minimum > maxTokens) throw new LocalApiError("BUDGET_EXCEEDED", "The omission and retry cursor exceed this page budget.", {details: {minimumTokens: minimum, cursor}});
    }
    const checked = new Set<string>();
    const pending: unknown[] = evidence.map(row => row.item);
    if (snapshot.anchor) pending.push(...snapshot.anchor);
    while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== "object") continue;
        const record = value as Record<string, unknown>;
        for (const child of Object.values(record)) if (child && typeof child === "object") pending.push(child);
        if (typeof record?.relativePath !== "string" || typeof record.sourceFingerprint !== "string") continue;
        const key = JSON.stringify([record.relativePath, record.sourceFingerprint]);
        if (checked.has(key)) continue;
        signal?.throwIfAborted();
        if (!(await verifySourceUnchangedBeforeCommit(root, record.relativePath, record.sourceFingerprint)).matches) {
          throw new LocalApiError("SOURCE_SNAPSHOT_CHANGED", "Source changed since the original request.", {retryable: true});
        }
        checked.add(key);
    }
    return result;
  }
}
