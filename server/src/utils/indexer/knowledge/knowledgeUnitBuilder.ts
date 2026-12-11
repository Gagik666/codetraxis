import crypto from "node:crypto";
import path from "node:path";
import type {
  GraphStatsResult,
  KnowledgeUnitInput,
  StoredClassificationRecord,
  StoredDependencyRecord,
  StoredFileRecord,
  StoredModuleExportRecord,
  StoredParseResultRecord,
  StoredSymbolRecord,
} from "../../../native/codetraxisCore";
import type { StageStorageFacade } from "../stageTypes";
import { readBoundedSourceFile } from "../stages/sourceReader";
import { isSensitivePath, redactSensitiveText } from "../../security/secretRedactor";
import {
  KNOWLEDGE_MODEL_VERSION,
  MAX_DOC_INDEX_BYTES,
  MAX_DOC_SEARCHABLE_CHARS,
} from "./knowledgeTypes";
import { expandIdentifierTokens } from "./tokenizer";

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 24);
}

export function makeOverviewUnitId(projectId: string): string {
  return `ku:proj:${projectId}`;
}

export function makeDirectoryUnitId(projectId: string, relPath: string): string {
  return `ku:dir:${sha256Short(`${projectId}\0dir\0${relPath}`)}`;
}

export function makeFileUnitId(fileId: number): string {
  return `ku:file:${fileId}`;
}

export function makeModuleUnitId(fileId: number): string {
  return `ku:mod:${fileId}`;
}

export function makeSymbolUnitId(symbolId: string): string {
  return `ku:sym:${symbolId}`;
}

export function makePackageUnitId(projectId: string, pkgName: string): string {
  return `ku:pkg:${sha256Short(`${projectId}\0pkg\0${pkgName}`)}`;
}

export function makeDocUnitId(fileId: number): string {
  return `ku:doc:${fileId}`;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

async function loadAllPages<T>(
  pageSize: number,
  load: (offset: number, limit: number) => Promise<T[]>,
  signal?: AbortSignal
): Promise<T[]> {
  const all: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Knowledge build aborted");
    }
    const page = await load(offset, pageSize);
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

function isDocumentationEligible(
  file: StoredFileRecord,
  cls: StoredClassificationRecord | undefined
): boolean {
  if (file.entryType !== "file") return false;
  if (isSensitivePath(file.relativePath, cls?.artifactKind ?? null)) return false;
  const baseLower = file.fileName.toLowerCase();
  if (baseLower === "readme" || baseLower === "readme.md" || baseLower === "readme.mdx") {
    return true;
  }
  return cls?.fileRole === "documentation" && (file.extension === "md" || file.extension === "mdx" || file.extension === "txt");
}

function extractMarkdownHeadings(markdown: string): string[] {
  const headings: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^#{1,4}\s+(.+)$/.exec(line.trim());
    if (m?.[1]) {
      headings.push(m[1].trim());
      if (headings.length >= 16) break;
    }
  }
  return headings;
}

export interface BuildFileUnitsResult {
  units: KnowledgeUnitInput[];
  externalPackages: Map<string, { importers: Set<number>; count: number }>;
  docWarnings: string[];
}

export async function buildKnowledgeUnitsForFileBatch(
  canonicalRoot: string,
  projectId: string,
  storage: StageStorageFacade,
  files: StoredFileRecord[],
  signal?: AbortSignal
): Promise<BuildFileUnitsResult> {
  const units: KnowledgeUnitInput[] = [];
  const externalPackages = new Map<string, { importers: Set<number>; count: number }>();
  const docWarnings: string[] = [];

  if (files.length === 0) {
    return { units, externalPackages, docWarnings };
  }

  const fileIds = files.map((f) => f.fileId);
  const [classifications, parseResults] = await Promise.all([
    storage.getClassificationsByFileIds(fileIds),
    storage.getParseResultsByFileIds(fileIds),
  ]);

  const clsByFileId = new Map<number, StoredClassificationRecord>();
  for (const c of classifications) clsByFileId.set(c.fileId, c);

  const parseByFileId = new Map<number, StoredParseResultRecord>();
  for (const p of parseResults) parseByFileId.set(p.fileId, p);
  const importerExportsCache = new Map<number, StoredModuleExportRecord[]>();
  const getCachedFileExports = async (fid: number): Promise<StoredModuleExportRecord[]> => {
    const cached = importerExportsCache.get(fid);
    if (cached) return cached;
    const loaded = await loadAllPages(
      200,
      (offset, limit) => storage.getExportsByFileId(fid, { offset, limit }),
      signal
    );
    importerExportsCache.set(fid, loaded);
    return loaded;
  };

  for (const file of files) {
    if (signal?.aborted) break;
    const cls = clsByFileId.get(file.fileId);

    // 1. Folder / Directory unit
    if (file.entryType === "folder") {
      if (!file.relativePath) continue;
      const [children, childStats] = await Promise.all([
        storage.getFilesByDirectory(file.relativePath, { limit: 100 }),
        storage.getDirectoryEntryStats(file.relativePath),
      ]);
      const childFiles = children.filter((c) => c.entryType === "file").slice(0, 25);
      const childDirs = children.filter((c) => c.entryType === "folder").slice(0, 15);
      const searchable = clipText(
        `${expandIdentifierTokens(file.fileName)} ${expandIdentifierTokens(file.relativePath)} ${childDirs.map((d) => expandIdentifierTokens(d.fileName)).join(" ")} ${childFiles.map((f) => expandIdentifierTokens(f.fileName)).join(" ")}`,
        2_048
      );
      const summaryText = `Directory ${file.relativePath} (${childStats.directDirectoryCount} subdirs, ${childStats.directFileCount} direct files; bounded sample shown)`;
      const metadata = {
        relativePath: file.relativePath,
        parentDir: file.parentDir,
        childDirCount: childStats.directDirectoryCount,
        childFileCount: childStats.directFileCount,
        sampledChildCount: children.length,
        childSampleTruncated:
          childStats.directDirectoryCount + childStats.directFileCount > children.length,
        sampleFiles: childFiles.slice(0, 10).map((f) => f.relativePath),
      };
      const fp = sha256Short(JSON.stringify({ p: file.relativePath, md: metadata }));
      units.push({
        unitId: makeDirectoryUnitId(projectId, file.relativePath),
        unitType: "directory",
        entityType: "directory",
        entityId: file.relativePath,
        fileId: file.fileId,
        title: file.fileName,
        relativePath: file.relativePath,
        searchableText: searchable,
        summaryText,
        metadataJson: JSON.stringify(metadata),
        sourceRefJson: JSON.stringify({ fileId: file.fileId, relativePath: file.relativePath }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: fp,
      });
      continue;
    }

    // 2. Skip sensitive secret/credential files from content/doc indexing
    const sensitive = isSensitivePath(file.relativePath, cls?.artifactKind ?? null);
    if (sensitive) {
      docWarnings.push(`excluded_sensitive_file:${file.relativePath}`);
      continue;
    }

    // 3. Documentation unit
    if (isDocumentationEligible(file, cls)) {
      if (signal?.aborted) break;
      const readRes = await readBoundedSourceFile(canonicalRoot, file.relativePath, MAX_DOC_INDEX_BYTES);
      if (readRes.kind === "ok") {
        const redacted = redactSensitiveText(readRes.text);
        if (redacted.redacted) {
          docWarnings.push(`redacted_doc_secrets:${file.relativePath}`);
        }
        const headings = extractMarkdownHeadings(redacted.text);
        const normalizedBody = redacted.text.replace(/\s+/g, " ").trim();
        const searchable = clipText(
          `${expandIdentifierTokens(file.fileName)} ${expandIdentifierTokens(file.relativePath)} ${headings.join(" ")} ${normalizedBody}`,
          MAX_DOC_SEARCHABLE_CHARS
        );
        const firstHeading = headings[0] ?? file.fileName;
        const summaryText = clipText(
          `Documentation ${file.relativePath}: ${firstHeading}${headings.length > 1 ? ` | Sections: ${headings.slice(1, 5).join(", ")}` : ""}`,
          300
        );
        const metadata = {
          relativePath: file.relativePath,
          sizeBytes: readRes.sizeBytes,
          contentHash: readRes.contentHash,
          headings,
          redacted: redacted.redacted,
          redactionCategories: redacted.categories,
        };
        const fp = sha256Short(`${file.relativePath}:${readRes.contentHash}:${KNOWLEDGE_MODEL_VERSION}`);
        units.push({
          unitId: makeDocUnitId(file.fileId),
          unitType: "documentation",
          entityType: "file",
          entityId: String(file.fileId),
          fileId: file.fileId,
          title: file.fileName,
          relativePath: file.relativePath,
          searchableText: searchable,
          summaryText,
          metadataJson: JSON.stringify(metadata),
          sourceRefJson: JSON.stringify({
            fileId: file.fileId,
            relativePath: file.relativePath,
            contentHash: readRes.contentHash,
          }),
          knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
          inputFingerprint: fp,
        });
      } else {
        docWarnings.push(
          `skipped_doc_${readRes.kind}:${file.relativePath}:${"reason" in readRes ? readRes.reason : "not_found"}`
        );
      }
      continue;
    }

    // 4. File, Module & Symbol units from already-persisted SQLite indices (never re-parsing AST)
    const parseRec = parseByFileId.get(file.fileId) ?? null;
    const isCodeLike =
      parseRec?.status === "completed" ||
      cls?.fileRole === "source" ||
      cls?.fileRole === "test" ||
      cls?.fileRole === "script" ||
      cls?.fileRole === "declaration";

    let syms: StoredSymbolRecord[] = [];
    let exps: StoredModuleExportRecord[] = [];
    let deps: StoredDependencyRecord[] = [];
    const barrelExportedNames = new Set<string>();
    let barrelDefaultExported = false;

    if (isCodeLike) {
      [syms, exps, deps] = await Promise.all([
        loadAllPages(250, (offset, limit) =>
          storage.getSymbolsByFileId(file.fileId, { offset, limit }), signal),
        loadAllPages(150, (offset, limit) =>
          storage.getExportsByFileId(file.fileId, { offset, limit }), signal),
        loadAllPages(200, (offset, limit) =>
          storage.getFileDependencies(file.fileId, { offset, limit }), signal),
      ]);
      if (syms.some((s) => s.parentSymbolId === null && !s.isExported)) {
        const revDeps = await loadAllPages(100, (offset, limit) =>
          storage.getFileDependents(file.fileId, { offset, limit, includeTypeOnly: true }), signal);
        for (const rd of revDeps) {
          if (rd.dependencyKind === "re_export_named" && rd.importedName) {
            if (rd.importedName === "default") {
              barrelDefaultExported = true;
            } else {
              barrelExportedNames.add(rd.importedName);
            }
          } else if (
            rd.dependencyKind === "static_import" ||
            rd.dependencyKind === "type_import"
          ) {
            const impExps = await getCachedFileExports(rd.importerFileId);
            const reExported = impExps.some(
              (e) =>
                !e.sourceSpecifier &&
                e.localName &&
                (e.localName === rd.localName || e.localName === rd.importedName)
            );
            if (reExported) {
              if (rd.importedName === "default") {
                barrelDefaultExported = true;
              } else if (rd.importedName) {
                barrelExportedNames.add(rd.importedName);
              }
            }
          }
        }
      }
    }

    for (const d of deps) {
      if (d.resolutionStatus === "resolved_external" && d.resolvedPackageName) {
        const entry = externalPackages.get(d.resolvedPackageName) ?? {
          importers: new Set<number>(),
          count: 0,
        };
        entry.importers.add(file.fileId);
        entry.count++;
        externalPackages.set(d.resolvedPackageName, entry);
      }
    }

    const exportedNames = exps
      .map((e) => e.exportedName)
      .filter((n): n is string => Boolean(n));
    const internalDepSpecifiers = deps
      .filter((d) => d.resolutionStatus === "resolved_internal")
      .map((d) => d.sourceSpecifier);
    const pkgNames = Array.from(
      new Set(
        deps
          .filter((d) => d.resolutionStatus === "resolved_external" && d.resolvedPackageName)
          .map((d) => d.resolvedPackageName!)
      )
    );

    const fileFp = sha256Short(
      JSON.stringify({
        p: file.relativePath,
        r: cls?.fileRole ?? "",
        l: cls?.language ?? "",
        ak: cls?.artifactKind ?? "",
        sc: syms.length,
        sfp: syms[0]?.inputFingerprint ?? "",
        dfp: deps[0]?.inputFingerprint ?? "",
      })
    );

    const fileSearchable = clipText(
      [
        expandIdentifierTokens(file.fileName),
        expandIdentifierTokens(file.relativePath),
        cls?.fileRole ?? "",
        cls?.language ?? "",
        cls?.artifactKind ?? "",
        ...syms.slice(0, 30).map((s) => expandIdentifierTokens(s.name)),
        ...exportedNames.slice(0, 20).map((e) => expandIdentifierTokens(e)),
        ...pkgNames,
      ]
        .filter(Boolean)
        .join(" "),
      3_072
    );

    units.push({
      unitId: makeFileUnitId(file.fileId),
      unitType: "file",
      entityType: "file",
      entityId: String(file.fileId),
      fileId: file.fileId,
      title: file.fileName,
      relativePath: file.relativePath,
      searchableText: fileSearchable,
      summaryText: clipText(
        `${cls?.language ?? "unknown"} ${cls?.fileRole ?? "file"} ${file.relativePath} (${syms.length} symbols, ${exps.length} exports, ${deps.length} deps)`,
        300
      ),
      metadataJson: JSON.stringify({
        fileId: file.fileId,
        relativePath: file.relativePath,
        fileRole: cls?.fileRole ?? "unknown",
        language: cls?.language ?? "unknown",
        artifactKind: cls?.artifactKind ?? "unknown",
        symbolCount: syms.length,
        exportCount: exps.length,
        dependencyCount: deps.length,
        exportedSymbols: exportedNames.slice(0, 15),
        packages: pkgNames.slice(0, 15),
        parseContentHash: parseRec?.contentHash ?? null,
      }),
      sourceRefJson: JSON.stringify({
        fileId: file.fileId,
        relativePath: file.relativePath,
        parseContentHash: parseRec?.contentHash ?? null,
      }),
      knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
      inputFingerprint: fileFp,
    });

    // Module unit (for modules with exports or imports/dependencies)
    if (isCodeLike && (exps.length > 0 || deps.length > 0)) {
      const modTitle = path.posix.basename(file.relativePath);
      const modSearchable = clipText(
        [
          expandIdentifierTokens(modTitle),
          expandIdentifierTokens(file.relativePath),
          ...exportedNames.map((n) => expandIdentifierTokens(n)),
          ...internalDepSpecifiers.map((s) => expandIdentifierTokens(s)),
          ...pkgNames,
        ].join(" "),
        3_072
      );
      units.push({
        unitId: makeModuleUnitId(file.fileId),
        unitType: "module",
        entityType: "file",
        entityId: String(file.fileId),
        fileId: file.fileId,
        title: `module:${modTitle}`,
        relativePath: file.relativePath,
        searchableText: modSearchable,
        summaryText: clipText(
          `Module ${file.relativePath}: exports [${exportedNames.slice(0, 6).join(", ")}], imports [${internalDepSpecifiers.slice(0, 6).concat(pkgNames.slice(0, 4)).join(", ")}]`,
          300
        ),
        metadataJson: JSON.stringify({
          fileId: file.fileId,
          relativePath: file.relativePath,
          exports: exportedNames.slice(0, 25),
          internalImports: internalDepSpecifiers.slice(0, 25),
          externalPackages: pkgNames,
          unresolvedCount: deps.filter((d) => d.resolutionStatus === "unresolved").length,
        }),
        sourceRefJson: JSON.stringify({
          fileId: file.fileId,
          relativePath: file.relativePath,
        }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: sha256Short(`mod:${fileFp}`),
      });
    }

    // Symbol units
    for (const sym of syms) {
      const effectiveIsExported =
        sym.isExported ||
        (sym.parentSymbolId === null &&
          (barrelExportedNames.has(sym.name) || (barrelDefaultExported && sym.isDefaultExport)));
      const symSearchable = clipText(
        [
          expandIdentifierTokens(sym.name),
          sym.qualifiedName !== sym.name ? expandIdentifierTokens(sym.qualifiedName) : "",
          sym.kind,
          sym.semanticRole ?? "",
          effectiveIsExported ? "exported" : "",
          expandIdentifierTokens(file.relativePath),
        ]
          .filter(Boolean)
          .join(" "),
        1_024
      );
      const symSummary = clipText(
        `${effectiveIsExported ? "exported " : ""}${sym.semanticRole ? `${sym.semanticRole} ` : ""}${sym.kind} ${sym.qualifiedName} in ${file.relativePath}:${sym.startLine}-${sym.endLine}`,
        300
      );
      const symMeta = {
        symbolId: sym.symbolId,
        fileId: file.fileId,
        relativePath: file.relativePath,
        kind: sym.kind,
        semanticRole: sym.semanticRole,
        qualifiedName: sym.qualifiedName,
        parentSymbolId: sym.parentSymbolId,
        isExported: effectiveIsExported,
        isDefaultExport: sym.isDefaultExport,
        language: sym.language,
        startLine: sym.startLine,
        endLine: sym.endLine,
      };
      units.push({
        unitId: makeSymbolUnitId(sym.symbolId),
        unitType: "symbol",
        entityType: "symbol",
        entityId: sym.symbolId,
        fileId: file.fileId,
        title: sym.name,
        relativePath: file.relativePath,
        searchableText: symSearchable,
        summaryText: symSummary,
        metadataJson: JSON.stringify(symMeta),
        sourceRefJson: JSON.stringify({
          fileId: file.fileId,
          relativePath: file.relativePath,
          symbolId: sym.symbolId,
          startLine: sym.startLine,
          endLine: sym.endLine,
          parseContentHash: parseRec?.contentHash ?? null,
        }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: sha256Short(
          `${sym.symbolId}:${sym.inputFingerprint}:${effectiveIsExported ? 1 : 0}:${file.relativePath}`
        ),
      });
    }
  }

  return { units, externalPackages, docWarnings };
}

export async function buildOverviewAndPackageUnits(
  projectId: string,
  storage: StageStorageFacade
): Promise<{ overviewUnit: KnowledgeUnitInput; packageUnits: KnowledgeUnitInput[] }> {
  const [graphStats, highDeg, languageCounts] = await Promise.all([
    storage.getGraphStats(),
    storage.listHighDegreeNodes({ limit: 30 }),
    storage.getLanguageCounts(),
  ]);

  const topDirs = new Set<string>();

  const pkgUnits: KnowledgeUnitInput[] = [];
  const highDegPackages: string[] = [];
  const majorModules: string[] = [];

  for (const hd of highDeg) {
    if (hd.node.nodeType === "external_package" && hd.node.packageName) {
      highDegPackages.push(hd.node.packageName);
      const edges = await storage.getGraphEdges(hd.node.nodeId, {
        direction: "incoming",
        edgeTypes: ["depends_on_package"],
        limit: 50,
      });
      const pkgName = hd.node.packageName;
      pkgUnits.push({
        unitId: makePackageUnitId(projectId, pkgName),
        unitType: "external_package",
        entityType: "external_package",
        entityId: pkgName,
        fileId: undefined,
        title: pkgName,
        relativePath: undefined,
        searchableText: expandIdentifierTokens(pkgName),
        summaryText: `External package ${pkgName} imported ${edges.length}+ times across project`,
        metadataJson: JSON.stringify({
          packageName: pkgName,
          inDegree: hd.inDegree,
          sampleSpecifiers: Array.from(
            new Set(edges.map((e) => e.sourceSpecifier).filter(Boolean))
          ).slice(0, 10),
        }),
        sourceRefJson: JSON.stringify({ packageName: pkgName }),
        knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
        inputFingerprint: sha256Short(`pkg:${pkgName}:${hd.inDegree}`),
      });
    } else if (hd.node.nodeType === "file" && hd.node.relativePath) {
      majorModules.push(hd.node.relativePath);
      const seg = hd.node.relativePath.split("/")[0];
      if (seg) topDirs.add(seg);
    } else if (hd.node.nodeType === "directory" && hd.node.relativePath) {
      topDirs.add(hd.node.relativePath);
    }
  }

  const langList = languageCounts
    .slice(0, 8)
    .map(({ language, count }) => `${language}(${count})`);

  const overviewMeta = {
    projectId,
    files: graphStats.fileNodeCount,
    directories: graphStats.directoryNodeCount,
    symbols: graphStats.symbolNodeCount,
    externalPackages: graphStats.externalPackageNodeCount,
    importsModuleEdges: graphStats.importsModuleEdgeCount,
    reexportsModuleEdges: graphStats.reexportsModuleEdgeCount,
    dependsOnPackageEdges: graphStats.dependsOnPackageEdgeCount,
    importsSymbolEdges: graphStats.importsSymbolEdgeCount,
    unresolvedDependencies: graphStats.unresolvedDependencyCount,
    languages: langList,
    majorDirectories: Array.from(topDirs).slice(0, 12),
    majorModules: majorModules.slice(0, 12),
    topPackages: highDegPackages.slice(0, 12),
  };

  const overviewSummary = buildDeterministicOverviewSummary(graphStats, langList, majorModules, highDegPackages);
  const overviewUnit: KnowledgeUnitInput = {
    unitId: makeOverviewUnitId(projectId),
    unitType: "project_overview",
    entityType: "project",
    entityId: projectId,
    fileId: undefined,
    title: "project_overview",
    relativePath: "",
    searchableText: `project overview architecture summary ${langList.join(" ")} ${Array.from(topDirs).join(" ")} ${highDegPackages.join(" ")} ${majorModules.join(" ")}`,
    summaryText: overviewSummary,
    metadataJson: JSON.stringify(overviewMeta),
    sourceRefJson: JSON.stringify({ projectId }),
    knowledgeVersion: KNOWLEDGE_MODEL_VERSION,
    inputFingerprint: sha256Short(JSON.stringify(overviewMeta)),
  };

  return { overviewUnit, packageUnits: pkgUnits };
}

function buildDeterministicOverviewSummary(
  stats: GraphStatsResult,
  languages: string[],
  majorModules: string[],
  packages: string[]
): string {
  return clipText(
    `Project overview: ${stats.fileNodeCount} files across ${stats.directoryNodeCount} directories, ${stats.symbolNodeCount} symbols, ${stats.importsModuleEdgeCount} internal imports, ${stats.externalPackageNodeCount} packages (${packages.slice(0, 5).join(", ")}), ${stats.unresolvedDependencyCount} unresolved. Languages: ${languages.join(", ")}. Hubs: ${majorModules.slice(0, 5).join(", ")}.`,
    500
  );
}
