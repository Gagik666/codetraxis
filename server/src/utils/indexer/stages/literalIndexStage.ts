import path from "node:path";
import {
  deleteLiteralsByFileIds, listLiteralIndexFiles, replaceFileLiteralsBatch,
  type FileLiteralBundleInput,
} from "../../../native/codetraxisCore";
import { decodeValidatedAstArtifact } from "../parsers/validatedAstArtifact";
import { MAX_DECOMPRESSED_AST_BYTES } from "../parsers/parserTypes";
import { IncompleteInputError, StageCancelledError } from "../stageErrors";
import type { ChangeEventInput, IndexStage, IndexStageContext, IndexStageResult, InvalidationDecision, StageFingerprintContext } from "../stageTypes";
import { extractLiteralsFromAst, LITERAL_EXTRACTOR_VERSION } from "../literals/literalExtractor";
import { isSensitivePath } from "../../security/secretRedactor";
import { SYMBOL_INDEX_STAGE_ID } from "./symbolIndexStage";

export const LITERAL_INDEX_STAGE_ID="literal-index";
const SOURCE_EXTENSIONS=new Set(["js","jsx","mjs","cjs","ts","tsx","mts","cts"]);
function check(signal:AbortSignal){if(signal.aborted)throw new StageCancelledError(LITERAL_INDEX_STAGE_ID);}

export class LiteralIndexStage implements IndexStage {
  readonly id=LITERAL_INDEX_STAGE_ID; readonly version=1; readonly dependencies=[SYMBOL_INDEX_STAGE_ID]; readonly priority=45;
  readonly resourceProfile={workloadKind:"mixed" as const,estimatedMemoryBytes:24*1024*1024,maxBatchSize:100,maxConcurrentStorageOps:2};
  readonly invalidationPolicy={invalidateOnGitignore:true,invalidateOnRescan:true,matchesChange:({change}:{change:ChangeEventInput}):InvalidationDecision=>{
    const ext=path.extname(change.path).slice(1).toLowerCase();
    return change.kind==="rescan"||change.isDir||SOURCE_EXTENSIONS.has(ext)||change.kind.startsWith("unlink")?{invalidate:true,affectedPaths:[change.path],reason:`literal-index:${change.kind}`}:{invalidate:false};
  }};
  computeFingerprintInput(context:StageFingerprintContext){const symbols=context.upstreamOutputs.get(SYMBOL_INDEX_STAGE_ID);return {stageVersion:this.version,extractorVersion:LITERAL_EXTRACTOR_VERSION,symbolRevision:symbols?.outputRevision??0,symbolFingerprint:symbols?.inputFingerprint??""};}
  async execute(context:IndexStageContext):Promise<IndexStageResult>{
    const states=new Map<number,{parseFingerprint:string;extractorVersion:number}>();
    for(let offset=0;;offset+=500){const page=await listLiteralIndexFiles(context.canonicalRoot,offset,500);for(const state of page)states.set(state.fileId,state);if(page.length<500)break;}
    const seen=new Set<number>(); const metrics:Record<string,number>={filesExtracted:0,filesReused:0,filesCleared:0,literalsExtracted:0};
    for(let offset=0;;offset+=500){check(context.signal);const parses=await context.storage.listParseResults({limit:500,offset});if(!parses.length)break;
      const writes:FileLiteralBundleInput[]=[];
      for(const parse of parses){seen.add(parse.fileId);const old=states.get(parse.fileId);
        if(parse.status!=="completed"){if(old)metrics.filesCleared+=await deleteLiteralsByFileIds(context.canonicalRoot,[parse.fileId]);continue;}
        if(old?.parseFingerprint===parse.parseFingerprint&&old.extractorVersion===LITERAL_EXTRACTOR_VERSION){metrics.filesReused++;continue;}
        const [artifact,symbols]=await Promise.all([context.storage.getAstArtifactByFileId(parse.fileId),this.getAllSymbols(context,parse.fileId)]);
        let document;try{document=decodeValidatedAstArtifact(parse,artifact,MAX_DECOMPRESSED_AST_BYTES);}catch(error){throw new IncompleteInputError(this.id,error instanceof Error?error.message:String(error));}
        const file=(await context.storage.listFilesCursor({afterFileId:parse.fileId-1,limit:1}))[0];
        const literals=file&&isSensitivePath(file.relativePath)?[]:extractLiteralsFromAst(parse.fileId,document,symbols);
        writes.push({fileId:parse.fileId,parseFingerprint:parse.parseFingerprint,extractorVersion:LITERAL_EXTRACTOR_VERSION,generationRevision:context.inputRevision,indexStatus:"indexed",literals});
        metrics.filesExtracted++;metrics.literalsExtracted+=literals.length;
      }
      if(writes.length)await replaceFileLiteralsBatch(context.canonicalRoot,writes);
      context.reportProgress({processedItems:offset+parses.length,createdItems:metrics.filesExtracted,reusedItems:metrics.filesReused,deletedItems:metrics.filesCleared,phase:"literal-index"});
      if(parses.length<500)break;await new Promise<void>((resolve)=>setImmediate(resolve));
    }
    const removed=[...states.keys()].filter((id)=>!seen.has(id));if(removed.length)metrics.filesCleared+=await deleteLiteralsByFileIds(context.canonicalRoot,removed);
    return {outputRevision:context.inputRevision,checkpointMeta:JSON.stringify({stageVersion:this.version,extractorVersion:LITERAL_EXTRACTOR_VERSION,...metrics}),metrics};
  }
  private async getAllSymbols(context:IndexStageContext,fileId:number){const out=[];for(let offset=0;;offset+=500){const page=await context.storage.getSymbolsByFileId(fileId,{limit:500,offset});out.push(...page);if(page.length<500)return out;}}
}
export function createLiteralIndexStage():IndexStage{return new LiteralIndexStage();}
