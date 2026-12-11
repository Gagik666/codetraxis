#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const serverDist = path.resolve(process.env.CODETRAXIS_SERVER_DIST || path.join(__dirname, "..", "server", "dist"));
const { BabelParserAdapter } = require(path.join(serverDist, "utils/indexer/parsers/babelParserAdapter"));
const { analyzeAxiosFile } = require(path.join(serverDist, "utils/indexer/knowledge/adapters/axiosAdapter"));
const { ProjectLifecycleController } = require(path.join(serverDist, "utils/indexer/projectLifecycle"));
const core = require(path.join(serverDist, "native/codetraxisCore"));

function parse(source) {
  const parsed = new BabelParserAdapter().parse({ relativePath: "api.ts", language: "typescript", sourceText: source });
  assert.equal(parsed.status, "completed", JSON.stringify(parsed.diagnostics));
  return parsed.astDocument;
}

function dependency(overrides = {}) {
  return {
    projectId: "p", dependencyId: "dep-axios", importerFileId: 1, targetFileId: null,
    sourceSpecifier: "axios", dependencyKind: "default_import", resolutionStatus: "resolved_external",
    resolutionMode: "node", isTypeOnly: false, importedName: "default", localName: "http",
    sourceExportName: null, startOffset: 0, endOffset: 25, startLine: 1, startColumn: 0,
    endLine: 1, endColumn: 25, resolvedPackageName: "axios", resolvedSubpath: null,
    diagnostic: null, resolverVersion: 1, inputFingerprint: "f", resolvedAtMs: 1,
    ...overrides,
  };
}

const source = `
import http from "axios";
const alias = http;
const first = alias.create({ baseURL: "/api", validateStatus: status => status < 500 });
const second = http.create({ timeout: 1000 });
first.defaults.timeout = 2000;
const requestId = first.interceptors.request.use(onRequest, onRequestError, { runWhen: () => enabled });
if (enabled) first.interceptors.request.use(onConditional);
first.interceptors.request.eject(requestId);
first.interceptors.request.eject(unknownId);
first.interceptors.response.clear();
first.interceptors.response.use(onResponse, async error => {
  if (error.config.retry) return first.request({ ...error.config, validateStatus: ok });
  throw error;
});
first.get("/users", { validateStatus: status => status === 200 });
second.post("/users", body, { timeout: 500 });
function shadow(http) { return http.get("/not-axios"); }
function expose() { return first; }
first = replacement;
`;
const analysis = analyzeAxiosFile({ fileId: 1, relativePath: "src/api.ts", document: parse(source), dependencies: [dependency()] });
assert.equal(analysis.instances.filter((item) => item.identity === "static_allocation").length, 2);
assert(analysis.instances.some((item) => item.identity === "default_client"));
assert.equal(new Set(analysis.instances.filter((item) => item.identity === "static_allocation").map((item) => item.instanceId)).size, 2);
assert(analysis.instances.some((item) => item.bindingNames.includes("first") && item.escaped && item.reassigned));
assert(analysis.evidence.some((item) => item.kind === "instance_allocation" && item.details.config.hasValidateStatus));
assert(analysis.evidence.some((item) => item.kind === "defaults_mutation"));
assert(analysis.evidence.some((item) => item.kind === "interceptor_use" && item.details.options.hasRunWhen));
assert(analysis.evidence.some((item) => item.kind === "interceptor_use" && item.conditional));
assert(analysis.evidence.some((item) => item.kind === "interceptor_eject" && item.details.registrationEvidenceId));
assert(analysis.evidence.some((item) => item.kind === "interceptor_eject" && item.limitations.some((value) => value.includes("cannot be linked"))));
assert(analysis.evidence.some((item) => item.kind === "interceptor_clear"));
assert(analysis.evidence.some((item) => item.kind === "possible_retry_callsite" && item.conditional));
assert(analysis.evidence.some((item) => item.kind === "request_callsite" && item.details.requestConfig.hasValidateStatus));
assert(!analysis.evidence.some((item) => item.startOffset === source.indexOf("http.get(\"/not-axios\")")));
assert(analysis.evidence.every((item) => item.bindingProvenance.some((value) => value.startsWith("dependency:"))));

const reexport = analyzeAxiosFile({ fileId: 2, relativePath: "src/barrel.ts", document: parse(`export { default as client } from "axios";`), dependencies: [dependency({ dependencyId: "dep-reexport", dependencyKind: "re_export", localName: null, sourceExportName: "client" })] });
assert.equal(reexport.evidence.length, 0);
assert(reexport.warnings.some((item) => item.includes("reexport_requires_consumer_binding")));

const cancelledController = new AbortController();
cancelledController.abort();
const cancelled = analyzeAxiosFile({ fileId: 1, relativePath: "src/api.ts", document: parse(source), dependencies: [dependency()], signal: cancelledController.signal });
assert(cancelled.omissions.includes("adapter_cancelled"));
assert.deepEqual(analyzeAxiosFile({ fileId: 1, relativePath: "src/api.ts", document: parse(source), dependencies: [dependency()] }), analysis);
const boundedSource = `import http from "axios";\n${Array.from({ length: 70 }, (_, index) => `http.get("/${index}");`).join("\n")}`;
const bounded = analyzeAxiosFile({ fileId: 3, relativePath: "src/bounded.ts", document: parse(boundedSource), dependencies: [dependency({ importerFileId: 3 })] });
assert.equal(bounded.evidence.length, 64);
assert(bounded.omissions.includes("axios_file_evidence_limit"));

// Phase H.1: direct-callable retry, nested Promise/queue/.then callbacks, and shadowed callback rejection
const retrySource = `
import axios from "axios";
const client = axios.create({ baseURL: "/api" });
const queue = [];
client.interceptors.response.use(
  (r) => r,
  async (err) => {
    if (err.response?.status === 401) {
      if (err.queued) {
        return new Promise((resolve) => {
          queue.push((token) => resolve(client(err.config)));
        });
      }
      if (err.chained) {
        return Promise.resolve("t").then(() => client(err.config));
      }
      if (err.shadowed) {
        return Promise.resolve("t").then((client) => client(err.config));
      }
      return client(err.config);
    }
    return Promise.reject(err);
  }
);
`;
const retryAnalysis = analyzeAxiosFile({
  fileId: 4,
  relativePath: "src/retryClient.ts",
  document: parse(retrySource),
  dependencies: [dependency({ importerFileId: 4, localName: "axios" })],
});
const retrySites = retryAnalysis.evidence.filter((item) => item.facet === "retry_calls");
assert.equal(retrySites.length, 3, `Expected 3 non-shadowed retry callsites, got ${retrySites.length}`);
assert(retrySites.every((item) => item.details.directCallable === true && item.conditional === true && item.details.executionSemantics === "static_conditional_not_observed_runtime"));
assert(retrySites.some((item) => item.details.nestedCallback === true && item.details.callbackChain.includes("new Promise") && item.details.callbackChain.includes("queue.push")));
assert(retrySites.some((item) => item.details.nestedCallback === true && item.details.callbackChain.some((c) => c.endsWith(".then"))));
assert(retrySites.some((item) => item.details.nestedCallback === false));
assert(!retrySites.some((item) => item.startOffset === retrySource.indexOf("client(err.config)", retrySource.indexOf("err.shadowed"))));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-axios-adapter-"));
const project = path.join(root, "project");
const dataDir = path.join(root, "data");
fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "axios-fixture", version: "1.0.0", dependencies: { axios: "1.7.0" } }));
fs.writeFileSync(path.join(project, "src", "api.ts"), `import client from "axios";\nconst api = client.create({baseURL:"/api"});\napi.interceptors.response.use(value=>value, async error=>{if(error.retry){return api.get("/api/auth/version/");}throw error;});\nexport function getVersion(enabled:boolean){if(enabled){return api.get("/api/auth/version/",{validateStatus:s=>s===200});}return null;}\nexport function startup(){return getVersion(true);}\n`);
fs.writeFileSync(path.join(project, "src", "axiosBarrel.ts"), `export {default as sharedClient} from "axios";\n`);
fs.writeFileSync(path.join(project, "src", "consumer.ts"), `import {sharedClient as renamedClient} from "./axiosBarrel";\nexport function load(){return renamedClient.get("/api/reexported/");}\n`);

(async () => {
  const controller = new ProjectLifecycleController({ dataDir });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const service = controller.getKnowledgeService(handle.canonicalRoot);
    const pack = await service.buildProjectContext("GET /api/auth/version/ trigger conditions", { task: { targets: [{ kind: "http_endpoint", method: "GET", value: "/api/auth/version/" }], facets: ["trigger_conditions"] }, maxTokens: 14000 });
    assert.equal(pack.frameworkEvidence.adapterId, "axios");
    assert(pack.frameworkEvidence.detected);
    assert(pack.frameworkEvidence.evidence.some((item) => item.kind === "request_callsite"));
    assert(pack.frameworkEvidence.evidence.some((item) => item.relativePath === "src/consumer.ts" && item.bindingProvenance.some((value) => value.startsWith("proven_reexport:"))));
    assert(pack.frameworkEvidence.evidence.every((item) => item.sourceFingerprint && item.sourceParseFingerprint && item.text));
    assert(pack.frameworkEvidence.metrics.dependencyQueries >= 2);
    assert(pack.frameworkEvidence.metrics.candidateFiles >= 2);
    assert(pack.frameworkEvidence.metrics.astArtifactReads <= pack.frameworkEvidence.metrics.candidateFiles);
    assert(pack.frameworkEvidence.metrics.astArtifactReads + pack.frameworkEvidence.metrics.astCacheHits >= pack.frameworkEvidence.metrics.candidateFiles);
    assert(pack.frameworkEvidence.metrics.sourcePhysicalReads <= pack.frameworkEvidence.metrics.candidateFiles);
    assert(pack.frameworkEvidence.metrics.sourceCacheHits > 0);
    assert(pack.structuralSliceMetrics.sourceVerificationReads > 0);
    const unrelated = await service.buildProjectContext("definition only", { task: { targets: [{ kind: "symbol", value: "getVersion" }], facets: ["definition"] }, maxTokens: 3000 });
    assert.equal(unrelated.frameworkEvidence, undefined);
    console.log(JSON.stringify({ evidence: pack.frameworkEvidence.evidence.length, instances: pack.frameworkEvidence.instances.length, retrievalCalls: pack.frameworkEvidence.metrics.dependencyQueries, astReads: pack.frameworkEvidence.metrics.astArtifactReads, astCacheHits: pack.frameworkEvidence.metrics.astCacheHits, sourceReads: pack.frameworkEvidence.metrics.sourcePhysicalReads, sourceCacheHits: pack.frameworkEvidence.metrics.sourceCacheHits, latencyMs: pack.frameworkEvidence.metrics.durationMs, serializedBytes: pack.frameworkEvidence.metrics.serializedBytes, heuristicTokens: pack.tokenBreakdown.adapterTokens }));
    console.log("Axios Evidence Adapter regression: PASS");
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
