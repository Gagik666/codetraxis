import { previewContinuation, inspectTarget, summarizeContinuation, type InspectTarget, type DeferredEvidence } from "./evidenceContinuation";
import { createHash } from "node:crypto";
import type { EvidenceObligationCoverage, TokenCounter } from "./knowledgeTypes";
import {
  collectDeliveredPackEvidenceIds,
  compactObligationsForEnvelope,
  reconcileObligationsWithDelivery,
} from "./evidenceObligations";

export class ContextBudgetTooSmallError extends Error {
  public readonly code = "CONTEXT_BUDGET_TOO_SMALL";
  constructor(
    public readonly minimumTokens: number,
    public readonly requestedTokens: number,
    public readonly largestEnvelopeFields: Array<{ field: string; estimatedTokens: number }> = []
  ) {
    super(`Context budget ${requestedTokens} is smaller than the minimum valid envelope ${minimumTokens}.`);
    this.name = "ContextBudgetTooSmallError";
  }
}

export interface BudgetedSelectionOptions {
  pageProject?: {projectId: string; summary: unknown};
  /** Internal comparison switch. All modes retain source reservation and final accounting. */
  selectionMode?: "legacy" | "bundles" | "marginal";
  /**
   * Optional outer response envelope wrapper (e.g. `{ apiVersion: 1, project, focusPaths, focusSymbols, contextPack }`).
   * When provided, final serialized budget enforcement accounts for the complete wrapped response.
   */
  responseWrapper?: (contextPack: Record<string, unknown>) => unknown;
}

type Facet = string;

interface Candidate {
  id: string;
  kind: string;
  facet: Facet;
  targets: string[];
  provenance: string[];
  dedupeKey: string;
  verified: boolean;
  inspect?: InspectTarget;
  item?: Record<string, unknown>;
  proofRole?: string;
  estimatedCost?: number;
  bindingKey?: string;
  /** Obligation evidence keys (`edge:`, `excerpt:`, `unit:`, `sym:`, `file:`, `structural:`) this candidate can satisfy. */
  evidenceKeys?: string[];
  sourceRange?: {
    relativePath: string;
    sourceFingerprint: string;
    startLine: number;
    endLine: number;
    associatedSymbolIds: string[];
  };
  apply: (output: Record<string, unknown>) => void;
}

export interface BudgetSelectionMetrics {
  candidateCount: number;
  deduplicatedCount: number;
  selectedCount: number;
  omittedCount: number;
  discoveredCount: number;
  verifiedCount: number;
  deliveredVerifiedCount: number;
  deferredCount: number;
  upstreamOmittedCount: number;
  iterations: number;
  serializedBytes: number;
  responseSerializedBytes: number;
  estimatedTokens: number;
  responseEstimatedTokens: number;
  durationMs: number;
  selectedByFacet: Record<string, number>;
  omittedByKind: Record<string, number>;
  compactedMetadataFields: string[];
  obligationBundlesAttempted: number;
  obligationBundlesComplete: number;
  obligationBundlesPartial: number;
}

const arr = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
const unique = (items: string[]): string[] => [...new Set(items.filter(Boolean))].sort();

function requested(pack: Record<string, unknown>): { facets: string[]; targets: string[] } {
  const plan = pack.taskPlan as Record<string, unknown> | undefined;
  return {
    facets: Array.isArray(plan?.requestedFacets)
      ? plan!.requestedFacets!.filter((v): v is string => typeof v === "string")
      : [],
    targets: arr(plan?.targets).flatMap((target) => [str(target.targetId), str(target.value)]),
  };
}

function facetFor(kind: string, item: Record<string, unknown>): string {
  if (kind === "runtime") return "runtime_evidence";
  if (kind === "structural" || kind === "framework") return "trigger_conditions";
  if (kind === "relationship" || kind === "graph") {
    const edge = str(item.edgeType);
    return edge.includes("call") || edge.includes("dispatch")
      ? "direct_callers"
      : edge.includes("depend") || edge.includes("import")
        ? "dependencies"
        : "usages";
  }
  if (kind === "excerpt") {
    const provenance = item.evidenceProvenance as Record<string, unknown> | undefined;
    return provenance?.kind === "reference_site" ? "direct_callers" : "static_evidence";
  }
  if (kind === "unit") return item.unitType === "symbol" ? "definition" : "identity";
  return "identity";
}

function targetsFor(item: Record<string, unknown>): string[] {
  const nodeIds = [str(item.fromNodeId), str(item.toNodeId)].flatMap((value) =>
    value ? [value, value.startsWith("sym:") ? value.slice(4) : value] : []
  );
  return unique([
    str(item.targetId),
    str(item.targetSymbolId),
    str(item.symbolId),
    str(item.entityId),
    str(item.title),
    str(item.referenceId),
    ...nodeIds,
    ...(Array.isArray(item.associatedSymbolIds)
      ? item.associatedSymbolIds.filter((v): v is string => typeof v === "string")
      : []),
  ]);
}

function provenanceFor(item: Record<string, unknown>): string[] {
  const verifiedSite = item.verifiedSite as
    | { referenceId?: unknown; source?: { sourceFingerprint?: unknown }; target?: { sourceFingerprint?: unknown } }
    | undefined;
  return unique([
    str(item.sourceFingerprint),
    str(item.sourceParseFingerprint),
    str(item.edgeId),
    str(item.sourceRecordId),
    str(item.referenceId),
    str(item.evidenceId),
    str((item.evidenceProvenance as Record<string, unknown> | undefined)?.referenceId),
    str(verifiedSite?.referenceId),
    str(verifiedSite?.source?.sourceFingerprint),
    str(verifiedSite?.target?.sourceFingerprint),
  ]);
}

function isVerifiedCandidate(kind: string, item: Record<string, unknown>): boolean {
  if (kind === "excerpt") {
    return item.stale !== true && str(item.sourceFingerprint).length > 0;
  }
  if (kind === "relationship") {
    const site = item.verifiedSite as Record<string, unknown> | undefined;
    return Boolean(site && typeof site === "object");
  }
  if (kind === "structural") {
    return item.status !== "stale" && str(item.sourceFingerprint).length > 0;
  }
  if (kind === "framework") {
    return str(item.sourceFingerprint).length > 0;
  }
  if (kind === "runtime") {
    return item.provenance === "runtime_observed";
  }
  return false;
}

function bindingIdentityFor(item: Record<string, unknown>): string {
  const provenance = item.evidenceProvenance as Record<string, unknown> | undefined;
  return unique([
    str(item.instanceId),
    str(item.bindingId),
    str(item.referenceId),
    str(provenance?.referenceId),
  ]).join("|");
}

function cloneBase(pack: Record<string, unknown>): Record<string, unknown> {
  const output = structuredClone(pack);
  for (const key of ["units", "relationships", "excerpts", "citations", "graphEvidence", "structuralSlices"]) {
    if (Array.isArray(output[key])) output[key] = [];
  }
  const priorOmissions = arr(output.omittedItems);
  const omissionsByReason: Record<string, number> = {};
  for (const omission of priorOmissions) {
    const reason = str(omission.reason) || "unspecified";
    omissionsByReason[reason] = (omissionsByReason[reason] ?? 0) + 1;
  }
  if (priorOmissions.length) {
    output.omittedItems = [];
    output.omissionSummary = {
      total: priorOmissions.length,
      byReason: omissionsByReason,
      detailsOmittedForBudget: true,
    };
  }
  const clearAdapter = (value: unknown) => {
    if (value && typeof value === "object") {
      const adapter = value as Record<string, unknown>;
      if (Array.isArray(adapter.evidence)) adapter.evidence = [];
      if (Array.isArray(adapter.instances)) adapter.instances = [];
    }
  };
  const fw = output.frameworkEvidence as Record<string, unknown> | undefined;
  const fwActivated = Array.isArray(fw?.activatedBy) ? (fw.activatedBy as unknown[]) : [];
  if (fw && fwActivated.includes("workflow_transport_link")) {
    // Materialize compact workflow Axios shell lazily only when an Axios item is actually selected,
    // so tight budgets (1500/2000t) never lose files or relationships to an empty adapter shell.
    delete output.frameworkEvidence;
  } else {
    clearAdapter(output.frameworkEvidence);
  }
  for (const adapter of arr(output.frameworkEvidenceAdapters)) clearAdapter(adapter);
  if (output.runtimeEvidence && typeof output.runtimeEvidence === "object") {
    const runtime = output.runtimeEvidence as Record<string, unknown>;
    runtime.items = [];
    runtime.selectedCount = 0;
  }
  delete output.agentVisiblePayloadEstimate;
  delete output.continuation;
  output.budgetSelection = {
    status: "partial",
    selectedCount: 0,
    omittedCount: 0,
    omissionReason: "serialized_budget",
    selectedByFacet: {},
    omittedByKind: {},
    candidateLimitReached: false,
    cancelled: false,
    discoveredCount: 0,
    verifiedCount: 0,
    deliveredCount: 0,
    deliveredVerifiedCount: 0,
    deferredCount: 0,
    upstreamOmittedCount: priorOmissions.length,
  };
  return output;
}

function candidateEvidenceKeys(kind: string, item: Record<string, unknown>): string[] {
  const keys: string[] = [];
  if (kind === "relationship" || kind === "graph") {
    if (str(item.edgeId)) keys.push(`edge:${str(item.edgeId)}`);
  } else if (kind === "excerpt") {
    if (str(item.excerptId)) keys.push(`excerpt:${str(item.excerptId)}`);
  } else if (kind === "unit") {
    if (str(item.unitId)) keys.push(`unit:${str(item.unitId)}`);
    if (item.entityType === "symbol" && str(item.entityId)) keys.push(`sym:${str(item.entityId)}`);
    if (item.entityType === "file" && typeof item.fileId === "number") keys.push(`file:${item.fileId}`);
  } else if (kind === "structural") {
    if (str(item.referenceId)) keys.push(`structural:${str(item.referenceId)}`);
  }
  return keys;
}

function addArrayCandidate(
  candidates: Candidate[],
  outputKey: string,
  kind: string,
  item: Record<string, unknown>,
  index: number
) {
  const id =
    str(item.evidenceId) ||
    str(item.excerptId) ||
    str(item.edgeId) ||
    str(item.unitId) ||
    str(item.citationId) ||
    `${kind}:${index}:${hash(item)}`;
  const bindingIdentity = unique([
    str(item.instanceId),
    str(item.bindingId),
    str(item.referenceId),
    str((item.evidenceProvenance as Record<string, unknown> | undefined)?.referenceId),
    str(item.relativePath),
    String(item.startOffset ?? ""),
    String(item.startLine ?? ""),
  ]);
  const content = { ...item };
  for (const key of ["evidenceId", "excerptId", "edgeId", "unitId", "citationId"]) delete content[key];

  const startLine = num(item.startLine);
  const endLine = num(item.endLine);
  const relPath = str(item.relativePath);
  const fingerprint = str(item.sourceFingerprint);
  const associatedSymbolIds = Array.isArray(item.associatedSymbolIds)
    ? item.associatedSymbolIds.filter((v): v is string => typeof v === "string")
    : [];

  candidates.push({
    id: `${kind}:${id}`,
    kind,
    item,
    verified: isVerifiedCandidate(kind, item),
    evidenceKeys: candidateEvidenceKeys(kind, item),
    inspect: inspectTarget(kind, item),
    facet: facetFor(kind, item),
    targets: targetsFor(item),
    provenance: provenanceFor(item),
    proofRole: item.verifiedSite
      ? "verified_static_reference"
      : str((item.evidenceProvenance as Record<string, unknown> | undefined)?.kind),
    bindingKey: bindingIdentityFor(item),
    ...(kind === "excerpt" && relPath && fingerprint && startLine !== null && endLine !== null
      ? {
          sourceRange: {
            relativePath: relPath,
            sourceFingerprint: fingerprint,
            startLine,
            endLine,
            associatedSymbolIds,
          },
        }
      : {}),
    estimatedCost: Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(item), "utf8") / 4)),
    dedupeKey: `${kind}:${hash({ content, bindingIdentity })}`,
    apply: (output) => {
      const list = Array.isArray(output[outputKey]) ? (output[outputKey] as unknown[]) : [];
      list.push(item);
      output[outputKey] = list;
    },
  });
}

function collect(pack: Record<string, unknown>): Candidate[] {
  const out: Candidate[] = [];
  for (const [key, kind] of [
    ["units", "unit"],
    ["relationships", "relationship"],
    ["excerpts", "excerpt"],
    ["citations", "citation"],
    ["graphEvidence", "graph"],
    ["structuralSlices", "structural"],
  ] as const) {
    arr(pack[key]).forEach((item, index) => addArrayCandidate(out, key, kind, item, index));
  }
  const addAdapter = (adapter: Record<string, unknown>, arrayIndex: number | null) => {
    const adapterId = str(adapter.adapterId);
    arr(adapter.evidence).forEach((item, index) => {
      const id = str(item.evidenceId) || `${adapterId}:${index}`;
      out.push({
        id: `framework:${adapterId}:${id}`,
        kind: "framework",
        item: { ...item, adapterId, instance: arr(adapter.instances).find(instance => instance.instanceId === item.instanceId) },
        verified: isVerifiedCandidate("framework", item),
        inspect: inspectTarget("framework", item),
        facet: "trigger_conditions",
        targets: targetsFor(item),
        provenance: provenanceFor(item),
        bindingKey: bindingIdentityFor(item),
        dedupeKey: `framework:${adapterId}:${hash({ item, instanceId: item.instanceId, bindingId: item.bindingId, referenceId: item.referenceId })}`,
        apply: (output) => {
          let target =
            arrayIndex === null
              ? (output.frameworkEvidence as Record<string, unknown> | undefined)
              : arr(output.frameworkEvidenceAdapters)[arrayIndex];
          if (!target && arrayIndex === null) {
            target = {
              contractVersion: adapter.contractVersion,
              adapterId: adapter.adapterId,
              adapterVersion: adapter.adapterVersion,
              detected: true,
              activatedBy: adapter.activatedBy,
              instances: [],
              evidence: [],
            };
            output.frameworkEvidence = target;
          }
          if (!target) return;
          const list = Array.isArray(target.evidence) ? (target.evidence as unknown[]) : [];
          list.push(item);
          target.evidence = list;
          const instance = arr(adapter.instances).find((value) => value.instanceId === item.instanceId);
          if (instance) {
            const instances = Array.isArray(target.instances)
              ? (target.instances as Array<Record<string, unknown>>)
              : [];
            if (!instances.some((value) => value.instanceId === instance.instanceId)) instances.push(instance);
            target.instances = instances;
          }
        },
      });
    });
  };
  if (pack.frameworkEvidence && typeof pack.frameworkEvidence === "object") {
    addAdapter(pack.frameworkEvidence as Record<string, unknown>, null);
  }
  arr(pack.frameworkEvidenceAdapters).forEach((adapter, index) => addAdapter(adapter, index));
  const runtime = pack.runtimeEvidence as Record<string, unknown> | undefined;
  arr(runtime?.items).forEach((item, index) => {
    const id = str(item.eventId) || `runtime:${index}`;
    out.push({
      id: `runtime:${id}`,
      kind: "runtime",
      item,
      verified: isVerifiedCandidate("runtime", item),
      facet: "runtime_evidence",
      targets: targetsFor(item),
      provenance: provenanceFor(item),
      dedupeKey: `runtime:${id}`,
      apply: (output) => {
        const target = output.runtimeEvidence as Record<string, unknown>;
        const list = Array.isArray(target.items) ? (target.items as unknown[]) : [];
        list.push(item);
        target.items = list;
        target.selectedCount = list.length;
      },
    });
  });
  return out;
}

interface SerializedMeasurement {
  packBytes: number;
  packTokens: number;
  responseBytes: number;
  responseTokens: number;
}

function finalizeEstimate(
  output: Record<string, unknown>,
  counter: TokenCounter,
  maxTokens: number,
  responseWrapper?: (pack: Record<string, unknown>) => unknown
): SerializedMeasurement {
  let last = "";
  let packBytes = 0;
  let packTokens = 0;
  let responseBytes = 0;
  let responseTokens = 0;
  output.tokenBudget = maxTokens;

  for (let pass = 0; pass < 8; pass++) {
    const packSerialized = JSON.stringify(output);
    packBytes = Buffer.byteLength(packSerialized, "utf8");
    packTokens = counter.countTokens(packSerialized);

    if (responseWrapper) {
      const fullSerialized = JSON.stringify(responseWrapper(output));
      responseBytes = Buffer.byteLength(fullSerialized, "utf8");
      responseTokens = counter.countTokens(fullSerialized);
    } else {
      responseBytes = packBytes;
      responseTokens = packTokens;
    }

    output.estimatedTokenCount = responseTokens;
    output.agentVisiblePayloadEstimate = {
      serializedBytes: packBytes,
      estimatedTokens: packTokens,
      ...(responseWrapper
        ? {
            responseSerializedBytes: responseBytes,
            responseEstimatedTokens: responseTokens,
            includesResponseEnvelope: true,
          }
        : {}),
      estimator: counter.name,
      isExact: counter.isExact,
      includesRuntimeEvidence: Boolean(output.runtimeEvidence),
      requestedTokenBudget: maxTokens,
      withinRequestedTokenBudget: responseTokens <= maxTokens,
    };

    const signature = `${packBytes}:${packTokens}:${responseBytes}:${responseTokens}`;
    if (signature === last) break;
    last = signature;
  }

  const finalPackSerialized = JSON.stringify(output);
  packBytes = Buffer.byteLength(finalPackSerialized, "utf8");
  packTokens = counter.countTokens(finalPackSerialized);
  if (responseWrapper) {
    const finalFullSerialized = JSON.stringify(responseWrapper(output));
    responseBytes = Buffer.byteLength(finalFullSerialized, "utf8");
    responseTokens = counter.countTokens(finalFullSerialized);
  } else {
    responseBytes = packBytes;
    responseTokens = packTokens;
  }
  return { packBytes, packTokens, responseBytes, responseTokens };
}

function envelopeBreakdown(
  output: Record<string, unknown>,
  counter: TokenCounter,
  responseWrapper?: (pack: Record<string, unknown>) => unknown
): Array<{ field: string; estimatedTokens: number }> {
  const fields = Object.entries(output).map(([field, value]) => ({
    field,
    estimatedTokens: counter.countTokens(JSON.stringify(value)),
  }));
  if (responseWrapper) {
    const fullTokens = counter.countTokens(JSON.stringify(responseWrapper(output)));
    const packTokens = counter.countTokens(JSON.stringify(output));
    const wrapperTokens = Math.max(0, fullTokens - packTokens);
    if (wrapperTokens > 0) {
      fields.push({ field: "responseEnvelope", estimatedTokens: wrapperTokens });
    }
  }
  return fields
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.field.localeCompare(b.field))
    .slice(0, 8);
}

function appendReason(value: unknown, reason: string): string[] {
  return unique([
    ...(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []),
    reason,
  ]);
}

interface VerifiedRange {
  relativePath: string;
  sourceFingerprint: string;
  startLine: number;
  endLine: number;
}

/** Containment alone permits sharing source text. Binding identities remain separate. */
export function containsVerifiedRange(outer: VerifiedRange, inner: VerifiedRange): boolean {
  return outer.relativePath === inner.relativePath && outer.sourceFingerprint === inner.sourceFingerprint &&
    outer.startLine <= inner.startLine && outer.endLine >= inner.endLine;
}

function isSubsumedOverlap(candidate: Candidate, selectedRanges: Candidate[]): boolean {
  const r = candidate.sourceRange;
  if (!r) return false;
  for (const existing of selectedRanges) {
    const er = existing.sourceRange;
    if (!er) continue;
    if (containsVerifiedRange(er, r)) {
      const candidateHasDistinctBinding =
        Boolean(candidate.bindingKey) && candidate.bindingKey !== existing.bindingKey;
      const addsSymbol = r.associatedSymbolIds.some((sym) => !er.associatedSymbolIds.includes(sym));
      if (!candidateHasDistinctBinding && !addsSymbol) return true;
    }
  }
  return false;
}

function hasPartialOverlap(candidate: Candidate, selectedRanges: Candidate[]): boolean {
  const r = candidate.sourceRange;
  if (!r) return false;
  if (candidate.bindingKey) return false;
  for (const existing of selectedRanges) {
    const er = existing.sourceRange;
    if (!er) continue;
    if (er.relativePath !== r.relativePath || er.sourceFingerprint !== r.sourceFingerprint) continue;
    if (er.startLine <= r.endLine && r.startLine <= er.endLine) return true;
  }
  return false;
}

function compactCoverageFacets(coverage: Record<string, unknown>): Record<string, unknown> {
  const compacted = structuredClone(coverage);
  for (const target of arr(compacted.targets)) {
    const facets = target.facets as Record<string, unknown> | undefined;
    if (!facets || typeof facets !== "object") continue;
    for (const rawFacet of Object.values(facets)) {
      if (!rawFacet || typeof rawFacet !== "object") continue;
      const facet = rawFacet as Record<string, unknown>;
      delete facet.supportedSemantics;
      const scope = facet.scope as Record<string, unknown> | undefined;
      if (scope && typeof scope === "object") {
        facet.scope = { runtimeCompleteness: scope.runtimeCompleteness ?? "not_inferred" };
      }
      const verification = facet.verification as Record<string, unknown> | undefined;
      if (verification && typeof verification === "object") {
        delete verification.provenance;
      }
    }
  }
  return compacted;
}

function summarizeCoverageTargetsOnly(coverage: Record<string, unknown>): Record<string, unknown> {
  const targets = arr(coverage.targets).map((target) => ({
    symbolId: target.symbolId,
    symbolName: target.symbolName,
    ...(target.method ? { method: target.method } : {}),
    ...(target.endpointPath ? { endpointPath: target.endpointPath } : {}),
    definition: target.definition,
    ...(target.methodEvidence ? { methodEvidence: target.methodEvidence } : {}),
    ...(target.endpoint ? { endpoint: target.endpoint } : {}),
    directCallers: target.directCallers,
    ...(target.higherLevelCallers ? { higherLevelCallers: target.higherLevelCallers } : {}),
  }));
  const obligations = Array.isArray(coverage.obligations)
    ? compactObligationsForEnvelope(coverage.obligations as EvidenceObligationCoverage[])
    : undefined;
  return {
    status: coverage.status === "complete" ? "partial" : (coverage.status ?? "partial"),
    targets,
    limits: coverage.limits ?? { budgetExceeded: true },
    ...(obligations ? { obligations } : {}),
    ...(coverage.sufficiency ? { sufficiency: coverage.sufficiency } : {}),
    facetsDeferred: true,
  };
}

function summarizeCoverageMinimal(coverage: Record<string, unknown>): Record<string, unknown> {
  const limits = (coverage.limits && typeof coverage.limits === "object"
    ? { ...(coverage.limits as Record<string, unknown>), budgetExceeded: true }
    : { budgetExceeded: true });
  return {
    status: "partial",
    targetCount: arr(coverage.targets).length,
    limits,
    ...(coverage.sufficiency ? { sufficiency: coverage.sufficiency } : {}),
    ...(Array.isArray(coverage.obligations) && coverage.obligations.length > 0
      ? { obligationsDeferred: true }
      : {}),
    detailsDeferred: true,
  };
}

function compactBaseEnvelope(
  base: Record<string, unknown>,
  originalPack: Record<string, unknown>,
  maxTokens: number,
  counter: TokenCounter,
  responseWrapper?: (pack: Record<string, unknown>) => unknown
): {
  compactedFields: string[];
  deferredMetadata: DeferredEvidence[];
  omissionSummary: { total: number; byReason: Record<string, number>; detailsOmittedForBudget: boolean };
} {
  const compactedFields: string[] = [];
  const deferredMetadata: DeferredEvidence[] = [];
  const summary = (base.omissionSummary ?? {
    total: 0,
    byReason: {},
    detailsOmittedForBudget: true,
  }) as { total: number; byReason: Record<string, number>; detailsOmittedForBudget: boolean };

  const recordCompaction = (field: string, reasonKey: string, deferredItem?: Record<string, unknown>) => {
    if (!compactedFields.includes(field)) compactedFields.push(field);
    summary.byReason[reasonKey] = (summary.byReason[reasonKey] ?? 0) + 1;
    summary.total++;
    base.omissionSummary = summary;
    if (deferredItem) {
      deferredMetadata.push({ kind: "metadata", item: deferredItem });
    }
  };

  // Tier 0: Remove internal diagnostic fields that duplicate primary evidence or are profiler-only.
  for (const field of [
    "taskPlanExecution",
    "tokenBreakdown",
    "structuralSliceMetrics",
    "graphEvidenceDroppedCounts",
  ]) {
    if (base[field] !== undefined) {
      delete base[field];
      if (!compactedFields.includes(field)) compactedFields.push(field);
    }
  }

  // Strip verbose diagnostic metrics from framework adapter shells (preserve limitations, coverage, omissions).
  const stripAdapterDiagnostics = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const adapter = value as Record<string, unknown>;
    if (adapter.metrics !== undefined) {
      delete adapter.metrics;
      if (!compactedFields.includes("frameworkAdapterMetrics")) compactedFields.push("frameworkAdapterMetrics");
    }
  };
  stripAdapterDiagnostics(base.frameworkEvidence);
  for (const adapter of arr(base.frameworkEvidenceAdapters)) stripAdapterDiagnostics(adapter);

  // Deduplicate/group noisy per-root graph_expansion_truncated diagnostics into a single summary warning.
  if (Array.isArray(base.warnings)) {
    const rawWarnings = base.warnings.filter((w): w is string => typeof w === "string");
    const graphTruncWarnings = rawWarnings.filter((w) => w.startsWith("graph_expansion_truncated:"));
    if (graphTruncWarnings.length > 1) {
      const kept = rawWarnings.filter((w) => !w.startsWith("graph_expansion_truncated:"));
      kept.push(`graph_expansion_truncated:${graphTruncWarnings.length}_roots`);
      base.warnings = kept;
      if (!compactedFields.includes("warnings.graphExpansion")) {
        compactedFields.push("warnings.graphExpansion");
      }
    }
  }

  // Make verbose TaskPlan optional/omitted in default agent-visible envelope so budget goes to verified evidence.
  if (base.taskPlan !== undefined) {
    delete base.taskPlan;
    if (!compactedFields.includes("taskPlan")) compactedFields.push("taskPlan");
  }

  // Always strip internal tracking IDs from obligation rows in the agent-visible envelope
  // (originalPack still retains full evidenceIds for exact delivery reconciliation).
  if (base.evidenceCoverage && typeof base.evidenceCoverage === "object") {
    const cov = base.evidenceCoverage as Record<string, unknown>;
    if (Array.isArray(cov.obligations)) {
      cov.obligations = compactObligationsForEnvelope(
        cov.obligations as EvidenceObligationCoverage[]
      );
    }
  }

  const measureBase = () => finalizeEstimate(structuredClone(base), counter, maxTokens, responseWrapper).responseTokens;
  const desiredBaseCeiling = Math.max(220, Math.min(Math.floor(maxTokens * 0.30), maxTokens - 500));

  // Step C1: Strip duplicated presentation fields from relevantFiles (summary, relevanceReasons) when tight.
  if (Array.isArray(base.relevantFiles) && measureBase() > desiredBaseCeiling) {
    let stripped = false;
    base.relevantFiles = arr(base.relevantFiles).map((file) => {
      const next = { ...file };
      if ("summary" in next) {
        delete next.summary;
        stripped = true;
      }
      if ("relevanceReasons" in next) {
        delete next.relevanceReasons;
        stripped = true;
      }
      return next;
    });
    if (stripped) {
      if (!compactedFields.includes("relevantFiles.summaries")) compactedFields.push("relevantFiles.summaries");
    }
  }

  // Step C2: Compact evidenceCoverage static facet boilerplate (preserves all target/facet statuses & counts).
  if (base.evidenceCoverage && typeof base.evidenceCoverage === "object" && measureBase() > desiredBaseCeiling) {
    base.evidenceCoverage = compactCoverageFacets(base.evidenceCoverage as Record<string, unknown>);
    if (!compactedFields.includes("evidenceCoverage.boilerplate")) {
      compactedFields.push("evidenceCoverage.boilerplate");
    }
  }

  const pushDeferredCoverageTargets = () => {
    if (deferredMetadata.some((entry) => entry.item.field === "evidenceCoverage.target")) return;
    const origCov = originalPack.evidenceCoverage as Record<string, unknown> | undefined;
    for (const target of arr(origCov?.targets)) {
      deferredMetadata.push({
        kind: "metadata",
        item: { field: "evidenceCoverage.target", value: compactCoverageFacets({ targets: [target] }).targets },
      });
    }
  };

  // Step C3: If still leaving insufficient evidence headroom, keep target statuses and defer verbose facets.
  const tightCeiling = Math.max(220, Math.min(Math.floor(maxTokens * 0.40), maxTokens - 380));
  if (base.evidenceCoverage && typeof base.evidenceCoverage === "object" && measureBase() > tightCeiling) {
    base.evidenceCoverage = summarizeCoverageTargetsOnly(base.evidenceCoverage as Record<string, unknown>);
    if (!compactedFields.includes("evidenceCoverage.facets")) compactedFields.push("evidenceCoverage.facets");
    pushDeferredCoverageTargets();
  }

  // Step C4: If still over severe ceiling, keep minimal coverage summary and defer full coverage targets/obligations.
  const severeCeiling = Math.max(200, Math.min(Math.floor(maxTokens * 0.45), maxTokens - 300));
  if (base.evidenceCoverage && typeof base.evidenceCoverage === "object" && measureBase() > severeCeiling) {
    const origCov = originalPack.evidenceCoverage as Record<string, unknown> | undefined;
    if (
      Array.isArray(origCov?.obligations) &&
      origCov.obligations.length > 0 &&
      !deferredMetadata.some((entry) => entry.item.field === "evidenceCoverage.obligations")
    ) {
      deferredMetadata.push({
        kind: "metadata",
        item: {
          field: "evidenceCoverage.obligations",
          value: compactObligationsForEnvelope(
            origCov.obligations as EvidenceObligationCoverage[]
          ),
        },
      });
    }
    base.evidenceCoverage = summarizeCoverageMinimal(base.evidenceCoverage as Record<string, unknown>);
    if (!compactedFields.includes("evidenceCoverage.targets")) compactedFields.push("evidenceCoverage.targets");
    pushDeferredCoverageTargets();
  }

  // Step C5: Compact verbose warnings and structuralSliceCoverage prose when still over severe ceiling.
  if (measureBase() > severeCeiling) {
    const currentWarnings = Array.isArray(base.warnings)
      ? base.warnings.filter((w): w is string => typeof w === "string")
      : [];
    if (currentWarnings.length > 4) {
      const critical = currentWarnings.filter(
        (w) =>
          w.startsWith("excluded_sensitive_file:") ||
          w.startsWith("stale_") ||
          w.startsWith("focus_") ||
          w.startsWith("budgeted_")
      );
      const kept = unique([...critical, ...currentWarnings]).slice(0, 4);
      const compactedCount = currentWarnings.length - kept.length;
      if (compactedCount > 0) {
        kept.push(`warnings_compacted:${compactedCount}`);
        base.warnings = kept;
        if (!compactedFields.includes("warnings")) compactedFields.push("warnings");
        const omittedWarnings = currentWarnings.filter((w) => !kept.includes(w));
        for (let i = 0; i < omittedWarnings.length; i += 8) {
          deferredMetadata.push({
            kind: "metadata",
            item: { field: "warnings", value: omittedWarnings.slice(i, i + 8) },
          });
        }
      }
    }
    const structuralCov = base.structuralSliceCoverage as Record<string, unknown> | undefined;
    if (structuralCov && Array.isArray(structuralCov.limitations) && structuralCov.limitations.length > 1) {
      structuralCov.limitations = [
        "AST ancestry is structural evidence only, not proof of reachability or runtime execution.",
      ];
      if (!compactedFields.includes("structuralSliceCoverage.limitations")) {
        compactedFields.push("structuralSliceCoverage.limitations");
      }
    }
  }

  // Step C6: Trim relevantFiles count under extreme budget pressure (defer remaining files).
  const extremeCeiling = Math.max(200, Math.min(Math.floor(maxTokens * 0.55), maxTokens - 250));
  if (Array.isArray(base.relevantFiles) && base.relevantFiles.length > 4 && measureBase() > extremeCeiling) {
    const fullFiles = arr(base.relevantFiles);
    const keepCount = measureBase() > maxTokens - 180 ? 2 : 4;
    const keptFiles = fullFiles.slice(0, keepCount);
    const deferredFiles = fullFiles.slice(keepCount);
    base.relevantFiles = keptFiles;
    if (!compactedFields.includes("relevantFiles.deferred")) compactedFields.push("relevantFiles.deferred");
    for (const file of deferredFiles) {
      deferredMetadata.push({ kind: "files", item: file });
    }
  }

  // Step C7: Omit optional suggestedNextQuery and compact omissionSummary.byReason under extreme pressure.
  if (base.suggestedNextQuery !== undefined && measureBase() > Math.max(180, maxTokens - 180)) {
    delete base.suggestedNextQuery;
    if (!compactedFields.includes("suggestedNextQuery")) compactedFields.push("suggestedNextQuery");
  }
  if (base.omissionSummary && measureBase() > Math.max(180, maxTokens - 160)) {
    base.omissionSummary = {
      total: summary.total,
      detailsOmittedForBudget: true,
    };
    if (!compactedFields.includes("omissionSummary.byReason")) {
      compactedFields.push("omissionSummary.byReason");
    }
  }

  // Ensure recordCompaction helper is not unused: keep omissionSummary only when retrieval omissions exist.
  void recordCompaction;

  return { compactedFields, deferredMetadata, omissionSummary: summary };
}

function repairCoverage(
  output: Record<string, unknown>,
  originalPack: Record<string, unknown>,
  omitted: Candidate[],
  candidateLimitOmitted: number,
  upstreamOmittedCount: number
): void {
  const omittedTotal = omitted.length + candidateLimitOmitted;

  // Always reconcile obligation delivery state against actually delivered evidence in `output`
  // so verification/enumeration remain independent from budget delivery.
  const origCoverage = originalPack.evidenceCoverage as Record<string, unknown> | undefined;
  const coverage = output.evidenceCoverage as Record<string, unknown> | undefined;
  if (
    coverage &&
    typeof coverage === "object" &&
    Array.isArray(origCoverage?.obligations) &&
    origCoverage.obligations.length > 0
  ) {
    const deliveredIds = collectDeliveredPackEvidenceIds(output);
    const reconciled = reconcileObligationsWithDelivery(
      origCoverage.obligations as EvidenceObligationCoverage[],
      deliveredIds,
      {
        hasSerializedOmissions: omittedTotal > 0,
        stripInternalIds: true,
      }
    );
    coverage.sufficiency = reconciled.sufficiency;
    if (!coverage.obligationsDeferred) {
      coverage.obligations = reconciled.obligations;
    }
    if (
      reconciled.sufficiency.status !== "sufficient" ||
      !reconciled.sufficiency.exhaustive
    ) {
      coverage.status = "partial";
    }
  }

  if (omittedTotal === 0 && upstreamOmittedCount === 0) return;

  if (coverage && typeof coverage === "object") {
    const limits = coverage.limits as Record<string, unknown> | undefined;
    let coverageChanged = false;
    for (const target of arr(coverage.targets)) {
      const facets = target.facets as Record<string, unknown> | undefined;
      const targetId = str(target.symbolId);
      if (!facets) {
        if (omittedTotal > 0) coverageChanged = true;
        continue;
      }
      for (const [facetId, rawFacet] of Object.entries(facets)) {
        if (!rawFacet || typeof rawFacet !== "object") continue;
        const facet = rawFacet as Record<string, unknown>;
        const selection = facet.selection as Record<string, unknown> | undefined;
        if (!selection) continue;
        const normalized =
          facetId === "directCallers"
            ? "direct_callers"
            : facetId === "higherLevelCallers"
              ? "upward_call_chain"
              : facetId;
        if (normalized === "direct_callers") {
          const published = arr(output.relationships).filter((relationship) => {
            const edge = str(relationship.edgeType);
            const targetNode = str(relationship.toNodeId);
            return (
              (edge.includes("call") || edge.includes("dispatch")) &&
              (targetNode === targetId || targetNode === `sym:${targetId}`)
            );
          }).length;
          selection.selectedCount = Math.min(Number(selection.eligibleCount ?? published), published);
        }
        const eligibleRemaining = Math.max(
          0,
          Number(selection.eligibleCount ?? 0) - Number(selection.selectedCount ?? 0)
        );
        const targetOmitted = Math.min(
          eligibleRemaining,
          omitted.filter(
            (candidate) => candidate.facet === normalized && targetId !== "" && candidate.targets.includes(targetId)
          ).length
        );
        if (targetOmitted === 0) continue;
        selection.status = "partial";
        selection.omittedCount = eligibleRemaining;
        selection.omissionReasons = appendReason(selection.omissionReasons, "serialized_budget");
        coverageChanged = true;
      }
    }
    if (coverageChanged || omittedTotal > 0) {
      coverage.status = "partial";
      if (limits) limits.budgetExceeded = true;
    }
  }

  const structural = output.structuralSliceCoverage as Record<string, unknown> | undefined;
  const omittedStructural = omitted.filter((candidate) => candidate.kind === "structural").length;
  if (structural && omittedStructural) {
    structural.publishedCallsites = arr(output.structuralSlices).length;
    structural.omittedCallsites = Number(structural.omittedCallsites ?? 0) + omittedStructural;
    structural.limitations = appendReason(
      structural.limitations,
      "Some verified structural slices were omitted by the serialized output budget."
    );
  }

  for (const adapter of [output.frameworkEvidence, ...arr(output.frameworkEvidenceAdapters)]) {
    if (!adapter || typeof adapter !== "object") continue;
    const adapterPack = adapter as Record<string, unknown>;
    const selected = arr(adapterPack.evidence);
    for (const item of arr(adapterPack.coverage)) {
      const facet = str(item.facet);
      const count = selected.filter((evidence) => str(evidence.facet) === facet).length;
      item.selectedCount = count;
      if (count < Number(item.discoveredCount ?? 0)) {
        item.selection = "partial";
        item.omissionReasons = appendReason(item.omissionReasons, "serialized_budget");
      }
    }
  }

  const runtime = output.runtimeEvidence as Record<string, unknown> | undefined;
  const runtimeOmitted = omitted.filter((candidate) => candidate.kind === "runtime").length;
  if (runtime && runtimeOmitted) {
    runtime.selectedCount = arr(runtime.items).length;
    runtime.omittedCount = Number(runtime.omittedCount ?? 0) + runtimeOmitted;
  }

  const truncation = output.truncationMetadata as Record<string, unknown> | undefined;
  if (truncation && (omittedTotal > 0 || upstreamOmittedCount > 0)) {
    truncation.truncated = true;
    truncation.omittedCount = Number(truncation.omittedCount ?? 0) + omittedTotal;
  }
}

function candidatePriorityRank(candidate: Candidate): number {
  if (candidate.verified) {
    if (candidate.kind === "excerpt") return 1;
    if (candidate.kind === "relationship") return 2;
    if (candidate.kind === "structural") return 3;
    if (candidate.kind === "framework") return 4;
    if (candidate.kind === "runtime") return 5;
  }
  if (candidate.kind === "excerpt") return 6;
  if (candidate.kind === "relationship") return 7;
  if (candidate.kind === "unit") return 8;
  if (candidate.kind === "graph") return 9;
  return 10;
}

function verificationWeight(candidate: Candidate): number {
  if (candidate.verified) {
    switch (candidate.kind) {
      case "excerpt":
        return 10;
      case "relationship":
        return 9;
      case "structural":
      case "framework":
        return 7;
      case "runtime":
        return 7;
      default:
        return 5;
    }
  }
  switch (candidate.kind) {
    case "relationship":
      return 1.5;
    case "unit":
      return 1.2;
    case "graph":
      return 1.2;
    case "citation":
      return 0.4;
    default:
      return 1;
  }
}

interface PlannedSelectionObligation {
  id: string;
  required: boolean;
  kind: string;
  evidenceKeys: string[];
  bundle: Candidate[];
  cost: number;
}

function pathBundleOrder(bundle: Candidate[]): Candidate[] {
  // The obligation evaluator already bound these exact edge IDs to one verified
  // path. Reorder them into connected edges for useful partial delivery when the
  // complete path cannot fit; never infer a new path here.
  const remaining = [...bundle];
  const ordered: Candidate[] = [];
  while (remaining.length) {
    const next = ordered.length === 0
      ? remaining.slice().sort((a, b) => {
          const aHasPredecessor = remaining.some((candidate) =>
            candidate !== a && str(candidate.item?.toNodeId) !== "" &&
            str(candidate.item?.toNodeId) === str(a.item?.fromNodeId)
          );
          const bHasPredecessor = remaining.some((candidate) =>
            candidate !== b && str(candidate.item?.toNodeId) !== "" &&
            str(candidate.item?.toNodeId) === str(b.item?.fromNodeId)
          );
          return Number(aHasPredecessor) - Number(bHasPredecessor) || a.id.localeCompare(b.id);
        })[0]
      : remaining
          .filter((candidate) => {
            const previous = ordered[ordered.length - 1]?.item;
            return previous && str(previous.toNodeId) !== "" &&
              str(candidate.item?.fromNodeId) === str(previous.toNodeId);
          })
          .sort((a, b) => a.id.localeCompare(b.id))[0] ??
        remaining.slice().sort((a, b) => a.id.localeCompare(b.id))[0];
    ordered.push(next);
    remaining.splice(remaining.indexOf(next), 1);
  }
  return ordered;
}

/** Deterministic request-local selection over an already complete frozen candidate set. */
export function selectBudgetedAgentEvidence(
  pack: Record<string, unknown>,
  maxTokens: number,
  counter: TokenCounter,
  signal?: AbortSignal,
  scoringMode: "estimated" | "exact" = "estimated",
  continuationId?: string,
  options?: BudgetedSelectionOptions
): { pack: Record<string, unknown>; metrics: BudgetSelectionMetrics; deferred: DeferredEvidence[] } {
  if (signal?.aborted) throw new DOMException("Context selection aborted.", "AbortError");
  const started = performance.now();
  const responseWrapper = options?.responseWrapper;

  const base = cloneBase(pack);
  const { compactedFields, deferredMetadata } = compactBaseEnvelope(
    base,
    pack,
    maxTokens,
    counter,
    responseWrapper
  );

  const allCandidates = collect(pack);
  const raw = allCandidates.slice(0, 512);
  const candidateLimitOmitted = allCandidates.length - raw.length;
  const seen = new Set<string>();
  const acceptedExcerptRanges: Candidate[] = [];
  const candidates: Candidate[] = [];
  for (const candidate of raw) {
    if (seen.has(candidate.dedupeKey)) continue;
    if (candidate.kind === "excerpt" && isSubsumedOverlap(candidate, acceptedExcerptRanges)) continue;
    seen.add(candidate.dedupeKey);
    candidates.push(candidate);
    if (candidate.kind === "excerpt" && candidate.sourceRange) {
      acceptedExcerptRanges.push(candidate);
    }
  }
  const deduplicatedCount = raw.length - candidates.length;
  const verifiedTotalCount = candidates.filter((c) => c.verified).length;
  const upstreamOmissions = arr(pack.omittedItems);
  const upstreamOmittedCount = upstreamOmissions.length;
  const discoveredCount = allCandidates.length + upstreamOmittedCount;

  const req = requested(pack);
  const selected = new Set<string>();
  const selectedOrder: string[] = [];
  const selectedExcerptRanges: Candidate[] = [];
  const blocked = new Set<string>();
  const coveredFacets = new Set<string>();
  const coveredTargets = new Set<string>();
  const coveredProvenance = new Set<string>();

  let output = structuredClone(base);
  let iterations = 0;
  const minimum = finalizeEstimate(output, counter, maxTokens, responseWrapper);
  if (minimum.responseTokens > maxTokens) {
    throw new ContextBudgetTooSmallError(
      minimum.responseTokens,
      maxTokens,
      envelopeBreakdown(output, counter, responseWrapper)
    );
  }

  const tryAdd = (candidate: Candidate): boolean => {
    if (selected.has(candidate.id)) return false;
    const trial = structuredClone(output);
    candidate.apply(trial);
    iterations++;
    if (finalizeEstimate(trial, counter, maxTokens, responseWrapper).responseTokens > maxTokens) return false;
    output = trial;
    selected.add(candidate.id);
    selectedOrder.push(candidate.id);
    if (candidate.kind === "excerpt" && candidate.sourceRange) {
      selectedExcerptRanges.push(candidate);
    }
    coveredFacets.add(candidate.facet);
    for (const target of candidate.targets) coveredTargets.add(target);
    for (const provenance of candidate.provenance) coveredProvenance.add(provenance);
    return true;
  };

  const baseTokens = counter.countTokens(JSON.stringify(base));
  for (const candidate of candidates) {
    if (candidate.estimatedCost !== undefined) continue;
    const trial = structuredClone(base);
    candidate.apply(trial);
    candidate.estimatedCost = Math.max(1, counter.countTokens(JSON.stringify(trial)) - baseTokens);
  }

  const mandatorySelected = new Set<string>();
  const requiredProof = new Set(arr((pack.evidenceCoverage as Record<string, unknown> | undefined)?.obligations)
    .filter(ob => ob.priority === "required" && ob.kind === "source_proof" && ob.verification === "verified")
    .flatMap(ob => Array.isArray(ob.evidenceIds) ? ob.evidenceIds : []));
  const sourceChoices = candidates.filter(c => c.kind === "excerpt" && c.verified)
    .sort((a,b) => Number(requiredProof.has(b.id)) - Number(requiredProof.has(a.id)));
  const reservedProof = sourceChoices.find(tryAdd);
  if (reservedProof) mandatorySelected.add(reservedProof.id);
  const bundleStats = { attempted: 0, complete: 0, partial: 0 };

  const selectionMode = options?.selectionMode ?? "legacy";
  const obligationByCandidate = new Map<string, PlannedSelectionObligation[]>();
  const selectedEvidenceKeys = () => new Set(
    candidates
      .filter((candidate) => selected.has(candidate.id))
      .flatMap((candidate) => candidate.evidenceKeys ?? [])
  );

  const addObligationCandidate = (candidate: Candidate, obligation: PlannedSelectionObligation) => {
    const entries = obligationByCandidate.get(candidate.id) ?? [];
    entries.push(obligation);
    obligationByCandidate.set(candidate.id, entries);
  };

  // Pass 0: Obligation-driven selection. Spend budget on the marginal contribution to
  // unsatisfied REQUIRED obligations first, preferring cheap obligations (maximizes the number
  // satisfied), then optional ones. Path obligations are selected as one connected bundle when
  // affordable, otherwise as the longest affordable contiguous prefix from the first anchor.
  // Shared evidence is reused through `selected`, never duplicated, and only evidence that the
  // obligation evaluator bound to exact identities (`evidenceIds`) is ever considered.
  if (selectionMode !== "legacy") {
    const keyToCandidate = new Map<string, Candidate>();
    for (const candidate of candidates) {
      for (const key of candidate.evidenceKeys ?? []) {
        if (!keyToCandidate.has(key)) keyToCandidate.set(key, candidate);
      }
    }
    const planned = arr((pack.evidenceCoverage as Record<string, unknown> | undefined)?.obligations)
      .filter((ob) => ob.verification === "verified" && Array.isArray(ob.evidenceIds) && ob.evidenceIds.length > 0)
      .map((ob) => {
        const bundle: Candidate[] = [];
        for (const key of ob.evidenceIds as unknown[]) {
          const candidate = typeof key === "string" ? keyToCandidate.get(key) : undefined;
          if (candidate && candidate.verified !== undefined && !bundle.includes(candidate)) bundle.push(candidate);
        }
        const cost = bundle.reduce((sum, candidate) => sum + (candidate.estimatedCost ?? 1), 0);
        return {
          id: str(ob.obligationId),
          required: ob.priority === "required",
          kind: str(ob.kind),
          evidenceKeys: (ob.evidenceIds as unknown[]).filter((key): key is string => typeof key === "string"),
          bundle,
          cost,
        } satisfies PlannedSelectionObligation;
      })
      .filter((entry) => entry.bundle.length > 0)
      .sort(
        (a, b) =>
          Number(b.required) - Number(a.required) || a.cost - b.cost || a.id.localeCompare(b.id)
      );

    if (selectionMode === "marginal") {
      for (const entry of planned) for (const candidate of entry.bundle) addObligationCandidate(candidate, entry);
    }

    for (const entry of planned) {
      if (signal?.aborted) break;
      const missing = entry.bundle.filter((candidate) => !selected.has(candidate.id));
      if (missing.length === 0) continue;
      const isPath = entry.kind === "relationship_path";
      if (isPath) bundleStats.attempted++;
      const trial = structuredClone(output);
      for (const candidate of missing) candidate.apply(trial);
      iterations++;
      if (finalizeEstimate(trial, counter, maxTokens, responseWrapper).responseTokens <= maxTokens) {
        for (const candidate of missing) if (tryAdd(candidate)) mandatorySelected.add(candidate.id);
        if (isPath) bundleStats.complete++;
        continue;
      }
      // Complete bundle does not fit: keep the longest affordable contiguous prefix (path order),
      // otherwise the individually affordable items (cheapest first) for non-path obligations.
      const ordered = isPath
        ? pathBundleOrder(missing)
        : [...missing].sort((a, b) => (a.estimatedCost ?? 1) - (b.estimatedCost ?? 1) || a.id.localeCompare(b.id));
      let added = 0;
      for (const candidate of ordered) {
        if (tryAdd(candidate)) {
          mandatorySelected.add(candidate.id);
          added++;
        } else if (isPath) {
          break;
        }
      }
      if (isPath && added > 0) bundleStats.partial++;
    }
  }

  // Pass 0b: maximize marginal contribution to still-unsatisfied REQUIRED
  // obligations. A candidate that closes an obligation is worth more than one
  // that merely starts another, while shared evidence is counted once.
  for (let guard = 0; selectionMode === "marginal" && guard < 1024 && !signal?.aborted; guard++) {
    const deliveredKeys = selectedEvidenceKeys();
    const remaining = candidates.filter((candidate) => !selected.has(candidate.id) && !blocked.has(candidate.id));
    const scored = remaining
      .map((candidate) => {
        const obligations = obligationByCandidate.get(candidate.id) ?? [];
        let gain = 0;
        for (const obligation of obligations) {
          if (!obligation.required) continue;
          const missing = obligation.evidenceKeys.filter((key) => !deliveredKeys.has(key));
          if (!(candidate.evidenceKeys ?? []).some((key) => missing.includes(key))) continue;
          gain += missing.length === 1 ? 120 : 24 / missing.length;
        }
        if (gain === 0) return null;
        const cost = candidate.estimatedCost ?? 1;
        return { candidate, score: gain / cost, gain, cost };
      })
      .filter((entry): entry is { candidate: Candidate; score: number; gain: number; cost: number } => Boolean(entry))
      .sort((a, b) => b.score - a.score || b.gain - a.gain || a.cost - b.cost || a.candidate.id.localeCompare(b.candidate.id));
    const best = scored[0];
    if (!best || !tryAdd(best.candidate)) {
      if (best) blocked.add(best.candidate.id);
      break;
    }
    mandatorySelected.add(best.candidate.id);
  }

  // Pass 1a: Prioritize primary verified proof (verified static relationship + required path edges + verified source excerpt).
  const verifiedProofRel = candidates.find(
    (candidate) => candidate.proofRole === "verified_static_reference" && candidate.verified
  );
  if (verifiedProofRel && tryAdd(verifiedProofRel)) mandatorySelected.add(verifiedProofRel.id);
  const primaryVerifiedExcerpt = candidates.find(
    (candidate) => !selected.has(candidate.id) && candidate.kind === "excerpt" && candidate.verified
  );
  if (!reservedProof && primaryVerifiedExcerpt && tryAdd(primaryVerifiedExcerpt)) {
    mandatorySelected.add(primaryVerifiedExcerpt.id);
  }
  // Protect verified edges bound to required relationship_path obligations so unverified import edges
  // or optional framework evidence never displace essential workflow path proof.
  const requiredPathObs = arr(
    (pack.evidenceCoverage as Record<string, unknown> | undefined)?.obligations
  ).filter(
    (ob) =>
      ob.priority === "required" &&
      ob.kind === "relationship_path" &&
      ob.verification === "verified" &&
      Array.isArray(ob.evidenceIds) &&
      ob.evidenceIds.length > 0
  );
  if (requiredPathObs.length > 0) {
    const keyToRel = new Map<string, Candidate>();
    for (const candidate of candidates) {
      if (candidate.kind !== "relationship" || !candidate.verified) continue;
      for (const key of candidate.evidenceKeys ?? []) {
        if (!keyToRel.has(key)) keyToRel.set(key, candidate);
      }
    }
    for (const ob of requiredPathObs) {
      const pathCands: Candidate[] = [];
      for (const key of ob.evidenceIds as unknown[]) {
        const c = typeof key === "string" ? keyToRel.get(key) : undefined;
        if (c && !selected.has(c.id) && !pathCands.includes(c)) pathCands.push(c);
      }
      for (const c of pathBundleOrder(pathCands)) {
        if (tryAdd(c)) mandatorySelected.add(c.id);
      }
    }
  }

  // Pass 1b: Preserve complete evidenceCoverage targets and their verified excerpts/callers.
  const originalCoverage = pack.evidenceCoverage as Record<string, unknown> | undefined;
  for (const target of arr(originalCoverage?.targets)) {
    const symbolId = str(target.symbolId);
    const direct = (target.facets as Record<string, unknown> | undefined)?.directCallers as
      | Record<string, unknown>
      | undefined;
    const selection = direct?.selection as Record<string, unknown> | undefined;
    if (!symbolId || selection?.status !== "complete") continue;
    for (const candidate of candidates.filter(
      (choice) =>
        !selected.has(choice.id) &&
        choice.kind === "relationship" &&
        choice.facet === "direct_callers" &&
        choice.targets.includes(symbolId)
    )) {
      if (tryAdd(candidate)) mandatorySelected.add(candidate.id);
    }
  }

  for (const target of arr(originalCoverage?.targets)) {
    const symbolId = str(target.symbolId);
    const facets = target.facets as Record<string, unknown> | undefined;
    if (!symbolId || !facets) continue;
    const sourceExcerpt =
      candidates.find(
        (candidate) =>
          !selected.has(candidate.id) &&
          candidate.kind === "excerpt" &&
          candidate.verified &&
          candidate.targets.includes(symbolId) &&
          candidate.proofRole !== "reference_site"
      ) ??
      candidates.find(
        (candidate) =>
          !selected.has(candidate.id) && candidate.kind === "excerpt" && candidate.targets.includes(symbolId)
      );
    if (sourceExcerpt && tryAdd(sourceExcerpt)) mandatorySelected.add(sourceExcerpt.id);
    const callerExcerpt = candidates.find(
      (candidate) =>
        !selected.has(candidate.id) &&
        candidate.kind === "excerpt" &&
        candidate.targets.includes(symbolId) &&
        candidate.proofRole === "reference_site"
    );
    if (callerExcerpt && tryAdd(callerExcerpt)) mandatorySelected.add(callerExcerpt.id);
    for (const [facetId, rawFacet] of Object.entries(facets)) {
      if (!rawFacet || typeof rawFacet !== "object") continue;
      const selection = (rawFacet as Record<string, unknown>).selection as Record<string, unknown> | undefined;
      if (selection?.status !== "complete") continue;
      const normalized =
        facetId === "directCallers"
          ? "direct_callers"
          : facetId === "higherLevelCallers"
            ? "upward_call_chain"
            : facetId;
      for (const candidate of candidates.filter(
        (choice) => !selected.has(choice.id) && choice.facet === normalized && choice.targets.includes(symbolId)
      )) {
        if (tryAdd(candidate)) mandatorySelected.add(candidate.id);
      }
    }
  }

  // Pass 1c: Fair facet sufficiency pass (prefer verified evidence for each requested facet).
  for (const facet of req.facets) {
    if (signal?.aborted) break;
    const choices = candidates
      .filter((candidate) => !selected.has(candidate.id) && candidate.facet === facet)
      .sort((a, b) => Number(b.verified) - Number(a.verified) || candidatePriorityRank(a) - candidatePriorityRank(b));
    if (facet === "direct_callers") {
      const excerpt = choices.find((choice) => choice.kind === "excerpt");
      const relationship = excerpt
        ? choices.find(
            (choice) =>
              choice.kind === "relationship" &&
              choice.provenance.some((value) => excerpt.provenance.includes(value))
          )
        : choices.find((choice) => choice.kind === "relationship");
      for (const candidate of [relationship, excerpt]) {
        if (candidate && tryAdd(candidate)) mandatorySelected.add(candidate.id);
      }
      continue;
    }
    for (const candidate of choices) {
      if (tryAdd(candidate)) {
        mandatorySelected.add(candidate.id);
        break;
      }
    }
  }

  // Pass 1d: Target coverage pass (prefer verified evidence for each requested target).
  for (const target of req.targets) {
    if (signal?.aborted) break;
    if (coveredTargets.has(target)) continue;
    const choices = candidates
      .filter(
        (candidate) =>
          !selected.has(candidate.id) && (candidate.targets.includes(target) || candidate.targets.length === 0)
      )
      .sort((a, b) => Number(b.verified) - Number(a.verified) || candidatePriorityRank(a) - candidatePriorityRank(b));
    for (const candidate of choices) {
      if (tryAdd(candidate)) break;
    }
  }

  // Pass 2: Greedy value/cost selection prioritizing verified evidence & facet/target/provenance diversity.
  // When compact workflow Axios evidence is present, keep it strictly subordinate to verified workflow
  // relationships and excerpts while letting verified transport proof precede unverified import edges.
  const fwPackForPass2 = pack.frameworkEvidence as Record<string, unknown> | undefined;
  const fwActivatedForPass2 = Array.isArray(fwPackForPass2?.activatedBy)
    ? (fwPackForPass2.activatedBy as unknown[])
    : [];
  const hasCompactWorkflowAxios = Boolean(
    fwPackForPass2?.detected && fwActivatedForPass2.includes("workflow_transport_link")
  );
  let workflowAxiosPassRan = false;
  while (iterations < 1024 && !signal?.aborted) {
    const remaining = candidates.filter((candidate) => !selected.has(candidate.id) && !blocked.has(candidate.id));
    if (!remaining.length) break;
    let selectedVerifiedExcerpts = 0;
    let selectedVerifiedRels = 0;
    for (const id of selected) {
      const c = candidates.find((cand) => cand.id === id);
      if (!c || !c.verified) continue;
      if (c.kind === "excerpt") selectedVerifiedExcerpts++;
      else if (c.kind === "relationship") selectedVerifiedRels++;
    }
    const hasEssentialWorkflowRemaining =
      hasCompactWorkflowAxios &&
      ((selectedVerifiedRels < 3 && remaining.some((c) => c.verified && c.kind === "relationship")) ||
        (selectedVerifiedExcerpts < 3 && remaining.some((c) => c.verified && c.kind === "excerpt")));
    const pool = hasEssentialWorkflowRemaining
      ? remaining.filter((c) => c.kind !== "framework")
      : remaining;
    if (
      hasCompactWorkflowAxios &&
      !hasEssentialWorkflowRemaining &&
      !workflowAxiosPassRan
    ) {
      workflowAxiosPassRan = true;
      // Deliver compact verified Axios transport proof (retry + response interceptor, then service link
      // if budget permits) strictly after required path obligations and core verified workflow proof.
      const transportSlots: Array<{ facet: string; preferredKind?: string }> = [
        { facet: "retry_calls" },
        { facet: "response_interceptors" },
        { facet: "request_calls", preferredKind: "service_transport_callsite" },
      ];
      let addedTransport = 0;
      for (const slot of transportSlots) {
        if (signal?.aborted || addedTransport >= 2) break;
        const choice = remaining
          .filter(
            (candidate) =>
              !selected.has(candidate.id) &&
              !blocked.has(candidate.id) &&
              candidate.kind === "framework" &&
              candidate.verified &&
              candidate.item?.facet === slot.facet &&
              (!slot.preferredKind || candidate.item?.kind === slot.preferredKind)
          )
          .sort((a, b) => candidatePriorityRank(a) - candidatePriorityRank(b))[0];
        if (choice) {
          // Leave room for continuation metadata so compact Axios items do not get shed at rebuildFinal.
          const trial = structuredClone(output);
          choice.apply(trial);
          const est = finalizeEstimate(trial, counter, maxTokens, responseWrapper).responseTokens;
          if (est <= maxTokens - 90 && tryAdd(choice)) addedTransport++;
          else blocked.add(choice.id);
        }
      }
      continue;
    }
    const scored = pool
      .map((candidate) => {
        let cost =
          candidate.estimatedCost ?? Math.max(1, Math.ceil(Buffer.byteLength(candidate.id, "utf8") / 4));
        if (scoringMode === "exact") {
          const trial = structuredClone(output);
          candidate.apply(trial);
          cost = Math.max(
            1,
            counter.countTokens(JSON.stringify(trial)) - counter.countTokens(JSON.stringify(output))
          );
        }
        let gain =
          verificationWeight(candidate) +
          (coveredFacets.has(candidate.facet) ? 0 : 8) +
          candidate.targets.filter((target) => !coveredTargets.has(target)).length * 5 +
          candidate.provenance.filter((value) => !coveredProvenance.has(value)).length * 2;
        const obligationGain = (obligationByCandidate.get(candidate.id) ?? []).reduce((sum, obligation) => {
          const deliveredKeys = new Set(
            candidates.filter((selectedCandidate) => selected.has(selectedCandidate.id))
              .flatMap((selectedCandidate) => selectedCandidate.evidenceKeys ?? [])
          );
          const missing = obligation.evidenceKeys.filter((key) => !deliveredKeys.has(key));
          if (!missing.length) return sum;
          return sum + (obligation.required ? (missing.length === 1 ? 90 : 15 / missing.length) : 4 / missing.length);
        }, 0);
        gain += obligationGain;
        if (candidate.kind === "excerpt" && hasPartialOverlap(candidate, selectedExcerptRanges)) {
          gain *= 0.35;
        }
        // In Pass 2, keep verified workflow relationships/excerpts strictly ahead of unverified import noise.
        if (hasEssentialWorkflowRemaining && !candidate.verified) {
          gain *= 0.1;
        }
        return { candidate, score: gain / cost, cost };
      })
      .sort((a, b) => b.score - a.score || a.cost - b.cost || a.candidate.id.localeCompare(b.candidate.id));

    if (!scored[0] || !tryAdd(scored[0].candidate)) {
      const failed = scored.shift();
      if (failed) blocked.add(failed.candidate.id);
      else break;
    }
  }

  if (signal?.aborted) throw new DOMException("Context selection aborted.", "AbortError");

  const candidateById = new Map(candidates.map((c) => [c.id, c]));
  const selectedIds = new Set(selected);
  let selectedByFacet: Record<string, number> = {};
  let omittedByKind: Record<string, number> = {};
  let omitted: Candidate[] = [];
  let omittedCount = 0;
  let deliveredVerifiedCount = 0;
  let final: SerializedMeasurement = {
    packBytes: 0,
    packTokens: Number.POSITIVE_INFINITY,
    responseBytes: 0,
    responseTokens: Number.POSITIVE_INFINITY,
  };

  const upstream = upstreamOmissions.map((item) => ({
    kind: "omission",
    item: { reason: item.reason, target: inspectTarget("", item) },
  }));
  const overflowRemainder: Candidate[] = [];
  for (const candidate of allCandidates.slice(raw.length)) {
    if (seen.has(candidate.dedupeKey)) continue;
    seen.add(candidate.dedupeKey);
    overflowRemainder.push(candidate);
  }

  let deferred: DeferredEvidence[] = [];
  const rebuildFinal = (maxContinuationTargets = 3, dropEmptyAdapters = true) => {
    output = structuredClone(base);
    selectedByFacet = {};
    omittedByKind = {};
    deliveredVerifiedCount = 0;

    for (const candidate of candidates) {
      if (selectedIds.has(candidate.id)) {
        candidate.apply(output);
        selectedByFacet[candidate.facet] = (selectedByFacet[candidate.facet] ?? 0) + 1;
        if (candidate.verified) deliveredVerifiedCount++;
      } else {
        omittedByKind[candidate.kind] = (omittedByKind[candidate.kind] ?? 0) + 1;
      }
    }
    if (candidateLimitOmitted) omittedByKind.candidate_limit = candidateLimitOmitted;

    omitted = candidates.filter((candidate) => !selectedIds.has(candidate.id));
    omittedCount = omitted.length + candidateLimitOmitted;

    // Under budget pressure, remove unselected empty framework adapter shells so boilerplate doesn't crowd out evidence.
    if (dropEmptyAdapters && omittedCount > 0) {
      if (output.frameworkEvidence && typeof output.frameworkEvidence === "object") {
        const fw = output.frameworkEvidence as Record<string, unknown>;
        if (arr(fw.evidence).length === 0) {
          delete output.frameworkEvidence;
          if (!compactedFields.includes("frameworkEvidence.emptyShell")) {
            compactedFields.push("frameworkEvidence.emptyShell");
          }
        }
      }
      if (Array.isArray(output.frameworkEvidenceAdapters)) {
        const kept = arr(output.frameworkEvidenceAdapters).filter((adapter) => arr(adapter.evidence).length > 0);
        if (kept.length === 0) {
          delete output.frameworkEvidenceAdapters;
        } else {
          output.frameworkEvidenceAdapters = kept;
        }
      }
    }

    repairCoverage(output, pack, omitted, candidateLimitOmitted, upstreamOmittedCount);

    const hasPartialEvidence = omittedCount > 0 || upstreamOmittedCount > 0;
    output.budgetSelection = {
      status: hasPartialEvidence ? "partial" : "complete",
      selectedCount: selectedIds.size,
      omittedCount,
      omissionReason: omittedCount > 0 ? "serialized_budget" : null,
      selectedByFacet,
      omittedByKind,
      candidateLimitReached: candidateLimitOmitted > 0,
      cancelled: false,
      discoveredCount,
      verifiedCount: verifiedTotalCount,
      deliveredCount: selectedIds.size,
      deliveredVerifiedCount,
      deferredCount: omittedCount,
      ...(upstreamOmittedCount > 0 ? { upstreamOmittedCount } : {}),
      ...(compactedFields.length ? { compactedMetadataFields: [...compactedFields] } : {}),
    };

    deferred = [];
    const hasDeferredContinuation =
      omittedCount > 0 || upstream.length > 0 || (Boolean(continuationId) && deferredMetadata.length > 0);
    if (hasDeferredContinuation) {
      const remainder = [...omitted, ...overflowRemainder].sort(
        (a, b) => candidatePriorityRank(a) - candidatePriorityRank(b) || a.id.localeCompare(b.id)
      );
      const continuationSummary = summarizeContinuation(pack, [
        ...remainder.map((candidate) => candidate.inspect),
        ...upstream.map((row) => row.item.target),
      ]);
      const targets = continuationSummary.targets.slice(0, maxContinuationTargets);
      const trimmedTargets = continuationSummary.targets.length - targets.length;

      if (continuationId) {
        deferred = [
          ...remainder.map((candidate) => ({
            kind: candidate.kind,
            item: candidate.item ?? { evidenceId: candidate.id, reason: "inspect_original_facet" },
          })),
          ...deferredMetadata,
          ...upstream,
        ];
      }
      output.continuation = {
        projectIndexRevision: continuationSummary.projectIndexRevision,
        graphRevision: continuationSummary.graphRevision,
        targets,
        additionalTargetCount: continuationSummary.additionalTargetCount + trimmedTargets,
        ...(deferred.length ? { cursor: `${continuationId}.0` } : {}),
      };
      if (deferred.length && continuationId && options?.pageProject && maxTokens >= 2000) {
        const preview = previewContinuation(deferred, continuationId, options.pageProject.projectId,
          options.pageProject.summary, maxTokens, []);
        (output.continuation as Record<string, unknown>).preview = {
          ...preview, nextPage: preview.nextPage.slice(0, 1), later: preview.later.slice(0, 1),
        };
      }
      if (omittedCount > 0) {
        output.warnings = appendReason(output.warnings, "budgeted_evidence_selection_partial");
      }
    }

    final = finalizeEstimate(output, counter, maxTokens, responseWrapper);
  };

  rebuildFinal(3, true);

  // If continuation/repair pushed slightly past maxTokens, compact continuation targets before shedding evidence.
  if (final.responseTokens > maxTokens) {
    rebuildFinal(1, true);
  }
  if (final.responseTokens > maxTokens) {
    rebuildFinal(0, true);
  }

  // Shed lowest-priority unverified candidates first, then non-mandatory verified candidates, then mandatory.
  while (final.responseTokens > maxTokens && selectedIds.size > 0) {
    const ordered = selectedOrder.filter((id) => selectedIds.has(id) && (selectedIds.size === 1 || id !== reservedProof?.id)).reverse();
    const dropId =
      ordered.find((id) => !mandatorySelected.has(id) && !candidateById.get(id)?.verified) ??
      ordered.find((id) => !mandatorySelected.has(id)) ??
      ordered.find((id) => !candidateById.get(id)?.verified) ??
      ordered[0];
    if (!dropId) break;
    selectedIds.delete(dropId);
    rebuildFinal(0, true);
  }

  if (final.responseTokens > maxTokens) {
    throw new ContextBudgetTooSmallError(
      final.responseTokens,
      maxTokens,
      envelopeBreakdown(output, counter, responseWrapper)
    );
  }

  // When evidence candidates exist, an empty shell with 0 delivered evidence is not a useful response.
  if (candidates.length > 0 && selectedIds.size === 0) {
    const smallestCost = Math.min(...candidates.map((c) => c.estimatedCost ?? 1));
    const minUsefulTokens = Math.max(final.responseTokens + smallestCost, maxTokens + 1);
    throw new ContextBudgetTooSmallError(
      minUsefulTokens,
      maxTokens,
      envelopeBreakdown(output, counter, responseWrapper)
    );
  }

  const detail = deferred.find(row => row.kind === "metadata" && row.item.field === "evidenceCoverage.obligations");
  const originalRows = (pack.evidenceCoverage as { obligations?: EvidenceObligationCoverage[] } | undefined)?.obligations;
  if (detail && originalRows) {
    detail.item.deliveryScope = "initial_page";
    detail.item.value = reconcileObligationsWithDelivery(originalRows, collectDeliveredPackEvidenceIds(output), {
      hasSerializedOmissions: omittedCount > 0, stripInternalIds: true,
    }).obligations;
  }

  if (options?.pageProject && continuationId && deferred.length) {
    const coverage = reconcileObligationsWithDelivery(originalRows ?? [], collectDeliveredPackEvidenceIds(output), {
      hasSerializedOmissions: true, stripInternalIds: true,
    });
    const continuation = output.continuation as Record<string, unknown>;
    delete continuation.preview;
    final = finalizeEstimate(output, counter, maxTokens, responseWrapper);
    const preview = previewContinuation(deferred, continuationId, options.pageProject.projectId,
      options.pageProject.summary, maxTokens, coverage.obligations.filter(o => o.priority === "required" && o.status !== "satisfied").map(o => o.kind));
    const compact = {...preview, nextPage: preview.nextPage.slice(0, 1), later: preview.later.slice(0, 1)};
    for (const value of [preview, compact, {...compact, later: compact.later.map(({kind}) => ({kind}))}]) {
      const trial = {...output, continuation: {...continuation, preview: value}};
      const measured = finalizeEstimate(trial, counter, maxTokens, responseWrapper);
      if (measured.responseTokens <= maxTokens) {
        output = trial;
        final = measured;
        break;
      }
    }
  }

  const metrics: BudgetSelectionMetrics = {
    candidateCount: candidates.length + deduplicatedCount + candidateLimitOmitted,
    deduplicatedCount,
    selectedCount: selectedIds.size,
    omittedCount,
    discoveredCount,
    verifiedCount: verifiedTotalCount,
    deliveredVerifiedCount,
    deferredCount: omittedCount,
    upstreamOmittedCount,
    iterations,
    serializedBytes: final.packBytes,
    responseSerializedBytes: final.responseBytes,
    estimatedTokens: final.packTokens,
    responseEstimatedTokens: final.responseTokens,
    durationMs: Number((performance.now() - started).toFixed(2)),
    selectedByFacet,
    omittedByKind,
    compactedMetadataFields: [...compactedFields],
    obligationBundlesAttempted: bundleStats.attempted,
    obligationBundlesComplete: bundleStats.complete,
    obligationBundlesPartial: bundleStats.partial,
  };
  return { pack: output, metrics, deferred };
}
