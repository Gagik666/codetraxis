"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const express = require("express");
const {Client} = require("@modelcontextprotocol/sdk/client/index.js");
const {StdioClientTransport} = require("@modelcontextprotocol/sdk/client/stdio.js");
const {ProjectLifecycleController} = require("../server/dist/utils/indexer/projectLifecycle");
const {createAgentRoutes} = require("../server/dist/routes/agent.route");
const {createUiOriginPolicy} = require("../server/dist/utils/security/uiOriginPolicy");
const {initializeLocalApiSecurity, LocalNavigationAccess, createSkillsHttpRouter} = require("../server/dist/skills");

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"ct-mcp-"));
  const root = path.join(tmp,"fixture"), runtimeDir=path.join(tmp,"private"), dataDir=path.join(tmp,"index");
  fs.cpSync(path.resolve(__dirname,"../eval/phase81/benchmark-workspace"),root,{recursive:true});
  const focusedDelivery = process.argv.includes("--focused-delivery") ? require("./test-focused-delivery.cjs") : null;
  focusedDelivery?.prepare(root);
  const halperArg = process.argv.indexOf("--halper");
  const snapshot = halperArg < 0 ? undefined : process.argv[halperArg + 1];
  if (halperArg >= 0) {
    assert.ok(focusedDelivery && snapshot, "Use --focused-delivery --halper PATH_TO_SNAPSHOT");
    focusedDelivery.prepareHalper(root,snapshot);
  }
  // Dashboard registration writes host config while this fixture checks revision-bound cursors.
  fs.appendFileSync(path.join(root,".gitignore"),"\n/.agents/\n");
  fs.mkdirSync(path.join(root,".agents"),{recursive:true});
  const config = path.join(root,".agents/mcp_config.json");
  const unrelated = {preferences:{enabled:true},mcpServers:{existing:{command:"existing"}}};
  fs.writeFileSync(config,JSON.stringify(unrelated));
  process.env.WORKING_DIR = root;
  const lc = new ProjectLifecycleController({dataDir,watch:false});
  const app = express(), server = http.createServer(app);
  const client = new Client({name:"independent-test-client",version:"1"});
  let api;
  try {
    const project = await lc.openProject(root,undefined,{dataDir,watch:false});
    await project.startupPromise;
    await lc.pipelineManager.waitForProjectIdle(project.canonicalRoot,60000);
    const projectId = lc.pipelineManager.getProjectPipelineStatus(project.canonicalRoot).projectId;
    await new Promise((ok,fail)=>server.once("error",fail).listen(0,"127.0.0.1",ok));
    const port=server.address().port, host="http://127.0.0.1:"+port;
    const securityConfig=initializeLocalApiSecurity({port,runtimeDir,rateLimitMaxRequests:250});
    const localNavigation=new LocalNavigationAccess();
    api=createSkillsHttpRouter({lifecycle:lc,localNavigation,securityConfig});
    app.use("/api/navigation/v1",api.router);
    app.use(express.json());
    app.use("/api/agent",createAgentRoutes({lifecycle:lc,localNavigation,securityConfig,port,runtimeDir,
      originPolicy:createUiOriginPolicy({port})}));
    const manage=async (mode,extra={})=>(await fetch(host+"/api/agent/skills/install",{method:"POST",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+securityConfig.token, Origin:host},
      body:JSON.stringify({clients:["antigravity"],antigravityTransport:mode,diagnostics:true,...extra})})).json();
    const integration=async ()=>(await (await fetch(host+"/api/agent/integrations")).json()).mcp;
    const rest=async (route,body)=>fetch(host+"/api/navigation/v1"+route,body?{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({projectId,...body})}:{});
    const request=async (name,args={})=>client.callTool({name:"codetraxis_"+name,arguments:args});
    const tool=async (name,args={})=>{
      const r=await request(name,args);
      assert.ok(!r.isError,JSON.stringify(r)); return JSON.parse(r.content[0].text);
    };
    const first=await manage("mcp");
    assert.equal(first.mcp?.probeVerified,true,JSON.stringify(first));
    assert.equal((await integration()).state,"configured");
    assert.equal((await rest("/status?projectId="+projectId)).status,403);
    const saved=fs.readFileSync(config,"utf8"), entry=JSON.parse(saved).mcpServers.codetraxis;
    assert.equal((await manage("mcp")).mcp.probeVerified,true);
    assert.equal(fs.readFileSync(config,"utf8"),saved);
    const transport=new StdioClientTransport({...entry,stderr:"ignore"});
    await client.connect(transport);
    const list=await client.listTools(); assert.equal(list.tools.length,13);
    assert.equal((await tool("status")).project.projectId,projectId);
    assert.equal((await integration()).state,"verified");
    assert.ok((await request("status",{projectId:"another"})).isError);
    assert.ok((await request("inspect_file",{relativePath:"../outside.ts"})).isError);
    assert.ok((await request("inspect_file",{relativePath:".env"})).isError);
    assert.ok((await request("inspect_file",{relativePath:".agents/mcp_config.json"})).isError);
    await manage("mcp",{enableLocalNavigation:true});
    if (focusedDelivery) {
      if (snapshot) await focusedDelivery.runHalper(request);
      else await focusedDelivery.run({tool,request,rest,root});
      return;
    }
    const target={query:"apiRequest",exact:true};
    const symbols=await tool("find_symbols",target);
    assert.deepEqual(symbols,await (await rest("/symbols/find",target)).json());
    const sid="sym:"+symbols.matches[0].symbolId;
    const sourcePath="src/shared/apiClient.ts";
    await tool("search",{query:"checkout"});
    await tool("find_literal",{query:"/api/checkout"});
    await tool("inspect_symbol",{symbolId:sid});
    const file=await tool("inspect_file",{relativePath:sourcePath});
    const fileId=file.file.fileId;
    await tool("dependencies",{fileId});
    await tool("dependents",{fileId});
    await tool("graph_neighbors",{nodeId:sid});
    await tool("graph_path",{fromPath:"src/client/services/checkoutService.ts",toPath:sourcePath,includeSource:true});
    const refs=await tool("symbol_references",{symbolId:sid,includeSource:true,limit:3});
    assert.deepEqual(refs,await (await rest("/symbols/"+encodeURIComponent(sid)+"/references?includeSource=true&limit=3&projectId="+projectId)).json());
    assert.ok(refs.source.length);
    const args={query:"Trace the complete checkout order retry workflow from UI through API to store",maxTokens:2200};
    const pack=await tool("context",args);
    const comparison=await (await rest("/context",args)).json();
    assert.deepEqual(pack.contextPack.excerpts,comparison.contextPack.excerpts);
    assert.deepEqual(pack.contextPack.relationships,comparison.contextPack.relationships);
    assert.ok(Buffer.byteLength(JSON.stringify(pack))<=8800);
    const {continuation}=pack.contextPack;
    const selection=continuation.preview?.later.find(item=>item.cursor);
    assert.ok(selection?.cursor,"Expected a directly addressable deferred item");
    const cursor=selection.cursor;
    const page=await tool("continue",{cursor,maxTokens:2200});
    assert.deepEqual(page,await (await rest("/context/continue",{cursor,maxTokens:2200})).json());
    assert.ok(page.evidence.length);
    const binding=JSON.parse(fs.readFileSync(entry.args[1]));
    const otherRoot=path.join(tmp,"second-project");
    fs.mkdirSync(otherRoot);
    fs.writeFileSync(path.join(otherRoot,"index.js"),"export const independent = true;\n");
    const other=await lc.openProject(otherRoot,undefined,{dataDir,watch:false});
    await other.startupPromise;
    await lc.pipelineManager.waitForProjectIdle(other.canonicalRoot,60000);
    const otherId=lc.pipelineManager.getProjectPipelineStatus(other.canonicalRoot).projectId;
    assert.notEqual(otherId,projectId);
    localNavigation.enable(otherId);
    assert.equal((await rest("/status?projectId="+otherId)).status,200);
    const foreign=await fetch(host+"/api/navigation/v1/status?projectId="+otherId,{headers:{
      "X-CodeTraxis-Transport":"mcp",Authorization:"Bearer "+binding.token}});
    assert.equal(foreign.status,403);
    assert.ok(!(await rest("/context/continue",{projectId:otherId,cursor})).ok);
    const navLog=path.join(runtimeDir,"mcp",projectId+".navigation.jsonl");
    const mcpLog=path.join(runtimeDir,"mcp",projectId+".mcp.jsonl");
    const trace=fs.readFileSync(navLog,"utf8");
    assert.ok(trace.includes('"transport":"rest"') && trace.includes('"transport":"mcp"'));
    assert.ok(!trace.includes(binding.token) && !trace.includes(args.query));
    const diagnostics = fs.readFileSync(mcpLog,"utf8").trim().split("\n").map(JSON.parse);
    const continuationCall = diagnostics.find(row => row.tool === "continue");
    assert.ok(continuationCall.deliveredToBridge);
    const navPage = trace.trim().split("\n").map(JSON.parse).find(row =>
      row.transport === "mcp" && row.endpoint === "/context/continue");
    assert.equal(navPage.responseSha256, continuationCall.responseSha256);
    assert.equal(navPage.responseBytes, continuationCall.responseBytes);
    assert.equal(navPage.evidenceCounts.evidence, page.evidence.length);
    assert.equal(fs.statSync(entry.args[1]).mode & 0o077,0);
    assert.equal(fs.statSync(mcpLog).mode & 0o077,0);
    const focusedArgs = {focus:{task:"Trace apiRequest retry and failure",symbolId:sid,maxBytes:8800}};
    const focused = await tool("inspect_file",focusedArgs);
    assert.deepEqual(focused,await (await rest("/files/context",focusedArgs)).json());
    assert.ok(focused.evidence.some(e=>e.kind==="excerpt" && e.item.text.includes("response.status === 401")));
    const narrowArgs = {focus:{...focusedArgs.focus,maxBytes:1600}};
    const narrow = await tool("inspect_file",narrowArgs);
    assert.ok(narrow.nextCursor && Buffer.byteLength(JSON.stringify(narrow))<=1600);
    const paged = await tool("continue",{cursor:narrow.nextCursor});
    assert.deepEqual(paged,await (await rest("/context/continue",{cursor:narrow.nextCursor})).json());
    assert.ok(Buffer.byteLength(JSON.stringify(paged))<=1600);
    assert.ok(!(await rest("/context/continue",{cursor:narrow.nextCursor,projectId:otherId})).ok);
    assert.ok((await request("inspect_file",{relativePath:".env",focus:{task:"inspect",range:{startLine:1,endLine:1}}})).isError);
    await manage("mcp",{diagnostics:false});
    const logSizes=[navLog,mcpLog].map(p=>fs.statSync(p).size);
    await tool("status");
    assert.deepEqual([navLog,mcpLog].map(p=>fs.statSync(p).size),logSizes);
    // A conflicting user edit is preserved. Restore the test-owned entry to disconnect.
    fs.writeFileSync(config,JSON.stringify({...unrelated,mcpServers:{...unrelated.mcpServers,codetraxis:{command:"custom"}}}));
    assert.equal((await manage("mcp")).success,false);
    assert.equal(JSON.parse(fs.readFileSync(config)).mcpServers.codetraxis.command,"custom");
    fs.writeFileSync(config,saved);
    assert.equal((await manage("rest",{enableLocalNavigation:true})).localNavigationEnabled,true);
    assert.deepEqual(JSON.parse(fs.readFileSync(config)),unrelated);
    assert.ok((await request("status")).isError);
    assert.equal((await rest("/status?projectId="+projectId)).status,200);
    assert.equal((await manage("mcp")).mcp.probeVerified,true);
    assert.ok((await request("status")).isError);
    const remove=async ()=>(await fetch(host+"/api/agent/skills/uninstall",{method:"DELETE",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+securityConfig.token,Origin:host},
      body:JSON.stringify({clients:["antigravity"]})})).json();
    const reconnected=new Client({name:"replacement-host",version:"1"});
    try {
      await reconnected.connect(new StdioClientTransport({...entry,stderr:"ignore"}));
      const status=()=>reconnected.callTool({name:"codetraxis_status",arguments:{}});
      assert.ok(!(await status()).isError);
      assert.equal((await remove()).success,true);
      assert.equal((await remove()).success,true);
      assert.equal(fs.existsSync(entry.args[1]),false);
      assert.deepEqual(JSON.parse(fs.readFileSync(config)),unrelated);
      assert.equal((await rest("/status?projectId="+projectId)).status,403);
      assert.ok((await status()).isError);
    } finally { await reconnected.close(); }
    await new Promise(r=>server.close(r));
    assert.ok((await request("status")).isError);
    console.log("PASS: stdio lifecycle, 13 tools, dashboard probe vs host call, REST equivalence, continuation, authorization, diagnostics, reconnect, conflict, removal, fallback and offline failure");
  } finally {
    await client.close(); if(server.listening) await new Promise(r=>server.close(r));
    await api?.close(); await lc.shutdown();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
