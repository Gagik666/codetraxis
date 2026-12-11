# Phase 7E-C evaluation harness

This directory contains the provider-neutral, offline-validated part of the
Phase 7E-C benchmark. It intentionally does not invoke a paid model.

## Run offline validation

```bash
node eval/phase7ec/test-harness.mjs
```

`manifest.json` pins the repository snapshot, project ID, static ContextPack
budget, conditions, and the 20 selected task IDs. Ground truth remains in the
existing Phase 8.1 Halper dataset and must be loaded only by the post-session
scorer. A provider process receives task text, never the gold record.

## Enforced gateways

The provider integration must expose only adapter methods accepted by
`assertToolAllowed()`:

- A: `repo.search`, `repo.read`, `repo.list`.
- B0/B1: the same repository adapters plus the four bounded CodeTraxis adapters.

No condition receives an unrestricted shell. Repository adapters must call
`assertReadOnlyPath()` and enforce bounded result/read sizes. B fallbacks are
classified by `classifyToolCall()` and must appear in the JSONL trace.

B1 adds the generic evidence-sufficiency instruction: stop retrieval when the
exact target, requested relationships, source locations, provenance, and all
material ambiguities are already resolved; otherwise issue the smallest
targeted follow-up. B0 keeps existing guidance.

## Provider adapter contract

Before real execution, configure a fixed provider/model/reasoning setting and
an authorized budget in `manifest.json`. Each fresh session must append JSONL
events for model requests/responses and tool calls/results. Provider usage is
stored verbatim and normalized to `inputTokens`, `outputTokens`,
`cachedInputTokens`, `reasoningTokens`, and `totalTokens`; unsupported values
remain `null`. `totalTokens` is never reconstructed from text length.

Required event metadata: run/task/group IDs, timestamps, provider/model/config,
input and response byte sizes, success/error code, duration, fallback flag,
final answer, and provider usage. Secrets and authorization headers must never
be written to traces.

Final answers use a structured claims envelope (`files`, `symbols`,
`directCallers`, `edges`) so `scoreStructuredAnswer()` can compare them with
gold deterministically after the session. Natural-language answers may remain
in the trace, but are not treated as unreviewed rubric truth.

Real Stage B/C execution remains disabled until provider access, exact model
identity, complete usage telemetry, fresh-session support, and spending budget
are explicitly available.
