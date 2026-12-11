import { createHash } from "node:crypto";
import type {
  ModuleImportInput,
  StoredDependencyRecord,
  StoredModuleExportRecord,
  StoredSymbolRecord,
  SymbolRecordInput,
} from "../../../native/codetraxisCore";
import type { NormalizedAstDocument, NormalizedAstNode } from "../parsers/parserTypes";

export type ExtractedRefKind =
  | "calls_symbol"
  | "references_symbol"
  | "binds_handler"
  | "renders_component"
  | "dispatches_thunk";

export type TargetResolutionKind =
  | "function_implementation"
  | "local_variable"
  | "type_signature"
  | "inline_callback"
  | "value_or_component"
  | "unresolved_or_ambiguous";

export interface ExtractedAstReference {
  fileId: number;
  fromSymbolName: string | null;
  fromSymbolLine: number | null;
  refKind: ExtractedRefKind;
  sourceName: string;
  qualifierName: string | null;
  callbackPropName?: string | null;
  shadowedRoot?: boolean;
  /** Exact persisted declaration selected by the transient lexical binder. */
  lexicalTargetSymbolId?: string;
  provenance:
    | "call_expr"
    | "dispatch_call"
    | "jsx_element"
    | "jsx_callback"
    | "jsx_inline_callback"
    | "member_ref"
    | "ident_arg"
    | "ident_read";
  startOffset: number;
  endOffset: number;
  line: number;
}

export interface ResolvedAstReference extends ExtractedAstReference {
  status: "resolved" | "ambiguous" | "unresolved";
  targetFileId: number | null;
  targetSymbolId: string | null;
  targetSymbolName: string | null;
  targetResolutionKind?: TargetResolutionKind;
  candidateCount: number;
  reason: string;
}

function getChildrenByKey(node: NormalizedAstNode, key: string): NormalizedAstNode[] {
  if (!node.c || node.c.length === 0) return [];
  const out: NormalizedAstNode[] = [];
  for (const ch of node.c) {
    if (ch.k === key) out.push(ch);
  }
  return out;
}

function getFirstChildByKey(node: NormalizedAstNode, key: string): NormalizedAstNode | null {
  if (!node.c || node.c.length === 0) return null;
  for (const ch of node.c) {
    if (ch.k === key) return ch;
  }
  return null;
}

function unwrapTypeWrapper(node: NormalizedAstNode | null): NormalizedAstNode | null {
  let cur = node;
  let guard = 0;
  while (
    cur &&
    guard++ < 8 &&
    (cur.t === "TSAsExpression" ||
      cur.t === "TSSatisfiesExpression" ||
      cur.t === "TSTypeAssertion" ||
      cur.t === "TSNonNullExpression" ||
      cur.t === "ParenthesizedExpression")
  ) {
    cur = getFirstChildByKey(cur, "expression");
  }
  return cur;
}

function extractCalleeParts(node: NormalizedAstNode): {
  sourceName: string;
  qualifierName: string | null;
} | null {
  const cur = unwrapTypeWrapper(node);
  if (!cur) return null;
  if (cur.t === "Identifier" && typeof cur.n === "string" && cur.n.length > 0) {
    return { sourceName: cur.n, qualifierName: null };
  }
  if (cur.t === "JSXIdentifier" && typeof cur.n === "string" && cur.n.length > 0) {
    return { sourceName: cur.n, qualifierName: null };
  }
  if (
    cur.t === "MemberExpression" ||
    cur.t === "OptionalMemberExpression" ||
    cur.t === "JSXMemberExpression"
  ) {
    const obj = getFirstChildByKey(cur, "object");
    const prop = getFirstChildByKey(cur, "property");
    if (!obj || !prop) return null;
    const propName =
      !cur.m?.computed &&
      (prop.t === "Identifier" || prop.t === "JSXIdentifier") &&
      typeof prop.n === "string"
        ? prop.n
        : cur.m?.computed && prop.t === "StringLiteral" && typeof prop.n === "string"
          ? prop.n
        : null;
    if (!propName) return null;
    const objParts = extractCalleeParts(obj);
    if (!objParts) return null;
    const fullQual = objParts.qualifierName
      ? `${objParts.qualifierName}.${objParts.sourceName}`
      : objParts.sourceName;
    return { sourceName: propName, qualifierName: fullQual };
  }
  return null;
}

function lineOf(node: NormalizedAstNode): number {
  return Array.isArray(node.l) && node.l.length >= 1 ? node.l[0] : 1;
}

function collectPatternIdentifiers(pattern: NormalizedAstNode | null, out: Set<string>): void {
  if (!pattern) return;
  const stack: NormalizedAstNode[] = [pattern];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.t === "TSTypeAnnotation") continue;
    if (cur.t === "Identifier" && typeof cur.n === "string" && cur.n.length > 0) {
      out.add(cur.n);
      continue;
    }
    if (cur.t === "AssignmentPattern") {
      const left = getFirstChildByKey(cur, "left");
      if (left) stack.push(left);
      continue;
    }
    if (cur.t === "RestElement") {
      const arg = getFirstChildByKey(cur, "argument");
      if (arg) stack.push(arg);
      continue;
    }
    if (cur.t === "ObjectProperty") {
      const val = getFirstChildByKey(cur, "value") ?? getFirstChildByKey(cur, "key");
      if (val) stack.push(val);
      continue;
    }
    if (cur.c) {
      for (const ch of cur.c) {
        if (ch && ch.k !== "typeAnnotation" && ch.k !== "right" && ch.k !== "key") {
          stack.push(ch);
        }
      }
    }
  }
}

interface LocalFunctionScope {
  start: number;
  end: number;
  declaredNames: Set<string>;
}

interface LexicalBinding {
  symbolId: string | null;
}

interface LexicalScope {
  start: number;
  end: number;
  parent: LexicalScope | null;
  bindings: Map<string, LexicalBinding>;
  children: LexicalScope[];
  functionBoundary: boolean;
}

function collectPatternIdentifierNodes(pattern: NormalizedAstNode | null): NormalizedAstNode[] {
  if (!pattern) return [];
  const found: NormalizedAstNode[] = [];
  const pending = [pattern];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.t === "TSTypeAnnotation") continue;
    if (current.t === "Identifier" && current.n) {
      found.push(current);
      continue;
    }
    if (current.t === "AssignmentPattern") {
      const left = getFirstChildByKey(current, "left");
      if (left) pending.push(left);
      continue;
    }
    if (current.t === "RestElement") {
      const argument = getFirstChildByKey(current, "argument");
      if (argument) pending.push(argument);
      continue;
    }
    if (current.t === "ObjectProperty") {
      const value = getFirstChildByKey(current, "value") ?? getFirstChildByKey(current, "key");
      if (value) pending.push(value);
      continue;
    }
    for (const child of current.c ?? []) {
      if (child.k !== "typeAnnotation" && child.k !== "right" && child.k !== "key") {
        pending.push(child);
      }
    }
  }
  return found;
}

function buildLexicalBindingResolver(
  root: NormalizedAstNode,
  symbols: Array<Pick<SymbolRecordInput, "symbolId" | "name" | "startOffset" | "endOffset">>
): (offset: number, name: string) => LexicalBinding | null {
  const rootScope: LexicalScope = {
    start: root.s ?? 0,
    end: root.e ?? Number.MAX_SAFE_INTEGER,
    parent: null,
    bindings: new Map(),
    children: [],
    functionBoundary: true,
  };
  const functionTypes = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ObjectMethod",
    "ClassMethod",
    "ClassPrivateMethod",
  ]);
  const symbolsByName = new Map<string, typeof symbols>();
  for (const symbol of symbols) {
    const existing = symbolsByName.get(symbol.name);
    if (existing) existing.push(symbol);
    else symbolsByName.set(symbol.name, [symbol]);
  }

  const makeScope = (node: NormalizedAstNode, parent: LexicalScope): LexicalScope => {
    const scope: LexicalScope = {
      start: node.s ?? parent.start,
      end: node.e ?? parent.end,
      parent,
      bindings: new Map(),
      children: [],
      functionBoundary: false,
    };
    parent.children.push(scope);
    return scope;
  };
  const findSymbolId = (
    name: string,
    preferredStart: number,
    declaration: NormalizedAstNode
  ): string | null => {
    const candidates = symbolsByName.get(name) ?? [];
    const exact = candidates.find((symbol) => symbol.startOffset === preferredStart);
    if (exact) return exact.symbolId;
    const containing = candidates.filter(
      (symbol) =>
        symbol.startOffset <= (declaration.s ?? preferredStart) &&
        symbol.endOffset >= (declaration.e ?? preferredStart)
    );
    return containing.length === 1 ? containing[0]!.symbolId : null;
  };
  const bindPattern = (
    pattern: NormalizedAstNode | null,
    declaration: NormalizedAstNode,
    scope: LexicalScope,
    singleUsesDeclarationSpan = false
  ) => {
    const ids = collectPatternIdentifierNodes(pattern);
    for (const id of ids) {
      const name = id.n!;
      const preferredStart = singleUsesDeclarationSpan && ids.length === 1
        ? (declaration.s ?? id.s ?? 0)
        : (id.s ?? declaration.s ?? 0);
      scope.bindings.set(name, {
        symbolId: findSymbolId(name, preferredStart, declaration),
      });
    }
  };
  const nearestFunctionScope = (scope: LexicalScope): LexicalScope => {
    let current: LexicalScope | null = scope;
    while (current && !current.functionBoundary) {
      current = current.parent;
    }
    return current ?? rootScope;
  };

  const walk = (node: NormalizedAstNode, scope: LexicalScope): void => {
    if (node.t === "TSTypeAnnotation" || node.t === "TSTypeParameterDeclaration") return;

    if (functionTypes.has(node.t)) {
      const id = getFirstChildByKey(node, "id");
      if (node.t === "FunctionDeclaration" && id?.n) {
        scope.bindings.set(id.n, { symbolId: findSymbolId(id.n, node.s ?? id.s ?? 0, node) });
      }
      const fnScope = makeScope(node, scope);
      fnScope.functionBoundary = true;
      if (id?.n) {
        fnScope.bindings.set(id.n, { symbolId: findSymbolId(id.n, node.s ?? id.s ?? 0, node) });
      }
      for (const param of getChildrenByKey(node, "params")) {
        bindPattern(param, param, fnScope);
      }
      const body = getFirstChildByKey(node, "body");
      if (body) walk(body, fnScope);
      return;
    }

    if (node.t === "BlockStatement") {
      const blockScope = makeScope(node, scope);
      for (const child of node.c ?? []) walk(child, blockScope);
      return;
    }
    if (node.t === "CatchClause") {
      const catchScope = makeScope(node, scope);
      const param = getFirstChildByKey(node, "param");
      if (param) bindPattern(param, param, catchScope);
      const body = getFirstChildByKey(node, "body");
      if (body) walk(body, catchScope);
      return;
    }
    if (
      node.t === "ForStatement" ||
      node.t === "ForInStatement" ||
      node.t === "ForOfStatement"
    ) {
      const loopScope = makeScope(node, scope);
      for (const child of node.c ?? []) walk(child, loopScope);
      return;
    }
    if (node.t === "VariableDeclaration") {
      const targetScope = node.m?.kind === "var" ? nearestFunctionScope(scope) : scope;
      for (const declaration of getChildrenByKey(node, "declarations")) {
        bindPattern(
          getFirstChildByKey(declaration, "id"),
          declaration,
          targetScope,
          true
        );
      }
    } else if (node.t === "ClassDeclaration") {
      const id = getFirstChildByKey(node, "id");
      if (id?.n) {
        scope.bindings.set(id.n, { symbolId: findSymbolId(id.n, node.s ?? id.s ?? 0, node) });
      }
    }
    for (const child of node.c ?? []) walk(child, scope);
  };

  walk(root, rootScope);
  const innermostScope = (scope: LexicalScope, offset: number): LexicalScope => {
    for (const child of scope.children) {
      if (offset >= child.start && offset <= child.end) return innermostScope(child, offset);
    }
    return scope;
  };
  return (offset: number, name: string): LexicalBinding | null => {
    let scope: LexicalScope | null = innermostScope(rootScope, offset);
    while (scope) {
      const binding = scope.bindings.get(name);
      if (binding) return binding;
      scope = scope.parent;
    }
    return null;
  };
}

function collectFunctionScopes(root: NormalizedAstNode): LocalFunctionScope[] {
  const scopes: LocalFunctionScope[] = [];
  const fnTypes = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ObjectMethod",
    "ClassMethod",
    "ClassPrivateMethod",
  ]);

  const walk = (node: NormalizedAstNode, currentFnDeclared: Set<string> | null) => {
    if (node.t === "TSTypeAnnotation" || node.t === "TSTypeParameterDeclaration") return;
    if (fnTypes.has(node.t)) {
      const names = new Set<string>();
      for (const p of getChildrenByKey(node, "params")) {
        collectPatternIdentifiers(p, names);
      }
      const body = getFirstChildByKey(node, "body");
      if (body && body.c) {
        const innerWalk = (n: NormalizedAstNode) => {
          if (n.t === "TSTypeAnnotation" || n.t === "TSTypeParameterDeclaration") return;
          if (fnTypes.has(n.t)) return;
          if (n.t === "VariableDeclarator") {
            collectPatternIdentifiers(getFirstChildByKey(n, "id"), names);
          } else if (n.t === "CatchClause") {
            collectPatternIdentifiers(getFirstChildByKey(n, "param"), names);
          }
          if (n.c) {
            for (const ch of n.c) {
              if (ch) innerWalk(ch);
            }
          }
        };
        innerWalk(body);
      }
      scopes.push({
        start: node.s ?? 0,
        end: node.e ?? 0,
        declaredNames: names,
      });
      if (node.c) {
        for (const ch of node.c) {
          if (ch) walk(ch, names);
        }
      }
      return;
    }
    if (node.c) {
      for (const ch of node.c) {
        if (ch) walk(ch, currentFnDeclared);
      }
    }
  };

  walk(root, null);
  return scopes;
}

/**
 * Collects call, JSX component/callback, dispatch, and qualified member references from
 * a NormalizedAstDocument without modifying storage schema.
 */
export function extractReferencesFromAst(
  doc: NormalizedAstDocument,
  fileId: number,
  symbolsInFile: Array<Pick<SymbolRecordInput, "symbolId" | "name" | "kind" | "startOffset" | "endOffset" | "startLine" | "parentSymbolId">> = []
): ExtractedAstReference[] {
  const refs: ExtractedAstReference[] = [];
  const fnScopes = collectFunctionScopes(doc.root);
  const resolveLexicalBinding = buildLexicalBindingResolver(doc.root, symbolsInFile);
  const enclosingCallableKinds = new Set([
    "function",
    "method",
    "constructor",
    "arrow_function",
    "component",
    "hook",
    "class",
  ]);
  const isLocalDataVariable = (s: (typeof symbolsInFile)[number]): boolean => {
    if (s.kind !== "variable" && s.kind !== "constant") return false;
    if (s.parentSymbolId !== null && s.parentSymbolId !== undefined) return true;
    return fnScopes.some((sc) => s.startOffset > sc.start && s.endOffset < sc.end);
  };
  const ownerCandidates = symbolsInFile.filter(
    (s) => s.kind !== "parameter" && !isLocalDataVariable(s)
  );

  const findEnclosingSymbol = (offset: number): { name: string; line: number } | null => {
    let bestCallable: (typeof ownerCandidates)[number] | null = null;
    let bestTopLevel: (typeof ownerCandidates)[number] | null = null;
    for (const s of ownerCandidates) {
      if (offset < s.startOffset || offset > s.endOffset) continue;
      if (enclosingCallableKinds.has(s.kind)) {
        if (
          !bestCallable ||
          s.endOffset - s.startOffset <= bestCallable.endOffset - bestCallable.startOffset
        ) {
          bestCallable = s;
        }
      } else if (
        !bestTopLevel ||
        s.endOffset - s.startOffset <= bestTopLevel.endOffset - bestTopLevel.startOffset
      ) {
        bestTopLevel = s;
      }
    }
    const best = bestCallable ?? bestTopLevel;
    return best ? { name: best.name, line: best.startLine } : null;
  };

  const isShadowedByFunctionScope = (offset: number, rootName: string): boolean => {
    for (const sc of fnScopes) {
      if (offset >= sc.start && offset <= sc.end && sc.declaredNames.has(rootName)) {
        return true;
      }
    }
    return false;
  };

  const pushRef = (
    item: Omit<ExtractedAstReference, "shadowedRoot">,
    rootName: string
  ) => {
    const binding = resolveLexicalBinding(item.startOffset, rootName);
    const shadowed = binding !== null || isShadowedByFunctionScope(item.startOffset, rootName);
    refs.push({
      ...item,
      ...(shadowed ? { shadowedRoot: true } : {}),
      ...(binding?.symbolId ? { lexicalTargetSymbolId: binding.symbolId } : {}),
    });
  };

  const collectStaticMemberExpressions = (root: NormalizedAstNode): NormalizedAstNode[] => {
    const found: NormalizedAstNode[] = [];
    const pending = [root];
    let visited = 0;
    while (pending.length > 0 && visited < 128) {
      const current = pending.pop()!;
      visited++;
      if (current.t === "MemberExpression" || current.t === "OptionalMemberExpression") {
        if (extractCalleeParts(current)) found.push(current);
        continue;
      }
      if (current !== root && (current.t === "CallExpression" || current.t === "OptionalCallExpression")) {
        continue;
      }
      const children = current.c ?? [];
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (child) pending.push(child);
      }
    }
    return found;
  };

  const stack: NormalizedAstNode[] = [doc.root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.t === "TSTypeAnnotation" || node.t === "TSTypeParameterDeclaration") {
      continue;
    }

    if (node.t === "CallExpression" || node.t === "OptionalCallExpression") {
      const callee = getFirstChildByKey(node, "callee");
      const args = getChildrenByKey(node, "arguments");
      if (callee && callee.t !== "Import") {
        const parts = extractCalleeParts(callee);
        const enc = findEnclosingSymbol(node.s ?? 0);
        if (parts) {
          const isDispatch =
            parts.sourceName === "dispatch" &&
            (parts.qualifierName === null || parts.qualifierName === "store");
          if (isDispatch && args.length > 0) {
            const firstArg = args[0];
            let dispatchTarget: { sourceName: string; qualifierName: string | null } | null = null;
            if (firstArg.t === "CallExpression" || firstArg.t === "OptionalCallExpression") {
              const innerCallee = getFirstChildByKey(firstArg, "callee");
              if (innerCallee) dispatchTarget = extractCalleeParts(innerCallee);
            } else {
              dispatchTarget = extractCalleeParts(firstArg);
            }
            if (dispatchTarget) {
              const rName = dispatchTarget.qualifierName
                ? dispatchTarget.qualifierName.split(".")[0]!
                : dispatchTarget.sourceName;
              pushRef(
                {
                  fileId,
                  fromSymbolName: enc?.name ?? null,
                  fromSymbolLine: enc?.line ?? null,
                  refKind: "dispatches_thunk",
                  sourceName: dispatchTarget.sourceName,
                  qualifierName: dispatchTarget.qualifierName,
                  provenance: "dispatch_call",
                  startOffset: firstArg.s ?? 0,
                  endOffset: firstArg.e ?? 0,
                  line: lineOf(firstArg),
                },
                rName
              );
            }
            if (firstArg.t === "CallExpression" || firstArg.t === "OptionalCallExpression") {
              for (const innerArg of getChildrenByKey(firstArg, "arguments")) {
                stack.push(innerArg);
              }
            }
            for (let i = args.length - 1; i >= 1; i--) {
              stack.push(args[i]);
            }
            continue;
          }

          if (parts.sourceName !== "require") {
            const rName = parts.qualifierName ? parts.qualifierName.split(".")[0]! : parts.sourceName;
            pushRef(
              {
                fileId,
                fromSymbolName: enc?.name ?? null,
                fromSymbolLine: enc?.line ?? null,
                refKind: "calls_symbol",
                sourceName: parts.sourceName,
                qualifierName: parts.qualifierName,
                provenance: "call_expr",
                startOffset: node.s ?? 0,
                endOffset: node.e ?? 0,
                line: lineOf(node),
              },
              rName
            );
          }
        }

        for (const arg of args) {
          for (const member of collectStaticMemberExpressions(arg)) {
            const mp = extractCalleeParts(member);
            if (mp) {
              pushRef(
                {
                  fileId,
                  fromSymbolName: enc?.name ?? null,
                  fromSymbolLine: enc?.line ?? null,
                  refKind: "references_symbol",
                  sourceName: mp.sourceName,
                  qualifierName: mp.qualifierName,
                  provenance: "member_ref",
                  startOffset: member.s ?? 0,
                  endOffset: member.e ?? 0,
                  line: lineOf(member),
                },
                mp.qualifierName ? mp.qualifierName.split(".")[0]! : mp.sourceName
              );
            }
          }
          if (arg.t === "Identifier" && arg.n) {
            pushRef(
              {
                fileId,
                fromSymbolName: enc?.name ?? null,
                fromSymbolLine: enc?.line ?? null,
                refKind: "references_symbol",
                sourceName: arg.n,
                qualifierName: null,
                provenance: "ident_arg",
                startOffset: arg.s ?? 0,
                endOffset: arg.e ?? 0,
                line: lineOf(arg),
              },
              arg.n
            );
          }
        }
      }
    } else if (node.t === "ReturnStatement") {
      const argument = unwrapTypeWrapper(getFirstChildByKey(node, "argument"));
      if (argument?.t === "Identifier" && argument.n) {
        const enc = findEnclosingSymbol(node.s ?? 0);
        pushRef(
          {
            fileId,
            fromSymbolName: enc?.name ?? null,
            fromSymbolLine: enc?.line ?? null,
            refKind: "references_symbol",
            sourceName: argument.n,
            qualifierName: null,
            provenance: "ident_read",
            startOffset: argument.s ?? node.s ?? 0,
            endOffset: argument.e ?? node.e ?? 0,
            line: lineOf(argument),
          },
          argument.n
        );
      }
    } else if (node.t === "JSXOpeningElement") {
      const nameNode = getFirstChildByKey(node, "name");
      if (nameNode) {
        const parts = extractCalleeParts(nameNode);
        const enc = findEnclosingSymbol(node.s ?? 0);
        if (parts) {
          const isComponent =
            parts.qualifierName !== null || /^[A-Z]/.test(parts.sourceName);
          if (isComponent) {
            pushRef(
              {
                fileId,
                fromSymbolName: enc?.name ?? null,
                fromSymbolLine: enc?.line ?? null,
                refKind: "renders_component",
                sourceName: parts.sourceName,
                qualifierName: parts.qualifierName,
                provenance: "jsx_element",
                startOffset: node.s ?? 0,
                endOffset: node.e ?? 0,
                line: lineOf(node),
              },
              parts.qualifierName ? parts.qualifierName.split(".")[0]! : parts.sourceName
            );
          }
        }
      }
    } else if (node.t === "JSXAttribute") {
      const attrNameNode = getFirstChildByKey(node, "name");
      const attrName =
        attrNameNode && (attrNameNode.t === "JSXIdentifier" || attrNameNode.t === "Identifier")
          ? attrNameNode.n ?? ""
          : "";
      const isHandlerProp = /^(?:on[A-Z]|render[A-Z]|handle[A-Z]|validate|getItemLayout)/.test(
        attrName
      );
      const val = getFirstChildByKey(node, "value");
      if (val?.t === "JSXExpressionContainer") {
        const rawExpr = getFirstChildByKey(val, "expression");
        const expr = unwrapTypeWrapper(rawExpr);
        if (
          expr &&
          (expr.t === "Identifier" ||
            expr.t === "MemberExpression" ||
            expr.t === "OptionalMemberExpression")
        ) {
          const mp = extractCalleeParts(expr);
          if (mp) {
            const enc = findEnclosingSymbol(node.s ?? 0);
            pushRef(
              {
                fileId,
                fromSymbolName: enc?.name ?? null,
                fromSymbolLine: enc?.line ?? null,
                refKind: isHandlerProp ? "binds_handler" : "references_symbol",
                sourceName: mp.sourceName,
                qualifierName: mp.qualifierName,
                ...(isHandlerProp ? { callbackPropName: attrName } : {}),
                provenance: isHandlerProp
                  ? "jsx_callback"
                  : mp.qualifierName
                    ? "member_ref"
                    : "ident_arg",
                startOffset: expr.s ?? 0,
                endOffset: expr.e ?? 0,
                line: lineOf(expr),
              },
              mp.qualifierName ? mp.qualifierName.split(".")[0]! : mp.sourceName
            );
          }
        } else if (
          isHandlerProp &&
          expr &&
          (expr.t === "ArrowFunctionExpression" || expr.t === "FunctionExpression")
        ) {
          // Record the JSX event/handler binding to an anonymous inline callback without inventing a named symbol.
          // Inner syntactic calls inside the callback body are still visited as `calls_symbol` / `dispatches_thunk`.
          const enc = findEnclosingSymbol(node.s ?? 0);
          pushRef(
            {
              fileId,
              fromSymbolName: enc?.name ?? null,
              fromSymbolLine: enc?.line ?? null,
              refKind: "binds_handler",
              sourceName: attrName,
              qualifierName: null,
              callbackPropName: attrName,
              provenance: "jsx_inline_callback",
              startOffset: expr.s ?? 0,
              endOffset: expr.e ?? 0,
              line: lineOf(expr),
            },
            ""
          );
        }
      }
    }

    if (node.c && node.c.length > 0) {
      for (let i = node.c.length - 1; i >= 0; i--) {
        const ch = node.c[i];
        if (ch) stack.push(ch);
      }
    }
  }

  return refs;
}

const JS_BUILTINS = new Set([
  "console",
  "Math",
  "JSON",
  "Object",
  "Array",
  "Promise",
  "Number",
  "String",
  "Boolean",
  "Date",
  "Intl",
  "Error",
  "Set",
  "Map",
  "RegExp",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "fetch",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "encodeURIComponent",
  "decodeURIComponent",
  "FormData",
  "Alert",
  "Platform",
  "Keyboard",
  "Animated",
  "StyleSheet",
]);

type BoundValue =
  | { kind: "object"; props: Map<string, BoundValue>; ownSymbolName?: string | null }
  | { kind: "path"; segments: string[]; viaReexport?: boolean }
  | { kind: "import"; targetFileId: number | null; importedName: string; isExternal: boolean }
  | { kind: "symbol"; name: string }
  | { kind: "opaque" };

const RTK_THUNK_LIFECYCLE_MEMBERS = new Set([
  "pending",
  "fulfilled",
  "rejected",
  "settled",
]);

interface FileModuleSurface {
  imports: Map<string, { targetFileId: number | null; importedName: string; isExternal: boolean; specifier: string }>;
  locals: Map<string, BoundValue>;
  exports: Map<string, BoundValue>;
  exportAllTargets: number[];
  exportAllSpecs: string[];
  rtkThunks: Set<string>;
  closedObjects: Set<string>;
}

function getPropertyKeyName(prop: NormalizedAstNode): string | null {
  const key = getFirstChildByKey(prop, "key");
  if (!key) return null;
  if (prop.m?.computed) {
    return key.t === "StringLiteral" && typeof key.n === "string" ? key.n : null;
  }
  if ((key.t === "Identifier" || key.t === "JSXIdentifier") && typeof key.n === "string") {
    return key.n;
  }
  if (key.t === "StringLiteral" && typeof key.n === "string") {
    return key.n;
  }
  return null;
}

function parseExpressionValue(expr: NormalizedAstNode | null): BoundValue {
  const cur = unwrapTypeWrapper(expr);
  if (!cur) return { kind: "opaque" };

  if (cur.t === "ObjectExpression") {
    const props = new Map<string, BoundValue>();
    for (const prop of getChildrenByKey(cur, "properties")) {
      if (prop.t === "ObjectProperty") {
        const keyName = getPropertyKeyName(prop);
        const val = getFirstChildByKey(prop, "value");
        if (keyName) {
          props.set(
            keyName,
            val ? parseExpressionValue(val) : { kind: "path", segments: [keyName] }
          );
        }
      } else if (prop.t === "ObjectMethod") {
        const keyName = getPropertyKeyName(prop);
        if (keyName) {
          props.set(keyName, { kind: "symbol", name: keyName });
        }
      }
    }
    return { kind: "object", props };
  }

  const parts = extractCalleeParts(cur);
  if (parts) {
    const segments = parts.qualifierName
      ? [...parts.qualifierName.split("."), parts.sourceName]
      : [parts.sourceName];
    return { kind: "path", segments };
  }

  return { kind: "opaque" };
}

function buildFileModuleSurface(
  doc: NormalizedAstDocument | undefined,
  deps: StoredDependencyRecord[],
  exps: StoredModuleExportRecord[]
): FileModuleSurface {
  const resolveDepTarget = (d: Pick<StoredDependencyRecord, "targetFileId" | "resolutionStatus">): {
    targetFileId: number | null;
    isExternal: boolean;
  } => {
    if (d.resolutionStatus === "resolved_external") {
      return { targetFileId: null, isExternal: true };
    }
    if (d.resolutionStatus === "resolved_internal" && d.targetFileId != null) {
      return { targetFileId: d.targetFileId, isExternal: false };
    }
    return { targetFileId: null, isExternal: false };
  };

  const resolveSpecTarget = (spec: string): number | null => {
    const byDep = deps.find(
      (d) => d.sourceSpecifier === spec && d.resolutionStatus === "resolved_internal"
    );
    return byDep?.targetFileId ?? null;
  };

  const imports = new Map<
    string,
    { targetFileId: number | null; importedName: string; isExternal: boolean; specifier: string }
  >();
  for (const d of deps) {
    if (!d.localName) continue;
    if (
      d.dependencyKind !== "static_import" &&
      d.dependencyKind !== "namespace_import" &&
      d.dependencyKind !== "type_import"
    ) {
      continue;
    }
    const { targetFileId, isExternal } = resolveDepTarget(d);
    const importedName =
      d.dependencyKind === "namespace_import" || d.importedName === "*"
        ? "*"
        : d.importedName && d.importedName.length > 0
          ? d.importedName
          : d.localName;
    imports.set(d.localName, {
      targetFileId,
      importedName,
      isExternal,
      specifier: d.sourceSpecifier,
    });
  }

  const locals = new Map<string, BoundValue>();
  const exports = new Map<string, BoundValue>();
  const exportAllTargets: number[] = [];
  const exportAllSpecs: string[] = [];
  const rtkThunks = new Set<string>();
  const closedObjects = new Set<string>();

  const isProvenRtkCreateAsyncThunkCall = (initNode: NormalizedAstNode | null): boolean => {
    const cur = unwrapTypeWrapper(initNode);
    if (!cur || (cur.t !== "CallExpression" && cur.t !== "OptionalCallExpression")) return false;
    const callee = unwrapTypeWrapper(getFirstChildByKey(cur, "callee"));
    if (!callee) return false;
    if (callee.t === "Identifier" && callee.n) {
      const imp = imports.get(callee.n);
      return Boolean(
        imp &&
        imp.isExternal &&
        imp.specifier === "@reduxjs/toolkit" &&
        imp.importedName === "createAsyncThunk"
      );
    }
    if (callee.t === "MemberExpression" || callee.t === "OptionalMemberExpression") {
      if (callee.m?.computed) return false;
      const obj = unwrapTypeWrapper(getFirstChildByKey(callee, "object"));
      const prop = getFirstChildByKey(callee, "property");
      if (obj?.t === "Identifier" && obj.n && prop?.t === "Identifier" && prop.n === "createAsyncThunk") {
        const imp = imports.get(obj.n);
        return Boolean(
          imp &&
          imp.isExternal &&
          imp.specifier === "@reduxjs/toolkit" &&
          (imp.importedName === "*" || imp.importedName === "default")
        );
      }
    }
    return false;
  };

  if (doc) {
    const body = getFirstChildByKey(doc.root, "program") ?? doc.root;
    const statements = getChildrenByKey(body, "body");
    const topNodes = statements.length > 0 ? statements : doc.root.c ?? [];

    const recordVarDecl = (declNode: NormalizedAstNode, exported: boolean) => {
      for (const declarator of getChildrenByKey(declNode, "declarations")) {
        if (declarator.t !== "VariableDeclarator") continue;
        const idNode = getFirstChildByKey(declarator, "id");
        const initNode = getFirstChildByKey(declarator, "init");
        const parsedInit = parseExpressionValue(initNode);

        if (idNode?.t === "Identifier" && idNode.n) {
          if (parsedInit.kind === "object") {
            closedObjects.add(idNode.n);
          } else if (isProvenRtkCreateAsyncThunkCall(initNode)) {
            rtkThunks.add(idNode.n);
          }
          const val: BoundValue =
            parsedInit.kind === "object"
              ? { ...parsedInit, ownSymbolName: idNode.n }
              : parsedInit.kind === "path"
                ? parsedInit
                : { kind: "symbol", name: idNode.n };
          locals.set(idNode.n, val);
          if (exported) {
            exports.set(idNode.n, { kind: "path", segments: [idNode.n] });
          }
        } else if (idNode?.t === "ObjectPattern" && parsedInit.kind === "path") {
          for (const prop of getChildrenByKey(idNode, "properties")) {
            if (prop.t !== "ObjectProperty") continue;
            const keyName = getPropertyKeyName(prop);
            const valNode = getFirstChildByKey(prop, "value");
            const localBind =
              valNode?.t === "Identifier" && valNode.n ? valNode.n : keyName;
            if (keyName && localBind) {
              const rootInitSym = parsedInit.segments[0];
              const isFromImport = Boolean(rootInitSym && imports.has(rootInitSym));
              const pathVal: BoundValue = isFromImport
                ? { kind: "path", segments: [...parsedInit.segments, keyName] }
                : { kind: "symbol", name: localBind };
              locals.set(localBind, pathVal);
              if (exported) {
                exports.set(localBind, { kind: "path", segments: [localBind] });
              }
            }
          }
        }
      }
    };

    for (const stmt of topNodes) {
      if (stmt.t === "VariableDeclaration") {
        recordVarDecl(stmt, false);
      } else if (stmt.t === "FunctionDeclaration" || stmt.t === "ClassDeclaration") {
        const id = getFirstChildByKey(stmt, "id");
        if (id?.t === "Identifier" && id.n) {
          locals.set(id.n, { kind: "symbol", name: id.n });
        }
      } else if (stmt.t === "ExportNamedDeclaration") {
        const decl = getFirstChildByKey(stmt, "declaration");
        if (decl) {
          if (decl.t === "VariableDeclaration") {
            recordVarDecl(decl, true);
          } else if (decl.t === "FunctionDeclaration" || decl.t === "ClassDeclaration") {
            const id = getFirstChildByKey(decl, "id");
            if (id?.t === "Identifier" && id.n) {
              const symVal: BoundValue = { kind: "symbol", name: id.n };
              locals.set(id.n, symVal);
              exports.set(id.n, symVal);
            }
          }
          continue;
        }
        const sourceSpec = getFirstChildByKey(stmt, "source")?.n ?? null;
        const targetId = sourceSpec ? resolveSpecTarget(sourceSpec) : null;
        for (const spec of getChildrenByKey(stmt, "specifiers")) {
          if (spec.t === "ExportNamespaceSpecifier") {
            const exportedName = getFirstChildByKey(spec, "exported")?.n;
            if (exportedName && targetId != null) {
              exports.set(exportedName, {
                kind: "import",
                targetFileId: targetId,
                importedName: "*",
                isExternal: false,
              });
            }
          } else if (spec.t === "ExportSpecifier") {
            const localName = getFirstChildByKey(spec, "local")?.n;
            const exportedName = getFirstChildByKey(spec, "exported")?.n ?? localName;
            if (!localName || !exportedName) continue;
            if (sourceSpec) {
              if (targetId != null) {
                exports.set(exportedName, {
                  kind: "import",
                  targetFileId: targetId,
                  importedName: localName,
                  isExternal: false,
                });
              }
            } else {
              exports.set(exportedName, { kind: "path", segments: [localName] });
            }
          }
        }
      } else if (stmt.t === "ExportDefaultDeclaration") {
        const decl = getFirstChildByKey(stmt, "declaration");
        if (!decl) continue;
        if (decl.t === "FunctionDeclaration" || decl.t === "ClassDeclaration") {
          const id = getFirstChildByKey(decl, "id");
          exports.set(
            "default",
            id?.n ? { kind: "symbol", name: id.n } : { kind: "symbol", name: "default" }
          );
        } else {
          exports.set("default", parseExpressionValue(decl));
        }
      } else if (stmt.t === "ExportAllDeclaration") {
        const sourceSpec = getFirstChildByKey(stmt, "source")?.n;
        if (sourceSpec) {
          exportAllSpecs.push(sourceSpec);
          const targetId = resolveSpecTarget(sourceSpec);
          if (targetId != null && !exportAllTargets.includes(targetId)) {
            exportAllTargets.push(targetId);
          }
        }
      }
    }
  } else {
    // Metadata-only fallback when AST document is absent
    for (const e of exps) {
      if (e.exportKind === "export_all" && e.sourceSpecifier) {
        const tid = resolveSpecTarget(e.sourceSpecifier);
        if (tid != null && !exportAllTargets.includes(tid)) exportAllTargets.push(tid);
      } else if (e.exportKind === "re_export" && e.exportedName && e.sourceSpecifier) {
        const tid = resolveSpecTarget(e.sourceSpecifier);
        if (tid != null) {
          exports.set(e.exportedName, {
            kind: "import",
            targetFileId: tid,
            importedName: e.localName ?? e.exportedName,
            isExternal: false,
          });
        }
      } else if (e.exportedName) {
        exports.set(e.exportedName, {
          kind: "path",
          segments: [e.localName ?? e.exportedName],
        });
      }
    }
    for (const d of deps) {
      if (d.dependencyKind === "re_export_all") {
        const { targetFileId } = resolveDepTarget(d);
        if (targetFileId != null && !exportAllTargets.includes(targetFileId)) {
          exportAllTargets.push(targetFileId);
        }
      } else if (d.dependencyKind === "re_export_named" && (d.localName || d.importedName)) {
        const { targetFileId } = resolveDepTarget(d);
        if (targetFileId != null) {
          const expName = d.localName ?? d.importedName!;
          exports.set(expName, {
            kind: "import",
            targetFileId,
            importedName: d.importedName ?? expName,
            isExternal: false,
          });
        }
      }
    }
  }

  return { imports, locals, exports, exportAllTargets, exportAllSpecs, rtkThunks, closedObjects };
}

export interface ReferenceResolutionIndex {
  symbolsByFileId: Map<number, StoredSymbolRecord[]>;
  depsByImporterFileId: Map<number, StoredDependencyRecord[]>;
  exportsByFileId: Map<number, StoredModuleExportRecord[]>;
  importsByFileId?: Map<number, ModuleImportInput[]>;
  docsByFileId?: Map<number, NormalizedAstDocument>;
  filePathById?: Map<number, string>;
  fileIdByPath?: Map<string, number>;
}

interface ResolutionHit {
  fileId: number;
  sym: StoredSymbolRecord;
  via: "direct" | "barrel" | "object_prop" | "namespace" | "alias";
}

export function resolveExtractedReferences(
  refs: ExtractedAstReference[],
  index: ReferenceResolutionIndex,
  precomputedSurfaces?: Map<number, FileModuleSurface>
): ResolvedAstReference[] {
  const surfaceCache = new Map<number, FileModuleSurface>();
  const getSurface = (fileId: number): FileModuleSurface => {
    const pre = precomputedSurfaces?.get(fileId);
    if (pre) return pre;
    let s = surfaceCache.get(fileId);
    if (!s) {
      s = buildFileModuleSurface(
        index.docsByFileId?.get(fileId),
        index.depsByImporterFileId.get(fileId) ?? [],
        index.exportsByFileId.get(fileId) ?? []
      );
      surfaceCache.set(fileId, s);
    }
    return s;
  };

  const findFileSymbol = (
    fileId: number,
    symName: string,
    preferDefault = false
  ): StoredSymbolRecord[] => {
    const syms = (index.symbolsByFileId.get(fileId) ?? []).filter((s) => s.kind !== "parameter");
    if (preferDefault) {
      const defs = syms.filter((s) => s.isDefaultExport);
      if (defs.length > 0) return defs;
    }
    const topOrExported = syms.filter(
      (s) => s.name === symName && (s.parentSymbolId === null || s.isExported)
    );
    if (topOrExported.length > 0) return topOrExported;
    return syms.filter((s) => s.name === symName);
  };

  const MAX_RESOLUTION_DEPTH = 20;

  const resolveLocalBindingInFile = (
    fileId: number,
    segments: string[],
    allowContainerFallback: boolean,
    depth: number,
    visited: Set<string>,
    viaAcc: ResolutionHit["via"]
  ): ResolutionHit[] => {
    if (segments.length === 0 || depth > MAX_RESOLUTION_DEPTH) return [];
    const stateKey = `L:${fileId}:${segments.join(".")}`;
    if (visited.has(stateKey)) return [];
    visited.add(stateKey);

    const surface = getSurface(fileId);
    const head = segments[0]!;
    const tail = segments.slice(1);

    const imp = surface.imports.get(head);
    if (imp) {
      if (imp.isExternal || imp.targetFileId == null) return [];
      const nextVia: ResolutionHit["via"] =
        imp.importedName === "*"
          ? "namespace"
          : viaAcc === "direct" && depth === 0
            ? "direct"
            : viaAcc;
      return resolveExportChain(
        imp.targetFileId,
        imp.importedName,
        tail,
        allowContainerFallback,
        depth + 1,
        visited,
        nextVia
      );
    }

    const loc = surface.locals.get(head);
    if (loc) {
      return resolveBoundValue(fileId, loc, tail, allowContainerFallback, depth, visited, viaAcc);
    }

    if (tail.length === 0) {
      const syms = findFileSymbol(fileId, head, false);
      if (syms.length > 0) {
        return syms.map((sym) => ({ fileId, sym, via: viaAcc }));
      }
    } else if (allowContainerFallback) {
      const syms = findFileSymbol(fileId, head, false);
      if (syms.length > 0) {
        return syms.map((sym) => ({ fileId, sym, via: viaAcc }));
      }
    }

    return [];
  };

  const resolveBoundValue = (
    fileId: number,
    val: BoundValue,
    tailProps: string[],
    allowContainerFallback: boolean,
    depth: number,
    visited: Set<string>,
    viaAcc: ResolutionHit["via"]
  ): ResolutionHit[] => {
    if (depth > MAX_RESOLUTION_DEPTH) return [];
    if (val.kind === "opaque") return [];

    if (val.kind === "import") {
      if (val.isExternal || val.targetFileId == null) return [];
      const nextVia: ResolutionHit["via"] =
        val.importedName === "*" ? "namespace" : viaAcc === "direct" ? "barrel" : viaAcc;
      return resolveExportChain(
        val.targetFileId,
        val.importedName,
        tailProps,
        allowContainerFallback,
        depth + 1,
        visited,
        nextVia
      );
    }

    if (val.kind === "object") {
      if (tailProps.length === 0) {
        if (val.ownSymbolName) {
          const syms = findFileSymbol(fileId, val.ownSymbolName, false);
          return syms.map((sym) => ({ fileId, sym, via: "object_prop" }));
        }
        return [];
      }
      const nextProp = tailProps[0]!;
      const propVal = val.props.get(nextProp);
      if (!propVal) {
        // Explicit static object keys are known — missing property must NOT fall back to container
        return [];
      }
      const resolvedProp = resolveBoundValue(
        fileId,
        propVal,
        tailProps.slice(1),
        allowContainerFallback,
        depth,
        visited,
        viaAcc === "direct" ? "object_prop" : viaAcc
      );
      if (resolvedProp.length > 0) return resolvedProp;
      if (tailProps.length === 1 && propVal.kind === "opaque") {
        // Inline method/arrow declared directly on the object literal (`export default { fn: () => ... }`)
        const inlineSyms = findFileSymbol(fileId, nextProp, false);
        if (inlineSyms.length > 0) {
          return inlineSyms.map((sym) => ({ fileId, sym, via: "object_prop" }));
        }
        // Known non-callable config/endpoint object property (e.g. string URL constant)
        if (allowContainerFallback && val.ownSymbolName) {
          const syms = findFileSymbol(fileId, val.ownSymbolName, false);
          return syms.map((sym) => ({ fileId, sym, via: "object_prop" }));
        }
      }
      return [];
    }

    if (val.kind === "path") {
      return resolveLocalBindingInFile(
        fileId,
        [...val.segments, ...tailProps],
        allowContainerFallback,
        depth,
        visited,
        depth > 0 && viaAcc === "direct" ? "alias" : viaAcc
      );
    }

    if (val.kind === "symbol") {
      if (tailProps.length === 0) {
        const syms = findFileSymbol(fileId, val.name, val.name === "default");
        return syms.map((sym) => ({ fileId, sym, via: viaAcc }));
      }
      // `createSlice(...).actions` -> `emissions.reducer` or `emissions.actions` if exported as `const { ... }`
      const nextSeg = tailProps[0]!;
      const rest = tailProps.slice(1);
      if (rest.length === 0 && (nextSeg === "reducer" || nextSeg === "actions")) {
        const memberSyms = findFileSymbol(fileId, nextSeg, false);
        if (memberSyms.length > 0) {
          return memberSyms.map((sym) => ({ fileId, sym, via: "alias" }));
        }
      }
      return [];
    }

    return [];
  };

  const resolveExportChain = (
    fileId: number,
    exportName: string,
    tailProps: string[],
    allowContainerFallback: boolean,
    depth: number,
    visited: Set<string>,
    viaAcc: ResolutionHit["via"]
  ): ResolutionHit[] => {
    if (depth > MAX_RESOLUTION_DEPTH) return [];
    const stateKey = `E:${fileId}:${exportName}:${tailProps.join(".")}`;
    if (visited.has(stateKey)) return [];
    visited.add(stateKey);

    const surface = getSurface(fileId);

    // Namespace (`import * as ns from ...` or `export * as ns from ...`)
    if (exportName === "*") {
      if (tailProps.length === 0) return [];
      const nextExport = tailProps[0]!;
      return resolveExportChain(
        fileId,
        nextExport,
        tailProps.slice(1),
        allowContainerFallback,
        depth,
        visited,
        "namespace"
      );
    }

    const expVal = surface.exports.get(exportName);
    if (expVal) {
      const hits = resolveBoundValue(
        fileId,
        expVal,
        tailProps,
        allowContainerFallback,
        depth,
        visited,
        viaAcc
      );
      if (hits.length > 0) return hits;
    }
    if (tailProps.length === 0) {
      // Check direct exported symbol fallback (`export const { x } = slice.actions` / `export default ...`)
      const syms = findFileSymbol(fileId, exportName, exportName === "default");
      const exportedSyms = syms.filter((s) => s.isExported || s.isDefaultExport);
      if (exportedSyms.length > 0) {
        return exportedSyms.map((sym) => ({ fileId, sym, via: viaAcc }));
      }
    }

    // Check `export * from "./sub"` forwarding (collect across all matching branches to catch ambiguity)
    if (exportName !== "default" && surface.exportAllTargets.length > 0) {
      const agg: ResolutionHit[] = [];
      for (const tid of surface.exportAllTargets) {
        agg.push(
          ...resolveExportChain(
            tid,
            exportName,
            tailProps,
            allowContainerFallback,
            depth + 1,
            visited,
            "barrel"
          )
        );
      }
      if (agg.length > 0) return agg;
    }

    return [];
  };

  const dedupHits = (hits: ResolutionHit[]): ResolutionHit[] => {
    const bySym = new Map<string, ResolutionHit>();
    for (const h of hits) {
      const k = `${h.fileId}:${h.sym.symbolId}`;
      if (!bySym.has(k)) bySym.set(k, h);
    }
    return Array.from(bySym.values());
  };

  const fileSymMapCache = new Map<number, Map<string, StoredSymbolRecord>>();
  const getFileSymMap = (fileId: number): Map<string, StoredSymbolRecord> => {
    let m = fileSymMapCache.get(fileId);
    if (!m) {
      m = new Map<string, StoredSymbolRecord>();
      for (const s of index.symbolsByFileId.get(fileId) ?? []) {
        m.set(s.symbolId, s);
      }
      fileSymMapCache.set(fileId, m);
    }
    return m;
  };

  const isTypeOnlySymbol = (fileId: number, sym: StoredSymbolRecord): boolean => {
    if (sym.kind === "interface" || sym.kind === "type_alias") return true;
    if (sym.parentSymbolId) {
      const parent = getFileSymMap(fileId).get(sym.parentSymbolId);
      if (parent && (parent.kind === "interface" || parent.kind === "type_alias")) {
        return true;
      }
    }
    return false;
  };

  const isImplementationSymbol = (fileId: number, sym: StoredSymbolRecord): boolean => {
    if (isTypeOnlySymbol(fileId, sym)) return false;
    return (
      sym.kind === "function" ||
      sym.kind === "arrow_function" ||
      sym.kind === "method" ||
      sym.kind === "class"
    );
  };

  const classifyTargetKind = (
    fileId: number,
    sym: StoredSymbolRecord,
    refKind: ExtractedRefKind
  ): TargetResolutionKind => {
    if (isTypeOnlySymbol(fileId, sym)) return "type_signature";
    if (isImplementationSymbol(fileId, sym)) return "function_implementation";
    if (sym.kind === "parameter" || sym.parentSymbolId !== null) return "local_variable";
    if (refKind === "binds_handler") return "local_variable";
    return "value_or_component";
  };

  return refs.map((ref) => {
    if (ref.provenance === "jsx_inline_callback") {
      return {
        ...ref,
        status: "unresolved",
        targetFileId: null,
        targetSymbolId: null,
        targetSymbolName: null,
        targetResolutionKind: "inline_callback",
        candidateCount: 0,
        reason: "inline_jsx_callback",
      };
    }

    const surface = getSurface(ref.fileId);
    const segments = ref.qualifierName
      ? [...ref.qualifierName.split("."), ref.sourceName]
      : [ref.sourceName];
    const rootName = segments[0]!;

    if (ref.lexicalTargetSymbolId && !ref.qualifierName) {
      const localSymbol = (index.symbolsByFileId.get(ref.fileId) ?? []).find(
        (symbol) => symbol.symbolId === ref.lexicalTargetSymbolId
      );
      if (
        localSymbol &&
        !isTypeOnlySymbol(ref.fileId, localSymbol) &&
        (ref.refKind === "references_symbol" || isImplementationSymbol(ref.fileId, localSymbol))
      ) {
        return {
          ...ref,
          status: "resolved",
          targetFileId: ref.fileId,
          targetSymbolId: localSymbol.symbolId,
          targetSymbolName: localSymbol.name,
          targetResolutionKind: classifyTargetKind(ref.fileId, localSymbol, ref.refKind),
          candidateCount: 1,
          reason: "resolved_lexical",
        };
      }
    }

    if (JS_BUILTINS.has(rootName)) {
      return {
        ...ref,
        status: "unresolved",
        targetFileId: null,
        targetSymbolId: null,
        targetSymbolName: null,
        targetResolutionKind: "unresolved_or_ambiguous",
        candidateCount: 0,
        reason: "js_builtin",
      };
    }

    // 1. Import-grounded lookup (skipped if shadowed by enclosing parameter/local variable)
    const matchedImp = ref.shadowedRoot ? undefined : surface.imports.get(rootName);
    if (matchedImp) {
      if (matchedImp.isExternal) {
        return {
          ...ref,
          status: "unresolved",
          targetFileId: null,
          targetSymbolId: null,
          targetSymbolName: null,
          targetResolutionKind: "unresolved_or_ambiguous",
          candidateCount: 0,
          reason: "external_import",
        };
      }
      if (matchedImp.targetFileId != null) {
        if (!index.symbolsByFileId.has(matchedImp.targetFileId)) {
          return {
            ...ref,
            status: "unresolved",
            targetFileId: null,
            targetSymbolId: null,
            targetSymbolName: null,
            targetResolutionKind: "unresolved_or_ambiguous",
            candidateCount: 0,
            reason: "deleted_or_missing_dependency",
          };
        }
        const allowContainerFallback = ref.refKind !== "calls_symbol" && ref.refKind !== "dispatches_thunk";
        const rawHits = resolveExportChain(
          matchedImp.targetFileId,
          matchedImp.importedName,
          segments.slice(1),
          allowContainerFallback,
          0,
          new Set<string>(),
          matchedImp.importedName === "*" ? "namespace" : "direct"
        );
        const hits = dedupHits(rawHits);
        if (hits.length === 1) {
          const hit = hits[0]!;
          if (isTypeOnlySymbol(hit.fileId, hit.sym)) {
            return {
              ...ref,
              status: "unresolved",
              targetFileId: null,
              targetSymbolId: null,
              targetSymbolName: null,
              targetResolutionKind: "type_signature",
              candidateCount: 1,
              reason: "type_signature_only",
            };
          }
          const reason =
            hit.via === "object_prop"
              ? "resolved_object_property"
              : hit.via === "barrel"
                ? "resolved_barrel_reexport"
                : hit.via === "namespace"
                  ? "resolved_namespace_member"
                  : hit.via === "alias"
                    ? "resolved_alias_chain"
                    : "resolved_import";
          return {
            ...ref,
            status: "resolved",
            targetFileId: hit.fileId,
            targetSymbolId: hit.sym.symbolId,
            targetSymbolName: hit.sym.name,
            targetResolutionKind: classifyTargetKind(hit.fileId, hit.sym, ref.refKind),
            candidateCount: 1,
            reason,
          };
        }
        if (hits.length > 1) {
          const uniqFileAndName = new Set(hits.map((h) => `${h.fileId}:${h.sym.name}`));
          if (uniqFileAndName.size === 1) {
            const h0 = hits[0]!;
            if (isTypeOnlySymbol(h0.fileId, h0.sym)) {
              return {
                ...ref,
                status: "unresolved",
                targetFileId: null,
                targetSymbolId: null,
                targetSymbolName: null,
                targetResolutionKind: "type_signature",
                candidateCount: hits.length,
                reason: "type_signature_only",
              };
            }
            return {
              ...ref,
              status: "resolved",
              targetFileId: h0.fileId,
              targetSymbolId: h0.sym.symbolId,
              targetSymbolName: h0.sym.name,
              targetResolutionKind: classifyTargetKind(h0.fileId, h0.sym, ref.refKind),
              candidateCount: 1,
              reason: "resolved_import_overload",
            };
          }
          return {
            ...ref,
            status: "ambiguous",
            targetFileId: null,
            targetSymbolId: null,
            targetSymbolName: null,
            targetResolutionKind: "unresolved_or_ambiguous",
            candidateCount: hits.length,
            reason: "ambiguous_import_target",
          };
        }
        // Proven imported base-symbol resolution for object/instance member accesses
        // (e.g. `smartAxios.get(...)`, `billingClient.get(...)`) and RTK thunk lifecycle
        // properties (e.g. `myThunk.fulfilled`). Rejects namespace misses, closed static
        // object literals missing the key, ambiguous barrel targets, and type-only symbols.
        if (
          segments.length >= 2 &&
          matchedImp.importedName !== "*" &&
          ref.refKind !== "dispatches_thunk" &&
          ref.refKind !== "renders_component"
        ) {
          const rawBaseHits = resolveExportChain(
            matchedImp.targetFileId,
            matchedImp.importedName,
            [],
            false,
            0,
            new Set<string>(),
            "direct"
          );
          const baseHits = dedupHits(rawBaseHits);
          const uniqBase = new Set(baseHits.map((h) => `${h.fileId}:${h.sym.name}`));
          if (baseHits.length > 1 && uniqBase.size > 1) {
            return {
              ...ref,
              status: "ambiguous",
              targetFileId: null,
              targetSymbolId: null,
              targetSymbolName: null,
              targetResolutionKind: "unresolved_or_ambiguous",
              candidateCount: baseHits.length,
              reason: "ambiguous_import_target",
            };
          }
          if (baseHits.length >= 1 && uniqBase.size === 1) {
            const baseHit = baseHits[0]!;
            if (isTypeOnlySymbol(baseHit.fileId, baseHit.sym)) {
              return {
                ...ref,
                status: "unresolved",
                targetFileId: null,
                targetSymbolId: null,
                targetSymbolName: null,
                targetResolutionKind: "type_signature",
                candidateCount: 1,
                reason: "type_signature_only",
              };
            }
            const baseSurface = getSurface(baseHit.fileId);
            if (!baseSurface.closedObjects.has(baseHit.sym.name)) {
              if (
                segments.length === 2 &&
                RTK_THUNK_LIFECYCLE_MEMBERS.has(segments[1]!) &&
                baseSurface.rtkThunks.has(baseHit.sym.name)
              ) {
                return {
                  ...ref,
                  refKind: "references_symbol",
                  status: "resolved",
                  targetFileId: baseHit.fileId,
                  targetSymbolId: baseHit.sym.symbolId,
                  targetSymbolName: baseHit.sym.name,
                  targetResolutionKind: "value_or_component",
                  candidateCount: 1,
                  reason: "resolved_rtk_thunk_lifecycle",
                };
              }
              return {
                ...ref,
                refKind: "references_symbol",
                status: "resolved",
                targetFileId: baseHit.fileId,
                targetSymbolId: baseHit.sym.symbolId,
                targetSymbolName: baseHit.sym.name,
                targetResolutionKind: "value_or_component",
                candidateCount: 1,
                reason:
                  ref.provenance === "call_expr"
                    ? "resolved_imported_instance_member_call"
                    : "resolved_imported_instance_member_ref",
              };
            }
          }
        }
      }
      return {
        ...ref,
        status: "unresolved",
        targetFileId: null,
        targetSymbolId: null,
        targetSymbolName: null,
        targetResolutionKind: "unresolved_or_ambiguous",
        candidateCount: 0,
        reason: "unresolved_import_member",
      };
    }

    // 2. Local symbol or local object binding inside the SAME file
    if (!ref.qualifierName) {
      const allSyms = index.symbolsByFileId.get(ref.fileId) ?? [];
      const enclosingSym =
        ref.fromSymbolName != null && ref.fromSymbolLine != null
          ? allSyms.find(
              (s) =>
                s.name === ref.fromSymbolName &&
                s.startLine === ref.fromSymbolLine &&
                !isTypeOnlySymbol(ref.fileId, s)
            ) ?? null
          : null;

      const runtimeCandidates = allSyms.filter((s) => {
        if (s.kind === "parameter" || s.name !== ref.sourceName) return false;
        if (isTypeOnlySymbol(ref.fileId, s)) return false;
        if (ref.shadowedRoot) {
          return enclosingSym ? s.parentSymbolId === enclosingSym.symbolId : false;
        }
        return true;
      });

      const scopedCandidates =
        !ref.shadowedRoot && enclosingSym
          ? runtimeCandidates.filter((s) => s.parentSymbolId === enclosingSym.symbolId)
          : [];
      const effectiveCandidates =
        scopedCandidates.length > 0
          ? scopedCandidates
          : ref.shadowedRoot
            ? runtimeCandidates
            : runtimeCandidates.filter((s) => s.parentSymbolId === null).length > 0
              ? runtimeCandidates.filter((s) => s.parentSymbolId === null)
              : runtimeCandidates;

      if (effectiveCandidates.length === 1) {
        const hitSym = effectiveCandidates[0]!;
        if (ref.shadowedRoot && !isImplementationSymbol(ref.fileId, hitSym)) {
          return {
            ...ref,
            status: "unresolved",
            targetFileId: null,
            targetSymbolId: null,
            targetSymbolName: null,
            targetResolutionKind: "local_variable",
            candidateCount: 0,
            reason: "local_variable_or_prop",
          };
        }
        return {
          ...ref,
          status: "resolved",
          targetFileId: ref.fileId,
          targetSymbolId: hitSym.symbolId,
          targetSymbolName: hitSym.name,
          targetResolutionKind: classifyTargetKind(ref.fileId, hitSym, ref.refKind),
          candidateCount: 1,
          reason: "resolved_local",
        };
      }
      if (effectiveCandidates.length > 1) {
        return {
          ...ref,
          status: "ambiguous",
          targetFileId: null,
          targetSymbolId: null,
          targetSymbolName: null,
          targetResolutionKind: "unresolved_or_ambiguous",
          candidateCount: effectiveCandidates.length,
          reason: "ambiguous_local",
        };
      }
      if (ref.shadowedRoot) {
        return {
          ...ref,
          status: "unresolved",
          targetFileId: null,
          targetSymbolId: null,
          targetSymbolName: null,
          targetResolutionKind: "local_variable",
          candidateCount: 0,
          reason: "local_variable_or_prop",
        };
      }
      const typeOnlyMatches = allSyms.filter(
        (s) => s.name === ref.sourceName && isTypeOnlySymbol(ref.fileId, s)
      );
      if (typeOnlyMatches.length > 0) {
        return {
          ...ref,
          status: "unresolved",
          targetFileId: null,
          targetSymbolId: null,
          targetSymbolName: null,
          targetResolutionKind: "type_signature",
          candidateCount: typeOnlyMatches.length,
          reason: "type_signature_only",
        };
      }
    } else if (!ref.shadowedRoot) {
      // Top-level local object / alias in same file (`const obj = { a: fn }; obj.a()`)
      const locBinding = surface.locals.get(rootName);
      if (locBinding && (locBinding.kind === "object" || locBinding.kind === "path")) {
        const localHits = dedupHits(
          resolveBoundValue(
            ref.fileId,
            locBinding,
            segments.slice(1),
            false,
            0,
            new Set<string>(),
            "object_prop"
          )
        );
        if (localHits.length === 1) {
          const hit0 = localHits[0]!;
          if (isTypeOnlySymbol(hit0.fileId, hit0.sym)) {
            return {
              ...ref,
              status: "unresolved",
              targetFileId: null,
              targetSymbolId: null,
              targetSymbolName: null,
              targetResolutionKind: "type_signature",
              candidateCount: 1,
              reason: "type_signature_only",
            };
          }
          return {
            ...ref,
            status: "resolved",
            targetFileId: hit0.fileId,
            targetSymbolId: hit0.sym.symbolId,
            targetSymbolName: hit0.sym.name,
            targetResolutionKind: classifyTargetKind(hit0.fileId, hit0.sym, ref.refKind),
            candidateCount: 1,
            reason: hit0.fileId === ref.fileId ? "resolved_local" : "resolved_alias_chain",
          };
        }
        if (localHits.length > 1) {
          return {
            ...ref,
            status: "ambiguous",
            targetFileId: null,
            targetSymbolId: null,
            targetSymbolName: null,
            targetResolutionKind: "unresolved_or_ambiguous",
            candidateCount: localHits.length,
            reason: "ambiguous_member_target",
          };
        }
      }
    }

    return {
      ...ref,
      status: "unresolved",
      targetFileId: null,
      targetSymbolId: null,
      targetSymbolName: null,
      targetResolutionKind: ref.shadowedRoot ? "local_variable" : "unresolved_or_ambiguous",
      candidateCount: 0,
      reason: ref.shadowedRoot
        ? "shadowed_local"
        : ref.qualifierName
          ? "unresolved_member_or_local_obj"
          : "unresolved_unimported_ident",
    };
  });
}

export function scoreReferenceConfidence(
  resolutionStatus: string,
  reason: string
): number {
  if (resolutionStatus !== "resolved") {
    return 0.25;
  }
  switch (reason) {
    case "resolved_import":
    case "resolved_import_overload":
    case "resolved_local":
      return 0.95;
    case "resolved_barrel_reexport":
    case "resolved_object_property":
    case "resolved_rtk_thunk_lifecycle":
    case "resolved_imported_instance_member_call":
    case "resolved_imported_instance_member_ref":
      return 0.9;
    case "resolved_namespace_member":
    case "resolved_alias_chain":
      return 0.85;
    default:
      return 0.8;
  }
}

export function computeFileExportSurfaceFingerprint(
  doc: NormalizedAstDocument | undefined,
  deps: StoredDependencyRecord[],
  exports: StoredModuleExportRecord[],
  symbols: StoredSymbolRecord[]
): string {
  const surface = buildFileModuleSurface(doc, deps, exports);
  const expEntries = Array.from(surface.exports.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => [k, v]);
  const exportedSyms = symbols
    .filter((s) => s.isExported || s.isDefaultExport)
    .map((s) => `${s.name}:${s.kind}:${s.symbolId}`)
    .sort();
  const payload = JSON.stringify({
    exports: expEntries,
    exportAllTargets: surface.exportAllTargets.slice().sort((a, b) => a - b),
    exportAllSpecs: surface.exportAllSpecs.slice().sort(),
    exportedSyms,
    rtkThunks: Array.from(surface.rtkThunks).sort(),
    closedObjects: Array.from(surface.closedObjects).sort(),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export interface IncrementalFileSnapshot {
  fileId: number;
  relativePath?: string;
  doc?: NormalizedAstDocument | null;
  symbols?: StoredSymbolRecord[];
  deps?: StoredDependencyRecord[];
  exports?: StoredModuleExportRecord[];
}

export interface IncrementalUpdateMetrics {
  editedFileId: number;
  exportSurfaceChanged: boolean;
  reExtractedFiles: number;
  reResolvedFiles: number;
  affectedFileIds: number[];
  totalTrackedFiles: number;
  durationMs: number;
}

/**
 * In-memory incremental AST reference resolution engine (zero persistent storage/schema changes).
 * Tracks per-file export-surface fingerprints and reverse importer/barrel closures so single-file
 * edits or dependency deletions invalidate only affected callers instead of rebuilding the project.
 */
export class InMemoryIncrementalReferenceEngine {
  private readonly index: ReferenceResolutionIndex;
  private readonly surfacesByFileId = new Map<number, FileModuleSurface>();
  private readonly exportFingerprintByFileId = new Map<number, string>();
  private readonly extractedByFileId = new Map<number, ExtractedAstReference[]>();
  private readonly resolvedByFileId = new Map<number, ResolvedAstReference[]>();
  private readonly forwardDepsByFileId = new Map<number, Set<number>>();
  private readonly reverseImporters = new Map<number, Set<number>>();
  public readonly coldBuildMs: number;

  constructor(initialIndex: ReferenceResolutionIndex) {
    const t0 = performance.now();
    this.index = {
      symbolsByFileId: new Map(initialIndex.symbolsByFileId),
      depsByImporterFileId: new Map(initialIndex.depsByImporterFileId),
      exportsByFileId: new Map(initialIndex.exportsByFileId),
      docsByFileId: new Map(initialIndex.docsByFileId ?? []),
      filePathById: new Map(initialIndex.filePathById ?? []),
      fileIdByPath: new Map(initialIndex.fileIdByPath ?? []),
    };

    const allFileIds = Array.from(this.index.symbolsByFileId.keys());
    const extractedAll: ExtractedAstReference[] = [];

    for (const fid of allFileIds) {
      this.rebuildFileSurfaceAndGraph(fid);
      const doc = this.index.docsByFileId?.get(fid);
      const syms = this.index.symbolsByFileId.get(fid) ?? [];
      const refs = doc ? extractReferencesFromAst(doc, fid, syms) : [];
      this.extractedByFileId.set(fid, refs);
      for (const r of refs) extractedAll.push(r);
    }

    const resolvedAll = resolveExtractedReferences(
      extractedAll,
      this.index,
      this.surfacesByFileId
    );
    for (const fid of allFileIds) {
      this.resolvedByFileId.set(fid, []);
    }
    for (const r of resolvedAll) {
      let arr = this.resolvedByFileId.get(r.fileId);
      if (!arr) {
        arr = [];
        this.resolvedByFileId.set(r.fileId, arr);
      }
      arr.push(r);
    }

    this.coldBuildMs = Number((performance.now() - t0).toFixed(2));
  }

  private computeExportFingerprint(fid: number, surface: FileModuleSurface): string {
    const expEntries = Array.from(surface.exports.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => [k, v]);
    const exportedSyms = (this.index.symbolsByFileId.get(fid) ?? [])
      .filter((s) => s.isExported || s.isDefaultExport)
      .map((s) => `${s.name}:${s.kind}:${s.symbolId}`)
      .sort();
    return JSON.stringify({
      exports: expEntries,
      exportAllTargets: surface.exportAllTargets.slice().sort((a, b) => a - b),
      exportAllSpecs: surface.exportAllSpecs.slice().sort(),
      exportedSyms,
    });
  }

  private clearForwardEdges(fid: number): void {
    const prevTargets = this.forwardDepsByFileId.get(fid);
    if (!prevTargets) return;
    for (const tid of prevTargets) {
      this.reverseImporters.get(tid)?.delete(fid);
    }
    this.forwardDepsByFileId.delete(fid);
  }

  private rebuildFileSurfaceAndGraph(fid: number): string {
    const doc = this.index.docsByFileId?.get(fid);
    const deps = this.index.depsByImporterFileId.get(fid) ?? [];
    const exps = this.index.exportsByFileId.get(fid) ?? [];
    const surface = buildFileModuleSurface(doc, deps, exps);
    this.surfacesByFileId.set(fid, surface);

    const fp = this.computeExportFingerprint(fid, surface);
    this.exportFingerprintByFileId.set(fid, fp);

    this.clearForwardEdges(fid);
    const targets = new Set<number>();
    for (const imp of surface.imports.values()) {
      if (!imp.isExternal && imp.targetFileId != null) targets.add(imp.targetFileId);
    }
    for (const exp of surface.exports.values()) {
      if (exp.kind === "import" && !exp.isExternal && exp.targetFileId != null) {
        targets.add(exp.targetFileId);
      }
    }
    for (const tid of surface.exportAllTargets) {
      targets.add(tid);
    }
    for (const d of deps) {
      if (d.targetFileId != null) targets.add(d.targetFileId);
    }
    targets.delete(fid);
    this.forwardDepsByFileId.set(fid, targets);
    for (const tid of targets) {
      let rev = this.reverseImporters.get(tid);
      if (!rev) {
        rev = new Set<number>();
        this.reverseImporters.set(tid, rev);
      }
      rev.add(fid);
    }
    return fp;
  }

  private collectTransitiveDependentFiles(seedFileId: number): number[] {
    const visited = new Set<number>();
    const queue: number[] = [seedFileId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const rev = this.reverseImporters.get(cur);
      if (!rev) continue;
      for (const impFid of rev) {
        if (!visited.has(impFid) && this.index.symbolsByFileId.has(impFid)) {
          visited.add(impFid);
          queue.push(impFid);
        }
      }
    }
    return Array.from(visited);
  }

  public applyFileUpdate(snapshot: IncrementalFileSnapshot): IncrementalUpdateMetrics {
    const t0 = performance.now();
    const fid = snapshot.fileId;
    const prevFp = this.exportFingerprintByFileId.get(fid) ?? null;

    if (snapshot.relativePath !== undefined) {
      this.index.filePathById?.set(fid, snapshot.relativePath);
      this.index.fileIdByPath?.set(snapshot.relativePath, fid);
    }
    if (snapshot.doc !== undefined) {
      if (snapshot.doc) {
        this.index.docsByFileId?.set(fid, snapshot.doc);
      } else {
        this.index.docsByFileId?.delete(fid);
      }
    }
    if (snapshot.symbols !== undefined) {
      this.index.symbolsByFileId.set(fid, snapshot.symbols);
    } else if (!this.index.symbolsByFileId.has(fid)) {
      this.index.symbolsByFileId.set(fid, []);
    }
    if (snapshot.deps !== undefined) {
      this.index.depsByImporterFileId.set(fid, snapshot.deps);
    } else if (!this.index.depsByImporterFileId.has(fid)) {
      this.index.depsByImporterFileId.set(fid, []);
    }
    if (snapshot.exports !== undefined) {
      this.index.exportsByFileId.set(fid, snapshot.exports);
    } else if (!this.index.exportsByFileId.has(fid)) {
      this.index.exportsByFileId.set(fid, []);
    }

    const newFp = this.rebuildFileSurfaceAndGraph(fid);
    const exportSurfaceChanged = prevFp === null || prevFp !== newFp;

    let reExtractedFiles = 0;
    if (snapshot.doc !== undefined || snapshot.symbols !== undefined || !this.extractedByFileId.has(fid)) {
      const doc = this.index.docsByFileId?.get(fid);
      const syms = this.index.symbolsByFileId.get(fid) ?? [];
      this.extractedByFileId.set(fid, doc ? extractReferencesFromAst(doc, fid, syms) : []);
      reExtractedFiles = 1;
    }

    const dirtySet = new Set<number>([fid]);
    if (exportSurfaceChanged) {
      for (const depFid of this.collectTransitiveDependentFiles(fid)) {
        dirtySet.add(depFid);
      }
    }
    const dirtyIds = Array.from(dirtySet);
    const refsToResolve: ExtractedAstReference[] = [];
    for (const dId of dirtyIds) {
      this.resolvedByFileId.set(dId, []);
      for (const r of this.extractedByFileId.get(dId) ?? []) {
        refsToResolve.push(r);
      }
    }
    const resolvedBatch = resolveExtractedReferences(refsToResolve, this.index, this.surfacesByFileId);
    for (const r of resolvedBatch) {
      let arr = this.resolvedByFileId.get(r.fileId);
      if (!arr) {
        arr = [];
        this.resolvedByFileId.set(r.fileId, arr);
      }
      arr.push(r);
    }

    return {
      editedFileId: fid,
      exportSurfaceChanged,
      reExtractedFiles,
      reResolvedFiles: dirtyIds.length,
      affectedFileIds: dirtyIds,
      totalTrackedFiles: this.index.symbolsByFileId.size,
      durationMs: Number((performance.now() - t0).toFixed(3)),
    };
  }

  public applyFileDelete(fileId: number): IncrementalUpdateMetrics {
    const t0 = performance.now();
    const affectedDependents = this.collectTransitiveDependentFiles(fileId);

    this.clearForwardEdges(fileId);
    const revSet = this.reverseImporters.get(fileId);
    if (revSet) {
      this.reverseImporters.delete(fileId);
    }
    const oldPath = this.index.filePathById?.get(fileId);
    if (oldPath) this.index.fileIdByPath?.delete(oldPath);
    this.index.filePathById?.delete(fileId);
    this.index.docsByFileId?.delete(fileId);
    this.index.symbolsByFileId.delete(fileId);
    this.index.depsByImporterFileId.delete(fileId);
    this.index.exportsByFileId.delete(fileId);
    this.surfacesByFileId.delete(fileId);
    this.exportFingerprintByFileId.delete(fileId);
    this.extractedByFileId.delete(fileId);
    this.resolvedByFileId.delete(fileId);

    const refsToResolve: ExtractedAstReference[] = [];
    for (const dId of affectedDependents) {
      // Refresh surface in case exportAllTargets referenced deleted fileId
      this.rebuildFileSurfaceAndGraph(dId);
      this.resolvedByFileId.set(dId, []);
      for (const r of this.extractedByFileId.get(dId) ?? []) {
        refsToResolve.push(r);
      }
    }
    const resolvedBatch = resolveExtractedReferences(refsToResolve, this.index, this.surfacesByFileId);
    for (const r of resolvedBatch) {
      let arr = this.resolvedByFileId.get(r.fileId);
      if (!arr) {
        arr = [];
        this.resolvedByFileId.set(r.fileId, arr);
      }
      arr.push(r);
    }

    return {
      editedFileId: fileId,
      exportSurfaceChanged: true,
      reExtractedFiles: 0,
      reResolvedFiles: affectedDependents.length,
      affectedFileIds: affectedDependents,
      totalTrackedFiles: this.index.symbolsByFileId.size,
      durationMs: Number((performance.now() - t0).toFixed(3)),
    };
  }

  public getResolvedForFile(fileId: number): ResolvedAstReference[] {
    return this.resolvedByFileId.get(fileId) ?? [];
  }

  public getAllResolved(): ResolvedAstReference[] {
    const out: ResolvedAstReference[] = [];
    for (const arr of this.resolvedByFileId.values()) {
      for (const r of arr) out.push(r);
    }
    return out;
  }
}
