import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadPreparedAssets, snapshotDigest } from "./harness.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { ProjectLifecycleController } = require(path.join(root, "server/dist/utils/indexer"));
const core = require(path.join(root, "server/dist/native/codetraxisCore"));
const assets = await loadPreparedAssets();
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), assets.manifest.repository.workspace);
const temp = await mkdtemp(path.join(os.tmpdir(), "codetraxis-phase9a-"));
const project = path.join(temp, "project");
const dataDir = path.join(temp, "state");
const lifecycle = new ProjectLifecycleController({ dataDir });

try {
  assert.equal(core.isCoreAvailable(), true, "Rust Core is not available in the current build");
  await cp(source, project, { recursive: true });
  const sourceDigest = await snapshotDigest(source);
  assert.equal(sourceDigest, assets.manifest.repository.fixtureSnapshotSha256, "Prepared fixture snapshot changed");
  assert.equal(await snapshotDigest(project), sourceDigest, "Disposable snapshot digest differs");
  const handle = await lifecycle.openProject(project, undefined, { dataDir });
  await handle.startupPromise;
  await lifecycle.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
  const status = lifecycle.pipelineManager.getProjectPipelineStatus(handle.canonicalRoot);
  const incomplete = Object.entries(status.stages).filter(([, stage]) => stage.status !== "completed");
  assert.deepEqual(incomplete, [], `Incomplete stages: ${JSON.stringify(incomplete)}`);
  assert.ok(status.currentRevision >= 1);
  const knowledge = lifecycle.getKnowledgeService(handle.canonicalRoot);
  const pack = await knowledge.buildProjectContext("Trace the orders loading endpoint", { maxTokens: 4000 });
  const contextFiles = new Set([
    ...(pack.relevantFiles ?? []).map((file) => file.relativePath),
    ...pack.units.map((unit) => unit.relativePath).filter(Boolean),
    ...pack.excerpts.map((excerpt) => excerpt.relativePath),
  ]);
  assert.ok(contextFiles.size > 0, "ContextPack readiness query returned no files");
  const stages = Object.fromEntries(Object.entries(status.stages).map(([id, stage]) => [id, { status: stage.status, version: stage.version, outputRevision: stage.outputRevision }]));
  const indexFingerprintInput = {
    fixtureSnapshotSha256: sourceDigest,
    revision: status.currentRevision,
    stages,
    contextFiles: [...contextFiles].sort(),
    units: pack.units.map((unit) => [unit.unitType, unit.relativePath, unit.title, unit.lineRange]).sort(),
    relationships: pack.relationships.map((edge) => [edge.edgeType, edge.sourceSpecifier, edge.resolutionStatus]).sort(),
    excerpts: pack.excerpts.map((excerpt) => [excerpt.relativePath, excerpt.startLine, excerpt.endLine, excerpt.sourceFingerprint]).sort(),
  };
  const indexFingerprintSha256 = createHash("sha256").update(JSON.stringify(indexFingerprintInput)).digest("hex");
  console.log(JSON.stringify({ ok: true, rustCore: true, isolated: true, projectId: status.projectId, indexRevision: status.currentRevision, stages, contextFiles: contextFiles.size, indexFingerprintSha256, paidRunsLaunched: 0 }, null, 2));
  await handle.close();
} finally {
  await lifecycle.shutdown().catch(() => {});
  await core.closeAllProjectStorages().catch(() => {});
  await rm(temp, { recursive: true, force: true });
}
