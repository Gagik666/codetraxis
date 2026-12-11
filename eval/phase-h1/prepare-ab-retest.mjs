#!/usr/bin/env node
"use strict";

/**
 * CodeTraxis — Phase H.1 Real-Agent A/B Retest Preparation & Dry-Run Verifier
 *
 * Prepares an isolated A/B retest bundle (Skill v4.4.0, trace proxy config, and
 * experiment manifest) WITHOUT modifying production services, production indexes,
 * registered projects, or launching any paid model inference.
 *
 * Usage:
 *   node eval/phase-h1/prepare-ab-retest.mjs --self-test
 *   node eval/phase-h1/prepare-ab-retest.mjs \
 *     --dist /tmp/ct-h1-builds/all \
 *     --project-id <id> \
 *     --upstream-port 3444 \
 *     --proxy-port 3445 \
 *     --out-dir /tmp/ct-h1-ab-bundle
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createTraceProxy, redactText } from "./trace-proxy.mjs";

const require = createRequire(import.meta.url);

async function runSelfTest(distDir) {
  // 1. Verify Skill v4.4.0 template generation from isolated dist without touching production dirs
  const skills = require(path.join(distDir, "skills"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-h1-ab-selftest-"));
  try {
    const skillDir = path.join(tmp, "codetraxis");
    skills.generateSkillBundle({
      outputDir: skillDir,
      projectId: "ab_test_project",
      connectionPort: 3445,
      localNavigation: true,
    });
    const skillMd = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    const restMd = fs.readFileSync(path.join(skillDir, "references/rest-api.md"), "utf8");
    const meta = JSON.parse(fs.readFileSync(path.join(skillDir, "metadata.json"), "utf8"));
    assert.equal(meta.skillVersion, "4.4.0");
    assert.match(skillMd, /Use ContextPack for workflows/);
    assert.match(restMd, /POST \/context\/continue/);
    assert.match(restMd, /nextCursor/);

    // 2. Verify secret & path redaction logic (pure unit check, works even in strict no-loopback sandbox)
    const sample = `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijkl.mnopqrstuvwx path=${os.homedir()}/secret.ts apiKey="sk-1234567890abcdef"`;
    const redacted = redactText(sample);
    assert.ok(!redacted.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT must be redacted");
    assert.ok(!redacted.includes("sk-1234567890abcdef"), "API key must be redacted");
    assert.ok(!redacted.includes(os.homedir()), "Home directory path must be redacted");

    // 3. Optional live loopback proxy verification (gracefully reports sandbox-blocked if EPERM)
    let loopbackVerified = false;
    let upstream = null;
    let proxy = null;
    try {
      upstream = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          apiVersion: 1,
          contextPack: {
            continuation: { cursor: "00000000-0000-0000-0000-000000000001.0" },
            note: `home=${os.homedir()} token="secret_value_12345"`,
          },
        }));
      });
      await new Promise((resolve, reject) => {
        upstream.once("error", reject);
        upstream.listen(0, "127.0.0.1", resolve);
      });
      const upPort = upstream.address().port;
      const traceDir = path.join(tmp, "traces");
      proxy = createTraceProxy({ upstreamPort: upPort, listenPort: 0, outDir: traceDir });
      const { port: proxyPort, tracePath, summaryPath } = await proxy.start();
      const resp = await fetch(`http://127.0.0.1:${proxyPort}/api/navigation/v1/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer super_secret_token_999999" },
        body: JSON.stringify({ projectId: "ab_test_project", query: "trace workflow" }),
      });
      assert.equal(resp.status, 200);
      await resp.json();
      await proxy.stop();
      proxy = null;
      await new Promise((r) => upstream.close(r));
      upstream = null;

      const line = fs.readFileSync(tracePath, "utf8").trim();
      const rec = JSON.parse(line);
      assert.equal(rec.requestHeaders.authorization, "[REDACTED]");
      assert.ok(!line.includes("super_secret_token_999999"));
      assert.ok(!line.includes("secret_value_12345"));
      assert.ok(!line.includes(os.homedir()));
      assert.equal(rec.continuationCursorReturned, true);
      const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
      assert.equal(summary.totalRequests, 1);
      assert.equal(summary.contextViews.contextPack, 1);
      assert.equal(summary.responsesWithContinuationCursor, 1);
      loopbackVerified = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.cause?.code !== "EPERM") throw err;
    } finally {
      if (proxy) await proxy.stop().catch(() => {});
      if (upstream && upstream.listening) await new Promise((r) => upstream.close(r));
    }

    console.log(JSON.stringify({
      selfTest: "PASS",
      skillVersion: meta.skillVersion,
      redactionVerified: true,
      loopbackProxyVerified: loopbackVerified,
      paidInferenceLaunched: false,
    }, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function prepareBundle({ distDir, projectId, upstreamPort, proxyPort, outDir }) {
  const skills = require(path.join(distDir, "skills"));
  fs.mkdirSync(outDir, { recursive: true });
  const skillDir = path.join(outDir, "skill", "codetraxis");
  skills.generateSkillBundle({
    outputDir: skillDir,
    projectId,
    connectionPort: proxyPort,
    localNavigation: true,
  });

  const manifest = {
    phase: "H.1",
    preparedAt: new Date().toISOString(),
    paidInferenceLaunched: false,
    isolatedServerDist: distDir,
    projectId,
    upstreamPort,
    proxyPort,
    traceDir: path.join(outDir, "traces"),
    arms: {
      armA_control: {
        description: "Baseline control arm (either native-only without Skill OR frozen Phase F dist /tmp/codetraxis-F02.QVVSoQ/server/dist)",
        expectedSkillVersion: "4.3.0 (or disabled)",
      },
      armB_candidate: {
        description: "Isolated Phase H.1 dist with M1 (imported member resolution), M2 (bounded diversity + ranking), M3 (Axios semantic evidence), M4 (Skill v4.4.0 + continuation docs)",
        serverDist: distDir,
        skillDir,
        expectedSkillVersion: "4.4.0",
      },
    },
    tasks: [
      {
        id: "halper_appointment_history",
        prompt: "Trace how client appointment history is loaded from the UI screen through Redux, service call, HTTP transport/interceptors, and rendered, including any 401 refresh-and-retry behavior.",
      },
      {
        id: "independent_cross_cutting_flow",
        prompt: "Trace how an authenticated API request in an independent feature module executes from UI trigger through state/service layer to Axios transport interceptors and error handling.",
      },
    ],
    commands: {
      startTraceProxy: `node eval/phase-h1/trace-proxy.mjs --upstream-port ${upstreamPort} --listen-port ${proxyPort} --out-dir ${path.join(outDir, "traces")}`,
    },
  };
  fs.writeFileSync(path.join(outDir, "ab-retest-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ status: "prepared", outDir, manifestPath: path.join(outDir, "ab-retest-manifest.json"), skillDir }, null, 2));
}

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const distDir = path.resolve(getArg("--dist", "/tmp/ct-h1-builds/all"));

if (args.includes("--self-test")) {
  runSelfTest(distDir).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  prepareBundle({
    distDir,
    projectId: getArg("--project-id", "proj_ab_retest"),
    upstreamPort: Number(getArg("--upstream-port", "3444")),
    proxyPort: Number(getArg("--proxy-port", "3445")),
    outDir: path.resolve(getArg("--out-dir", path.join(os.tmpdir(), "ct-h1-ab-bundle"))),
  });
}
