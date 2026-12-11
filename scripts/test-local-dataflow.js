#!/usr/bin/env node

const assert = require("node:assert/strict");
const { BabelParserAdapter } = require("../server/dist/utils/indexer/parsers/babelParserAdapter");
const { analyzeLocalDataflow } = require("../server/dist/utils/indexer/knowledge/localDataflow");
const { performance } = require("node:perf_hooks");
const rssBefore = process.memoryUsage().rss;
const started = performance.now();

function parse(source) {
  const result = new BabelParserAdapter().parse({
    relativePath: "local-dataflow.ts",
    language: "typescript",
    sourceText: source,
  });
  assert.equal(result.status, "completed", JSON.stringify(result.diagnostics));
  return result.astDocument;
}

function span(source, needle, occurrence = 0) {
  let start = -1;
  for (let index = 0; index <= occurrence; index++) start = source.indexOf(needle, start + 1);
  assert.notEqual(start, -1, `missing ${needle} occurrence ${occurrence}`);
  return [start, start + needle.length];
}

const joinedSource = `
async function flow(flag: boolean, seed: number) {
  let value = seed;
  if (flag) {
    value = 1;
  } else {
    value = 2;
  }
  await target(value);
  value = 99;
}
`;
const joinedSpan = span(joinedSource, "target(value)");
const joined = analyzeLocalDataflow(parse(joinedSource), joinedSpan[0], joinedSpan[1]);
assert.equal(joined.cfg.formalControlDependence, true);
assert(joined.cfg.nodes > 0 && joined.cfg.edges > 0 && joined.cfg.iterations > 0);
const valueDefinitions = joined.reachingDefinitions.filter((item) => item.name === "value");
assert.equal(valueDefinitions.filter((item) => item.kind === "assignment").length, 2);
assert(!valueDefinitions.some((item) => item.startOffset === joinedSource.indexOf("value = 99")));
assert(joined.callsiteBindings.some((item) => item.name === "value" && item.reachingDefinitionIds.length === 2));
assert.equal(joined.awaitBoundaries.length, 1);

const argumentOrderSource = `
function argumentOrder(input: number) {
  target(input = 5);
}
`;
const argumentOrderSpan = span(argumentOrderSource, "target(input = 5)");
const argumentOrder = analyzeLocalDataflow(parse(argumentOrderSource), argumentOrderSpan[0], argumentOrderSpan[1]);
assert(argumentOrder.reachingDefinitions.some((item) => item.name === "input" && item.kind === "assignment"));

const initializerCallSource = `
function initializerCall(input: number) {
  const result = target(input);
  return result;
}
`;
const initializerCallSpan = span(initializerCallSource, "target(input)");
const initializerCall = analyzeLocalDataflow(parse(initializerCallSource), initializerCallSpan[0], initializerCallSpan[1]);
assert(initializerCall.reachingDefinitions.some((item) => item.name === "input" && item.kind === "parameter"));

const controlledSource = `
function controlled(flag: boolean, input: number) {
  let selected = input;
  if (flag) {
    target(selected);
  }
}
`;
const controlledSpan = span(controlledSource, "target(selected)");
const controlled = analyzeLocalDataflow(parse(controlledSource), controlledSpan[0], controlledSpan[1]);
assert(controlled.controlDependencies.some((item) => item.kind === "if_condition" && item.polarity === "true" && item.semantics === "formal_control_dependence"));

const loopSource = `
function looping(active: boolean, initial: number) {
  let count = initial;
  while (active) {
    count += 1;
    if (count > 4) break;
    continue;
  }
  target(count);
}
`;
const loopSpan = span(loopSource, "target(count)");
const loop = analyzeLocalDataflow(parse(loopSource), loopSpan[0], loopSpan[1]);
assert(loop.reachingDefinitions.some((item) => item.name === "count" && item.kind === "assignment"));
assert(loop.cfg.iterations > 1);

const branchExpressionSource = `
function expressions(flag: boolean, left: boolean, a: number, b: number) {
  const selected = flag ? a : b;
  left && target(selected);
}
`;
const expressionSpan = span(branchExpressionSource, "target(selected)");
const expressions = analyzeLocalDataflow(parse(branchExpressionSource), expressionSpan[0], expressionSpan[1]);
assert(expressions.controlDependencies.some((item) => item.kind === "short_circuit_condition"));
assert(expressions.reachingDefinitions.some((item) => item.name === "selected"));

const abruptSource = `
function abrupt(flag: boolean) {
  if (flag) return;
  let value = 4;
  target(value);
  throw new Error("after");
}
`;
const abruptSpan = span(abruptSource, "target(value)");
const abrupt = analyzeLocalDataflow(parse(abruptSource), abruptSpan[0], abruptSpan[1]);
assert(abrupt.controlDependencies.some((item) => item.kind === "if_condition" && item.polarity === "false"));
assert(abrupt.reachingDefinitions.some((item) => item.name === "value"));

const unreachableSource = `
function unreachable(input: number) {
  return input;
  target(input);
}
`;
const unreachableSpan = span(unreachableSource, "target(input)");
const unreachable = analyzeLocalDataflow(parse(unreachableSource), unreachableSpan[0], unreachableSpan[1]);
assert.equal(unreachable.reachingDefinitions.length, 0);

const switchSource = `
function switching(kind: string) {
  let result = 0;
  switch (kind) {
    case "a": result = 1;
    case "b": result = 2; break;
    default: result = 3;
  }
  target(result);
}
`;
const switchSpan = span(switchSource, "target(result)");
const switching = analyzeLocalDataflow(parse(switchSource), switchSpan[0], switchSpan[1]);
assert(switching.reachingDefinitions.filter((item) => item.name === "result").length >= 2);

const shadowSource = `
function shadowing(input: number) {
  let value = input;
  {
    let value = 8;
    target(value);
  }
  value = 9;
}
`;
const shadowSpan = span(shadowSource, "target(value)");
const shadowing = analyzeLocalDataflow(parse(shadowSource), shadowSpan[0], shadowSpan[1]);
const shadowBindings = shadowing.callsiteBindings.filter((item) => item.name === "value");
assert.equal(shadowBindings.length, 1);
assert(shadowing.reachingDefinitions.every((item) => item.name !== "value" || item.bindingId === shadowBindings[0].bindingId));

const conservativeSource = `
async function conservative(flag: boolean, state: { value: number }) {
  let local = 0;
  const closure = () => { local = 7; };
  try {
    state.value = 2;
    if (flag) throw new Error("x");
    local++;
  } catch (error) {
    local = 3;
  } finally {
    local += 1;
  }
  await target(local);
}
`;
const conservativeSpan = span(conservativeSource, "target(local)");
const conservative = analyzeLocalDataflow(parse(conservativeSource), conservativeSpan[0], conservativeSpan[1]);
assert.equal(conservative.status, "conservative");
assert.equal(conservative.cfg.formalControlDependence, false);
assert(conservative.unsupportedSemantics.some((item) => item.includes("finally")));
assert(conservative.unsupportedSemantics.some((item) => item.includes("member")));
assert(conservative.unsupportedSemantics.some((item) => item.includes("closure")));
assert(conservative.reachingDefinitions.some((item) => item.name === "local" && item.kind === "update"));

const unicodeSource = `function unicode(Δ: number) { const emoji = "😀"; target(Δ); }`;
const unicodeSpan = span(unicodeSource, "target(Δ)");
const unicode = analyzeLocalDataflow(parse(unicodeSource), unicodeSpan[0], unicodeSpan[1]);
assert(unicode.reachingDefinitions.some((item) => item.name === "Δ" && item.kind === "parameter"));

const cancelledController = new AbortController();
cancelledController.abort();
const cancelled = analyzeLocalDataflow(parse(controlledSource), controlledSpan[0], controlledSpan[1], cancelledController.signal);
assert.equal(cancelled.status, "cancelled");

const hugeStatements = Array.from({ length: 430 }, (_, index) => `let item${index} = ${index};`).join("\n");
const limitedSource = `function limited(flag: boolean) { ${hugeStatements}\ntarget(flag); }`;
const limitedSpan = span(limitedSource, "target(flag)");
const limited = analyzeLocalDataflow(parse(limitedSource), limitedSpan[0], limitedSpan[1]);
assert.equal(limited.status, "limited");
assert(limited.omissions.includes("cfg_or_fixed_point_limit_reached"));
assert.equal(limited.coverage.enumeration, "partial");

assert.deepEqual(analyzeLocalDataflow(parse(joinedSource), joinedSpan[0], joinedSpan[1]), joined);

console.log(JSON.stringify({
  cfgNodes: joined.cfg.nodes,
  cfgEdges: joined.cfg.edges,
  iterations: joined.cfg.iterations,
  definitions: joined.reachingDefinitions.length,
  formalControlDependencies: controlled.controlDependencies.length,
  limitedNodes: limited.cfg.nodes,
  latencyMs: Number((performance.now() - started).toFixed(2)),
  payloadBytes: Buffer.byteLength(JSON.stringify(joined)),
  rssDeltaBytes: process.memoryUsage().rss - rssBefore,
}));
console.log("Bounded Local Dataflow regression: PASS");
