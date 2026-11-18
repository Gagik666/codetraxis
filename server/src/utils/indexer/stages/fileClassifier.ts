import crypto from "node:crypto";
import path from "node:path";

export const FILE_CLASSIFIER_VERSION = 1;

export type FileRole =
  | "source"
  | "test"
  | "configuration"
  | "documentation"
  | "asset"
  | "generated"
  | "dependency"
  | "script"
  | "declaration"
  | "unknown";

export type ProgrammingLanguage =
  | "TypeScript"
  | "TSX"
  | "JavaScript"
  | "JSX"
  | "Rust"
  | "Python"
  | "Go"
  | "Java"
  | "Kotlin"
  | "Swift"
  | "JSON"
  | "YAML"
  | "Markdown"
  | "CSS"
  | "HTML"
  | "SVG"
  | "TOML"
  | "SQL"
  | "Shell"
  | "unknown";

export type ArtifactKind =
  | "component"
  | "hook"
  | "utility"
  | "service"
  | "store"
  | "reducer"
  | "action"
  | "route"
  | "api-client"
  | "test"
  | "package-manifest"
  | "typescript-config"
  | "build-config"
  | "environment-config"
  | "declaration"
  | "script"
  | "style"
  | "image"
  | "font"
  | "documentation"
  | "unknown";

export interface ClassifyFileInput {
  relativePath: string;
  fileName: string;
  extension: string;
  entryType?: string;
}

export interface FileClassificationResult {
  classifierVersion: number;
  fileRole: FileRole;
  language: ProgrammingLanguage;
  artifactKind: ArtifactKind;
  isGenerated: boolean;
  isDeclaration: boolean;
  isTest: boolean;
  isConfiguration: boolean;
  confidence: number;
  classificationReason: string;
}

const GENERATED_DIRS = new Set([
  "dist",
  "dist-ssr",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  "coverage",
  "codetraxisAgent-dist",
]);

const DEPENDENCY_DIRS = new Set(["node_modules", "vendor", "bower_components"]);
const TEST_DIRS = new Set(["__tests__", "__mocks__", "tests", "test", "e2e"]);

const PACKAGE_MANIFESTS = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "requirements.txt",
]);

const BUILD_CONFIG_FILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  "dockerfile",
  "makefile",
]);

const BUILD_CONFIG_PREFIXES = [
  "eslint.config.",
  ".eslintrc.",
  ".prettierrc.",
  "prettier.config.",
  "vite.config.",
  "webpack.config.",
  "rollup.config.",
  "jest.config.",
  "vitest.config.",
  "babel.config.",
  "postcss.config.",
  "tailwind.config.",
  "docker-compose.",
  "nodemon.",
];

const DOC_FILENAMES = /^(readme|changelog|license|contributing|security|code_of_conduct)(\..+)?$/i;

const STYLE_EXTS = new Set(["css", "scss", "sass", "less"]);
const IMAGE_EXTS = new Set(["svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp"]);
const FONT_EXTS = new Set(["woff", "woff2", "ttf", "otf", "eot"]);
const SCRIPT_EXTS = new Set(["sh", "bash", "zsh", "ps1", "bat", "cmd"]);

const SOURCE_LANGUAGES = new Set<ProgrammingLanguage>([
  "TypeScript",
  "TSX",
  "JavaScript",
  "JSX",
  "Rust",
  "Python",
  "Go",
  "Java",
  "Kotlin",
  "Swift",
  "HTML",
  "SQL",
  "Shell",
]);

/**
 * Authoritative mapping from normalized file extension / special filename to language/format.
 */
export function detectLanguageFromMetadata(
  fileName: string,
  extension: string
): ProgrammingLanguage {
  const ext = extension.trim().replace(/^\./, "").toLowerCase();
  const lowerName = fileName.toLowerCase();

  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "TypeScript";
    case "tsx":
      return "TSX";
    case "js":
    case "mjs":
    case "cjs":
      return "JavaScript";
    case "jsx":
      return "JSX";
    case "rs":
      return "Rust";
    case "py":
    case "pyi":
      return "Python";
    case "go":
      return "Go";
    case "java":
      return "Java";
    case "kt":
    case "kts":
      return "Kotlin";
    case "swift":
      return "Swift";
    case "json":
    case "jsonc":
    case "json5":
      return "JSON";
    case "yaml":
    case "yml":
      return "YAML";
    case "md":
    case "mdx":
      return "Markdown";
    case "css":
    case "scss":
    case "sass":
    case "less":
      return "CSS";
    case "html":
    case "htm":
      return "HTML";
    case "svg":
      return "SVG";
    case "toml":
      return "TOML";
    case "sql":
      return "SQL";
    case "sh":
    case "bash":
    case "zsh":
      return "Shell";
    default:
      break;
  }

  if (lowerName === "dockerfile" || lowerName === "cargo.lock") {
    return ext === "lock" ? "TOML" : "Shell";
  }

  return "unknown";
}

function isTypeScriptDeclarationName(lowerName: string): boolean {
  return (
    lowerName.endsWith(".d.ts") ||
    lowerName.endsWith(".d.mts") ||
    lowerName.endsWith(".d.cts")
  );
}

function isTestFileByNameOrPath(lowerName: string, segments: string[]): boolean {
  if (
    /\.(test|spec)\.[a-z0-9]+$/i.test(lowerName) ||
    /_(test|spec)\.[a-z0-9]+$/i.test(lowerName) ||
    /^test_[^/]+\.py$/i.test(lowerName)
  ) {
    return true;
  }

  // Folder segments strictly prior to basename
  for (let i = 0; i < segments.length - 1; i++) {
    if (TEST_DIRS.has(segments[i].toLowerCase())) {
      return true;
    }
  }
  return false;
}

function inferSourceArtifactKind(
  segments: string[],
  fileName: string,
  language: ProgrammingLanguage
): { artifactKind: ArtifactKind; confidence: number; reason: string } {
  const lowerDirs = segments.slice(0, -1).map((s) => s.toLowerCase());
  const stem = path.posix.parse(fileName).name;
  const lowerStem = stem.toLowerCase();

  // Hooks (heuristic: hooks dir or React useX convention in JS/TS)
  if (
    (lowerDirs.includes("hooks") || /^use[A-Z][A-Za-z0-9]*$/.test(stem)) &&
    (language === "TypeScript" ||
      language === "TSX" ||
      language === "JavaScript" ||
      language === "JSX")
  ) {
    const inDir = lowerDirs.includes("hooks");
    return {
      artifactKind: "hook",
      confidence: inDir && /^use[A-Z]/.test(stem) ? 0.92 : 0.78,
      reason: inDir ? "heuristic:hooks-dir" : "heuristic:react-hook-naming",
    };
  }

  // Redux / Store / Reducer / Action
  if (
    lowerStem.endsWith("slice") ||
    lowerStem.endsWith("reducer") ||
    lowerDirs.includes("reducers")
  ) {
    return {
      artifactKind: "reducer",
      confidence: 0.88,
      reason: "heuristic:state-reducer-naming",
    };
  }
  if (lowerStem.includes("action") || lowerDirs.includes("actions")) {
    return {
      artifactKind: "action",
      confidence: 0.84,
      reason: "heuristic:state-action-naming",
    };
  }
  if (
    lowerStem === "store" ||
    lowerStem.endsWith("store") ||
    lowerDirs.includes("store") ||
    lowerDirs.includes("redux")
  ) {
    return {
      artifactKind: "store",
      confidence: 0.82,
      reason: "heuristic:store-convention",
    };
  }

  // React Components (TSX/JSX)
  if (language === "TSX" || language === "JSX") {
    const inCompDir = lowerDirs.includes("components") || lowerDirs.includes("pages");
    const isPascal = /^[A-Z][A-Za-z0-9]*$/.test(stem);
    if (inCompDir || isPascal) {
      return {
        artifactKind: "component",
        confidence: inCompDir && isPascal ? 0.90 : 0.76,
        reason: inCompDir ? "heuristic:component-dir-jsx" : "heuristic:pascal-jsx-component",
      };
    }
  }

  // Routes
  if (
    lowerDirs.includes("routes") ||
    lowerStem.endsWith(".route") ||
    lowerStem.endsWith("route") ||
    lowerStem.endsWith("router")
  ) {
    return {
      artifactKind: "route",
      confidence: 0.85,
      reason: "heuristic:route-convention",
    };
  }

  // API client
  if (
    lowerDirs.includes("axios") ||
    lowerDirs.includes("api") ||
    lowerStem.endsWith("client") ||
    lowerStem.endsWith("api")
  ) {
    return {
      artifactKind: "api-client",
      confidence: 0.82,
      reason: "heuristic:api-client-convention",
    };
  }

  // Service
  if (lowerDirs.includes("services") || lowerStem.endsWith("service")) {
    return {
      artifactKind: "service",
      confidence: 0.82,
      reason: "heuristic:service-convention",
    };
  }

  // Utility / helper
  if (
    lowerDirs.includes("utils") ||
    lowerDirs.includes("helpers") ||
    lowerDirs.includes("lib") ||
    lowerStem.endsWith("util") ||
    lowerStem.endsWith("utils") ||
    lowerStem.endsWith("helper")
  ) {
    return {
      artifactKind: "utility",
      confidence: 0.78,
      reason: "heuristic:utility-convention",
    };
  }

  // Ambiguous filename inside source language
  return {
    artifactKind: "unknown",
    confidence: 0.65,
    reason: "authoritative:source-extension-generic",
  };
}

/**
 * Pure deterministic file classifier operating strictly on persisted filesystem metadata.
 * Precedence (highest to lowest):
 *  1. dependency directories (node_modules, vendor)
 *  2. generated directories/artifacts (dist, build, *.min.js, *.tsbuildinfo)
 *  3. TypeScript declaration files (*.d.ts, *.d.mts, *.d.cts)
 *  4. test files & test directories (*.test.*, *.spec.*, __tests__/, tests/)
 *  5. configuration & manifests (package.json, tsconfig.json, .env*, build configs)
 *  6. documentation (*.md, README*, docs/)
 *  7. static assets (styles, images, fonts)
 *  8. scripts (scripts/, bin/, *.sh)
 *  9. source code with heuristic artifact kind
 * 10. fallback unknown
 */
export function classifyFileMetadata(
  input: ClassifyFileInput,
  classifierVersion: number = FILE_CLASSIFIER_VERSION
): FileClassificationResult {
  const normalizedPath = input.relativePath.replace(/\\/g, "/");
  const segments = normalizedPath.split("/").filter(Boolean);
  const fileName = input.fileName || segments[segments.length - 1] || normalizedPath;
  const lowerName = fileName.toLowerCase();
  const ext = input.extension.trim().replace(/^\./, "").toLowerCase();
  const language = detectLanguageFromMetadata(fileName, ext);

  // 1. Dependencies (node_modules/, vendor/)
  for (let i = 0; i < segments.length - 1; i++) {
    if (DEPENDENCY_DIRS.has(segments[i].toLowerCase())) {
      return {
        classifierVersion,
        fileRole: "dependency",
        language,
        artifactKind: "unknown",
        isGenerated: false,
        isDeclaration: isTypeScriptDeclarationName(lowerName),
        isTest: false,
        isConfiguration: false,
        confidence: 0.98,
        classificationReason: `rule:dependency-dir:${segments[i]}`,
      };
    }
  }

  // 2. Generated build directories & compiled artifacts
  for (let i = 0; i < segments.length - 1; i++) {
    if (GENERATED_DIRS.has(segments[i]) || GENERATED_DIRS.has(segments[i].toLowerCase())) {
      return {
        classifierVersion,
        fileRole: "generated",
        language,
        artifactKind: "unknown",
        isGenerated: true,
        isDeclaration: isTypeScriptDeclarationName(lowerName),
        isTest: false,
        isConfiguration: false,
        confidence: 0.96,
        classificationReason: `rule:generated-dir:${segments[i]}`,
      };
    }
  }

  if (
    lowerName.endsWith(".min.js") ||
    lowerName.endsWith(".min.css") ||
    lowerName.endsWith(".bundle.js") ||
    ext === "tsbuildinfo" ||
    ext === "map"
  ) {
    return {
      classifierVersion,
      fileRole: "generated",
      language,
      artifactKind: "unknown",
      isGenerated: true,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.95,
      classificationReason: "rule:generated-artifact-ext",
    };
  }

  // 3. TypeScript Declaration files (*.d.ts, *.d.mts, *.d.cts)
  if (isTypeScriptDeclarationName(lowerName)) {
    return {
      classifierVersion,
      fileRole: "declaration",
      language: "TypeScript",
      artifactKind: "declaration",
      isGenerated: false,
      isDeclaration: true,
      isTest: false,
      isConfiguration: false,
      confidence: 0.99,
      classificationReason: "rule:typescript-declaration",
    };
  }

  // 4. Tests (takes strict precedence over source directories like src/)
  if (isTestFileByNameOrPath(lowerName, segments)) {
    return {
      classifierVersion,
      fileRole: "test",
      language,
      artifactKind: "test",
      isGenerated: false,
      isDeclaration: false,
      isTest: true,
      isConfiguration: false,
      confidence: 0.95,
      classificationReason: "rule:test-convention",
    };
  }

  // 5. Configuration & package manifests
  if (PACKAGE_MANIFESTS.has(lowerName)) {
    return {
      classifierVersion,
      fileRole: "configuration",
      language,
      artifactKind: "package-manifest",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: true,
      confidence: 0.99,
      classificationReason: `rule:config-manifest:${lowerName}`,
    };
  }

  if (
    lowerName === "tsconfig.json" ||
    /^tsconfig\..+\.json$/i.test(lowerName) ||
    lowerName === "jsconfig.json"
  ) {
    return {
      classifierVersion,
      fileRole: "configuration",
      language: "JSON",
      artifactKind: "typescript-config",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: true,
      confidence: 0.99,
      classificationReason: "rule:config-tsconfig",
    };
  }

  if (/^\.env(\..+)?$/i.test(lowerName)) {
    return {
      classifierVersion,
      fileRole: "configuration",
      language: "unknown",
      artifactKind: "environment-config",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: true,
      confidence: 0.98,
      classificationReason: "rule:config-env",
    };
  }

  if (
    BUILD_CONFIG_FILES.has(lowerName) ||
    BUILD_CONFIG_PREFIXES.some((p) => lowerName.startsWith(p))
  ) {
    return {
      classifierVersion,
      fileRole: "configuration",
      language,
      artifactKind: "build-config",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: true,
      confidence: 0.95,
      classificationReason: `rule:config-build:${lowerName}`,
    };
  }

  if (
    ext === "yaml" ||
    ext === "yml" ||
    ext === "toml" ||
    ext === "ini" ||
    ext === "conf"
  ) {
    return {
      classifierVersion,
      fileRole: "configuration",
      language,
      artifactKind: "build-config",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: true,
      confidence: 0.85,
      classificationReason: `rule:config-format:.${ext}`,
    };
  }

  // 6. Documentation
  const inDocsDir = segments.slice(0, -1).some((s) => s.toLowerCase() === "docs");
  if (
    ext === "md" ||
    ext === "mdx" ||
    ext === "rst" ||
    DOC_FILENAMES.test(lowerName) ||
    (inDocsDir && ext === "txt")
  ) {
    return {
      classifierVersion,
      fileRole: "documentation",
      language,
      artifactKind: "documentation",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: ext === "md" || ext === "mdx" ? 0.97 : 0.88,
      classificationReason: "rule:documentation",
    };
  }

  // 7. Static assets (styles, images, fonts)
  if (STYLE_EXTS.has(ext)) {
    return {
      classifierVersion,
      fileRole: "asset",
      language: "CSS",
      artifactKind: "style",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.96,
      classificationReason: `rule:asset-style:.${ext}`,
    };
  }
  if (IMAGE_EXTS.has(ext)) {
    return {
      classifierVersion,
      fileRole: "asset",
      language: ext === "svg" ? "SVG" : "unknown",
      artifactKind: "image",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.97,
      classificationReason: `rule:asset-image:.${ext}`,
    };
  }
  if (FONT_EXTS.has(ext)) {
    return {
      classifierVersion,
      fileRole: "asset",
      language: "unknown",
      artifactKind: "font",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.97,
      classificationReason: `rule:asset-font:.${ext}`,
    };
  }

  // 8. Scripts & tooling directories
  const inScriptDir =
    segments.length > 1 &&
    (segments[0].toLowerCase() === "scripts" || segments[0].toLowerCase() === "bin");
  if (SCRIPT_EXTS.has(ext) || (inScriptDir && (SOURCE_LANGUAGES.has(language) || ext === ""))) {
    return {
      classifierVersion,
      fileRole: "script",
      language,
      artifactKind: "script",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.88,
      classificationReason: SCRIPT_EXTS.has(ext) ? `rule:script-ext:.${ext}` : "rule:script-dir",
    };
  }

  // Standalone top-level JSON outside src/ often serves as config (unless clearly data)
  if (language === "JSON") {
    const inSrc = segments.some((s) => s.toLowerCase() === "src");
    if (!inSrc && segments.length === 1) {
      return {
        classifierVersion,
        fileRole: "configuration",
        language: "JSON",
        artifactKind: "unknown",
        isGenerated: false,
        isDeclaration: false,
        isTest: false,
        isConfiguration: true,
        confidence: 0.72,
        classificationReason: "heuristic:root-json-config",
      };
    }
    return {
      classifierVersion,
      fileRole: "source",
      language: "JSON",
      artifactKind: "unknown",
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: 0.70,
      classificationReason: "authoritative:json-data",
    };
  }

  // 9. Source files with heuristic artifact kind
  if (SOURCE_LANGUAGES.has(language)) {
    const inferred = inferSourceArtifactKind(segments, fileName, language);
    return {
      classifierVersion,
      fileRole: "source",
      language,
      artifactKind: inferred.artifactKind,
      isGenerated: false,
      isDeclaration: false,
      isTest: false,
      isConfiguration: false,
      confidence: inferred.confidence,
      classificationReason: inferred.reason,
    };
  }

  // 10. Ambiguous / unknown
  return {
    classifierVersion,
    fileRole: "unknown",
    language: "unknown",
    artifactKind: "unknown",
    isGenerated: false,
    isDeclaration: false,
    isTest: false,
    isConfiguration: false,
    confidence: 0.25,
    classificationReason: "fallback:unknown-extension",
  };
}

/**
 * Deterministic per-file fingerprint covering ONLY classification-relevant inputs
 * (normalized relative path, filename, extension, entryType, classifierVersion).
 * Deliberately excludes volatile file modification timestamps.
 */
export function computeFileClassificationFingerprint(
  input: ClassifyFileInput,
  classifierVersion: number = FILE_CLASSIFIER_VERSION
): string {
  const payload = `${classifierVersion}|${input.relativePath.replace(/\\/g, "/")}|${input.fileName}|${input.extension.toLowerCase()}|${input.entryType ?? "file"}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 32);
}
