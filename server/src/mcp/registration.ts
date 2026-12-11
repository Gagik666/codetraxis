import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {LocalNavigationAccess} from "../skills/localNavigationAccess";

type Entry = {command:string; args:string[]};
type Binding = {projectId:string; port:number; token:string; ownerPid:number; diagnostics:boolean; createdConfig?:boolean; createdServers?:boolean; entry:Entry};
type Config = Record<string,unknown> & {mcpServers?:Record<string,unknown>};

function read<T>(file:string): T | undefined {
  const stat = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.size > 2*1024*1024) throw Error("Expected a regular configuration file.");
  const obj = JSON.parse(fs.readFileSync(file,"utf8"));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error("Invalid configuration object.");
  return obj;
}
function write(file:string, value:unknown) {
  const tmp = file+"."+randomUUID()+".tmp";
  try {
    fs.writeFileSync(tmp,JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
    fs.renameSync(tmp,file);
  } finally { fs.rmSync(tmp,{force:true}); }
}
function directory(dir:string) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Refusing a linked configuration directory.");
}
function running(pid:number) {
  try { process.kill(pid,0); return true; } catch (error) {return (error as NodeJS.ErrnoException).code === "EPERM";}
}

// Keep the host-visible configuration free of secrets. The credential lives in the
// operator's private runtime directory and authorizes only static navigation.
export class WorkspaceMcp {
  readonly binding: string;
  readonly config: string;
  readonly entry: Entry;
  constructor(root:string, runtime:string, readonly id:string, readonly access:LocalNavigationAccess) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error("Invalid bound project.");
    this.binding = path.resolve(runtime,"mcp",id+".json");
    this.config = path.resolve(root,".agents","mcp_config.json");
    const compiled = __filename.endsWith(".ts")
      ? path.resolve(__dirname,"../../dist/mcp/stdio.js") : path.join(__dirname,"stdio.js");
    this.entry = {command:process.execPath,args:[compiled,this.binding]};
  }
  private configData(): Config {
    const dir = fs.lstatSync(path.dirname(this.config),{throwIfNoEntry:false});
    if (dir && !dir.isDirectory()) throw Error("Refusing a linked .agents directory.");
    const config = read<Config>(this.config) ?? {};
    if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))) {
      throw Error("Invalid mcpServers object.");
    }
    return config;
  }
  status() {
    const diagnostics = Boolean(this.access.traceFile(this.id));
    try {
      const entry = this.configData().mcpServers?.codetraxis;
      if (!entry) return {state:"unavailable",configured:false,diagnostics};
      const owned = read<Binding>(this.binding);
      if (!owned || !isDeepStrictEqual(owned.entry,entry)) return {state:"conflict",configured:false};
      const lastCall = this.access.lastBridgeCall(this.id);
      return {state:!this.access.hasBridge(this.id) ? "reconnect" : lastCall ? "verified" : "configured",
        configured:true,lastCall,probeVerified:this.access.probeResult(this.id),diagnostics};
    } catch {return {state:"unavailable",configured:false};}
  }
  change(port:number, diagnostics:boolean, remove=false) {
    const dir = path.dirname(this.config);
    if (remove) this.access.revokeBridge(this.id);
    if (remove && !fs.existsSync(this.binding)) {
      return;
    }
    directory(dir);
    directory(path.dirname(this.binding));
    const lock = this.config+".codetraxis.lock";
    const fd = fs.openSync(lock,"wx",0o600);
    try {
      const original = this.configData();
      const servers = {...original.mcpServers};
      const old = read<Binding>(this.binding);
      if (servers.codetraxis !== undefined && !isDeepStrictEqual(servers.codetraxis,old?.entry)) {
        throw Error("Existing codetraxis MCP entry was edited or belongs to another installation.");
      }
      if (old && old.ownerPid !== process.pid && running(old.ownerPid)) throw Error("Another running CodeTraxis instance owns this project connection.");
      if (remove) {
        if (servers.codetraxis !== undefined) {
          delete servers.codetraxis;
          const updated = {...original,mcpServers:servers};
          if (old?.createdServers && Object.keys(servers).length === 0) delete (updated as Config).mcpServers;
          if (old?.createdConfig && Object.keys(updated).length === 0) fs.unlinkSync(this.config);
          else write(this.config,updated);
        }
        if (old) fs.unlinkSync(this.binding);
      } else {
        fs.accessSync(this.entry.args[0],fs.constants.R_OK);
        const token = this.access.grantBridge(this.id);
        try {
          write(this.binding,{projectId:this.id,port,token,ownerPid:process.pid,diagnostics,entry:this.entry,
            createdConfig:old?.createdConfig ?? !fs.existsSync(this.config),
            createdServers:old?.createdServers ?? !original.mcpServers});
          if (!isDeepStrictEqual(servers.codetraxis,this.entry)) {
            if (!isDeepStrictEqual(original,this.configData())) throw Error("MCP configuration changed. Retry connection.");
            write(this.config,{...original,mcpServers:{...servers,codetraxis:this.entry}});
          }
        } catch (error) {
          if (old) write(this.binding,old); else fs.rmSync(this.binding,{force:true});
          if (old?.token !== token) this.access.revokeBridge(this.id);
          throw error;
        }
      }
    } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
  }

  async probe() {
    // Launch only our known executable, never a command read from a workspace file.
    const transport = new StdioClientTransport({...this.entry,stderr:"ignore",
      env:{CODETRAXIS_MCP_PROBE:"1", ...(process.env.NODE_PATH ? {NODE_PATH:process.env.NODE_PATH} : {})}});
    const client = new Client({name:"codetraxis-dashboard",version:"1"});
    const timeout = {timeout:8000};
    try {
      await client.connect(transport,timeout);
      const list = await client.listTools({},timeout);
      if (!list.tools.some(t=>t.name==="codetraxis_context")) return false;
      const result = await client.callTool({name:"codetraxis_status",arguments:{}},undefined,timeout);
      const block = Array.isArray(result.content) ? result.content[0] : undefined;
      return !result.isError && block?.type==="text" && JSON.parse(block.text).project.projectId===this.id;
    } catch {return false;} finally {await client.close().catch(()=>{});}
  }
}
