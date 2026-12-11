import {
  getAstArtifactByFileId,
  getKnowledgeUnitsByEntity,
  queryOutgoingReferences,
  type StoredParseResultRecord,
  type StoredSymbolReferenceRecord,
} from "../../../native/codetraxisCore";
import { MAX_DECOMPRESSED_AST_BYTES, type NormalizedAstDocument, type NormalizedAstNode } from "../parsers/parserTypes";
import { decodeValidatedAstArtifact } from "../parsers/validatedAstArtifact";
import type { StageStorageFacade } from "../stageTypes";
import type { ContextRelationshipEntry, VerifiedSymbolSite } from "./knowledgeTypes";
import { ContextSourceReadCache, readVerifiedRedactedExcerpt } from "./sourceExcerptReader";
import { isSensitivePath } from "../../security/secretRedactor";

export interface RelationshipVerificationOptions {
  /** Bounded maximum number of candidate relationships verified per query (default 16, hard max 24). */
  maxVerifiedCandidates?: number;
  /** Task-relevant graph node IDs (`sym:<id>`, `file:<id>`) for prioritizing verification. */
  relevantNodeIds?: ReadonlySet<string>;
  /** Priority symbol IDs (focus anchors / top matched symbols). */
  prioritySymbolIds?: ReadonlySet<string>;
  /** Requested relationship intents from the task plan (e.g. `flow_trace`, `callers`, `dependents`). */
  requestedRelationships?: readonly string[];
  /** Bounded maximum outgoing reference pages per source file (default 8 pages x 256 = 2048 refs). */
  maxReferencePagesPerFile?: number;
}

interface IndexedSymbolSite extends VerifiedSymbolSite {
  fileId: number;
  kind: string;
  endLine: number;
  startOffset?: number;
  endOffset?: number;
}

const DIRECT_CALLABLE_KINDS = new Set([
  "function",
  "method",
  "constructor",
  "arrow_function",
  "component",
  "hook",
]);

const VARIABLE_CALLABLE_KINDS = new Set(["constant", "variable"]);

/**
 * Higher-order wrappers whose return value is a statically recognized callable,
 * thunk, or component that wraps a direct function/arrow argument.
 * Arbitrary factory or registration calls (e.g. `withAuth(...)`, `items.map(...)`,
 * `bus.on(...)`, `setTimeout(...)`) are intentionally excluded because static
 * syntax alone cannot prove callable ownership or callback execution.
 */
const lodashExports = new Set(["debounce", "throttle", "once", "curry"]);
const wrapperExports = new Map([
  ["@reduxjs/toolkit", new Set(["createAsyncThunk"])],
  ["react", new Set(["memo", "forwardRef", "useCallback", "lazy"])],
  ["lodash", lodashExports],
  ["lodash-es", lodashExports],
]);

const DEFAULT_MAX_VERIFIED_CANDIDATES = 16;
const HARD_MAX_VERIFIED_CANDIDATES = 24;
const REFERENCE_PAGE_SIZE = 256;
const DEFAULT_MAX_REFERENCE_PAGES_PER_FILE = 8;

function publicSite(site: IndexedSymbolSite, line: number): VerifiedSymbolSite {
  return {
    name: site.name,
    relativePath: site.relativePath,
    line,
    sourceFingerprint: site.sourceFingerprint,
  };
}

function getFirstChildByKey(node: NormalizedAstNode, key: string): NormalizedAstNode | null {
  for (const ch of node.c ?? []) {
    if (ch && ch.k === key) return ch;
  }
  return null;
}

function getChildrenByKey(node: NormalizedAstNode, key: string): NormalizedAstNode[] {
  const out: NormalizedAstNode[] = [];
  for (const ch of node.c ?? []) {
    if (ch && ch.k === key) out.push(ch);
  }
  return out;
}

function unwrapTypeWrapper(node: NormalizedAstNode | null): NormalizedAstNode | null {
  let cur = node;
  let guard = 0;
  while (
    cur &&
    guard++ < 8 &&
    (cur.t === "TSAsExpression" ||
      cur.t === "TSSatisfiesExpression" ||
      cur.t === "TSTypeAssertion" ||
      cur.t === "TSNonNullExpression" ||
      cur.t === "ParenthesizedExpression")
  ) {
    cur = getFirstChildByKey(cur, "expression");
  }
  return cur;
}

function nodeContainsSpan(node: NormalizedAstNode, startOffset: number, endOffset: number, line: number): boolean {
  if (typeof node.s === "number" && typeof node.e === "number" && startOffset >= 0 && endOffset >= startOffset) {
    return node.s <= startOffset && node.e >= endOffset;
  }
  // `l` is [startLine, startColumn, endLine, endColumn].
  if (Array.isArray(node.l) && node.l.length >= 4) {
    return node.l[0] <= line && node.l[2] >= line;
  }
  return false;
}

function extractCalleeTerminalName(node: NormalizedAstNode | null): string | null {
  const cur = unwrapTypeWrapper(node);
  if (!cur) return null;
  if (cur.t === "Identifier" && typeof cur.n === "string" && cur.n.length > 0) {
    return cur.n;
  }
  if (cur.t === "MemberExpression" || cur.t === "OptionalMemberExpression") {
    const prop = getFirstChildByKey(cur, "property");
    if (prop?.t === "Identifier" && typeof prop.n === "string" && prop.n.length > 0) {
      return prop.n;
    }
  }
  return null;
}

interface PackageImportBinding {
  /** Imported export name, `default`, or `*` for namespace imports. */
  imported: string;
  specifier: string;
}

/** Module-scope import bindings. Only non-relative (package) specifiers can bind supported wrappers. */
function collectPackageImportBindings(doc: NormalizedAstDocument): Map<string, PackageImportBinding> {
  const out = new Map<string, PackageImportBinding>();
  const stack: Array<{ node: NormalizedAstNode; depth: number }> = [{ node: doc.root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < 512) {
    const { node, depth } = stack.pop()!;
    visited++;
    if (node.t === "ImportDeclaration") {
      const specifier = getFirstChildByKey(node, "source")?.n;
      if (typeof specifier !== "string" || node.m?.importKind === "type") continue;
      for (const spec of getChildrenByKey(node, "specifiers")) {
        const local = getFirstChildByKey(spec, "local")?.n;
        if (typeof local !== "string" || !local || spec.m?.importKind === "type") continue;
        if (spec.t === "ImportSpecifier") {
          const imported = getFirstChildByKey(spec, "imported")?.n;
          out.set(local, { imported: typeof imported === "string" && imported ? imported : local, specifier });
        } else if (spec.t === "ImportDefaultSpecifier") {
          out.set(local, { imported: "default", specifier });
        } else if (spec.t === "ImportNamespaceSpecifier") {
          out.set(local, { imported: "*", specifier });
        }
      }
      continue;
    }
    if (depth >= 2) continue;
    for (const ch of node.c ?? []) if (ch) stack.push({ node: ch, depth: depth + 1 });
  }
  return out;
}

/**
 * Resolves the callee to a supported wrapper only through a package import binding.
 * A locally declared function that merely shares a wrapper name (`function debounce()`),
 * a relative-module import, or an unbound global never qualifies.
 */
function resolveSupportedWrapperBinding(
  rawCallee: NormalizedAstNode | null,
  bindings: ReadonlyMap<string, PackageImportBinding>
): string | null {
  const callee = unwrapTypeWrapper(rawCallee);
  if (!callee) return null;
  if (callee.t === "Identifier" && typeof callee.n === "string") {
    const binding = bindings.get(callee.n);
    if (!binding) return null;
    if (binding.imported === "*" || binding.imported === "default") return null;
    return wrapperExports.get(binding.specifier)?.has(binding.imported) ? binding.imported : null;
  }
  if (callee.t === "MemberExpression" || callee.t === "OptionalMemberExpression") {
    const object = unwrapTypeWrapper(getFirstChildByKey(callee, "object"));
    const prop = extractCalleeTerminalName(callee);
    if (object?.t !== "Identifier" || typeof object.n !== "string" || !prop) return null;
    const binding = bindings.get(object.n);
    if (!binding || (binding.imported !== "*" && binding.imported !== "default")) return null;
    if (callee.m?.computed || callee.v?.computed) return null;
    if (binding.imported === "default" && !["react", "lodash", "lodash-es"].includes(binding.specifier)) return null;
    return wrapperExports.get(binding.specifier)?.has(prop) ? prop : null;
  }
  return null;
}

function isSupportedCallableInitEnclosingRef(
  rawNode: NormalizedAstNode | null,
  refStart: number,
  refEnd: number,
  refLine: number,
  bindings: ReadonlyMap<string, PackageImportBinding>,
  depth = 0
): boolean {
  if (depth > 2) return false;
  const node = unwrapTypeWrapper(rawNode);
  if (!node || !nodeContainsSpan(node, refStart, refEnd, refLine)) return false;

  // Direct function/arrow expression bound to the variable (`const fn = () => helper()`).
  if (node.t === "ArrowFunctionExpression" || node.t === "FunctionExpression") {
    return true;
  }

  // Supported wrappers must resolve to a package import binding (identity, not just the name).
  // Never inspects `callee` for ownership (rejects IIFEs) and never accepts arbitrary
  // factories/registrations or plain objects.
  if (node.t === "CallExpression" || node.t === "OptionalCallExpression") {
    const wrapper = resolveSupportedWrapperBinding(getFirstChildByKey(node, "callee"), bindings);
    if (!wrapper) return false;
    const arg = getChildrenByKey(node, "arguments")[wrapper === "createAsyncThunk" ? 1 : 0];
    return isSupportedCallableInitEnclosingRef(arg ?? null, refStart, refEnd, refLine, bindings, depth + 1);
  }

  return false;
}

/**
 * Verifies from a parse-fingerprint-bound AST that a `constant`/`variable` declaration
 * binds either a direct function/arrow expression or an explicitly supported higher-order
 * callable/thunk wrapper whose direct callable argument encloses the reference site.
 *
 * Rejects eager non-callable initializers (`const x = fn()`), IIFEs (`const x = (() => fn())()`),
 * arbitrary factory/registration calls (`items.map(() => fn())`, `bus.on("e", () => fn())`,
 * `customFactory(() => fn())`), and plain object literals. Returns `null` when no variable
 * declarator binds the symbol, so callers can distinguish "not variable-bound" from "rejected".
 */
function verifyAstVariableBoundCallableOwner(
  doc: NormalizedAstDocument,
  from: IndexedSymbolSite,
  ref: StoredSymbolReferenceRecord
): boolean | null {
  const stack = [{node: doc.root, moduleScope: true}];
  let visited = 0;
  while (stack.length > 0 && visited < 4096) {
    const {node, moduleScope} = stack.pop()!;
    visited++;
    if (node.t === "VariableDeclarator") {
      const id = getFirstChildByKey(node, "id");
      const lineStart = Array.isArray(node.l) && node.l.length >= 1 ? node.l[0] : -1;
      const lineEnd = Array.isArray(node.l) && node.l.length >= 4 ? node.l[2] : lineStart;
      const matchesName = id?.t === "Identifier" && id.n === from.name;
      const matchesLines = lineStart <= from.line && lineEnd >= from.endLine && from.line <= lineEnd;
      const matchesOffset =
        typeof from.startOffset === "number" &&
        typeof from.endOffset === "number" &&
        typeof node.s === "number" &&
        typeof node.e === "number"
          ? node.s <= from.startOffset && node.e >= from.endOffset
          : true;

      if (matchesName && matchesLines && matchesOffset && nodeContainsSpan(node, ref.startOffset, ref.endOffset, ref.line)) {
        return isSupportedCallableInitEnclosingRef(
          getFirstChildByKey(node, "init"),
          ref.startOffset,
          ref.endOffset,
          ref.line,
          moduleScope ? collectPackageImportBindings(doc) : new Map(),
          0
        );
      }
    }
    // Prune subtrees that cannot contain the reference site so the bounded traversal budget is
    // never exhausted by unrelated declarations in large files (fail-closed truncation).
    for (const ch of node.c ?? []) {
      if (!ch) continue;
      const located = (typeof ch.s === "number" && typeof ch.e === "number") || (Array.isArray(ch.l) && ch.l.length >= 4);
      if (!located || nodeContainsSpan(ch, ref.startOffset, ref.endOffset, ref.line)) {
        stack.push({node: ch, moduleScope: moduleScope && ["File", "Program", "ExportNamedDeclaration", "VariableDeclaration"].includes(node.t)});
      }
    }
  }
  return null; // No variable declarator binds this symbol (e.g. a function declaration).
}

function edgeKindPriority(edgeType: string, requestedRelationships?: readonly string[]): number {
  const wantsFlow = requestedRelationships?.some(
    (r) => r === "flow_trace" || r === "callers" || r === "state_transition"
  );
  const wantsDeps = requestedRelationships?.some((r) => r === "dependencies" || r === "dependents");
  switch (edgeType) {
    case "calls_symbol":
    case "dispatches_thunk":
      return 30 + (wantsFlow ? 10 : 0);
    case "binds_handler":
    case "renders_component":
      return 24 + (wantsFlow ? 8 : 0);
    case "references_symbol":
      return 18 + (wantsDeps ? 8 : 0);
    case "imports_symbol":
      return 8 + (wantsDeps ? 6 : 0);
    default:
      return 2;
  }
}

function prioritizeVerificationCandidates(
  edges: ContextRelationshipEntry[],
  options?: RelationshipVerificationOptions
): ContextRelationshipEntry[] {
  const seenRecordIds = new Set<string>();
  const eligible: Array<{ edge: ContextRelationshipEntry; originalIndex: number }> = [];
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    if (
      !edge.sourceRecordId ||
      edge.resolutionStatus !== "resolved" ||
      !edge.fromNodeId.startsWith("sym:") ||
      !edge.toNodeId?.startsWith("sym:")
    ) {
      continue;
    }
    if (seenRecordIds.has(edge.sourceRecordId)) continue;
    seenRecordIds.add(edge.sourceRecordId);
    eligible.push({ edge, originalIndex: i });
  }

  // Detect two-hop relay nodes (nodes that have both an incoming and outgoing candidate edge)
  const incomingNodes = new Set<string>();
  const outgoingNodes = new Set<string>();
  for (const { edge } of eligible) {
    outgoingNodes.add(edge.fromNodeId);
    if (edge.toNodeId) incomingNodes.add(edge.toNodeId);
  }
  const relayNodes = new Set<string>();
  for (const nodeId of incomingNodes) {
    if (outgoingNodes.has(nodeId)) relayNodes.add(nodeId);
  }

  const relevant = options?.relevantNodeIds;
  const prioritySyms = options?.prioritySymbolIds;

  eligible.sort((a, b) => {
    const score = (edge: ContextRelationshipEntry): number => {
      let s = edgeKindPriority(edge.edgeType, options?.requestedRelationships);
      if (relevant && relevant.size > 0) {
        const fromRel = relevant.has(edge.fromNodeId);
        const toRel = Boolean(edge.toNodeId && relevant.has(edge.toNodeId));
        if (fromRel && toRel) s += 26;
        else if (fromRel || toRel) s += 14;
      }
      if (prioritySyms && prioritySyms.size > 0) {
        const fromId = edge.fromNodeId.slice(4);
        const toId = edge.toNodeId!.slice(4);
        if (prioritySyms.has(fromId) || prioritySyms.has(toId)) s += 18;
      }
      if (relayNodes.has(edge.fromNodeId) || (edge.toNodeId && relayNodes.has(edge.toNodeId))) {
        s += 16;
      }
      return s;
    };
    const diff = score(b.edge) - score(a.edge);
    if (diff !== 0) return diff;
    return a.originalIndex - b.originalIndex;
  });

  const maxCandidates = Math.max(
    1,
    Math.min(
      options?.maxVerifiedCandidates ?? DEFAULT_MAX_VERIFIED_CANDIDATES,
      HARD_MAX_VERIFIED_CANDIDATES
    )
  );
  return eligible.slice(0, maxCandidates).map((entry) => entry.edge);
}

/** Promote only a proven static reference with both declarations and its exact
 * reference site bound to current source. Other edges retain their indexed status. */
export async function verifyRelationshipSites(
  root: string,
  storage: Pick<StageStorageFacade, "getFileByPath" | "getClassificationsByFileIds" | "getParseResultsByFileIds">,
  sourceCache: ContextSourceReadCache,
  edges: ContextRelationshipEntry[],
  remainingBytes: number,
  signal?: AbortSignal,
  options?: RelationshipVerificationOptions
): Promise<number> {
  const symbols = new Map<string, IndexedSymbolSite | null>();
  const parseResults = new Map<number, StoredParseResultRecord | null>();
  const astDocs = new Map<number, NormalizedAstDocument | null>();
  const outgoingCache = new Map<number, { refsById: Map<string, StoredSymbolReferenceRecord>; exhausted: boolean; nextOffset: number; pagesLoaded: number }>();
  const maxPages = Math.max(1, Math.min(options?.maxReferencePagesPerFile ?? DEFAULT_MAX_REFERENCE_PAGES_PER_FILE, 32));
  let bytesRead = 0;

  async function symbolSite(nodeId: string): Promise<IndexedSymbolSite | null> {
    if (symbols.has(nodeId)) return symbols.get(nodeId)!;
    const id = nodeId.slice(4);
    const units = await getKnowledgeUnitsByEntity(root, "symbol", id);
    const unit = units.find((u) => u.unitType === "symbol" && u.entityId === id);
    let site: IndexedSymbolSite | null = null;
    if (unit?.relativePath && unit.fileId != null && !isSensitivePath(unit.relativePath)) {
      const ref = JSON.parse(unit.sourceRefJson);
      const metadata = JSON.parse(unit.metadataJson);
      if (ref.symbolId === id && ref.parseContentHash && Number.isInteger(ref.startLine) && ref.startLine > 0) {
        site = {
          fileId: unit.fileId,
          relativePath: unit.relativePath,
          name: unit.title,
          line: ref.startLine,
          endLine: ref.endLine,
          kind: metadata.kind,
          sourceFingerprint: ref.parseContentHash,
          ...(typeof ref.startOffset === "number" ? { startOffset: ref.startOffset } : {}),
          ...(typeof ref.endOffset === "number" ? { endOffset: ref.endOffset } : {}),
        };
      }
    }
    symbols.set(nodeId, site);
    return site;
  }

  async function loadParseResult(fileId: number): Promise<StoredParseResultRecord | null> {
    if (parseResults.has(fileId)) return parseResults.get(fileId)!;
    const [parse] = await storage.getParseResultsByFileIds([fileId]);
    const record = parse ?? null;
    parseResults.set(fileId, record);
    return record;
  }

  async function loadValidatedAst(fileId: number, parse: StoredParseResultRecord): Promise<NormalizedAstDocument | null> {
    if (astDocs.has(fileId)) return astDocs.get(fileId)!;
    let doc: NormalizedAstDocument | null = null;
    try {
      const artifact = await getAstArtifactByFileId(root, fileId);
      if (artifact) {
        doc = decodeValidatedAstArtifact(parse, artifact, MAX_DECOMPRESSED_AST_BYTES);
      }
    } catch {
      doc = null;
    }
    astDocs.set(fileId, doc);
    return doc;
  }

  async function findProvenOutgoingReference(
    fileId: number,
    referenceId: string
  ): Promise<StoredSymbolReferenceRecord | null> {
    let entry = outgoingCache.get(fileId);
    if (!entry) {
      entry = { refsById: new Map(), exhausted: false, nextOffset: 0, pagesLoaded: 0 };
      outgoingCache.set(fileId, entry);
    }
    const existing = entry.refsById.get(referenceId);
    if (existing) return existing;

    while (!entry.exhausted && entry.pagesLoaded < maxPages) {
      if (signal?.aborted) return null;
      const page = await queryOutgoingReferences(root, fileId, {
        resolvedOnly: true,
        minConfidenceTier: "proven",
        offset: entry.nextOffset,
        limit: REFERENCE_PAGE_SIZE,
      });
      entry.pagesLoaded++;
      entry.nextOffset += page.length;
      for (const rec of page) {
        entry.refsById.set(rec.referenceId, rec);
      }
      if (page.length < REFERENCE_PAGE_SIZE) {
        entry.exhausted = true;
      }
      const hit = entry.refsById.get(referenceId);
      if (hit) return hit;
    }
    return null;
  }

  async function verifyLine(site: IndexedSymbolSite, line: number): Promise<boolean> {
    const result = await readVerifiedRedactedExcerpt(
      root,
      storage,
      {
        fileId: site.fileId,
        relativePath: site.relativePath,
        startLine: line,
        endLine: line,
        expectedContentHash: site.sourceFingerprint,
        maxBytes: Math.max(0, remainingBytes - bytesRead),
      },
      undefined,
      sourceCache
    );
    bytesRead += result.bytesRead;
    return result.ok && !result.stale && result.startLine === line && result.endLine === line;
  }

  const candidates = prioritizeVerificationCandidates(edges, options);
  for (const edge of candidates) {
    if (signal?.aborted || bytesRead >= remainingBytes) break;
    const [from, to] = await Promise.all([symbolSite(edge.fromNodeId), symbolSite(edge.toNodeId!)]);
    if (!from || !to) continue;

    const needsCallableOwnerCheck =
      edge.edgeType === "calls_symbol" || edge.edgeType === "dispatches_thunk";
    const isDirectCallable = DIRECT_CALLABLE_KINDS.has(from.kind);
    const isVariableCallableCandidate = VARIABLE_CALLABLE_KINDS.has(from.kind);
    if (needsCallableOwnerCheck && !isDirectCallable && !isVariableCallableCandidate) {
      continue;
    }

    const parse = await loadParseResult(from.fileId);
    if (!parse) continue;

    const ref = await findProvenOutgoingReference(from.fileId, edge.sourceRecordId!);
    if (
      !ref ||
      ref.resolutionStatus !== "resolved" ||
      ref.candidateCount > 1 ||
      ref.sourceParseFingerprint !== parse.parseFingerprint ||
      ref.refKind !== edge.edgeType ||
      ref.fromSymbolId !== edge.fromNodeId.slice(4) ||
      ref.targetSymbolId !== edge.toNodeId!.slice(4) ||
      ref.targetFileId !== to.fileId ||
      ref.line < from.line ||
      ref.line > from.endLine
    ) {
      continue;
    }

    // For variable-bound callables/thunks/factories (`constant`/`variable`), require AST proof
    // that the call site executes inside a callable body owned by the variable binding.
    // Component/hook/arrow kinds may also be extracted from `const X = wrapper(...)` declarations,
    // so a binding declarator found in the AST must pass the same wrapper-identity proof.
    if (needsCallableOwnerCheck) {
      const astDoc = await loadValidatedAst(from.fileId, parse);
      const owner = astDoc ? verifyAstVariableBoundCallableOwner(astDoc, from, ref) : null;
      if (!isDirectCallable ? owner !== true : owner === false || (!astDoc && from.kind !== "function" && from.kind !== "method" && from.kind !== "constructor")) {
        continue;
      }
    }

    if (!(await verifyLine(from, ref.line)) || !(await verifyLine(to, to.line))) continue;
    const isImportedMemberSemantic =
      ref.resolutionReason === "resolved_imported_instance_member_call" ||
      ref.resolutionReason === "resolved_imported_instance_member_ref" ||
      ref.resolutionReason === "resolved_rtk_thunk_lifecycle";
    edge.verifiedSite = {
      provenance: "static_reference_index",
      referenceId: ref.referenceId,
      source: publicSite(from, ref.line),
      target: publicSite(to, to.line),
      ...(isImportedMemberSemantic
        ? {
            memberName: ref.sourceName,
            relationshipSemantics: ref.resolutionReason,
            referenceProvenance: ref.provenance,
          }
        : {}),
    };
  }
  return bytesRead;
}
