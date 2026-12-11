import { getFileDependencies, getSymbolsByFileId, type StoredFileRecord, type StoredSymbolRecord } from "../native/codetraxisCore";
import { analyzeAxiosFile } from "../utils/indexer/knowledge/adapters/axiosAdapter";
import { isExecutableSymbolRecord } from "../utils/indexer/knowledge/semanticRanking";
import { expandIdentifierTokens } from "../utils/indexer/knowledge/tokenizer";
import type { NormalizedAstDocument, NormalizedAstNode } from "../utils/indexer/parsers/parserTypes";
import { redactSensitiveText } from "../utils/security/secretRedactor";
import type { InspectionFocus } from "./skillTypes";

export interface FocusCandidate {
  aliases?:string[];
  file?:StoredFileRecord;
  hash?:string;
  startLine: number;
  endLine: number;
  symbol?: StoredSymbolRecord;
  requirement?: string;
}

function words(text: string) {
  return new Set(expandIdentifierTokens(text).toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(word => word.length > 1).map(word => word.length > 3 ? word.replace(/s$/, "") : word));
}

function* nodes(root: NormalizedAstNode): Generator<NormalizedAstNode> {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    yield node;
    for (let i = (node.c?.length ?? 0) - 1; i >= 0; i--) pending.push(node.c![i]);
  }
}

// Require a body at the indexed declaration. An exported action binding, a TS
// overload signature and an interface method can have the same name as the implementation.
function implementationRanges(document: NormalizedAstDocument) {
  const implementations = new Map<string,NormalizedAstNode[]>();
  for (const declaration of nodes(document.root)) {
    const value = declaration.c?.find(child => child.k === "init" || child.k === "value");
    const fn = value ?? declaration;
    if (!["FunctionDeclaration","FunctionExpression","ArrowFunctionExpression","ObjectMethod","ClassMethod"].includes(fn.t) ||
        !fn.c?.some(child => child.k === "body")) continue;
    const name = declaration.c?.find(child => child.k === "id" || child.k === "key")?.n;
    if (!name) continue;
    const ranges = implementations.get(name) ?? [];
    ranges.push(declaration);
    implementations.set(name,ranges);
  }
  return implementations;
}

// Select whole active JSX child expressions, including both outcomes of a ternary.
// An attribute expression or a JSXEmptyExpression containing a comment proves no render branch.
function renderingRanges(document: NormalizedAstDocument, symbol: StoredSymbolRecord, terms: Set<string>) {
  const choices: Array<{node:NormalizedAstNode; names:string[]; direct:boolean}> = [];
  type Frame = {node:NormalizedAstNode; parent?:NormalizedAstNode; enclosing?:NormalizedAstNode};
  const pending:Frame[] = [{node:document.root}];
  while (pending.length) {
    const {node,parent,enclosing:outer} = pending.pop()!;
    let enclosing = outer;
    if (node.e! < symbol.startOffset || node.s! > symbol.endOffset) continue;
    if (node.t === "JSXExpressionContainer" && node.k === "children" &&
        node.s! >= symbol.startOffset && node.e! <= symbol.endOffset) {
      const expression = node.c?.find(child => child.k === "expression");
      const guard = expression?.c?.find(child => child.k === "test" || child.k === "left");
      if (guard && (expression?.t === "LogicalExpression" || expression?.t === "ConditionalExpression")) {
        enclosing ??= node;
        const names = [...nodes(guard)].filter(n => n.t === "Identifier" && n.n).map(n => n.n!);
        choices.push({node:enclosing,names,direct:names.length === 1});
      } else if (expression?.t === "Identifier" && expression.n && parent?.t === "JSXElement") {
        choices.push({node:enclosing ?? parent,names:[expression.n],direct:true});
      }
    }
    for (const child of node.c ?? []) pending.push({node:child,parent:node,enclosing});
  }
  const direct = new Set(choices.filter(c => c.direct).flatMap(c => c.names));
  const selected = choices.filter(c => c.names.some(name =>
    (c.direct || !direct.has(name)) && ((name === "text" && terms.has("message")) || [...words(name)].some(term => term !== "is" && term !== "has" && terms.has(term)))));
  const ranges: FocusCandidate[] = [];
  for (const {node} of selected.sort((a,b) => a.node.s! - b.node.s!)) {
    if (!node.l) continue;
    const [startLine,,endLine] = node.l;
    const previous = ranges[ranges.length - 1];
    if (previous && startLine <= previous.endLine) previous.endLine = Math.max(previous.endLine,endLine);
    else ranges.push({startLine,endLine,symbol,requirement:symbol.name + ".render"});
  }
  return ranges;
}

function moduleBindings(document:NormalizedAstDocument) {
  const allocations = new Map<number,string>();
  const callbacks = new Map<string,NormalizedAstNode>();
  for (const statement of document.root.c ?? []) {
    const declaration = statement.t === "ExportNamedDeclaration"
      ? statement.c?.find(node => node.k === "declaration") : statement;
    if (declaration?.t !== "VariableDeclaration") continue;
    for (const node of declaration.c ?? []) {
      const id = node.c?.find(child => child.k === "id" && child.t === "Identifier");
      const init = node.c?.find(child => child.k === "init");
      if (!id?.n || init?.s === undefined) continue;
      allocations.set(init.s,id.n);
      if (declaration.m?.kind === "const" && ["ArrowFunctionExpression","FunctionExpression"].includes(init.t)) {
        callbacks.set(id.n,node);
      }
    }
  }
  return {allocations,callbacks};
}

async function interceptorRanges(root: string, file: StoredFileRecord, document: NormalizedAstDocument,
  symbol: StoredSymbolRecord | undefined, query:string, pinned:boolean, signal?: AbortSignal) {
  const dependencies = [];
  for (let offset = 0; ; ) {
    signal?.throwIfAborted();
    const page = await getFileDependencies(root,file.fileId,{offset,limit:100});
    dependencies.push(...page);
    if (page.length < 100) break;
    offset += page.length;
  }
  const analysis = analyzeAxiosFile({fileId:file.fileId, relativePath:file.relativePath, document, dependencies, signal});
  const allocations = analysis.instances.filter(i => i.allocationSite);
  const identifiers = new Set(query.split(/[^\w$]+/));
  const named = allocations.filter(i => i.bindingNames.some(name => identifiers.has(name)));
  const matched = symbol && allocations.find(i => i.bindingNames.includes(symbol.name) &&
    i.allocationSite!.startOffset >= symbol.startOffset && i.allocationSite!.startOffset < symbol.endOffset);
  let instance = matched;
  if (!pinned) {
    if (named.length > 1) instance = undefined;
    else if (named.length === 1) instance = named[0];
    else if (!instance && allocations.length === 1 && !/\b[a-z]+[A-Z]\w*/.test(query)) instance = allocations[0];
  }
  const ranges: FocusCandidate[] = [];
  const missing = new Set<string>();
  if (!instance || instance.reassigned) {
    if (/interceptor/i.test(query) || instance?.reassigned) missing.add("interceptor_registration");
    return {ranges,missing};
  }
  const requested = new Set<string>();
  if (/\brequest\b|auth(?:entication|orization)?\b/i.test(query)) requested.add("request");
  if (/\bresponse\b|\b(refresh|retry|401)\b/i.test(query)) requested.add("response");
  if (!requested.size) { requested.add("request"); requested.add("response"); }
  // Restrict proof to direct module-level registrations on the actual allocation binding.
  // A nested function or block can shadow a same-named client.
  const program = document.root.t === "Program" ? document.root : document.root.c?.find(n => n.t === "Program");
  const calls = new Map((program?.c ?? []).filter(n => n.t === "ExpressionStatement")
    .map(n => n.c?.find(c => c.k === "expression")).filter((n): n is NormalizedAstNode => !!n)
    .map(n => [n.s,n]));
  const module = moduleBindings(document);
  const binding = module.allocations.get(instance.allocationSite!.startOffset);
  for (const evidence of analysis.evidence) {
    if (evidence.kind !== "interceptor_use" || evidence.instanceId !== instance.instanceId) continue;
    const call = calls.get(evidence.startOffset);
    let receiver = call?.c?.find(n => n.k === "callee");
    while (receiver?.t === "MemberExpression" && !receiver.m?.computed) receiver = receiver.c?.find(n => n.k === "object");
    const phase = String(evidence.details.phase);
    if (receiver?.t !== "Identifier" || !receiver.n || !requested.has(phase)) continue;
    // Limit the receiver to the binding declared by this allocation. Aliases can be rebound separately.
    if (receiver.n !== binding) continue;
    const requirement = receiver.n + "." + phase;
    const callbacks = call?.c?.filter(n => n.k === "arguments").slice(0,2) ?? [];
    ranges.push({startLine:evidence.startLine, endLine:evidence.endLine, requirement});
    let hasHandler = false;
    for (const callback of callbacks) {
      if (callback.t === "NullLiteral") continue;
      if (["ArrowFunctionExpression","FunctionExpression"].includes(callback.t)) {
        hasHandler = true;
        continue;
      }
      const local = callback.t === "Identifier" && callback.n ? module.callbacks.get(callback.n) : undefined;
      if (local?.l && local.e! < evidence.startOffset) {
        hasHandler = true;
        const [startLine,,endLine] = local.l;
        if (!ranges.some(range => range.requirement === requirement && startLine >= range.startLine && endLine <= range.endLine)) {
          ranges.push({startLine,endLine,requirement});
        }
      } else missing.add(requirement);
    }
    if (!hasHandler) missing.add(requirement);
  }
  for (const phase of requested) {
    const requirement = (binding ?? "interceptor") + "." + phase;
    if (!ranges.some(range => range.requirement === requirement)) missing.add(requirement);
  }
  if (analysis.omissions.length) missing.add("interceptor_enumeration");
  return {ranges, missing};
}

export async function focusCandidates(root: string, file: StoredFileRecord, focus: InspectionFocus,
  explicit: StoredSymbolRecord | null, taskTerms: string[], loadAst: () => Promise<NormalizedAstDocument | undefined>,
  signal?: AbortSignal) {
  const query = [focus.task, focus.obligation].filter(Boolean).join(" ");
  const terms = words([query, ...taskTerms].join(" "));
  const exact = new Set(query.match(/\b(?:[a-z]+[A-Z][\w$]*|[A-Z][a-z]+[A-Z][\w$]*|[a-z]+_[\w$]+)\b/g) ?? []);
  const identifiers = new Set(query.split(/[^\w$]+/));
  const named = new Map<string, StoredSymbolRecord[]>();
  const rendering = /\b(render\w*|display\w*|jsx|shows?)\b/i.test(query) && /\.[jt]sx$/.test(file.relativePath);
  let best = explicit ?? undefined;
  let bestScore = 0;
  if (!explicit) for (let offset = 0; ; ) {
    signal?.throwIfAborted();
    const page = await getSymbolsByFileId(root, file.fileId, {offset, limit:100});
    if (!page.length) break;
    for (const symbol of page) {
      if (focus.range && (symbol.startLine > focus.range.startLine || symbol.endLine < focus.range.endLine)) continue;
      const matches = [...words(symbol.name)].filter(term => terms.has(term)).length;
      if (!matches && !focus.range) continue;
      const executable = isExecutableSymbolRecord(symbol.name, {kind:symbol.kind, semanticRole:symbol.semanticRole});
      const requested = exact.has(symbol.name) || identifiers.has(symbol.name);
      if (executable && requested) {
        const candidates = named.get(symbol.name) ?? [];
        candidates.push(symbol);
        named.set(symbol.name, candidates);
      }
      const component = rendering && executable && /^[A-Z]/.test(symbol.name) && requested;
      const score = matches * 10 + Number(exact.has(symbol.name) || component) * 100 + Number(executable) * 20 + Number(component) * 100;
      if (!best || score > bestScore || (score === bestScore && symbol.endLine-symbol.startLine < best.endLine-best.startLine)) {
        best = symbol;
        bestScore = score;
      }
    }
    offset += page.length;
  }
  const missing = new Set<string>();
  const range = focus.range ?? best;
  const fallback: FocusCandidate[] = range ? [{startLine:range.startLine,endLine:range.endLine,symbol:best}] : [];
  if (focus.range) return {ranges:fallback, missing};
  if (/\b(interceptors?|auth(?:entication|orization)?|refresh|retry)\b/i.test(query)) {
    const document = await loadAst();
    if (document) {
      const registration = await interceptorRanges(root,file,document,best,query,!!explicit,signal);
      if (registration.ranges.length) return registration;
      for (const requirement of registration.missing) missing.add(requirement);
    }
  }
  // A list of implementation identifiers is intentionally narrower than arbitrary prose.
  const lists = query.replace(/`([\w$]+)`/g, "$1").matchAll(/\b([A-Za-z_$][\w$]*(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)[A-Za-z_$][\w$]*)+)\b/g);
  const requestedNames = new Set<string>();
  for (const [list] of lists) {
    const names = list.split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
    if (names.every(n => exact.has(n) || named.has(n))) {
      for (const name of names) requestedNames.add(name);
    }
  }
  const exactImplementations = [...named.keys()].filter(name => exact.has(name));
  if (!explicit && (requestedNames.size > 1 || exactImplementations.length > 1)) {
    const ranges: FocusCandidate[] = [];
    const document = await loadAst();
    const bodies = document && implementationRanges(document);
    for (const name of new Set([...requestedNames, ...exactImplementations])) {
      const records = named.get(name)?.filter(symbol => bodies?.get(name)?.some(declaration =>
        declaration.s! >= symbol.startOffset && declaration.e! <= symbol.endOffset));
      if (records?.length === 1) ranges.push({startLine:records[0].startLine,endLine:records[0].endLine,symbol:records[0],requirement:name});
      else missing.add(redactSensitiveText(name).text);
    }
    if (ranges.length || missing.size) return {ranges, missing};
  }
  if (rendering && best && /^[A-Z]/.test(best.name)) {
    const document = await loadAst();
    const ranges = document && renderingRanges(document,best,words(query));
    if (ranges?.length) return {ranges, missing};
  }
  return {ranges:fallback, missing};
}
