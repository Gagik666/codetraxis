import { performance } from "node:perf_hooks";
import { getKnowledgeUnitsByEntity, type StoredDependencyRecord, type StoredParseResultRecord, type StoredSymbolReferenceRecord } from "../../../native/codetraxisCore";
import type { NormalizedAstDocument, NormalizedAstNode } from "../parsers/parserTypes";
import { MAX_DECOMPRESSED_AST_BYTES } from "../parsers/parserTypes";
import { decodeValidatedAstArtifact } from "../parsers/validatedAstArtifact";
import type { StageStorageFacade } from "../stageTypes";
import { ContextSourceReadCache, readVerifiedRedactedExcerpt } from "./sourceExcerptReader";
import { analyzeLocalDataflow, type LocalDataflowSlice } from "./localDataflow";
import { FRAMEWORK_ADAPTER_CONTRACT_VERSION, type AdapterFacet, type FrameworkEvidencePack } from "./adapters/adapterCore";
import { AXIOS_ADAPTER, AXIOS_ADAPTER_VERSION, analyzeAxiosFile } from "./adapters/axiosAdapter";
import { REACT_ADAPTER, REACT_NATIVE_ADAPTER, REDUX_TOOLKIT_ADAPTER, analyzeReactFile, analyzeReactNativeFile, analyzeReduxToolkitFile, type AdapterFileAnalysis } from "./adapters/reactReduxAdapters";

export const STRUCTURAL_SLICE_VERSION = 1;
const MAX_ANCESTRY_VISITS = 100_000;
const MAX_ENTRIES_PER_CALLSITE = 12;

export interface ServiceTransportLink {
  referenceId: string;
  sourceFileId: number;
  sourceRelativePath: string;
  line: number;
  startOffset: number;
  endOffset: number;
  fromSymbol: string | null;
  memberName: string;
  targetFileId: number;
  targetRelativePath: string;
  targetSymbolName: string;
  sourceParseFingerprint: string;
}

export interface AxiosEvidenceBuildOptions {
  workflowFileIds?: ReadonlySet<number>;
  serviceTransportLinks?: ServiceTransportLink[];
  compactWorkflowMode?: boolean;
}

export interface StructuralCallsiteInput { reference:StoredSymbolReferenceRecord; relativePath:string; }
export interface StructuralSliceEntry {
  kind:"if_branch"|"conditional_branch"|"short_circuit"|"switch_case"|"loop_context"|"try_region"|"function_boundary"|"callback_boundary"|"await_context"|"callback_argument";
  role:string; polarity:"true"|"false"|"truthy"|"falsy"|"nullish"|"unknown"|"not_applicable";
  operator:string|null; startOffset:number;endOffset:number;startLine:number;endLine:number;
  text:string; structuralEvidence:string; limitations:string[];
}
export interface VerifiedStructuralSlice {
  sliceVersion:number;referenceId:string;fileId:number;relativePath:string;sourceFingerprint:string|null;
  sourceParseFingerprint:string;status:"verified"|"partial"|"ambiguous"|"stale"|"unsupported";
  callsite:{startOffset:number;endOffset:number;line:number;refKind:string;provenance:string;confidence:number};
  entries:StructuralSliceEntry[];dataflow?:LocalDataflowSlice;omissions:string[];
}
export interface StructuralSliceBatch {
  slices:VerifiedStructuralSlice[];omitted:number;warnings:string[];frameworkEvidence?:FrameworkEvidencePack;frameworkEvidenceAdapters?:FrameworkEvidencePack[];
  metrics:{durationMs:number;astArtifactReads:number;astCacheHits:number;sourcePhysicalReads:number;sourceCacheHits:number;sourceVerificationReads:number;cfgNodes:number;cfgEdges:number;fixedPointIterations:number;dataflowCallsites:number};
}

interface Descriptor { kind:StructuralSliceEntry["kind"];role:string;polarity:StructuralSliceEntry["polarity"];operator:string|null;node:NormalizedAstNode;evidence:string;limitations:string[]; }
const child=(node:NormalizedAstNode,key:string)=>node.c?.find((item)=>item.k===key)??null;
const contains=(node:NormalizedAstNode,start:number,end:number)=>typeof node.s==="number"&&typeof node.e==="number"&&node.s<=start&&node.e>=end;
const operator=(node:NormalizedAstNode)=>typeof node.m?.operator==="string"?node.m.operator:null;

function ancestry(root:NormalizedAstNode,start:number,end:number):NormalizedAstNode[]{
  let best:NormalizedAstNode[]=[];const stack:Array<{node:NormalizedAstNode;path:NormalizedAstNode[]}>=[{node:root,path:[]}];let visited=0;
  while(stack.length&&visited++<MAX_ANCESTRY_VISITS){const {node,path}=stack.pop()!;if(!contains(node,start,end))continue;const next=[...path,node];if(next.length>best.length)best=next;for(const item of node.c??[])stack.push({node:item,path:next});}
  return best;
}
function directRole(path:NormalizedAstNode[],ancestorIndex:number):string{return path[ancestorIndex+1]?.k??"unknown";}
function predicateDescriptor(kind:Descriptor["kind"],node:NormalizedAstNode,role:string,polarity:Descriptor["polarity"],evidence:string):Descriptor|null{
  const predicate=child(node,"test");return predicate?{kind,role,polarity,operator:operator(node),node:predicate,evidence,limitations:["structural ancestry only; reachability and general control dependence are not proven"]}:null;
}

export function extractStructuralDescriptors(document:NormalizedAstDocument,start:number,end:number,reference?:StoredSymbolReferenceRecord):{descriptors:Descriptor[];omissions:string[]}{
  const path=ancestry(document.root,start,end);if(!path.length)return {descriptors:[],omissions:["callsite_span_not_found_in_ast"]};const out:Descriptor[]=[];const omissions:string[]=[];
  for(let i=0;i<path.length-1;i++){const node=path[i]!,role=directRole(path,i);
    if(node.t==="IfStatement"){const item=predicateDescriptor("if_branch",node,role,role==="consequent"?"true":role==="alternate"?"false":"unknown",`callsite is structurally nested in IfStatement.${role}`);if(item)out.push(item);}
    else if(node.t==="ConditionalExpression"){const item=predicateDescriptor("conditional_branch",node,role,role==="consequent"?"true":role==="alternate"?"false":"unknown",`callsite is structurally nested in ConditionalExpression.${role}`);if(item)out.push(item);}
    else if(node.t==="LogicalExpression"&&role==="right"){const left=child(node,"left");const op=operator(node);if(left)out.push({kind:"short_circuit",role:"right",polarity:op==="&&"?"truthy":op==="||"?"falsy":op==="??"?"nullish":"unknown",operator:op,node:left,evidence:`callsite is in the right operand of ${op??"unknown"}`,limitations:["left-operand value is not evaluated statically"]});}
    else if(node.t==="SwitchCase"){const test=child(node,"test");out.push({kind:"switch_case",role:test?"case":"default",polarity:"unknown",operator:null,node:test??node,evidence:`callsite is structurally nested in a ${test?"case":"default"} clause`,limitations:["case reachability and fallthrough are not proven","fallthrough remains possible unless excluded by later control-flow analysis"]});}
    else if(["WhileStatement","DoWhileStatement","ForStatement","ForInStatement","ForOfStatement"].includes(node.t)){const test=child(node,"test")??child(node,"right")??child(node,"left")??node;out.push({kind:"loop_context",role,polarity:role==="body"?"true":"unknown",operator:operator(node),node:test,evidence:`callsite is structurally nested in ${node.t}.${role}`,limitations:["iteration count, entry, reachability, break and continue behavior are not proven"]});}
    else if(node.t==="TryStatement"){out.push({kind:"try_region",role,polarity:"not_applicable",operator:null,node:path[i+1]!,evidence:`callsite is structurally nested in TryStatement.${role}`,limitations:["exception flow and handler reachability are not proven"]});}
    else if(["FunctionDeclaration","FunctionExpression","ArrowFunctionExpression","ObjectMethod","ClassMethod"].includes(node.t)){const callback=node.t==="FunctionExpression"||node.t==="ArrowFunctionExpression";out.push({kind:callback?"callback_boundary":"function_boundary",role:node.t,polarity:"not_applicable",operator:null,node,evidence:`callsite is enclosed by ${node.t}`,limitations:[callback?"callback execution is not inferred from its declaration or argument passing":"function invocation and reachability are not proven"]});}
    else if(node.t==="AwaitExpression"){out.push({kind:"await_context",role,polarity:"not_applicable",operator:null,node,evidence:"callsite is structurally nested in AwaitExpression",limitations:["promise settlement and scheduling behavior are not proven"]});}
  }
  if(reference&&(reference.provenance==="ident_arg"||reference.provenance==="jsx_callback"||reference.provenance==="jsx_inline_callback")){
    const callNode=[...path].reverse().find((node)=>node.t==="CallExpression"||node.t==="OptionalCallExpression"||node.t==="JSXAttribute");
    out.push({kind:"callback_argument",role:reference.callbackPropName??"argument",polarity:"not_applicable",operator:null,node:callNode??path[path.length-1]!,evidence:`reference provenance ${reference.provenance} proves value passing/binding at this site`,limitations:["argument or callback execution is not proven","invocation count and timing are unknown"]});
  }
  const dedup=new Map<string,Descriptor>();for(const item of out){const key=`${item.kind}:${item.role}:${item.node.s}:${item.node.e}`;if(!dedup.has(key))dedup.set(key,item);}
  const descriptors=[...dedup.values()];if(descriptors.length>MAX_ENTRIES_PER_CALLSITE)omissions.push(`structural_entry_limit:${descriptors.length-MAX_ENTRIES_PER_CALLSITE}`);
  return {descriptors:descriptors.slice(0,MAX_ENTRIES_PER_CALLSITE),omissions};
}

export class StructuralSliceBuilder {
  private readonly astCache=new Map<number,Promise<{parse:StoredParseResultRecord;document:NormalizedAstDocument}|null>>();private astArtifactReads=0;private astCacheHits=0;private readonly initialSourceStats;
  constructor(private readonly root:string,private readonly storage:StageStorageFacade,private readonly sourceCache:ContextSourceReadCache){this.initialSourceStats=sourceCache.getStats();}
  private loadAst(fileId:number){const cached=this.astCache.get(fileId);if(cached){this.astCacheHits++;return cached;}const pending=(async()=>{const parses=await this.storage.getParseResultsByFileIds([fileId]);const parse=parses[0];if(!parse||parse.status!=="completed")return null;const artifact=await this.storage.getAstArtifactByFileId(fileId);this.astArtifactReads++;return {parse,document:decodeValidatedAstArtifact(parse,artifact,MAX_DECOMPRESSED_AST_BYTES)};})();this.astCache.set(fileId,pending);return pending;}
  async build(callsites:StructuralCallsiteInput[],maxSlices:number,signal?:AbortSignal,axiosOptions?:AxiosEvidenceBuildOptions):Promise<StructuralSliceBatch>{const started=performance.now();const slices:VerifiedStructuralSlice[]=[];const warnings:string[]=[];const omitted=Math.max(0,callsites.length-maxSlices);let cfgNodes=0,cfgEdges=0,fixedPointIterations=0,dataflowCallsites=0;
    for(const input of callsites.slice(0,maxSlices)){const ref=input.reference;if(signal?.aborted){warnings.push("structural_slice_cancelled");break;}const loaded=await this.loadAst(ref.fileId);if(!loaded){slices.push(this.empty(input,"unsupported","ast_unavailable"));continue;}if(loaded.parse.parseFingerprint!==ref.sourceParseFingerprint){slices.push(this.empty(input,"stale","reference_parse_fingerprint_mismatch"));continue;}
      const extracted=extractStructuralDescriptors(loaded.document,ref.startOffset,ref.endOffset,ref);const entries:StructuralSliceEntry[]=[];let fingerprint:string|null=null;let stale=false;
      for(const descriptor of extracted.descriptors){const loc=descriptor.node.l??[ref.line,0,ref.line,0];const boundedEnd=Math.min(Math.max(loc[0],loc[2]),loc[0]+5);if(boundedEnd<loc[2])extracted.omissions.push(`source_excerpt_line_cap:${descriptor.kind}`);const excerpt=await readVerifiedRedactedExcerpt(this.root,this.storage,{fileId:ref.fileId,relativePath:input.relativePath,startLine:Math.max(1,loc[0]),endLine:boundedEnd,expectedContentHash:loaded.parse.contentHash},undefined,this.sourceCache);if(!excerpt.ok){stale ||= excerpt.stale;extracted.omissions.push(excerpt.skippedReason??"source_excerpt_unavailable");continue;}fingerprint=excerpt.sourceFingerprint;entries.push({kind:descriptor.kind,role:descriptor.role,polarity:descriptor.polarity,operator:descriptor.operator,startOffset:descriptor.node.s??ref.startOffset,endOffset:descriptor.node.e??ref.endOffset,startLine:loc[0],endLine:boundedEnd,text:excerpt.text,structuralEvidence:descriptor.evidence,limitations:descriptor.limitations});}
      const dataflow=analyzeLocalDataflow(loaded.document,ref.startOffset,ref.endOffset,signal);dataflowCallsites++;cfgNodes+=dataflow.cfg.nodes;cfgEdges+=dataflow.cfg.edges;fixedPointIterations+=dataflow.cfg.iterations;
      slices.push({sliceVersion:STRUCTURAL_SLICE_VERSION,referenceId:ref.referenceId,fileId:ref.fileId,relativePath:input.relativePath,sourceFingerprint:fingerprint,sourceParseFingerprint:ref.sourceParseFingerprint,status:stale?"stale":dataflow.status==="limited"||dataflow.status==="conservative"||extracted.omissions.length?"partial":entries.length?"verified":"unsupported",callsite:{startOffset:ref.startOffset,endOffset:ref.endOffset,line:ref.line,refKind:ref.refKind,provenance:ref.provenance,confidence:ref.confidence},entries,dataflow,omissions:[...extracted.omissions,...dataflow.omissions]});}
    const frameworkEvidence=await this.buildAxiosEvidence(signal,axiosOptions);const frameworkEvidenceAdapters=await this.buildPhase5BAdapters(signal);if(omitted)warnings.push(`structural_slice_callsite_limit:${omitted}`);const stats=this.sourceCache.getStats();return {slices,omitted,warnings,frameworkEvidence,frameworkEvidenceAdapters,metrics:{durationMs:Number((performance.now()-started).toFixed(2)),astArtifactReads:this.astArtifactReads,astCacheHits:this.astCacheHits,sourcePhysicalReads:stats.physicalReads-this.initialSourceStats.physicalReads,sourceCacheHits:stats.cacheHits-this.initialSourceStats.cacheHits,sourceVerificationReads:stats.verificationReads-this.initialSourceStats.verificationReads,cfgNodes,cfgEdges,fixedPointIterations,dataflowCallsites}};}
  public async buildCompactWorkflowAxiosEvidence(options: AxiosEvidenceBuildOptions, signal?: AbortSignal): Promise<FrameworkEvidencePack | undefined> {
    const pack = await this.buildAxiosEvidence(signal, { ...options, compactWorkflowMode: true });
    if (!pack.detected || pack.evidence.length === 0) return undefined;
    return pack;
  }
  private async buildAxiosEvidence(signal?: AbortSignal, options?: AxiosEvidenceBuildOptions): Promise<FrameworkEvidencePack> {
    const started = performance.now();
    const initialAstReads = this.astArtifactReads;
    const initialAstHits = this.astCacheHits;
    const initialSource = this.sourceCache.getStats();
    let dependencyQueries = 1;
    const dependencies = await this.storage.listDependenciesByStatus({
      packageName: "axios",
      status: "resolved_external",
      includeTypeOnly: false,
      limit: 33,
    });
    const omissions: string[] = [];
    const warnings: string[] = [];
    if (dependencies.length > 32) omissions.push("axios_dependency_query_limit");
    const byFile = new Map<number, StoredDependencyRecord[]>();
    const reexportQueue: StoredDependencyRecord[] = [];
    const addDependency = (dependency: StoredDependencyRecord): void => {
      const list = byFile.get(dependency.importerFileId) ?? [];
      list.push(dependency);
      byFile.set(dependency.importerFileId, list);
      if (dependency.dependencyKind.includes("export")) reexportQueue.push(dependency);
    };
    for (const dependency of dependencies.slice(0, 32)) addDependency(dependency);

    const visitedReexports = new Set<number>();
    while (reexportQueue.length > 0 && visitedReexports.size < 8) {
      const reexport = reexportQueue.shift()!;
      if (visitedReexports.has(reexport.importerFileId)) continue;
      visitedReexports.add(reexport.importerFileId);
      const exposedName = reexport.sourceExportName ?? reexport.localName;
      if (!exposedName || reexport.dependencyKind.includes("export_all")) {
        warnings.push(`axios_reexport_not_proven:${reexport.dependencyId}`);
        continue;
      }
      dependencyQueries++;
      const dependents = await this.storage.getFileDependents(reexport.importerFileId, {
        includeTypeOnly: false,
        limit: 17,
      });
      if (dependents.length > 16) omissions.push(`axios_reexport_dependent_limit:${reexport.importerFileId}`);
      for (const dependent of dependents.slice(0, 16)) {
        if (dependent.importedName !== exposedName || !dependent.localName) continue;
        addDependency({
          ...dependent,
          resolvedPackageName: "axios",
          diagnostic: `proven_reexport:${reexport.dependencyId}:${dependent.dependencyId}`,
        });
      }
    }
    if (reexportQueue.length > 0) omissions.push("axios_reexport_depth_or_file_limit");

    const workflowFileIds = options?.workflowFileIds;
    const serviceLinks = options?.serviceTransportLinks ?? [];
    const linkedTargetFileIds = new Set<number>(serviceLinks.map((l) => l.targetFileId));
    const compactWorkflowMode = Boolean(options?.compactWorkflowMode);

    let candidateFileIds = [...byFile.keys()];
    if (compactWorkflowMode) {
      // Only analyze Axios files directly participating in the workflow or targeted by workflow service calls.
      candidateFileIds = candidateFileIds.filter(
        (fid) => linkedTargetFileIds.has(fid) || Boolean(workflowFileIds?.has(fid))
      );
      candidateFileIds.sort((a, b) => Number(linkedTargetFileIds.has(b)) - Number(linkedTargetFileIds.has(a)) || a - b);
    } else if (workflowFileIds?.size || linkedTargetFileIds.size) {
      candidateFileIds.sort((a, b) => {
        const aScore = (linkedTargetFileIds.has(a) ? 2 : 0) + (workflowFileIds?.has(a) ? 1 : 0);
        const bScore = (linkedTargetFileIds.has(b) ? 2 : 0) + (workflowFileIds?.has(b) ? 1 : 0);
        return bScore - aScore || a - b;
      });
    }
    const maxCandidateFiles = compactWorkflowMode ? 4 : 16;
    const boundedFileIds = candidateFileIds.slice(0, maxCandidateFiles);
    if (candidateFileIds.length > boundedFileIds.length) {
      omissions.push(`axios_candidate_file_limit:${candidateFileIds.length - boundedFileIds.length}`);
    }
    const instances = new Map<string, FrameworkEvidencePack["instances"][number]>();
    const rawEvidence: FrameworkEvidencePack["evidence"] = [];
    const maxEvidenceItems = compactWorkflowMode ? 6 : 24;
    const excerptLineWindow = compactWorkflowMode ? 2 : 5;
    for (const fileId of boundedFileIds) {
      if (signal?.aborted) { omissions.push("adapter_cancelled"); break; }
      const loaded = await this.loadAst(fileId);
      if (!loaded) { omissions.push(`axios_ast_unavailable:${fileId}`); continue; }
      const units = await getKnowledgeUnitsByEntity(this.root, "file", String(fileId));
      const relativePath = units.find((unit) => unit.unitType === "file")?.relativePath ?? units[0]?.relativePath ?? null;
      if (!relativePath) { omissions.push(`axios_file_path_unavailable:${fileId}`); continue; }
      const analysis = analyzeAxiosFile({
        fileId,
        relativePath,
        document: loaded.document,
        dependencies: byFile.get(fileId) ?? [],
        signal,
      });
      warnings.push(...analysis.warnings);
      omissions.push(...analysis.omissions);
      for (const instance of analysis.instances) {
        const existing = instances.get(instance.instanceId);
        if (!existing) instances.set(instance.instanceId, instance);
        else {
          existing.bindingNames = [...new Set([...existing.bindingNames, ...instance.bindingNames])].sort();
          existing.escaped ||= instance.escaped;
          existing.reassigned ||= instance.reassigned;
          existing.limitations = [...new Set([...existing.limitations, ...instance.limitations])];
        }
      }
      // In compact workflow mode, prioritize interceptors, retries, and instance allocation over raw direct request calls.
      const prioritizedEvidence = compactWorkflowMode
        ? [...analysis.evidence]
            .filter((ev) => ev.facet !== "request_calls")
            .sort((a, b) => {
              const rank = (f: AdapterFacet) =>
                f === "retry_calls" ? 0 : f === "response_interceptors" ? 1 : f === "request_interceptors" ? 2 : f === "instance_configuration" ? 3 : 4;
              return rank(a.facet) - rank(b.facet) || a.startLine - b.startLine;
            })
        : analysis.evidence;
      for (const evidence of prioritizedEvidence) {
        if (rawEvidence.length >= maxEvidenceItems) { omissions.push("axios_evidence_selection_limit"); break; }
        const excerpt = await readVerifiedRedactedExcerpt(this.root, this.storage, {
          fileId,
          relativePath,
          startLine: evidence.startLine,
          endLine: Math.min(evidence.endLine, evidence.startLine + excerptLineWindow),
          expectedContentHash: loaded.parse.contentHash,
        }, undefined, this.sourceCache);
        if (!excerpt.ok) {
          omissions.push(`${excerpt.skippedReason ?? "axios_source_unavailable"}:${evidence.evidenceId}`);
          continue;
        }
        const compactedDetails = compactWorkflowMode
          ? (() => {
              const d: Record<string, unknown> = {};
              for (const k of [
                "phase",
                "action",
                "method",
                "directCallable",
                "nestedCallback",
                "callbackDepth",
                "callbackChain",
                "callerSymbol",
                "resolvedInstanceName",
                "resolvedInstanceFile",
                "executionSemantics",
              ]) {
                if (evidence.details[k] !== undefined) d[k] = evidence.details[k];
              }
              if (Array.isArray(evidence.details.guards) && evidence.details.guards.length > 0) {
                d.guardCount = evidence.details.guards.length;
              }
              return d;
            })()
          : evidence.details;
        const compactedLimitations = compactWorkflowMode
          ? [
              evidence.conditional
                ? "Static conditional Axios behavior only; runtime execution is not observed."
                : "Static Axios evidence only; runtime execution is not observed.",
            ]
          : evidence.limitations;
        rawEvidence.push({
          ...evidence,
          bindingProvenance: compactWorkflowMode ? evidence.bindingProvenance.slice(0, 2) : evidence.bindingProvenance,
          details: compactedDetails,
          limitations: compactedLimitations,
          sourceFingerprint: excerpt.sourceFingerprint,
          sourceParseFingerprint: loaded.parse.parseFingerprint,
          text: excerpt.text,
        });
      }
    }

    // Connect workflow service calls to their resolved Axios transport instance via proven import-member references.
    const seenLinkIds = new Set<string>();
    for (const link of serviceLinks) {
      if (signal?.aborted) break;
      if (rawEvidence.length >= maxEvidenceItems) {
        if (!omissions.includes("axios_evidence_selection_limit")) omissions.push("axios_evidence_selection_limit");
        break;
      }
      if (seenLinkIds.has(link.referenceId)) continue;
      const matchedInstance = [...instances.values()].find(
        (inst) =>
          inst.allocationSite?.fileId === link.targetFileId &&
          inst.bindingNames.includes(link.targetSymbolName)
      );
      if (!matchedInstance) continue;
      seenLinkIds.add(link.referenceId);
      const sourceParse = (await this.storage.getParseResultsByFileIds([link.sourceFileId]))[0];
      if (!sourceParse || sourceParse.status !== "completed") continue;
      const excerpt = await readVerifiedRedactedExcerpt(
        this.root,
        this.storage,
        {
          fileId: link.sourceFileId,
          relativePath: link.sourceRelativePath,
          startLine: link.line,
          endLine: link.line,
          expectedContentHash: sourceParse.contentHash,
        },
        undefined,
        this.sourceCache
      );
      if (!excerpt.ok) continue;
      rawEvidence.unshift({
        evidenceId: `axios:link:${link.referenceId.slice(0, 18)}`,
        adapterId: AXIOS_ADAPTER.id,
        adapterVersion: AXIOS_ADAPTER_VERSION,
        ruleId: "axios-service-transport-link",
        ruleVersion: AXIOS_ADAPTER_VERSION,
        facet: "request_calls",
        kind: "service_transport_callsite",
        instanceId: matchedInstance.instanceId,
        instanceIdentity: matchedInstance.identity,
        relativePath: link.sourceRelativePath,
        fileId: link.sourceFileId,
        startOffset: link.startOffset,
        endOffset: link.endOffset,
        startLine: link.line,
        endLine: link.line,
        sourceFingerprint: excerpt.sourceFingerprint,
        sourceParseFingerprint: link.sourceParseFingerprint,
        bindingProvenance: [
          `resolved_imported_instance_member_call:${link.referenceId}`,
          `target_instance:${link.targetRelativePath}:${link.targetSymbolName}`,
        ],
        conditional: false,
        confidence: "verified_source",
        details: {
          callerSymbol: link.fromSymbol,
          method: link.memberName,
          resolvedInstanceName: link.targetSymbolName,
          resolvedInstanceFile: link.targetRelativePath,
          executionSemantics: "static_source_verified_callsite_not_observed_runtime",
        },
        text: excerpt.text,
        limitations: [
          "Static service-to-transport link proven via import binding; does not prove runtime execution or dynamic interceptor ordering.",
        ],
      });
    }

    const partial = omissions.length > 0;
    const coverage = ([...AXIOS_ADAPTER.supportedFacets] as AdapterFacet[]).map((facet) => {
      const discovered = rawEvidence.filter((item) => item.facet === facet).length;
      return {
        facet,
        verification: discovered > 0 ? "verified" as const : "none" as const,
        enumeration: signal?.aborted || partial ? "partial" as const : "exhausted" as const,
        selection: discovered > 0 ? partial ? "partial" as const : "complete" as const : "not_applicable" as const,
        discoveredCount: discovered,
        selectedCount: discovered,
        omissionReasons: [...omissions],
      };
    });
    const stats = this.sourceCache.getStats();
    const pack: FrameworkEvidencePack = {
      contractVersion: FRAMEWORK_ADAPTER_CONTRACT_VERSION,
      adapterId: AXIOS_ADAPTER.id,
      adapterVersion: AXIOS_ADAPTER_VERSION,
      detected: dependencies.length > 0 && (!compactWorkflowMode || rawEvidence.length > 0),
      activatedBy: compactWorkflowMode
        ? ["workflow_transport_link", "proven_dependency:axios"]
        : ["trigger_conditions", "proven_dependency:axios"],
      instances: [...instances.values()],
      evidence: rawEvidence,
      coverage,
      omissions: [...new Set(omissions)],
      warnings: [...new Set(warnings)],
      metrics: {
        dependencyQueries,
        candidateFiles: boundedFileIds.length,
        astArtifactReads: this.astArtifactReads - initialAstReads,
        astCacheHits: this.astCacheHits - initialAstHits,
        sourcePhysicalReads: stats.physicalReads - initialSource.physicalReads,
        sourceCacheHits: stats.cacheHits - initialSource.cacheHits,
        durationMs: Number((performance.now()-started).toFixed(2)),
        serializedBytes: 0,
      },
    };
    pack.metrics.serializedBytes = Buffer.byteLength(JSON.stringify({
      ...pack,
      metrics: { ...pack.metrics, serializedBytes: 0 },
    }));
    return pack;
  }
  private async buildPhase5BAdapters(signal?: AbortSignal): Promise<FrameworkEvidencePack[]> {
    const specs = [
      { descriptor: REACT_ADAPTER, packages: ["react"], analyze: analyzeReactFile },
      { descriptor: REACT_NATIVE_ADAPTER, packages: ["react-native"], analyze: analyzeReactNativeFile },
      { descriptor: REDUX_TOOLKIT_ADAPTER, packages: ["@reduxjs/toolkit", "react-redux"], analyze: analyzeReduxToolkitFile },
    ];
    const packs: FrameworkEvidencePack[] = [];
    for (const spec of specs) {
      const pack = await this.buildBoundedFrameworkAdapter(spec.descriptor, spec.packages, spec.analyze, signal);
      if (pack.detected) packs.push(pack);
    }
    return packs;
  }
  private async buildBoundedFrameworkAdapter(
    descriptor: typeof REACT_ADAPTER,
    packageNames: string[],
    analyze: (input: { fileId:number;relativePath:string;document:NormalizedAstDocument;dependencies:StoredDependencyRecord[];signal?:AbortSignal }) => AdapterFileAnalysis,
    signal?: AbortSignal
  ): Promise<FrameworkEvidencePack> {
    const started = performance.now();
    const initialAstReads = this.astArtifactReads;
    const initialAstHits = this.astCacheHits;
    const initialSource = this.sourceCache.getStats();
    const omissions: string[] = [];
    const warnings: string[] = [];
    const byFile = new Map<number, StoredDependencyRecord[]>();
    let dependencyQueries = 0;
    const direct: StoredDependencyRecord[] = [];
    for (const packageName of packageNames) {
      dependencyQueries++;
      const page = await this.storage.listDependenciesByStatus({ packageName, status:"resolved_external", includeTypeOnly:false, limit:33 });
      if (page.length > 32) omissions.push(`${descriptor.id}_dependency_query_limit:${packageName}`);
      direct.push(...page.slice(0,32));
    }
    const add = (dependency: StoredDependencyRecord): void => {
      const list = byFile.get(dependency.importerFileId) ?? [];
      list.push(dependency);
      byFile.set(dependency.importerFileId, list);
    };
    for (const dependency of direct) add(dependency);
    const reexports = direct.filter((dependency) => dependency.dependencyKind.includes("export")).slice(0,8);
    if (direct.filter((dependency) => dependency.dependencyKind.includes("export")).length > reexports.length) omissions.push(`${descriptor.id}_reexport_file_limit`);
    for (const reexport of reexports) {
      const exposedName = reexport.sourceExportName ?? reexport.localName;
      if (!exposedName || reexport.dependencyKind.includes("export_all")) { warnings.push(`${descriptor.id}_reexport_not_proven:${reexport.dependencyId}`); continue; }
      dependencyQueries++;
      const dependents = await this.storage.getFileDependents(reexport.importerFileId, { includeTypeOnly:false, limit:17 });
      if (dependents.length > 16) omissions.push(`${descriptor.id}_reexport_dependent_limit:${reexport.importerFileId}`);
      for (const dependent of dependents.slice(0,16)) {
        if (dependent.importedName !== exposedName || !dependent.localName) continue;
        add({ ...dependent, resolvedPackageName: reexport.resolvedPackageName, diagnostic:`proven_reexport:${reexport.dependencyId}:${dependent.dependencyId}` });
      }
    }
    const candidateIds = [...byFile.keys()];
    const boundedIds = candidateIds.slice(0,16);
    if (candidateIds.length > boundedIds.length) omissions.push(`${descriptor.id}_candidate_file_limit:${candidateIds.length-boundedIds.length}`);
    const instances = new Map<string, FrameworkEvidencePack["instances"][number]>();
    const evidence: FrameworkEvidencePack["evidence"] = [];
    for (const fileId of boundedIds) {
      if (signal?.aborted) { omissions.push("adapter_cancelled"); break; }
      const loaded = await this.loadAst(fileId);
      if (!loaded) { omissions.push(`${descriptor.id}_ast_unavailable:${fileId}`); continue; }
      const units = await getKnowledgeUnitsByEntity(this.root,"file",String(fileId));
      const relativePath = units.find((unit)=>unit.unitType==="file")?.relativePath ?? units[0]?.relativePath ?? null;
      if (!relativePath) { omissions.push(`${descriptor.id}_path_unavailable:${fileId}`); continue; }
      const result = analyze({ fileId,relativePath,document:loaded.document,dependencies:byFile.get(fileId)??[],signal });
      omissions.push(...result.omissions);warnings.push(...result.warnings);
      for (const instance of result.instances) instances.set(instance.instanceId,instance);
      for (const item of result.evidence) {
        if (evidence.length>=24) { omissions.push(`${descriptor.id}_evidence_selection_limit`); break; }
        const excerpt=await readVerifiedRedactedExcerpt(this.root,this.storage,{fileId,relativePath,startLine:item.startLine,endLine:Math.min(item.endLine,item.startLine+5),expectedContentHash:loaded.parse.contentHash},undefined,this.sourceCache);
        if (!excerpt.ok) { omissions.push(`${excerpt.skippedReason??"source_unavailable"}:${item.evidenceId}`); continue; }
        evidence.push({...item,sourceFingerprint:excerpt.sourceFingerprint,sourceParseFingerprint:loaded.parse.parseFingerprint,text:excerpt.text});
      }
    }
    const partial=omissions.length>0;
    const coverage=descriptor.supportedFacets.map((facet)=>{const count=evidence.filter((item)=>item.facet===facet).length;return{facet,verification:count?"verified" as const:"none" as const,enumeration:partial?"partial" as const:"exhausted" as const,selection:count?partial?"partial" as const:"complete" as const:"not_applicable" as const,discoveredCount:count,selectedCount:count,omissionReasons:[...omissions]};});
    const sourceStats=this.sourceCache.getStats();const pack:FrameworkEvidencePack={contractVersion:FRAMEWORK_ADAPTER_CONTRACT_VERSION,adapterId:descriptor.id,adapterVersion:descriptor.version,detected:direct.length>0,activatedBy:["trigger_conditions",...packageNames.map((name)=>`proven_dependency:${name}`)],instances:[...instances.values()],evidence,coverage,omissions:[...new Set(omissions)],warnings:[...new Set(warnings)],metrics:{dependencyQueries,candidateFiles:boundedIds.length,astArtifactReads:this.astArtifactReads-initialAstReads,astCacheHits:this.astCacheHits-initialAstHits,sourcePhysicalReads:sourceStats.physicalReads-initialSource.physicalReads,sourceCacheHits:sourceStats.cacheHits-initialSource.cacheHits,durationMs:Number((performance.now()-started).toFixed(2)),serializedBytes:0}};pack.metrics.serializedBytes=Buffer.byteLength(JSON.stringify({...pack,metrics:{...pack.metrics,serializedBytes:0}}));return pack;
  }
  private empty(input:StructuralCallsiteInput,status:VerifiedStructuralSlice["status"],reason:string):VerifiedStructuralSlice{const ref=input.reference;return {sliceVersion:STRUCTURAL_SLICE_VERSION,referenceId:ref.referenceId,fileId:ref.fileId,relativePath:input.relativePath,sourceFingerprint:null,sourceParseFingerprint:ref.sourceParseFingerprint,status,callsite:{startOffset:ref.startOffset,endOffset:ref.endOffset,line:ref.line,refKind:ref.refKind,provenance:ref.provenance,confidence:ref.confidence},entries:[],omissions:[reason]};}
}
