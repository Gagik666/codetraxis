import { previewContinuation, type DeferredEvidence } from "../utils/indexer/knowledge/evidenceContinuation";
import type { EvidenceObligationCoverage, TaskSufficiencySummary } from "../utils/indexer/knowledge/knowledgeTypes";
import { reconcileObligationsWithDelivery } from "../utils/indexer/knowledge/evidenceObligations";
import { LocalApiError } from "./skillTypes";

type NavigationList = "files" | "symbols" | "relationships" | "suggestedEntryPoints" | "sourceRanges" | "referenceSites";

interface NavigationPage {
  project: unknown;
  navigation: Partial<Record<NavigationList, Array<Record<string, unknown>>>> & {
    coverage: {
      verifiedRangeCount: number;
      status: string;
      complete: string;
      verifiedRelationshipCount: number;
      sufficiency?: TaskSufficiencySummary;
      taskEvidence?: unknown;
      taskEvidenceScope?: string;
      taskEvidenceDeferred?: boolean;
    };
    warnings?: string[];
    transportEvidence?: Record<string, unknown>;
    suggestedNextQuery?: unknown;
    continuation?: { cursor: string; omittedCount: number; preview?: unknown };
  };
}

export interface NavigationObligationContext {
  obligations?: EvidenceObligationCoverage[];
  excerptIdByRangeKey?: ReadonlyMap<string, string>;
  /** Evidence keys bound to required obligations; shed only after unrelated evidence. */
  protectedEvidence?: ReadonlySet<string>;
}

function collectDeliveredNavigationEvidenceIds(
  nav: NavigationPage["navigation"],
  excerptIdByRangeKey?: ReadonlyMap<string, string>
): Set<string> {
  const ids = new Set<string>();
  for (const f of nav.files ?? []) {
    if (typeof f.fileId === "number") ids.add(`file:${f.fileId}`);
  }
  for (const s of nav.symbols ?? []) {
    if (typeof s.symbolId === "string" && s.symbolId) ids.add(`sym:${s.symbolId}`);
    if (typeof s.fileId === "number") ids.add(`file:${s.fileId}`);
  }
  for (const r of nav.sourceRanges ?? []) {
    if (typeof r.fileId === "number") ids.add(`file:${r.fileId}`);
    if (Array.isArray(r.symbolIds)) {
      for (const sid of r.symbolIds) {
        if (typeof sid === "string" && sid) ids.add(`sym:${sid}`);
      }
    }
    if (
      excerptIdByRangeKey &&
      typeof r.fileId === "number" &&
      typeof r.startLine === "number" &&
      typeof r.endLine === "number" &&
      typeof r.sourceFingerprint === "string"
    ) {
      const key = `${r.fileId}:${r.startLine}:${r.endLine}:${r.sourceFingerprint}`;
      const exId = excerptIdByRangeKey.get(key);
      if (exId) ids.add(exId);
    }
  }
  for (const edge of nav.relationships ?? []) {
    if (edge.verifiedSite && typeof edge.edgeId === "string" && edge.edgeId) {
      ids.add(`edge:${edge.edgeId}`);
      if (typeof edge.fromNodeId === "string" && edge.fromNodeId) ids.add(edge.fromNodeId);
      if (typeof edge.toNodeId === "string" && edge.toNodeId) ids.add(edge.toNodeId);
    }
  }
  return ids;
}

export function fitNavigationPage(
  page: NavigationPage,
  deferred: DeferredEvidence[],
  cursor: string,
  maxTokens: number,
  obligationContext?: NavigationObligationContext
) {
  const nav = page.navigation;
  const budget = maxTokens * 4;
  let deferredTaskEvidence: unknown;
  function refresh() {
    nav.coverage.verifiedRangeCount = nav.sourceRanges?.length ?? 0;
    nav.coverage.verifiedRelationshipCount = nav.relationships?.filter(edge => edge.verifiedSite).length ?? 0;
    nav.coverage.status = nav.coverage.verifiedRangeCount ? "verified_ranges_available" :
      nav.coverage.verifiedRelationshipCount ? "verified_relationships_available" :
      nav.symbols?.length || nav.files?.length || nav.relationships?.length ? "indexed_anchors_only" : "no_evidence_retrieved";
    // Keep coverage.complete strictly "unknown": draining navigation pages never implies exhaustive coverage.
    nav.coverage.complete = "unknown";
    if (obligationContext?.obligations?.length) {
      const deliveredIds = collectDeliveredNavigationEvidenceIds(
        nav,
        obligationContext.excerptIdByRangeKey
      );
      const reconciled = reconcileObligationsWithDelivery(
        obligationContext.obligations,
        deliveredIds,
        {
          hasSerializedOmissions: deferred.length > 0,
          stripInternalIds: true,
        }
      );
      nav.coverage.sufficiency = reconciled.sufficiency;
      const taskEvidence = nav.coverage.taskEvidence ?? deferredTaskEvidence;
      if (taskEvidence && typeof taskEvidence === "object") {
        const te = taskEvidence as Record<string, unknown>;
        te.obligations = reconciled.obligations;
        te.sufficiency = reconciled.sufficiency;
        if (reconciled.sufficiency.status !== "sufficient" || !reconciled.sufficiency.exhaustive) {
          te.status = "partial";
        }
      }
    }
    if (deferred.length) nav.continuation = { cursor: cursor + ".0", omittedCount: deferred.length };
  }
  refresh();
  const size = () => Buffer.byteLength(JSON.stringify({apiVersion: 1, ...page}), "utf8");
  const preview = () => {
    const projectId = (page.project as {projectId?: string})?.projectId;
    if (!nav.continuation || !projectId) return;
    const rows = (nav.coverage.taskEvidence ?? deferredTaskEvidence) as {obligations?: EvidenceObligationCoverage[]} | undefined;
    const summary = previewContinuation(deferred, cursor, projectId, page.project, maxTokens,
      (rows?.obligations ?? []).filter(o => o.priority === "required" && o.status !== "satisfied").map(o => o.kind));
    nav.continuation.preview = summary;
    if (size() > budget) nav.continuation.preview = {...summary, nextPage: summary.nextPage.slice(0, 1), later: summary.later.slice(0, 1)};
    if (size() > budget) delete nav.continuation.preview;
  };
  if (size() <= budget) return preview();

  // Summaries and scoring diagnostics duplicate the primary evidence.
  for (const list of [nav.files, nav.symbols, nav.suggestedEntryPoints]) {
    for (const item of list ?? []) {
      if ("summary" in item) item.summary = "";
      if ("relevanceReasons" in item) item.relevanceReasons = [];
    }
  }
  if (size() > budget && nav.coverage.taskEvidence !== undefined) {
    deferredTaskEvidence = nav.coverage.taskEvidence;
    deferred.push({ kind: "metadata", item: { field: "taskEvidence", deliveryScope: "initial_page", value: deferredTaskEvidence } });
    delete nav.coverage.taskEvidence;
    delete nav.coverage.taskEvidenceScope;
    nav.coverage.taskEvidenceDeferred = true;
    refresh();
  }
  if (size() > budget && Array.isArray(nav.warnings) && nav.warnings.length > 3) {
    const fullWarnings = nav.warnings;
    nav.warnings = [...fullWarnings.slice(0, 3), `warnings_compacted:${fullWarnings.length - 3}`];
    deferred.push({ kind: "metadata", item: { field: "warnings", value: fullWarnings } });
    refresh();
  }
  // Shed optional transportEvidence before files, symbols, sourceRanges, or verified relationships
  // so compact transport pointers never displace primary navigation proof at tight budgets.
  if (size() > budget && nav.transportEvidence !== undefined) {
    const deferredTransport = nav.transportEvidence;
    delete nav.transportEvidence;
    deferred.push({ kind: "metadata", item: { field: "transportEvidence", value: deferredTransport } });
    refresh();
  }
  const order: NavigationList[] = ["referenceSites", "relationships", "symbols", "files", "suggestedEntryPoints", "sourceRanges"];
  const protectedKeys = obligationContext?.protectedEvidence;
  const keyOf = (list: NavigationList, item: Record<string, unknown>): string => {
    switch (list) {
      case "relationships": return `edge:${String(item.edgeId)}`;
      case "symbols":
      case "suggestedEntryPoints": return `sym:${String(item.symbolId)}`;
      case "files": return `file:${String(item.fileId)}`;
      case "sourceRanges":
        return obligationContext?.excerptIdByRangeKey?.get(`${item.fileId}:${item.startLine}:${item.endLine}:${item.sourceFingerprint}`) ?? "";
      default: return "";
    }
  };
  // Phase 0 sheds evidence unrelated to required obligations; phase 1 sheds everything else.
  // Verified relationships are never sacrificed here (the final loop is their only exit).
  for (const phase of protectedKeys?.size ? [0, 1] : [1]) {
    for (const key of order) {
      const list = nav[key];
      while (list?.length && size() > budget) {
        let index = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (key === "relationships" && list[i].verifiedSite) continue;
          if (phase === 0 && protectedKeys!.has(keyOf(key, list[i]))) continue;
          index = i;
          break;
        }
        if (index < 0) break;
        deferred.unshift({ kind: key, item: list.splice(index, 1)[0] });
        refresh();
      }
    }
  }
  while (nav.relationships?.length && size() > budget) {
    deferred.unshift({ kind: "relationships", item: nav.relationships.pop()! });
    refresh();
  }
  preview();
  if (size() > budget) {
    throw new LocalApiError("BUDGET_EXCEEDED", "Navigation metadata exceeds the requested budget.", {
      details: { requestedTokens: maxTokens, minimumTokens: Math.ceil(size() / 4) },
    });
  }
}
