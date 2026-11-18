# Installing & Managing the CodeTraxis Agent Skill

CodeTraxis follows the open **Agent Skills (`SKILL.md`)** directory format and manages installations into **Cursor**, **Kiro**, and **Google Antigravity** through the `codetraxis skill` CLI without modifying global IDE configs or requiring MCP.

---

## 1. Prerequisites

1. Build CodeTraxis (`npm run build`) or use the installed `codetraxis` binary.
2. Start CodeTraxis for your target repository so it indexes and opens the local skills query API (`/api/skills/v1/`):
   ```bash
   codetraxis /path/to/your-project
   ```

---

## 2. Quick Installation

Run from inside your target repository (or pass `--project /path/to/your-project`):

```bash
# Install for Cursor (.cursor/skills/codetraxis-project/)
codetraxis skill install --client cursor

# Install for Kiro (.kiro/skills/codetraxis-project/)
codetraxis skill install --client kiro

# Install for Google Antigravity (.agents/skills/codetraxis-project/)
codetraxis skill install --client antigravity

# Install for all three clients at once
codetraxis skill install --client all
```

### Supported Client Paths

| Client | Workspace Installation Path |
| --- | --- |
| **Cursor** | `.cursor/skills/codetraxis-project/` |
| **Kiro** | `.kiro/skills/codetraxis-project/` |
| **Google Antigravity** | `.agents/skills/codetraxis-project/` |

All installed copies use the identical portable `codetraxis-project/` layout:

```text
codetraxis-project/
├── SKILL.md
├── scripts/
│   └── codetraxis-query.mjs
├── references/
│   ├── usage-guide.md
│   ├── query-examples.md
│   └── response-schema.md
└── metadata.json
```

---

## 3. All CLI Management Commands

### Generate standalone bundle (without copying to IDE directories)
```bash
codetraxis skill generate --project . --out ./.codetraxis/skills/codetraxis-project
```

### Check installation & runtime status
```bash
codetraxis skill status --project .
codetraxis skill status --project . --json
```

### Update installed Skills safely
Updates CodeTraxis-managed files when template/schema versions advance (refuses to overwrite user-modified files unless `--force` is passed):
```bash
codetraxis skill update --project .
codetraxis skill update --client cursor --force
```

### Preview changes (`--dry-run`)
```bash
codetraxis skill install --client all --dry-run
codetraxis skill uninstall --client cursor --dry-run
```

### Uninstall safely
Removes **only** CodeTraxis-managed files recorded in `metadata.json`. Never deletes parent `.cursor/skills/`, `.kiro/skills/`, or `.agents/skills/` folders or unrelated custom skills:
```bash
codetraxis skill uninstall --client cursor
codetraxis skill uninstall --client all
```

---

## 4. Migrating from Previous MCP Setup (Phase 8)

If you previously configured CodeTraxis under MCP (`http://127.0.0.1:3333/mcp`):

1. Manually remove `"codetraxis"` from any client MCP JSON config you edited (`~/.cursor/mcp.json`, `.cursor/mcp.json`, `~/.kiro/settings/mcp.json`, `~/.gemini/config/mcp_config.json`, or `.agents/mcp_config.json`).
2. Remove `CODETRAXIS_MCP_TOKEN` / `CODETRAXIS_MCP_ENABLED` from shell startup files if set, and optionally clean old `~/.codetraxis/mcp-runtime-*.json` files.
3. Install the replacement Skill via `codetraxis skill install --client <cursor|kiro|antigravity|all>`.
