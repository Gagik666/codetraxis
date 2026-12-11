"use strict";
const fs = require("node:fs");
const path = require("node:path");
const [dist,root,dataDir,output] = process.argv.slice(2).map(p=>path.resolve(p));
const tokens = r=>Math.ceil(Buffer.byteLength(JSON.stringify({apiVersion:1,...r}))/4);
const { ProjectLifecycleController } = require(path.join(dist, "utils/indexer/projectLifecycle"));
const { ProjectQueryService } = require(path.join(dist, "skills/projectQueryService"));
const core = require(path.join(dist, "native/codetraxisCore"));

const tasksSpec = require("../../phase9a/tasks.json");
const gtSpec = require("../../phase9a/ground-truth.json");
const gtById = new Map(gtSpec.tasks.map((t) => [t.id, t]));

function rows(pack) {
  return ["relevantFiles","files","units","symbols","suggestedEntryPoints","excerpts","sourceRanges","relationships","citations","referenceSites","graphEvidence","structuralSlices"]
    .flatMap((k) => (pack[k] ?? []).map((r) => [k, r]));
}

function checkAnchors(items, anchors, projectRoot) {
  const verifiedExcerpts = items.filter(
    ([kind, item]) => ["excerpts", "excerpt"].includes(kind) && item && !item.stale && item.sourceFingerprint && typeof item.text === "string"
  );
  const verifiedRanges = items.filter(
    ([kind, item]) => ["excerpts", "excerpt", "sourceRanges"].includes(kind) && item && !item.stale && item.sourceFingerprint && typeof item.relativePath === "string"
  );
  let excerptHits = 0;
  let rangeHits = 0;
  for (const a of anchors) {
    if (verifiedExcerpts.some(([, item]) => item.relativePath === a.file && item.text.includes(a.text))) {
      excerptHits++;
    }
    const fileLines = fs.readFileSync(path.join(projectRoot, a.file), "utf8").split("\n");
    const targetLines = [];
    fileLines.forEach((line, idx) => { if (line.includes(a.text)) targetLines.push(idx + 1); });
    if (verifiedRanges.some(([, item]) => item.relativePath === a.file && targetLines.some((ln) => ln >= item.startLine && ln <= item.endLine))) {
      rangeHits++;
    }
  }
  return {
    total: anchors.length,
    verifiedExcerptHits: excerptHits,
    verifiedRangeHits: rangeHits,
    verifiedExcerptRecall: anchors.length ? Number((excerptHits / anchors.length).toFixed(4)) : null,
    verifiedRangeRecall: anchors.length ? Number((rangeHits / anchors.length).toFixed(4)) : null,
  };
}

async function main() {
  const lifecycle = new ProjectLifecycleController({ dataDir, watch: false });
  const out = [];
  try {
    const handle = await lifecycle.openProject(root, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const knowledge = lifecycle.getKnowledgeService(handle.canonicalRoot);
    const service = new ProjectQueryService(lifecycle);

    for (const task of tasksSpec.tasks) {
      const gt = gtById.get(task.id);
      for (const budget of [1500, 2000, 4000]) {
        for (const view of ["contextPack", "navigation"]) {
          knowledge.clearCaches();
          const res = await (view === "navigation"
            ? service.navigate({ query: task.prompt, maxTokens: budget })
            : service.buildContext({ query: task.prompt, maxTokens: budget }));
          const page = res[view];
          const firstItems = rows(page);
          const allItems = [...firstItems];
          let cursor = page.continuation?.cursor;
          let volume=tokens(res), pages=1, requiredCost=null, maxPage=volume;
          function capture(){
            const hits=checkAnchors(allItems,gt.anchors,root);
            if(!requiredCost && hits.verifiedRangeHits===hits.total) requiredCost={pages,volume};
          }
          capture();
          const seen = new Set();
          while (cursor) {
            if (seen.has(cursor)) break;
            seen.add(cursor);
            const more = await service.continueEvidence({ projectId: res.project.projectId, cursor, maxTokens: budget });
            for (const e of more.evidence) allItems.push([e.kind, e.item]);
            volume+=tokens(more); pages++; maxPage=Math.max(maxPage,tokens(more)); capture();
            cursor = more.nextCursor;
          }
          out.push({
            task: task.id,
            category: task.category,
            view,
            budget,
            requiredCost,volume,pages,maxPage,sufficiency:(page.coverage??page.evidenceCoverage)?.sufficiency,
            first: checkAnchors(firstItems, gt.anchors, root),
            cumulative: checkAnchors(allItems, gt.anchors, root),
          });
        }
      }
    }
    fs.writeFileSync(output, JSON.stringify(out, null, 2));
    for (const view of ["contextPack", "navigation"]) {
      for (const budget of [1500, 2000, 4000]) {
        const sub = out.filter((r) => r.view === view && r.budget === budget);
        const fExc = (sub.reduce((s, r) => s + r.first.verifiedExcerptRecall, 0) / sub.length).toFixed(4);
        const cExc = (sub.reduce((s, r) => s + r.cumulative.verifiedExcerptRecall, 0) / sub.length).toFixed(4);
        const fRng = (sub.reduce((s, r) => s + r.first.verifiedRangeRecall, 0) / sub.length).toFixed(4);
        const cRng = (sub.reduce((s, r) => s + r.cumulative.verifiedRangeRecall, 0) / sub.length).toFixed(4);
        console.log(`Phase9A anchors ${view}@${budget}: firstRange=${fRng} cumRange=${cRng} firstExcerpt=${fExc} cumExcerpt=${cExc}`);
      }
    }
  } finally {
    await lifecycle.shutdown();
    await core.closeAllProjectStorages();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
