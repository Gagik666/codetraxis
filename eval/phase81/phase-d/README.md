# Phase D retrieval baseline

This is a service-level evaluation of the Phase C implementation. The inputs are the frozen task prompts, three isolated source snapshots, and fresh per-dataset SQLite stores. The scoring probes use ground truth to inspect the index. Only the original prompt and the requested budget enter the production query. No search hints, expected identifiers, oracle focus paths, or provider calls enter retrieval.

## Reproduction

Use the workspace matching the digest in `results/identity.json`. The manifest covers tracked and nonignored untracked files, with deletions marked, excluding this evaluation directory. Git HEAD alone cannot reproduce the uncommitted Phase C implementation. The build digest includes the native binding. Each source fingerprint includes relative paths and file contents or symlink targets. Use a private temporary directory and the already installed toolchains. Replace the Halper path with the authorized local repository.

```sh
D=$(mktemp -d)
mkdir -p "$D/server/dist/native" "$D/halper" "$D/nmf"
ln -s "$PWD/node_modules" "$D/node_modules"
ln -s "$PWD/server/node_modules" "$D/server/node_modules"
server/node_modules/.bin/tsc -p server --outDir "$D/server/dist"
CARGO_TARGET_DIR="$D/rust" cargo build --release --locked --offline --manifest-path native/codetraxis-core/Cargo.toml
cp "$D/rust/release/libcodetraxis_core.dylib" "$D/server/dist/native/codetraxis_core.node"
cp -R eval/phase81/benchmark-workspace "$D/storefront"
git -C ../Halper/updatedSdk archive 112308e9f3c5a5667bab10bce8e5cd7272c8122a | tar -x -C "$D/halper"
git clone --no-checkout https://github.com/nmf-earth/nmf-app.git "$D/nmf-git"
git -C "$D/nmf-git" archive 51e955284c48fa17243f0016d78aba1b9690dfe3 | tar -x -C "$D/nmf"
E=eval/phase81/phase-d
for dataset in storefront nmf halper; do
  case "$dataset" in storefront) spec=tasks-and-ground-truth;; *) spec="$dataset-tasks-and-ground-truth";; esac
  node "$E/evaluate.cjs" "$D/server/dist" "$D/$dataset" "$D/baseline-$dataset" "eval/phase81/$spec.json" "$E/results/$dataset.json" || exit 1
done
python3 "$E/summarize.py"
python3 "$E/identity.py" "$D"
```

The recorded run used the cached isolated Cargo target and a blob-filtered NMF clone followed by checkout of the pinned commit. The registered Halper working tree had four local status entries. The evaluation uses the committed archive. Fresh project roots may change ID-based tie breaks. Latency and RSS vary across runs.

## Reading the results

Each dataset file has one row per task, view, and budget. `summary.json` uses unweighted means within each split. File and symbol identity follow the supplied relative paths and unqualified names. Ambiguous names can therefore score a hit on the wrong declaration. A verified edge has a stricter identity including both paths, both names, type, and source line. Ground truth is a labeled subset of project evidence, so precision measures agreement with that subset.

- `search60` and `withoutGraph60` compare independent public knowledge searches with the same limit. The per-item set difference measures net contribution at that window. `candidate` captures the knowledge search actually used by the task, before later literal and focus merges.
- `rawRankedFiles` scores internal pre-publication relevantFiles. `rankedFiles` scores the public ranked file list. `first` and `cumulative` count identifiable files and symbols across the principal evidence collections, including verified relationship endpoints. Their order is first encounter in the evaluator's documented field traversal. Use rankedFiles for file ranking quality. Candidate edges have no verification metric.
- `pathProxy` counts adjacent pairs of labeled edges sharing an exact intermediate file and symbol, with both verified edges delivered. It measures reconstructible two-edge paths. No frozen dataset provides an exhaustive list of paths. Storefront's file dependencies carry no typed symbol-call labels. Indexed dependency hits and fingerprinted line-range coverage are separate diagnostics. There are no criticality weights.
- `counts` preserves numeric engine counters when emitted. Navigate has no equivalent full verified/discovered ledger. Deferred and omission metadata are excluded from evidence hits. An oversized item's retry notice does not count as delivery. Each cursor is drained at the original budget. Inspect follow-ups are outside this run.
- `itemStages` and `loss` use zero-based ordinals into the task's ordered expectations. The first absent observable boundary is diagnostic. A native lexical hit missing from the ranked candidate window can reflect filters, deduplication, or ranking. A missing candidate cannot distinguish planner vocabulary from missing retrieval lanes. Absent exact resolved records can reflect extractor limitations, resolution, or fixture drift. Later literal/graph lanes can recover earlier misses.
- Service envelopes include apiVersion and are measured in serialized UTF-8 bytes. Estimated tokens are ceil(bytes/4). Timing covers first-page orchestration and verification with cleared knowledge caches and warmed storage, once per condition. Continuation bytes are separate. CPU is process CPU delta. Peak RSS is the process lifetime high-water mark, including indexing. These are neither wire timings nor provider usage telemetry.

Architecture and impact are Storefront tasks 1 and 4. The isolated verified-navigation, Phase 10B retrieval, and Phase 10C ranking/graph contracts also passed. The navigation contract verified both typed calls, rejected the ambiguous symbol, and returned four continuation pages with zero duplicate edges or broad retrieval calls.

Historical 10B/10C Storefront selected-file figures refer to raw relevantFiles at 2,000 tokens. The historical candidate measure uses limit 60. Public first-page and cumulative evidence recall have different denominators and projection rules. Historical reports do not establish matching private source hashes or comparable process-lifetime peak RSS.
