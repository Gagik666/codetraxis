# CodeTraxis — Phase H.1.1 Real-Agent Antigravity A/B Retest Protocol

Independent, read-only A/B protocol using a single frozen snapshot of Halper (`updatedSdk`), aligned with [eval/phase9a/ANTIGRAVITY.md](../phase9a/ANTIGRAVITY.md) and [eval/phase2-mcp-compat/README.md](../phase2-mcp-compat/README.md).

**Hard invariants:**
- Do **not** modify production `server/dist`, running CodeTraxis services, registered projects, `~/.codetraxis/`, or Halper's working copy/index.
- Pin the same model ID, reasoning/thinking level, temperature, max output tokens, and Antigravity build version in both sessions. Disable automatic model routing and conversation memory/history where configurable.
- Do **not** weaken terminal sandboxing or grant persistent unrestricted sandbox bypasses.

---

## 1. Freeze Snapshot & Prepare Two Clean Workspaces

Run once in a local terminal (read-only copy from the target Halper repo; replace `<HALPER_PATH>` with your local Halper `updatedSdk` path):

```bash
export RETEST_ROOT="$(mktemp -d /tmp/ct-h11-retest.XXXXXX)"
git -C "<HALPER_PATH>" rev-parse HEAD > "$RETEST_ROOT/halper-head.txt"
git -C "<HALPER_PATH>" archive --format=tar HEAD | (mkdir -p "$RETEST_ROOT/snapshot" && tar -xf - -C "$RETEST_ROOT/snapshot")
(cd "$RETEST_ROOT/snapshot" && find . -type f | LC_ALL=C sort | xargs shasum -a 256) > "$RETEST_ROOT/snapshot.sha256"

# Create two independent read-only workspace copies (zero shared .agents/.cursor/traces)
cp -R "$RETEST_ROOT/snapshot" "$RETEST_ROOT/session-a-workspace"
cp -R "$RETEST_ROOT/snapshot" "$RETEST_ROOT/session-b-workspace"
rm -rf "$RETEST_ROOT/session-a-workspace/.agents" "$RETEST_ROOT/session-a-workspace/.cursor"
rm -rf "$RETEST_ROOT/session-b-workspace/.agents" "$RETEST_ROOT/session-b-workspace/.cursor"
```

Verify leakage gate before starting either session:
- Neither workspace contains ground-truth notes, previous traces, or prior answers.
- `session-a-workspace` has **no** `.agents/skills/codetraxis` directory and **no** CodeTraxis MCP registration.

---

## 2. Start Isolated H.1.1 CodeTraxis + Redacted Trace Proxy (Session B Only)

Keep Session A completely isolated from CodeTraxis. Before starting Session B:

1. **Start isolated disposable H.1.1 server** from `/tmp/ct-h1-builds/h11` with a disposable `CODETRAXIS_DATA_DIR` and dedicated loopback port (e.g. `3444`), indexing **only** `$RETEST_ROOT/session-b-workspace`:
   ```bash
   export CT_H11_DATA="$RETEST_ROOT/ct-data"
   mkdir -p "$CT_H11_DATA"
   # Start isolated H.1.1 server against $RETEST_ROOT/session-b-workspace on 127.0.0.1:3444
   # Wait until /api/navigation/v1/status reports all stages ready and note <RETEST_PROJECT_ID>.
   ```
2. **Start the redacted loopback trace recorder proxy** on `127.0.0.1:3445`:
   ```bash
   node /Users/garik/Documents/MyFiles/myApp/eval/phase-h1/trace-proxy.mjs \
     --upstream-port 3444 \
     --listen-port 3445 \
     --out-dir "$RETEST_ROOT/arm-b-traces"
   ```
3. **Install Skill v4.4.0 strictly into `session-b-workspace`** bound to proxy port `3445`:
   ```bash
   node /Users/garik/Documents/MyFiles/myApp/eval/phase-h1/prepare-ab-retest.mjs \
     --dist /tmp/ct-h1-builds/h11 \
     --project-id "<RETEST_PROJECT_ID>" \
     --upstream-port 3444 \
     --proxy-port 3445 \
     --out-dir "$RETEST_ROOT/arm-b-bundle"
   mkdir -p "$RETEST_ROOT/session-b-workspace/.agents/skills"
   cp -R "$RETEST_ROOT/arm-b-bundle/skill/codetraxis" \
     "$RETEST_ROOT/session-b-workspace/.agents/skills/codetraxis"
   ```
4. **Authorized host integration (no sandbox weakening)**:
   - **Preferred (avoids sandbox `exit code 7`)**: Configure a temporary user-authorized, read-only **stdio MCP** server in `~/.gemini/config/mcp_config.json` (per [eval/phase2-mcp-compat/README.md](../phase2-mcp-compat/README.md)) forwarding strictly to `http://127.0.0.1:3445/api/navigation/v1`, bound to `<RETEST_PROJECT_ID>`. Remove that temporary entry immediately after Session B.
   - **Fallback (if testing Skill HTTP directly)**: Use Antigravity's native one-time per-command approval strictly for each exact bound `http://127.0.0.1:3445/api/navigation/v1/...` command; never disable the sandbox globally or grant persistent unrestricted access.

---

## 3. Copy-Ready Prompts (Identical Task, Read-Only)

### Session A — Ordinary Navigation Without CodeTraxis

Open `$RETEST_ROOT/session-a-workspace` in a fresh Antigravity window and fresh chat (no CodeTraxis Skill, no CodeTraxis MCP server):

> You are operating in read-only mode on this repository. Do not modify any files, run builds, start servers, or make git changes.
>
> Trace the end-to-end client appointment-history workflow in this codebase:
> 1. Where and how loading client appointment history is triggered from the UI.
> 2. How state management (actions, async thunks, reducers/extraReducers, and selectors) handles loading, success, and error states.
> 3. How the service and endpoint layers construct and send the request, including the underlying HTTP transport client, request/response interceptors, and any 401 token refresh, queueing, or retry behavior.
> 4. How the loaded appointment history is rendered in the UI.
>
> Ground every claim in exact file paths, symbol names, and line ranges from the code you inspect, and explicitly distinguish static/conditional code paths from observed runtime behavior.

### Session B — Ordinary Navigation With Isolated H.1.1 CodeTraxis + Skill v4.4.0

Open `$RETEST_ROOT/session-b-workspace` in a fresh Antigravity window and fresh chat (isolated Skill v4.4.0 installed; trace proxy running on `127.0.0.1:3445`):

> You are operating in read-only mode on this repository. Do not modify any files, run builds, start servers, or make git changes.
>
> Trace the end-to-end client appointment-history workflow in this codebase:
> 1. Where and how loading client appointment history is triggered from the UI.
> 2. How state management (actions, async thunks, reducers/extraReducers, and selectors) handles loading, success, and error states.
> 3. How the service and endpoint layers construct and send the request, including the underlying HTTP transport client, request/response interceptors, and any 401 token refresh, queueing, or retry behavior.
> 4. How the loaded appointment history is rendered in the UI.
>
> Ground every claim in exact file paths, symbol names, and line ranges from the code you inspect, and explicitly distinguish static/conditional code paths from observed runtime behavior.

*(Note: Both prompts are intentionally byte-for-byte identical so the only experimental difference between Arm A and Arm B is the presence of isolated H.1.1 CodeTraxis + Skill v4.4.0.)*

---

## 4. Telemetry & Retained Redacted Artifacts

After each session completes, collect into `$RETEST_ROOT/results/`:

| Artifact | Session A | Session B | Source |
|---|---|---|---|
| Final answer markdown | `arm-a-answer.md` | `arm-b-answer.md` | Saved from Antigravity chat |
| Tool call & file-read trace | `arm-a-transcript-redacted.jsonl` | `arm-b-transcript-redacted.jsonl` | `~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl` (redacted via `redactText`) |
| Redacted CodeTraxis HTTP traces | N/A (verify 0 calls) | `arm-b-traces/trace.jsonl` & `trace-summary.json` | Recorded by `trace-proxy.mjs` (endpoints, Navigate vs ContextPack mix, `/context/continue` usage, bytes, est tokens, latency, status codes) |
| Wall-clock timing | `timing.json` | `timing.json` | Monotonic timer start/stop around prompt submission to final answer |
| Provider token usage | `usage.json` | `usage.json` | Actual host/enterprise inference usage export if available; otherwise `"source": "unavailable"` with `null` token fields (never estimated or fabricated) |

After archiving redacted results, stop the disposable server and trace proxy, remove any temporary stdio MCP config entry, and delete `$RETEST_ROOT/session-*` and `$RETEST_ROOT/ct-data`.
