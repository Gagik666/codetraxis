/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Deterministic Phase 8.1 Evaluation Scorer & Cross-Provider Aggregator.
 * Computes retrieval quality against verified ground truth, token reduction %,
 * estimated costs (strictly from catalog rates + actual provider-reported tokens),
 * MCP adoption metrics, and multi-trial variance without inventing missing values.
 */

const fs = require("node:fs");
const path = require("node:path");

function normalizeRelPath(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function mean(arr) {
  if (!arr || arr.length === 0) return null;
  return Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4));
}

function stddev(arr) {
  if (!arr || arr.length < 2) return 0;
  const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((sum, x) => sum + (x - avg) ** 2, 0) / (arr.length - 1);
  return Number(Math.sqrt(variance).toFixed(4));
}

function scoreSingleTrial(trial, groundTruthSpec, modelsCatalog, auditEventsForTrial = []) {
  const task = groundTruthSpec.tasks.find((t) => t.id === trial.taskId);
  if (!task) {
    throw new Error(`Unknown taskId '${trial.taskId}' in trial '${trial.trialId}'`);
  }

  const weights = groundTruthSpec.rubricWeights;
  const expectedFiles = new Set((task.expectedFiles || []).map(normalizeRelPath));
  const citedFiles = new Set((trial.citedFiles || []).map(normalizeRelPath));
  const forbiddenFiles = new Set((task.forbiddenFiles || []).map(normalizeRelPath));

  let matchedFiles = 0;
  for (const f of citedFiles) {
    if (expectedFiles.has(f)) matchedFiles++;
  }
  const leakedForbidden = Array.from(citedFiles).filter((f) => forbiddenFiles.has(f));

  const filePrecision = citedFiles.size > 0 ? matchedFiles / citedFiles.size : 0;
  const fileRecall = expectedFiles.size > 0 ? matchedFiles / expectedFiles.size : 0;

  const expectedSymbols = new Set(task.expectedSymbols || []);
  const citedSymbols = new Set(trial.citedSymbols || []);
  let matchedSymbols = 0;
  for (const s of expectedSymbols) {
    if (citedSymbols.has(s)) matchedSymbols++;
  }
  const symbolAccuracy = expectedSymbols.size > 0 ? matchedSymbols / expectedSymbols.size : 1;

  const expectedDeps = task.expectedDependencies || [];
  const citedDeps = trial.citedDependencies || [];
  let matchedDeps = 0;
  for (const exp of expectedDeps) {
    const hit = citedDeps.some(
      (c) =>
        normalizeRelPath(c.from) === normalizeRelPath(exp.from) &&
        normalizeRelPath(c.to) === normalizeRelPath(exp.to)
    );
    if (hit) matchedDeps++;
  }
  const dependencyAccuracy = expectedDeps.length > 0 ? matchedDeps / expectedDeps.length : 1;

  const expectedLines = task.expectedLineRanges || {};
  const citedLines = trial.citedLineRanges || {};
  const expectedLineKeys = Object.keys(expectedLines);
  let matchedLines = 0;
  for (const fileKey of expectedLineKeys) {
    const [expStart, expEnd] = expectedLines[fileKey];
    const actual = citedLines[normalizeRelPath(fileKey)];
    if (Array.isArray(actual) && actual.length === 2) {
      const [actStart, actEnd] = actual;
      // Exact or overlapping line span within tolerance
      if (actStart <= expEnd && actEnd >= expStart) {
        matchedLines++;
      }
    }
  }
  const lineReferenceAccuracy =
    expectedLineKeys.length > 0 ? matchedLines / expectedLineKeys.length : 1;

  const compositeScore = Number(
    (
      filePrecision * weights.filePrecision +
      fileRecall * weights.fileRecall +
      symbolAccuracy * weights.symbolAccuracy +
      dependencyAccuracy * weights.dependencyAccuracy +
      lineReferenceAccuracy * weights.lineReferenceAccuracy
    ).toFixed(4)
  );

  // Merge Skill CLI / local API query telemetry if present
  const queryCalls = auditEventsForTrial.filter((e) => e.command || e.route);
  const skillQueryCommands =
    trial.skillQueryCommands ??
    (queryCalls.length > 0 ? queryCalls.map((e) => e.command || e.route) : []);
  const duplicateCalls =
    trial.duplicateSkillCalls ?? queryCalls.filter((e) => e.duplicateCall).length;
  const totalReturnedKnowledgeUnits =
    trial.returnedKnowledgeUnits ??
    queryCalls.reduce((sum, e) => sum + (e.returnedKnowledgeUnits || 0), 0);

  // Strict billing / cost computation only when real provider usage tokens exist
  const usage = trial.usage || {};
  const modelSpec = modelsCatalog.models.find((m) => m.modelId === trial.modelId);
  let estimatedCostUsd = null;
  if (
    modelSpec &&
    typeof usage.inputTokens === "number" &&
    typeof usage.outputTokens === "number" &&
    typeof modelSpec.pricingPerMillionUsd?.input === "number" &&
    typeof modelSpec.pricingPerMillionUsd?.output === "number"
  ) {
    const cached = typeof usage.cachedInputTokens === "number" ? usage.cachedInputTokens : 0;
    const uncachedInput = Math.max(0, usage.inputTokens - cached);
    const cachedRate = modelSpec.pricingPerMillionUsd.cachedInput ?? modelSpec.pricingPerMillionUsd.input;
    const reasoning = typeof usage.reasoningTokens === "number" ? usage.reasoningTokens : 0;
    const billedOutput = usage.outputTokens + reasoning;
    estimatedCostUsd = Number(
      (
        (uncachedInput / 1e6) * modelSpec.pricingPerMillionUsd.input +
        (cached / 1e6) * cachedRate +
        (billedOutput / 1e6) * modelSpec.pricingPerMillionUsd.output
      ).toFixed(6)
    );
  }

  const totalTokens =
    typeof usage.totalTokens === "number"
      ? usage.totalTokens
      : typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number"
        ? usage.inputTokens + usage.outputTokens + (usage.reasoningTokens || 0)
        : null;

  return {
    trialId: trial.trialId,
    provider: trial.provider,
    modelId: trial.modelId,
    condition: trial.condition,
    taskId: trial.taskId,
    repeatIndex: trial.repeatIndex ?? 1,
    metrics: {
      filePrecision: Number(filePrecision.toFixed(4)),
      fileRecall: Number(fileRecall.toFixed(4)),
      symbolAccuracy: Number(symbolAccuracy.toFixed(4)),
      dependencyAccuracy: Number(dependencyAccuracy.toFixed(4)),
      lineReferenceAccuracy: Number(lineReferenceAccuracy.toFixed(4)),
      compositeScore,
      unsupportedClaims: trial.unsupportedClaims ?? 0,
      leakedForbiddenFiles: leakedForbidden,
    },
    usage: {
      inputTokens: usage.inputTokens ?? null,
      cachedInputTokens: usage.cachedInputTokens ?? null,
      outputTokens: usage.outputTokens ?? null,
      reasoningTokens: usage.reasoningTokens ?? null,
      totalTokens,
      actualCostUsd: usage.actualCostUsd ?? null,
      estimatedCostUsd,
    },
    exploration: {
      filesOpenedDirectly: trial.filesOpenedDirectly ?? null,
      bytesReadDirectly: trial.bytesReadDirectly ?? null,
      broadDirectoryScans: trial.broadDirectoryScans ?? null,
      wallClockMs: trial.wallClockMs ?? null,
    },
    skill: {
      usedCodeTraxisSkill: skillQueryCommands.length > 0,
      queryCallCount: skillQueryCommands.length,
      usedStatusFirst: skillQueryCommands[0] === "status",
      usedOverview: skillQueryCommands.some((n) => ["overview", "project.overview"].includes(n)),
      usedSymbolQueries: skillQueryCommands.some((n) =>
        ["symbol", "symbols.find", "symbols.context"].includes(n)
      ),
      usedDependencyQueries: skillQueryCommands.some((n) =>
        [
          "dependencies",
          "dependents",
          "graph-path",
          "graph.dependencies",
          "graph.dependents",
          "graph.path",
        ].includes(n)
      ),
      usedContextPack: skillQueryCommands.some((n) => ["context", "context.build"].includes(n)),
      duplicateCalls,
      returnedKnowledgeUnits: totalReturnedKnowledgeUnits,
      contextPackEstimatedTokens: trial.contextPackEstimatedTokens ?? null,
    },
  };
}

function evaluateRunDataset({ trials, groundTruthSpec, modelsCatalog, auditEvents = [] }) {
  const auditByTrial = new Map();
  for (const ev of auditEvents) {
    if (!ev.trialTag) continue;
    const arr = auditByTrial.get(ev.trialTag) ?? [];
    arr.push(ev);
    auditByTrial.set(ev.trialTag, arr);
  }

  const scoredTrials = trials.map((t) =>
    scoreSingleTrial(t, groundTruthSpec, modelsCatalog, auditByTrial.get(t.trialId) ?? [])
  );

  // Pair baseline vs assisted by (modelId, taskId)
  const pairedGroups = new Map();
  for (const st of scoredTrials) {
    const key = `${st.modelId}::${st.taskId}`;
    const g = pairedGroups.get(key) ?? { modelId: st.modelId, provider: st.provider, taskId: st.taskId, baseline: [], assisted: [] };
    if (st.condition === "baseline") g.baseline.push(st);
    else if (st.condition === "assisted") g.assisted.push(st);
    pairedGroups.set(key, g);
  }

  const comparisons = [];
  for (const g of pairedGroups.values()) {
    const baseIn = g.baseline.map((x) => x.usage.inputTokens).filter((v) => typeof v === "number");
    const asstIn = g.assisted.map((x) => x.usage.inputTokens).filter((v) => typeof v === "number");
    const baseInMean = mean(baseIn);
    const asstInMean = mean(asstIn);

    const tokenReductionPercent =
      baseInMean !== null && baseInMean > 0 && asstInMean !== null
        ? Number((((baseInMean - asstInMean) / baseInMean) * 100).toFixed(2))
        : null;

    const baseTot = g.baseline.map((x) => x.usage.totalTokens).filter((v) => typeof v === "number");
    const asstTot = g.assisted.map((x) => x.usage.totalTokens).filter((v) => typeof v === "number");
    const baseTotMean = mean(baseTot);
    const asstTotMean = mean(asstTot);
    const totalTokenReductionPercent =
      baseTotMean !== null && baseTotMean > 0 && asstTotMean !== null
        ? Number((((baseTotMean - asstTotMean) / baseTotMean) * 100).toFixed(2))
        : null;

    const baseScore = g.baseline.map((x) => x.metrics.compositeScore);
    const asstScore = g.assisted.map((x) => x.metrics.compositeScore);

    comparisons.push({
      provider: g.provider,
      modelId: g.modelId,
      taskId: g.taskId,
      baselineTrials: g.baseline.length,
      assistedTrials: g.assisted.length,
      meetsMinThreeTrials: g.baseline.length >= 3 && g.assisted.length >= 3,
      baselineCompositeMean: mean(baseScore),
      baselineCompositeStddev: stddev(baseScore),
      assistedCompositeMean: mean(asstScore),
      assistedCompositeStddev: stddev(asstScore),
      baselineInputTokensMean: baseInMean,
      assistedInputTokensMean: asstInMean,
      tokenReductionPercent,
      totalTokenReductionPercent,
      skillAdoptionRate:
        g.assisted.length > 0
          ? Number((g.assisted.filter((x) => x.skill.usedCodeTraxisSkill).length / g.assisted.length).toFixed(4))
          : null,
    });
  }

  return {
    evaluatedAt: new Date().toISOString(),
    trialCount: scoredTrials.length,
    scoredTrials,
    comparisons,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let trialsPath = null;
  let auditPath = null;
  let outPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--trials" && args[i + 1]) trialsPath = path.resolve(args[++i]);
    else if (args[i] === "--audit" && args[i + 1]) auditPath = path.resolve(args[++i]);
    else if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  }
  if (!trialsPath) {
    console.error("Usage: node eval/phase81/score-evaluation.js --trials <trials.json> [--audit <mcp-audit.jsonl>] [--out <scorecard.json>]");
    process.exit(1);
  }
  const groundTruthSpec = JSON.parse(
    fs.readFileSync(path.join(__dirname, "tasks-and-ground-truth.json"), "utf8")
  );
  const modelsCatalog = JSON.parse(
    fs.readFileSync(path.join(__dirname, "models.catalog.json"), "utf8")
  );
  const trials = JSON.parse(fs.readFileSync(trialsPath, "utf8"));
  const auditEvents =
    auditPath && fs.existsSync(auditPath)
      ? fs
          .readFileSync(auditPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];

  const result = evaluateRunDataset({ trials, groundTruthSpec, modelsCatalog, auditEvents });
  const serialized = JSON.stringify(result, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, "utf8");
  }
  process.stdout.write(`${serialized}\n`);
}

module.exports = {
  scoreSingleTrial,
  evaluateRunDataset,
};
