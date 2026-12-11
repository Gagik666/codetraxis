# CodeTraxis — Phase H.1 Controlled Validation & Real-Agent A/B Retest

This directory contains the isolated Phase H.1 reproduction/ablation harness and the reproducible real-agent A/B retest toolkit (with redacted loopback request/response trace retention).

## Files

- `repro-and-eval.cjs` — Clean-room two-fixture harness (`appt` + independent `billing` domain) measuring candidate recall/diversity, verified relationships, Axios evidence, obligation satisfaction, token/byte budgets, native calls, latency, and CPU against any isolated `server/dist`.
- `baseline-phase-f.json`, `ablation-m1.json`, `ablation-m2a.json`, `ablation-m2b.json`, `ablation-m2ab.json`, `ablation-m1m2.json`, `ablation-m1m2m3.json` — Saved single-factor and cumulative ablation snapshots.
- `trace-proxy.mjs` — Strict `127.0.0.1` reverse proxy that records every CodeTraxis HTTP request/response to `trace.jsonl` and `trace-summary.json`, automatically redacting bearer tokens, JWTs, API keys, secrets, and user home paths.
- `prepare-ab-retest.mjs` — Prepares an isolated A/B retest manifest and Skill v4.4.0 bundle without modifying production services, indexes, or launching paid inference.

## Running the Reproducible Real-Agent A/B Retest (Manual — No Auto-Inference)

1. **Keep production untouched**: Start an isolated disposable CodeTraxis server from `/tmp/ct-h1-builds/all` on a dedicated loopback port (e.g. `3444`) with an isolated `CODETRAXIS_DATA_DIR` (`mktemp -d`).
2. **Start the redacted trace proxy**:
   ```bash
   node eval/phase-h1/trace-proxy.mjs \
     --upstream-port 3444 \
     --listen-port 3445 \
     --out-dir /tmp/ct-h1-ab-traces/arm-b
   ```
3. **Prepare the isolated retest bundle**:
   ```bash
   node eval/phase-h1/prepare-ab-retest.mjs \
     --dist /tmp/ct-h1-builds/all \
     --project-id <retest-project-id> \
     --upstream-port 3444 \
     --proxy-port 3445 \
     --out-dir /tmp/ct-h1-ab-bundle
   ```
4. **Authorized host integration (avoiding sandbox exit code 7)**:
   - Preferred for Antigravity / Codex / Claude Code: configure a user-authorized read-only **stdio MCP** gateway pointing to the isolated loopback proxy (see `eval/phase2-mcp-compat/README.md`), avoiding repeated terminal sandbox `exit code 7` failures without weakening sandboxing.
   - Alternative: use the host's native one-time per-command approval for the exact bound `http://127.0.0.1:3445/api/navigation/v1/...` command.
5. **Inspect retained redacted traces**: Review `trace.jsonl` and `trace-summary.json` for ContextPack vs Navigate mix, `/context/continue` usage, bytes/tokens delivered, verified relationships, and Axios transport/retry evidence delivery.
