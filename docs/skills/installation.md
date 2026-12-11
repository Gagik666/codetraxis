# Install CodeTraxis Agent Skills

For Antigravity, select **Native MCP (stdio)** in the dashboard. Tokenless HTTP access is optional. Follow the [MCP activation and verification steps](mcp-antigravity.md).

For direct tokenless REST, choose **+ Add Agent** (or **+ AI Skills**), select the local hosts, and check **Enable tokenless read-only navigation** before clicking **Install Selected**. Runtime Debug Agent is optional. The project must already be open in CodeTraxis. The installation writes `SKILL.md`, `references/rest-api.md`, and `metadata.json` with the local address and project ID. The verification badge checks managed files and frontmatter. Host discovery and reachability require a separate host-side test.

Consent is project-wide and lasts for the server process. **Revoke local navigation** disables it without deleting files. Disconnecting any installed Skill in the dashboard also revokes tokenless access for that project. Re-enable it explicitly if other local hosts should continue using it. Removing files outside the dashboard does not revoke server consent.

| Local host | Workspace Skill folder |
| --- | --- |
| Codex and Antigravity | `.agents/skills/codetraxis/` |
| Claude Code | `.claude/skills/codetraxis/` |
| Cursor | `.cursor/skills/codetraxis/` |
| Kiro | `.kiro/skills/codetraxis/` |

The main application still supports `codetraxis skill generate|install|update|status|uninstall`. Use `codetraxis skill --help` for options. Upgrade or uninstall removes obsolete unmodified managed files, including former executables. Modified legacy executables and custom files are preserved. Codex and Antigravity share ownership of their folder. Existing databases are preserved.

Launch the host in the same workspace and run the [REST smoke test](antigravity-acceptance.md) using its own HTTP or terminal tool. For a direct REST connection with tokenless access disabled, use the [authenticated API](usage.md).

If sandbox networking blocks a direct Navigation API request, use that AI host's supported command-approval mechanism. Ask the user to approve only the specific HTTP command and the generated Skill's bound `127.0.0.1:PORT` endpoint, explaining that it calls the local read-only CodeTraxis Navigation API. Run the request only after approval. Approval workflows differ by host; Antigravity can use its native per-command prompt when required. Never disable the sandbox globally, request persistent unrestricted permissions, or bypass a denial. If approval is denied or unavailable, report the limitation.
