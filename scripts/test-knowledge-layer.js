/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../server/dist/native/codetraxisCore");
const {
  ProjectLifecycleController,
  KNOWLEDGE_INDEX_STAGE_ID,
  ApproxCharTokenCounter,
  inferHttpRequestSymbolHint,
  inferHttpRequestTargets,
  normalizeSearchQuery,
  isSensitivePath,
  redactSensitiveText,
  readVerifiedRedactedExcerpt,
  readBoundedSourceFile,
} = require("../server/dist/utils/indexer");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p7-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function writeFileSyncEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

async function waitFor(predicate, timeoutMs = 20000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

async function dispatchChangeAndWait(controller, canonicalRoot, changes, stageId) {
  const before = controller.pipelineManager.getProjectPipelineStatus(canonicalRoot);
  const revision = before.currentRevision + 1;
  const revisioned = changes.map((change) => ({ ...change, revision }));
  await controller.watcherAdapter.recordChanges(canonicalRoot, revisioned, revision);
  await controller.watcherAdapter.flushProject(canonicalRoot);
  await waitFor(() => {
    const stage = controller.pipelineManager.getStageStatus(canonicalRoot, stageId);
    return stage?.status === "completed" && stage.outputRevision >= revision;
  });
  await controller.pipelineManager.waitForProjectIdle(canonicalRoot);
  return revision;
}

async function testUnitsSearchAndContextAssembly() {
  assert.equal(
    inferHttpRequestSymbolHint("Find the source of GET /api/auth/version/"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("GET /api/auth/version/, identify callers"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("GET /api/auth/version/. Explain"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("GET /api/auth/version/?platform=ios, identify callers"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Inspect (GET /api/auth/version/) now"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Inspect [GET /api/auth/version/] now"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Inspect {GET /api/auth/version/} now"),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Inspect GET /api/items(foo)/ now"),
    "getItemsFoo"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Inspect (GET /api/items(foo)/) now"),
    "getItemsFoo"
  );
  assert.equal(
    inferHttpRequestSymbolHint('Inspect "GET /api/auth/version/" now'),
    "getVersion"
  );
  assert.equal(
    inferHttpRequestSymbolHint("GET /api/auth/version-history/"),
    "getVersionHistory"
  );
  assert.equal(
    inferHttpRequestSymbolHint("GET /api/report.v2/items~active/?filter=a,b&tag=x.y"),
    "getItemsActive"
  );
  assert.equal(
    inferHttpRequestSymbolHint("Trace POST https://example.test/api/user-profile/"),
    "postUserProfile"
  );
  assert.equal(inferHttpRequestSymbolHint("Investigate runtime requests"), null);
  assert.equal(
    inferHttpRequestSymbolHint("Compare GET /api/auth/version/ with GET /api/auth/profile/"),
    "getVersion"
  );
  assert.deepEqual(
    inferHttpRequestTargets("Investigate GET and PUT operations associated with /api/invoice/invoice/:id/.")
      .map(({ method, endpointPath, symbolHint }) => ({ method, endpointPath, symbolHint })),
    [
      { method: "GET", endpointPath: "/api/invoice/invoice/:id/", symbolHint: "getInvoice" },
      { method: "PUT", endpointPath: "/api/invoice/invoice/:id/", symbolHint: "putInvoice" },
    ]
  );
  assert.deepEqual(
    inferHttpRequestTargets("Compare GET /api/auth/version/ with PUT /api/auth/profile/")
      .map(({ method, endpointPath }) => ({ method, endpointPath })),
    [
      { method: "GET", endpointPath: "/api/auth/version/" },
      { method: "PUT", endpointPath: "/api/auth/profile/" },
    ]
  );

  const tmp = makeTempDir("retrieval");
  const projectRoot = path.join(tmp, "app");
  const dataDir = path.join(tmp, "appdata");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "auth-sample", dependencies: { jsonwebtoken: "^9.0.0" } }, null, 2)
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "README.md"),
    "# Auth Service\nHandles authentication flow using JWT tokens and session validation.\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "docs/authentication.md"),
    "# Authentication Architecture\nToken verification calls verifyJwtToken before creating user sessions.\nFallback key note: Authorization: Bearer topsecret_bearer_token_12345\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, ".env"),
    "JWT_SECRET=super_secret_env_value_999\nSTRIPE_KEY=sk_live_abc123456789012345\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "secrets/private.pem"),
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEY\n-----END RSA PRIVATE KEY-----\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/auth/jwtService.ts"),
    [
      "import jwt from 'jsonwebtoken';",
      "const FALLBACK_KEY = 'sk_live_0123456789abcdef0123';",
      "export class JwtSessionManager {",
      "  verifyJwtToken(token: string): boolean {",
      "    const fallback = 'sk_live_0123456789abcdef0123';",
      "    return Boolean(jwt.verify(token, fallback || FALLBACK_KEY));",
      "  }",
      "}",
      "export function createSessionCookie(uid: string): string {",
      "  return `sid=${uid}`;",
      "}",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/routes/loginRoute.ts"),
    [
      "import { JwtSessionManager, createSessionCookie } from '../auth/jwtService';",
      "export function handleLogin(token: string) {",
      "  const mgr = new JwtSessionManager();",
      "  if (!mgr.verifyJwtToken(token)) return null;",
      "  return createSessionCookie('u1');",
      "}",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/utils/math.ts"),
    "export function addNumbers(a: number, b: number): number { return a + b; }\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/endpoints.ts"),
    [
      "export const endpoints = { releaseInfo: '/api/weird/release-info/' };",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/sharedEndpoints.ts"),
    "export const sharedEndpoints = { sharedInfo: '/api/weird/shared-info/' };\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/sharedAlpha.ts"),
    [
      "import { sharedEndpoints } from './sharedEndpoints';",
      "const client = { get: (url: string) => url };",
      "export function loadSharedAlpha() { return client.get(sharedEndpoints.sharedInfo); }",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/sharedBeta.ts"),
    [
      "import { sharedEndpoints } from './sharedEndpoints';",
      "const client = { get: (url: string) => url };",
      "export function loadSharedBeta() { return client.get(sharedEndpoints.sharedInfo); }",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/buildManifest.ts"),
    [
      "import { endpoints } from './endpoints';",
      "const client = { get: (url: string) => url };",
      "export function loadBuildManifest() { return client.get(endpoints.releaseInfo); }",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/lonelyEndpoints.ts"),
    "export const lonelyEndpoints = { lonelyStatus: '/api/weird/lonely-status/' };\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/lonelyStatus.ts"),
    [
      "import { lonelyEndpoints } from './lonelyEndpoints';",
      "const client = { get: (url: string) => url };",
      "export function readLonelyStatus() { return client.get(lonelyEndpoints.lonelyStatus); }",
    ].join("\n")
  );
  for (let index = 0; index < 9; index++) {
    writeFileSyncEnsure(
      path.join(projectRoot, `src/api/releaseCaller${index}.ts`),
      `import { loadBuildManifest } from './buildManifest';\nexport const releaseCaller${index} = () => loadBuildManifest();\n`
    );
  }
  for (let index = 0; index < 45; index++) {
    writeFileSyncEnsure(
      path.join(projectRoot, `src/callers/caller${index}.ts`),
      `import { createSessionCookie } from '../auth/jwtService';\nexport const caller${index} = () => createSessionCookie('${index}');\n`
    );
  }
  for (let index = 0; index < 125; index++) {
    const suffix = String(index).padStart(3, "0");
    writeFileSyncEnsure(
      path.join(projectRoot, `src/overflow/contextOverflowMarker${suffix}.ts`),
      `export function contextOverflowMarker${suffix}() { return ${index}; }\n`
    );
  }

  // Symlink escape test target
  writeFileSyncEnsure(path.join(outsideDir, "secret.ts"), "export const secret = 1;\n");
  try {
    fs.symlinkSync(outsideDir, path.join(projectRoot, "src/escaped_link"));
  } catch {
    // ignore if symlink restricted
  }

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    const status = await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 25000);
    assert.equal(status.stages[KNOWLEDGE_INDEX_STAGE_ID].status, "completed");

    const svc = controller.getKnowledgeService(projectRoot);
    const kStats = await core.getKnowledgeIndexStats(handle.canonicalRoot);
    assert.equal(kStats.fts5Enabled, true);
    const unitTypesPresent = new Set(kStats.byType.map((t) => t.unitType));
    for (const reqType of [
      "project_overview",
      "directory",
      "file",
      "symbol",
      "module",
      "external_package",
      "documentation",
    ]) {
      assert.ok(unitTypesPresent.has(reqType), `Expected knowledge unit type '${reqType}'`);
    }

    // Sensitive files must NOT be indexed as documentation or file secrets leaked
    assert.equal(isSensitivePath(".env"), true);
    assert.equal(isSensitivePath("secrets/private.pem"), true);
    assert.equal(isSensitivePath("src/auth/jwtService.ts"), false);

    // 1. Exact symbol lookup + deterministic relevance reasons + graph expansion
    const exactSearch = await svc.searchProjectKnowledge("verifyJwtToken");
    assert.ok(exactSearch.candidates.length > 0);
    assert.equal(exactSearch.candidates[0].unit.title, "verifyJwtToken");
    assert.ok(exactSearch.candidates[0].relevanceReasons.includes("exact_symbol_name"));

    const truncatedSearch = await svc.searchProjectKnowledge("createSessionCookie", {
      maxGraphDepth: 1,
    });
    assert.ok(truncatedSearch.graphExpansionTruncations?.length > 0);
    const truncatedPack = await svc.buildProjectContext("createSessionCookie", {
      maxTokens: 4_000,
      tokenCounter: new ApproxCharTokenCounter(),
    });
    assert.ok(truncatedPack.warnings.some((warning) => warning.startsWith("graph_expansion_truncated:")));
    assert.ok(
      truncatedPack.omittedItems.some((item) => item.reason === "graph_neighborhood_truncated")
    );
    const knowledgeTruncatedPack = await svc.buildProjectContext("context overflow marker", {
      maxTokens: 16_000,
      maxFiles: 64,
      maxSymbols: 128,
      maxExcerpts: 64,
    });
    assert.ok(
      knowledgeTruncatedPack.warnings.some((warning) =>
        warning.startsWith("knowledge_search_truncated:")
      )
    );
    assert.ok(
      knowledgeTruncatedPack.omittedItems.some((item) =>
        item.reason.startsWith("knowledge_search_")
      )
    );
    assert.equal(knowledgeTruncatedPack.truncationMetadata.truncated, true);

    // 2. Natural multi-word query matching camelCase symbols + markdown documentation via FTS5 BM25
    const lexSearch = await svc.searchProjectKnowledge("Where is the authentication flow handled?");
    assert.ok(lexSearch.candidates.length > 0);
    assert.ok(
      lexSearch.candidates.some((c) => c.unit.unitType === "documentation" && c.unit.relativePath?.endsWith(".md"))
    );
    // Secret inside docs/authentication.md MUST have been redacted at index time!
    const authDoc = lexSearch.candidates.find((c) => c.unit.relativePath === "docs/authentication.md");
    assert.ok(authDoc);
    assert.ok(!authDoc.unit.searchableText.includes("topsecret_bearer_token_12345"));
    assert.ok(authDoc.unit.searchableText.includes("[REDACTED]"));

    // 3. Exact filename & package lookup
    const pkgSearch = await svc.searchProjectKnowledge("jsonwebtoken");
    assert.ok(pkgSearch.candidates.some((c) => c.unit.unitType === "external_package" && c.unit.entityId === "jsonwebtoken"));

    const unitLookup = await svc.getKnowledgeUnit(exactSearch.candidates[0].unit.unitId);
    assert.ok(unitLookup);
    assert.equal(unitLookup.title, "verifyJwtToken");

    // 4. ContextPack assembly + secret redaction + provenance + cache hit + budgets
    const pack1 = await svc.buildProjectContext("verifyJwtToken", { maxTokens: 4_000 });
    assert.equal(pack1.schemaVersion, 1);
    assert.equal(pack1.cacheHit, false);
    assert.equal(pack1.tokenEstimator.name, "heuristic_utf8_bytes_div_4");
    assert.equal(pack1.tokenEstimator.isExact, false);
    assert.ok(pack1.units.some((u) => u.title === "verifyJwtToken"));
    assert.ok(pack1.excerpts.some((e) => e.relativePath === "src/auth/jwtService.ts"));
    assert.ok(pack1.citations.length > 0);
    assert.ok(pack1.relationships.length > 0);

    const unconventionalEndpointPack = await svc.buildProjectContext(
      "Find the source function responsible for GET /api/weird/release-info/ and identify its callers",
      { maxTokens: 4_000 }
    );
    assert.ok(
      unconventionalEndpointPack.units.some((unit) => unit.title === "loadBuildManifest"),
      "Indexed endpoint literals must resolve an unconventional handler name"
    );
    assert.ok(
      unconventionalEndpointPack.excerpts.some(
        (excerpt) => excerpt.relativePath === "src/api/buildManifest.ts"
      )
    );
    const releaseCoverage = unconventionalEndpointPack.evidenceCoverage.targets[0];
    assert.equal(releaseCoverage.facets.directCallers.enumeration.status, "partial");
    assert.ok(releaseCoverage.facets.directCallers.verification.verifiedCount > 0);
    assert.equal(releaseCoverage.facets.directCallers.selection.status, "complete");
    assert.equal(releaseCoverage.directCallers, "partial");

    const zeroCallerPack = await svc.buildProjectContext(
      "Find the source function responsible for GET /api/weird/lonely-status/ and identify its callers",
      { maxTokens: 4_000 }
    );
    const zeroCallerCoverage = zeroCallerPack.evidenceCoverage.targets[0];
    assert.equal(zeroCallerCoverage.facets.directCallers.enumeration.status, "exhausted");
    assert.equal(zeroCallerCoverage.facets.directCallers.verification.status, "none");
    assert.equal(zeroCallerCoverage.facets.directCallers.selection.status, "not_applicable");
    assert.equal(zeroCallerCoverage.directCallers, "verified");
    assert.equal(zeroCallerCoverage.facets.higherLevelCallers.enumeration.status, "not_attempted");
    assert.notEqual(zeroCallerCoverage.higherLevelCallers, "verified");
    const ambiguousEndpointPack = await svc.buildProjectContext(
      "Find the source function responsible for GET /api/weird/shared-info/",
      { maxTokens: 4_000 }
    );
    assert.ok(
      ambiguousEndpointPack.warnings.some((warning) =>
        warning.startsWith("endpoint_literal_handler_ambiguous:GET:/api/weird/shared-info/")
      ),
      "Ambiguous endpoint handlers must be disclosed instead of fabricated as a verified anchor"
    );
    assert.deepEqual(
      ambiguousEndpointPack.evidenceCoverage?.targets ?? [],
      [],
      "Ambiguous targets must not receive fabricated facet coverage"
    );
    assert.equal(
      ambiguousEndpointPack.evidenceCoverage?.sufficiency?.status,
      "blocked",
      "Ambiguous endpoint target must report blocked task sufficiency"
    );
    assert.equal(
      ambiguousEndpointPack.evidenceCoverage?.sufficiency?.stoppingReason,
      "ambiguous_target"
    );

    // Inline secret inside jwtService.ts MUST be redacted in excerpt!
    const jwtExcerpt = pack1.excerpts.find((e) => e.relativePath === "src/auth/jwtService.ts");
    assert.ok(jwtExcerpt);
    assert.ok(!jwtExcerpt.text.includes("sk_live_0123456789abcdef0123"));
    assert.ok(jwtExcerpt.text.includes("[REDACTED]"));
    assert.equal(jwtExcerpt.redaction.redacted, true);
    assert.ok(pack1.redactionSummary.totalRedactions >= 1);
    assert.ok(pack1.excerpts.every((e) => !e.relativePath.includes(".env") && !e.relativePath.endsWith(".pem")));

    // Second identical call hits bounded LRU cache
    const packCached = await svc.buildProjectContext("verifyJwtToken", { maxTokens: 4_000 });
    assert.equal(packCached.cacheHit, true);

    // Tight token budget truncation reports omittedItems cleanly
    const tightPack = await svc.buildProjectContext("verifyJwtToken", {
      maxTokens: 250,
      maxFiles: 1,
      maxExcerpts: 1,
      tokenCounter: new ApproxCharTokenCounter(),
    });
    assert.ok(tightPack.estimatedTokenCount <= 250);
    assert.equal(tightPack.truncationMetadata.truncated, true);
    assert.ok(tightPack.omittedItems.length > 0);

    // 5. getProjectOverview, getSymbolContext, getFileContext, getRelatedProjectContext
    const overview = await svc.getProjectOverview();
    assert.ok(overview.units.some((u) => u.unitType === "project_overview"));

    const symCtx = await svc.getSymbolContext(exactSearch.candidates[0].unit.entityId);
    assert.ok(symCtx.units.some((u) => u.relativePath === "src/auth/jwtService.ts"));

    const sessionSymbol = (await core.findSymbolsByName(handle.canonicalRoot, {
      name: "createSessionCookie",
      exact: true,
      limit: 10,
    }))[0];
    assert.ok(sessionSymbol);
    const secondGraphPage = await core.getGraphEdgesPage(
      handle.canonicalRoot,
      `sym:${sessionSymbol.symbolId}`,
      { direction: "both", includeUnresolved: true, limit: 30, offset: 30 }
    );
    assert.ok(secondGraphPage.edges.length > 0, "Fixture must contain a graph edge beyond position 30");
    const laterEdge = secondGraphPage.edges[0];
    const pagedGraphContext = await svc.getSymbolContext(sessionSymbol.symbolId, {
      maxTokens: 16_000,
      maxGraphEdges: 64,
      maxFiles: 64,
      maxSymbols: 128,
      maxExcerpts: 64,
    });
    assert.ok(
      pagedGraphContext.relationships.some(
        (relationship) => relationship.edgeId === laterEdge.edgeId
      ),
      "Fallback graph pagination must retain a relevant relationship beyond the first 30 edges"
    );

    const jwtFile = await core.getFileByPath(handle.canonicalRoot, "src/auth/jwtService.ts");
    const fileCtx = await svc.getFileContext(jwtFile.fileId);
    assert.ok(fileCtx.excerpts.length >= 1);
    const relCtx = await svc.getRelatedProjectContext(`file:${jwtFile.fileId}`);
    assert.ok(relCtx.units.length >= 1);

    // 6. Security & source containment checks (path escape, symlink escape, invalid UTF-8, oversized, stale fingerprint)
    const facade = controller.pipelineManager.repository.createStageStorageFacade(handle.canonicalRoot);
    const escapeRes = await readBoundedSourceFile(handle.canonicalRoot, "../outside/secret.ts");
    assert.equal(escapeRes.kind, "unreadable");
    assert.equal(escapeRes.reason, "path_outside_project_root");

    if (fs.existsSync(path.join(projectRoot, "src/escaped_link/secret.ts"))) {
      const symEscRes = await readBoundedSourceFile(handle.canonicalRoot, "src/escaped_link/secret.ts");
      assert.equal(symEscRes.kind, "unreadable");
      assert.match(symEscRes.reason, /escapes_project_root/);
    }

    // Mutate file on disk directly while storage still holds previous parseContentHash -> stale excerpt omitted!
    fs.writeFileSync(
      path.join(projectRoot, "src/utils/math.ts"),
      "export function addNumbers(a: number, b: number): number { return a + b + 999; }\n"
    );
    const mathFile = await core.getFileByPath(handle.canonicalRoot, "src/utils/math.ts");
    const staleOutcome = await readVerifiedRedactedExcerpt(handle.canonicalRoot, facade, {
      fileId: mathFile.fileId,
      relativePath: "src/utils/math.ts",
      startLine: 1,
      endLine: 5,
    });
    assert.equal(staleOutcome.ok, false);
    assert.equal(staleOutcome.stale, true);
    assert.equal(staleOutcome.skippedReason, "stale_source_fingerprint_mismatch");

    // Bad UTF-8 rejected safely
    writeFileSyncEnsure(path.join(projectRoot, "src/bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    const badUtf8 = await readBoundedSourceFile(handle.canonicalRoot, "src/bad.txt");
    assert.equal(badUtf8.kind, "unreadable");
    assert.equal(badUtf8.reason, "invalid_utf8_encoding");

    // Normalization preserves originalQuery
    const norm = normalizeSearchQuery(`  "verifyJwtToken" in \\src\\auth\\? `);
    assert.equal(norm.originalQuery, `  "verifyJwtToken" in \\src\\auth\\? `);
    assert.ok(norm.quotedIdentifiers.includes("verifyJwtToken"));

    // Direct secret redactor tests
    const rTest = redactSensitiveText("token=abcd1234567890 password=\"mySecretPass\" AKIAIOSFODNN7EXAMPLE");
    assert.equal(rTest.redacted, true);
    assert.ok(!rTest.text.includes("mySecretPass") && !rTest.text.includes("AKIAIOSFODNN7EXAMPLE"));

    // Cross-project isolation check on shared dataDir
    const projectB = path.join(tmp, "projectB");
    writeFileSyncEnsure(path.join(projectB, "src/bOnly.ts"), "export const bOnlyFlag = true;\n");
    const handleB = await controller.openProject(projectB, undefined, { dataDir });
    await handleB.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handleB.canonicalRoot, 15000);
    const svcB = controller.getKnowledgeService(projectB);
    const bSearch = await svcB.searchProjectKnowledge("verifyJwtToken");
    assert.equal(bSearch.candidates.length, 0);
    const bOnlySearch = await svcB.searchProjectKnowledge("bOnlyFlag");
    assert.ok(bOnlySearch.candidates.some((c) => c.unit.title === "bOnlyFlag"));
    await handleB.close();

    await handle.close();
    // Caches cleared after close
    assert.equal(svc.getCacheStats().contextPacks.entries, 0);
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testIncrementalKnowledgeInvalidation() {
  const tmp = makeTempDir("inc");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  writeFileSyncEnsure(path.join(projectRoot, "package.json"), JSON.stringify({ name: "k-inc" }));
  writeFileSyncEnsure(path.join(projectRoot, "README.md"), "# Initial Doc\nOriginal explanation.\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/alpha.ts"),
    "export function alphaOld() { return 1; }\n"
  );

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 20000);

    const svc = controller.getKnowledgeService(projectRoot);
    const s1 = await svc.searchProjectKnowledge("alphaOld");
    assert.ok(s1.candidates.some((c) => c.unit.title === "alphaOld"));

    // 1. Add new exported symbol -> knowledge index incrementally adds alphaNew & removes alphaOld
    writeFileSyncEnsure(
      path.join(projectRoot, "src/alpha.ts"),
      "export function alphaNew() { return 2; }\n"
    );
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "change", path: "src/alpha.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    await waitFor(async () => {
      const k = await svc.searchProjectKnowledge("alphaNew");
      return k.candidates.some((c) => c.unit.title === "alphaNew");
    });
    const oldAfter = await svc.searchProjectKnowledge("alphaOld");
    assert.equal(
      oldAfter.candidates.some((c) => c.unit.title === "alphaOld"),
      false
    );

    // 2. Modify README.md -> updates doc unit without dropping code units
    writeFileSyncEnsure(
      path.join(projectRoot, "README.md"),
      "# Updated Doc\nExplains quantumWidgetController integration.\n"
    );
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "change", path: "README.md", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    await waitFor(async () => {
      const k = await svc.searchProjectKnowledge("quantumWidgetController");
      return k.candidates.some((c) => c.unit.unitType === "documentation");
    });
    const alphaStillThere = await svc.searchProjectKnowledge("alphaNew");
    assert.ok(alphaStillThere.candidates.some((c) => c.unit.title === "alphaNew"));

    // 3. Delete src/alpha.ts -> cascades knowledge units cleanly
    fs.unlinkSync(path.join(projectRoot, "src/alpha.ts"));
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "unlink", path: "src/alpha.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    await waitFor(async () => {
      const k = await svc.searchProjectKnowledge("alphaNew");
      return !k.candidates.some((c) => c.unit.title === "alphaNew");
    });

    await handle.close();

    // 4. Restart persistence reuse
    const controller2 = new ProjectLifecycleController();
    try {
      const handle2 = await controller2.openProject(projectRoot, undefined, { dataDir });
      await handle2.startupPromise;
      const st2 = await controller2.pipelineManager.waitForProjectIdle(handle2.canonicalRoot, 20000);
      assert.equal(st2.stages[KNOWLEDGE_INDEX_STAGE_ID].status, "completed");
      const svc2 = controller2.getKnowledgeService(projectRoot);
      const docAfterRestart = await svc2.searchProjectKnowledge("quantumWidgetController");
      assert.ok(docAfterRestart.candidates.some((c) => c.unit.unitType === "documentation"));
      await handle2.close();
    } finally {
      await controller2.shutdown();
    }
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testKnowledgeCompletenessRegressions() {
  const tmp = makeTempDir("completeness");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "k-complete", dependencies: { "left-pad": "^1.3.0" } })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/packageUser.ts"),
    "import leftPad from 'left-pad'; export const padded = leftPad('x', 2);\n"
  );
  writeFileSyncEnsure(path.join(projectRoot, "docs/too-large.md"), `# Large\n${"x".repeat(530_000)}`);
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "docs/invalid.md"), Buffer.from([0xff, 0xfe, 0xfd]));

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 30000);
    const svc = controller.getKnowledgeService(projectRoot);
    const knowledgeState = await core.getStageState(handle.canonicalRoot, KNOWLEDGE_INDEX_STAGE_ID);
    const checkpoint = JSON.parse(knowledgeState.checkpointMeta);
    assert.ok(checkpoint.warnings.some((warning) => warning.startsWith("skipped_doc_skipped_oversized:docs/too-large.md:")));
    assert.ok(checkpoint.warnings.some((warning) => warning.startsWith("skipped_doc_unreadable:docs/invalid.md:")));

    const pkgBefore = await svc.searchProjectKnowledge("left-pad", {
      unitTypes: ["external_package"],
    });
    assert.ok(pkgBefore.candidates.some((c) => c.unit.entityId === "left-pad"));

    // A single addDir invalidation must rebuild every persisted descendant.
    writeFileSyncEnsure(
      path.join(projectRoot, "src/newTree/deep/nested.ts"),
      "export function nestedKnowledgeMarker() { return 1; }\n"
    );
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "addDir", path: "src/newTree", isDir: true }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    let nested = await svc.searchProjectKnowledge("nestedKnowledgeMarker");
    assert.ok(nested.candidates.some((c) => c.unit.title === "nestedKnowledgeMarker"));

    // Directory rename carries a similarly bounded root scope; descendants must move too.
    fs.renameSync(path.join(projectRoot, "src/newTree"), path.join(projectRoot, "src/movedTree"));
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "rename", oldPath: "src/newTree", path: "src/movedTree", isDir: true }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    nested = await svc.searchProjectKnowledge("nestedKnowledgeMarker");
    assert.ok(
      nested.candidates.some((c) => c.unit.relativePath === "src/movedTree/deep/nested.ts")
    );
    assert.equal(nested.candidates.some((c) => c.unit.relativePath?.startsWith("src/newTree/")), false);

    // Removing the final import must remove the package unit and its FTS row.
    writeFileSyncEnsure(path.join(projectRoot, "src/packageUser.ts"), "export const padded = 'x';\n");
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "change", path: "src/packageUser.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    const pkgAfterRemoval = await svc.searchProjectKnowledge("left-pad", {
      unitTypes: ["external_package"],
    });
    assert.equal(pkgAfterRemoval.candidates.some((c) => c.unit.entityId === "left-pad"), false);

    writeFileSyncEnsure(
      path.join(projectRoot, "src/packageUser.ts"),
      "import leftPad from 'left-pad'; export const padded = leftPad('x', 2);\n"
    );
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "change", path: "src/packageUser.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    const pkgRestored = await svc.searchProjectKnowledge("left-pad", {
      unitTypes: ["external_package"],
    });
    assert.ok(pkgRestored.candidates.some((c) => c.unit.entityId === "left-pad"));
    await handle.close();
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testKnowledgeReverseImporterCursor() {
  const tmp = makeTempDir("reverse-importers");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "k-reverse", dependencies: { "left-pad": "^1.3.0" } })
  );
  writeFileSyncEnsure(path.join(projectRoot, "src/shared.ts"), "export const sharedValue = 1;\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/bulk.ts"),
    [
      ...Array.from({ length: 220 }, () => "import 'left-pad';"),
      ...Array.from({ length: 275 }, (_, index) => `export const bulkSymbol${index} = ${index};`),
    ].join("\n")
  );
  for (let index = 0; index < 401; index++) {
    writeFileSyncEnsure(
      path.join(projectRoot, `src/importers/i${String(index).padStart(3, "0")}.ts`),
      `import { sharedValue } from '../shared'; export const value${index} = sharedValue + ${index};\n`
    );
  }

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 60000);
    const tailFile = await core.getFileByPath(handle.canonicalRoot, "src/importers/i400.ts");
    assert.ok(tailFile);
    const unitId = `ku:file:${tailFile.fileId}`;
    const before = await core.getKnowledgeUnit(handle.canonicalRoot, unitId);
    assert.ok(before);
    const bulkFile = await core.getFileByPath(handle.canonicalRoot, "src/bulk.ts");
    const bulkUnit = await core.getKnowledgeUnit(handle.canonicalRoot, `ku:file:${bulkFile.fileId}`);
    const bulkMeta = JSON.parse(bulkUnit.metadataJson);
    assert.equal(bulkMeta.symbolCount, 275, "symbol pagination lost records beyond 250");
    assert.equal(bulkMeta.exportCount, 275, "export pagination lost records beyond 150");
    assert.equal(bulkMeta.dependencyCount, 220, "dependency pagination lost records beyond 200");
    const importersDir = await core.getFileByPath(handle.canonicalRoot, "src/importers");
    const directoryUnit = (
      await core.getKnowledgeUnitsByEntity(handle.canonicalRoot, "directory", "src/importers")
    )[0];
    const directoryMeta = JSON.parse(directoryUnit.metadataJson);
    assert.equal(directoryMeta.childFileCount, 401);
    assert.equal(directoryMeta.childSampleTruncated, true);
    assert.ok(importersDir);
    const indexedProjectId = controller.pipelineManager.getProjectPipelineStatus(
      handle.canonicalRoot
    ).projectId;
    const overview = (
      await core.getKnowledgeUnitsByEntity(handle.canonicalRoot, "project", indexedProjectId)
    )[0];
    const overviewMeta = JSON.parse(overview.metadataJson);
    assert.ok(overviewMeta.languages.some((entry) => /^TypeScript\(40[3-9]\)$/.test(entry)));

    fs.unlinkSync(path.join(projectRoot, "src/shared.ts"));
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "unlink", path: "src/shared.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    const removed = await core.getKnowledgeUnit(handle.canonicalRoot, unitId);
    assert.ok(removed.updatedAtMs > before.updatedAtMs, "importer 401 was not rebuilt after deletion");

    writeFileSyncEnsure(path.join(projectRoot, "src/shared.ts"), "export const sharedValue = 2;\n");
    await dispatchChangeAndWait(
      controller,
      handle.canonicalRoot,
      [{ kind: "add", path: "src/shared.ts", isDir: false }],
      KNOWLEDGE_INDEX_STAGE_ID
    );
    const restored = await core.getKnowledgeUnit(handle.canonicalRoot, unitId);
    assert.ok(restored.updatedAtMs > removed.updatedAtMs, "importer 401 was not rebuilt after restore");
    await handle.close();
  } finally {
    await controller.shutdown();
    rmSafe(tmp);
  }
}

async function testTwoLayerAdaptiveBudgetAndHubPolicy() {
  const tmp = makeTempDir("twolayer");
  const projectRoot = path.join(tmp, "repo");
  const dataDir = path.join(tmp, "appdata");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const bodyLines = Array.from({ length: 16 }, (_, i) => `  const step${i} = payload.amount + ${i};`).join("\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "src/domain/invoiceProcessor.ts"),
    `import { postInvoice } from "../api/invoiceApi";
export async function processInvoicePayment(payload: { amount: number }) {
${bodyLines}
  return await postInvoice({ total: payload.amount });
}
`
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/api/invoiceApi.ts"),
    `export async function postInvoice(body: { total: number }) { return { ok: true, ...body }; }\n`
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/screens/CheckoutScreen.tsx"),
    `import { processInvoicePayment } from "../domain/invoiceProcessor";
export async function handlePayClick(amount: number) {
  return await processInvoicePayment({ amount });
}
`
  );

  const controller = new ProjectLifecycleController();
  try {
    const handle = await controller.openProject(projectRoot, undefined, { dataDir });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot, 20000);
    const svc = controller.getKnowledgeService(projectRoot);

    // 1. Default flags OFF -> graphEvidence omitted cleanly
    delete process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH;
    delete process.env.CODETRAXIS_EXP_HUB_POLICY;
    const defPack = await svc.buildProjectContext("processInvoicePayment", { maxTokens: 2000 });
    assert.equal(defPack.graphEvidence, undefined);

    // 2. Two-Layer ON + tight budget protects sole primary implementation excerpt and obeys strict maxTokens
    process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH = "1";
    process.env.CODETRAXIS_EXP_HUB_POLICY = "1";
    svc.clearCaches();
    const tightPack = await svc.buildProjectContext("processInvoicePayment", { maxTokens: 650 });
    assert.ok(tightPack.excerpts.some((e) => e.text.includes("processInvoicePayment")));
    assert.ok(tightPack.tokenBreakdown.totalEstimatedTokens <= 650);

    // 3. Normal budget with configurable maxGraphTokens keeps source excerpts first and adds GraphEvidence within remaining budget
    svc.clearCaches();
    const normalPack = await svc.buildProjectContext("processInvoicePayment postInvoice", {
      maxTokens: 2000,
      maxGraphTokens: 260,
    });
    assert.ok((normalPack.graphEvidence || []).length >= 1);
    assert.ok(normalPack.tokenBreakdown.graphEvidenceTokens <= 260);
    assert.ok(normalPack.tokenBreakdown.totalEstimatedTokens <= 2000);
    assert.deepEqual(
      normalPack.relevantFiles.map((f) => f.relativePath),
      defPack.relevantFiles.map((f) => f.relativePath)
    );
  } finally {
    delete process.env.CODETRAXIS_EXP_TWO_LAYER_GRAPH;
    delete process.env.CODETRAXIS_EXP_HUB_POLICY;
    await controller.shutdown();
    rmSafe(tmp);
  }
}

(async () => {
  await testUnitsSearchAndContextAssembly();
  console.log("PASS testUnitsSearchAndContextAssembly");
  await testIncrementalKnowledgeInvalidation();
  console.log("PASS testIncrementalKnowledgeInvalidation");
  await testKnowledgeCompletenessRegressions();
  console.log("PASS testKnowledgeCompletenessRegressions");
  await testKnowledgeReverseImporterCursor();
  console.log("PASS testKnowledgeReverseImporterCursor");
  await testTwoLayerAdaptiveBudgetAndHubPolicy();
  console.log("PASS testTwoLayerAdaptiveBudgetAndHubPolicy");
  console.log("ALL Phase 7 AI Knowledge Layer tests PASSED");
})().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
