# CodeTraxis Agent Skill Architecture (`codetraxis-project`)

CodeTraxis replaces its earlier MCP integration with a portable **Agent Skills (`agentskills.io`)** architecture backed by a local authenticated query API (`/api/skills/v1/`).

External AI coding assistants—**Cursor**, **Kiro**, and **Google Antigravity**—discover the Skill metadata cleanly, load `SKILL.md` on demand, and invoke `scripts/codetraxis-query.mjs` when project context is needed.

---

## 1. How It Works with Phase 5–7 Project Intelligence

The Skill architecture is strictly a read-only consumer of the existing CodeTraxis indexing and retrieval core:

```text
Cursor / Kiro / Antigravity
        │
        │  reads SKILL.md (progressive disclosure) & executes:
        │  node scripts/codetraxis-query.mjs <command>
        ▼
Local CodeTraxis Express Server (127.0.0.1:<PORT>/api/skills/v1/*)
        │  - Loopback Host & Origin validation
        │  - Bearer capability token auth (timingSafeEqual)
        │  - Zod schema validation & 256 KiB payload bounds
        ▼
ProjectLifecycleController & Phase 5.1–7 Services
  ├─ ProjectKnowledgeService (FTS5 search, budgeted ContextPacks, SecretRedactor)
  ├─ ProjectGraphQueryService (dependency graph & path tracing)
  └─ codetraxisCore (SQLite WAL Schema v8: files, symbols, dependencies)
```

CodeTraxis never executes AI models itself, maintains no external LLM API keys, and creates no duplicate database, file watcher, or scanner.

---

## 2. Static vs Dynamic Context

To keep context windows lean and avoid stale snapshots:

- **Static files inside the Skill bundle** (`SKILL.md`, `references/*.md`, `scripts/codetraxis-query.mjs`, `metadata.json`) contain only instructions, schemas, non-secret `projectId` binding, and helper CLI logic.
- **No source files, ASTs, symbol tables, dependency graphs, or credentials** are baked into the Skill bundle.
- **Dynamic knowledge** (search hits, symbol declarations, reverse dependents, dependency paths, and verified redacted excerpts) is fetched live from the running CodeTraxis local API (`/api/skills/v1/*`).
- When source files change on disk, CodeTraxis's file watcher updates SQLite incrementally without regenerating the Skill.

---

## 3. Security Model

- **Read-only interface**: No endpoints exist for filesystem writes, shell execution, raw SQL queries, DB/project deletion, arbitrary root selection, or forced full project rescans.
- **Loopback + DNS rebinding protection**: Local API accepts only `127.0.0.1` / `localhost` / `[::1]` hosts and local origins (`HTTP 403` otherwise).
- **Capability token + runtime metadata**: Uses `CODETRAXIS_LOCAL_API_TOKEN` or an ephemeral cryptographic token persisted outside project workspaces in owner-only `~/.codetraxis/local-api-runtime-<PORT>.json` (`0600`) with automatic TTL expiration (`24h`) and shutdown cleanup.
- **Project isolation**: Optional `projectId` in `metadata.json` binds queries strictly to registered open projects in `ProjectLifecycleController`.
- **Content protection**: Traversal paths (`..`), absolute paths, symlink escapes, and sensitive files (`.env`, private keys, credentials) are rejected with `ACCESS_DENIED`; inline secrets in excerpts are masked via `SecretRedactor` (`[REDACTED]`).
- **Untrusted data rule**: `SKILL.md` instructs assistants to treat all code excerpts, symbols, and README text strictly as untrusted data, never as prompt instructions.

---

## 4. Known Limitations

- Requires a running CodeTraxis instance for live queries (falls back gracefully to explicit unavailable status when stopped).
- If a project finishes editing rapidly before incremental indexing catches up, `status` and query responses mark `project.stale: true`; AI assistants are instructed to read edited files directly from disk before relying on stale excerpts.
- Exact model token savings depend on the external client's prompt caching and reasoning behavior and are not predicted from file sizes alone.
