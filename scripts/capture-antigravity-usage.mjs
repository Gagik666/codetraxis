// Run outside the agent workspace. Follow one fresh chat before closing it.
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";

const [file,directory,option] = process.argv.slice(2);
if (!file || !directory || (option && option!=="--follow")) {
  throw Error("Usage: node scripts/capture-antigravity-usage.mjs TRANSCRIPT NEW_PRIVATE_DIRECTORY [--follow]");
}
fs.mkdirSync(directory,{mode:0o700}); // Refuse to overwrite any earlier session.
const out=path.join(directory,"host-metrics.json");
const hash=text=>createHash("sha256").update(text).digest("hex");
const count=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
function navigationJson(content) {
  // Some hosts export the SDK content array, others a single text block or shell output.
  const blocks=Array.isArray(content) ? content : content?.content;
  if(Array.isArray(blocks) && blocks.length===1 && blocks[0]?.type==="text") content=blocks[0].text;
  if(typeof content!=="string") return;
  try {
    const decoded=JSON.parse(content);
    if(decoded?.apiVersion===1 && decoded.project) return content;
    if(decoded && typeof decoded==="object") return navigationJson(decoded);
  } catch {
    const start=content.indexOf('{"apiVersion":');
    if(start>=0) {
      const candidate=content.slice(start).trimEnd();
      try {if(JSON.parse(candidate).project) return candidate;} catch {}
    }
  }
}
let stopping=false;
process.on("SIGINT",()=>{stopping=true;});
process.on("SIGTERM",()=>{stopping=true;});
let previousSize=-1;
async function capture() {
  const stat=fs.statSync(file,{throwIfNoEntry:false});
  if (!stat || previousSize===stat.size) return;
  const turns=[],calls=[],results=[];
  let start, finalStep, skipped=0;
  for await (const line of createInterface({input:fs.createReadStream(file),crlfDelay:Infinity})) {
    let row;
    try {row=JSON.parse(line);} catch {if(line.trim()) skipped++; continue;}
    if(row.type==="USER_INPUT") {
      if(start) throw Error("Use a fresh one-prompt session per arm.");
      start=row.created_at;
    }
    const text=typeof row.content==="string"?row.content:"";
    if(row.type==="PLANNER_RESPONSE") {
      turns.push({step:row.step_index,at:row.created_at,model:row.model,
        uncachedInput:count(row.input_tokens),cachedInput:count(row.cache_read_tokens),output:count(row.output_tokens)});
      for(const call of row.tool_calls??[]) {
        const name=String(call.name);
        const raw=call.args?.Path, cmd=String(call.args?.CommandLine??"");
        calls.push({step:row.step_index,name:/^[A-Za-z0-9_.-]{1,150}$/.test(name)?name:"unknown",
          pathDigest:typeof raw==="string"?hash(raw):undefined,from:count(call.args?.StartLine),to:count(call.args?.EndLine),
          shellNavigation:name==="run_command" && /\/api\/(navigation|skills)\/v1\//.test(cmd)});
      }
      if(text && !row.tool_calls?.length) finalStep=row.created_at;
    } else if(row.type!=="USER_INPUT" && row.content) {
      const jsonText=navigationJson(row.content);
      results.push({step:row.step_index,at:row.created_at,exportedBytes:Buffer.byteLength(text || JSON.stringify(row.content)),
        truncationMarker:/<truncated \d+ of \d+ bytes|output was truncated due to being too long/i.test(text),
        ...(jsonText?{navigationJsonBytes:Buffer.byteLength(jsonText),navigationSha256:hash(jsonText)}:{})});
    }
  }
  const sum=field=>turns.length && turns.every(row=>Number.isSafeInteger(row[field]))
    ?turns.reduce((n,row)=>n+row[field],0):null;
  const report={source:path.basename(file),promptAt:start,finalStepCreatedAt:finalStep,
    completedWallTimeMs:null, modelTurnCount:turns.length,toolCalls:calls.length,
    uncachedInput:sum("uncachedInput"),cachedInput:sum("cachedInput"),output:sum("output"),
    incompleteOrUnparsedLines:skipped,turns,calls,results};
  const tmp=out+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(report,null,2),{mode:0o600});
  fs.renameSync(tmp,out);
  previousSize=stat.size;
}
do {
  await capture();
  if(option!=="--follow" || stopping) break;
  await delay(750);
} while(true);
if(previousSize<0) throw Error("No transcript was captured.");
console.log(out);
