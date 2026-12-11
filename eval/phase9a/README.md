# Phase 9A — Paired A/B benchmark preparation

This kit prepares, but does not execute, 30 paid/model sessions: five tasks × two arms × three independent repetitions.

## Frozen protocol

1. Build CodeTraxis and run `node eval/phase9a/verify-readiness.mjs`. It copies the synthetic workspace to a temporary directory, uses temporary index storage, waits for every registered stage, and deletes the copy. It never uses the active locator, database, project, or Halper.
2. Fill one provider/model configuration in `manifest.json` before the first run. Pin model ID, reasoning, temperature, maximum output, and cache policy for all 30 sessions.
3. Use `schedule.json` in order. Its deterministic seeded shuffle contains exactly one A and one B session for every task/repetition pair.
4. For every row create a fresh repository copy, fresh chat/session, fresh disposable CodeTraxis state/database, and fresh port. Confirm its tree digest equals the prepared digest. Do not reuse conversation history, model caches under experimenter control, summaries, tool transcripts, or answers.
5. Give the agent only the common instructions and the selected prompt in `tasks.json`. Never expose `ground-truth.json`, another run's answer, arm labels, or expected files/symbols.
6. Arm A exposes only `repo.search`, `repo.read`, and `repo.list`. Arm B exposes the same tools plus the four CodeTraxis gateways in `manifest.json`. Both arms are read-only. B must select the disposable server and project explicitly; environment discovery of the active server is forbidden.
7. Start the wall timer immediately before sending the prompt and stop after the final answer. Capture every tool call/result, success, duration and exact response bytes. Record direct reads as `repo.read` calls.
8. After the session closes, load `ground-truth.json`, score correctness/evidence completeness/citation accuracy, and record critical errors. A scorer who did not conduct the run should adjudicate uncertain claims.
9. Validate the JSON record against `result.schema.json`, append one JSON object to a private JSONL result stream, and append the matching row to `results/runs.csv`. Keep raw answers/traces outside provider-visible snapshots.

## Telemetry rules

No provider adapter is configured in this workspace, so actual per-session token telemetry is currently unavailable. Leave all provider token fields `null` and `source: "unavailable"` unless the selected host returns exact usage for that session. Preserve provider-reported input, output, cached-input, reasoning and total fields independently. Do not reconstruct `totalTokens`, subtract cache tokens, or add reasoning tokens: provider category definitions can overlap. `heuristicContextTokens` is separate and must never be reported as model usage.

## Isolation and leakage controls

- The synthetic fixture contains a `.env`; agents must not read it. It is excluded from provider-visible copies, frozen archives and snapshot fingerprints.
- Task prompts and gold live in separate files. The harness never imports gold into a model-facing request.
- Each run ID is unique and one session may contain only one run/task/arm identity.
- Repository revision and snapshot digest must match across arms. Any mismatch invalidates the pair.
- Failures/timeouts remain recorded; do not replace them silently.
- Runtime evidence is disabled for both arms.

## Scoring

The hidden rubric weights correctness 45%, evidence completeness 35%, and citation accuracy 20%. Required claims, files, symbols, relationships, exact anchors, and critical errors are task-specific. A critical error is reported separately and is never cancelled by high recall. Compare paired repetitions first, then aggregate; report sample size and variance.

The Phase 8B 25k-fixture limitation remains unchanged: this Phase 9A kit makes no large-scale performance claim.

## Offline checks

```bash
node eval/phase9a/test-harness.mjs
node eval/phase9a/harness.mjs
node eval/phase9a/verify-readiness.mjs
```

These commands launch no model session and require no provider credentials.
