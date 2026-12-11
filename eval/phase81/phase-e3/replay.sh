#!/bin/sh
# Run from repository root against the isolated Storefront copy.
set -eu
out=eval/phase81/phase-e3/results
fixture=/tmp/codetraxis-phase-e3/sf-e3
db=/tmp/codetraxis-phase-e3/db-sf-e3
export NODE_PATH="$PWD/node_modules:$PWD/server/node_modules"
for arm in baseline current; do
  dist=server/dist
  if [ "$arm" = baseline ]; then dist=/tmp/codetraxis-phase-e2/server/dist; fi
  node eval/phase81/phase-d/evaluate.cjs "$dist" "$fixture" "$db" eval/phase81/tasks-and-ground-truth.json "$out/$arm.json"
  node eval/phase81/phase-e3/anchors.cjs "$dist" "$fixture" "$db" "$out/$arm-anchors.json"
done
