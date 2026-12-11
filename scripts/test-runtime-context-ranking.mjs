/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const debugHub = require(path.join(ROOT, "server/dist/utils/agent/debugHub.js"));
const {
  selectTaskAwareRuntimeEvidence,
} = require(path.join(ROOT, "server/dist/skills/runtimeContextSelector.js"));

const staticPack = {
  estimatedTokenCount: 400,
  relevantFiles: [{ relativePath: "src/axios/services/startServices.ts" }],
  units: [
    {
      unitType: "symbol",
      title: "getVersion",
      relativePath: "src/axios/services/startServices.ts",
    },
  ],
};

function event(id, url, status, timestamp, callSiteStack) {
  return {
    id,
    type: "network",
    transport: "xhr",
    method: "GET",
    url,
    status,
    httpStatus: status,
    state: "success",
    transportState: "success",
    httpOutcome: status >= 400 ? "failure" : "success",
    timestamp,
    ...(callSiteStack ? { callSiteStack } : {}),
  };
}

function select(projectId, query, events) {
  debugHub.clearProjectRuntimeRetention([projectId]);
  for (const item of events) debugHub.upsertRetainedEvent(projectId, item);
  const diagnostics = [];
  const section = selectTaskAwareRuntimeEvidence({
    runtimeIds: [projectId],
    query,
    staticPack,
    maxTokens: 4000,
    preferCorrelatable: true,
    rankingDiagnostics: diagnostics,
  });
  return { section, diagnostics };
}

const stack = "Error\n    at getVersion (http://127.0.0.1:8081/index.bundle?platform=ios:20:4)";

console.log("1. Exact endpoint outranks a generic auth 500...");
const primary = select(
  "ranking_exact",
  "Find the source function responsible for GET /api/auth/version/ and report runtime evidence",
  [
    event("generic_auth_500", "https://api.example.test/api/auth/login/", 500, 2000),
    event("exact_version_200", "https://api.example.test/api/auth/version/", 200, 1000, stack),
  ]
);
assert.equal(primary.section.items[0].eventId, "exact_version_200");
const primaryById = new Map(primary.diagnostics.map((item) => [item.eventId, item]));
assert.ok(primaryById.get("exact_version_200").legacyScore < primaryById.get("generic_auth_500").legacyScore);
assert.ok(primaryById.get("exact_version_200").score > primaryById.get("generic_auth_500").score);
assert.equal(primaryById.get("exact_version_200").exactEndpointMatch, true);
assert.equal(primaryById.get("generic_auth_500").exactEndpointMatch, false);

console.log("2. Exact endpoint remains first without a call-site stack...");
const missingStack = select(
  "ranking_missing_stack",
  "Find GET /api/auth/version/ source and runtime evidence",
  [
    event("generic_auth_500", "https://api.example.test/api/auth/login/", 500, 2000),
    event("exact_version_200_no_stack", "https://api.example.test/api/auth/version/", 200, 1000),
  ]
);
assert.equal(missingStack.section.items[0].eventId, "exact_version_200_no_stack");
assert.equal(
  missingStack.diagnostics.find((item) => item.eventId === "exact_version_200_no_stack").hasCallSiteStack,
  false
);

console.log("3. Query values are ignored; similar endpoint paths are not exact...");
const normalized = select(
  "ranking_normalized",
  "Trace GET /api/auth/version/?locale=en",
  [
    event("similar_version_history", "https://api.example.test/api/auth/version-history/", 500, 3000, stack),
    event("exact_with_other_query", "https://api.example.test/api/auth/version/?client=ios", 200, 1000, stack),
  ]
);
assert.equal(normalized.section.items[0].eventId, "exact_with_other_query");
assert.equal(
  normalized.diagnostics.find((item) => item.eventId === "similar_version_history").exactEndpointMatch,
  false
);
assert.equal(
  normalized.diagnostics.find((item) => item.eventId === "exact_with_other_query").exactEndpointMatch,
  true
);

console.log("4. Explicit failure intent preserves failed-request priority...");
const failureFocused = select(
  "ranking_failure",
  "Investigate failed GET /api/auth/version/ HTTP 500",
  [
    event("generic_auth_500", "https://api.example.test/api/auth/login/", 500, 3000),
    event("exact_version_200", "https://api.example.test/api/auth/version/", 200, 2000, stack),
    event("exact_version_500", "https://api.example.test/api/auth/version/", 500, 1000, stack),
  ]
);
assert.equal(failureFocused.section.items[0].eventId, "exact_version_500");
assert.ok(
  failureFocused.diagnostics
    .filter((item) => item.isFailure)
    .every((item) => item.explicitFailureIntent)
);

console.log("5. Exact endpoint beyond the generic retained-event cap is still retrieved...");
const noisyEvents = Array.from({ length: 120 }, (_, index) =>
  event(
    `unrelated_${index}`,
    `https://api.example.test/api/calendar/item-${index}/`,
    200,
    10_000 + index
  )
);
noisyEvents.push(
  event("exact_beyond_100", "https://api.example.test/api/auth/version/", 200, 1, stack)
);
const beyondCap = select(
  "ranking_beyond_cap",
  "Find the source function responsible for GET /api/auth/version/ and report runtime evidence",
  noisyEvents
);
assert.equal(beyondCap.section.items[0].eventId, "exact_beyond_100");
assert.equal(beyondCap.section.sourceQueryTruncation.sources[0].truncated, true);
assert.equal(beyondCap.section.sourceQueryTruncation.omittedBeforeRanking, 20);

console.log(
  JSON.stringify(
    {
      competingScores: {
        genericAuth500: primaryById.get("generic_auth_500"),
        exactVersion200: primaryById.get("exact_version_200"),
      },
      selectedEvent: primary.section.items[0].eventId,
    },
    null,
    2
  )
);
console.log("ALL RUNTIME CONTEXT RANKING REGRESSIONS PASSED!");
