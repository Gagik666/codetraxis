export const FRAMEWORK_ADAPTER_CONTRACT_VERSION = 1;

export type AdapterFacet =
  | "request_calls"
  | "instance_configuration"
  | "defaults_mutations"
  | "request_interceptors"
  | "response_interceptors"
  | "retry_calls"
  | "react_effects"
  | "react_refs"
  | "app_state"
  | "async_thunks"
  | "dispatches";

export interface AdapterEvidenceCoverage {
  facet: AdapterFacet;
  verification: "verified" | "none" | "ambiguous" | "stale";
  enumeration: "exhausted" | "partial" | "not_attempted" | "unsupported" | "stale";
  selection: "complete" | "partial" | "not_applicable";
  discoveredCount: number;
  selectedCount: number;
  omissionReasons: string[];
}

export interface FrameworkEvidenceItem {
  evidenceId: string;
  adapterId: string;
  adapterVersion: number;
  ruleId: string;
  ruleVersion: number;
  facet: AdapterFacet;
  kind: string;
  instanceId: string;
  instanceIdentity: "default_client" | "static_allocation";
  relativePath: string;
  fileId: number;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  sourceFingerprint: string | null;
  sourceParseFingerprint: string;
  bindingProvenance: string[];
  conditional: boolean;
  confidence: "verified_source" | "conditional_framework_semantics";
  details: Record<string, unknown>;
  text?: string;
  limitations: string[];
}

export interface FrameworkInstanceEvidence {
  instanceId: string;
  identity: "default_client" | "static_allocation";
  bindingNames: string[];
  allocationSite?: { fileId: number; relativePath: string; startOffset: number; line: number };
  escaped: boolean;
  reassigned: boolean;
  limitations: string[];
}

export interface FrameworkEvidencePack {
  contractVersion: number;
  adapterId: string;
  adapterVersion: number;
  detected: boolean;
  activatedBy: string[];
  instances: FrameworkInstanceEvidence[];
  evidence: FrameworkEvidenceItem[];
  coverage: AdapterEvidenceCoverage[];
  omissions: string[];
  warnings: string[];
  metrics: {
    dependencyQueries: number;
    candidateFiles: number;
    astArtifactReads: number;
    astCacheHits: number;
    sourcePhysicalReads: number;
    sourceCacheHits: number;
    durationMs: number;
    serializedBytes: number;
  };
}

export interface FrameworkAdapterDescriptor {
  id: string;
  version: number;
  packageNames: readonly string[];
  supportedFacets: readonly AdapterFacet[];
  ruleProvenance: readonly string[];
}
