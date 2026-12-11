#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createTaskPlan } = require("../server/dist/utils/indexer/knowledge/taskPlanner");
const { ProjectLifecycleController } = require("../server/dist/utils/indexer/projectLifecycle");
const core = require("../server/dist/native/codetraxisCore");

async function main() {
  // 1. Unit tests for deterministic task decomposition
  const nlPlanA = createTaskPlan({
    query: "Trace login authentication from UI submission through service call, token persistence, and profile status update",
  });
  const nlPlanB = createTaskPlan({
    query: "Trace login authentication from UI submission through service call, token persistence, and profile status update",
  });
  assert.deepEqual(nlPlanA, nlPlanB, "Task decomposition must be strictly deterministic");
  assert.equal(nlPlanA.decomposition.isNaturalLanguageTask, true);
  assert(nlPlanA.decomposition.operations.includes("login"), "Expected login operation");
  assert(nlPlanA.decomposition.roles.includes("ui"), "Expected ui role");
  assert(nlPlanA.decomposition.roles.includes("service"), "Expected service role");
  assert(nlPlanA.decomposition.roles.includes("persistence"), "Expected persistence role");
  assert(nlPlanA.decomposition.roles.includes("state"), "Expected state role");
  assert(nlPlanA.decomposition.relationships.includes("flow_trace"), "Expected flow_trace relationship");
  assert(
    !nlPlanA.decomposition.exactLookupTerms.includes("from") &&
      !nlPlanA.decomposition.exactLookupTerms.includes("service") &&
      !nlPlanA.decomposition.exactLookupTerms.includes("status"),
    "Generic prose/programming words must not enter exactLookupTerms in NL tasks"
  );

  // Exact lookup must preserve single-token and numeric queries
  const exactNumericPlan = createTaskPlan({ query: "401" });
  assert.equal(exactNumericPlan.decomposition.isNaturalLanguageTask, false);
  assert(exactNumericPlan.decomposition.exactLookupTerms.includes("401"));

  const nl401Plan = createTaskPlan({
    query: "Trace 401 unauthorized response token refresh retry flow in HTTP interceptor",
  });
  assert.equal(nl401Plan.decomposition.isNaturalLanguageTask, true);
  assert(!nl401Plan.decomposition.exactLookupTerms.includes("401"), "401 must not be an exact symbol lookup term in NL task");
  assert(nl401Plan.decomposition.literals.includes("401"), "401 should be preserved in literal lane for HTTP/error context");

  // 2. End-to-end isolated fixture: multi-stage workflow vs noisy generic/numeric distractors
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codetraxis-phase10b-"));
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(project, "src", "screens"), { recursive: true });
  fs.mkdirSync(path.join(project, "src", "services"), { recursive: true });
  fs.mkdirSync(path.join(project, "src", "store"), { recursive: true });
  fs.mkdirSync(path.join(project, "src", "noise"), { recursive: true });

  // Target workflow chain (independent non-Halper domain: invoice approval + session auth)
  fs.writeFileSync(
    path.join(project, "src", "screens", "SignInForm.tsx"),
    `import { submitSignIn } from "../services/authClient";
import { saveSessionToken } from "../store/sessionStorage";
import { setAccountProfile } from "../store/accountSlice";

export async function SignInForm(email: string, password: string) {
  const res = await submitSignIn(email, password);
  await saveSessionToken(res.accessToken);
  setAccountProfile(res.profileStatus);
}
`
  );
  fs.writeFileSync(
    path.join(project, "src", "services", "authClient.ts"),
    `export const AUTH_LOGIN_ENDPOINT = "/api/v2/auth/login";
export async function submitSignIn(email: string, password: string) {
  return { accessToken: "tok", profileStatus: "active", endpoint: AUTH_LOGIN_ENDPOINT, email, password };
}
`
  );
  fs.writeFileSync(
    path.join(project, "src", "store", "sessionStorage.ts"),
    `let cachedToken: string | null = null;
export async function saveSessionToken(accessToken: string) {
  cachedToken = accessToken;
  return cachedToken;
}
`
  );
  fs.writeFileSync(
    path.join(project, "src", "store", "accountSlice.ts"),
    `export let accountProfileStatus = "idle";
export function setAccountProfile(nextStatus: string) {
  accountProfileStatus = nextStatus;
}
`
  );

  // Distractors with generic symbol names (`from`, `service`, `token`, `status`) and numeric-like constants
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(
      path.join(project, "src", "noise", `DistractorScreen${i}.tsx`),
      `export const from = "noise_${i}";
export const service = "generic_service_${i}";
export const token = "generic_token_${i}";
export const status = "generic_status_${i}";
export const codes = { 401: "noise_401_${i}" };
export function renderDistractor${i}(from: string, service: string, status: string, token: string) {
  return [from, service, status, token].join(":");
}
`
    );
  }

  // Exact numeric-named symbol for exact-lookup preservation test
  fs.writeFileSync(
    path.join(project, "src", "services", "httpInterceptor.ts"),
    `export const HTTP_UNAUTHORIZED_CODE = 401;
export function handleUnauthorizedRefresh(statusCode: number) {
  if (statusCode === 401) {
    return "refresh_session_token";
  }
  return "pass";
}
`
  );

  const controller = new ProjectLifecycleController({ dataDir, watch: false });
  try {
    const handle = await controller.openProject(project, undefined, { dataDir, watch: false });
    await handle.startupPromise;
    await controller.pipelineManager.waitForProjectIdle(handle.canonicalRoot);
    const svc = controller.getKnowledgeService(handle.canonicalRoot);

    // 2a. Multi-stage natural-language workflow query
    const loginPack = await svc.buildProjectContext(
      "Trace login authentication from UI submission through service call, token persistence, and profile status update",
      { maxTokens: 2500 }
    );
    const topFiles = (loginPack.relevantFiles || []).map((f) => f.relativePath);
    assert(topFiles.includes("src/screens/SignInForm.tsx"), `Expected SignInForm.tsx in top files, got: ${JSON.stringify(topFiles)}`);
    assert(topFiles.includes("src/services/authClient.ts"), `Expected authClient.ts in top files, got: ${JSON.stringify(topFiles)}`);
    assert(topFiles.includes("src/store/sessionStorage.ts"), `Expected sessionStorage.ts in top files, got: ${JSON.stringify(topFiles)}`);

    // Generic symbols like `from` or `service` must NOT outrank actual workflow symbols
    const topSymbols = (loginPack.units || [])
      .filter((u) => u.entityType === "symbol")
      .slice(0, 3)
      .map((u) => u.title);
    assert(!topSymbols.includes("from"), `Generic symbol 'from' must not be top symbol: ${JSON.stringify(topSymbols)}`);
    assert(!topSymbols.includes("service"), `Generic symbol 'service' must not be top symbol: ${JSON.stringify(topSymbols)}`);

    // Multi-lane provenance must be preserved on candidates
    const searchRes = await svc.searchProjectKnowledge(
      "Trace login authentication from UI submission through service call, token persistence, and profile status update",
      { limit: 30 }
    );
    assert(
      searchRes.candidates.some((c) => c.relevanceReasons.some((r) => r.startsWith("lane:"))),
      "Expected lane provenance in candidate relevanceReasons"
    );

    // 2b. Exact lookup for a generic symbol name MUST still work without NL downweighting
    const exactLookup = await svc.searchProjectKnowledge("service", { unitTypes: ["symbol"], limit: 10 });
    assert(
      exactLookup.candidates.some(
        (c) =>
          c.unit.unitType === "symbol" &&
          c.unit.title === "service" &&
          c.relevanceReasons.includes("exact_symbol_name") &&
          !c.relevanceReasons.includes("generic_symbol_downweight")
      ),
      "Exact single-token lookup for 'service' must retain exact_symbol_name priority without NL downweight"
    );

    const exactIdentifierLookup = await svc.searchProjectKnowledge("submitSignIn", { limit: 10 });
    assert(
      exactIdentifierLookup.candidates[0]?.unit.title === "submitSignIn" &&
        exactIdentifierLookup.candidates[0]?.relevanceReasons.includes("exact_symbol_name"),
      "Exact identifier lookup for 'submitSignIn' must rank first with exact_symbol_name"
    );

    // 2c. Unresolved semantics must be explicitly reported when a concept has no match
    const unresolvedPack = await svc.buildProjectContext(
      "Trace quantum telemetry calibration through hyperdrive thruster controller",
      { maxTokens: 2000 }
    );
    const unresolved = unresolvedPack.taskPlanExecution?.unresolvedSemantics || [];
    assert(
      unresolved.some((u) => u.startsWith("unresolved_concept:")),
      `Expected unresolved_concept diagnostics, got: ${JSON.stringify(unresolved)}`
    );

    console.log("Phase 10B Retrieval Correctness regression: PASS");
  } finally {
    await controller.shutdown().catch(() => {});
    await core.closeAllProjectStorages().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
