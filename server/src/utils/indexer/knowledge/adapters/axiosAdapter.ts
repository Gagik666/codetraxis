import { createHash } from "node:crypto";
import type { StoredDependencyRecord } from "../../../../native/codetraxisCore";
import type { NormalizedAstDocument, NormalizedAstNode } from "../../parsers/parserTypes";
import type { AdapterFacet, FrameworkAdapterDescriptor, FrameworkEvidenceItem, FrameworkInstanceEvidence } from "./adapterCore";

export const AXIOS_ADAPTER_VERSION = 2;
export const AXIOS_ADAPTER: FrameworkAdapterDescriptor = {
  id: "axios",
  version: AXIOS_ADAPTER_VERSION,
  packageNames: ["axios"],
  supportedFacets: ["request_calls", "instance_configuration", "defaults_mutations", "request_interceptors", "response_interceptors", "retry_calls"],
  ruleProvenance: [
    "axios-package-binding-v1",
    "axios-static-allocation-v1",
    "axios-interceptor-api-v1",
    "axios-direct-retry-v2",
    "axios-nested-interceptor-callback-v2",
  ],
};

const REQUEST_METHODS = new Set(["request", "get", "delete", "head", "options", "post", "put", "patch", "postForm", "putForm", "patchForm"]);
const CONTROL_TYPES = new Set(["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchCase", "WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);
const SUPPORTED_NESTED_CALLBACK_CALLS = new Set(["then", "catch", "finally", "push", "unshift", "forEach", "map", "setTimeout", "queueMicrotask"]);
const MAX_NESTED_CALLBACK_DEPTH = 3;
const MAX_FILE_EVIDENCE = 64;

interface InstanceState extends FrameworkInstanceEvidence {
  bindingProvenance: string[];
}

export interface AxiosFileAnalysis {
  instances: FrameworkInstanceEvidence[];
  evidence: Array<Omit<FrameworkEvidenceItem, "sourceFingerprint" | "sourceParseFingerprint" | "text">>;
  omissions: string[];
  warnings: string[];
}

const child = (node: NormalizedAstNode, key: string): NormalizedAstNode | null => node.c?.find((item) => item.k === key) ?? null;
const children = (node: NormalizedAstNode, key: string): NormalizedAstNode[] => node.c?.filter((item) => item.k === key) ?? [];
const line = (node: NormalizedAstNode): number => node.l?.[0] ?? 1;
const endLine = (node: NormalizedAstNode): number => node.l?.[2] ?? line(node);
const evidenceId = (fileId: number, rule: string, node: NormalizedAstNode): string => createHash("sha256").update(`axios:v${AXIOS_ADAPTER_VERSION}:${fileId}:${rule}:${node.s ?? 0}:${node.e ?? 0}`).digest("hex").slice(0, 24);

function describeSupportedNestedCallback(
  fnNode: NormalizedAstNode,
  parentPath: NormalizedAstNode[]
): string | null {
  if (fnNode.t !== "FunctionExpression" && fnNode.t !== "ArrowFunctionExpression") return null;
  if (fnNode.k !== "arguments") return null;
  const parent = parentPath[parentPath.length - 1];
  if (!parent) return null;
  if (parent.t === "NewExpression") {
    const calleeChain = memberChain(child(parent, "callee"));
    if (calleeChain && calleeChain[calleeChain.length - 1] === "Promise") {
      return "new Promise";
    }
    return null;
  }
  if (parent.t === "CallExpression" || parent.t === "OptionalCallExpression") {
    const callee = child(parent, "callee");
    if (!callee) return null;
    if (callee.t === "Identifier" && callee.n && SUPPORTED_NESTED_CALLBACK_CALLS.has(callee.n)) {
      return callee.n;
    }
    if ((callee.t === "MemberExpression" || callee.t === "OptionalMemberExpression") && callee.m?.computed !== true) {
      const prop = child(callee, "property");
      if (prop?.n && SUPPORTED_NESTED_CALLBACK_CALLS.has(prop.n)) {
        return memberChain(callee)?.join(".") ?? `.${prop.n}`;
      }
    }
  }
  return null;
}

function memberChain(node: NormalizedAstNode | null): string[] | null {
  if (!node) return null;
  if (node.t === "Identifier" && node.n) return [node.n];
  if (node.t !== "MemberExpression" && node.t !== "OptionalMemberExpression") return null;
  const object = memberChain(child(node, "object"));
  const property = child(node, "property");
  if (!object || !property?.n || node.m?.computed === true) return null;
  return [...object, property.n];
}

function collectPaths(root: NormalizedAstNode): Array<{ node: NormalizedAstNode; path: NormalizedAstNode[] }> {
  const out: Array<{ node: NormalizedAstNode; path: NormalizedAstNode[] }> = [];
  const stack: Array<{ node: NormalizedAstNode; path: NormalizedAstNode[] }> = [{ node: root, path: [] }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const path = [...current.path, current.node];
    out.push({ node: current.node, path });
    for (let index = (current.node.c?.length ?? 0) - 1; index >= 0; index--) stack.push({ node: current.node.c![index]!, path });
  }
  return out;
}

function bindingNames(pattern: NormalizedAstNode | null): string[] {
  if (!pattern) return [];
  if (pattern.t === "Identifier" && pattern.n) return [pattern.n];
  return (pattern.c ?? []).flatMap((nested) => bindingNames(nested));
}

function scopeDeclaresName(scopeNode: NormalizedAstNode, name: string): boolean {
  const stack = [...(scopeNode.c ?? [])];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node !== scopeNode && ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"].includes(node.t)) continue;
    if (node.t === "VariableDeclarator" && bindingNames(child(node, "id")).includes(name)) return true;
    if (node.t === "CatchClause" && bindingNames(child(node, "param")).includes(name)) return true;
    if (node.k === "params" && bindingNames(node).includes(name)) return true;
    for (const nested of node.c ?? []) stack.push(nested);
  }
  return false;
}

function isShadowed(path: NormalizedAstNode[], name: string): boolean {
  const scopes = path.filter((node) => ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "BlockStatement", "CatchClause"].includes(node.t));
  return scopes.some((scope) => scopeDeclaresName(scope, name));
}

function objectDetails(node: NormalizedAstNode | null): Record<string, unknown> {
  if (!node || node.t !== "ObjectExpression") return { staticObject: false };
  const properties: Array<{ key: string; startOffset: number; endOffset: number }> = [];
  for (const property of node.c ?? []) {
    if (property.t === "SpreadElement") {
      properties.push({ key: "<spread>", startOffset: property.s ?? 0, endOffset: property.e ?? 0 });
      continue;
    }
    const key = child(property, "key");
    properties.push({ key: key?.n ?? "<computed>", startOffset: property.s ?? 0, endOffset: property.e ?? 0 });
  }
  return { staticObject: true, properties, hasValidateStatus: properties.some((item) => item.key === "validateStatus"), hasRunWhen: properties.some((item) => item.key === "runWhen"), hasSpread: properties.some((item) => item.key === "<spread>" || item.key === "<computed>") };
}

function conditionalContext(path: NormalizedAstNode[]): { conditional: boolean; guards: Array<{ type: string; startOffset: number; endOffset: number }> } {
  const guards = path.filter((node) => CONTROL_TYPES.has(node.t)).map((node) => ({ type: node.t, startOffset: node.s ?? 0, endOffset: node.e ?? 0 }));
  return { conditional: guards.length > 0, guards };
}

export function analyzeAxiosFile(input: {
  fileId: number;
  relativePath: string;
  document: NormalizedAstDocument;
  dependencies: StoredDependencyRecord[];
  signal?: AbortSignal;
}): AxiosFileAnalysis {
  const omissions: string[] = [];
  const warnings: string[] = [];
  if (input.signal?.aborted) return { instances: [], evidence: [], omissions: ["adapter_cancelled"], warnings };
  const axiosDependencies = input.dependencies.filter((dependency) => dependency.resolvedPackageName === "axios" && ["resolved_external", "resolved_internal"].includes(dependency.resolutionStatus) && !dependency.isTypeOnly);
  if (axiosDependencies.length === 0) return { instances: [], evidence: [], omissions, warnings };
  const roots = new Map<string, InstanceState>();
  for (const dependency of axiosDependencies) {
    if (dependency.dependencyKind.includes("export")) {
      warnings.push(`axios_reexport_requires_consumer_binding:${dependency.dependencyId}`);
      continue;
    }
    if (!dependency.localName) {
      warnings.push(`axios_binding_missing_local_name:${dependency.dependencyId}`);
      continue;
    }
    const provenClientBinding = dependency.diagnostic?.startsWith("proven_reexport:")
      || ["default", "axios", "*"].includes(dependency.importedName ?? "")
      || ["default_import", "namespace_import", "require", "require_call"].some((kind) => dependency.dependencyKind.includes(kind));
    if (!provenClientBinding) {
      warnings.push(`axios_non_client_export_unsupported:${dependency.dependencyId}:${dependency.importedName ?? "unknown"}`);
      continue;
    }
    roots.set(dependency.localName, { instanceId: "axios:default", identity: "default_client", bindingNames: [dependency.localName], escaped: false, reassigned: false, limitations: ["Static default-client identity does not prove runtime singleton identity across module systems."], bindingProvenance: [`dependency:${dependency.dependencyId}`, ...(dependency.diagnostic?.startsWith("proven_reexport:") ? [dependency.diagnostic] : []), `package:axios`, `local:${dependency.localName}`] });
  }
  const paths = collectPaths(input.document.root);
  const instancesByBinding = new Map<string, InstanceState>(roots);
  const instancesById = new Map<string, InstanceState>();
  for (const instance of roots.values()) instancesById.set(instance.instanceId, instance);
  const registrationIds = new Map<string, string>();
  const evidence: AxiosFileAnalysis["evidence"] = [];
  const addEvidence = (
    ruleId: string,
    facet: AdapterFacet,
    kind: string,
    instance: InstanceState,
    node: NormalizedAstNode,
    path: NormalizedAstNode[],
    details: Record<string, unknown>,
    limitations: string[] = [],
    forceConditional = false
  ): void => {
    if (evidence.length >= MAX_FILE_EVIDENCE) {
      if (!omissions.includes("axios_file_evidence_limit")) omissions.push("axios_file_evidence_limit");
      return;
    }
    const context = conditionalContext(path);
    const isConditional = forceConditional || context.conditional;
    evidence.push({
      evidenceId: evidenceId(input.fileId, ruleId, node),
      adapterId: AXIOS_ADAPTER.id,
      adapterVersion: AXIOS_ADAPTER_VERSION,
      ruleId,
      ruleVersion: AXIOS_ADAPTER_VERSION,
      facet,
      kind,
      instanceId: instance.instanceId,
      instanceIdentity: instance.identity,
      relativePath: input.relativePath,
      fileId: input.fileId,
      startOffset: node.s ?? 0,
      endOffset: node.e ?? 0,
      startLine: line(node),
      endLine: endLine(node),
      bindingProvenance: [...instance.bindingProvenance],
      conditional: isConditional,
      confidence: isConditional ? "conditional_framework_semantics" : "verified_source",
      details: {
        ...details,
        guards: context.guards,
        executionSemantics: isConditional
          ? "static_conditional_not_observed_runtime"
          : "static_source_not_observed_runtime",
      },
      limitations,
    });
  };

  // Allocation and alias pass precedes call classification.
  for (const { node, path } of paths) {
    if (node.t !== "VariableDeclarator") continue;
    const names = bindingNames(child(node, "id"));
    if (names.length !== 1) continue;
    const localName = names[0]!;
    const initializer = child(node, "init");
    if (!initializer) continue;
    if (initializer.t === "Identifier" && initializer.n) {
      const source = instancesByBinding.get(initializer.n);
      if (source && !isShadowed(path, initializer.n)) {
        instancesByBinding.set(localName, source);
        if (!source.bindingNames.includes(localName)) source.bindingNames.push(localName);
      }
      continue;
    }
    if (initializer.t !== "CallExpression" && initializer.t !== "OptionalCallExpression") continue;
    const chain = memberChain(child(initializer, "callee"));
    if (!chain || chain.length !== 2 || chain[1] !== "create") continue;
    const source = instancesByBinding.get(chain[0]!);
    if (!source || (source.identity === "default_client" && isShadowed(path, chain[0]!))) continue;
    const instanceId = `axios:allocation:${input.fileId}:${initializer.s ?? 0}`;
    const instance: InstanceState = { instanceId, identity: "static_allocation", bindingNames: [localName], allocationSite: { fileId: input.fileId, relativePath: input.relativePath, startOffset: initializer.s ?? 0, line: line(initializer) }, escaped: false, reassigned: false, limitations: ["Allocation-site identity is static evidence and does not prove runtime object identity or allocation count."], bindingProvenance: [...source.bindingProvenance, `axios.create:${initializer.s ?? 0}`] };
    instancesByBinding.set(localName, instance);
    instancesById.set(instanceId, instance);
    addEvidence("axios-create", "instance_configuration", "instance_allocation", instance, initializer, path, { config: objectDetails(children(initializer, "arguments")[0] ?? null) });
  }

  for (const { node, path } of paths) {
    if (input.signal?.aborted) { omissions.push("adapter_cancelled"); break; }
    if (node.t === "AssignmentExpression") {
      const left = child(node, "left");
      const chain = memberChain(left);
      if (left?.t === "Identifier" && left.n && instancesByBinding.has(left.n)) {
        const instance = instancesByBinding.get(left.n)!;
        instance.reassigned = true;
        instance.limitations.push("Binding is reassigned; evidence after this site may refer to another runtime value.");
      } else if (chain && chain.length >= 3 && chain[1] === "defaults") {
        const instance = instancesByBinding.get(chain[0]!);
        if (instance && !(instance.identity === "default_client" && isShadowed(path, chain[0]!))) addEvidence("axios-defaults-write", "defaults_mutations", "defaults_mutation", instance, node, path, { propertyPath: chain.slice(1), valueSpan: span(child(node, "right")) }, ["Static mutation order does not prove final runtime defaults."]);
      }
    }
    if (node.t === "ReturnStatement") {
      const argument = child(node, "argument");
      if (argument?.t === "Identifier" && argument.n && instancesByBinding.has(argument.n)) instancesByBinding.get(argument.n)!.escaped = true;
    }
    if (node.t !== "CallExpression" && node.t !== "OptionalCallExpression") continue;
    const chain = memberChain(child(node, "callee"));
    const args = children(node, "arguments");
    if (chain && chain.length === 1) {
      const directInstance = instancesByBinding.get(chain[0]!);
      if (directInstance && !isShadowed(path, chain[0]!)) {
        addEvidence(
          "axios-request-call",
          "request_calls",
          "request_callsite",
          directInstance,
          node,
          path,
          {
            method: "direct_call",
            directCallable: true,
            urlSpan: null,
            requestConfig: objectDetails(args[0] ?? null),
          },
          ["Static direct-callable Axios invocation does not prove runtime execution or final merged configuration."]
        );
      }
      for (const argument of args) if (argument.t === "Identifier" && argument.n && instancesByBinding.has(argument.n)) instancesByBinding.get(argument.n)!.escaped = true;
      continue;
    }
    if (!chain || chain.length < 2) continue;
    const instance = instancesByBinding.get(chain[0]!);
    if (!instance || (instance.identity === "default_client" && isShadowed(path, chain[0]!))) continue;
    const method = chain[chain.length - 1]!;
    if (REQUEST_METHODS.has(method) && !(chain.length >= 3 && chain[1] === "interceptors")) {
      const configIndex = method === "request" ? 0 : ["post", "put", "patch", "postForm", "putForm", "patchForm"].includes(method) ? 2 : 1;
      addEvidence("axios-request-call", "request_calls", "request_callsite", instance, node, path, { method, urlSpan: span(args[0] ?? null), requestConfig: objectDetails(args[configIndex] ?? null) }, ["Static request call does not prove runtime execution or final merged configuration."]);
    }
    if (chain.length === 4 && chain[1] === "interceptors" && (chain[2] === "request" || chain[2] === "response") && ["use", "eject", "clear"].includes(chain[3]!)) {
      const phase = chain[2]!;
      const action = chain[3]!;
      const facet: AdapterFacet = phase === "request" ? "request_interceptors" : "response_interceptors";
      const details: Record<string, unknown> = { phase, action };
      const limitations = ["Static interceptor registration does not guarantee runtime execution, order, or final active interceptor set."];
      if (action === "use") {
        details.fulfilledHandler = span(args[0] ?? null);
        details.rejectedHandler = span(args[1] ?? null);
        details.options = objectDetails(args[2] ?? null);
        const parent = path[path.length - 2];
        if (parent?.t === "VariableDeclarator") {
          const id = child(parent, "id");
          if (id?.t === "Identifier" && id.n) registrationIds.set(id.n, evidenceId(input.fileId, "axios-interceptor-use", node));
        }
      } else if (action === "eject") {
        const idArg = args[0];
        details.registrationEvidenceId = idArg?.t === "Identifier" && idArg.n ? registrationIds.get(idArg.n) ?? null : null;
        if (!details.registrationEvidenceId) limitations.push("Eject identifier cannot be linked to a proven registration result.");
      }
      addEvidence(`axios-interceptor-${action}`, facet, `interceptor_${action}`, instance, node, path, details, limitations);
      if (action === "use") {
        const rejected = args[1];
        if (rejected && ["FunctionExpression", "ArrowFunctionExpression"].includes(rejected.t)) {
          const instanceBindings = new Set<string>([chain[0]!, ...instance.bindingNames]);
          const retryStack: Array<{
            node: NormalizedAstNode;
            path: NormalizedAstNode[];
            callbackDepth: number;
            callbackChain: string[];
          }> = [{ node: rejected, path: [...path, rejected], callbackDepth: 0, callbackChain: [] }];
          while (retryStack.length > 0) {
            const retry = retryStack.pop()!;
            let nextDepth = retry.callbackDepth;
            let nextCallbackChain = retry.callbackChain;
            if (retry.node !== rejected && ["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"].includes(retry.node.t)) {
              const callbackLabel = describeSupportedNestedCallback(retry.node, retry.path.slice(0, -1));
              if (!callbackLabel || retry.callbackDepth >= MAX_NESTED_CALLBACK_DEPTH) {
                continue;
              }
              nextDepth = retry.callbackDepth + 1;
              nextCallbackChain = [...retry.callbackChain, callbackLabel];
            }
            if (retry.node.t === "CallExpression" || retry.node.t === "OptionalCallExpression") {
              const retryChain = memberChain(child(retry.node, "callee"));
              if (retryChain && retryChain.length >= 1 && instanceBindings.has(retryChain[0]!) && !isShadowed(retry.path, retryChain[0]!)) {
                const isDirectRetry = retryChain.length === 1;
                const isMethodRetry = retryChain.length >= 2 && REQUEST_METHODS.has(retryChain[retryChain.length - 1]!);
                if (isDirectRetry || isMethodRetry) {
                  addEvidence(
                    "axios-retry-call",
                    "retry_calls",
                    "possible_retry_callsite",
                    instance,
                    retry.node,
                    retry.path,
                    {
                      method: isDirectRetry ? "direct_call" : retryChain[retryChain.length - 1],
                      directCallable: isDirectRetry,
                      nestedCallback: nextDepth > 0,
                      callbackDepth: nextDepth,
                      callbackChain: nextCallbackChain,
                    },
                    [
                      "A call from a rejected interceptor handler is static conditional retry evidence, not proof of runtime execution, success, or retry count.",
                      ...(nextDepth > 0
                        ? ["Retry callsite is nested inside an asynchronous/queued callback; scheduling and execution are not proven statically."]
                        : []),
                    ],
                    true
                  );
                }
              }
            }
            for (const nested of retry.node.c ?? []) {
              retryStack.push({
                node: nested,
                path: [...retry.path, nested],
                callbackDepth: nextDepth,
                callbackChain: nextCallbackChain,
              });
            }
          }
        }
      }
    }
    for (const argument of args) if (argument.t === "Identifier" && argument.n && instancesByBinding.has(argument.n)) instancesByBinding.get(argument.n)!.escaped = true;
  }

  for (const instance of instancesById.values()) {
    instance.bindingNames.sort();
    instance.limitations = [...new Set(instance.limitations)];
    if (instance.escaped) instance.limitations.push("Instance escapes local analysis; external mutations and uses are not enumerated.");
  }
  return {
    instances: [...instancesById.values()].map((instance) => ({
      instanceId: instance.instanceId,
      identity: instance.identity,
      bindingNames: instance.bindingNames,
      ...(instance.allocationSite ? { allocationSite: instance.allocationSite } : {}),
      escaped: instance.escaped,
      reassigned: instance.reassigned,
      limitations: instance.limitations,
    })),
    evidence,
    omissions,
    warnings,
  };
}

function span(node: NormalizedAstNode | null): { startOffset: number; endOffset: number; startLine: number; endLine: number } | null {
  return node ? { startOffset: node.s ?? 0, endOffset: node.e ?? 0, startLine: line(node), endLine: endLine(node) } : null;
}
