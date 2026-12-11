"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {ProjectLifecycleController} = require("../server/dist/utils/indexer/projectLifecycle");
const {ProjectQueryService} = require("../server/dist/skills/projectQueryService");

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"ct-focus-"));
  const root = path.join(tmp,"project"), dataDir = path.join(tmp,"index");
  const controller = new ProjectLifecycleController({watch:false,dataDir});
  try {
    fs.mkdirSync(root);
    const snapshot = process.argv[2];
    const file = snapshot ? "src/screens/chat/chatMessages/ChatMessages.tsx" : "settlement.ts";
    const dest = path.join(root,file);
    if (snapshot) {
      fs.cpSync(snapshot,root,{recursive:true});
    } else {
      fs.writeFileSync(path.join(root,"settings.ts"), "export const fixture = \`-----BEGIN PRIVATE KEY-----\nsensitive-fixture-content\n-----END PRIVATE KEY-----\`;\n");
      const declarations = Array.from({length:150},(_,i)=>`export const tool${i} = () => ${i};`);
      fs.writeFileSync(dest,[...declarations,
        "function reconcileInvoice(payment: number) {",
        "  if (payment < 0) throw Error('rejected');",
        ...Array.from({length:35},(_,i)=>`  // independent settlement checkpoint ${i} ππππππππππππ`),
        "  return payment + 1;", "}",
        "export function complete(value: number) { return reconcileInvoice(value); }"].join("\n"));
    }
    const project = await controller.openProject(root,undefined,{watch:false,dataDir});
    await project.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(project.canonicalRoot,120000);
    const projectId=controller.pipelineManager.getProjectPipelineStatus(project.canonicalRoot).projectId;
    const service=new ProjectQueryService(controller);
    const target=snapshot?"onSendTextMessage":"reconcileInvoice";
    const task=snapshot?"Explain how a user sends a text message in an existing chat conversation. Trace the workflow through the server request, state updates, rendering and error handling.":"Explain how the service reconciles an invoice and what happens for a rejected payment.";
    const obligation=snapshot?"send text message success and rollback":"invoice reconciliation success and failure";
    const opts={projectId,relativePath:file,maxTokens:6000,maxExcerpts:12};
    const timed=async args=>{
      const start=performance.now();
      const result=await service.getFileContext(args);
      return {result,ms:Math.round((performance.now()-start)*10)/10,bytes:Buffer.byteLength(JSON.stringify({apiVersion:1,...result}))};
    };
    const legacy=await timed({...opts,view:"inventory"});
    const focus={task,obligation,maxBytes:8800};
    const focused=await timed({...opts,focus});
    const ex=focused.result.evidence.filter(row=>row.kind==="excerpt").map(row=>row.item);
    const text=ex.map(x=>x.text).join("\n");
    const markers=snapshot?["onSendTextMessage","setReplaceOptimisticMessage","setRemoveOptimisticMessage"]:["reconcileInvoice","return payment + 1","throw Error"];
    const count=t=>markers.filter(m=>t.includes(m)).length;
    const example = fs.readFileSync(dest,"utf8").split("\n");
    const begin = example.findIndex(line => line.includes(snapshot ? "const onSendTextMessage =" : "function reconcileInvoice("));
    const proofLines = markers.map(m => example.findIndex((line,index) => index >= begin && line.includes(m)) + 1);
    assert.ok(proofLines.every(n=>n>0));
    const coverage = rows => proofLines.filter(n=>rows.some(x=>x.startLine<=n && x.endLine>=n)).length;
    const old=legacy.result.contextPack.excerpts;
    const samples = {inventory:[],focused:[]};
    for (let i=0;i<6;i++) {
      for (const mode of (i%2 ? ["focused","inventory"] : ["inventory","focused"])) {
        samples[mode].push((await timed(mode==="inventory" ? {...opts,view:"inventory"} : {...opts,focus})).ms);
      }
    }
    const median = xs => { const sorted=[...xs].sort((a,b)=>a-b);return ((sorted[2]+sorted[3])/2).toFixed(2); };
    console.log("Warm kernel medians, six alternating pairs (ms):",median(samples.inventory),median(samples.focused));
    console.log(JSON.stringify({file,inventory:{ms:legacy.ms,bytes:legacy.bytes,proofLines:coverage(old),ranges:old.map(x=>[x.startLine,x.endLine])},focused:{ms:focused.ms,bytes:focused.bytes,proofLines:coverage(ex),symbol:ex[0]?.name,ranges:ex.map(x=>[x.startLine,x.endLine]),relationships:focused.result.evidence.filter(r=>r.kind==="relationship").length,next:!!focused.result.nextCursor}}));
    assert.equal(count(text),3);
    assert.equal(coverage(ex),3);
    assert.ok(focused.bytes<=8800);
    assert.equal(ex[0].name,target);
    assert.equal(focused.result.nextCursor,null);
    if (!snapshot) assert.ok(focused.result.evidence.some(r=>r.kind==="relationship" && r.item.targetSymbolId===ex[0].symbolId));
    const byId=await service.getFileContext({projectId,focus:{...focus,symbolId:"sym:"+ex[0].symbolId}});
    assert.deepEqual(byId.evidence,focused.result.evidence);
    const startLine=ex[0].startLine;
    const byRange=await timed({...opts,focus:{...focus,range:{startLine,endLine:startLine+1}}});
    assert.equal(byRange.result.evidence[0].item.endLine,startLine+1);
    const small=await timed({...opts,focus:{...focus,maxBytes:1600}});
    if (!snapshot) {
      const witnesses=small.result.evidence.map(row=>row.item.text ?? "").join("\n");
      assert.ok(witnesses.includes("throw Error") && witnesses.includes("return payment + 1"));
    }
    let cursor=small.result.nextCursor;
    assert.ok(cursor);
    const firstCursor=cursor;
    const seen=new Set();
    const record=rows=>{for(const {kind,item} of rows) if(kind==="excerpt") for(let n=item.startLine;n<=item.endLine;n++){assert.ok(!seen.has(n));seen.add(n);}};
    record(small.result.evidence);
    let pages=0;
    while(cursor) {
      const page=await service.continueEvidence({projectId,cursor});
      assert.ok(Buffer.byteLength(JSON.stringify({apiVersion:1,...page}))<=1600);
      record(page.evidence);cursor=page.nextCursor;
      assert.ok(++pages<100);
    }
    assert.equal(seen.size,ex.at(-1).endLine-startLine+1);
    console.log("1600-byte limit: "+pages+" continuation pages");
    if (!snapshot) {
      // A range beginning inside a multiline secret must be redacted before slicing.
      const secretFile = "settings.ts";
      const secret = await service.getFileContext({projectId,relativePath:secretFile,focus:{task:"inspect settings",range:{startLine:2,endLine:3}}});
      assert.ok(!JSON.stringify(secret).includes("sensitive-fixture-content"));
      assert.ok(secret.evidence[0].item.redaction.redacted);
      assert.equal(secret.evidence[0].item.endLine,3);
    }
    fs.appendFileSync(dest,"\n// changed snapshot\n");
    await assert.rejects(service.continueEvidence({projectId,cursor:firstCursor}),e=>e.code==="SOURCE_SNAPSHOT_CHANGED");
  } finally {await controller.shutdown();fs.rmSync(tmp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
