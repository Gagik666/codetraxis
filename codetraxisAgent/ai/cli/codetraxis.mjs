#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeConnection } from "./auth.mjs";
import { callLocalApi } from "./apiClient.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  parseCliArgs,
  parsePositiveIntFlag,
  readSkillBinding,
} from "./config.mjs";
import { CliError, EXIT_CODES } from "./errors.mjs";
import { formatErrorEnvelope, formatSuccessEnvelope } from "./output.mjs";
import { runStatusCommand } from "./commands/status.mjs";
import { runProjectCommand } from "./commands/project.mjs";
import { runIndexingCommand } from "./commands/indexing.mjs";
import { runContextCommand } from "./commands/context.mjs";
import { runKnowledgeCommand } from "./commands/knowledge.mjs";
import { runSymbolsCommand } from "./commands/symbols.mjs";
import { runGraphCommand } from "./commands/graph.mjs";
import { runRuntimeCommand } from "./commands/runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function detectSkillRoot() {
  for (const rel of ["..", "../.."]) {
    const candidate = path.resolve(__dirname, rel);
    if (fs.existsSync(path.join(candidate, "metadata.json"))) {
      return candidate;
    }
  }
  return null;
}

function printHelp() {
  process.stdout.write(`codetraxis AI CLI — Thin read-only adapter to CodeTraxis Local API

Usage:
  codetraxis <command> [subcommand] [options]

Commands:
  status                                  Server, active project & index readiness
  project overview                        Compact project architecture & technology summary
  indexing status                         Read Phase 9 indexing stage diagnostics
  context build --task "<goal>"           Build budgeted Project ContextPack
  knowledge search "<query>"              Search FTS5 + Graph Project Knowledge Layer
  symbols find "<query>"                  Search Symbol Index (--kind, --role, --exported-only)
  symbols context "<nameOrId>"            Get symbol declaration, related files & excerpt
  graph dependencies --symbol <name>      Query Rust Project Graph outgoing dependencies
  graph dependents --symbol <name>        Query Rust Project Graph incoming dependents
  graph path --from <x> --to <y>          Trace shortest dependency path in Rust Project Graph
  runtime network                         Inspect bounded captured runtime HTTP events
  runtime console                         Inspect bounded captured runtime console logs
  file context --path <relativePath>      Inspect indexed file symbols, imports, exports & excerpt

Global Options:
  --compact             Tighten item & token budgets for low-token prompts
  --explain             Include relevanceReasons and citations on output items
  --pretty              Pretty-print JSON with indentation (minified by default)
  --max-bytes <bytes>   Enforce strict response byte limit
  --project-id <id>     Target specific registered project ID
  --port <port>         Connect to specific local CodeTraxis port
  --timeout <ms>        HTTP request timeout in ms (default: 12000)
  --help, -h            Show help
`);
}

async function runFileContextHelper({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact }) {
  if (subcommand && subcommand !== "context") {
    throw new CliError("INVALID_ARGUMENTS", `Unknown file subcommand '${subcommand}'. Expected: context.`);
  }
  const relativePath = typeof (flags.path ?? restArgs[0]) === "string"
    ? String(flags.path ?? restArgs[0]).trim()
    : undefined;
  const fileId = parsePositiveIntFlag(flags.id ?? flags["file-id"], "file-id");
  if (!relativePath && !fileId) {
    throw new CliError("INVALID_ARGUMENTS", "file context requires --path <relativePath> or --id <fileId>.");
  }
  const maxTokens = parsePositiveIntFlag(flags["max-tokens"], "max-tokens") ?? (compact ? 1800 : 3500);
  const raw = await callLocalApi(
    conn,
    "POST",
    "/files/context",
    {
      ...(projectId ? { projectId } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(fileId ? { fileId } : {}),
      maxTokens,
    },
    timeoutMs
  );
  const project = raw.project || {};
  const pack = raw.contextPack || {};
  return {
    command: "file.context",
    data: {
      projectId: project.projectId ?? null,
      file: raw.file ?? null,
      symbols: compact ? (raw.symbols ?? []).slice(0, 15) : (raw.symbols ?? []),
      imports: raw.imports ?? [],
      exports: raw.exports ?? [],
      excerpts: compact ? (pack.excerpts ?? []).slice(0, 2) : (pack.excerpts ?? []),
      metadata: {
        source: "codetraxis",
        indexed: Boolean(project.ready),
        revision: project.revision ?? null,
      },
    },
  };
}

export async function executeUnifiedCli(argv, options = {}) {
  let activeCommand = "unknown";
  try {
    const { positionals, flags } = parseCliArgs(argv);
    const cmd = positionals[0] || "";
    const subcommand = positionals[1] || "";
    const restArgs = positionals.slice(2);

    if (flags.help || !cmd || cmd === "help") {
      if (!options.suppressHelpOutput) {
        printHelp();
      }
      return { exitCode: EXIT_CODES.OK, printed: false };
    }

    activeCommand = subcommand ? `${cmd}.${subcommand}` : cmd;

    const timeoutMs = parsePositiveIntFlag(flags.timeout, "timeout") ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = parsePositiveIntFlag(flags["max-bytes"], "max-bytes");
    const compact = Boolean(flags.compact);
    const pretty = Boolean(flags.pretty);
    const skillRoot = options.skillRoot !== undefined ? options.skillRoot : detectSkillRoot();
    const skillBinding = readSkillBinding(skillRoot);
    const explicitProjectId =
      typeof flags["project-id"] === "string" && flags["project-id"].trim()
        ? flags["project-id"].trim()
        : undefined;

    let result;
    let projectId = explicitProjectId;
    const dispatchCtx = async () => {
      const conn = resolveRuntimeConnection(flags, {
        explicitProjectId,
        boundProjectId: skillBinding.projectId,
        skillRoot,
        skillWorkspaceRoot: skillBinding.skillWorkspaceRoot,
        cwd: process.cwd(),
      });
      projectId = explicitProjectId ?? conn.matchedProjectId ?? skillBinding.projectId;
      return conn;
    };

    switch (cmd) {
      case "status": {
        activeCommand = "status";
        const conn = await dispatchCtx();
        result = await runStatusCommand({ conn, projectId, timeoutMs, compact });
        break;
      }
      case "project": {
        activeCommand = "project.overview";
        const conn = await dispatchCtx();
        result = await runProjectCommand({ subcommand, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      case "indexing": {
        activeCommand = "indexing.status";
        const conn = await dispatchCtx();
        result = await runIndexingCommand({ subcommand, conn, projectId, timeoutMs, compact });
        break;
      }
      case "context": {
        activeCommand = "context.build";
        const conn = await dispatchCtx();
        result = await runContextCommand({
          subcommand,
          restArgs: subcommand && subcommand !== "build" ? [subcommand, ...restArgs] : restArgs,
          conn,
          projectId,
          flags,
          timeoutMs,
          compact,
        });
        break;
      }
      case "knowledge": {
        activeCommand = "knowledge.search";
        const conn = await dispatchCtx();
        result = await runKnowledgeCommand({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      case "symbols": {
        const conn = await dispatchCtx();
        result = await runSymbolsCommand({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      case "graph": {
        const conn = await dispatchCtx();
        result = await runGraphCommand({ subcommand, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      case "runtime": {
        const conn = await dispatchCtx();
        result = await runRuntimeCommand({ subcommand, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      case "file": {
        activeCommand = "file.context";
        const conn = await dispatchCtx();
        result = await runFileContextHelper({ subcommand, restArgs, conn, projectId, flags, timeoutMs, compact });
        break;
      }
      default:
        throw new CliError(
          "UNKNOWN_COMMAND",
          `Unknown command '${cmd}'. Run with --help to view available CodeTraxis commands.`
        );
    }

    const out = formatSuccessEnvelope(result.command, result.data, { compact, pretty, maxBytes });
    process.stdout.write(out + "\n");
    return { exitCode: EXIT_CODES.OK, printed: true };
  } catch (err) {
    const cliErr =
      err instanceof CliError
        ? err
        : new CliError(
            typeof err?.code === "string" ? err.code : "INTERNAL_ERROR",
            err instanceof Error ? err.message : String(err)
          );
    const out = formatErrorEnvelope(activeCommand, cliErr);
    process.stdout.write(out + "\n");
    return { exitCode: cliErr.exitCode ?? EXIT_CODES.ERROR, printed: true };
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (isDirectRun) {
  executeUnifiedCli(process.argv.slice(2)).then(({ exitCode }) => {
    process.exit(exitCode);
  });
}
