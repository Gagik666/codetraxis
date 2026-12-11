import {cp,mkdtemp,mkdir,readFile,writeFile,lstat,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {snapshotDigest,createSchedule} from "../phase9a/harness.mjs";
const here=path.dirname(fileURLToPath(import.meta.url));
const load=async file=>JSON.parse(await readFile(path.join(here,"../phase9a",file),"utf8"));
const manifest=await load("manifest.json"), spec=await load("tasks.json");
const prompts={
  discover:"Where does the application load the signed-in customer's order history? Follow the request from the screen to the stored data and cite the source.",
  workflow:spec.tasks.find(t=>t.id==="trigger_checkout_retry").prompt,
  impact:spec.tasks.find(t=>t.id==="dependency_impact_api_error").prompt,
  locate:"Locate the definition of apiRequest. Give its exact project-relative path, declaration line, full definition range, and return type."
};
const dist=process.argv[2];
if(!dist) throw Error("Pass the isolated Phase F server/dist directory");
const fixture=path.join(here,"../phase81/benchmark-workspace");
const dir=await mkdtemp(path.join(tmpdir(),"ct-I0-"));
const schedule=createSchedule(Object.keys(prompts),1,"phase-i0-v1");
for(const row of schedule){
  const run=path.join(dir,row.runId),root=path.join(run,"project");
  await mkdir(run);
  await cp(fixture,root,{recursive:true,filter:async src=>path.basename(src)!==".env" && !(await lstat(src)).isSymbolicLink()});
  if(await snapshotDigest(root)!==manifest.repository.fixtureSnapshotSha256) throw Error("Fixture drift");
  await writeFile(path.join(run,"prompt.txt"),spec.instructions+"\n\n"+prompts[row.taskId]+"\n");
}
await writeFile(path.join(dir,"control.json"),JSON.stringify({schedule,dist:path.resolve(dist),
  buildDigest:await snapshotDigest(dist),sourceDigest:await snapshotDigest(fixture),paidRunsAuthorized:false},null,2));
console.log(dir);
