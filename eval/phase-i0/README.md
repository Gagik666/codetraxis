# I.0 manual pilot

Run `node eval/phase-i0/prepare.mjs /path/to/isolated/server/dist` from the checkout.
The preparation tested here used build digest
`658e1d9e8028b84c265bc66367774f24ecf6fce0a8fc8fc4116890339c440b21`.
Keep the printed controller directory private. It contains eight independently copied
workspaces, four paired prompts and a seeded schedule. Each task has one repetition.

## Execution

Use the isolation and gateway setup in [the manual host protocol](../phase9a/ANTIGRAVITY.md)
with the generated eight-row control file. Record one model configuration outside the
workspaces before starting: host version, provider/model revision, reasoning, temperature,
output cap, cache policy, timeout and available usage export. Stop if matching the two
arms requires a different model or unapproved paid usage.

For each row open only its project directory in a fresh read-only session. Paste its
prompt verbatim. Disable memory, web, unrestricted shell, parent paths and other tools.
A gets list/search/read. B adds the Phase 9A CodeTraxis gateways with a disposable
loopback instance, explicit project ID, isolated index of this copy, 4,000 estimated
tokens per evidence page and runtime disabled. Expose continuation through the context
gateway. Wait for index readiness before timing. Log setup time separately.

Start the timer at prompt submission and stop at final answer or timeout. Save answer,
tool inventory, raw requests/results, timestamps and provider usage outside the workspace.
Validate each record with Phase 9A's validateRunRecord and result schema. Keep failed
runs. Record tool calls including failures and retries, continuation requests and
successful pages, distinct directly read paths, and repeated successful reads
(total read calls minus distinct paths). Also list unique evidence paths returned by
search or CodeTraxis separately. Keep provider fields null without an authoritative
session export; context estimates are not usage.

## Private scoring after sessions close

Blind the scorer to arm and timing. Use the Phase 9A hidden rubrics for discover
(endpoint_trace_orders), workflow (trigger_checkout_retry) and impact
(dependency_impact_api_error). For locate, score against the frozen declaration of
apiRequest in src/shared/apiClient.ts, starting at line 20 and ending at 60,
returning Promise<T>. Record each missing required claim, unsupported assertion and
incorrect citation. Score correctness, completeness and citation accuracy separately
on 0–1 scales; apply the common 45/35/20 weights. Report paired differences for all
four tasks, including time and tool costs. Do not infer statistical significance.

For an unsuccessful B answer, trace each missing fact from planner output through
anchor, candidate, graph discovery, verification, serialized page, and tool result
actually seen by the agent. Record the earliest observed loss with its trace or page
ID. Mark unobserved stages unknown. Treat an omission after receipt as interpretation;
record an available but unfetched continuation separately. If the agent never invokes
CodeTraxis, record tool non-use. A runs can establish navigation or interpretation
failures only. Prioritize follow-up work by repeated losses that change answer scores.
