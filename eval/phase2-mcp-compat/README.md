# Phase 2 — Host Compatibility Preflight

This is an isolated, dependency-free compatibility probe. It is not a production MCP implementation and does not use CodeTraxis project storage, install skills, modify agent configuration, or start/restart CodeTraxis.

## Verified on this host

| Host | Installed version | Stdio configuration | Streamable HTTP configuration | Executed by host agent | Preflight result |
|---|---:|---|---|---|---|
| Antigravity IDE | 2.0.11 | `~/.gemini/config/mcp_config.json` or plugin `mcp_config.json` | Same file with `url`; bundled docs do not document custom/bearer headers | No | Protocol-compatible; authenticated HTTP host handshake remains manual/blocking |
| Codex | 0.171.0-alpha.13.2 | `codex mcp add NAME -- COMMAND` | `codex mcp add NAME --url URL --bearer-token-env-var ENV` | No | Configuration mechanism verified; manual host handshake required |
| Claude Code | 2.1.311 | `claude mcp add --transport stdio NAME -- COMMAND` | `claude mcp add --transport http NAME URL --header ...` | No | Configuration mechanism verified; manual host handshake required |

“Executed by host agent” is **No** because no agent configuration was changed. The harness executed the actual MCP server processes and the existing CodeTraxis CLI, but acted as the MCP client itself.

## Automated results

Run:

```bash
node eval/phase2-mcp-compat/test-compat.mjs
```

The test uses only `mkdtemp` fixtures and synthetic random credentials. It verifies:

- MCP `initialize`, `tools/list`, and `tools/call` over stdio and Streamable HTTP;
- exactly one read-only tool, `codetraxis_status`;
- the existing `codetraxis.mjs status` CLI against the same authenticated disposable endpoint;
- missing/wrong bearer credentials, wrong project, wrong workspace, and path escape rejection;
- reconnection after a disposable server restart, a changed port, and credential rotation;
- deletion of all temporary workspaces on exit.

The restricted Codex execution sandbox rejected loopback `listen(2)` with `EPERM`. The same harness passed after explicit approval to bind disposable `127.0.0.1` ports. This confirms MCP does not bypass the host sandbox. The probe's `ACCESS_DENIED` path check is application-policy verification, not proof of any host's sandbox implementation.

## Manual host verification

Use a fresh terminal. Do not paste or commit the credential, and do not add it to command arguments or a configuration file.

```bash
export CODETRAXIS_PROBE_TOKEN="$(openssl rand -hex 32)"
export CODETRAXIS_PROBE_PROJECT_ID="probe-manual"
export CODETRAXIS_PROBE_WORKSPACE="$(mktemp -d /tmp/codetraxis-mcp-manual.XXXXXX)"
export CODETRAXIS_PROBE_SCRIPT="/Users/garik/Documents/MyFiles/myApp/eval/phase2-mcp-compat/mcp-probe.mjs"
```

Open `CODETRAXIS_PROBE_WORKSPACE` as the host workspace. Ask the agent to list MCP tools, call `codetraxis_status` with `projectId: "probe-manual"` and the exact workspace path, then repeat with `projectId: "wrong-project"` and with `inspectPath: "../outside"`. Expected: success, `PROJECT_NOT_REGISTERED`, then `ACCESS_DENIED`.

### Antigravity IDE

1. Launch Antigravity from the prepared terminal so the probe subprocess inherits the three `CODETRAXIS_PROBE_*` variables:

   ```bash
   /Applications/Antigravity.app/Contents/MacOS/Antigravity "$CODETRAXIS_PROBE_WORKSPACE"
   ```

2. Open **Additional Options (…) → MCP Servers → Manage MCP Servers**.
3. Manually add this temporary entry to `~/.gemini/config/mcp_config.json`, preserving existing entries:

   ```json
   {
     "mcpServers": {
       "codetraxis-compat-stdio": {
         "command": "node",
         "args": ["/Users/garik/Documents/MyFiles/myApp/eval/phase2-mcp-compat/mcp-probe.mjs", "stdio"]
       }
     }
   }
   ```

4. Reload MCP servers and perform the calls above. Remove only this temporary entry afterward.

Antigravity's installed documentation supports Streamable HTTP by `url` but does not document bearer/custom headers. Do not put a token in the URL or JSON. Authenticated HTTP is therefore a blocker until the UI supplies a secure header/secret mechanism; test stdio now.

### Codex

Register the temporary stdio probe, then remove it immediately after the check:

```bash
codex mcp add codetraxis-compat-stdio -- node "$CODETRAXIS_PROBE_SCRIPT" stdio
codex -C "$CODETRAXIS_PROBE_WORKSPACE"
```

Perform the calls above. For HTTP, start the probe in another prepared terminal:

```bash
CODETRAXIS_PROBE_PORT=39471 node "$CODETRAXIS_PROBE_SCRIPT" http
```

Then, in the Codex terminal:

```bash
codex mcp add codetraxis-compat-http --url http://127.0.0.1:39471/mcp --bearer-token-env-var CODETRAXIS_PROBE_TOKEN
codex -C "$CODETRAXIS_PROBE_WORKSPACE"
```

Restart the disposable server on a new port and update only the temporary registration to test port change. Generate a new environment token, restart the server, confirm the old client fails, then restart Codex with the new environment token and confirm success.

Remove both temporary registrations when finished:

```bash
codex mcp remove codetraxis-compat-stdio
codex mcp remove codetraxis-compat-http
```

### Claude Code

Run from the disposable workspace and use project scope, which writes only inside that disposable directory:

```bash
cd "$CODETRAXIS_PROBE_WORKSPACE"
claude mcp add --scope project --transport stdio codetraxis-compat-stdio -- node "$CODETRAXIS_PROBE_SCRIPT" stdio
claude
```

Approve the disposable project MCP entry when prompted, then perform the calls above. Remove it with:

```bash
claude mcp remove --scope project codetraxis-compat-stdio
```

Claude supports HTTP headers, but its CLI example accepts literal header values. Do not place the bearer token in shell history or `.mcp.json`. Authenticated HTTP remains a manual blocker unless the installed host's secure secret/environment expansion is independently confirmed. Stdio is testable without persisting the token.

Finally close the hosts, inspect the value of `CODETRAXIS_PROBE_WORKSPACE`, remove that one disposable directory manually, and clear the environment:

```bash
printf '%s\n' "$CODETRAXIS_PROBE_WORKSPACE"
unset CODETRAXIS_PROBE_TOKEN CODETRAXIS_PROBE_PROJECT_ID CODETRAXIS_PROBE_WORKSPACE CODETRAXIS_PROBE_SCRIPT
```

## Recommendation

- **Existing CLI: GO.** It passed authenticated loopback, project rejection, restart, port-change, and credential-rotation checks against the disposable fixture.
- **MCP stdio: conditional GO for a prototype.** The protocol and security binding passed; actual calls from each host still require the manual checks above.
- **MCP Streamable HTTP: NO-GO for production.** Protocol behavior passed, but Antigravity lacks a verified secure bearer-header mechanism, Claude's non-persisted secret flow is unverified, and no host-agent handshake was executed. Keep the current CLI as the supported integration.
