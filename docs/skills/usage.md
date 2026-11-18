# Using the CodeTraxis Agent Skill

Once installed in your workspace (`.cursor/skills/codetraxis-project/`, `.kiro/skills/codetraxis-project/`, or `.agents/skills/codetraxis-project/`), AI assistants automatically discover `SKILL.md` and can invoke its helper CLI when solving codebase tasks.

---

## 1. Invoking the Skill from Chat

Examples in Cursor, Kiro, or Antigravity:

- *"Use the CodeTraxis Skill to explain the project architecture and entry points."*
- *"Use `codetraxis-project` to trace where `apiRequest` errors are handled and list all dependents."*
- *"Find the authentication symbols and checkout flow before changing `AuthContext`."*

---

## 2. Helper CLI Reference (`scripts/codetraxis-query.mjs`)

Run inside the installed Skill directory (or pass the script path relative to workspace):

| Command | Purpose | Example |
| --- | --- | --- |
| `status` | Verify CodeTraxis connectivity, stage readiness & freshness | `node scripts/codetraxis-query.mjs status` |
| `overview` | Compact project overview ContextPack | `node scripts/codetraxis-query.mjs overview --max-tokens 2000` |
| `search` | FTS5 knowledge search with filters | `node scripts/codetraxis-query.mjs search --query "checkout" --types symbol,file --limit 15` |
| `context` | Task-focused ContextPack with optional focus paths/symbols | `node scripts/codetraxis-query.mjs context --query "JWT verify" --focus-paths src/auth.ts --max-tokens 4000` |
| `symbol` | Exact symbol context by ID or name search | `node scripts/codetraxis-query.mjs symbol --name "AuthProvider" --exported-only` |
| `file` | File classification, symbols, imports, exports & excerpt | `node scripts/codetraxis-query.mjs file --path "src/shared/apiClient.ts"` |
| `dependencies` | Outgoing dependencies of a file | `node scripts/codetraxis-query.mjs dependencies --path "src/hooks/useAuth.ts"` |
| `dependents` | Reverse dependents importing/re-exporting a file | `node scripts/codetraxis-query.mjs dependents --path "src/shared/apiClient.ts"` |
| `graph-path` | Bounded shortest path between two indexed files/nodes | `node scripts/codetraxis-query.mjs graph-path --from "src/App.tsx" --to "src/apiClient.ts" --depth 4` |

Common flags: `--project-id <id>`, `--port <port>`, `--timeout <ms>`, `--help`.

---

## 3. Handling Stale Index & Project Binding

- **Stale index**: When files are being re-indexed incrementally, `status` and query outputs report `project.stale: true` and list `staleStages`. The helper prints a warning to `stderr` so the assistant knows to verify edited files directly from disk rather than trusting stale snippets.
- **Invalid or copied Skill binding**: If a Skill directory containing a bound `projectId` in `metadata.json` is copied to another repository, CodeTraxis rejects cross-project queries with `PROJECT_NOT_REGISTERED`. Re-run:
  ```bash
  codetraxis skill install --client <client> --force
  ```
  inside the new repository to rebind `metadata.json`.

---

## 4. Troubleshooting

| Error Code | Cause & Fix |
| --- | --- |
| `SERVER_UNAVAILABLE` | CodeTraxis is not running or runtime file is missing. Start `codetraxis .` in the repository. |
| `RUNTIME_EXPIRED` / `UNAUTHORIZED` | Local token expired (`>24h`) or mismatched `CODETRAXIS_LOCAL_API_TOKEN`. Restart CodeTraxis. |
| `PROJECT_INDEX_NOT_READY` | Startup stages are still finishing; wait briefly and retry `status`. |
| `ACCESS_DENIED` | Attempted access to `.env`, private keys, absolute paths, `..` traversal, or external symlink. |
| `PROJECT_NOT_REGISTERED` | Skill is bound to another `projectId` or closed project; re-run `codetraxis skill install --force`. |
