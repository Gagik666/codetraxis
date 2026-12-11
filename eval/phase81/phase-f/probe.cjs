// Evaluation-only adapter at the native search boundary. Downstream ranking and verification
// see ordinary index hits. No answer labels enter this process hook.
const path = require("node:path");
const core = require(path.resolve(process.env.CODETRAXIS_SERVER_DIST,"native/codetraxisCore"));
const search = core.searchKnowledgeUnitsPage;
const arm = process.env.CT_RETRIEVAL_ARM;
const stats = {searches:0,extraSearches:0,symbolCalls:0,newHits:0};
process.on("exit",()=>console.log(arm,JSON.stringify(stats)));
core.searchKnowledgeUnitsPage = async (root,options)=>{
  stats.searches++;
  const page=await search(root,options);
  const hits=new Map(page.hits.map(h=>[h.unit.unitId,h]));
  if(arm==="F1" && (page.truncated || page.hasMore)){
    for(const lane of (options.lanes??[]).slice(0,4)){
      let previous=0;
      for(const limit of [32,64]){
        stats.extraSearches++;
        const next=await search(root,{unitTypes:options.unitTypes,lanes:[{...lane,limit}],limit});
        let added=0;
        for(const h of next.hits) if(!hits.has(h.unit.unitId)){hits.set(h.unit.unitId,h);added++;}
        if(next.hits.length<limit || (previous && !added)) break;
        previous=limit;
      }
    }
  }
  if(arm==="F2" && options.lanes?.length){
    const scores=new Map();
    for(const lane of options.lanes.slice(0,8)){
      stats.extraSearches++;
      const ranked=await search(root,{unitTypes:options.unitTypes,lanes:[lane],limit:lane.limit??32});
      ranked.hits.forEach((h,i)=>{
        scores.set(h.unit.unitId,(scores.get(h.unit.unitId)??0)+1/(61+i));
        if(!hits.has(h.unit.unitId))hits.set(h.unit.unitId,h);
      });
    }
    page.hits=[...hits.values()].sort((a,b)=>Number(b.matchSource==="exact")-Number(a.matchSource==="exact")||
      (scores.get(b.unit.unitId)??0)-(scores.get(a.unit.unitId)??0)).slice(0,options.limit);
    if(hits.size>page.hits.length)page.truncated=true;
    return page;
  }
  if(arm==="F3"){
    const terms=(options.likeTerms??[]).map(t=>t.toLowerCase()).filter(t=>t.length>=3);
    const files=[...new Set(page.hits.map(h=>h.unit.fileId).filter(Number.isInteger))].slice(0,3);
    for(const file of files){
      stats.symbolCalls++;
      const symbols=await core.getSymbolsByFileId(root,file,{limit:32});
      for(const symbol of symbols.filter(s=>terms.some(t=>s.name.toLowerCase().includes(t))).slice(0,2)){
        stats.symbolCalls++;
        for(const unit of await core.getKnowledgeUnitsByEntity(root,"symbol",symbol.symbolId))
          if(!hits.has(unit.unitId))hits.set(unit.unitId,{unit,bm25Rank:0,matchSource:"path_lane",matchedLanes:["file_symbol"]});
      }
    }
  }
  stats.newHits+=hits.size-page.hits.length;
  return {...page,hits:[...hits.values()]};
};
