import crypto from "node:crypto";
import type {
  ModuleExportInput,
  ModuleImportInput,
  SymbolKind,
  SymbolRecordInput,
  SymbolSemanticRole,
  SymbolVisibility,
} from "../../../native/codetraxisCore";
import type {
  NormalizedAstDocument,
  NormalizedAstNode,
} from "../parsers/parserTypes";

export const SYMBOL_EXTRACTOR_VERSION = 3;

const REACT_BUILTIN_HOOKS = new Set([
  "useState",
  "useEffect",
  "useContext",
  "useReducer",
  "useCallback",
  "useMemo",
  "useRef",
  "useImperativeHandle",
  "useLayoutEffect",
  "useDebugValue",
  "useDeferredValue",
  "useTransition",
  "useId",
  "useSyncExternalStore",
  "useInsertionEffect",
  "useOptimistic",
  "useActionState",
  "useFormStatus",
]);

const RN_PRIMITIVE_COMPONENTS = new Set([
  "View",
  "Text",
  "ScrollView",
  "FlatList",
  "SectionList",
  "TextInput",
  "TouchableOpacity",
  "TouchableHighlight",
  "TouchableWithoutFeedback",
  "Pressable",
  "Image",
  "ImageBackground",
  "SafeAreaView",
  "KeyboardAvoidingView",
  "ActivityIndicator",
  "Modal",
  "Switch",
  "Button",
  "StatusBar",
]);

export interface SymbolExtractionResult {
  symbols: SymbolRecordInput[];
  imports: ModuleImportInput[];
  exports: ModuleExportInput[];
}

interface MutableSymbolRecord extends SymbolRecordInput {
  _evidence?: {
    hasJsxReturn: boolean;
    hasJsxInBody: boolean;
    hasCreateElement: boolean;
    hasJsxReturnTypeAnnotation: boolean;
    hookCalls: Set<string>;
    rnJsxTags: Set<string>;
    hasRenderMethod: boolean;
    extendsReactComponent: boolean;
  };
}

interface ScopeContext {
  scopeKey: string;
  lexicalKind: "module" | "function" | "block" | "catch" | "loop" | "class" | "type" | "object" | "initializer";
  parentSymbolId: string | null;
  qualifiedPrefix: string;
  occurrences: Map<string, number>;
  symbolRef: MutableSymbolRecord | null;
  objectMembers: boolean;
}

interface PendingExportWrapper {
  isExported: boolean;
  isDefaultExport: boolean;
  isTypeOnly: boolean;
  exportWrapperNode: NormalizedAstNode;
}

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 32);
}

function computeSymbolId(
  projectId: string,
  fileId: number,
  scopeKey: string,
  kind: SymbolKind,
  name: string,
  ordinal: number
): string {
  return sha256Short(
    `sym:v1:${projectId}:${fileId}:${scopeKey}:${kind}:${name}:${ordinal}`
  );
}

function computeImportId(
  projectId: string,
  fileId: number,
  importKind: string,
  sourceSpecifier: string,
  importedName: string | null,
  localName: string | null,
  isTypeOnly: boolean,
  ordinal: number
): string {
  return sha256Short(
    `imp:v1:${projectId}:${fileId}:${importKind}:${sourceSpecifier}:${importedName ?? ""}:${localName ?? ""}:${isTypeOnly ? 1 : 0}:${ordinal}`
  );
}

function computeExportId(
  projectId: string,
  fileId: number,
  exportKind: string,
  exportedName: string | null,
  localName: string | null,
  sourceSpecifier: string | null,
  isTypeOnly: boolean,
  ordinal: number
): string {
  return sha256Short(
    `exp:v1:${projectId}:${fileId}:${exportKind}:${exportedName ?? ""}:${localName ?? ""}:${sourceSpecifier ?? ""}:${isTypeOnly ? 1 : 0}:${ordinal}`
  );
}

function nextOccurrence(
  counters: Map<string, number>,
  kind: string,
  name: string
): number {
  const key = `${kind}:${name}`;
  const current = counters.get(key) ?? 0;
  counters.set(key, current + 1);
  return current;
}

function getChildrenByKey(node: NormalizedAstNode, key: string): NormalizedAstNode[] {
  if (!node.c) return [];
  const out: NormalizedAstNode[] = [];
  for (const child of node.c) {
    if (child.k === key) out.push(child);
  }
  return out;
}

function getFirstChildByKey(node: NormalizedAstNode, key: string): NormalizedAstNode | null {
  if (!node.c) return null;
  for (const child of node.c) {
    if (child.k === key) return child;
  }
  return null;
}

function extractNodeSpan(node: NormalizedAstNode): {
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
} {
  const loc = node.l;
  return {
    startOffset: node.s ?? 0,
    endOffset: node.e ?? node.s ?? 0,
    startLine: loc?.[0] ?? 0,
    startColumn: loc?.[1] ?? 0,
    endLine: loc?.[2] ?? loc?.[0] ?? 0,
    endColumn: loc?.[3] ?? loc?.[1] ?? 0,
  };
}

function extractSimpleName(node: NormalizedAstNode | null | undefined): string | null {
  if (!node) return null;
  if (
    (node.t === "Identifier" ||
      node.t === "JSXIdentifier" ||
      node.t === "StringLiteral" ||
      node.t === "NumericLiteral") &&
    typeof node.n === "string" &&
    node.n.length > 0
  ) {
    return node.n;
  }
  if (node.t === "PrivateName") {
    const inner = getFirstChildByKey(node, "id") ?? node.c?.[0];
    if (inner?.n) return `#${inner.n}`;
  }
  if (node.t === "TSQualifiedName" || node.t === "MemberExpression") {
    const left = extractSimpleName(getFirstChildByKey(node, "left") ?? getFirstChildByKey(node, "object"));
    const right = extractSimpleName(getFirstChildByKey(node, "right") ?? getFirstChildByKey(node, "property"));
    if (left && right) return `${left}.${right}`;
    return right ?? left;
  }
  return null;
}

function extractStaticPropertyName(
  node: NormalizedAstNode | null | undefined,
  computed: boolean
): string | null {
  if (!node) return null;
  if (computed && node.t !== "StringLiteral" && node.t !== "NumericLiteral") {
    return null;
  }
  if (
    node.t === "Identifier" ||
    node.t === "StringLiteral" ||
    node.t === "NumericLiteral" ||
    node.t === "PrivateName"
  ) {
    return extractSimpleName(node);
  }
  return null;
}

function unwrapTypeWrapperExpression(node: NormalizedAstNode): NormalizedAstNode {
  let cur = node;
  for (let i = 0; i < 8; i++) {
    if (
      cur.t === "TSAsExpression" ||
      cur.t === "TSSatisfiesExpression" ||
      cur.t === "TSTypeAssertion" ||
      cur.t === "TSNonNullExpression" ||
      cur.t === "ParenthesizedExpression"
    ) {
      const inner = getFirstChildByKey(cur, "expression");
      if (!inner) break;
      cur = inner;
      continue;
    }
    break;
  }
  return cur;
}

function getSupportedHofCallable(node: NormalizedAstNode | null): NormalizedAstNode | null {
  if (!node || node.t !== "CallExpression") return null;
  const calleeName = extractSimpleName(getFirstChildByKey(node, "callee"));
  const shortName = calleeName?.split(".").pop();
  if (shortName !== "memo" && shortName !== "forwardRef") return null;
  return (
    getChildrenByKey(node, "arguments").find(
      (arg) => arg.t === "FunctionExpression" || arg.t === "ArrowFunctionExpression"
    ) ?? null
  );
}

/**
 * Collects identifier names referenced as values (including shorthands, nested object literals,
 * and spread arguments) inside an object literal or simple identifier export expression.
 */
function collectExportedExpressionIdentifierRefs(
  exprNode: NormalizedAstNode,
  out: Set<string>
): void {
  const stack: NormalizedAstNode[] = [exprNode];
  while (stack.length > 0) {
    const cur = unwrapTypeWrapperExpression(stack.pop()!);
    if (cur.t === "Identifier" && typeof cur.n === "string" && cur.n.length > 0) {
      out.add(cur.n);
      continue;
    }
    if (cur.t === "ObjectExpression") {
      const props = getChildrenByKey(cur, "properties");
      for (let i = props.length - 1; i >= 0; i--) {
        const prop = props[i];
        if (!prop) continue;
        if (prop.t === "ObjectProperty") {
          const val = getFirstChildByKey(prop, "value");
          if (val) {
            stack.push(val);
          } else if (prop.m?.shorthand) {
            const key = getFirstChildByKey(prop, "key");
            if (key?.t === "Identifier" && key.n) out.add(key.n);
          }
        } else if (prop.t === "SpreadElement") {
          const arg = getFirstChildByKey(prop, "argument");
          if (arg) stack.push(arg);
        }
      }
      continue;
    }
    if (cur.t === "MemberExpression") {
      const obj = getFirstChildByKey(cur, "object");
      if (obj) stack.push(obj);
    }
  }
}

function normalizeVisibility(raw: unknown): SymbolVisibility | null {
  if (raw === "public" || raw === "protected" || raw === "private") {
    return raw;
  }
  return null;
}

/**
 * Extracts bound Identifier nodes from a variable/parameter pattern without descending
 * into nested type annotations or default initializer expressions.
 */
function collectPatternBindings(pattern: NormalizedAstNode): Array<{
  name: string;
  spanNode: NormalizedAstNode;
}> {
  const out: Array<{ name: string; spanNode: NormalizedAstNode }> = [];
  const stack: NormalizedAstNode[] = [pattern];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.t === "TSTypeAnnotation") continue;
    if (cur.t === "Identifier" && cur.n) {
      out.push({ name: cur.n, spanNode: cur });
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
    if (cur.t === "ArrayPattern") {
      const elems = getChildrenByKey(cur, "elements");
      for (let i = elems.length - 1; i >= 0; i -= 1) {
        if (elems[i]) stack.push(elems[i]!);
      }
      continue;
    }
    if (cur.t === "ObjectPattern") {
      const props = getChildrenByKey(cur, "properties");
      for (let i = props.length - 1; i >= 0; i -= 1) {
        const prop = props[i];
        if (!prop) continue;
        if (prop.t === "ObjectProperty") {
          const val = getFirstChildByKey(prop, "value");
          if (val) stack.push(val);
        } else if (prop.t === "RestElement") {
          const arg = getFirstChildByKey(prop, "argument");
          if (arg) stack.push(arg);
        }
      }
    }
  }
  return out;
}

function hasJsxTypeAnnotation(node: NormalizedAstNode): boolean {
  const stack: NormalizedAstNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.t === "Identifier" && (cur.n === "JSX" || cur.n === "Element" || cur.n === "ReactElement" || cur.n === "ReactNode" || cur.n === "FC" || cur.n === "FunctionComponent")) {
      return true;
    }
    if (cur.c) {
      for (const ch of cur.c) stack.push(ch);
    }
  }
  return false;
}

interface FileImportEvidence {
  hasReactImport: boolean;
  hasReactNativeImport: boolean;
  importedReactNativeIdentifiers: Set<string>;
}

function pushReactEvidenceForExpressionSubtree(
  node: NormalizedAstNode,
  callable: MutableSymbolRecord,
  inReturnContext: boolean
): void {
  const ev = callable._evidence;
  if (!ev) return;

  interface EvFrame {
    n: NormalizedAstNode;
    ret: boolean;
  }
  const stack: EvFrame[] = [{ n: node, ret: inReturnContext }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const cur = frame.n;
    const isNestedFunction =
      cur !== node &&
      (cur.t === "FunctionDeclaration" ||
        cur.t === "FunctionExpression" ||
        cur.t === "ArrowFunctionExpression" ||
        cur.t === "ClassDeclaration");
    if (isNestedFunction) continue;

    if (cur.t === "JSXElement" || cur.t === "JSXFragment") {
      ev.hasJsxInBody = true;
      if (frame.ret) ev.hasJsxReturn = true;
      if (cur.t === "JSXElement") {
        const opening = getFirstChildByKey(cur, "openingElement");
        const tagNode = opening ? getFirstChildByKey(opening, "name") : null;
        const tagName = extractSimpleName(tagNode);
        if (tagName && RN_PRIMITIVE_COMPONENTS.has(tagName)) {
          ev.rnJsxTags.add(tagName);
        }
      }
    } else if (cur.t === "CallExpression") {
      const callee = getFirstChildByKey(cur, "callee");
      const calleeName = extractSimpleName(callee);
      if (calleeName) {
        if (
          calleeName === "React.createElement" ||
          calleeName === "createElement" ||
          calleeName === "_jsx"
        ) {
          ev.hasCreateElement = true;
          if (frame.ret) ev.hasJsxReturn = true;
        }
        const shortName = calleeName.includes(".")
          ? calleeName.slice(calleeName.lastIndexOf(".") + 1)
          : calleeName;
        if (/^use[A-Z][A-Za-z0-9_]*$/.test(shortName)) {
          ev.hookCalls.add(shortName);
        }
      }
    }

    const nextRet =
      frame.ret ||
      cur.t === "ReturnStatement" ||
      (cur.t === "ArrowFunctionExpression" && cur.k === "body");

    if (cur.c) {
      for (let i = cur.c.length - 1; i >= 0; i -= 1) {
        const ch = cur.c[i];
        if (ch) {
          stack.push({
            n: ch,
            ret:
              cur.t === "ReturnStatement"
                ? true
                : cur.t === "BlockStatement"
                  ? false
                  : nextRet,
          });
        }
      }
    }
  }
}

function finalizeSemanticClassification(
  sym: MutableSymbolRecord,
  language: string,
  fileEvidence: FileImportEvidence
): void {
  const ev = sym._evidence;
  if (!ev) return;

  if (sym.kind === "function" || sym.kind === "arrow_function") {
    // 1. Custom hook check (conservative Rules-of-Hooks heuristic)
    if (/^use[A-Z][A-Za-z0-9_]*$/.test(sym.name)) {
      const signals: string[] = ["name:use*"];
      let score = 0;
      if (ev.hookCalls.size > 0) {
        let builtinCount = 0;
        for (const h of ev.hookCalls) {
          if (REACT_BUILTIN_HOOKS.has(h)) builtinCount += 1;
        }
        signals.push(
          builtinCount > 0
            ? `calls-react-hooks(${builtinCount}/${ev.hookCalls.size})`
            : `calls-hooks(${ev.hookCalls.size})`
        );
        score += builtinCount > 0 ? 0.65 : 0.45;
      }
      if (fileEvidence.hasReactImport) {
        signals.push("react-import");
        score += 0.25;
      }
      if (fileEvidence.hasReactNativeImport) {
        signals.push("react-native-import");
        score += 0.1;
      }
      if (sym.isExported) {
        signals.push("exported");
        score += 0.1;
      }
      // Require actual hook usage or React/RN import so plain utilities named useXxx aren't misclassified
      if (ev.hookCalls.size > 0 || fileEvidence.hasReactImport || fileEvidence.hasReactNativeImport) {
        sym.semanticRole = "custom_hook" as SymbolSemanticRole;
        sym.semanticConfidence = Math.min(0.98, Number((0.45 + score * 0.5).toFixed(2)));
        sym.semanticEvidence = signals.join(",");
        return;
      }
    }

    // 2. React / React Native component check
    const hasJsx = ev.hasJsxReturn || ev.hasJsxInBody || ev.hasCreateElement;
    const isPascalCase = /^[A-Z][A-Za-z0-9_]*$/.test(sym.name);
    const isDefaultInJsx =
      sym.isDefaultExport && (language === "tsx" || language === "jsx");
    if (
      (hasJsx || ev.hasJsxReturnTypeAnnotation) &&
      (isPascalCase || isDefaultInJsx)
    ) {
      const signals: string[] = [];
      let score = 0;
      if (ev.hasJsxReturn) {
        signals.push("jsx-return");
        score += 0.45;
      } else if (ev.hasJsxInBody) {
        signals.push("jsx-body");
        score += 0.3;
      }
      if (ev.hasCreateElement) {
        signals.push("createElement");
        score += 0.35;
      }
      if (ev.hasJsxReturnTypeAnnotation) {
        signals.push("jsx-return-type");
        score += 0.25;
      }
      if (fileEvidence.hasReactNativeImport) {
        signals.push("react-native-import");
        score += 0.15;
      } else if (fileEvidence.hasReactImport) {
        signals.push("react-import");
        score += 0.1;
      }
      if (ev.rnJsxTags.size > 0) {
        signals.push(`rn-primitives(${Array.from(ev.rnJsxTags).slice(0, 3).join("|")})`);
        score += 0.15;
      }
      if (isPascalCase) {
        signals.push("pascal-case");
        score += 0.1;
      }

      sym.semanticRole = "component" as SymbolSemanticRole;
      sym.semanticConfidence = Math.min(0.99, Number(Math.max(0.65, score).toFixed(2)));
      sym.semanticEvidence = signals.join(",");
      return;
    }
  }

  if (sym.kind === "class" && ev.extendsReactComponent) {
    const signals: string[] = ["extends-react-component"];
    let score = 0.8;
    if (ev.hasRenderMethod) {
      signals.push("render-method");
      score += 0.12;
    }
    if (fileEvidence.hasReactNativeImport) {
      signals.push("react-native-import");
      score += 0.05;
    } else if (fileEvidence.hasReactImport) {
      signals.push("react-import");
      score += 0.03;
    }
    sym.semanticRole = "component" as SymbolSemanticRole;
    sym.semanticConfidence = Math.min(0.99, Number(score.toFixed(2)));
    sym.semanticEvidence = signals.join(",");
  }
}

export function extractSymbolsFromAst(
  doc: NormalizedAstDocument,
  projectId: string,
  fileId: number
): SymbolExtractionResult {
  const symbols: MutableSymbolRecord[] = [];
  const topLevelByName = new Map<string, MutableSymbolRecord[]>();
  const objectRefsByVarName = new Map<string, Set<string>>();
  const exportedObjectLiteralRefs = new Set<string>();
  const importedLocalNames = new Set<string>();
  const imports: ModuleImportInput[] = [];
  const exportsList: ModuleExportInput[] = [];

  const fileEvidence: FileImportEvidence = {
    hasReactImport: false,
    hasReactNativeImport: false,
    importedReactNativeIdentifiers: new Set<string>(),
  };

  let importOrd = 0;
  let exportOrd = 0;

  const rootScope: ScopeContext = {
    scopeKey: "__file__",
    lexicalKind: "module",
    parentSymbolId: null,
    qualifiedPrefix: "",
    occurrences: new Map<string, number>(),
    symbolRef: null,
    objectMembers: false,
  };
  const scopeStack: ScopeContext[] = [rootScope];

  function currentScope(): ScopeContext {
    return scopeStack[scopeStack.length - 1] ?? rootScope;
  }

  function registerSymbol(input: {
    name: string;
    kind: SymbolKind;
    spanNode: NormalizedAstNode;
    isExported: boolean;
    isDefaultExport: boolean;
    isAsync?: boolean;
    isStatic?: boolean;
    isAbstract?: boolean;
    visibility?: SymbolVisibility | null;
    confidence?: number;
    initEvidenceTarget?: boolean;
    scopeSelection?: "current" | "function";
  }): MutableSymbolRecord {
    const scope =
      input.scopeSelection === "function"
        ? ([...scopeStack].reverse().find((candidate) =>
            candidate.lexicalKind === "function" || candidate.lexicalKind === "module"
          ) ?? rootScope)
        : currentScope();
    const ordinal = nextOccurrence(scope.occurrences, input.kind, input.name);
    const symbolId = computeSymbolId(
      projectId,
      fileId,
      scope.scopeKey,
      input.kind,
      input.name,
      ordinal
    );
    const qualifiedName = scope.qualifiedPrefix
      ? `${scope.qualifiedPrefix}.${input.name}`
      : input.name;
    const span = extractNodeSpan(input.spanNode);

    const record: MutableSymbolRecord = {
      symbolId,
      parentSymbolId: scope.parentSymbolId,
      name: input.name,
      qualifiedName,
      kind: input.kind,
      semanticRole: null,
      semanticConfidence: null,
      semanticEvidence: null,
      language: doc.language,
      ...span,
      isExported: input.isExported,
      isDefaultExport: input.isDefaultExport,
      isAsync: Boolean(input.isAsync),
      isStatic: Boolean(input.isStatic),
      isAbstract: Boolean(input.isAbstract),
      visibility: input.visibility ?? null,
      confidence: input.confidence ?? 1.0,
    };

    if (input.initEvidenceTarget) {
      record._evidence = {
        hasJsxReturn: false,
        hasJsxInBody: false,
        hasCreateElement: false,
        hasJsxReturnTypeAnnotation: false,
        hookCalls: new Set(),
        rnJsxTags: new Set(),
        hasRenderMethod: false,
        extendsReactComponent: false,
      };
    }

    symbols.push(record);
    if (scope.parentSymbolId === null) {
      const list = topLevelByName.get(input.name);
      if (list) {
        list.push(record);
      } else {
        topLevelByName.set(input.name, [record]);
      }
    }
    return record;
  }

  function recordImportDecl(node: NormalizedAstNode): void {
    const sourceNode = getFirstChildByKey(node, "source");
    const sourceSpecifier = sourceNode?.n;
    if (!sourceSpecifier) return;

    if (sourceSpecifier === "react" || sourceSpecifier.startsWith("react/")) {
      fileEvidence.hasReactImport = true;
    }
    if (
      sourceSpecifier === "react-native" ||
      sourceSpecifier.startsWith("react-native/") ||
      sourceSpecifier === "expo" ||
      sourceSpecifier.startsWith("expo-")
    ) {
      fileEvidence.hasReactNativeImport = true;
    }

    const declTypeOnly = node.m?.importKind === "type" || node.m?.importKind === "typeof";
    const span = extractNodeSpan(node);
    const specifiers = getChildrenByKey(node, "specifiers");

    if (specifiers.length === 0) {
      const importId = computeImportId(
        projectId,
        fileId,
        "side_effect",
        sourceSpecifier,
        null,
        null,
        declTypeOnly,
        importOrd++
      );
      imports.push({
        importId,
        sourceSpecifier,
        importKind: "side_effect",
        importedName: null,
        localName: null,
        isTypeOnly: declTypeOnly,
        ...span,
      });
      return;
    }

    for (const spec of specifiers) {
      const specSpan = extractNodeSpan(spec);
      if (spec.t === "ImportDefaultSpecifier") {
        const localName = extractSimpleName(getFirstChildByKey(spec, "local"));
        if (localName) importedLocalNames.add(localName);
        const importId = computeImportId(
          projectId,
          fileId,
          "default",
          sourceSpecifier,
          "default",
          localName,
          declTypeOnly,
          importOrd++
        );
        imports.push({
          importId,
          sourceSpecifier,
          importKind: "default",
          importedName: "default",
          localName,
          isTypeOnly: declTypeOnly,
          ...specSpan,
        });
      } else if (spec.t === "ImportNamespaceSpecifier") {
        const localName = extractSimpleName(getFirstChildByKey(spec, "local"));
        if (localName) importedLocalNames.add(localName);
        const importId = computeImportId(
          projectId,
          fileId,
          "namespace",
          sourceSpecifier,
          "*",
          localName,
          declTypeOnly,
          importOrd++
        );
        imports.push({
          importId,
          sourceSpecifier,
          importKind: "namespace",
          importedName: "*",
          localName,
          isTypeOnly: declTypeOnly,
          ...specSpan,
        });
      } else if (spec.t === "ImportSpecifier") {
        const importedName = extractSimpleName(getFirstChildByKey(spec, "imported"));
        const localName = extractSimpleName(getFirstChildByKey(spec, "local")) ?? importedName;
        if (localName) importedLocalNames.add(localName);
        const isTypeOnly =
          declTypeOnly ||
          spec.m?.importKind === "type" ||
          spec.m?.importKind === "typeof";
        if (sourceSpecifier === "react-native" && localName) {
          fileEvidence.importedReactNativeIdentifiers.add(localName);
        }
        const importId = computeImportId(
          projectId,
          fileId,
          "named",
          sourceSpecifier,
          importedName,
          localName,
          isTypeOnly,
          importOrd++
        );
        imports.push({
          importId,
          sourceSpecifier,
          importKind: "named",
          importedName,
          localName,
          isTypeOnly,
          ...specSpan,
        });
      }
    }
  }

  type StackWorkItem =
    | {
        op: "visit";
        node: NormalizedAstNode;
        exportCtx: PendingExportWrapper | null;
      }
    | {
        op: "exit_scope";
        symbol: MutableSymbolRecord | null;
      };

  const workStack: StackWorkItem[] = [
    { op: "visit", node: doc.root, exportCtx: null },
  ];

  function pushChildrenReversed(
    children: NormalizedAstNode[],
    exportCtx: PendingExportWrapper | null = null
  ): void {
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const ch = children[i];
      if (ch) workStack.push({ op: "visit", node: ch, exportCtx });
    }
  }

  function pushLexicalScope(
    lexicalKind: ScopeContext["lexicalKind"],
    options: {
      owner?: MutableSymbolRecord | null;
      qualifiedPrefix?: string;
      objectMembers?: boolean;
    } = {}
  ): ScopeContext {
    const enclosing = currentScope();
    const ordinal = nextOccurrence(enclosing.occurrences, "__scope__", lexicalKind);
    const owner = options.owner === undefined ? enclosing.symbolRef : options.owner;
    const scope: ScopeContext = {
      scopeKey: `${enclosing.scopeKey}/lex:${lexicalKind}:${ordinal}`,
      lexicalKind,
      parentSymbolId: owner?.symbolId ?? enclosing.parentSymbolId,
      qualifiedPrefix:
        options.qualifiedPrefix ?? owner?.qualifiedName ?? enclosing.qualifiedPrefix,
      occurrences: new Map<string, number>(),
      symbolRef: owner ?? enclosing.symbolRef,
      objectMembers: options.objectMembers ?? false,
    };
    scopeStack.push(scope);
    return scope;
  }

  function extractCallableParams(callableNode: NormalizedAstNode): void {
    const params = getChildrenByKey(callableNode, "params");
    for (const p of params) {
      if (p.t === "TSParameterProperty") {
        const innerParam = getFirstChildByKey(p, "parameter");
        if (innerParam) {
          for (const b of collectPatternBindings(innerParam)) {
            registerSymbol({
              name: b.name,
              kind: "parameter",
              spanNode: b.spanNode,
              isExported: false,
              isDefaultExport: false,
              visibility: normalizeVisibility(p.m?.accessibility),
            });
          }
        }
        continue;
      }
      for (const b of collectPatternBindings(p)) {
        registerSymbol({
          name: b.name,
          kind: "parameter",
          spanNode: b.spanNode,
          isExported: false,
          isDefaultExport: false,
        });
      }
    }
  }

  while (workStack.length > 0) {
    const item = workStack.pop()!;

    if (item.op === "exit_scope") {
      const exitedScope = scopeStack.pop();
      void exitedScope;
      if (item.symbol) {
        finalizeSemanticClassification(item.symbol, doc.language, fileEvidence);
      }
      continue;
    }

    const node = item.node;
    const expCtx = item.exportCtx;

    // Never extract runtime symbols from pure TypeScript type annotations or comments
    if (node.t === "TSTypeAnnotation" || node.t === "TSTypeParameterDeclaration") {
      continue;
    }

    if (node.t === "ImportDeclaration") {
      recordImportDecl(node);
      continue;
    }

    if (node.t === "TSImportEqualsDeclaration") {
      const idName = extractSimpleName(getFirstChildByKey(node, "id"));
      const modRef = getFirstChildByKey(node, "moduleReference");
      const expr = modRef ? getFirstChildByKey(modRef, "expression") : null;
      const spec = expr?.t === "StringLiteral" ? expr.n : extractSimpleName(modRef);
      if (spec) {
        const span = extractNodeSpan(node);
        imports.push({
          importId: computeImportId(
            projectId,
            fileId,
            "equals",
            spec,
            null,
            idName,
            false,
            importOrd++
          ),
          sourceSpecifier: spec,
          importKind: "equals",
          importedName: null,
          localName: idName,
          isTypeOnly: false,
          ...span,
        });
      }
      continue;
    }

    if (node.t === "ExportAllDeclaration") {
      const source = getFirstChildByKey(node, "source")?.n ?? null;
      const isTypeOnly = node.m?.exportKind === "type";
      const span = extractNodeSpan(node);
      exportsList.push({
        exportId: computeExportId(
          projectId,
          fileId,
          "export_all",
          "*",
          null,
          source,
          isTypeOnly,
          exportOrd++
        ),
        exportedName: "*",
        localName: null,
        localSymbolId: null,
        sourceSpecifier: source,
        exportKind: "export_all",
        isTypeOnly,
        ...span,
      });
      continue;
    }

    if (node.t === "ExportNamedDeclaration") {
      const isTypeOnly = node.m?.exportKind === "type";
      const decl = getFirstChildByKey(node, "declaration");
      if (decl) {
        workStack.push({
          op: "visit",
          node: decl,
          exportCtx: {
            isExported: true,
            isDefaultExport: false,
            isTypeOnly,
            exportWrapperNode: node,
          },
        });
        continue;
      }

      const sourceSpecifier = getFirstChildByKey(node, "source")?.n ?? null;
      const specifiers = getChildrenByKey(node, "specifiers");
      for (const spec of specifiers) {
        const span = extractNodeSpan(spec);
        if (spec.t === "ExportNamespaceSpecifier") {
          const exportedName = extractSimpleName(getFirstChildByKey(spec, "exported"));
          exportsList.push({
            exportId: computeExportId(
              projectId,
              fileId,
              "export_all_as",
              exportedName,
              null,
              sourceSpecifier,
              isTypeOnly,
              exportOrd++
            ),
            exportedName,
            localName: null,
            localSymbolId: null,
            sourceSpecifier,
            exportKind: "export_all_as",
            isTypeOnly,
            ...span,
          });
        } else if (spec.t === "ExportSpecifier") {
          const localName = extractSimpleName(getFirstChildByKey(spec, "local"));
          const exportedName =
            extractSimpleName(getFirstChildByKey(spec, "exported")) ?? localName;
          const specTypeOnly = isTypeOnly || spec.m?.exportKind === "type";
          const exportKind = sourceSpecifier ? "re_export" : "named";
          exportsList.push({
            exportId: computeExportId(
              projectId,
              fileId,
              exportKind,
              exportedName,
              localName,
              sourceSpecifier,
              specTypeOnly,
              exportOrd++
            ),
            exportedName,
            localName,
            localSymbolId: null,
            sourceSpecifier,
            exportKind,
            isTypeOnly: specTypeOnly,
            ...span,
          });
        }
      }
      continue;
    }

    if (node.t === "ExportDefaultDeclaration") {
      const decl = getFirstChildByKey(node, "declaration");
      if (!decl) continue;
      if (
        decl.t === "FunctionDeclaration" ||
        decl.t === "ClassDeclaration" ||
        decl.t === "ArrowFunctionExpression" ||
        decl.t === "FunctionExpression" ||
        decl.t === "ClassExpression" ||
        decl.t === "TSInterfaceDeclaration"
      ) {
        workStack.push({
          op: "visit",
          node: decl,
          exportCtx: {
            isExported: true,
            isDefaultExport: true,
            isTypeOnly: false,
            exportWrapperNode: node,
          },
        });
      } else {
        const unwrappedDecl = unwrapTypeWrapperExpression(decl);
        const localName = extractSimpleName(unwrappedDecl);
        const span = extractNodeSpan(node);
        exportsList.push({
          exportId: computeExportId(
            projectId,
            fileId,
            "default",
            "default",
            localName,
            null,
            false,
            exportOrd++
          ),
          exportedName: "default",
          localName,
          localSymbolId: null,
          sourceSpecifier: null,
          exportKind: "default",
          isTypeOnly: false,
          ...span,
        });
        const refs = new Set<string>();
        collectExportedExpressionIdentifierRefs(unwrappedDecl, refs);
        for (const ref of refs) {
          exportedObjectLiteralRefs.add(ref);
          if (importedLocalNames.has(ref) && ref !== localName) {
            exportsList.push({
              exportId: computeExportId(
                projectId,
                fileId,
                "named",
                ref,
                ref,
                null,
                false,
                exportOrd++
              ),
              exportedName: ref,
              localName: ref,
              localSymbolId: null,
              sourceSpecifier: null,
              exportKind: "named",
              isTypeOnly: false,
              ...span,
            });
          }
        }
      }
      continue;
    }

    if (node.t === "TSExportAssignment") {
      const expr = getFirstChildByKey(node, "expression");
      const localName = extractSimpleName(expr);
      const span = extractNodeSpan(node);
      exportsList.push({
        exportId: computeExportId(
          projectId,
          fileId,
          "type_assignment",
          "default",
          localName,
          null,
          false,
          exportOrd++
        ),
        exportedName: "default",
        localName,
        localSymbolId: null,
        sourceSpecifier: null,
        exportKind: "type_assignment",
        isTypeOnly: false,
        ...span,
      });
      continue;
    }

    if (
      (node.t === "FunctionExpression" || node.t === "ArrowFunctionExpression") &&
      !expCtx?.isDefaultExport
    ) {
      const explicitName = extractSimpleName(getFirstChildByKey(node, "id"));
      let callableOwner: MutableSymbolRecord | null = null;
      if (explicitName) {
        callableOwner = registerSymbol({
          name: explicitName,
          kind: node.t === "ArrowFunctionExpression" ? "arrow_function" : "function",
          spanNode: node,
          isExported: false,
          isDefaultExport: false,
          isAsync: Boolean(node.m?.async),
          initEvidenceTarget: true,
        });
        const body = getFirstChildByKey(node, "body");
        if (body && callableOwner._evidence) {
          pushReactEvidenceForExpressionSubtree(
            body,
            callableOwner,
            node.t === "ArrowFunctionExpression" && body.t !== "BlockStatement"
          );
        }
        scopeStack.push({
          scopeKey: callableOwner.symbolId,
          lexicalKind: "function",
          parentSymbolId: callableOwner.symbolId,
          qualifiedPrefix: callableOwner.qualifiedName,
          occurrences: new Map<string, number>(),
          symbolRef: callableOwner,
          objectMembers: false,
        });
      } else {
        pushLexicalScope("function");
      }
      workStack.push({ op: "exit_scope", symbol: callableOwner });
      extractCallableParams(node);
      const body = getFirstChildByKey(node, "body");
      if (body) workStack.push({ op: "visit", node: body, exportCtx: null });
      continue;
    }

    if (node.t === "CatchClause") {
      pushLexicalScope("catch");
      workStack.push({ op: "exit_scope", symbol: null });
      const param = getFirstChildByKey(node, "param");
      if (param) {
        for (const binding of collectPatternBindings(param)) {
          registerSymbol({
            name: binding.name,
            kind: "parameter",
            spanNode: binding.spanNode,
            isExported: false,
            isDefaultExport: false,
          });
        }
      }
      const body = getFirstChildByKey(node, "body");
      if (body) workStack.push({ op: "visit", node: body, exportCtx: null });
      continue;
    }

    if (
      node.t === "ForStatement" ||
      node.t === "ForInStatement" ||
      node.t === "ForOfStatement"
    ) {
      pushLexicalScope("loop");
      workStack.push({ op: "exit_scope", symbol: null });
      if (node.c) pushChildrenReversed(node.c, null);
      continue;
    }

    if (node.t === "BlockStatement") {
      pushLexicalScope("block");
      workStack.push({ op: "exit_scope", symbol: null });
      if (node.c) pushChildrenReversed(node.c, null);
      continue;
    }

    if (
      node.t === "FunctionDeclaration" ||
      node.t === "TSDeclareFunction" ||
      ((node.t === "ArrowFunctionExpression" || node.t === "FunctionExpression") &&
        expCtx?.isDefaultExport)
    ) {
      const idName =
        extractSimpleName(getFirstChildByKey(node, "id")) ??
        (expCtx?.isDefaultExport ? "default" : "<anonymous>");
      const isDefaultExport = Boolean(expCtx?.isDefaultExport);
      const isExported = Boolean(expCtx?.isExported || isDefaultExport);
      const kind: SymbolKind =
        node.t === "ArrowFunctionExpression" ? "arrow_function" : "function";
      const sym = registerSymbol({
        name: idName,
        kind,
        spanNode: expCtx?.exportWrapperNode ?? node,
        isExported,
        isDefaultExport,
        isAsync: Boolean(node.m?.async),
        isAbstract: Boolean(node.m?.declare),
        initEvidenceTarget: node.t !== "TSDeclareFunction",
      });

      const returnType = getFirstChildByKey(node, "returnType");
      if (returnType && sym._evidence && hasJsxTypeAnnotation(returnType)) {
        sym._evidence.hasJsxReturnTypeAnnotation = true;
      }

      if (isExported) {
        const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
        exportsList.push({
          exportId: computeExportId(
            projectId,
            fileId,
            isDefaultExport ? "default" : "named",
            isDefaultExport ? "default" : sym.name,
            sym.name,
            null,
            Boolean(expCtx?.isTypeOnly),
            exportOrd++
          ),
          exportedName: isDefaultExport ? "default" : sym.name,
          localName: sym.name,
          localSymbolId: sym.symbolId,
          sourceSpecifier: null,
          exportKind: isDefaultExport ? "default" : "named",
          isTypeOnly: Boolean(expCtx?.isTypeOnly),
          ...expSpan,
        });
      }

      const bodyNode = getFirstChildByKey(node, "body");
      if (bodyNode && sym._evidence) {
        pushReactEvidenceForExpressionSubtree(
          bodyNode,
          sym,
          node.t === "ArrowFunctionExpression" && bodyNode.t !== "BlockStatement"
        );
      }

      scopeStack.push({
        scopeKey: sym.symbolId,
        lexicalKind: "function",
        parentSymbolId: sym.symbolId,
        qualifiedPrefix: sym.qualifiedName,
        occurrences: new Map<string, number>(),
        symbolRef: sym,
        objectMembers: false,
      });
      workStack.push({ op: "exit_scope", symbol: sym });
      extractCallableParams(node);
      if (bodyNode) {
        workStack.push({ op: "visit", node: bodyNode, exportCtx: null });
      }
      continue;
    }

    if (node.t === "VariableDeclaration") {
      const varKind: SymbolKind = node.m?.kind === "const" ? "constant" : "variable";
      const declarators = getChildrenByKey(node, "declarations");
      let singleInitializerOwner: MutableSymbolRecord | null = null;
      let singleInitializerNode: NormalizedAstNode | null = null;
      for (let i = declarators.length - 1; i >= 0; i -= 1) {
        const decl = declarators[i];
        if (!decl || decl.t !== "VariableDeclarator") continue;
        const idNode = getFirstChildByKey(decl, "id");
        const initNode = getFirstChildByKey(decl, "init");
        const wrappedCallable = getSupportedHofCallable(initNode);
        if (!idNode) continue;

        const isExported = Boolean(expCtx?.isExported);

        if (
          idNode.t === "Identifier" &&
          idNode.n &&
          initNode &&
          (initNode.t === "ArrowFunctionExpression" ||
            initNode.t === "FunctionExpression" ||
            initNode.t === "ClassExpression" ||
            wrappedCallable)
        ) {
          const callableNode = wrappedCallable ?? initNode;
          const symKind: SymbolKind =
            initNode.t === "ClassExpression"
              ? "class"
              : callableNode.t === "ArrowFunctionExpression"
                ? "arrow_function"
                : "function";
          const sym = registerSymbol({
            name: idNode.n,
            kind: symKind,
            spanNode: decl,
            isExported,
            isDefaultExport: false,
            isAsync: Boolean(callableNode.m?.async),
            initEvidenceTarget: true,
            scopeSelection: node.m?.kind === "var" ? "function" : "current",
          });

          if (symKind === "class" && sym._evidence) {
            const superCls = getFirstChildByKey(initNode, "superClass");
            const superName = extractSimpleName(superCls);
            if (
              superName === "Component" ||
              superName === "PureComponent" ||
              superName === "React.Component" ||
              superName === "React.PureComponent"
            ) {
              sym._evidence.extendsReactComponent = true;
            }
          } else if (sym._evidence) {
            const retType = getFirstChildByKey(callableNode, "returnType");
            const idType = getFirstChildByKey(idNode, "typeAnnotation");
            if (
              (retType && hasJsxTypeAnnotation(retType)) ||
              (idType && hasJsxTypeAnnotation(idType))
            ) {
              sym._evidence.hasJsxReturnTypeAnnotation = true;
            }
            const bodyNode = getFirstChildByKey(callableNode, "body");
            if (bodyNode) {
              pushReactEvidenceForExpressionSubtree(
                bodyNode,
                sym,
                callableNode.t === "ArrowFunctionExpression" &&
                  bodyNode.t !== "BlockStatement"
              );
            }
          }

          if (isExported) {
            const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? decl);
            exportsList.push({
              exportId: computeExportId(
                projectId,
                fileId,
                "named",
                sym.name,
                sym.name,
                null,
                Boolean(expCtx?.isTypeOnly),
                exportOrd++
              ),
              exportedName: sym.name,
              localName: sym.name,
              localSymbolId: sym.symbolId,
              sourceSpecifier: null,
              exportKind: "named",
              isTypeOnly: Boolean(expCtx?.isTypeOnly),
              ...expSpan,
            });
          }

          scopeStack.push({
            scopeKey: sym.symbolId,
            lexicalKind: symKind === "class" ? "class" : "function",
            parentSymbolId: sym.symbolId,
            qualifiedPrefix: sym.qualifiedName,
            occurrences: new Map<string, number>(),
            symbolRef: sym,
            objectMembers: false,
          });
          workStack.push({ op: "exit_scope", symbol: sym });
          if (symKind !== "class") {
            extractCallableParams(callableNode);
          }
          const innerBody = getFirstChildByKey(callableNode, "body");
          if (innerBody) {
            workStack.push({ op: "visit", node: innerBody, exportCtx: null });
          }
          continue;
        }

        // Ordinary variable / constant (including destructured bindings)
        const bindings = collectPatternBindings(idNode);
        for (const b of bindings) {
          const sym = registerSymbol({
            name: b.name,
            kind: varKind,
            spanNode: bindings.length === 1 ? decl : b.spanNode,
            isExported,
            isDefaultExport: false,
            scopeSelection: node.m?.kind === "var" ? "function" : "current",
          });
          if (declarators.length === 1 && bindings.length === 1 && initNode) {
            singleInitializerOwner = sym;
            singleInitializerNode = unwrapTypeWrapperExpression(initNode);
          }
          if (isExported) {
            const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? decl);
            exportsList.push({
              exportId: computeExportId(
                projectId,
                fileId,
                "named",
                sym.name,
                sym.name,
                null,
                Boolean(expCtx?.isTypeOnly),
                exportOrd++
              ),
              exportedName: sym.name,
              localName: sym.name,
              localSymbolId: sym.symbolId,
              sourceSpecifier: null,
              exportKind: "named",
              isTypeOnly: Boolean(expCtx?.isTypeOnly),
              ...expSpan,
            });
          }
        }
        if (
          currentScope().parentSymbolId === null &&
          idNode.t === "Identifier" &&
          idNode.n &&
          initNode
        ) {
          const unwrappedInit = unwrapTypeWrapperExpression(initNode);
          if (unwrappedInit.t === "ObjectExpression") {
            const refs = new Set<string>();
            collectExportedExpressionIdentifierRefs(unwrappedInit, refs);
            if (refs.size > 0) {
              objectRefsByVarName.set(idNode.n, refs);
            }
          }
        }
        if (initNode && declarators.length !== 1) {
          workStack.push({ op: "visit", node: initNode, exportCtx: null });
        }
      }
      if (singleInitializerOwner && singleInitializerNode) {
        pushLexicalScope("initializer", {
          owner: singleInitializerOwner,
          qualifiedPrefix: singleInitializerOwner.qualifiedName,
          objectMembers: singleInitializerNode.t === "ObjectExpression",
        });
        workStack.push({ op: "exit_scope", symbol: null });
        workStack.push({ op: "visit", node: singleInitializerNode, exportCtx: null });
      }
      continue;
    }

    if (node.t === "ObjectProperty" && currentScope().objectMembers) {
      const key = getFirstChildByKey(node, "key");
      const value = getFirstChildByKey(node, "value");
      const name = extractStaticPropertyName(key, Boolean(node.m?.computed));
      if (!name) {
        if (value) workStack.push({ op: "visit", node: value, exportCtx: null });
        continue;
      }
      const unwrappedValue = value ? unwrapTypeWrapperExpression(value) : null;
      const callable =
        unwrappedValue?.t === "FunctionExpression" ||
        unwrappedValue?.t === "ArrowFunctionExpression";
      const member = registerSymbol({
        name,
        kind: callable ? "method" : "property",
        spanNode: node,
        isExported: false,
        isDefaultExport: false,
        isAsync: Boolean(unwrappedValue?.m?.async),
        initEvidenceTarget: callable,
      });
      if (!unwrappedValue) continue;
      if (callable) {
        if (member._evidence) {
          const body = getFirstChildByKey(unwrappedValue, "body");
          if (body) {
            pushReactEvidenceForExpressionSubtree(
              body,
              member,
              unwrappedValue.t === "ArrowFunctionExpression" && body.t !== "BlockStatement"
            );
          }
        }
        scopeStack.push({
          scopeKey: member.symbolId,
          lexicalKind: "function",
          parentSymbolId: member.symbolId,
          qualifiedPrefix: member.qualifiedName,
          occurrences: new Map<string, number>(),
          symbolRef: member,
          objectMembers: false,
        });
        workStack.push({ op: "exit_scope", symbol: member });
        extractCallableParams(unwrappedValue);
        const body = getFirstChildByKey(unwrappedValue, "body");
        if (body) workStack.push({ op: "visit", node: body, exportCtx: null });
      } else if (unwrappedValue.t === "ObjectExpression") {
        pushLexicalScope("object", {
          owner: member,
          qualifiedPrefix: member.qualifiedName,
          objectMembers: true,
        });
        workStack.push({ op: "exit_scope", symbol: null });
        workStack.push({ op: "visit", node: unwrappedValue, exportCtx: null });
      } else {
        workStack.push({ op: "visit", node: unwrappedValue, exportCtx: null });
      }
      continue;
    }

    if (node.t === "ObjectMethod") {
      const key = getFirstChildByKey(node, "key");
      const name = currentScope().objectMembers
        ? extractStaticPropertyName(key, Boolean(node.m?.computed))
        : null;
      let methodOwner: MutableSymbolRecord | null = null;
      if (name) {
        methodOwner = registerSymbol({
          name,
          kind: node.m?.kind === "get" ? "getter" : node.m?.kind === "set" ? "setter" : "method",
          spanNode: node,
          isExported: false,
          isDefaultExport: false,
          isAsync: Boolean(node.m?.async),
          initEvidenceTarget: true,
        });
      }
      if (methodOwner) {
        scopeStack.push({
          scopeKey: methodOwner.symbolId,
          lexicalKind: "function",
          parentSymbolId: methodOwner.symbolId,
          qualifiedPrefix: methodOwner.qualifiedName,
          occurrences: new Map<string, number>(),
          symbolRef: methodOwner,
          objectMembers: false,
        });
      } else {
        pushLexicalScope("function");
      }
      workStack.push({ op: "exit_scope", symbol: methodOwner });
      extractCallableParams(node);
      const body = getFirstChildByKey(node, "body");
      if (body) workStack.push({ op: "visit", node: body, exportCtx: null });
      continue;
    }

    if (node.t === "ClassDeclaration" || (node.t === "ClassExpression" && expCtx?.isDefaultExport)) {
      const idName =
        extractSimpleName(getFirstChildByKey(node, "id")) ??
        (expCtx?.isDefaultExport ? "default" : "<anonymous>");
      const isDefaultExport = Boolean(expCtx?.isDefaultExport);
      const isExported = Boolean(expCtx?.isExported || isDefaultExport);
      const sym = registerSymbol({
        name: idName,
        kind: "class",
        spanNode: expCtx?.exportWrapperNode ?? node,
        isExported,
        isDefaultExport,
        isAbstract: Boolean(node.m?.abstract),
        initEvidenceTarget: true,
      });

      const superName = extractSimpleName(getFirstChildByKey(node, "superClass"));
      if (
        sym._evidence &&
        (superName === "Component" ||
          superName === "PureComponent" ||
          superName === "React.Component" ||
          superName === "React.PureComponent")
      ) {
        sym._evidence.extendsReactComponent = true;
      }

      if (isExported) {
        const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
        exportsList.push({
          exportId: computeExportId(
            projectId,
            fileId,
            isDefaultExport ? "default" : "named",
            isDefaultExport ? "default" : sym.name,
            sym.name,
            null,
            Boolean(expCtx?.isTypeOnly),
            exportOrd++
          ),
          exportedName: isDefaultExport ? "default" : sym.name,
          localName: sym.name,
          localSymbolId: sym.symbolId,
          sourceSpecifier: null,
          exportKind: isDefaultExport ? "default" : "named",
          isTypeOnly: Boolean(expCtx?.isTypeOnly),
          ...expSpan,
        });
      }

      scopeStack.push({
        scopeKey: sym.symbolId,
        lexicalKind: "class",
        parentSymbolId: sym.symbolId,
        qualifiedPrefix: sym.qualifiedName,
        occurrences: new Map<string, number>(),
        symbolRef: sym,
        objectMembers: false,
      });
      workStack.push({ op: "exit_scope", symbol: sym });
      const classBody = getFirstChildByKey(node, "body");
      if (classBody) {
        workStack.push({ op: "visit", node: classBody, exportCtx: null });
      }
      continue;
    }

    if (
      node.t === "ClassMethod" ||
      node.t === "ClassPrivateMethod" ||
      node.t === "TSDeclareMethod"
    ) {
      const mKind = node.m?.kind;
      const kind: SymbolKind =
        mKind === "constructor"
          ? "constructor"
          : mKind === "get"
            ? "getter"
            : mKind === "set"
              ? "setter"
              : "method";
      const keyName =
        extractSimpleName(getFirstChildByKey(node, "key")) ??
        (kind === "constructor" ? "constructor" : "<computed>");

      const enclosing = currentScope().symbolRef;
      if (keyName === "render" && enclosing?._evidence) {
        enclosing._evidence.hasRenderMethod = true;
      }

      const sym = registerSymbol({
        name: keyName,
        kind,
        spanNode: node,
        isExported: false,
        isDefaultExport: false,
        isAsync: Boolean(node.m?.async),
        isStatic: Boolean(node.m?.static),
        isAbstract: Boolean(node.m?.abstract),
        visibility: normalizeVisibility(node.m?.accessibility),
      });

      scopeStack.push({
        scopeKey: sym.symbolId,
        lexicalKind: "function",
        parentSymbolId: sym.symbolId,
        qualifiedPrefix: sym.qualifiedName,
        occurrences: new Map<string, number>(),
        symbolRef: sym,
        objectMembers: false,
      });
      workStack.push({ op: "exit_scope", symbol: sym });
      extractCallableParams(node);
      const bodyNode = getFirstChildByKey(node, "body");
      if (bodyNode) {
        workStack.push({ op: "visit", node: bodyNode, exportCtx: null });
      }
      continue;
    }

    if (
      node.t === "ClassProperty" ||
      node.t === "PropertyDefinition" ||
      node.t === "ClassPrivateProperty" ||
      node.t === "TSPropertySignature" ||
      node.t === "TSMethodSignature"
    ) {
      const keyName = extractSimpleName(getFirstChildByKey(node, "key"));
      if (keyName) {
        const kind: SymbolKind =
          node.t === "TSMethodSignature" ? "method" : "property";
        const sym = registerSymbol({
          name: keyName,
          kind,
          spanNode: node,
          isExported: false,
          isDefaultExport: false,
          isStatic: Boolean(node.m?.static),
          isAbstract: Boolean(node.m?.abstract),
          visibility: normalizeVisibility(node.m?.accessibility),
        });
        const val = getFirstChildByKey(node, "value");
        if (val && (val.t === "ArrowFunctionExpression" || val.t === "FunctionExpression")) {
          scopeStack.push({
            scopeKey: sym.symbolId,
            lexicalKind: "function",
            parentSymbolId: sym.symbolId,
            qualifiedPrefix: sym.qualifiedName,
            occurrences: new Map<string, number>(),
            symbolRef: sym,
            objectMembers: false,
          });
          workStack.push({ op: "exit_scope", symbol: sym });
          extractCallableParams(val);
          const fnBody = getFirstChildByKey(val, "body");
          if (fnBody) {
            workStack.push({ op: "visit", node: fnBody, exportCtx: null });
          }
        }
      }
      continue;
    }

    if (node.t === "TSInterfaceDeclaration") {
      const name = extractSimpleName(getFirstChildByKey(node, "id")) ?? "<anonymous>";
      const isExported = Boolean(expCtx?.isExported);
      const sym = registerSymbol({
        name,
        kind: "interface",
        spanNode: expCtx?.exportWrapperNode ?? node,
        isExported,
        isDefaultExport: Boolean(expCtx?.isDefaultExport),
        isAbstract: Boolean(node.m?.declare),
      });
      if (isExported) {
        const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
        exportsList.push({
          exportId: computeExportId(
            projectId,
            fileId,
            expCtx?.isDefaultExport ? "default" : "named",
            expCtx?.isDefaultExport ? "default" : sym.name,
            sym.name,
            null,
            true,
            exportOrd++
          ),
          exportedName: expCtx?.isDefaultExport ? "default" : sym.name,
          localName: sym.name,
          localSymbolId: sym.symbolId,
          sourceSpecifier: null,
          exportKind: expCtx?.isDefaultExport ? "default" : "named",
          isTypeOnly: true,
          ...expSpan,
        });
      }
      scopeStack.push({
        scopeKey: sym.symbolId,
        lexicalKind: "type",
        parentSymbolId: sym.symbolId,
        qualifiedPrefix: sym.qualifiedName,
        occurrences: new Map<string, number>(),
        symbolRef: sym,
        objectMembers: false,
      });
      workStack.push({ op: "exit_scope", symbol: sym });
      const body = getFirstChildByKey(node, "body");
      if (body?.c) pushChildrenReversed(body.c, null);
      continue;
    }

    if (node.t === "TSTypeAliasDeclaration") {
      const name = extractSimpleName(getFirstChildByKey(node, "id"));
      if (name) {
        const isExported = Boolean(expCtx?.isExported);
        const sym = registerSymbol({
          name,
          kind: "type_alias",
          spanNode: expCtx?.exportWrapperNode ?? node,
          isExported,
          isDefaultExport: false,
          isAbstract: Boolean(node.m?.declare),
        });
        if (isExported) {
          const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
          exportsList.push({
            exportId: computeExportId(
              projectId,
              fileId,
              "named",
              sym.name,
              sym.name,
              null,
              true,
              exportOrd++
            ),
            exportedName: sym.name,
            localName: sym.name,
            localSymbolId: sym.symbolId,
            sourceSpecifier: null,
            exportKind: "named",
            isTypeOnly: true,
            ...expSpan,
          });
        }
      }
      continue;
    }

    if (node.t === "TSEnumDeclaration") {
      const name = extractSimpleName(getFirstChildByKey(node, "id"));
      if (name) {
        const isExported = Boolean(expCtx?.isExported);
        const sym = registerSymbol({
          name,
          kind: "enum",
          spanNode: expCtx?.exportWrapperNode ?? node,
          isExported,
          isDefaultExport: false,
          isAbstract: Boolean(node.m?.declare),
        });
        if (isExported) {
          const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
          exportsList.push({
            exportId: computeExportId(
              projectId,
              fileId,
              "named",
              sym.name,
              sym.name,
              null,
              Boolean(expCtx?.isTypeOnly),
              exportOrd++
            ),
            exportedName: sym.name,
            localName: sym.name,
            localSymbolId: sym.symbolId,
            sourceSpecifier: null,
            exportKind: "named",
            isTypeOnly: Boolean(expCtx?.isTypeOnly),
            ...expSpan,
          });
        }
        scopeStack.push({
          scopeKey: sym.symbolId,
          lexicalKind: "type",
          parentSymbolId: sym.symbolId,
          qualifiedPrefix: sym.qualifiedName,
          occurrences: new Map<string, number>(),
          symbolRef: sym,
          objectMembers: false,
        });
        workStack.push({ op: "exit_scope", symbol: sym });
        const members = getChildrenByKey(node, "members");
        pushChildrenReversed(members, null);
      }
      continue;
    }

    if (node.t === "TSEnumMember") {
      const name = extractSimpleName(getFirstChildByKey(node, "id"));
      if (name) {
        registerSymbol({
          name,
          kind: "enum_member",
          spanNode: node,
          isExported: false,
          isDefaultExport: false,
        });
      }
      continue;
    }

    if (node.t === "TSModuleDeclaration") {
      const name = extractSimpleName(getFirstChildByKey(node, "id"));
      if (name) {
        const isExported = Boolean(expCtx?.isExported);
        const sym = registerSymbol({
          name,
          kind: "namespace",
          spanNode: expCtx?.exportWrapperNode ?? node,
          isExported,
          isDefaultExport: false,
          isAbstract: Boolean(node.m?.declare),
        });
        if (isExported) {
          const expSpan = extractNodeSpan(expCtx?.exportWrapperNode ?? node);
          exportsList.push({
            exportId: computeExportId(
              projectId,
              fileId,
              "named",
              sym.name,
              sym.name,
              null,
              Boolean(expCtx?.isTypeOnly),
              exportOrd++
            ),
            exportedName: sym.name,
            localName: sym.name,
            localSymbolId: sym.symbolId,
            sourceSpecifier: null,
            exportKind: "named",
            isTypeOnly: Boolean(expCtx?.isTypeOnly),
            ...expSpan,
          });
        }
        scopeStack.push({
          scopeKey: sym.symbolId,
          lexicalKind: "type",
          parentSymbolId: sym.symbolId,
          qualifiedPrefix: sym.qualifiedName,
          occurrences: new Map<string, number>(),
          symbolRef: sym,
          objectMembers: false,
        });
        workStack.push({ op: "exit_scope", symbol: sym });
        const body = getFirstChildByKey(node, "body");
        if (body) {
          workStack.push({ op: "visit", node: body, exportCtx: null });
        }
      }
      continue;
    }

    // Default descent + dynamic import() / require() extraction on CallExpression
    if (node.t === "CallExpression") {
      const callee = getFirstChildByKey(node, "callee");
      const args = getChildrenByKey(node, "arguments");
      const firstArg = args[0];
      if (callee?.t === "Import") {
        const isLiteral = firstArg?.t === "StringLiteral" && typeof firstArg.n === "string";
        const spec = isLiteral && firstArg.n ? firstArg.n : "<dynamic>";
        const kind = isLiteral ? "dynamic_import" : "dynamic_import_nonliteral";
        const span = extractNodeSpan(node);
        imports.push({
          importId: computeImportId(
            projectId,
            fileId,
            kind,
            spec,
            null,
            null,
            false,
            importOrd++
          ),
          sourceSpecifier: spec,
          importKind: kind,
          importedName: null,
          localName: null,
          isTypeOnly: false,
          ...span,
        });
      } else if (callee?.t === "Identifier" && callee.n === "require" && args.length > 0) {
        const isLiteral = firstArg?.t === "StringLiteral" && typeof firstArg.n === "string";
        const spec = isLiteral && firstArg.n ? firstArg.n : "<dynamic>";
        const kind = isLiteral ? "require" : "require_nonliteral";
        const span = extractNodeSpan(node);
        imports.push({
          importId: computeImportId(
            projectId,
            fileId,
            kind,
            spec,
            null,
            null,
            false,
            importOrd++
          ),
          sourceSpecifier: spec,
          importKind: kind,
          importedName: null,
          localName: null,
          isTypeOnly: false,
          ...span,
        });
      }

      const objectArguments = args.filter((argument) => argument.t === "ObjectExpression");
      if (
        objectArguments.length === 1 &&
        currentScope().lexicalKind === "initializer" &&
        currentScope().symbolRef
      ) {
        const objectArgument = objectArguments[0]!;
        const remainingChildren = (node.c ?? []).filter((child) => child !== objectArgument);
        pushChildrenReversed(remainingChildren, null);
        pushLexicalScope("object", {
          owner: currentScope().symbolRef,
          qualifiedPrefix: currentScope().qualifiedPrefix,
          objectMembers: true,
        });
        workStack.push({ op: "exit_scope", symbol: null });
        workStack.push({ op: "visit", node: objectArgument, exportCtx: null });
        continue;
      }
    }

    // Default descent for Program, BlockStatement, ClassBody, TSModuleBlock, control-flow blocks
    if (node.c && node.c.length > 0) {
      pushChildrenReversed(node.c, null);
    }
  }

  // Reconcile delayed exports (`export { Foo }`, `export default MyComp`,
  // `export default { a, b }`, and `export const actions = { a, b }`) via fixed-point propagation
  const exportedNames = new Set<string>();
  for (const sym of symbols) {
    if (sym.parentSymbolId === null && sym.isExported) {
      exportedNames.add(sym.name);
    }
  }
  for (const exp of exportsList) {
    if (!exp.sourceSpecifier && exp.localName) {
      exportedNames.add(exp.localName);
      if (!exp.localSymbolId) {
        const localSyms = topLevelByName.get(exp.localName);
        if (localSyms && localSyms.length > 0) {
          exp.localSymbolId = localSyms[0].symbolId;
          for (const ls of localSyms) {
            ls.isExported = true;
            if (exp.exportKind === "default") {
              ls.isDefaultExport = true;
            }
          }
        }
      }
    }
  }
  for (const ref of exportedObjectLiteralRefs) {
    exportedNames.add(ref);
  }

  // Fixed-point propagation through top-level object literals (`export const actions = { a, b }`,
  // `const obj = { a }; export { obj }`, `export default { obj }`)
  const propagationQueue = Array.from(exportedNames);
  const recordedImportedReexports = new Set<string>(
    exportsList
      .filter((e) => !e.sourceSpecifier && e.localName)
      .map((e) => e.localName!)
  );
  while (propagationQueue.length > 0) {
    const curName = propagationQueue.pop()!;
    const refs = objectRefsByVarName.get(curName);
    if (!refs) continue;
    for (const ref of refs) {
      if (!exportedNames.has(ref)) {
        exportedNames.add(ref);
        propagationQueue.push(ref);
      }
      if (importedLocalNames.has(ref) && !recordedImportedReexports.has(ref)) {
        recordedImportedReexports.add(ref);
        const targetVarSyms = topLevelByName.get(curName);
        const spanObj = targetVarSyms?.[0];
        exportsList.push({
          exportId: computeExportId(
            projectId,
            fileId,
            "named",
            ref,
            ref,
            null,
            false,
            exportOrd++
          ),
          exportedName: ref,
          localName: ref,
          localSymbolId: null,
          sourceSpecifier: null,
          exportKind: "named",
          isTypeOnly: false,
          startOffset: spanObj?.startOffset ?? 0,
          endOffset: spanObj?.endOffset ?? 0,
          startLine: spanObj?.startLine ?? 1,
          startColumn: spanObj?.startColumn ?? 0,
          endLine: spanObj?.endLine ?? 1,
          endColumn: spanObj?.endColumn ?? 0,
        });
      }
    }
  }

  for (const name of exportedNames) {
    const matchedSyms = topLevelByName.get(name);
    if (!matchedSyms) continue;
    for (const sym of matchedSyms) {
      sym.isExported = true;
    }
  }

  const finalSymbols: SymbolRecordInput[] = symbols.map((s) => {
    const { _evidence, ...rest } = s;
    void _evidence;
    return rest;
  });

  return {
    symbols: finalSymbols,
    imports,
    exports: exportsList,
  };
}
