import {recordDiagnostic} from "./diagnostics";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ContextRequestSchema, FileContextRequestSchema, FindSymbolRequestSchema,
  GraphNeighborsRequestSchema, GraphPathRequestSchema, SearchRequestSchema, LOCAL_API_MAX_RESPONSE_BYTES,
} from "../skills/skillTypes";

// The parent dashboard writes this private descriptor. No tool accepts a project,
// URL, filesystem destination, access token, or arbitrary HTTP route.
export async function runStdio(descriptor: string) {
  const binding = JSON.parse(fs.readFileSync(descriptor, "utf8"));
  const { projectId, port, token } = binding;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) || !Number.isInteger(port) ||
      port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error("Invalid MCP binding");
  function diagnosticsEnabled() {
    try {
      const current = JSON.parse(fs.readFileSync(descriptor, "utf8"));
      return current.diagnostics === true && current.token === token && current.projectId === projectId;
    } catch { return false; }
  }
  const server = new McpServer({name: "codetraxis", version: "1.0.0"});
  const base = `http://127.0.0.1:${port}/api/navigation/v1`;
  const budget = z.number().int().min(400).max(24000).optional();
  const symbolId = z.string().regex(/^(?:sym:)?[A-Za-z0-9_-]{1,128}$/);
  type Params = Record<string, unknown>;
  // The SDK's recursive schema generics exceed tsc's depth for the REST
  // schema union. Restrict the adapter signature to the contract used below.
  const register = server.registerTool.bind(server) as unknown as (
    name:string, config:{description:string; inputSchema:z.AnyZodObject;
      annotations:{readOnlyHint:true; destructiveHint:false; openWorldHint:false}},
    handler:(args:Params, extra:{signal:AbortSignal})=>Promise<{
      content:{type:"text"; text:string}[]; isError:boolean}>)=>unknown;
  function tool(name: string, description: string, schema: z.AnyZodObject, method: "POST"|"GET",
    route: string | ((args: Params) => string)) {
    register("codetraxis_" + name, {description, inputSchema:schema.strict(),
      annotations: {readOnlyHint:true, destructiveHint:false, openWorldHint:false}},
    async (input: Params, extra) => {
      const args = {...input, projectId} as Params;
      const url = new URL(base + (typeof route === "string" ? route : route(args)));
      const start = performance.now();
      const body = method === "POST" ? JSON.stringify(args) : undefined;
      if (method === "GET") for (const [key,value] of Object.entries(args)) {
        if (key !== "symbolId" && key !== "fileId" && value !== undefined) url.searchParams.set(key, String(value));
      }
      let bytes = 0, digest: string | undefined, status = 0;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(abort, 30000);
      extra.signal.addEventListener("abort", abort, {once:true});
      try {
        const response = await fetch(url, {method, body, redirect:"error", signal:controller.signal,
          headers: {Authorization: "Bearer " + token, ...(body ? {"Content-Type":"application/json"} : {}),
            "X-CodeTraxis-Transport": process.env.CODETRAXIS_MCP_PROBE === "1" ? "mcp-probe" : "mcp"}});
        status = response.status;
        const chunks: Uint8Array[] = [];
        const reader = response.body?.getReader();
        if (!reader) throw Error();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > LOCAL_API_MAX_RESPONSE_BYTES) { abort(); throw Error(); }
          chunks.push(chunk.value);
        }
        const text = Buffer.concat(chunks).toString("utf8");
        const payload = JSON.parse(text);
        if (response.ok && (payload.apiVersion !== 1 || payload.project?.projectId !== projectId)) throw Error();
        if (!response.ok && typeof payload.error?.code !== "string") throw Error();
        digest = createHash("sha256").update(text).digest("hex");
        return {content:[{type:"text" as const,text}], isError:!response.ok};
      } catch {
        return {content:[{type:"text" as const,text:JSON.stringify({error:{code:"MCP_DELIVERY_FAILED",
          message:"Unable to deliver the bound project response. Check Connect Agent and reload MCP."}})}], isError:true};
      } finally {
        clearTimeout(timer);
        extra.signal.removeEventListener("abort", abort);
        if (diagnosticsEnabled()) {
          recordDiagnostic(path.join(path.dirname(descriptor),projectId+".mcp.jsonl"),{
            tool:name, probe:process.env.CODETRAXIS_MCP_PROBE==="1", status,
            durationMs:Math.round(performance.now()-start), requestBytes:Buffer.byteLength(body ?? url.search),
            responseBytes:bytes, responseSha256:digest, deliveredToBridge:Boolean(digest),
          });
        }
      }
    });
  }
  const noProject = {projectId:true} as const;
  tool("status","Bound project readiness and revision.",z.object({}),"GET","/status");
  tool("context","Initial verified ContextPack or navigation map. Supply the full task and budget.",
    ContextRequestSchema.omit({...noProject,task:true,includeRuntime:true,correlateRuntime:true,runtimeStreamId:true}),"POST","/context");
  tool("continue","Fetch the page at a returned initial, next, or selective evidence cursor.",
    z.object({cursor:z.string().regex(/^[a-f0-9-]{36}\.\d{1,6}$/),maxTokens:budget}),"POST","/context/continue");
  tool("search","Search indexed knowledge.",SearchRequestSchema.omit(noProject),"POST","/search");
  tool("find_symbols","Find indexed symbols.",FindSymbolRequestSchema.omit(noProject).extend({limit:z.number().int().min(1).max(100).optional()}),"POST","/symbols/find");
  tool("inspect_symbol","Inspect a returned symbol ID and verified excerpts.",z.object({symbolId,maxTokens:z.number().int().min(1).max(16000).optional(),maxExcerpts:z.number().int().min(1).max(16).optional()}),"GET",args=>"/symbols/"+encodeURIComponent(String(args.symbolId)));
  tool("symbol_references","Inspect incoming references. includeSource requests verified call sites.",z.object({symbolId,includeSource:z.boolean().optional(),limit:z.number().int().min(1).max(40).optional()}),"GET",args=>"/symbols/"+encodeURIComponent(String(args.symbolId))+"/references");
  tool("inspect_file","Use focus.task with a file, focus.symbolId or focus.range for verified behavioral evidence. view=inventory lists file contents.",FileContextRequestSchema.omit(noProject),"POST","/files/context");
  tool("graph_path","Inspect a static path, optionally with verified source.",GraphPathRequestSchema.omit(noProject),"POST","/graph/path");
  tool("graph_neighbors","Inspect adjacent graph nodes and edges.",GraphNeighborsRequestSchema.omit(noProject),"POST","/graph/neighbors");
  tool("find_literal","Find indexed literal locations.",z.object({query:z.string().min(1).max(256),limit:z.number().int().min(1).max(40).optional()}),"POST","/literals/search");
  for (const operation of ["dependencies","dependents"]) {
    tool(operation,"Inspect indexed file "+operation+".",z.object({fileId:z.number().int().positive(),
      includeTypeOnly:z.boolean().optional(),limit:z.number().int().min(1).max(200).optional(),
      ...(operation==="dependencies"?{includeUnresolved:z.boolean().optional()}:{})}),"GET",args=>"/files/"+args.fileId+"/"+operation);
  }
  await server.connect(new StdioServerTransport());
}

if (require.main === module) runStdio(process.argv[2]).catch(() => {
  process.stderr.write("CodeTraxis MCP unavailable. Reconnect the project in Connect Agent.\n");
  process.exitCode = 1;
});
