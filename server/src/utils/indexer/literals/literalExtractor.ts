import crypto from "node:crypto";
import type { SourceLiteralInput, StoredSymbolRecord } from "../../../native/codetraxisCore";
import type { NormalizedAstDocument, NormalizedAstNode } from "../parsers/parserTypes";

export const LITERAL_EXTRACTOR_VERSION = 1;
const MODULE_PARENTS = new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"]);

function alias(value:string):string|null {
  if (!value.startsWith("/") && !value.includes("://")) return null;
  let candidate=value;
  const scheme=value.indexOf("://");
  if (scheme>=0) { const slash=value.indexOf("/",scheme+3); candidate=slash>=0?value.slice(slash):"/"; }
  const split=candidate.search(/[?#]/); const path=split>=0?candidate.slice(0,split):candidate;
  const suffix=split>=0?candidate.slice(split):"";
  const normalized=path.replace(/\/{2,}/g,"/").replace(/\/$/,"") || "/";
  return normalized+suffix;
}
function span(node:NormalizedAstNode){const l=node.l??[0,0,0,0];return {startOffset:node.s??0,endOffset:node.e??node.s??0,startLine:l[0],startColumn:l[1],endLine:l[2],endColumn:l[3]};}
function ownerFor(node:NormalizedAstNode,symbols:StoredSymbolRecord[]):string|null {
  const start=node.s??-1,end=node.e??-1;
  let best:StoredSymbolRecord|undefined;
  for(const symbol of symbols){if(symbol.startOffset<=start&&symbol.endOffset>=end&&(!best||(symbol.endOffset-symbol.startOffset)<(best.endOffset-best.startOffset)))best=symbol;}
  return best?.symbolId??null;
}
function make(fileId:number,node:NormalizedAstNode,kind:SourceLiteralInput["literalKind"],raw:string,decoded:string,symbols:StoredSymbolRecord[],flags:string|null,dynamic:boolean):SourceLiteralInput {
  const s=span(node); const ownerSymbolId=ownerFor(node,symbols);
  const literalId=crypto.createHash("sha256").update(`${fileId}\0${kind}\0${s.startOffset}\0${s.endOffset}\0${raw}`).digest("hex").slice(0,32);
  return {literalId,ownerSymbolId,literalKind:kind,rawValue:raw,decodedValue:decoded,canonicalAlias:kind==="regexp"?null:alias(decoded),regexpFlags:flags,isDynamicFragment:dynamic,...s};
}

export function extractLiteralsFromAst(fileId:number,document:NormalizedAstDocument,symbols:StoredSymbolRecord[]):SourceLiteralInput[]{
  const out:SourceLiteralInput[]=[]; const stack:Array<{node:NormalizedAstNode;parent:null|NormalizedAstNode}>=[{node:document.root,parent:null}];
  while(stack.length){const {node,parent}=stack.pop()!;
    if((node.t==="StringLiteral"||node.t==="DirectiveLiteral")&&typeof node.n==="string"){
      const raw=typeof node.v?.raw==="string"?node.v.raw:JSON.stringify(node.n);
      const kind=node.k==="source"&&parent&&MODULE_PARENTS.has(parent.t)?"module_specifier":"string";
      out.push(make(fileId,node,kind,raw,node.n,symbols,null,false));
    } else if(node.t==="RegExpLiteral"&&typeof node.v?.pattern==="string"){
      const flags=typeof node.v.flags==="string"?node.v.flags:""; out.push(make(fileId,node,"regexp",`/${node.v.pattern}/${flags}`,node.v.pattern,symbols,flags,false));
    } else if(node.t==="TemplateLiteral"){
      const children=node.c??[]; const quasis=children.filter((child)=>child.t==="TemplateElement");
      const dynamic=children.some((child)=>child.k==="expressions");
      if(!dynamic){const raw="`"+quasis.map((q)=>typeof q.v?.raw==="string"?q.v.raw:"").join("")+"`"; const decoded=quasis.map((q)=>typeof q.v?.cooked==="string"?q.v.cooked:(typeof q.v?.raw==="string"?q.v.raw:"")).join(""); out.push(make(fileId,node,"template_static",raw,decoded,symbols,null,false));}
      else for(const quasi of quasis){const raw=typeof quasi.v?.raw==="string"?quasi.v.raw:"";const decoded=typeof quasi.v?.cooked==="string"?quasi.v.cooked:raw;if(raw.length)out.push(make(fileId,quasi,"template_fragment_dynamic",raw,decoded,symbols,null,true));}
    }
    const children=node.c??[]; for(let i=children.length-1;i>=0;i--) stack.push({node:children[i],parent:node});
  }
  return out.sort((a,b)=>a.startOffset-b.startOffset||a.literalId.localeCompare(b.literalId));
}
