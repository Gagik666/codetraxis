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

async function testUnitsSearchAndContextAssembly() {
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
    assert.equal(pack1.tokenEstimator.name, "heuristic_chars_div_4");
    assert.equal(pack1.tokenEstimator.isExact, false);
    assert.ok(pack1.units.some((u) => u.title === "verifyJwtToken"));
    assert.ok(pack1.excerpts.some((e) => e.relativePath === "src/auth/jwtService.ts"));
    assert.ok(pack1.citations.length > 0);
    assert.ok(pack1.relationships.length > 0);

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
    await waitFor(async () => {
      const k = await svc.searchProjectKnowledge("quantumWidgetController");
      return k.candidates.some((c) => c.unit.unitType === "documentation");
    });
    const alphaStillThere = await svc.searchProjectKnowledge("alphaNew");
    assert.ok(alphaStillThere.candidates.some((c) => c.unit.title === "alphaNew"));

    // 3. Delete src/alpha.ts -> cascades knowledge units cleanly
    fs.unlinkSync(path.join(projectRoot, "src/alpha.ts"));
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
  await testTwoLayerAdaptiveBudgetAndHubPolicy();
  console.log("PASS testTwoLayerAdaptiveBudgetAndHubPolicy");
  console.log("ALL Phase 7 AI Knowledge Layer tests PASSED");
})().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
