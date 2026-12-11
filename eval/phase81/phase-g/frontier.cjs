// Comparison hook only at the existing workflow neighborhood boundary. Both arms
// keep the service's normal verification, publication, selector and pagination.
const path=require("node:path");
const dist=process.env.CODETRAXIS_SERVER_DIST;
const load=p=>require(path.join(dist,p));
const core=load("native/codetraxisCore"), native=core.getGraphNeighborhood;
const {ProjectKnowledgeService}=load("utils/indexer/knowledge/contextBuilder");
const {createTaskPlan}=load("utils/indexer/knowledge/taskPlanner");
const {deriveTaskEvidenceObligations}=load("utils/indexer/knowledge/evidenceObligations");
const {ContextSourceReadCache}=load("utils/indexer/knowledge/sourceExcerptReader");
const {verifyRelationshipSites}=load("utils/indexer/knowledge/relationshipVerification");
const {AsyncLocalStorage}=require("node:async_hooks");
const request=new AsyncLocalStorage(), search=ProjectKnowledgeService.prototype.searchProjectKnowledge;
const metrics={roots:0,nativeNeighborhoods:0,discovered:0,earlyVerified:0,capped:0};
const {ProjectQueryService}=load("skills/projectQueryService");
for(const [method,field] of [["navigate","navigation"],["buildContext","contextPack"]]){
  const original=ProjectQueryService.prototype[method];
  ProjectQueryService.prototype[method]=async function(...args){
    const response=await original.apply(this,args), page=response[field];
    const summary=(page.coverage??page.evidenceCoverage)?.sufficiency;
    if(summary){
      metrics.required=(metrics.required??0)+summary.requiredTotal;
      metrics.satisfied=(metrics.satisfied??0)+summary.requiredSatisfied;
    }
    return response;
  };
}
ProjectKnowledgeService.prototype.searchProjectKnowledge=function(query,options={}){
  const obligations=deriveTaskEvidenceObligations(options.taskPlan??createTaskPlan({query}));
  return request.run(obligations.filter(o=>o.priority==="required"),()=>search.call(this,query,options));
};
core.getGraphNeighborhood=async(root,q)=>{
  const obligations=request.getStore();
  if(!obligations || q.maxNodes!==20 || q.maxEdges!==32)return native(root,q);
  metrics.roots++;
  async function read(opts){metrics.nativeNeighborhoods++;return native(root,opts);}
  if(process.env.CT_GRAPH_ARM!=="frontier" || !obligations.some(o=>["relationship_path","incoming_usages","outgoing_effects"].includes(o.kind))){
    const hood=await read(q);metrics.discovered+=hood.edges.length;return hood;
  }
  const nodes=new Map(), edges=new Map(), visited=new Set(), cache=new ContextSourceReadCache();
  const queue=[{id:q.rootNodeId,priority:0,depth:0}];
  const storage=Object.fromEntries(["getFileByPath","getClassificationsByFileIds","getParseResultsByFileIds"].map(k=>[k,v=>core[k](root,v)]));
  let bytes=65536,calls=0,truncated=false;
  while(queue.length && calls<4 && edges.size<32){
    queue.sort((a,b)=>b.priority-a.priority || a.depth-b.depth || a.id.localeCompare(b.id));
    const step=queue.shift();if(visited.has(step.id))continue;
    visited.add(step.id);calls++;
    const hood=await read({...q,rootNodeId:step.id,depth:1,maxNodes:12,maxEdges:12});
    truncated ||= hood.truncated;
    for(const n of hood.nodes)if(nodes.size<20 || nodes.has(n.nodeId))nodes.set(n.nodeId,n);else truncated=true;
    const candidates=hood.edges.filter(e=>nodes.has(e.fromNodeId)&&nodes.has(e.toNodeId)&&!edges.has(e.edgeId));
    const proof=candidates.filter(e=>e.edgeType==="calls_symbol"||e.edgeType==="dispatches_thunk").map(e=>({...e}));
    if(bytes>0 && proof.length)bytes-=await verifyRelationshipSites(root,storage,cache,proof,bytes,undefined,{maxVerifiedCandidates:4,maxReferencePagesPerFile:1});
    const verified=new Set(proof.filter(e=>e.verifiedSite).map(e=>e.edgeId));
    metrics.earlyVerified+=verified.size;
    for(const e of candidates){
      if(edges.size>=32){truncated=true;break;}
      edges.set(e.edgeId,e);
      const outgoing=e.fromNodeId===step.id,id=outgoing?e.toNodeId:e.fromNodeId;
      if(step.depth+1>=q.depth || visited.has(id))continue;
      const aligned=obligations.some(o=>outgoing?["outgoing_effects","relationship_path"].includes(o.kind):o.kind==="incoming_usages");
      queue.push({id,depth:step.depth+1,priority:Number(verified.has(e.edgeId))*4+Number(aligned)*2+Number(e.resolutionStatus==="resolved")});
    }
  }
  truncated ||= queue.some(s=>!visited.has(s.id));
  metrics.discovered+=edges.size;metrics.capped+=Number(truncated);
  return {rootNodeId:q.rootNodeId,depth:q.depth,nodes:[...nodes.values()],edges:[...edges.values()],truncated,
    truncationReason:truncated?"bounded_workflow_frontier":null,durationMs:0};
};
process.on("exit",()=>console.log(process.env.CT_GRAPH_ARM,JSON.stringify(metrics)));
