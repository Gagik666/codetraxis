# Intelligent code navigation

For Antigravity, see [native MCP setup, tool contracts and the comparison protocol](mcp-antigravity.md).

CodeTraxis serves one live project index through a shared query service. Rust owns SQLite retrieval and graph traversal. The Context Engine ranks evidence and verifies excerpts against current source.

| Capability | Direct REST request under `/api/navigation/v1` |
| --- | --- |
| Navigate | `POST /context` with `{projectId, query, view: "navigation"}` |
| Inspect a symbol | `GET /symbols/:symbolId?projectId=…` |
| Inspect a file | `POST /files/context` with `{projectId, fileId}` or `{projectId, relativePath}` |
| Inspect a relationship | `POST /graph/path` with `{projectId, fromNodeId, toNodeId, includeSource: true}` |
| ContextPack | `POST /context` with `{projectId, query}` |
| Knowledge and graph | `POST /search`, `POST /graph/neighbors` |
| Find symbols | `POST /symbols/find` with `{projectId, query}` |
| References | `GET /symbols/:symbolId/references?projectId=…` |
| Inspect caller source | `GET /symbols/:symbolId/references?projectId=…&includeSource=true&limit=3` |
| Continue at an advertised item | `POST /context/continue` with `{projectId, cursor, maxTokens}` |
| Literal search | `POST /literals/search` with `{projectId, query}` |
| File dependencies | `GET /files/:fileId/dependencies?projectId=…` or `/dependents` |
| Readiness | `GET /status?projectId=…` |

Navigate returns a `navigation` map with ranked files, symbols, candidate entry points, indexed declaration ranges, verified source ranges, relationships, and coverage limits. Inspect returns the matching entity and verified excerpts when available. ContextPack returns task-specific `contextPack` evidence. Static paths identify indexed relationships. Runtime evidence can establish observations when available.

For a workflow, start with one ContextPack carrying the full question. Follow a returned symbol ID when a specific caller is missing. With `includeSource=true`, references can include up to three short redacted source excerpts tied to reference IDs and indexed fingerprints. `referencesWithoutSource` counts returned references without a delivered excerpt. For a missing fact advertised in `continuation.preview.later`, submit the matching entry's cursor and the preview's token budget to fetch a page starting there. Other entries remain available via the original cursor.

POST requests require JSON with the exact enabled project ID. GET requests require it in the query. Unknown parameters, runtime flags, and structured tasks are rejected on this static surface. The authenticated `/api/skills/v1` interface remains available for existing integrations, structured tasks, and runtime operations.

Tokenless access trusts every local process able to reach the endpoint. The server checks the actual loopback socket peer and loopback Host, rejects forwarded and browser-origin requests, and serves only the listed read-only routes. It applies the shared query timeout, response cap, concurrency and rate controls independently of authenticated traffic. No management, credential, arbitrary file, database, or runtime control operation is available on this surface.

Host sandbox approval does not change those API boundaries. When sandbox networking blocks a direct request, the generated Skill tells the agent to use its host's native command-approval mechanism for the exact HTTP command and bound loopback endpoint only, identify the target as the local read-only CodeTraxis Navigation API, and wait for explicit approval. It does not authorize global sandbox changes, persistent unrestricted permissions, automatic bypasses, or management API access. A denial or unavailable approval is reported as a host limitation.

See [installation](installation.md) for consent and revocation, and the [Antigravity acceptance test](antigravity-acceptance.md) for the direct REST workflow.
Deferred obligation metadata with `deliveryScope: "initial_page"` describes the
original ContextPack or Navigate response. Its verification and enumeration
describe the frozen query snapshot. Its delivered and deferred counts describe
which proof was present on the first page, even when the metadata arrives later.
For cumulative delivery, count distinct matching proof identities across the
initial response and continuation evidence. Replaying a cursor adds no new proof.
An omission with a retry cursor does not deliver the omitted item.
