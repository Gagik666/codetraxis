# Manual Antigravity execution protocol

## One-time decisions

Before any session, fill the same immutable values in `manifest.json` for all 30 runs:

- Exact provider and model ID; disable automatic model routing.
- Exact reasoning/thinking level. Do not mix adaptive and fixed reasoning modes.
- Temperature and maximum output tokens.
- Cache policy. Prefer provider default with no experimenter-created shared cache; record the choice.
- Antigravity application/build version and account/plan type.
- Telemetry source: Enterprise inference logs, an exact host export, or `unavailable`.

If any setting cannot be pinned or recorded, mark it as a protocol deviation. Never silently substitute a model.

## Prepare each scheduled row

1. Work from `schedule.json` in numeric order. Do not reveal the paired arm or future rows to the agent.
2. Extract the frozen source archive into a new temporary controller directory. Verify the archive SHA-256, source-manifest SHA-256, Git revision, benchmark fixture digest, build fingerprint and index fingerprint from the freeze report.
3. Copy only `eval/phase81/benchmark-workspace` into a separate run directory. This directory is the sole Antigravity workspace root. It must not contain `eval/phase9a`, `ground-truth.json`, `.agents`, `.cursor`, `AGENTS.md`, `GEMINI.md`, previous traces or answers.
4. Start a new Antigravity window and a new chat with history/memory disabled where configurable. Do not reuse a prior conversation or summaries.
5. Supply only the common instruction in `tasks.json` and the selected task prompt.

## Arm A — standard tools only

1. Do not install or copy the CodeTraxis skill.
2. Confirm the run workspace still has no `.agents` or `.cursor` directory.
3. Expose only the read-only equivalents of `repo.search`, `repo.read` and `repo.list`, rooted at the run workspace.
4. Block CodeTraxis commands, localhost CodeTraxis HTTP access, parent-directory reads and shell commands that can escape the allowlisted gateway.
5. Save the tool inventory shown to the agent as run evidence. Any CodeTraxis tool or CodeTraxis-specific injected instruction invalidates the run.

## Arm B — CodeTraxis assisted

1. Use a disposable state directory, database, random free port and the run workspace only. Never use the active locator or server.
2. Build/index the run copy, wait until every required stage is complete, and record explicit project ID plus index revision.
3. Install the project-scoped Antigravity skill only into the B run copy (`.agents/skills/codetraxis-project/`).
4. Configure its generated helper with the explicit disposable port and project ID. Do not permit discovery of the active server.
5. Expose the same standard tools as A plus only `codetraxis.context`, `codetraxis.knowledge`, `codetraxis.symbols`, and `codetraxis.graph`.
6. After recording the answer and trace, stop only the disposable server and delete the disposable run/state directories.

## Execute and record

1. Start a monotonic wall timer immediately before sending the prompt.
2. Record every model request ID when available and every tool call/result: name, success, duration, exact response bytes and direct file reads.
3. Stop the timer after the final answer. Preserve failures/timeouts as outcomes; do not rerun under the same run ID.
4. Close the session before opening any gold data.
5. On a separate scorer workspace, load `ground-truth.json`, score the answer, validate the result against `result.schema.json`, append JSONL privately, and append the CSV row.
6. When usage is unavailable, write `providerUsage.source = "unavailable"`, keep every token field `null`, and label the paired token comparison `INCONCLUSIVE`.

## Leakage gate

Before every run, capture and retain these assertions:

- Antigravity workspace canonical root equals the fresh benchmark copy.
- Parent paths are rejected by the read gateway.
- `ground-truth.json` is absent from the workspace and prompt payload.
- Arm A has no skill directory, CodeTraxis tools or CodeTraxis-specific system/project instructions.
- Arm B receives only the generated project-scoped skill, never the scorer files.

Failure of any assertion invalidates the run before inference.
