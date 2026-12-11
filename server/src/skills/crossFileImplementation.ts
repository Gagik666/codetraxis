import {getAstArtifactByFileId, getFileByPath, getFileDependencies, getParseResultsByFileIds, getSymbolsByFileId,
  type StoredFileRecord, type StoredDependencyRecord} from "../native/codetraxisCore";
import {decodeValidatedAstArtifact} from "../utils/indexer/parsers/validatedAstArtifact";
import {MAX_DECOMPRESSED_AST_BYTES, type NormalizedAstNode as Node} from "../utils/indexer/parsers/parserTypes";
import {ContextSourceReadCache} from "../utils/indexer/knowledge/sourceExcerptReader";
import {LocalApiError} from "./skillTypes";
import type {FocusCandidate} from "./focusedCandidates";

const child = (n:Node | undefined,k:string) => n?.c?.find(c => c.k === k);
function property(object:Node | undefined,name:string) {
  if (object?.t !== "ObjectExpression" || object.c?.some(p => p.t === "SpreadElement" || p.m?.computed)) return;
  const matches = object.c?.filter(p => child(p,"key")?.n === name);
  if (matches?.some(p=>p.m?.kind==="get" || p.m?.kind==="set")) return;
  return matches?.length === 1 ? matches[0] : undefined;
}

interface Module {
  file:StoredFileRecord;
  statements:Node[];
  declarations:Node[];
  dependencies:StoredDependencyRecord[];
  hash:string;
  written:Set<string>;
}

// Refuse declaration-only proof when the module also writes the binding or its members.
function writtenBindings(root:Node) {
  const names = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    let target = node.t === "AssignmentExpression" ? child(node,"left")
      : node.t === "UpdateExpression" || node.m?.operator === "delete" ? child(node,"argument") : undefined;
    const callee = child(node,"callee");
    if (child(callee,"object")?.n === "Object" &&
        ["assign","defineProperty","defineProperties"].includes(child(callee,"property")?.n ?? "")) target=child(node,"arguments");
    while (target?.t === "MemberExpression") target=child(target,"object");
    if (target?.t === "Identifier" && target.n) names.add(target.n);
    for (const c of node.c ?? []) stack.push(c);
  }
  return names;
}

// Walk only explicit named ES module bindings. Every visited module is an anchor
// for freshness checks, even when its text is not included on the current page.
export async function crossFileImplementations(root:string, origin:StoredFileRecord, names:Set<string>,
  cache:ContextSourceReadCache, visible:(ids:number[])=>Promise<Map<number,{relativePath:string}>>, signal?:AbortSignal) {
  const modules = new Map<number,Module>();
  async function load(file:StoredFileRecord) {
    if (modules.has(file.fileId)) return modules.get(file.fileId);
    if (modules.size >= 12 || !(await visible([file.fileId])).has(file.fileId)) return;
    const [parse] = await getParseResultsByFileIds(root,[file.fileId]);
    if (!parse?.contentHash || parse.status !== "completed") return;
    const artifact = await getAstArtifactByFileId(root,file.fileId);
    if (!artifact) return;
    const doc = decodeValidatedAstArtifact(parse,artifact,MAX_DECOMPRESSED_AST_BYTES);
    const {result} = await cache.read(root,file.fileId,file.relativePath,256*1024);
    if (result.kind === "skipped_oversized") return;
    if (result.kind !== "ok" || result.contentHash !== parse.contentHash)
      throw new LocalApiError("SOURCE_SNAPSHOT_CHANGED","Cannot verify implementation binding against indexed source.");
    const statements = doc.root.c ?? [];
    const declarations = statements.flatMap(s => {
      const d = s.t === "ExportNamedDeclaration" ? child(s,"declaration") : s;
      if (d?.t === "VariableDeclaration" && d.m?.kind === "const") return d.c ?? [];
      return d?.t === "FunctionDeclaration" ? [d] : [];
    });
    const module = {file, statements,declarations,hash:parse.contentHash,written:writtenBindings(doc.root),dependencies:await getFileDependencies(root,file.fileId,{limit:1000})};
    modules.set(file.fileId,module);
    return module;
  }

  async function resolve(m:Module,name:string, exported:boolean, member:string | undefined, seen:Set<string>):Promise<FocusCandidate|undefined> {
    signal?.throwIfAborted();
    const key = JSON.stringify([m.file.fileId,name,exported,member]);
    if (seen.has(key) || seen.size >= 16) return;
    seen.add(key);
    if (m.written.has(name)) return;
    async function follow(statement:Node, imported:string) {
      const source = child(statement,"source")?.n;
      if (!source?.startsWith(".")) return;
      const ids = new Set(m.dependencies.filter(d=>d.sourceSpecifier===source && !d.isTypeOnly &&
        d.resolutionStatus==="resolved_internal" && d.targetFileId).map(d=>d.targetFileId!));
      if (ids.size !== 1) return;
      const [id] = ids;
      const path = (await visible([id])).get(id)?.relativePath;
      const file = path && await getFileByPath(root,path);
      const next = file && file.fileId===id && await load(file);
      return next ? resolve(next,imported,true,member,seen) : undefined;
    }
    if (exported) {
      for (const s of m.statements.filter(s=>s.t==="ExportNamedDeclaration" && s.m?.exportKind!=="type")) {
        const spec = s.c?.find(c=>c.t==="ExportSpecifier" && c.m?.exportKind!=="type" && child(c,"exported")?.n===name);
        if (spec) {
          const local = child(spec,"local")?.n;
          if (!local) return;
          return child(s,"source") ? follow(s,local) : resolve(m,local,false,member,seen);
        }
        const decl = child(s,"declaration");
        if (child(decl,"id")?.n===name || decl?.c?.some(d=>d.t==="VariableDeclarator" && child(d,"id")?.n===name))
          return resolve(m,name,false,member,seen);
      }
      return;
    }
    for (const s of m.statements.filter(s=>s.t==="ImportDeclaration" && s.m?.importKind!=="type")) {
      const spec = s.c?.find(c=>c.t==="ImportSpecifier" && c.m?.importKind!=="type" && child(c,"local")?.n===name);
      const imported = child(spec,"imported")?.n;
      if (imported) return follow(s,imported);
    }
    const decl = m.declarations.find(d=>child(d,"id")?.n===name);
    const target = member ? property(child(decl,"init"),member) : decl;
    const body = child(target,"init") ?? child(target,"value") ?? target;
    if (!target || !body || !["ObjectMethod","FunctionDeclaration","FunctionExpression","ArrowFunctionExpression"].includes(body.t) || !child(body,"body")) return;
    for (let offset=0;;offset+=100) {
      const symbols = await getSymbolsByFileId(root,m.file.fileId,{offset,limit:100});
      const symbol = symbols.find(s=>s.name===(member??name) && s.startOffset<=target.s! && s.endOffset>=target.e! &&
        s.startLine===target.l?.[0] && s.endLine===target.l?.[2]);
      if (symbol) return {symbol,startLine:symbol.startLine,endLine:symbol.endLine,file:m.file,hash:m.hash};
      if (symbols.length<100) return;
    }
  }

  const result:FocusCandidate[] = [];
  const module = await load(origin);
  if (!module) return result;
  for (const name of names) {
    let candidate = await resolve(module,name,false,undefined,new Set());
    if (!candidate) candidate = await resolve(module,name,true,undefined,new Set());
    if (!candidate) {
      for (const d of module.declarations) {
        const id = child(d,"id"), init=child(d,"init");
        if (id?.t!=="ObjectPattern" || init?.t!=="MemberExpression" || init.m?.computed || child(init,"property")?.n!=="actions") continue;
        const entry=id.c?.find(p=>!p.m?.computed && child(p,"value")?.n===name);
        const action=child(entry,"key")?.n;
        const owner=child(init,"object");
        if (!action || owner?.t!=="Identifier" || module.written.has(owner.n!)) continue;
        const slice=module.declarations.find(v=>child(v,"id")?.n===owner.n);
        const factory=child(slice,"init"), callee=child(factory,"callee");
        if (factory?.t!=="CallExpression" || callee?.t!=="Identifier" || !module.dependencies.some(dep=>
          dep.resolvedPackageName==="@reduxjs/toolkit" && dep.resolutionStatus==="resolved_external" &&
          !dep.isTypeOnly && dep.importedName==="createSlice" && dep.localName===callee.n)) continue;
        const reducers=child(property(child(factory,"arguments"),"reducers"),"value");
        if (reducers?.t==="Identifier" && reducers.n) candidate=await resolve(module,reducers.n,false,action,new Set());
        break;
      }
    }
    if (candidate && candidate.file?.fileId!==origin.fileId) result.push({...candidate,requirement:name});
  }
  return result;
}
