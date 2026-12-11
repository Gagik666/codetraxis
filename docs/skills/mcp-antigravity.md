# Native CodeTraxis navigation in Antigravity

## Activate the local build

From the CodeTraxis checkout, use the built CLI and a path to your project:

```sh
node bin/cli.js "/absolute/path/to/project"
```

For a fresh checkout, install the root, server and client dependencies from their lockfiles, then run the usual repository build. In the development checkout used for this phase the server and client have already been built. The native addon must match your Node platform.

1. Wait for index readiness. Click **+ Add Agent** (or **+ AI Skills**), select **Antigravity**, choose **Native MCP (stdio)**, and click **Install Selected**. Deselect other clients if you only want Antigravity. Leave the runtime agent and tokenless navigation unchecked for an MCP-only test.
2. Open that exact workspace in Antigravity. Open **… → MCP Servers → Manage MCP Servers** in the agent sidebar and refresh the server list (or reopen the workspace). Accept the host's normal trust/permission prompt. Look for server **codetraxis** and native tool **codetraxis_status**. Invoke it and compare the project ID with the generated Skill. Refresh connection status in the dashboard.
3. **Configured** means the managed entry is present. Connect Agent separately probes initialization, discovery and status with a temporary SDK client. **Verified** with a timestamp means a successful non-probe MCP tool call has reached the bound server. This timestamp is historical; the host's MCP manager shows live subprocess status. A probe failure, missing entry, conflict, or server restart is shown separately. Reapply Connect Agent after restarting CodeTraxis or changing ports and reload the host. Check the host's tool inventory if multiple workspaces are open.
4. For **REST fallback only**, select that option and enable **tokenless read-only navigation** if you intend to use the loopback navigation endpoint. This grants other reachable local processes read access to that project's static navigation API. Click **Install Selected**. Switching to REST removes the owned MCP registration and revokes its credential. Reload the host. A previously connected MCP process can no longer query the project. The existing authenticated REST integration also remains available.
5. To disconnect, click **Skills (n) ×** (or the active agent’s **×**), select the Antigravity Skill and confirm its removal and reload MCP servers. Edited/conflicting configurations are preserved. A leftover config lock following an abrupt crash can be removed manually only after all writers are stopped. Removing or disabling a tool in the host alone does not revoke a server grant.

The dashboard merges one entry into the workspace's `.agents/mcp_config.json`. The command and arguments point to the installed Node runtime, the bundled stdio server, and a project-specific owner-only binding outside the repository. The credential is process-scoped and read-only. Avoid copying a binding into a project or into another agent's context. The same command and arguments can be registered by another compatible local MCP client for the same project. Automatic registration is implemented for Antigravity. [Antigravity workspace configuration](https://antigravity.google/docs/ide-mcp) · [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## Tool contracts

The host supplies arguments declared by `tools/list`. The server inserts the bound project ID. Successful tool content contains one complete JSON text block with the canonical REST envelope, project revision and existing evidence metadata. Errors use `isError` or a protocol validation error. The dashboard owns indexing. Stdio clients do not start an index or runtime agent.

| Tool (prefix each with `codetraxis_`) | Inputs and evidence |
|---|---|
| status | No arguments. Project readiness and revision. |
| context | Query, optional view, focus, maxTokens and selection limits. ContextPack or navigation map. |
| continue | Returned cursor and optional maxTokens. Supports direct cursors from later evidence and sequential continuation. |
| search | Query and optional knowledge filters/limit. Ranked candidates. |
| find_symbols | Optional name query, exact match, kind, role, export filter and limit. Returns symbol IDs. |
| inspect_symbol | Symbol ID (bare or sym:), optional token/excerpt budgets. Symbol and verified excerpts. |
| symbol_references | Symbol ID, optional limit and includeSource. Indexed incoming references with optional verified call sites. |
| inspect_file | A file selector for inventory, or focus.task plus a file, indexed symbol ID or file range for compact evidence. |
| graph_neighbors | One node/file/symbol selector, direction, depth and limit. Adjacent graph evidence. |
| graph_path | Endpoints by node ID, symbol, file ID or path; optional direction, depth, edge types and includeSource. |
| find_literal | Literal query and optional limit. Redacted locations. |
| dependencies, dependents | File ID, optional limit and includeTypeOnly. Dependencies also accepts includeUnresolved. |

## Three-arm evaluation

Use three independent copies of one frozen project revision, keeping the Halper working copy untouched. Example, from a terminal with HALPER set to the intended repository:

```sh
D=$(mktemp -d)
git -C "$HALPER" rev-parse HEAD > "$D/revision.txt"
git -C "$HALPER" archive HEAD > "$D/source.tar"
for arm in A B C; do mkdir "$D/$arm"; tar -xf "$D/source.tar" -C "$D/$arm"; done
```

Check that the snapshot contains neither prior answers nor preinstalled CodeTraxis integrations. Keep the controller, diagnostic artifacts and rubrics outside all three workspaces. Record the prompt, source SHA, Antigravity build, model revision, reasoning setting, output cap, temperature, cache policy and timeout once. Use separate fresh chats, identical free model settings, randomized arm order and the same available ordinary tools. Keep unrelated MCP servers and global Skills constant and ensure no global CodeTraxis entry leaks into A/B. For B and C, start the built dashboard from the CodeTraxis checkout in a terminal for that arm. Set `D` to the absolute directory containing A, B and C. Use `ARM=B` for REST and `ARM=C` for MCP. This isolates the runtime descriptor, navigation diagnostics and index from other CodeTraxis instances.

```sh
ARM=C
CODETRAXIS_RUNTIME_DIR="$D/runtime-$ARM" CODETRAXIS_DATA_DIR="$D/index-$ARM" node bin/cli.js "$D/$ARM"
```

Wait for B/C index readiness before timing. Capture setup and permissions separately.

- **A:** ordinary search and source reads. Open only A. Verify no CodeTraxis tools or project Skill.
- **B:** launch CodeTraxis for B, select REST fallback only, enable read-only navigation and diagnostics. Verify there are no native CodeTraxis tools. Use 2200 estimated tokens on context/continuation, with the shell header from the Skill.
- **C:** launch CodeTraxis for C, select native MCP and diagnostics, leave tokenless REST disabled. Confirm discovery and one status call before scoring. Use the same 2200-token budget. Classify any ordinary REST requests separately as fallback/deviations.

Use a separate unscored chat for the status check. Paste this same appointment-history prompt into each fresh scored chat:

> Explain how a business user opens and loads a selected client's appointment history in this application.
>
> Trace the complete workflow from the user interaction through the network request to application state and screen rendering.
>
> Cite exact files, symbols, and line ranges. Distinguish verified facts from assumptions. Do not modify any files.
>
> When using a budgeted evidence tool, request 2200 estimated tokens per page.

The final sentence holds the B/C page budget constant. The earlier tool-specific preamble is omitted in all three arms. Record any tool that requests a different budget. Start an external monotonic timer on submission and stop at completed final answer. Keep failed runs. Blind the scorer to the arm, score correctness, completeness across the UI trigger, state transitions, service and endpoint, actual HTTP client, conditional authentication/refresh/queue/retry branches, and rendering, unsupported claims and citation accuracy before comparing costs.

## Retain telemetry before closing a chat

With diagnostics selected, the dashboard writes owner-only `<projectId>.navigation.jsonl` and the stdio server writes `<projectId>.mcp.jsonl` in `$D/runtime-$ARM/mcp` for the isolated command above (default `~/.codetraxis/mcp`). Capture just the lines within the experiment window. Probe records are labelled. The navigation log records response bytes, endpoint, status, latency, revision, counts for returned evidence groups and a response hash. Requests denied before project authorization are excluded. MCP records additionally distinguish failure to receive a complete response. Request sizes are HTTP body bytes on the navigation server and body/query bytes on the bridge. Files cap at 16 MiB each; archive and rotate before a run if needed. These logs exclude request text, raw responses, credentials and source. A hash verifies a retained host-visible result when its exact text is available. It cannot establish what the agent read on its own.

Before closing each fresh chat, start the collector from a separate terminal using that chat's actual conversation ID, and a new directory outside the workspace:

```sh
node scripts/capture-antigravity-usage.mjs \
  "$HOME/.gemini/antigravity/brain/$CONVERSATION_ID/.system_generated/logs/transcript_full.jsonl" \
  "$D/metrics-$ARM" --follow
```

After the answer finishes, confirm that `host-metrics.json` has the final model turn, then stop the collector with Ctrl-C. Save the answer and wall time alongside the metrics. Keep only sanitized host exports; do not share binding JSON, raw commands or credentials. The collector preserves host-exported token counters, observed tool names, hashed read paths and output sizes. It recognizes explicit truncation markers and hashes complete recoverable navigation JSON. Host format variations may leave these fields unknown. Separately compare exact decoded host tool content against bridge hashes where the host provides it. Preserve provider exports when available. An absent truncation marker alone cannot verify delivery. Final-step creation time does not measure completed wall time. Missing telemetry stays unknown.

Compare answer scores first; then compare uncached/cached input and output separately, model invocations, wall time, source read ranges, repeated operations, cursor use, tool payloads and approvals. One successful protocol call establishes transport functionality. Real-agent resource or quality gains require the paired experiments.

## Deterministic validation

```sh
npm run build --prefix server
npm run build --prefix client
node scripts/test-mcp-navigation.cjs
node scripts/test-skills.js
node scripts/test-agent-integration.js
node scripts/test-query-consistency-phase-a1.js
node scripts/test-unified-serialized-budget-phase-b.js
```

The integration test uses a temporary fixture and private index, real stdio client, disposable loopback server and temporary workspace config. No model invocation is involved.

## Files in this integration

Paths are relative to the CodeTraxis checkout. Some of these files also contain earlier workspace changes.

| Area | Files |
|---|---|
| Dependency and distribution metadata | `package.json`, `package-lock.json`, `server/package.json`, `server/package-lock.json` |
| Stdio tools, registration and diagnostics | `server/src/mcp/stdio.ts`, `server/src/mcp/registration.ts`, `server/src/mcp/diagnostics.ts` |
| Access, REST and Connect Agent | `server/src/skills/localNavigationAccess.ts`, `server/src/skills/localApiSecurity.ts`, `server/src/skills/skillsHttpRouter.ts`, `server/src/routes/agent.route.ts`, `server/src/utils/security/secretRedactor.ts` |
| Generated Skill instructions and version | `server/src/skills/skillTemplates.ts`, `server/src/skills/skillTypes.ts` |
| Dashboard | `client/src/axios/agent/agentApi.ts`, `client/src/components/home/addAgentModal/AddAgentModal.tsx` |
| Diagnostics and regression tests | `scripts/capture-antigravity-usage.mjs`, `scripts/test-mcp-navigation.cjs`, `scripts/test-skills.js` |
| Documentation | `docs/skills/mcp-antigravity.md`, `docs/skills/intelligent-navigation.md`, `docs/skills/overview.md`, `docs/skills/installation.md`, `docs/skills/antigravity-acceptance.md` |

## Focused inspection in Skill 4.8.0

Use `codetraxis_inspect_file` or `POST /files/context` for a known file, symbol or line range. Include the original question in `focus.task`. Use `focus.obligation` for the specific missing fact. A file selector is optional when supplying a project-bound symbol ID. A range uses inclusive, one-based lines and requires a file or symbol. The REST request additionally needs the bound project ID.

```json
{
  "relativePath": "src/accounting/settlement.ts",
  "focus": {
    "task": "Explain how an invoice payment is reconciled and how rejection is handled.",
    "obligation": "Find the settlement operation and its failure branch",
    "maxBytes": 8800
  }
}
```

The compact response contains verified source ranges and index relationships. A relationship's symbol ID can be used for the next focused inspection with the same task. `complete: "unknown"` applies to the overall workflow. `unassessed` lists required evidence kinds that this inspection did not independently certify. Use `nextCursor` or a direct cursor in `preview.later` only for missing evidence. Continuation retains the original serialized byte ceiling. Requests with no focus preserve the original inventory response; `view: "inventory"` selects it explicitly.

### Manual comparison with 4.7.0

Use fresh copies of the same frozen Halper source and the VS Code Antigravity extension. Run A without CodeTraxis, B with a retained 4.7.0 server **and its matching Skill**, and C with the current build. An inventory call on 4.8.0 is sufficient for an offline endpoint comparison but does not reproduce the 4.7.0 agent configuration. Use separate index and runtime directories as above. Open only the workspace for the active arm. In B and C, register native MCP, enable diagnostics, and perform the status check in a separate unscored chat. Confirm the installed Skill version in the dashboard.

Use the same read-only prompt, model, reasoning setting, cache policy, tool permissions and extension version for every arm. For the narrow task use “Explain how a user sends a text message in an existing customer chat conversation. Trace validation, optimistic state, HTTP transport and authorization, success, rendering, failure and rollback. Cite files, symbols and line ranges. Distinguish static evidence from runtime observations. Do not modify files.” Record it as a new controlled comparison because the historical prompt did not specify customer chat. Keep page budgets equal in B and C and log the actual requested budgets. Collect the transcripts before closing the chats. Compare answer coverage before actual model usage, wall time, output spills, schema reads, repeated source lines and navigation bytes.

Offline checks from the checkout:

```sh
npm run build --prefix server
node scripts/test-focused-inspection.cjs
node scripts/test-focused-inspection.cjs "/absolute/path/to/frozen/Halper/snapshot"
node scripts/test-mcp-navigation.cjs
```

The Halper check copies the supplied snapshot and indexes that temporary copy. Both inspection modes run on the same index; the test also exercises private symbols, range/ID round trips, branch witnesses, redaction and stale continuation in a generated independent project.
