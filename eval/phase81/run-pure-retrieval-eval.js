#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Pure-Retrieval Evaluation Runner (No LLM) + Dual Ripgrep Baselines.
 * Evaluates authenticated CodeTraxis REST requests against dev/holdout splits and compares
 * against two ripgrep baselines:
 *   1. task_wording_rg        — regex derived strictly from task.prompt wording (no ground-truth names)
 *   2. oracle_rg_upper_bound  — curated ground-truth regex per task (explicit upper bound)
 *
 * Scoring policy when relevantFiles is empty (`[]`):
 *   - filePrecision = 0, fileRecall = 0 (NOT excluded from means; counted as 0.0)
 *   - emptyRelevantFilesTasks increments for audit visibility.
 */

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PROMPT_FILLER_WORDS = new Set([
  "a", "across", "active", "an", "and", "all", "are", "as", "at", "be", "blocks", "button",
  "by", "call", "calls", "clip", "component", "components", "concurrent", "conflating",
  "consuming", "consumers", "definition", "direct", "does", "during", "empty", "endpoint",
  "endpoints", "errors", "fails", "field", "find", "flow", "for", "from", "handle",
  "has", "hierarchy", "how", "immediately", "in", "initialization", "into", "is", "it",
  "loading", "marking", "message", "messages", "navigation", "no", "not", "of", "on",
  "opens", "or", "origin", "parsed", "query", "react", "read", "reducer", "redux",
  "related", "renewing", "responses", "route", "screen", "screens", "selectors", "send",
  "sending", "service", "setting", "shows", "startup", "state", "status", "tapping",
  "that", "the", "this", "through", "thunk", "thunks", "to", "trace", "ui", "unlock",
  "unrelated", "update", "updaters", "updates", "user", "via", "was", "what", "when",
  "where", "which", "who", "why", "with", "without", "yes",
]);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args[k] = v;
    }
  }
  return args;
}

function normalizeRel(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function mean(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4));
}

function approxTokensFromBytes(bytes) {
  return bytes > 0 ? Math.max(1, Math.ceil(bytes / 4)) : 0;
}

function escapeRegexLiteral(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Derives a ripgrep regex strictly from task.prompt words without any access
 * to expectedFiles / expectedSymbols / grepPattern.
 */
function buildTaskWordingRegex(prompt) {
  const tokens = String(prompt || "")
    .replace(/[^A-Za-z0-9_/-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !PROMPT_FILLER_WORDS.has(t.toLowerCase()));
  const unique = Array.from(new Set(tokens)).slice(0, 8);
  if (unique.length === 0) return escapeRegexLiteral(String(prompt || "").trim());
  return unique.map(escapeRegexLiteral).join("|");
}

async function requestEvidence(base, token, route, body) {
  const t0 = performance.now();
  const res = await fetch(base + route, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  const bytes = Buffer.byteLength(raw);
  return { ok: res.ok, status: res.status, bytes, tokens: approxTokensFromBytes(bytes),
    latencyMs: Number((performance.now() - t0).toFixed(2)), parsed: JSON.parse(raw) };
}

function detectRipgrepBinary() {
  for (const cand of ["rg", "/opt/homebrew/bin/rg", "/usr/local/bin/rg"]) {
    const probe = spawnSync(cand, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return { bin: cand, version: (probe.stdout || "").split("\n")[0].trim() };
    }
  }
  return null;
}

function runRipgrepBaseline(rgInfo, projectRoot, pattern, ignoreCase = false) {
  const searchDir = fs.existsSync(path.join(projectRoot, "src")) ? "src" : ".";
  const t0 = performance.now();
  let res;
  let toolUsed;
  if (rgInfo?.bin) {
    toolUsed = "ripgrep";
    const rgArgs = ["-n", "--no-heading", "--color=never"];
    if (ignoreCase) rgArgs.push("-i");
    rgArgs.push("-e", pattern, searchDir);
    res = spawnSync(rgInfo.bin, rgArgs, {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } else {
    toolUsed = "posix_grep_fallback";
    const grepFlags = ignoreCase ? "-rnEi" : "-rnE";
    res = spawnSync(
      "/usr/bin/grep",
      [
        grepFlags,
        "--exclude-dir=node_modules",
        "--exclude-dir=.git",
        "--exclude-dir=.agents",
        "--exclude-dir=ios",
        "--exclude-dir=android",
        pattern,
        searchDir,
      ],
      {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
  }
  const latencyMs = Number((performance.now() - t0).toFixed(2));
  const stdout = res.stdout || "";
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const files = new Set();
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx > 0) files.add(normalizeRel(line.slice(0, idx)));
  }
  const bytes = Buffer.byteLength(stdout, "utf8");
  const linesByFile = new Map();
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const f = normalizeRel(line.slice(0, idx));
      if (!linesByFile.has(f)) linesByFile.set(f, []);
      linesByFile.get(f).push(line);
    }
  }
  // Top-8 files ranked by match count DESC then path ASC, output capped to ~2000 tokens (8000 bytes)
  const rankedFiles = Array.from(linesByFile.entries())
    .sort((a, b) => (b[1].length - a[1].length) || a[0].localeCompare(b[0]))
    .slice(0, 8);
  const top8Files = rankedFiles.map(([f]) => f);
  let top8Bytes = 0;
  let top8Lines = 0;
  for (const [, fLines] of rankedFiles) {
    for (const l of fLines) {
      const lBytes = Buffer.byteLength(l, "utf8") + 1;
      if (top8Bytes + lBytes > 8000 && top8Lines > 0) break;
      top8Bytes += lBytes;
      top8Lines++;
    }
    if (top8Bytes >= 8000) break;
  }

  return {
    toolUsed,
    ok: res.status === 0 || res.status === 1,
    pattern,
    latencyMs,
    returnedItems: lines.length,
    matchedFilesCount: files.size,
    tokens: approxTokensFromBytes(bytes),
    files: Array.from(files),
    top8: {
      files: top8Files,
      returnedItems: top8Lines,
      tokens: approxTokensFromBytes(top8Bytes),
      latencyMs,
    },
  };
}

function scoreSets(retrievedArr, expectedArr) {
  const retrieved = new Set((retrievedArr || []).map(normalizeRel).filter(Boolean));
  const expected = new Set((expectedArr || []).map(normalizeRel).filter(Boolean));
  let matched = 0;
  for (const x of retrieved) {
    if (expected.has(x)) matched++;
  }
  // Empty retrieved set explicitly scores 0 (not excluded from averages)
  const precision = retrieved.size > 0 ? Number((matched / retrieved.size).toFixed(4)) : 0;
  const recall = expected.size > 0 ? Number((matched / expected.size).toFixed(4)) : 1;
  return { matched, retrievedCount: retrieved.size, expectedCount: expected.size, precision, recall };
}

function scoreRankedTop8(retrievedOrderedArr, expectedArr) {
  const seen = new Set();
  const deduped = [];
  for (const item of retrievedOrderedArr || []) {
    const clean = normalizeRel(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    deduped.push(clean);
  }
  const top8 = deduped.slice(0, 8);
  const expected = new Set((expectedArr || []).map(normalizeRel).filter(Boolean));

  let firstCorrectRank = null;
  let dcg = 0;
  for (let i = 0; i < top8.length; i++) {
    if (expected.has(top8[i])) {
      if (firstCorrectRank === null) firstCorrectRank = i + 1;
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealHits = Math.min(expected.size, 8);
  let idcg = 0;
  for (let i = 0; i < idealHits; i++) {
    idcg += 1 / Math.log2(i + 2);
  }
  const ndcg8 = idcg > 0 ? Number((dcg / idcg).toFixed(4)) : 0;
  const mrr = firstCorrectRank !== null ? Number((1 / firstCorrectRank).toFixed(4)) : 0;
  return {
    ndcg8,
    mrr,
    firstCorrectRank,
    returnedFilesCount: deduped.length,
    returnedFiles: top8,
  };
}

function scoreSymbols(retrievedArr, expectedArr) {
  const retrieved = new Set((retrievedArr || []).filter(Boolean));
  const expected = new Set((expectedArr || []).filter(Boolean));
  let matched = 0;
  for (const x of expected) {
    if (retrieved.has(x)) matched++;
  }
  const precision = retrieved.size > 0 ? Number((matched / retrieved.size).toFixed(4)) : 0;
  const recall = expected.size > 0 ? Number((matched / expected.size).toFixed(4)) : 1;
  return { matched, retrievedCount: retrieved.size, expectedCount: expected.size, precision, recall };
}

function summarizeMode(taskRows, key) {
  const rows = taskRows.map((t) => t[key]).filter(Boolean);
  return {
    tasksRun: rows.length,
    meanFilePrecision: mean(rows.map((r) => r.fileScore.precision)),
    meanFileRecall: mean(rows.map((r) => r.fileScore.recall)),
    meanNdcg8: mean(rows.map((r) => r.rankScore?.ndcg8 ?? null)),
    meanMrr: mean(rows.map((r) => r.rankScore?.mrr ?? null)),
    meanReturnedFilesCount: mean(rows.map((r) => r.rankScore?.returnedFilesCount ?? null)),
    meanSymbolPrecision: mean(rows.map((r) => r.symbolScore?.precision ?? null)),
    meanSymbolRecall: mean(rows.map((r) => r.symbolScore?.recall ?? null)),
    meanGraphCallerPrecision: mean(rows.map((r) => r.graphCallerPrecision ?? null)),
    meanReturnedItems: mean(rows.map((r) => r.returnedItems)),
    meanTokens: mean(rows.map((r) => r.tokens)),
    totalTokens: rows.reduce((s, r) => s + (r.tokens || 0), 0),
    meanLatencyMs: mean(rows.map((r) => r.latencyMs)),
    emptyRelevantFilesTasks: rows.filter((r) => r.emptyRelevantFiles === true).length,
  };
}

function summarizeSplit(taskRows) {
  return {
    codetraxis_context: summarizeMode(taskRows, "codetraxis_context"),
    codetraxis_multi: summarizeMode(taskRows, "codetraxis_multi"),
    task_wording_rg: summarizeMode(taskRows, "task_wording_rg"),
    task_wording_rg_top8: summarizeMode(taskRows, "task_wording_rg_top8"),
    oracle_rg_upper_bound: summarizeMode(taskRows, "oracle_rg_upper_bound"),
    oracle_rg_top8: summarizeMode(taskRows, "oracle_rg_top8"),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const specPath = path.resolve(
    args.spec || path.join(__dirname, "halper-tasks-and-ground-truth.json")
  );
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  const projectRoot = path.resolve(args["project-root"] || spec.targetWorkspace);
  const projectId = args["project-id"] || process.env.CODETRAXIS_PROJECT_ID;
  const token = process.env.CODETRAXIS_LOCAL_API_TOKEN;
  const url = new URL(process.env.CODETRAXIS_LOCAL_API_URL || "http://127.0.0.1:3333");
  if (!projectId || !token || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Provide a project ID, a privately injected bearer credential, and a loopback API URL.");
  }
  const base = url.pathname === "/" ? url.origin + "/api/skills/v1" : url.origin + url.pathname.replace(/\/$/, "");
  const request = (route, body) => requestEvidence(base, token, route, { projectId, ...body });
  const rgInfo = detectRipgrepBinary();

  if (!fs.existsSync(projectRoot)) {
    console.error(`Target project root does not exist: ${projectRoot}`);
    process.exit(1);
  }

  const perTask = [];
  for (const task of spec.tasks) {
    // Mode 1: CodeTraxis ContextPack
    const ctxRun = await request("/context", { query: task.prompt, maxTokens: 2000 });
    const ctxData = ctxRun.parsed?.contextPack || {};
    const ctxMeta = ctxRun.parsed?.contextPack || {};
    const ctxRelFiles = (ctxData.relevantFiles || []).map((f) => f.relativePath).filter(Boolean);
    const ctxSymNames = (ctxData.units || []).filter((u) => u.entityType === "symbol").map((s) => s.title).filter(Boolean);
    const ctxExcerptFiles = (ctxData.excerpts || []).map((e) => e.relativePath).filter(Boolean);
    const ctxRelevantOnlyScore = scoreSets(ctxRelFiles, task.expectedFiles);
    const ctxWithSymbolsFiles = Array.from(
      new Set([
        ...ctxRelFiles,
        ...(ctxData.units || []).filter((u) => u.entityType === "symbol").map((s) => s.relativePath).filter(Boolean),
        ...ctxExcerptFiles,
      ])
    );

    const modeContext = {
      ok: ctxRun.ok,
      emptyRelevantFiles: ctxRelFiles.length === 0,
      relevantFilesCount: ctxRelFiles.length,
      fileScore: ctxRelevantOnlyScore,
      rankScore: scoreRankedTop8(ctxRelFiles, task.expectedFiles),
      fileScoreIncludingSymbolPaths: scoreSets(ctxWithSymbolsFiles, task.expectedFiles),
      symbolScore: scoreSymbols(ctxSymNames, task.expectedSymbols),
      returnedItems:
        ctxRelFiles.length +
        ctxSymNames.length +
        (ctxData.graphRelationships || []).length +
        (ctxData.excerpts || []).length,
      contextEstimatedTokens: ctxMeta.estimatedTokenCount ?? ctxRun.tokens,
      tokens: ctxRun.tokens,
      latencyMs: ctxRun.latencyMs,
    };

    // Mode 2: CodeTraxis progressive multi-tool
    let multiTokens = ctxRun.tokens;
    let multiLatency = ctxRun.latencyMs;
    let multiItems = modeContext.returnedItems;
    const multiFiles = new Set(ctxWithSymbolsFiles);
    const multiSyms = new Set(ctxSymNames);
    let graphCallerPrecision = null;
    let graphCallerRecall = null;

    if (task.knowledgeQuery) {
      const kRun = await request("/search", { query: task.knowledgeQuery, limit: 12 });
      multiTokens += kRun.tokens;
      multiLatency += kRun.latencyMs;
      const items = kRun.parsed?.candidates || [];
      multiItems += items.length;
      for (const it of items) {
        if (it.relativePath) multiFiles.add(it.relativePath);
        if (it.unitType === "symbol" && it.title) multiSyms.add(it.title);
      }
    }

    if (task.symbolQuery) {
      const sRun = await request("/symbols/find", { query: task.symbolQuery, limit: 15 });
      multiTokens += sRun.tokens;
      multiLatency += sRun.latencyMs;
      const matches = sRun.parsed?.matches || [];
      multiItems += matches.length;
      for (const m of matches) {
        if (m.relativePath) multiFiles.add(m.relativePath);
        if (m.name) multiSyms.add(m.name);
      }
    }

    if (task.graphTargetSymbol) {
      const gRun = await request("/graph/neighbors", { symbol: task.graphTargetSymbol, direction: "incoming", limit: 25 });
      multiTokens += gRun.tokens;
      multiLatency += gRun.latencyMs;
      const nodes = gRun.parsed?.nodes || [];
      const rootNodeId = gRun.parsed?.rootNodeId;
      multiItems += nodes.length;
      const depFiles = nodes
        .filter((n) => n.nodeType === "file" && n.nodeId !== rootNodeId && n.relativePath)
        .map((n) => normalizeRel(n.relativePath));
      if (Array.isArray(task.expectedDirectCallers) && task.expectedDirectCallers.length > 0) {
        const gScore = scoreSets(depFiles, task.expectedDirectCallers);
        graphCallerPrecision = gScore.precision;
        graphCallerRecall = gScore.recall;
      }
    }

    const modeMulti = {
      ok: ctxRun.ok,
      emptyRelevantFiles: false,
      fileScore: scoreSets(Array.from(multiFiles), task.expectedFiles),
      rankScore: scoreRankedTop8(Array.from(multiFiles), task.expectedFiles),
      symbolScore: scoreSymbols(Array.from(multiSyms), task.expectedSymbols),
      graphCallerPrecision,
      graphCallerRecall,
      returnedItems: multiItems,
      tokens: multiTokens,
      latencyMs: Number(multiLatency.toFixed(2)),
    };

    // Mode 3: Task-wording ripgrep baseline (no ground-truth names) + top8 budget-matched
    const wordingPattern = buildTaskWordingRegex(task.prompt);
    const wordingRes = runRipgrepBaseline(rgInfo, projectRoot, wordingPattern, true);
    const modeTaskWordingRg = {
      ok: wordingRes.ok,
      toolUsed: wordingRes.toolUsed,
      pattern: wordingPattern,
      fileScore: scoreSets(wordingRes.files, task.expectedFiles),
      symbolScore: null,
      returnedItems: wordingRes.returnedItems,
      tokens: wordingRes.tokens,
      latencyMs: wordingRes.latencyMs,
    };
    const modeTaskWordingRgTop8 = {
      ok: wordingRes.ok,
      toolUsed: wordingRes.toolUsed,
      pattern: wordingPattern,
      fileScore: scoreSets(wordingRes.top8.files, task.expectedFiles),
      rankScore: scoreRankedTop8(wordingRes.top8.files, task.expectedFiles),
      symbolScore: null,
      returnedItems: wordingRes.top8.returnedItems,
      tokens: wordingRes.top8.tokens,
      latencyMs: wordingRes.top8.latencyMs,
    };

    // Mode 4: Oracle ripgrep upper bound (curated regex with ground-truth knowledge) + top8
    const oracleRes = runRipgrepBaseline(rgInfo, projectRoot, task.grepPattern, false);
    const modeOracleRg = {
      ok: oracleRes.ok,
      toolUsed: oracleRes.toolUsed,
      pattern: task.grepPattern,
      fileScore: scoreSets(oracleRes.files, task.expectedFiles),
      symbolScore: null,
      returnedItems: oracleRes.returnedItems,
      tokens: oracleRes.tokens,
      latencyMs: oracleRes.latencyMs,
    };
    const modeOracleRgTop8 = {
      ok: oracleRes.ok,
      toolUsed: oracleRes.toolUsed,
      pattern: task.grepPattern,
      fileScore: scoreSets(oracleRes.top8.files, task.expectedFiles),
      rankScore: scoreRankedTop8(oracleRes.top8.files, task.expectedFiles),
      symbolScore: null,
      returnedItems: oracleRes.top8.returnedItems,
      tokens: oracleRes.top8.tokens,
      latencyMs: oracleRes.top8.latencyMs,
    };

    perTask.push({
      taskId: task.id,
      split: task.split || "dev",
      category: task.category,
      codetraxis_context: modeContext,
      codetraxis_multi: modeMulti,
      task_wording_rg: modeTaskWordingRg,
      task_wording_rg_top8: modeTaskWordingRgTop8,
      oracle_rg_upper_bound: modeOracleRg,
      oracle_rg_top8: modeOracleRgTop8,
    });
  }

  const devTasks = perTask.filter((t) => t.split === "dev");
  const holdoutTasks = perTask.filter((t) => t.split === "holdout");
  const blindTasks = perTask.filter((t) => t.split === "blind");

  let focusAnchorsEval = null;
  if (args["focus-anchors"] === "true" || args["focus-anchors"] === "1") {
    const focusLimit = Number(args["focus-limit"] || 6);
    const focusCandidates = devTasks
      .filter((t) => {
        const raw = spec.tasks.find((s) => s.id === t.taskId);
        return raw && Array.isArray(raw.expectedFiles) && raw.expectedFiles.length > 0 && Array.isArray(raw.expectedSymbols) && raw.expectedSymbols.length > 0;
      })
      .slice(0, focusLimit);

    const focusRows = [];
    for (const row of focusCandidates) {
      const task = spec.tasks.find((s) => s.id === row.taskId);
      const anchorPath = task.expectedFiles[0];
      const anchorSymbol = task.expectedSymbols[0];
      const focusRun = await request("/context", { query: task.prompt, focusPaths: [anchorPath], focusSymbols: [anchorSymbol], maxTokens: 2000 });
      const fData = focusRun.parsed?.contextPack || {};
      const fMeta = focusRun.parsed?.contextPack || {};
      const fRelFiles = (fData.relevantFiles || []).map((f) => f.relativePath).filter(Boolean);
      const fSymNames = (fData.units || []).filter((u) => u.entityType === "symbol").map((s) => s.title).filter(Boolean);
      focusRows.push({
        taskId: task.id,
        anchorPath,
        anchorSymbol,
        unfocused_context: row.codetraxis_context,
        codetraxis_focus_anchors: {
          ok: focusRun.ok,
          emptyRelevantFiles: fRelFiles.length === 0,
          relevantFilesCount: fRelFiles.length,
          fileScore: scoreSets(fRelFiles, task.expectedFiles),
          symbolScore: scoreSymbols(fSymNames, task.expectedSymbols),
          returnedItems:
            fRelFiles.length +
            fSymNames.length +
            (fData.graphRelationships || []).length +
            (fData.excerpts || []).length,
          contextEstimatedTokens: fMeta.estimatedTokenCount ?? focusRun.tokens,
          tokens: focusRun.tokens,
          latencyMs: focusRun.latencyMs,
        },
      });
    }

    focusAnchorsEval = {
      disclosure:
        "Oracle entry-point focus mode: passes expectedFiles[0] and expectedSymbols[0] to --focus-paths / --focus-symbols on a subset of dev tasks. Reported separately from main zero-hint metrics.",
      tasksRun: focusRows.length,
      summary: {
        unfocused_subset: summarizeMode(focusRows, "unfocused_context"),
        codetraxis_focus_anchors: summarizeMode(focusRows, "codetraxis_focus_anchors"),
      },
      perTask: focusRows,
    };
  }

  const report = {
    generatedAtIso: new Date().toISOString(),
    benchmarkVersion: spec.benchmarkVersion,
    targetWorkspace: projectRoot,
    ripgrepBinary: rgInfo?.bin ?? null,
    ripgrepVersion: rgInfo?.version ?? null,
    scoringPolicy: {
      emptyRelevantFilesPrecisionRecall: 0,
      excludedFromAverages: false,
      top8Capping: "Files ranked by match count DESC then path ASC; top 8 files kept; matched line output capped at ~2000 tokens (8000 bytes).",
      oracleRegexDisclosure: "oracle_rg_upper_bound / oracle_rg_top8 patterns were manually authored using ground-truth symbols/endpoints and are separated from task_wording_rg.",
    },
    summary: {
      all: summarizeSplit(perTask),
      dev: summarizeSplit(devTasks),
      holdout: summarizeSplit(holdoutTasks),
      blind: summarizeSplit(blindTasks),
    },
    ...(focusAnchorsEval ? { focusAnchorsEval } : {}),
    perTask,
  };

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  }

  process.stdout.write(JSON.stringify(report.summary, null, 2) + "\n");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
