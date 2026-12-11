import type {
  EvidenceEnumerationStatus,
  EvidenceFacetCoverage,
  EvidenceFacetScope,
  EvidenceVerificationStatus,
} from "./knowledgeTypes";

export {
  deriveTaskEvidenceObligations,
  evaluateTaskEvidenceObligations,
  computeTaskSufficiency,
  reconcileObligationsWithDelivery,
  compactObligationsForEnvelope,
  collectDeliveredPackEvidenceIds,
  type PlannedEvidenceObligation,
  type EvaluateTaskObligationsInput,
} from "./evidenceObligations";

export interface EvidenceFacetCoverageInput {
  facetId: string;
  scope: EvidenceFacetScope;
  supportedSemantics: string[];
  enumerationStatus: EvidenceEnumerationStatus;
  discoveredEvidenceIds: string[];
  publishedEvidenceIds: string[];
  ambiguousCount?: number;
  staleCount?: number;
  retrievalOmissionReasons?: string[];
  selectionOmissionReasons?: string[];
  selectionApplicable?: boolean;
  provenance?: string[];
}

/**
 * Derives coverage only from explicit retrieval state and agent-visible evidence.
 * An empty evidence list never proves absence unless enumeration is exhausted.
 */
export function deriveEvidenceFacetCoverage(
  input: EvidenceFacetCoverageInput
): EvidenceFacetCoverage {
  const discovered = Array.from(new Set(input.discoveredEvidenceIds));
  const publishedSet = new Set(input.publishedEvidenceIds);
  const selectedCount = discovered.filter((id) => publishedSet.has(id)).length;
  const ambiguousCount = Math.max(0, input.ambiguousCount ?? 0);
  const staleCount = Math.max(0, input.staleCount ?? 0);

  let verificationStatus: EvidenceVerificationStatus;
  if (discovered.length > 0) verificationStatus = "verified";
  else if (staleCount > 0 || input.enumerationStatus === "stale") verificationStatus = "stale";
  else if (ambiguousCount > 0) verificationStatus = "ambiguous";
  else verificationStatus = "none";

  const selectionApplicable = input.selectionApplicable ?? discovered.length > 0;
  const selectionStatus = !selectionApplicable
    ? "not_applicable" as const
    : selectedCount === discovered.length
      ? "complete" as const
      : "partial" as const;

  return {
    facetId: input.facetId,
    scope: input.scope,
    supportedSemantics: Array.from(new Set(input.supportedSemantics)),
    verification: {
      status: verificationStatus,
      verifiedCount: discovered.length,
      ambiguousCount,
      staleCount,
      provenance: Array.from(new Set(input.provenance ?? [])),
    },
    enumeration: {
      status: input.enumerationStatus,
      discoveredCount: discovered.length,
      omissionReasons: Array.from(new Set(input.retrievalOmissionReasons ?? [])),
    },
    selection: {
      status: selectionStatus,
      eligibleCount: discovered.length,
      selectedCount,
      omittedCount: Math.max(0, discovered.length - selectedCount),
      omissionReasons: Array.from(new Set(input.selectionOmissionReasons ?? [])),
    },
  };
}

export function legacyCoverageStatus(
  facet: EvidenceFacetCoverage
): "verified" | "partial" | "missing" {
  if (
    facet.enumeration.status === "exhausted" &&
    facet.selection.status !== "partial" &&
    (facet.verification.status === "verified" || facet.verification.status === "none")
  ) {
    return "verified";
  }
  if (
    facet.verification.status === "verified" ||
    facet.enumeration.status === "partial" ||
    facet.enumeration.status === "stale"
  ) {
    return "partial";
  }
  return "missing";
}
