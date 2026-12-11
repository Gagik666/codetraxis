"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer/projectLifecycle");
const { ProjectQueryService } = require("../server/dist/skills/projectQueryService");
const { ApproxCharTokenCounter } = require("../server/dist/utils/indexer/knowledge/tokenizer");
const { explorationDepth, neighborhoodSteps } = require("../server/dist/utils/indexer/knowledge/workflowGraph");
const core = require("../server/dist/native/codetraxisCore");

async function main() {
  const { EvidencePages } = require("../server/dist/skills/evidencePages");
  const snapshots = new EvidencePages();
  const id = i => "00000000-0000-0000-0000-" + String(i).padStart(12,"0");
  const store = i => snapshots.remember(id(i), "p", "generation", [{kind:"omission",item:{reason:"limit"}}]);
  const read = (cursor, project = "p") => snapshots.read(cursor, project, "generation", "", 400, undefined, {});
  store(0);
  await assert.rejects(read(id(0)+".0","another"), /unavailable/);
  await assert.rejects(read(id(0)+".0.extra"), /unavailable/);
  for (let i=1; i<=32; i++) store(i);
  await assert.rejects(read(id(0)+".0"), /unavailable/);
  const now = Date.now;
  try {
    Date.now = () => now() + 11 * 60_000;
    await assert.rejects(read(id(32)+".0"), /unavailable/);
  } finally { Date.now = now; }

  const counter = new ApproxCharTokenCounter();
  const unicode = JSON.stringify({source: "密碼🔐\\n".repeat(80)});
  assert.equal(counter.countTokens(unicode), Math.ceil(Buffer.byteLength(unicode) / 4));
  const plan = {isNaturalLanguageTask: true, roles: ["service"], operations: [], relationships: ["flow_trace"]};
  assert.equal(explorationDepth(plan, 2, 0, new Set()), 2);
  assert.equal(explorationDepth(plan, 2, 2, new Set(["service"])), 1);
  const incoming = neighborhoodSteps({
    rootNodeId: "c", nodes: ["a","b","c"].map(nodeId => ({nodeId})),
    edges: [["a","b"],["b","c"],["a","c2"]].map(([fromNodeId,toNodeId]) => ({fromNodeId,toNodeId,edgeId:fromNodeId+toNodeId})),
  }, "incoming");
  assert.deepEqual(incoming.map(step => [step.peer.nodeId, step.depth]), [["b",1],["a",2]]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-verified-nav-"));
  const project = path.join(tmp, "app"), dataDir = path.join(tmp, "index");
  fs.mkdirSync(project);
  const files = {
    "login.ts": 'import { exchange } from "./transport";\nexport function login() { return exchange(); }\n',
    "transport.ts": 'import { persist } from "./vault";\nexport function exchange() { return persist(); }\n',
    "vault.ts": 'export function persist() { return "密碼🔐"; }\n',
    "another.ts": 'export function persist() { return "different"; }\n',
    "glossary.ts": 'export const refreshDocumentation = "session restoration or refresh?";\n',
  };
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(project, name), source);
  const controller = new ProjectLifecycleController({dataDir, watch:false});
  try {
    const handle = await controller.openProject(project, undefined, {dataDir,watch:false});
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const service = new ProjectQueryService(controller);
    const opts = {query:"How does authentication work in this project?", maxTokens:3500};
    const first = await service.navigate(opts);
    const projectId = first.project.projectId, nav = first.navigation;
    assert.equal(nav.coverage.complete, "unknown");
    assert.equal(nav.coverage.runtimeBehavior, "not_observed");
    const expected = new Set(["login:exchange", "exchange:persist"]);
    const retrieved = new Set();
    for (const edge of nav.relationships.filter(e => e.verifiedSite && e.edgeType === "calls_symbol")) {
      const {source, target, referenceId} = edge.verifiedSite;
      assert.equal(referenceId, edge.sourceRecordId);
      const pair = source.name + ":" + target.name;
      assert(expected.has(pair), pair);
      assert(files[source.relativePath].split("\n")[source.line-1].includes(target.name+"("));
      assert(files[target.relativePath].split("\n")[target.line-1].includes("function "+target.name));
      for (const site of [source,target]) {
        assert.equal(site.sourceFingerprint, createHash("sha256").update(files[site.relativePath]).digest("hex"));
      }
      assert.notEqual(target.relativePath, "another.ts");
      const inspected = await service.traceGraphPath({projectId, fromNodeId:edge.fromNodeId, toNodeId:edge.toNodeId,
        direction:"outgoing", edgeTypes:["calls_symbol"], includeSource:true});
      assert.deepEqual(inspected.edges.find(row=>row.edgeId===edge.edgeId)?.verifiedSite,edge.verifiedSite);
      retrieved.add(pair);
    }
    assert.deepEqual(retrieved, expected);
    const repeated = await service.navigate(opts);
    assert.deepEqual(repeated.navigation.relationships, nav.relationships);
    const small = await service.navigate({...opts,maxTokens:400});
    assert(Buffer.byteLength(JSON.stringify({apiVersion:1,...small})) <= 1600);
    assert.equal(small.navigation.coverage.complete, "unknown");
    let cursor = small.navigation.continuation.cursor;
    const knowledge = controller.getKnowledgeService(handle.canonicalRoot);
    const build = knowledge.buildProjectContext.bind(knowledge);
    knowledge.buildProjectContext = () => { throw Error("Continuation reran retrieval"); };
    const recovered = new Set(small.navigation.relationships.map(e=>e.edgeId));
    let pages = 0;
    const firstCursor = cursor;
    while (cursor) {
      const page = await service.continueEvidence({projectId,cursor,maxTokens:450});
      assert(Buffer.byteLength(JSON.stringify({apiVersion:1,...page})) <= 1800);
      assert.equal(page.complete,"unknown");
      for (const row of page.evidence.filter(row=>row.kind==="relationships")) {
        assert(!recovered.has(row.item.edgeId));
        recovered.add(row.item.edgeId);
      }
      cursor = page.nextCursor;
      assert(++pages < 100);
    }
    assert(pages > 0);
    knowledge.buildProjectContext = build;
    assert((await build(opts.query,{maxTokens:3500,maxFiles:8,maxSymbols:10,maxExcerpts:2})).cacheHit);
    await assert.rejects(service.traceGraphPath({projectId, fromSymbol:"persist", toSymbol:"login"}), /ambiguous/);
    fs.writeFileSync(path.join(project,"transport.ts"),files["transport.ts"].replace("persist();","12345;"));
    await assert.rejects(service.navigate(opts), err=>err.code === "SOURCE_SNAPSHOT_CHANGED");
    let checkedCursor = firstCursor;
    await assert.rejects(async () => {
      while (checkedCursor) checkedCursor = (await service.continueEvidence({projectId,cursor:checkedCursor})).nextCursor;
    }, err=>err.code === "SOURCE_SNAPSHOT_CHANGED");
    console.log(JSON.stringify({verifiedCalls:retrieved.size,expectedCalls:expected.size,duplicateReturnedEdges:0,
      continuationPages:pages,broadRetrievalCallsDuringContinuation:0}));
  } finally {
    await controller.shutdown();
    await core.closeAllProjectStorages();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(error=>{ console.error(error); process.exitCode=1; });
