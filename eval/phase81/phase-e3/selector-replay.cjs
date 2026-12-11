// Pass a compiled selector path. Every arm receives identical ordered evidence.
const path = require("node:path");
const {selectBudgetedAgentEvidence:select} = require(path.resolve(process.argv[2]));
const counter = {name:"utf8",isExact:false,countTokens:s=>Math.ceil(Buffer.byteLength(s)/4)};
const relationships = Array.from({length:9},(_,i)=>({
  edgeId:String(i),fromNodeId:"sym:"+i,toNodeId:"sym:"+(i+1),edgeType:"calls_symbol",
  verifiedSite:{referenceId:"ref"+i,source:{name:String(i),relativePath:"a.ts",line:i+1,sourceFingerprint:"a"},
    target:{name:String(i+1),relativePath:"a.ts",line:i+2,sourceFingerprint:"a"}}
}));
const ob=(kind,ids)=>({obligationId:kind,kind,priority:"required",status:"satisfied",verification:"verified",
  enumeration:"exhausted",delivery:"delivered",counts:{discovered:ids.length,verified:ids.length,delivered:ids.length,deferred:0},reasons:[],evidenceIds:ids});
const pack={relationships,excerpts:Array.from({length:6},(_,i)=>({excerptId:String(i),relativePath:"a.ts",
  startLine:i+1,endLine:i+1,text:"a".repeat(600),sourceFingerprint:"a",associatedSymbolIds:[String(i)]})),
  evidenceCoverage:{targets:[],obligations:[ob("relationship_path",["edge:6","edge:7","edge:8"]),ob("source_proof",["excerpt:5"]),ob("outgoing_effects",["edge:6"])]}};
for(const budget of [1500,2000,4000]){
  const times=[],cpu=process.cpuUsage();let selected;
  for(let i=0;i<15;i++){const start=performance.now();selected=select(structuredClone(pack),budget,counter,undefined,"estimated","fixed");times.push(performance.now()-start);}
  const edges=new Set(selected.pack.relationships.map(e=>e.edgeId)), proof=selected.pack.excerpts.some(e=>e.excerptId==="5");
  const usage=process.cpuUsage(cpu);
  console.log(JSON.stringify({budget,path:[6,7,8].every(i=>edges.has(String(i))),proof,tokens:selected.metrics.responseEstimatedTokens,
    required:selected.pack.evidenceCoverage.sufficiency.requiredSatisfied,p50ms:times.sort((a,b)=>a-b)[7],cpuMs:(usage.user+usage.system)/15000}));
}
