# Provider token telemetry decision

Current local status: no provider adapter or paid API credentials are configured. Antigravity's ordinary answer UI is not treated as exact token telemetry unless it exports documented per-request usage fields.

Supported exact sources, in preference order:

1. **Gemini Enterprise / Antigravity inference-response logs.** With administrator-enabled Metadata logging, correlate all requests for one session using `trajectory_id`; retain `request_id` for deduplication. Sum the log's `promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `thoughtsTokenCount`, and authoritative `totalTokenCount` per request. Cached tokens are already a subset of prompt tokens and must not be added again.
2. **Provider response usage metadata exposed by an approved host export.** For direct Gemini/Vertex responses this is `usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, optional cached/thought/tool-use fields, and `totalTokenCount`). This benchmark does not configure or call a paid API; use this route only if Antigravity provides the original metadata for the manual session.
3. **Host-provided exact session export.** Accept only if it identifies model, session/trajectory, requests and provider-defined usage fields. Record the raw export alongside the normalized record. A quota percentage, context-window gauge, billing estimate, tokenizer estimate or UI character count is not actual usage.

If none is available, all provider token fields stay `null`, `source` is `unavailable`, and token comparison is **INCONCLUSIVE**. ContextPack estimates remain in `heuristicContextTokens` and are never merged with provider usage.
