# Phase 8.1 — Cross-Provider Model Evaluation Kit (Skill Edition)

This directory contains the offline evaluation harness, verified ground-truth specification, official provider catalog, and deterministic rubric scorer for comparing Google, Anthropic, and OpenAI models with vs without the **CodeTraxis Agent Skill (`codetraxis`)**, as well as the pure-retrieval (no-LLM) benchmark runner against Halper (`halper-tasks-and-ground-truth.json`).

## Contents

- [`benchmark-workspace/`](./benchmark-workspace/) — Fixed TypeScript + React + Express storefront fixture supporting all 5 benchmark tasks cleanly.
- [`tasks-and-ground-truth.json`](./tasks-and-ground-truth.json) — 5 standardized tasks with exact wording, rubric weights, expected files/symbols/dependencies/line ranges, and `.env` exclusion rules.
- [`models.catalog.json`](./models.catalog.json) — Official provider model IDs and API pricing captured on `2026-11-16`.
- [`score-evaluation.js`](./score-evaluation.js) — Automated ground-truth scorer computing retrieval accuracy, `TokenReductionPercent`, Skill adoption metrics, cost estimates, and multi-trial variance.

## Executing Real Host Trials (Cursor / Kiro / Antigravity)

CodeTraxis never adds provider API keys or executes external LLMs directly. Run interactive trials in your chosen host:

1. Start CodeTraxis pointing at the pinned benchmark workspace:
   ```bash
   npm run build
   WORKING_DIR="$PWD/eval/phase81/benchmark-workspace" npm start
   ```
2. Install the CodeTraxis Skill into the host directory when running **Assisted** mode:
   ```bash
   node bin/cli.js skill install --client cursor --project eval/phase81/benchmark-workspace
   ```
   (And uninstall before running pure **Baseline** mode: `node bin/cli.js skill uninstall --client cursor --project eval/phase81/benchmark-workspace`.)
3. Open a fresh chat window for each trial (minimum **3 trials** per condition, randomized Baseline vs Assisted order), keeping the exact model pinned (disable Auto routing).
4. Record trial answers, authenticated REST request counts, and host-reported token usage in a `trials.json` array matching `scoreSingleTrial`.
5. Run automated scoring:
   ```bash
   node eval/phase81/score-evaluation.js --trials eval/phase81/results/trials.json --out eval/phase81/results/scorecard.json
   ```

## Pure-Retrieval Mode & Ripgrep Baseline (No LLM)

Run deterministic retrieval evaluation directly against Halper (or any registered project) comparing authenticated CodeTraxis REST retrieval against a `ripgrep` baseline:

Provide the approved loopback base in `CODETRAXIS_LOCAL_API_URL` and provision `CODETRAXIS_LOCAL_API_TOKEN` privately. Pass the registered project ID via `--project-id` or `CODETRAXIS_PROJECT_ID`.

```bash
node eval/phase81/run-pure-retrieval-eval.js \
  --spec eval/phase81/halper-tasks-and-ground-truth.json \
  --project-root /Users/garik/Documents/MyFiles/Halper/updatedSdk \
  --out eval/phase81/results/halper-pure-retrieval-baseline.json
```

Splits in `halper-tasks-and-ground-truth.json`:
- `dev` (`12` tasks), `holdout` (`6` tasks), `blind` (`6` symptom-only tasks containing zero symbol, selector, or endpoint names).
- Compares `codetraxis_context`, `codetraxis_multi`, `task_wording_rg_top8`, `task_wording_rg` (unbounded), `oracle_rg_top8`, and `oracle_rg_upper_bound` (curated upper bound). Empty `relevantFiles` scores `0.0` (included in averages).

## Known Pre-Existing Test Issues (Before Phase 2)

- `scripts/test-dev-startup.js`: Fails on clean `HEAD` (`8aa3f6e`) and workspace (`Error: Tree response was invalid or Rust Core was not active` at line 79) because `server/src/index.ts` does not emit `"Rust Core active"` to stdout.
- `scripts/test-indexing-lifecycle.js`: Untracked test not present in `HEAD` (`8aa3f6e`); subtest `4D` fails at line 951 (`Closing a project must emit indexing_stopped lifecycle event`).
- `scripts/test-debugpanel-rendering.js`: Fails with `Cannot find module 'jsdom'` (`jsdom` is not declared in `package.json`).
