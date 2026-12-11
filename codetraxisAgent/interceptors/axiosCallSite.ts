/* eslint-disable no-undef */
/**
 * codetraxis agent — guarded Axios call-site instrumentation.
 *
 * WHY: Axios runs request interceptors in a Promise chain before the adapter reaches
 * XMLHttpRequest.send(). With an async interceptor the application caller (e.g.
 * `postLogin() -> smartAxios.post(...)`) is already gone when xhr.send() runs, so XHR-level capture
 * only sees Axios internals. We therefore capture the stack synchronously at `Axios.prototype._request`
 * entry and hand it to the transport through a PER-REQUEST adapter trampoline.
 *
 * COMPATIBILITY: `_request` is an internal Axios method (present in recent Axios 1.x). This is a guarded
 * compatibility adapter, not a stable contract. Anything unexpected -> skip patching (never break networking).
 * Only Axios module copies that can actually be located are instrumented; see `report`.
 */
import type { TreeViewerBridge } from "../shared";
import {
  __tv_captureCallSite,
  __tv_runWithCallSiteContext,
} from "../shared";

const PATCH_MARK = "__tv_callsite_patched__";
const ORIGINAL_KEY = "__tv_callsite_original__";

export interface AxiosCallSiteReport {
  /** Distinct Axios prototypes patched by this call (or already patched earlier). */
  instrumented: number;
  /** Human-readable reasons for copies that were found but could not be instrumented. */
  skipped: string[];
  /** How the copies were discovered. */
  discovery: Array<"metro_module_registry" | "explicit" | "optional_require">;
}

type AnyRecord = Record<string, any>;

interface AxiosCandidate {
  exports: unknown;
  source: AxiosCallSiteReport["discovery"][number];
  label: string;
}

const patchedPrototypes = new WeakSet<object>();

function extractAxiosParts(exp: unknown): {
  proto: AnyRecord | null;
  getAdapter: unknown;
  defaultAdapter: unknown;
} {
  const e = exp as AnyRecord | null | undefined;
  if (!e || (typeof e !== "object" && typeof e !== "function")) {
    return { proto: null, getAdapter: null, defaultAdapter: null };
  }
  const d = e.default as AnyRecord | undefined;
  const classes: unknown[] = [
    e.Axios,
    d && d.Axios,
    typeof e === "function" ? e : null,
    typeof d === "function" ? d : null,
  ];
  for (const c of classes) {
    const proto = typeof c === "function" ? (c as AnyRecord).prototype : null;
    if (proto && typeof proto._request === "function") {
      const getAdapter = e.getAdapter ?? (d && d.getAdapter) ?? null;
      const defaultAdapter =
        e.defaults?.adapter ?? (d && d.defaults?.adapter) ?? ["xhr", "http", "fetch"];
      return { proto, getAdapter, defaultAdapter };
    }
  }
  return { proto: null, getAdapter: null, defaultAdapter: null };
}

function patchPrototype(
  proto: AnyRecord,
  getAdapter: (adapter: unknown, config: unknown) => unknown,
  defaultAdapter: unknown,
  bridge: TreeViewerBridge,
): "patched" | "already" | "unsupported" {
  const original = proto._request;
  if (typeof original !== "function") return "unsupported";
  if (original[PATCH_MARK] || patchedPrototypes.has(proto)) return "already";
  const desc = Object.getOwnPropertyDescriptor(proto, "_request");
  if (!desc || (desc.writable === false && desc.configurable === false)) return "unsupported";

  const wrapper = function __tv_axiosRequest(this: any, configOrUrl?: any, config?: any): any {
    let stack: string | undefined;
    let prepared: AnyRecord | null = null;
    try {
      stack = __tv_captureCallSite(bridge.config);
      if (stack) {
        const isUrl = typeof configOrUrl === "string";
        const base: AnyRecord = isUrl
          ? { ...(config || {}), url: configOrUrl }
          : { ...(configOrUrl || {}) };
        const rawConfigured = base.adapter ?? this?.defaults?.adapter ?? defaultAdapter;
        const configured =
          typeof rawConfigured === "function" && rawConfigured.__tv_underlying_adapter__
            ? rawConfigured.__tv_underlying_adapter__
            : rawConfigured;
        const resolved =
          typeof configured === "function"
            ? configured
            : configured === undefined
              ? null
              : getAdapter(configured, base);
        if (typeof resolved === "function") {
          let capturedStack: string | undefined = stack;
          // Per-request closure: this stack belongs to exactly this request and is released after invocation.
          const trampoline = function __tv_axiosAdapter(this: any, finalConfig: unknown): any {
            const stackForAttempt = capturedStack;
            capturedStack = undefined;
            if (
              finalConfig &&
              typeof finalConfig === "object" &&
              (finalConfig as AnyRecord).adapter === trampoline
            ) {
              if (base.adapter !== undefined && rawConfigured !== defaultAdapter) {
                (finalConfig as AnyRecord).adapter = configured;
              } else {
                delete (finalConfig as AnyRecord).adapter;
              }
            }
            if (!stackForAttempt) {
              return (resolved as (c: unknown) => unknown).call(this, finalConfig);
            }
            return __tv_runWithCallSiteContext(stackForAttempt, () =>
              (resolved as (c: unknown) => unknown).call(this, finalConfig),
            );
          };
          (trampoline as AnyRecord).__tv_underlying_adapter__ = resolved;
          if ((resolved as AnyRecord).adapterName) {
            (trampoline as AnyRecord).adapterName = (resolved as AnyRecord).adapterName;
          }
          base.adapter = trampoline;
          prepared = base;
        }
      }
    } catch {
      prepared = null; // instrumentation problems must never affect the request
    }
    if (prepared) return original.call(this, prepared);
    return original.apply(this, arguments as unknown as unknown[]);
  };
  (wrapper as AnyRecord)[PATCH_MARK] = true;
  (wrapper as AnyRecord)[ORIGINAL_KEY] = original;
  try {
    Object.defineProperty(proto, "_request", { ...desc, value: wrapper });
  } catch {
    return "unsupported";
  }
  patchedPrototypes.add(proto);
  return "patched";
}

/** Restores the original `_request` (used by tests / mode switched back to off). */
export function uninstallAxiosCallSiteInstrumentation(exp: unknown): boolean {
  const { proto } = extractAxiosParts(exp);
  if (!proto) return false;
  const current = proto._request as AnyRecord;
  const original = current && current[ORIGINAL_KEY];
  if (typeof original !== "function") return false;
  const desc = Object.getOwnPropertyDescriptor(proto, "_request");
  if (!desc) return false;
  Object.defineProperty(proto, "_request", { ...desc, value: original });
  patchedPrototypes.delete(proto);
  return true;
}

const METRO_AXIOS_MODULE_RE =
  /node_modules\/axios\/(?:index\.js|lib\/axios\.js|dist\/(?:esm|browser|node)\/axios[^/]*\.(?:js|cjs|mjs)|dist\/axios[^/]*\.(?:js|cjs|mjs))$/;

/**
 * Locates every Axios copy registered in Metro's dev module registry (`__r.getModules()`), regardless of
 * which package entry (ESM/CJS) the application resolved. Not available in release bundles.
 */
function discoverMetroAxiosCandidates(): AxiosCandidate[] {
  const out: AxiosCandidate[] = [];
  try {
    const g = globalThis as AnyRecord;
    const metroRequire = g.__r;
    const getModules = metroRequire && metroRequire.getModules;
    if (typeof metroRequire !== "function" || typeof getModules !== "function") return out;
    const modules = getModules.call(metroRequire);
    const entries: Array<[unknown, AnyRecord]> =
      modules instanceof Map
        ? Array.from(modules.entries())
        : Object.keys(modules || {}).map((k) => [k, (modules as AnyRecord)[k]] as [unknown, AnyRecord]);
    for (const [id, mod] of entries) {
      const name = mod && typeof mod.verboseName === "string" ? mod.verboseName : "";
      if (!name || !METRO_AXIOS_MODULE_RE.test(name)) continue;
      try {
        const exp = mod.isInitialized ? mod.publicModule?.exports : metroRequire(id);
        out.push({ exports: exp, source: "metro_module_registry", label: name });
      } catch { /* module failed to initialize: skip */ }
    }
  } catch { /* registry unavailable */ }
  return out;
}

export function installAxiosCallSiteInstrumentation(
  bridge: TreeViewerBridge,
  options: { explicit?: unknown[]; optionalRequire?: (name: string) => unknown } = {},
): AxiosCallSiteReport {
  const report: AxiosCallSiteReport = { instrumented: 0, skipped: [], discovery: [] };
  const candidates: AxiosCandidate[] = [...discoverMetroAxiosCandidates()];
  for (const e of options.explicit ?? []) candidates.push({ exports: e, source: "explicit", label: "explicit" });
  try {
    const viaRequire = options.optionalRequire ? options.optionalRequire("axios") : null;
    if (viaRequire) candidates.push({ exports: viaRequire, source: "optional_require", label: "require('axios')" });
  } catch { /* ignore */ }

  for (const c of candidates) {
    const { proto, getAdapter, defaultAdapter } = extractAxiosParts(c.exports);
    if (!proto) {
      report.skipped.push(`${c.label}: no Axios class with prototype._request`);
      continue;
    }
    if (typeof getAdapter !== "function") {
      report.skipped.push(`${c.label}: axios.getAdapter unavailable (cannot build per-request adapter trampoline)`);
      continue;
    }
    const r = patchPrototype(
      proto,
      getAdapter as (a: unknown, c: unknown) => unknown,
      defaultAdapter,
      bridge,
    );
    if (r === "unsupported") report.skipped.push(`${c.label}: _request not patchable`);
    else {
      report.instrumented += r === "patched" ? 1 : 0;
      if (!report.discovery.includes(c.source)) report.discovery.push(c.source);
    }
  }
  (globalThis as AnyRecord).__tv_axios_callsite_report__ = report;
  return report;
}

/**
 * Installs instrumentation while Runtime Agent networking is active. Installation is idempotent and
 * retried a few times because the
 * application may initialise Axios after the agent.
 */
export function setupAxiosCallSiteInstrumentation(
  bridge: TreeViewerBridge,
  optionalRequire?: (name: string) => unknown,
): void {
  let retryTimers = 0;
  const install = () => {
    installAxiosCallSiteInstrumentation(bridge, { optionalRequire });
  };
  const installWithRetries = () => {
    install();
    if (retryTimers > 0 || typeof setTimeout !== "function") return;
    for (const delay of [250, 1500, 5000]) {
      retryTimers++;
      setTimeout(install, delay);
    }
  };
  installWithRetries();
}
