import { isSensitivePath } from "../../security/secretRedactor";
export type InspectTarget =
  | { kind: "symbol"; symbolId: string }
  | { kind: "file"; relativePath: string }
  | { kind: "relationship"; fromNodeId: string; toNodeId: string };

export function inspectTarget(kind: string, item: Record<string, unknown>): InspectTarget | undefined {
  if (typeof item.relativePath === "string" && isSensitivePath(item.relativePath)) return;
  if (kind === "relationship" && typeof item.fromNodeId === "string" && typeof item.toNodeId === "string") {
    return { kind, fromNodeId: item.fromNodeId, toNodeId: item.toNodeId };
  }
  const symbolId = item.symbolId ?? (item.entityType === "symbol" ? item.entityId : undefined);
  if (typeof symbolId === "string") return { kind: "symbol", symbolId };
  if (typeof item.relativePath === "string") return { kind: "file", relativePath: item.relativePath };
}

export function summarizeContinuation(pack: Record<string, unknown>, targets: Array<InspectTarget | undefined>) {
  const unique = new Map<string, InspectTarget>();
  for (const target of targets) {
    if (target) unique.set(JSON.stringify(target), target);
  }
  return {
    projectIndexRevision: pack.projectIndexRevision,
    graphRevision: pack.graphRevision,
    targets: [...unique.values()].slice(0, 3),
    additionalTargetCount: Math.max(0, unique.size - 3),
  };
}

export interface DeferredEvidence {
  kind: string;
  item: Record<string, unknown>;
}

// The continuation endpoint uses this same boundary for delivery and previews.
export function pageBoundary(items: DeferredEvidence[], start: number, id: string, projectId: string,
  project: unknown, maxTokens: number, signal?: AbortSignal) {
  const empty = { apiVersion: 1, project, projectId, evidence: [], complete: "unknown", nextCursor: null };
  let bytes = Buffer.byteLength(JSON.stringify(empty));
  for (let index = start; index < items.length; index++) {
    signal?.throwIfAborted();
    bytes += Buffer.byteLength(JSON.stringify(items[index])) + Number(index > start);
    const cursor = index + 1 < items.length ? id + "." + (index + 1) : null;
    const total = bytes + Buffer.byteLength(JSON.stringify(cursor)) - 4;
    if (total > maxTokens * 4) return { end: index, minimumTokens: Math.ceil(total / 4) };
  }
  return { end: items.length, minimumTokens: 0 };
}

export function previewContinuation(items: DeferredEvidence[], id: string, projectId: string, project: unknown,
  maxTokens: number, missingRequired: string[]) {
  const { end, minimumTokens } = pageBoundary(items, 0, id, projectId, project, maxTokens);
  function describe(rows: DeferredEvidence[], offset = 0) {
    const descriptions: Array<{kind: string; relativePath?: string; facet?: string; cursor?: string}> = [];
    // Surface specific framework proof before generic source anchors on the same page.
    const priority = (row: DeferredEvidence) => row.kind === "framework"
      ? (["response_interceptors", "request_interceptors", "retry_calls"].includes(String(row.item.facet)) ? 0 : 1)
      : (row.kind === "excerpt" || row.item.verifiedSite ? 2 : 3);
    for (const row of [...rows].sort((a, b) => priority(a) - priority(b))) {
      const {kind, item} = row;
      const relativePath = item.relativePath ?? (item.verifiedSite as {source?: {relativePath?: string}})?.source?.relativePath;
      if (typeof relativePath !== "string" || isSensitivePath(relativePath)) continue;
      if (descriptions.some(row => row.relativePath === relativePath)) continue;
      descriptions.push({kind, relativePath, ...(offset ? {cursor: id + "." + (offset + rows.indexOf(row))} : {}), ...(kind === "framework" && typeof item.facet === "string" ? {facet: item.facet} : {})});
      if (descriptions.length === 2) break;
    }
    return descriptions.length ? descriptions : rows.slice(0, 1).map(({kind}) => ({kind}));
  }
  return { maxTokens, nextPage: describe(items.slice(0, end)),
    ...(end === 0 ? {retryFirstItemAtTokens: minimumTokens} : {}),
    later: describe(items.slice(end || 1), end || 1), missingRequired: [...new Set(missingRequired)].slice(0, 3) };
}
