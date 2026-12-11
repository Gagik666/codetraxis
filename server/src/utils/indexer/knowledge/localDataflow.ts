import type { NormalizedAstDocument, NormalizedAstNode } from "../parsers/parserTypes";

export const LOCAL_DATAFLOW_VERSION = 1;
const MAX_CFG_NODES = 400;
const MAX_CFG_EDGES = 1_200;
const MAX_FIXED_POINT_ITERATIONS = 64;
const MAX_SLICE_DEFINITIONS = 32;
const MAX_FUNCTION_AST_NODES = 5_000;

type Completion = "normal" | "return" | "throw" | "break" | "continue";

interface CfgNode {
  id: number;
  ast: NormalizedAstNode | null;
  kind: string;
  successors: Set<number>;
  predecessors: Set<number>;
  edgeLabels: Map<number, string>;
  completion: Completion;
}

interface Binding {
  id: string;
  name: string;
  declaration: NormalizedAstNode;
  scope: Scope;
  kind: "parameter" | "var" | "let" | "const" | "catch" | "function";
}

interface Scope {
  id: string;
  node: NormalizedAstNode;
  parent: Scope | null;
  functionScope: Scope;
  bindings: Map<string, Binding>;
  children: Scope[];
}

export interface LocalDefinitionEvidence {
  definitionId: string;
  bindingId: string;
  name: string;
  kind: Binding["kind"] | "assignment" | "update";
  startOffset: number;
  endOffset: number;
  line: number;
  reason: "parameter" | "reaches_callsite" | "reaches_predicate" | "recursive_dependency";
}

export interface LocalControlEvidence {
  cfgNodeId: number;
  kind: string;
  startOffset: number;
  endOffset: number;
  line: number;
  polarity: string;
  semantics: "formal_control_dependence" | "structural_conservative";
}

export interface LocalDataflowSlice {
  analysisVersion: number;
  status: "verified" | "conservative" | "unsupported" | "limited" | "cancelled";
  functionSpan: { startOffset: number; endOffset: number; startLine: number; endLine: number } | null;
  cfg: {
    nodes: number;
    edges: number;
    iterations: number;
    formalControlDependence: boolean;
  };
  reachingDefinitions: LocalDefinitionEvidence[];
  controlDependencies: LocalControlEvidence[];
  callsiteBindings: Array<{ bindingId: string; name: string; reachingDefinitionIds: string[] }>;
  awaitBoundaries: Array<{ startOffset: number; endOffset: number; line: number }>;
  coverage: {
    verification: "verified" | "conservative" | "unsupported" | "stale";
    enumeration: "exhausted" | "partial" | "unsupported";
    selection: "complete" | "partial" | "not_applicable";
    omittedReasons: string[];
  };
  unsupportedSemantics: string[];
  omissions: string[];
  limitations: string[];
}

interface BuildContext {
  nodes: CfgNode[];
  exitId: number;
  breakTargets: number[];
  continueTargets: number[];
  unsupported: Set<string>;
  controlUnsupported: Set<string>;
  limited: boolean;
}

interface Definition {
  id: string;
  binding: Binding;
  node: NormalizedAstNode;
  kind: LocalDefinitionEvidence["kind"];
  dependencies: Set<string>;
}

const child = (node: NormalizedAstNode, key: string): NormalizedAstNode | null =>
  node.c?.find((item) => item.k === key) ?? null;
const children = (node: NormalizedAstNode, key: string): NormalizedAstNode[] =>
  node.c?.filter((item) => item.k === key) ?? [];
const contains = (node: NormalizedAstNode, start: number, end: number): boolean =>
  typeof node.s === "number" && typeof node.e === "number" && node.s <= start && node.e >= end;
const line = (node: NormalizedAstNode): number => node.l?.[0] ?? 1;

function findPath(root: NormalizedAstNode, start: number, end: number): NormalizedAstNode[] {
  let best: NormalizedAstNode[] = [];
  const stack: Array<{ node: NormalizedAstNode; path: NormalizedAstNode[] }> = [{ node: root, path: [] }];
  let visits = 0;
  while (stack.length > 0 && visits++ < 100_000) {
    const current = stack.pop()!;
    if (!contains(current.node, start, end)) continue;
    const next = [...current.path, current.node];
    if (next.length > best.length) best = next;
    for (const nested of current.node.c ?? []) stack.push({ node: nested, path: next });
  }
  return best;
}

function isFunction(node: NormalizedAstNode): boolean {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"].includes(node.t);
}

function functionAstWithinLimit(root: NormalizedAstNode): boolean {
  const stack = [root];
  let count = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++count > MAX_FUNCTION_AST_NODES) return false;
    if (isFunction(current) && current !== root) continue;
    for (const nested of current.c ?? []) stack.push(nested);
  }
  return true;
}

function addNode(ctx: BuildContext, ast: NormalizedAstNode | null, kind: string, completion: Completion = "normal"): number {
  if (ctx.nodes.length >= MAX_CFG_NODES) {
    ctx.limited = true;
    return ctx.exitId;
  }
  const id = ctx.nodes.length;
  ctx.nodes.push({ id, ast, kind, successors: new Set(), predecessors: new Set(), edgeLabels: new Map(), completion });
  return id;
}

function connect(ctx: BuildContext, from: number, to: number, label = "normal"): void {
  if (from === to && from === ctx.exitId) return;
  const source = ctx.nodes[from];
  const target = ctx.nodes[to];
  if (!source || !target) return;
  if (!source.successors.has(to) && edgeCount(ctx) >= MAX_CFG_EDGES) {
    ctx.limited = true;
    return;
  }
  source.successors.add(to);
  source.edgeLabels.set(to, label);
  target.predecessors.add(from);
}

function edgeCount(ctx: BuildContext): number {
  return ctx.nodes.reduce((sum, node) => sum + node.successors.size, 0);
}

function buildSequence(ctx: BuildContext, statements: NormalizedAstNode[], next: number): number {
  let entry = next;
  for (let index = statements.length - 1; index >= 0; index--) entry = buildStatement(ctx, statements[index]!, entry);
  return entry;
}

function buildExpressionControl(ctx: BuildContext, expression: NormalizedAstNode, next: number): number {
  if (expression.t === "ConditionalExpression") {
    const test = child(expression, "test");
    const consequent = child(expression, "consequent");
    const alternate = child(expression, "alternate");
    if (!test || !consequent || !alternate) return next;
    const condition = addNode(ctx, test, "ternary_condition");
    const yes = buildExpressionControl(ctx, consequent, next);
    const no = buildExpressionControl(ctx, alternate, next);
    connect(ctx, condition, yes, "true");
    connect(ctx, condition, no, "false");
    return condition;
  }
  if (expression.t === "LogicalExpression") {
    const left = child(expression, "left");
    const right = child(expression, "right");
    if (!left || !right) return next;
    const condition = addNode(ctx, left, "short_circuit_condition");
    const rightEntry = buildExpressionControl(ctx, right, next);
    const operator = typeof expression.m?.operator === "string" ? expression.m.operator : "unknown";
    connect(ctx, condition, rightEntry, operator === "&&" ? "truthy" : operator === "||" ? "falsy" : "nullish");
    connect(ctx, condition, next, operator === "&&" ? "falsy" : operator === "||" ? "truthy" : "non_nullish");
    return condition;
  }
  const kind = expression.t === "AwaitExpression"
    ? "await"
    : expression.t === "CallExpression" || expression.t === "OptionalCallExpression" || expression.t === "NewExpression"
      ? "call_invoke"
      : expression.t === "AssignmentExpression"
        ? "assignment"
        : expression.t === "UpdateExpression"
          ? "update"
          : "expression";
  const evaluated = addNode(ctx, expression, kind);
  connect(ctx, evaluated, next);
  let entry = evaluated;
  const orderedChildren = (expression.c ?? []).filter((nested) => {
    if (expression.t === "AssignmentExpression" && nested.k === "left" && nested.t === "Identifier") return false;
    if (expression.t === "UpdateExpression" && nested.k === "argument" && nested.t === "Identifier") return false;
    return !["typeParameters", "typeArguments", "typeAnnotation"].includes(nested.k ?? "");
  });
  for (let index = orderedChildren.length - 1; index >= 0; index--) {
    entry = buildExpressionControl(ctx, orderedChildren[index]!, entry);
  }
  return entry;
}

function buildStatement(ctx: BuildContext, statement: NormalizedAstNode, next: number): number {
  if (ctx.limited) return next;
  if (statement.t === "BlockStatement" || statement.t === "Program") {
    return buildSequence(ctx, children(statement, "body"), next);
  }
  if (statement.t === "IfStatement") {
    const test = child(statement, "test");
    const consequent = child(statement, "consequent");
    if (!test || !consequent) return next;
    const condition = addNode(ctx, test, "if_condition");
    connect(ctx, condition, buildStatement(ctx, consequent, next), "true");
    const alternate = child(statement, "alternate");
    connect(ctx, condition, alternate ? buildStatement(ctx, alternate, next) : next, "false");
    return condition;
  }
  if (["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"].includes(statement.t)) {
    const test = child(statement, "test") ?? child(statement, "right") ?? child(statement, "left") ?? statement;
    const condition = addNode(ctx, test, "loop_condition");
    const update = child(statement, "update");
    const updateEntry = update ? buildExpressionControl(ctx, update, condition) : condition;
    ctx.breakTargets.push(next);
    ctx.continueTargets.push(updateEntry);
    const body = child(statement, "body");
    let bodyEntry = body ? buildStatement(ctx, body, updateEntry) : updateEntry;
    if (statement.t === "ForInStatement" || statement.t === "ForOfStatement") {
      const iterationTarget = child(statement, "left");
      if (iterationTarget?.t === "VariableDeclaration") bodyEntry = buildStatement(ctx, iterationTarget, bodyEntry);
      else if (iterationTarget) ctx.unsupported.add("for-in/of assignment to an existing or destructured binding is conservatively unsupported");
    }
    ctx.breakTargets.pop();
    ctx.continueTargets.pop();
    connect(ctx, condition, bodyEntry, "true");
    connect(ctx, condition, next, "false");
    if (statement.t === "DoWhileStatement") return bodyEntry;
    const initializer = child(statement, "init");
    if (!initializer) return condition;
    return initializer.t === "VariableDeclaration"
      ? buildStatement(ctx, initializer, condition)
      : buildExpressionControl(ctx, initializer, condition);
  }
  if (statement.t === "SwitchStatement") {
    const discriminant = child(statement, "discriminant") ?? statement;
    const dispatch = addNode(ctx, discriminant, "switch_dispatch");
    const cases = children(statement, "cases");
    ctx.breakTargets.push(next);
    let following = next;
    const entries: Array<{ entry: number; label: string }> = [];
    for (let index = cases.length - 1; index >= 0; index--) {
      const item = cases[index]!;
      const entry = buildSequence(ctx, children(item, "consequent"), following);
      entries.unshift({ entry, label: child(item, "test") ? `case:${index}` : "default" });
      following = entry;
    }
    ctx.breakTargets.pop();
    for (const item of entries) connect(ctx, dispatch, item.entry, item.label);
    if (!entries.some((item) => item.label === "default")) connect(ctx, dispatch, next, "no_match");
    return dispatch;
  }
  if (statement.t === "TryStatement") {
    const block = child(statement, "block");
    const handler = child(statement, "handler");
    const finalizer = child(statement, "finalizer");
    const afterFinally = finalizer ? buildStatement(ctx, finalizer, next) : next;
    const protectedRegionStart = ctx.nodes.length;
    const tryEntry = block ? buildStatement(ctx, block, afterFinally) : afterFinally;
    const entry = addNode(ctx, statement, "try_dispatch");
    connect(ctx, entry, tryEntry, "try");
    if (handler) connect(ctx, entry, buildStatement(ctx, handler, afterFinally), "conservative_exception");
    if (finalizer) {
      for (const protectedNode of ctx.nodes.slice(protectedRegionStart)) {
        if (protectedNode.completion !== "normal") connect(ctx, protectedNode.id, afterFinally, `finally_after_${protectedNode.completion}`);
      }
    }
    const exceptionLimitation = "exception edges from arbitrary expressions are conservatively summarized at the try boundary";
    ctx.unsupported.add(exceptionLimitation);
    ctx.controlUnsupported.add(exceptionLimitation);
    if (finalizer) {
      const finallyLimitation = "abrupt completion overridden or resumed by finally is reported conservatively";
      ctx.unsupported.add(finallyLimitation);
      ctx.controlUnsupported.add(finallyLimitation);
    }
    return entry;
  }
  if (statement.t === "VariableDeclaration") {
    let entry = next;
    const declarations = children(statement, "declarations");
    for (let index = declarations.length - 1; index >= 0; index--) {
      const declaration = declarations[index]!;
      const effect = addNode(ctx, declaration, "declaration");
      connect(ctx, effect, entry);
      const initializer = child(declaration, "init");
      entry = initializer ? buildExpressionControl(ctx, initializer, effect) : effect;
    }
    return entry;
  }
  if (statement.t === "ReturnStatement" || statement.t === "ThrowStatement") {
    const kind: Completion = statement.t === "ReturnStatement" ? "return" : "throw";
    const id = addNode(ctx, statement, statement.t === "ReturnStatement" ? "return" : "throw", kind);
    connect(ctx, id, ctx.exitId, kind);
    const argument = child(statement, "argument");
    return argument ? buildExpressionControl(ctx, argument, id) : id;
  }
  if (statement.t === "BreakStatement" || statement.t === "ContinueStatement") {
    const completion: Completion = statement.t === "BreakStatement" ? "break" : "continue";
    const id = addNode(ctx, statement, completion, completion);
    const targets = completion === "break" ? ctx.breakTargets : ctx.continueTargets;
    const target = targets.length > 0 ? targets[targets.length - 1] : undefined;
    if (target === undefined) {
      const limitation = `unresolved ${completion} target`;
      ctx.unsupported.add(limitation);
      ctx.controlUnsupported.add(limitation);
    }
    connect(ctx, id, target ?? ctx.exitId, completion);
    return id;
  }
  if (statement.t === "LabeledStatement" || statement.t === "WithStatement" || statement.t === "YieldExpression") {
    const limitation = `${statement.t} control flow is unsupported`;
    ctx.unsupported.add(limitation);
    ctx.controlUnsupported.add(limitation);
  }
  const expression = child(statement, "expression");
  if (expression) return buildExpressionControl(ctx, expression, next);
  const id = addNode(ctx, statement, statement.t);
  connect(ctx, id, next);
  return id;
}

function createScopes(functionNode: NormalizedAstNode): { root: Scope; scopeByNode: Map<NormalizedAstNode, Scope> } {
  const root = {} as Scope;
  Object.assign(root, { id: `scope:${functionNode.s ?? 0}`, node: functionNode, parent: null, functionScope: root, bindings: new Map(), children: [] });
  const scopeByNode = new Map<NormalizedAstNode, Scope>([[functionNode, root]]);
  const declare = (scope: Scope, node: NormalizedAstNode, name: string, kind: Binding["kind"]): void => {
    if (!name || scope.bindings.has(name)) return;
    const binding: Binding = { id: `binding:${functionNode.s ?? 0}:${node.s ?? 0}:${name}`, name, declaration: node, scope, kind };
    scope.bindings.set(name, binding);
  };
  for (const parameter of children(functionNode, "params")) if (parameter.t === "Identifier" && parameter.n) declare(root, parameter, parameter.n, "parameter");
  const walk = (node: NormalizedAstNode, scope: Scope): void => {
    let current = scope;
    if (node !== functionNode && (node.t === "BlockStatement" || node.t === "CatchClause" || ["ForStatement", "ForInStatement", "ForOfStatement"].includes(node.t))) {
      current = { id: `scope:${functionNode.s ?? 0}:${node.s ?? 0}`, node, parent: scope, functionScope: root, bindings: new Map(), children: [] };
      scope.children.push(current);
      scopeByNode.set(node, current);
    }
    if (node.t === "VariableDeclaration") {
      const declaredKind = node.m?.kind === "var" ? "var" : node.m?.kind === "const" ? "const" : "let";
      for (const declaration of children(node, "declarations")) {
        const id = child(declaration, "id");
        if (id?.t === "Identifier" && id.n) declare(declaredKind === "var" ? root : current, id, id.n, declaredKind);
      }
    } else if (node.t === "FunctionDeclaration") {
      const id = child(node, "id");
      if (id?.n) declare(current, id, id.n, "function");
      if (node !== functionNode) return;
    } else if (node.t === "CatchClause") {
      const parameter = child(node, "param");
      if (parameter?.n) declare(current, parameter, parameter.n, "catch");
    } else if (isFunction(node) && node !== functionNode) {
      return;
    }
    for (const nested of node.c ?? []) walk(nested, current);
  };
  for (const nested of functionNode.c ?? []) if (nested.k !== "params" && nested.k !== "id") walk(nested, root);
  return { root, scopeByNode };
}

function scopeAt(root: Scope, offset: number): Scope {
  for (const nested of root.children) {
    if (contains(nested.node, offset, offset)) return scopeAt(nested, offset);
  }
  return root;
}

function resolveBinding(scope: Scope, name: string): Binding | null {
  let current: Scope | null = scope;
  while (current) {
    const binding = current.bindings.get(name);
    if (binding) return binding;
    current = current.parent;
  }
  return null;
}

function identifierReads(node: NormalizedAstNode): NormalizedAstNode[] {
  const out: NormalizedAstNode[] = [];
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isFunction(current) && current !== node) continue;
    if (current.t === "Identifier" && current.n && !["id", "left", "key", "property", "label"].includes(current.k ?? "")) out.push(current);
    for (const nested of current.c ?? []) stack.push(nested);
  }
  return out;
}

function collectDefinitions(functionNode: NormalizedAstNode, rootScope: Scope): { definitions: Definition[]; unknown: Set<string> } {
  const definitions: Definition[] = [];
  const unknown = new Set<string>();
  const add = (binding: Binding, node: NormalizedAstNode, kind: Definition["kind"], value?: NormalizedAstNode | null, readsPrevious = false): void => {
    const dependencies = new Set<string>();
    if (readsPrevious) dependencies.add(binding.id);
    if (value) for (const read of identifierReads(value)) {
      const resolved = resolveBinding(scopeAt(rootScope, read.s ?? 0), read.n!);
      if (resolved) dependencies.add(resolved.id);
    }
    definitions.push({ id: `definition:${binding.id}:${node.s ?? 0}`, binding, node, kind, dependencies });
  };
  for (const binding of rootScope.bindings.values()) if (binding.kind === "parameter") add(binding, binding.declaration, "parameter");
  const stack = [functionNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isFunction(node) && node !== functionNode) {
      unknown.add("nested closure bodies are not traversed; captured writes may affect escaped state");
      continue;
    }
    if (node.t === "VariableDeclarator") {
      const id = child(node, "id");
      const init = child(node, "init");
      if (id?.t === "Identifier" && id.n) {
        const binding = resolveBinding(scopeAt(rootScope, id.s ?? 0), id.n);
        if (binding) add(binding, node, binding.kind, init);
      } else if (id) unknown.add("destructuring definitions are conservatively unsupported");
    } else if (node.t === "AssignmentExpression" || node.t === "UpdateExpression") {
      const target = child(node, node.t === "AssignmentExpression" ? "left" : "argument");
      if (target?.t === "Identifier" && target.n) {
        const binding = resolveBinding(scopeAt(rootScope, target.s ?? 0), target.n);
        if (binding) {
          const assignmentOperator = typeof node.m?.operator === "string" ? node.m.operator : "=";
          add(binding, node, node.t === "UpdateExpression" ? "update" : "assignment", child(node, "right"), node.t === "UpdateExpression" || assignmentOperator !== "=");
        }
      } else if (target) unknown.add("member, destructuring, or dynamic writes may alias state and are not killed");
    } else if (node.t === "CallExpression" || node.t === "OptionalCallExpression" || node.t === "NewExpression") {
      unknown.add("unknown calls may mutate aliased objects; local scalar bindings are not killed");
    }
    for (const nested of node.c ?? []) stack.push(nested);
  }
  return { definitions, unknown };
}

function transferSets(ctx: BuildContext, definitions: Definition[]): { inSets: Array<Set<string>>; ownerByDefinition: Map<string, number>; iterations: number; limited: boolean } {
  const byId = new Map(definitions.map((definition) => [definition.id, definition]));
  const defsByBinding = new Map<string, Set<string>>();
  for (const definition of definitions) {
    const set = defsByBinding.get(definition.binding.id) ?? new Set<string>();
    set.add(definition.id);
    defsByBinding.set(definition.binding.id, set);
  }
  const gens = ctx.nodes.map(() => new Set<string>());
  const ownerByDefinition = new Map<string, number>();
  for (const definition of definitions) {
    const owner = ctx.nodes
      .filter((node) => node.ast && contains(node.ast, definition.node.s ?? 0, definition.node.e ?? definition.node.s ?? 0))
      .sort((left, right) => ((left.ast!.e ?? 0) - (left.ast!.s ?? 0)) - ((right.ast!.e ?? 0) - (right.ast!.s ?? 0)))[0];
    if (owner) {
      gens[owner.id]!.add(definition.id);
      ownerByDefinition.set(definition.id, owner.id);
    }
  }
  const inSets = ctx.nodes.map(() => new Set<string>());
  const outSets = ctx.nodes.map(() => new Set<string>());
  let iterations = 0;
  let changed = true;
  while (changed && iterations++ < MAX_FIXED_POINT_ITERATIONS) {
    changed = false;
    for (const node of ctx.nodes) {
      const incoming = new Set<string>();
      for (const predecessor of node.predecessors) for (const definition of outSets[predecessor]!) incoming.add(definition);
      const outgoing = new Set(incoming);
      for (const generated of gens[node.id]!) {
        const bindingId = byId.get(generated)!.binding.id;
        for (const killed of defsByBinding.get(bindingId) ?? []) outgoing.delete(killed);
        outgoing.add(generated);
      }
      if (!setEqual(inSets[node.id]!, incoming)) { inSets[node.id] = incoming; changed = true; }
      if (!setEqual(outSets[node.id]!, outgoing)) { outSets[node.id] = outgoing; changed = true; }
    }
  }
  return { inSets, ownerByDefinition, iterations, limited: changed };
}

function setEqual<T>(left: Set<T>, right: Set<T>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}

function computeControlDependence(ctx: BuildContext): Map<number, Array<{ controller: number; label: string }>> | null {
  if (ctx.controlUnsupported.size > 0 || ctx.limited) return null;
  const all = new Set(ctx.nodes.map((node) => node.id));
  const postdom = ctx.nodes.map((node) => node.id === ctx.exitId ? new Set([ctx.exitId]) : new Set(all));
  let changed = true;
  let iterations = 0;
  while (changed && iterations++ < MAX_FIXED_POINT_ITERATIONS) {
    changed = false;
    for (const node of ctx.nodes) {
      if (node.id === ctx.exitId) continue;
      const successors = [...node.successors];
      if (successors.length === 0) return null;
      const intersection = new Set(postdom[successors[0]!]!);
      for (const successor of successors.slice(1)) for (const value of [...intersection]) if (!postdom[successor]!.has(value)) intersection.delete(value);
      intersection.add(node.id);
      if (!setEqual(postdom[node.id]!, intersection)) { postdom[node.id] = intersection; changed = true; }
    }
  }
  if (changed) return null;
  const ipdom = new Map<number, number>();
  for (const node of ctx.nodes) {
    const candidates = [...postdom[node.id]!].filter((value) => value !== node.id);
    candidates.sort((a, b) => postdom[b]!.size - postdom[a]!.size);
    if (candidates[0] !== undefined) ipdom.set(node.id, candidates[0]);
  }
  const dependencies = new Map<number, Array<{ controller: number; label: string }>>();
  for (const controller of ctx.nodes) for (const successor of controller.successors) {
    if (postdom[controller.id]!.has(successor)) continue;
    let runner: number | undefined = successor;
    const stop = ipdom.get(controller.id);
    const seen = new Set<number>();
    while (runner !== undefined && runner !== stop && !seen.has(runner)) {
      seen.add(runner);
      const list = dependencies.get(runner) ?? [];
      list.push({ controller: controller.id, label: controller.edgeLabels.get(successor) ?? "unknown" });
      dependencies.set(runner, list);
      runner = ipdom.get(runner);
    }
  }
  return dependencies;
}

function enclosingCfgNode(ctx: BuildContext, start: number, end: number): CfgNode | null {
  return ctx.nodes
    .filter((node) => node.ast && contains(node.ast, start, end))
    .sort((a, b) => ((a.ast!.e ?? 0) - (a.ast!.s ?? 0)) - ((b.ast!.e ?? 0) - (b.ast!.s ?? 0)))[0] ?? null;
}

export function analyzeLocalDataflow(
  document: NormalizedAstDocument,
  callsiteStart: number,
  callsiteEnd: number,
  signal?: AbortSignal
): LocalDataflowSlice {
  const limitations = [
    "Static may-analysis does not prove runtime execution or path feasibility.",
    "Only intraprocedural scalar lexical bindings are resolved precisely.",
  ];
  if (signal?.aborted) return emptyResult("cancelled", ["analysis_cancelled"], limitations);
  const path = findPath(document.root, callsiteStart, callsiteEnd);
  const functionNode = [...path].reverse().find(isFunction);
  if (!functionNode) return emptyResult("unsupported", ["callsite_has_no_enclosing_function"], limitations);
  if (!functionAstWithinLimit(functionNode)) return emptyResult("limited", ["function_ast_node_limit_reached"], limitations);
  const body = child(functionNode, "body");
  if (!body) return emptyResult("unsupported", ["function_body_unavailable"], limitations);

  const exit: CfgNode = { id: 0, ast: null, kind: "exit", successors: new Set(), predecessors: new Set(), edgeLabels: new Map(), completion: "normal" };
  const ctx: BuildContext = { nodes: [exit], exitId: 0, breakTargets: [], continueTargets: [], unsupported: new Set(), controlUnsupported: new Set(), limited: false };
  const entry = buildStatement(ctx, body, ctx.exitId);
  const entryNode = addNode(ctx, functionNode, "entry");
  connect(ctx, entryNode, entry);
  if (signal?.aborted) return emptyResult("cancelled", ["analysis_cancelled"], limitations);

  const { root } = createScopes(functionNode);
  const collected = collectDefinitions(functionNode, root);
  for (const item of collected.unknown) ctx.unsupported.add(item);
  const reaching = transferSets(ctx, collected.definitions);
  if (reaching.limited) ctx.limited = true;
  const callAst = [...path].reverse().find((node) => node.t === "CallExpression" || node.t === "OptionalCallExpression") ?? path[path.length - 1]!;
  const callNode = ctx.nodes.find((node) => node.kind === "call_invoke" && node.ast === callAst)
    ?? enclosingCfgNode(ctx, callsiteStart, callsiteEnd);
  if (!callNode) return emptyResult("unsupported", ["callsite_not_mapped_to_cfg"], limitations);
  const bindings = new Map<string, Binding>();
  const predicateBindingIds = new Set<string>();
  for (const read of identifierReads(callAst)) {
    const binding = resolveBinding(scopeAt(root, read.s ?? callsiteStart), read.n!);
    if (binding) bindings.set(binding.id, binding);
  }
  const callValueStack = [...(callAst.c ?? [])];
  while (callValueStack.length > 0) {
    const current = callValueStack.pop()!;
    if (current.t === "AssignmentExpression" || current.t === "UpdateExpression") {
      const target = child(current, current.t === "AssignmentExpression" ? "left" : "argument");
      if (target?.t === "Identifier" && target.n) {
        const binding = resolveBinding(scopeAt(root, target.s ?? callsiteStart), target.n);
        if (binding) bindings.set(binding.id, binding);
      }
    }
    if (!isFunction(current)) for (const nested of current.c ?? []) callValueStack.push(nested);
  }
  const controls = computeControlDependence(ctx);
  const controlItems = controls?.get(callNode.id) ?? [];
  for (const item of controlItems) {
    const ast = ctx.nodes[item.controller]?.ast;
    if (!ast) continue;
    for (const read of identifierReads(ast)) {
      const binding = resolveBinding(scopeAt(root, read.s ?? 0), read.n!);
      if (binding) {
        bindings.set(binding.id, binding);
        predicateBindingIds.add(binding.id);
      }
    }
  }

  const selected = new Map<string, { definition: Definition; reason: LocalDefinitionEvidence["reason"] }>();
  const queue: Array<{ binding: Binding; reason: LocalDefinitionEvidence["reason"]; atNodeId: number }> = [...bindings.values()].map((binding) => ({ binding, reason: predicateBindingIds.has(binding.id) ? "reaches_predicate" : "reaches_callsite", atNodeId: callNode.id }));
  while (queue.length > 0 && selected.size < MAX_SLICE_DEFINITIONS) {
    const current = queue.shift()!;
    const candidates = collected.definitions.filter((definition) => definition.binding.id === current.binding.id && reaching.inSets[current.atNodeId]!.has(definition.id));
    for (const definition of candidates) {
      if (selected.has(definition.id)) continue;
      selected.set(definition.id, { definition, reason: definition.kind === "parameter" ? "parameter" : current.reason });
      for (const dependency of definition.dependencies) {
        const next = collected.definitions.find((candidate) => candidate.binding.id === dependency)?.binding;
        const ownerNodeId = reaching.ownerByDefinition.get(definition.id);
        if (next && ownerNodeId !== undefined) queue.push({ binding: next, reason: "recursive_dependency", atNodeId: ownerNodeId });
      }
    }
  }

  const omissions: string[] = [];
  if (selected.size >= MAX_SLICE_DEFINITIONS) omissions.push("definition_slice_limit_reached");
  if (ctx.limited) omissions.push("cfg_or_fixed_point_limit_reached");
  if (!controls) omissions.push("formal_control_dependence_unavailable");
  const controlDependencies: LocalControlEvidence[] = controlItems.flatMap((item) => {
    const node = ctx.nodes[item.controller];
    if (!node?.ast) return [];
    return [{ cfgNodeId: item.controller, kind: node.kind, startOffset: node.ast.s ?? 0, endOffset: node.ast.e ?? 0, line: line(node.ast), polarity: item.label, semantics: "formal_control_dependence" as const }];
  });
  if (!controls) {
    for (const ancestor of path) if (["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchCase", "WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"].includes(ancestor.t)) {
      const predicate = child(ancestor, "test") ?? child(ancestor, "left") ?? ancestor;
      controlDependencies.push({ cfgNodeId: -1, kind: ancestor.t, startOffset: predicate.s ?? 0, endOffset: predicate.e ?? 0, line: line(predicate), polarity: "unknown", semantics: "structural_conservative" });
    }
  }
  const definitionEvidence = [...selected.values()].map(({ definition, reason }) => ({ definitionId: definition.id, bindingId: definition.binding.id, name: definition.binding.name, kind: definition.kind, startOffset: definition.node.s ?? 0, endOffset: definition.node.e ?? 0, line: line(definition.node), reason }));
  const awaitBoundaries = path.filter((node) => node.t === "AwaitExpression").map((node) => ({ startOffset: node.s ?? 0, endOffset: node.e ?? 0, line: line(node) }));
  return {
    analysisVersion: LOCAL_DATAFLOW_VERSION,
    status: ctx.limited ? "limited" : ctx.unsupported.size > 0 || !controls ? "conservative" : "verified",
    functionSpan: { startOffset: functionNode.s ?? 0, endOffset: functionNode.e ?? 0, startLine: functionNode.l?.[0] ?? 1, endLine: functionNode.l?.[2] ?? 1 },
    cfg: { nodes: ctx.nodes.length, edges: edgeCount(ctx), iterations: reaching.iterations, formalControlDependence: controls !== null },
    reachingDefinitions: definitionEvidence,
    controlDependencies,
    callsiteBindings: [...bindings.values()].map((binding) => ({ bindingId: binding.id, name: binding.name, reachingDefinitionIds: definitionEvidence.filter((definition) => definition.bindingId === binding.id).map((definition) => definition.definitionId) })),
    awaitBoundaries,
    coverage: {
      verification: ctx.limited || ctx.unsupported.size > 0 || !controls ? "conservative" : "verified",
      enumeration: ctx.limited ? "partial" : "exhausted",
      selection: omissions.includes("definition_slice_limit_reached") ? "partial" : "complete",
      omittedReasons: [...omissions, ...ctx.unsupported],
    },
    unsupportedSemantics: [...ctx.unsupported].sort(),
    omissions,
    limitations,
  };
}

function emptyResult(status: LocalDataflowSlice["status"], omissions: string[], limitations: string[]): LocalDataflowSlice {
  return { analysisVersion: LOCAL_DATAFLOW_VERSION, status, functionSpan: null, cfg: { nodes: 0, edges: 0, iterations: 0, formalControlDependence: false }, reachingDefinitions: [], controlDependencies: [], callsiteBindings: [], awaitBoundaries: [], coverage: { verification: status === "unsupported" ? "unsupported" : "conservative", enumeration: status === "unsupported" ? "unsupported" : "partial", selection: "not_applicable", omittedReasons: omissions }, unsupportedSemantics: [], omissions, limitations };
}
