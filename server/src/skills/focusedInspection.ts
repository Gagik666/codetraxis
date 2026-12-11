import { containsVerifiedRange } from "../utils/indexer/knowledge/budgetedEvidenceSelector";
import { decodeValidatedAstArtifact } from "../utils/indexer/parsers/validatedAstArtifact";
import { MAX_DECOMPRESSED_AST_BYTES, type NormalizedAstNode } from "../utils/indexer/parsers/parserTypes";
import {
  getClassificationsByFileIds, getFileByPath, getParseResultsByFileIds, queryOutgoingReferences, getAstArtifactByFileId,
  type StoredFileRecord, type StoredSymbolRecord,
} from "../native/codetraxisCore";
import type { DeferredEvidence } from "../utils/indexer/knowledge/evidenceContinuation";
import { ContextSourceReadCache, readVerifiedRedactedExcerpt } from "../utils/indexer/knowledge/sourceExcerptReader";
import { crossFileImplementations } from "./crossFileImplementation";
import { focusCandidates, type FocusCandidate } from "./focusedCandidates";
import { createTaskPlan } from "../utils/indexer/knowledge/taskPlanner";
import { deriveTaskEvidenceObligations } from "../utils/indexer/knowledge/evidenceObligations";
import { isSensitivePath } from "../utils/security/secretRedactor";
import { LocalApiError, type InspectionFocus } from "./skillTypes";

interface ReferenceProof {
  references: { line:number; referenceId:string; fromSymbolId:string|null; targetSymbolId:string; refKind:string }[];
  source?: {referenceId:string; relativePath:string; startLine:number; endLine:number; text:string;
    sourceFingerprint:string|null; redaction:unknown}[];
}

export async function focusedEvidence(root:string, file:StoredFileRecord, focus:InspectionFocus,
  explicit:StoredSymbolRecord | null, limit:number, references:(id:string)=>Promise<ReferenceProof>,
  visiblePaths:(ids:number[])=>Promise<Map<number,{relativePath:string}>>, signal?:AbortSignal) {
  const storage = {
    getFileByPath: (p:string) => getFileByPath(root,p),
    getClassificationsByFileIds: (ids:number[]) => getClassificationsByFileIds(root,ids),
    getParseResultsByFileIds: (ids:number[]) => getParseResultsByFileIds(root,ids),
  };
  const [classification] = await storage.getClassificationsByFileIds([file.fileId]);
  if (isSensitivePath(file.relativePath, classification?.artifactKind)) throw new LocalApiError("ACCESS_DENIED","Sensitive file.");
  const plan = createTaskPlan({query:[focus.task,focus.obligation].filter(Boolean).join(" "), focusPaths:[file.relativePath]});
  const obligations = deriveTaskEvidenceObligations(plan);
  const [parse] = await storage.getParseResultsByFileIds([file.fileId]);
  if (!parse?.contentHash) throw new LocalApiError("EXCERPT_UNAVAILABLE","No indexed source fingerprint.");
  const readAst = async () => {
    const artifact = await getAstArtifactByFileId(root,file.fileId);
    return artifact ? decodeValidatedAstArtifact(parse,artifact,MAX_DECOMPRESSED_AST_BYTES) : undefined;
  };
  let ast: ReturnType<typeof readAst> | undefined;
  const loadAst = () => ast ??= readAst();
  const {ranges, missing} = await focusCandidates(root,file,focus,explicit,
    [...plan.decomposition.entities, ...plan.decomposition.operations],loadAst,signal);
  const cache = new ContextSourceReadCache();
  if (!focus.range && /implement|reducer|definition/i.test(focus.task+" "+(focus.obligation??""))) {
    const names = new Set(missing);
    const tokens = new Set((focus.task+" "+(focus.obligation??"")).match(/[A-Za-z_$][\w$]*/g));
    if (!names.size && ranges.length <= 1 && !ranges[0]?.requirement) {
      const name = explicit?.name ?? ranges[0]?.symbol?.name;
      if (name && (explicit || tokens.has(name))) names.add(name);
      if (!explicit) {
        const ast = await loadAst();
        for (const statement of ast?.root.c ?? []) for (const spec of statement.c ?? []) {
          const binding = spec.t==="ImportSpecifier" ? "local" : spec.t==="ExportSpecifier" ? "exported" : "";
          const id = spec.c?.find(c=>c.k===binding)?.n;
          if (id && tokens.has(id)) { names.add(id); missing.add(id); }
        }
      }
    }
    if (names.size) {
      const found = await crossFileImplementations(root,file,names,cache,visiblePaths,signal);
      if (found.length && ranges.length===1 && !ranges[0].requirement) ranges.pop();
      for (const candidate of found) {
        const same = ranges.find(range => range.symbol?.symbolId === candidate.symbol?.symbolId && range.requirement);
        if (same) (same.aliases ??= []).push(candidate.requirement!);
        else ranges.push(candidate);
        missing.delete(candidate.requirement!);
      }
    }
  }
  if (!ranges.length && !missing.size) throw new LocalApiError("EXCERPT_UNAVAILABLE","No matching indexed symbol. Supply a source range or symbol ID.");
  if (explicit && focus.range && (focus.range.startLine < explicit.startLine || focus.range.endLine > explicit.endLine)) {
    throw new LocalApiError("INVALID_INPUT","Range falls outside the selected symbol.");
  }
  const items:DeferredEvidence[] = [];
  async function collect(range:FocusCandidate) {
    const symbol = range.symbol;
    const source = range.file ?? file;
    const excerpt = await readVerifiedRedactedExcerpt(root,storage,{
      fileId:source.fileId,relativePath:source.relativePath,startLine:range.startLine,endLine:range.endLine,
      expectedContentHash:range.hash ?? parse.contentHash,allowStaleFallback:false, redactBeforeSlicing:true,
    },undefined,cache);
    if (excerpt.stale) throw new LocalApiError("SOURCE_SNAPSHOT_CHANGED","Reopen the current source revision.");
    if (excerpt.ok && focus.range && excerpt.availableEndLine !== undefined && range.endLine > excerpt.availableEndLine) {
      const endLine = excerpt.availableEndLine;
      if (range.startLine > endLine) throw new LocalApiError("EXCERPT_UNAVAILABLE","Requested range starts after EOF.");
      throw new LocalApiError("EXCERPT_UNAVAILABLE","Requested range extends beyond EOF.", {details:{
        availableRange:{startLine:1,endLine}, suggestedRange:{startLine:range.startLine,endLine},
      }});
    }
    if (!excerpt.ok || !excerpt.sourceFingerprint || excerpt.endLine < range.endLine) throw new LocalApiError("EXCERPT_UNAVAILABLE","Requested range is unavailable.");
    const lines = excerpt.text.split("\n");
    const citation = {relativePath:source.relativePath, sourceFingerprint:excerpt.sourceFingerprint,
      symbolId:symbol?.symbolId, name:symbol?.name, ...(range.requirement ? {requirement:range.requirement,alsoSupports:range.aliases} : {}),redaction:excerpt.redaction};
    // Split only on line boundaries. Reserve space for the page envelope and cursor.
    function addRange(first:number, end:number) {
      signal?.throwIfAborted();
      const startLine = range.startLine + first;
      const endLine = range.startLine + end - 1;
      const item = {...citation,startLine,endLine,redaction:excerpt.redactionForRange!(startLine,endLine),text:lines.slice(first,end).join("\n")};
      if (Buffer.byteLength(JSON.stringify(item)) <= limit-700) {
        items.push({kind:"excerpt",item});
      } else if (end-first > 1) {
        const middle = first+Math.floor((end-first)/2);
        addRange(first,middle);
        addRange(middle,end);
      } else {
        items.push({kind:"omission",item:{...citation,startLine,endLine,redaction:item.redaction,reason:"line_exceeds_byte_budget"}});
      }
    }
    if (range.requirement || Buffer.byteLength(JSON.stringify({...citation,text:excerpt.text})) + 700 <= limit) {
      addRange(0,lines.length);
    } else {
      // Give the first page a chance to show both outcomes. These are syntactic
      // witnesses, not proof that a branch ran. Keep every other line addressable.
      const document = await loadAst();
      const stack: NormalizedAstNode[] = document ? [document.root] : [];
      const witnesses = new Map<string,number>();
      while (stack.length) {
        signal?.throwIfAborted();
        const node = stack.pop()!;
        const location = node.l;
        if (location && (location[2] < range.startLine || location[0] > range.endLine)) continue;
        if (location && location[0] >= range.startLine) {
          let role: string | undefined;
          if (node.t === "ThrowStatement" || node.t === "CatchClause") role = "failure";
          if (node.t === "ReturnStatement" && node.c?.some(child=>child.k==="argument")) role = "return";
          if (node.t === "Identifier" && node.k === "property" && (node.n === "then" || node.n === "catch")) role = node.n;
          if (role && !witnesses.has(role)) witnesses.set(role,location[0]-range.startLine);
        }
        for (let i=(node.c?.length ?? 0)-1;i>=0;i--) stack.push(node.c![i]);
      }
      const priority = [...new Set([...witnesses.values(),0])];
      for (const line of priority) addRange(line,line+1);
      let start = 0;
      for (const reserved of priority.sort((a,b)=>a-b)) {
        if (start < reserved) addRange(start,reserved);
        start = reserved+1;
      }
      if (start < lines.length) addRange(start,lines.length);
    }
    if (symbol && !range.requirement) {
      const proof = await references(symbol.symbolId);
      const deliveredSites = new Set<string>();
      for (const site of proof.source ?? []) {
        const edge = proof.references.find(row => row.referenceId === site.referenceId);
        if (!edge || !site.sourceFingerprint) continue;
        const line = edge.line;
        const key = JSON.stringify([site.relativePath, site.sourceFingerprint, line]);
        const witness = {relativePath:site.relativePath,sourceFingerprint:site.sourceFingerprint,startLine:line,endLine:line};
        const covered = items.some(row => row.kind === "excerpt" && containsVerifiedRange({
          relativePath:file.relativePath,sourceFingerprint:citation.sourceFingerprint,
          startLine:Number(row.item.startLine), endLine:Number(row.item.endLine),
        }, witness));
        const text = site.text.split("\n")[line - site.startLine];
        if (text === undefined) continue;
        items.push({kind:"relationship", item:{
          referenceId:edge.referenceId, fromSymbolId:edge.fromSymbolId, targetSymbolId:edge.targetSymbolId,
          refKind:edge.refKind, relativePath:site.relativePath, startLine:line, endLine:line,
          sourceFingerprint:site.sourceFingerprint, redaction:site.redaction,
          ...(!covered && !deliveredSites.has(key) ? {text} : {}),
        }});
        deliveredSites.add(key);
      }
      // Cross-file targets remain navigable without serializing their inventories.
      // The source range and parse fingerprint bind each index fact to this inspection.
      const targets = new Set<string>();
      for (let offset = 0; targets.size < 4; ) {
        signal?.throwIfAborted();
        const page = await queryOutgoingReferences(root,file.fileId,{resolvedOnly:true,offset,limit:100});
        if (!page.length) break;
        offset += page.length;
        const candidates = page.filter(ref => ref.fromSymbolId === symbol.symbolId && ref.targetSymbolId &&
          ref.targetFileId && ref.targetFileId !== file.fileId && ref.sourceParseFingerprint === parse.parseFingerprint &&
          ref.line >= range.startLine && ref.line <= range.endLine);
        const paths = await visiblePaths(candidates.map(ref => ref.targetFileId!));
        for (const ref of candidates) {
          const targetPath = paths.get(ref.targetFileId!)?.relativePath;
          if (!targetPath || targets.has(ref.targetSymbolId!)) continue;
          targets.add(ref.targetSymbolId!);
          items.push({kind:"relationship",item:{referenceId:ref.referenceId,refKind:ref.refKind,
            relativePath:file.relativePath,startLine:ref.line,endLine:ref.line,sourceFingerprint:excerpt.sourceFingerprint,
            fromSymbolId:symbol.symbolId,targetSymbolId:ref.targetSymbolId,targetPath,provenance:ref.provenance}});
          if (targets.size === 4) break;
        }
      }
    }
  }
  for (const range of ranges) await collect(range);
  for (const requirement of missing) items.push({kind:"omission",item:{requirement,reason:"implementation_unverified",detail:"No unique verified implementation binding found within the inspection limits."}});
  // Part counts describe the entire requirement, even across non-contiguous JSX
  // expressions and successive pages. A partial chunk cannot establish the whole.
  const groups = new Map<string, DeferredEvidence[]>();
  for (const row of items) {
    if (typeof row.item.requirement !== "string") continue;
    for (const name of [row.item.requirement, ...(row.item.alsoSupports as string[] ?? [])]) {
      const group = groups.get(name) ?? [];
      group.push(row);
      groups.set(name,group);
    }
  }
  for (const group of groups.values()) {
    if (group.length > 1) group.forEach((row, index) => {
      row.item.part = index + 1;
      row.item.parts = group.length;
    });
  }
  await cache.verifyReusedSources();
  const unassessed = [...new Set(obligations.filter(ob => ob.priority === "required").map(ob => ob.kind))];
  return {items, unassessed, groups, anchors:cache.fingerprints().map(([relativePath,sourceFingerprint])=>({relativePath,sourceFingerprint}))};
}
