// Run one dataset per process. Only numeric ground-truth ordinals leave the fixture.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const [dist, root, dataDir, spec, out] = process.argv.slice(2).map(x => path.resolve(x));
const {ProjectLifecycleController} = require(path.join(dist,"utils/indexer/projectLifecycle"));
const {ProjectQueryService} = require(path.join(dist,"skills/projectQueryService"));
const core = require(path.join(dist,"native/codetraxisCore"));
const unique = xs => [...new Set(xs.filter(Boolean))];
const bytes = value => Buffer.byteLength(JSON.stringify({apiVersion:1,...value}));
function metrics(ranked, gold) {
  const hits = ranked.map(x => gold.includes(x));
  const matched = hits.filter(Boolean).length;
  const dcg = hits.slice(0,8).reduce((s,h,i)=>s+Number(h)/Math.log2(i+2),0);
  const ideal = gold.slice(0,8).reduce((s,_,i)=>s+1/Math.log2(i+2),0);
  return {matched,expected:gold.length,retrieved:ranked.length,recall:gold.length?matched/gold.length:null,
    precision:ranked.length?matched/ranked.length:0,mrr:matched?1/(1+hits.indexOf(true)):0,ndcg8:ideal?dcg/ideal:null};
}
function observed(items) {
  const files=[], symbols=[], edges=[];
  for (const [kind,row] of items) {
    if (kind==="omission" || kind==="metadata") continue;
    if(row.relativePath) files.push(row.relativePath);
    if(row.entityType==="symbol" || row.symbolId) symbols.push(row.name ?? row.title);
    if(row.verifiedSite) {
      const {source,target}=row.verifiedSite;
      files.push(source.relativePath,target.relativePath); symbols.push(source.name,target.name);
      edges.push([source.relativePath,source.name,row.edgeType,target.relativePath,target.name,source.line].join("\0"));
    }
  }
  return {files:unique(files),symbols:unique(symbols),edges:unique(edges)};
}
function verifiedRanges(items, expected) {
  return Object.entries(expected ?? {}).map(([file, [start, end]], i) => {
    const covered = new Set();
    for (const [kind,item] of items) {
      if (!["excerpts","excerpt","sourceRanges"].includes(kind) || item.relativePath!==file || item.stale || !item.sourceFingerprint) continue;
      for(let line=Math.max(start,item.startLine);line<=Math.min(end,item.endLine);line++) covered.add(line);
    }
    return {i,requested:end-start+1,covered:covered.size};
  });
}
function rows(pack) {
  return ["relevantFiles","files","units","symbols","suggestedEntryPoints","excerpts","sourceRanges","relationships","citations","referenceSites","graphEvidence","structuralSlices"].flatMap(k=>(pack[k]??[]).map(r=>[k,r]));
}
async function main(){
  const lifecycle=new ProjectLifecycleController({dataDir,watch:false});
  const results=[];
  try {
    const handle=await lifecycle.openProject(root,undefined,{dataDir,watch:false});
    await handle.startupPromise; await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const knowledge=lifecycle.getKnowledgeService(handle.canonicalRoot), service=new ProjectQueryService(lifecycle);
    let actual,raw,lexical,visited;
    const retrieve = core.searchKnowledgeUnitsPage, explore = core.getGraphNeighborhood;
    core.searchKnowledgeUnitsPage = async (...args) => {
      const page = await retrieve(...args);
      if (lexical) lexical.push(...page.hits.map(h=>h.unit));
      return page;
    };
    core.getGraphNeighborhood = async (...args) => {
      const hood = await explore(...args);
      if (visited) for (const edge of hood.edges) visited.add(edge.sourceRecordId);
      return hood;
    };
    const search=knowledge.searchProjectKnowledge.bind(knowledge), build=knowledge.buildProjectContext.bind(knowledge);
    knowledge.searchProjectKnowledge=async(...args)=>{actual=await search(...args);return actual;};
    knowledge.buildProjectContext=async(...args)=>{raw=await build(...args);return raw;};
    for(const task of JSON.parse(fs.readFileSync(spec)).tasks){
      const query=task.prompt;
      const ff=task.expectedFiles, ss=task.expectedSymbols;
      const ee=(task.expectedEdges??[]).map(e=>[e.fromFile,e.fromSymbol,e.edgeType,e.toFile,e.toSymbol,e.line].join("\0"));
      const score=o=>({files:metrics(o.files,ff),symbols:metrics(o.symbols,ss),verifiedEdges:metrics(o.edges,ee)});
      const cand=r=>({files:unique(r.candidates.map(c=>c.unit.relativePath)),symbols:unique(r.candidates.filter(c=>c.unit.entityType==="symbol").map(c=>c.unit.title)),edges:[]});
      const present={files:[],symbols:[]};
      for(const f of ff) present.files.push(Boolean(await core.getFileByPath(root,f)));
      for(const s of ss) present.symbols.push((await core.findSymbolsByName(root,{name:s,exact:true,limit:20})).some(x=>x.name===s));
      // Ground truth is used only for scoring. These read-only index probes never seed a query.
      const referenceIds=[], dependencyIds=[];
      const fileId=async file=>(await core.getFileByPath(root,file))?.fileId;
      for(const e of task.expectedEdges??[]){
        const from=await fileId(e.fromFile),to=await fileId(e.toFile);
        const ids=[];
        if(from!=null) for(let offset=0;;offset+=200){
          const refs=await core.queryOutgoingReferences(root,from,{refKinds:[e.edgeType],resolvedOnly:true,offset,limit:200});
          for(const r of refs) if(r.targetFileId===to && r.fromSymbolName===e.fromSymbol && r.targetSymbolName===e.toSymbol && r.line===e.line) ids.push(r.referenceId);
          if(refs.length<200)break;
        }
        referenceIds.push(ids);
      }
      for(const dep of task.expectedDependencies??[]) dependencyIds.push([await fileId(dep.from),await fileId(dep.to)]);
      const chains=[];
      for(const [i,a] of (task.expectedEdges??[]).entries()) for(const [j,b] of task.expectedEdges.entries())
        if(i!==j && a.toFile===b.fromFile && a.toSymbol===b.fromSymbol) chains.push([i,j]);
      const chainScore=observations=>metrics(chains.filter(([i,j])=>observations.edges.includes(ee[i])&&observations.edges.includes(ee[j])).map(String),chains.map(String));
      const probe=async(graph)=>{knowledge.clearCaches();return cand(await search(query,{limit:60,includeGraphExpansion:graph}));};
      const on=await probe(true),off=await probe(false);
      for(const budget of [1500,2000,4000]) for(const view of ["contextPack","navigation"]){
        knowledge.clearCaches();actual=null;raw=null;lexical=[];visited=new Set();
        const record={task:task.id,split:task.split??"independent",budget,view,search60:score(on),withoutGraph60:score(off)};
        try{
          const cpu=process.cpuUsage(),start=performance.now();
          const res=await (view==="navigation"?service.navigate({query,maxTokens:budget}):service.buildContext({query,maxTokens:budget}));
          record.ms=performance.now()-start;const cost=process.cpuUsage(cpu);record.cpuMs=(cost.user+cost.system)/1000;
          record.bytes=bytes(res);record.estimatedTokens=Math.ceil(record.bytes/4);
          const page=res[view], items=rows(page),initial=observed(items);
          const candidates=actual?cand(actual):{files:[],symbols:[],edges:[]};
          record.candidate=score(candidates);record.raw=score(observed(rows(raw)));record.first=score(initial);
          record.rankedFiles=metrics(unique((page.files??page.relevantFiles??[]).map(f=>f.relativePath)),ff);
          record.rawSelectedSymbols=metrics(unique(raw.units.filter(u=>u.entityType==="symbol").map(u=>u.title)),ss);
          record.rawRankedFiles=metrics(unique((raw.relevantFiles??[]).map(f=>f.relativePath)),ff);
          record.counts=Object.fromEntries(Object.entries(page.budgetSelection??{}).filter(([k,v])=>typeof v==="number"));
          record.verifiedRelationships=initial.edges.length;
          record.remainingDeclared=page.continuation?.omittedCount??page.budgetSelection?.deferredCount??null;
          let cursor=page.continuation?.cursor;const seen=new Set();record.continuationBytes=0;record.oversize=0;
          while(cursor){
            if(seen.has(cursor))throw Error("cursor_cycle");seen.add(cursor);
            const more=await service.continueEvidence({projectId:res.project.projectId,cursor,maxTokens:budget});
            record.continuationBytes+=bytes(more);
            for(const e of more.evidence){items.push([e.kind,e.item]);if(e.item.reason==="item_exceeds_page_budget") record.oversize++;}
            cursor=more.nextCursor;
          }
          record.pages=seen.size;const all=observed(items);record.cumulative=score(all);
          record.expectedRanges={first:verifiedRanges(rows(page),task.expectedLineRanges),cumulative:verifiedRanges(items,task.expectedLineRanges)};
          record.pathProxy={first:chainScore(initial),cumulative:chainScore(all)};
          const dependencyMatches = dependencyIds.map(([a,b],i)=>items.some(([,e])=>
            e.fromNodeId==="file:"+a && e.toNodeId==="file:"+b && ["imports_module","reexports_module"].includes(e.edgeType))?i:null);
          record.indexedDependencyHits=dependencyMatches.filter(i=>i!==null);
          record.expectedDependencyCount=dependencyIds.length;
          record.itemStages={};
          for (const [kind,gold] of [["files",ff],["symbols",ss],["edges",ee]]) {
            const stages={index:kind==="edges"?referenceIds.map(ids=>ids.length>0):present[kind],
              assembled:gold.map(x=>observed(rows(raw))[kind].includes(x)),first:gold.map(x=>initial[kind].includes(x)),
              cumulative:gold.map(x=>all[kind].includes(x))};
            if(kind==="edges"){
              stages.explored=referenceIds.map(ids=>ids.some(id=>visited.has(id)));
              stages.indexedEdgeInPack=referenceIds.map(ids=>raw.relationships.some(e=>ids.includes(e.sourceRecordId)));
            }else{
              stages.search60GraphOff=gold.map(x=>off[kind].includes(x));
              stages.search60GraphOn=gold.map(x=>on[kind].includes(x));
              stages.nativeLexical=gold.map(x=>lexical.some(u=>kind==="files"?u.relativePath===x:u.entityType==="symbol"&&u.title===x));
              stages.rankedCandidates=gold.map(x=>candidates[kind].includes(x));
            }
            record.itemStages[kind]=Object.fromEntries(Object.entries(stages).map(([key,values])=>[key,values.flatMap((yes,i)=>yes?[i]:[])]));
          }
          record.loss={};
          for(const [kind,gold] of [["files",ff],["symbols",ss],["edges",ee]]){
            const before=observed(rows(raw))[kind];
            record.loss[kind]=gold.flatMap((x,i)=>initial[kind].includes(x)?[]:[{i,stage:all[kind].includes(x)?"response_budget_or_projection":before.includes(x)?"assembly_to_delivery":present[kind]?.[i]===false?"index_lookup_missing":kind==="edges"?(!referenceIds[i].length?"no_exact_resolved_index_reference":raw.relationships.some(e=>referenceIds[i].includes(e.sourceRecordId))?"indexed_relation_without_verified_match":visited.size && referenceIds[i].some(id=>visited.has(id))?"explored_to_assembly":"resolved_not_observed_in_exploration"):!candidates[kind].includes(x)&&!before.includes(x)?(lexical.some(u=>kind==="files"?u.relativePath===x:u.entityType==="symbol"&&u.title===x)?"lexical_hit_lost_before_ranked_window":"absent_at_candidate_boundary"):"candidate_to_assembly"}]);
          }
        }catch(e){record.error=e.code??e.name;}
        record.processPeakKiB=process.resourceUsage().maxRSS;results.push(record);
        fs.writeFileSync(out,JSON.stringify(results,null,2)+"\n");
      }
    }
  }finally{await lifecycle.shutdown();await core.closeAllProjectStorages();}
}
main().catch(e=>{console.error(e.code??e.name);process.exitCode=1;});
