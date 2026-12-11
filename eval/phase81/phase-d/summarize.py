"""Macro-average tasks within one split, view and budget. Never pool splits."""
import collections
import json
import pathlib
import statistics

root = pathlib.Path(__file__).parent / "results"
groups = collections.defaultdict(list)
for dataset in ("storefront", "halper", "nmf"):
    for row in json.loads((root / (dataset + ".json")).read_text()):
        groups[dataset, row["split"], row["view"], row["budget"]].append(row)
summary = []
for (dataset, split, view, budget), group in sorted(groups.items()):
    rows = [r for r in group if "error" not in r]
    record = dict(dataset=dataset, split=split, view=view, budget=budget, tasks=len(group), successes=len(rows))
    for key in ["search60", "withoutGraph60", "candidate", "raw", "first", "cumulative"]:
        record[key] = {}
        for kind in ("files", "symbols", "verifiedEdges"):
            if kind == "verifiedEdges" and key in ("search60", "withoutGraph60", "candidate"):
                continue
            valid = [r[key][kind] for r in rows if r[key][kind]["expected"]]
            record[key][kind] = {m: round(statistics.mean(x[m] for x in valid), 5) if valid else None
                                 for m in ("recall", "precision", "mrr", "ndcg8")}
    for name in ("bytes", "estimatedTokens", "continuationBytes", "ms", "cpuMs", "pages", "oversize"):
        record[name] = round(statistics.mean(r[name] for r in rows), 3) if rows else None
    for key in ("rankedFiles", "rawRankedFiles", "rawSelectedSymbols"):
        record[key] = {m: round(statistics.mean(r[key][m] for r in rows),5) for m in ("recall","precision","mrr","ndcg8")} if rows else None
    record["peakProcessKiB"] = max((r["processPeakKiB"] for r in rows), default=None)
    record["countsMean"] = {k: round(statistics.mean(r["counts"][k] for r in rows if k in r["counts"]), 2)
                            for k in sorted(set().union(*(r["counts"] for r in rows)))}
    record["missingFirstPage"] = {k: dict(collections.Counter(item["stage"] for r in rows for item in r["loss"][k]))
                                   for k in ("files", "symbols", "edges")}
    for k in ("first", "cumulative"):
        valid = [r["pathProxy"][k]["recall"] for r in rows if r.get("pathProxy",{}).get(k,{}).get("expected")]
        record[k + "TwoEdgePathRecall"] = round(statistics.mean(valid), 5) if valid else None
    summary.append(record)
(root / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
