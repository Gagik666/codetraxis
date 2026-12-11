/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const {
  deriveEvidenceFacetCoverage,
  legacyCoverageStatus,
} = require("../server/dist/utils/indexer/knowledge/evidenceCoverage");

const scope = {
  evidenceDomain: "static_index",
  targetSymbolId: "sym:target",
  direction: "incoming",
  relationshipKinds: ["calls_symbol"],
  runtimeCompleteness: "not_inferred",
};

function derive(overrides = {}) {
  return deriveEvidenceFacetCoverage({
    facetId: "direct_callers",
    scope,
    supportedSemantics: ["resolved_proven_calls_symbol"],
    enumerationStatus: "not_attempted",
    discoveredEvidenceIds: [],
    publishedEvidenceIds: [],
    ...overrides,
  });
}

const notAttempted = derive();
assert.equal(notAttempted.verification.status, "none");
assert.equal(notAttempted.enumeration.status, "not_attempted");
assert.equal(legacyCoverageStatus(notAttempted), "missing");

const confirmedZero = derive({ enumerationStatus: "exhausted" });
assert.equal(confirmedZero.verification.status, "none");
assert.equal(confirmedZero.selection.status, "not_applicable");
assert.equal(legacyCoverageStatus(confirmedZero), "verified");

const partialEnumeration = derive({
  enumerationStatus: "partial",
  discoveredEvidenceIds: ["ref:1"],
  publishedEvidenceIds: ["ref:1"],
  retrievalOmissionReasons: ["incoming_reference_limit_reached"],
});
assert.equal(partialEnumeration.verification.status, "verified");
assert.equal(partialEnumeration.selection.status, "complete");
assert.equal(legacyCoverageStatus(partialEnumeration), "partial");

const partialSelection = derive({
  enumerationStatus: "exhausted",
  discoveredEvidenceIds: ["ref:1", "ref:2"],
  publishedEvidenceIds: ["ref:1"],
  selectionOmissionReasons: ["token_budget_exceeded_for_excerpt"],
});
assert.equal(partialSelection.enumeration.status, "exhausted");
assert.equal(partialSelection.selection.status, "partial");
assert.equal(partialSelection.selection.omittedCount, 1);
assert.equal(legacyCoverageStatus(partialSelection), "partial");

const stale = derive({
  enumerationStatus: "stale",
  staleCount: 1,
  retrievalOmissionReasons: ["reference_index_not_current"],
});
assert.equal(stale.verification.status, "stale");
assert.equal(legacyCoverageStatus(stale), "partial");

const staleWithVerifiedEdge = derive({
  enumerationStatus: "stale",
  discoveredEvidenceIds: ["ref:current"],
  publishedEvidenceIds: ["ref:current"],
  staleCount: 1,
  retrievalOmissionReasons: ["reference_index_not_current"],
});
assert.equal(staleWithVerifiedEdge.verification.status, "verified");
assert.equal(staleWithVerifiedEdge.verification.staleCount, 1);
assert.equal(staleWithVerifiedEdge.enumeration.status, "stale");
assert.equal(staleWithVerifiedEdge.selection.status, "complete");

const ambiguous = derive({ enumerationStatus: "exhausted", ambiguousCount: 2 });
assert.equal(ambiguous.verification.status, "ambiguous");
assert.equal(legacyCoverageStatus(ambiguous), "missing");

const verifiedButIncomplete = derive({
  enumerationStatus: "partial",
  discoveredEvidenceIds: ["ref:known"],
  publishedEvidenceIds: ["ref:known"],
});
assert.equal(verifiedButIncomplete.verification.verifiedCount, 1);
assert.equal(verifiedButIncomplete.selection.status, "complete");
assert.equal(verifiedButIncomplete.enumeration.status, "partial");

console.log("PASS: Evidence Coverage Contract distinguishes verification, enumeration, and selection");
