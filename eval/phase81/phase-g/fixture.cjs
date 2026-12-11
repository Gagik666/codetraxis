const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ct-G-")),root=path.join(dir,"source");
fs.mkdirSync(root);
const names=["submitInvoice","authorizeInvoice","persistInvoice","appendAudit"];
function write(file,source){fs.writeFileSync(path.join(root,file+".ts"),source);}
for(let i=0;i<names.length;i++){
  const next=names[(i+1)%names.length];
  write(names[i],`import { ${next} } from "./${next}";\nexport function ${names[i]}(n:number):number { return n>0 ? ${next}(n-1) : 0; }\n`);
}
for(let i=0;i<40;i++)write("consumer"+i,`import { persistInvoice } from "./persistInvoice";\nexport function consumer${i}(){return persistInvoice(0);}\n`);
write("decoy","export function appendAudit(){return 'unrelated';}");
write("unsupported",'import {memo} from "unrelated";\nimport {appendAudit} from "./appendAudit";\nexport const detached=memo(()=>appendAudit(1));');
const edges=names.map((name,i)=>({fromFile:name+".ts",fromSymbol:name,edgeType:"calls_symbol",toFile:names[(i+1)%4]+".ts",toSymbol:names[(i+1)%4],line:2}));
const tasks=[
  ["flow","Trace submitInvoice through authorizeInvoice and persistInvoice to appendAudit",edges.slice(0,3)],
  ["impact","Which callers depend on persistInvoice?",[edges[1],...Array.from({length:40},(_,i)=>({...edges[1],fromFile:"consumer"+i+".ts",fromSymbol:"consumer"+i}))]],
  ["outgoing","What does authorizeInvoice call?",[edges[1]]],
  ["cycle","Trace the outgoing flow from appendAudit in appendAudit.ts back to submitInvoice",[edges[3]]],
  ["divergent","Trace remittance attestation to journal retention",edges.slice(0,3)],
].map(([id,prompt,expectedEdges])=>({id,prompt,expectedEdges,expectedFiles:[...new Set(expectedEdges.flatMap(e=>[e.fromFile,e.toFile]))],
  expectedSymbols:[...new Set(expectedEdges.flatMap(e=>[e.fromSymbol,e.toSymbol]))]}));
fs.writeFileSync(path.join(dir,"tasks.json"),JSON.stringify({tasks}));
console.log(dir);
