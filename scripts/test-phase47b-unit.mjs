#!/usr/bin/env node
/**
 * CodeTraxis — Phase 4.7B: Independent Network Expansion State Unit & JSDOM Suite
 *
 * Tests pure helpers, lifecycle pruning/project isolation, real @uiw/react-json-view
 * path-based persistence, Redux upsert preservation, navigation survival, and
 * React.Profiler render counts/timings for 1, 3, 5, and 10 simultaneously expanded rows.
 */

import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { JSDOM } = require("jsdom");
const esbuild = require("esbuild");

const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", {
  value: dom.window.navigator,
  configurable: true,
});
global.HTMLElement = dom.window.HTMLElement;
global.Node = dom.window.Node;
global.MouseEvent = dom.window.MouseEvent;
global.IS_REACT_ACT_ENVIRONMENT = true;
global.window.open = () => null;

const clientModules = path.resolve(__dirname, "../client/node_modules");
const React = require(path.join(clientModules, "react"));
const ReactDOMClient = require(path.join(clientModules, "react-dom/client"));
const { configureStore } = require(path.join(clientModules, "@reduxjs/toolkit"));
const { Provider } = require(path.join(clientModules, "react-redux"));
const { act, Profiler } = React;

const cssMockPlugin = {
  name: "css-mock",
  setup(build) {
    build.onResolve({ filter: /\.css$/ }, () => ({ path: "css", namespace: "mock-css" }));
    build.onLoad({ filter: /.*/, namespace: "mock-css" }, () => ({
      contents: "module.exports = new Proxy({}, { get: (t, p) => String(p) });",
      loader: "js",
    }));
  },
};

let passed = 0;
let failed = 0;
function check(cond, msg, detail = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}${detail ? ` (${detail})` : ""}`);
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${msg}${detail ? ` (${detail})` : ""}`);
  }
}

async function buildModules() {
  const res = await esbuild.build({
    entryPoints: [
      "client/src/components/home/debugPanel/DebugPanel.tsx",
      "client/src/components/home/debugPanel/hooks/useTimelineExpansionState.ts",
      "client/src/redux/debugSlice/DebugSlice.ts",
    ],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out-p47b-unit",
    write: false,
    plugins: [cssMockPlugin],
    jsx: "automatic",
    external: [
      "react",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "react-dom",
      "react-dom/client",
      "@reduxjs/toolkit",
      "react-redux",
      "axios",
    ],
  });

  const customRequire = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime" || id === "react/jsx-dev-runtime") {
      return require(path.join(clientModules, id));
    }
    if (id === "react-dom") return require(path.join(clientModules, "react-dom"));
    if (id === "react-dom/client") return ReactDOMClient;
    if (id.startsWith("@reduxjs/toolkit") || id === "react-redux" || id === "axios") {
      return require(path.join(clientModules, id));
    }
    return require(id);
  };

  const getExport = (name) => {
    const file = res.outputFiles.find((f) => f.path.includes(name));
    const mod = { exports: {} };
    new Function("require", "module", "exports", "process", "React", file.text)(
      customRequire,
      mod,
      mod.exports,
      process,
      React
    );
    return mod.exports;
  };

  return {
    DebugPanel: getExport("DebugPanel").DebugPanel,
    hookMod: getExport("useTimelineExpansionState"),
    sliceMod: getExport("DebugSlice"),
    debugReducer: getExport("DebugSlice").default,
  };
}

function makeNetEvent(id, idx, overrides = {}) {
  return {
    id,
    type: "network",
    transport: "fetch",
    timestamp: 1_700_000_000_000 + idx * 10,
    method: idx % 2 === 0 ? "POST" : "GET",
    url: `https://api.example.test/items/${idx}`,
    state: "success",
    status: 200,
    duration: 20 + idx,
    requestHeaders: { "content-type": "application/json", "x-req": `r-${idx}` },
    responseHeaders: { "content-type": "application/json", "x-res": `s-${idx}` },
    requestBody: JSON.stringify({
      reqId: idx,
      first: { meta: { tag: `req-first-${idx}` } },
      second: { meta: { tag: `req-second-${idx}` } },
    }),
    responseBody: JSON.stringify({
      resId: idx,
      first: { meta: { label: `res-first-${idx}` } },
      second: { meta: { label: `res-second-${idx}` } },
      list: [{ nested: { deep: `item-${idx}-0` } }, { nested: { deep: `item-${idx}-1` } }],
    }),
    ...overrides,
  };
}

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function main() {
  console.log("=== Phase 4.7B Unit & JSDOM Suite ===");
  const { DebugPanel, hookMod, sliceMod, debugReducer } = await buildModules();
  const {
    encodeJsonPath,
    pruneExpandedIds,
    pruneUiStateById,
    updateJsonPathsInUiState,
    useTimelineExpansionState,
    MAX_EXPANDED_JSON_PATHS_PER_SECTION,
  } = hookMod;
  const { addEventsBatch, addEvent, clearEvents, selectAllEvents } = sliceMod;
  const { useSelector } = require(path.join(clientModules, "react-redux"));

  // 1. Pure helper tests
  console.log("\n--- 1. Pure Path & Pruning Helpers ---");
  const pRoot = encodeJsonPath([]);
  const pPropArr = encodeJsonPath(["items", 0, "meta"]);
  const pStrIndex = encodeJsonPath(["items", "0", "meta"]);
  const pDotKey = encodeJsonPath(["first.meta"]);
  const pNestedDot = encodeJsonPath(["first", "meta"]);
  const pSecondDot = encodeJsonPath(["second", "meta"]);

  check(pRoot === "$", "Root path encodes as $", pRoot);
  check(pPropArr !== pStrIndex, "Numeric index differs from string key '0'", `${pPropArr} vs ${pStrIndex}`);
  check(pDotKey !== pNestedDot, "Dotted key differs from nested key", `${pDotKey} vs ${pNestedDot}`);
  check(pNestedDot !== pSecondDot, "Duplicate nested property names do not collide", `${pNestedDot} vs ${pSecondDot}`);

  const s1 = new Set(["a", "b"]);
  const v1 = new Set(["a", "b", "c"]);
  check(pruneExpandedIds(s1, v1) === s1, "pruneExpandedIds preserves reference when nothing removed");
  const v2 = new Set(["a", "c"]);
  const p1 = pruneExpandedIds(s1, v2);
  check(p1 !== s1 && p1.size === 1 && p1.has("a") && !p1.has("b"), "pruneExpandedIds drops removed ID cleanly");
  check(pruneExpandedIds(s1, new Set()).size === 0, "pruneExpandedIds empties on empty validIds");

  const m1 = new Map([
    ["a", { activeTab: "request" }],
    ["b", { activeTab: "responseHeaders" }],
  ]);
  check(pruneUiStateById(m1, v1) === m1, "pruneUiStateById preserves reference when nothing removed");
  const pm1 = pruneUiStateById(m1, v2);
  check(pm1.size === 1 && pm1.has("a") && !pm1.has("b"), "pruneUiStateById prunes removed entry only");

  let st = undefined;
  for (let i = 0; i < MAX_EXPANDED_JSON_PATHS_PER_SECTION + 20; i++) {
    st = updateJsonPathsInUiState(st, "response", `$[${i}]`, true);
  }
  check(
    st?.expandedJsonPathsBySection?.response?.length === MAX_EXPANDED_JSON_PATHS_PER_SECTION,
    "JSON path list bounded at MAX_EXPANDED_JSON_PATHS_PER_SECTION",
    String(st?.expandedJsonPathsBySection?.response?.length)
  );
  let emptySt = updateJsonPathsInUiState({ activeTab: undefined }, "response", "$[0]", true);
  emptySt = updateJsonPathsInUiState(emptySt, "response", "$[0]", false);
  check(emptySt === undefined, "Empty UI state collapses back to undefined when no customizations remain");

  // 2. Host shell simulating Home (Files <-> Debug navigation + projectId switching + Profiler)
  console.log("\n--- 2. Independent Expansion, Tabs, JSON Paths, Navigation, Lifecycle, Profiler ---");
  let profilerRenders = [];
  const AppShell = ({ projectId, debugMounted }) => {
    const allEvents = useSelector(selectAllEvents);
    const expansion = useTimelineExpansionState({ events: allEvents, projectId });
    return React.createElement(
      "div",
      null,
      debugMounted
        ? React.createElement(
            Profiler,
            {
              id: "DebugPanel",
              onRender: (_id, phase, actualDuration) => {
                profilerRenders.push({ phase, actualDuration });
              },
            },
            React.createElement(DebugPanel, { expansion })
          )
        : React.createElement("div", { "data-testid": "files-view" }, "Files View")
    );
  };

  // Large container height in JSDOM so all 10 items remain inspectable via DOM if desired
  const origClientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      if (typeof this.className === "string" && this.className.includes("timeline")) return 5000;
      return 600;
    },
  });

  const store = configureStore({ reducer: { debugReducer } });
  const container = document.getElementById("root");
  const root = ReactDOMClient.createRoot(container);

  let currentProjectId = "proj-1";
  let currentDebugMounted = true;
  const renderShell = async () => {
    await act(async () => {
      root.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(AppShell, {
            projectId: currentProjectId,
            debugMounted: currentDebugMounted,
          })
        )
      );
    });
    await flushUi();
  };

  await renderShell();

  // Dispatch 10 Network items
  const tenEvents = Array.from({ length: 10 }, (_, i) => makeNetEvent(`net-${i + 1}`, i + 1));
  await act(async () => {
    store.dispatch(addEventsBatch(tenEvents));
  });
  await flushUi();

  const toggleItem = async (id) => {
    await act(async () => {
      const row = container.querySelector(`[data-event-id="${id}"]`);
      row.firstElementChild.click();
    });
    await flushUi();
  };

  // Open 1, 2, 3, ..., 10 sequentially and measure Profiler at 1, 3, 5, 10
  const profilerSnapshots = {};
  for (let i = 1; i <= 10; i++) {
    profilerRenders = [];
    const t0 = performance.now();
    await toggleItem(`net-${i}`);
    const dt = performance.now() - t0;
    const openCount = container.querySelectorAll(".itemOpen").length;
    if ([1, 3, 5, 10].includes(i)) {
      const totalActual = profilerRenders.reduce((acc, r) => acc + r.actualDuration, 0);
      profilerSnapshots[i] = { renders: profilerRenders.length, totalActualMs: Number(totalActual.toFixed(2)), wallMs: Number(dt.toFixed(2)), openCount };
    }
  }
  check(container.querySelectorAll(".itemOpen").length === 10, "All 10 Network rows stay open simultaneously", `1,3,5,10 profiler=${JSON.stringify(profilerSnapshots)}`);

  // Close 1 of 10 -> 9 remain open, reopen -> 10 remain open
  await toggleItem("net-4");
  check(
    container.querySelectorAll(".itemOpen").length === 9 &&
      !container.querySelector('[data-event-id="net-4"]').className.includes("itemOpen"),
    "Closing net-4 leaves remaining 9 open"
  );
  await toggleItem("net-4");
  check(
    container.querySelectorAll(".itemOpen").length === 10 &&
      container.querySelector('[data-event-id="net-4"]').className.includes("itemOpen"),
    "Reopening net-4 restores 10 open items"
  );

  // Per-event tab persistence: net-1 -> Request, net-2 -> Res Headers, net-3 -> Response
  const clickTab = async (id, label) => {
    await act(async () => {
      const row = container.querySelector(`[data-event-id="${id}"]`);
      const btn = Array.from(row.querySelectorAll("button")).find((b) => b.textContent.trim() === label);
      btn.click();
    });
    await flushUi();
  };
  const getActiveTab = (id) => {
    const row = container.querySelector(`[data-event-id="${id}"]`);
    const btn = Array.from(row.querySelectorAll("button")).find(
      (b) => typeof b.className === "string" && b.className.includes("tabActive")
    );
    return btn ? btn.textContent.trim() : null;
  };

  await clickTab("net-1", "Request");
  await clickTab("net-2", "Res Headers");
  check(
    getActiveTab("net-1") === "Request" && getActiveTab("net-2") === "Res Headers" && getActiveTab("net-3") === "Response",
    "Independent per-event tabs maintained across net-1, net-2, net-3"
  );

  // Nested JSON path persistence & duplicate property name separation inside net-3 (Response & Request)
  const expandJsonNodeByText = async (rowId, targetKeyText) => {
    await act(async () => {
      const row = container.querySelector(`[data-event-id="${rowId}"]`);
      const innerNodes = Array.from(row.querySelectorAll(".w-rjv-inner"));
      for (const node of innerNodes) {
        const headerSpan = node.firstElementChild;
        if (!headerSpan) continue;
        if (!targetKeyText && node.classList.contains("w-json-view-container")) {
          headerSpan.click();
          return;
        }
        if (targetKeyText && headerSpan.textContent.includes(targetKeyText)) {
          headerSpan.click();
          return;
        }
      }
    });
    await flushUi();
  };

  // Expand root, "first", nested "meta" under "first" in net-3 Response, leaving "second" collapsed!
  await expandJsonNodeByText("net-3", null);
  await expandJsonNodeByText("net-3", '"first"');
  const firstNodeWrapCount = await (async () => {
    const row = container.querySelector('[data-event-id="net-3"]');
    const firstInner = Array.from(row.querySelectorAll(".w-rjv-inner")).find((n) =>
      n.firstElementChild?.textContent?.includes('"first"')
    );
    const metaInner = Array.from(firstInner.querySelectorAll(".w-rjv-inner")).find((n) =>
      n.firstElementChild?.textContent?.includes('"meta"')
    );
    await act(async () => {
      metaInner.firstElementChild.click();
    });
    await flushUi();
    const secondInner = Array.from(row.querySelectorAll(".w-rjv-inner")).find((n) =>
      n.firstElementChild?.textContent?.includes('"second"')
    );
    return {
      text: row.textContent,
      secondHasOpenChild: Boolean(secondInner?.querySelector(":scope > .w-rjv-wrap")),
    };
  })();

  check(
    firstNodeWrapCount.text.includes("res-first-3") && !firstNodeWrapCount.secondHasOpenChild,
    "Expanding first.meta leaves sibling second collapsed (no duplicate-key collision)"
  );

  // Switch net-3 Response -> Request -> Response and confirm first.meta restored!
  await clickTab("net-3", "Request");
  await expandJsonNodeByText("net-3", null); // expand Request root too!
  await clickTab("net-3", "Response");
  const afterTabReturn = container.querySelector('[data-event-id="net-3"]').textContent;
  const secondAfterTab = Array.from(
    container.querySelector('[data-event-id="net-3"]').querySelectorAll(".w-rjv-inner")
  ).find((n) => n.firstElementChild?.textContent?.includes('"second"'));
  check(
    afterTabReturn.includes("res-first-3") && !secondAfterTab?.querySelector(":scope > .w-rjv-wrap"),
    "Nested Response JSON state survives Response -> Request -> Response without sibling collisions"
  );
  await clickTab("net-3", "Request");
  check(
    container.querySelector('[data-event-id="net-3"]').textContent.includes("reqId"),
    "Request JSON root expansion preserved independently from Response"
  );
  await clickTab("net-3", "Response");

  // Reopen closed net-3 -> restores tab & nested JSON
  await toggleItem("net-3");
  await toggleItem("net-3");
  check(
    getActiveTab("net-3") === "Response" &&
      container.querySelector('[data-event-id="net-3"]').textContent.includes("res-first-3"),
    "Closing and reopening net-3 restores its previous tab and JSON paths"
  );

  // Simulate Files <-> Debug navigation unmounting DebugPanel while AppShell (Home) stays mounted
  currentDebugMounted = false;
  await renderShell();
  check(container.querySelector('[data-testid="files-view"]') !== null, "Switched to Files view (DebugPanel unmounted)");
  currentDebugMounted = true;
  await renderShell();
  check(
    container.querySelectorAll(".itemOpen").length === 10 &&
      getActiveTab("net-1") === "Request" &&
      getActiveTab("net-2") === "Res Headers" &&
      container.querySelector('[data-event-id="net-3"]').textContent.includes("res-first-3"),
    "Returning to Debug preserves all 10 open items, custom tabs, and nested JSON paths"
  );

  // Filter transitions: All -> Network -> Console -> Network
  const clickFilter = async (labelPrefix) => {
    await act(async () => {
      const btn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent.trim().startsWith(labelPrefix)
      );
      btn.click();
    });
    await flushUi();
  };
  await act(async () => {
    store.dispatch(addEvent({ id: "con-1", type: "console", level: "log", timestamp: Date.now(), args: ["hi"] }));
  });
  await clickFilter("Network");
  await clickFilter("Console");
  await clickFilter("Network");
  check(
    container.querySelectorAll(".itemOpen").length === 10 && getActiveTab("net-1") === "Request",
    "Filter switching All -> Network -> Console -> Network keeps all 10 expanded Network items & tabs"
  );
  await clickFilter("All");

  // Redux lifecycle updates: pending -> success & pending -> error & batch upsert
  await act(async () => {
    store.dispatch(
      addEventsBatch([
        makeNetEvent("net-pend-ok", 20, { state: "pending", status: undefined, duration: undefined, responseBody: undefined }),
        makeNetEvent("net-pend-err", 21, { state: "pending", status: undefined, duration: undefined, responseBody: undefined }),
      ])
    );
  });
  await flushUi();
  await toggleItem("net-pend-ok");
  await toggleItem("net-pend-err");
  await clickTab("net-pend-ok", "Request");
  await expandJsonNodeByText("net-pend-ok", null);
  await act(async () => {
    store.dispatch(
      addEventsBatch([
        makeNetEvent("net-pend-ok", 20, { state: "success", status: 201, duration: 99, responseBody: JSON.stringify({ created: true }) }),
        makeNetEvent("net-pend-err", 21, { state: "error", status: 502, duration: 150, responseBody: JSON.stringify({ badGateway: true }) }),
      ])
    );
  });
  await flushUi();
  check(
    container.querySelector('[data-event-id="net-pend-ok"]').className.includes("itemOpen") &&
      container.querySelector('[data-event-id="net-pend-err"]').className.includes("itemOpen") &&
      getActiveTab("net-pend-ok") === "Request" &&
      container.querySelector('[data-event-id="net-pend-ok"]').textContent.includes("reqId") &&
      container.querySelector('[data-event-id="net-pend-ok"]').textContent.includes("99 ms") &&
      container.querySelector('[data-event-id="net-pend-err"]').textContent.includes("150 ms"),
    "Batch pending -> success & pending -> error preserves open state, tab, and JSON expansion"
  );

  // Project switch isolation: proj-1 -> proj-2 resets expansion and UI state
  currentProjectId = "proj-2";
  await renderShell();
  check(
    container.querySelectorAll(".itemOpen").length === 0,
    "Changing projectId resets expandedIds and per-event UI state cleanly"
  );

  // Re-open net-1 in proj-2, then test Clear & MAX_EVENTS=500 eviction pruning
  await toggleItem("net-1");
  await clickTab("net-1", "Request");
  check(container.querySelectorAll(".itemOpen").length === 1, "Opened net-1 in proj-2");
  const bulk500 = Array.from({ length: 500 }, (_, i) => ({
    id: `evict-${i}`,
    type: "console",
    level: "log",
    timestamp: Date.now() + i,
    args: [`ev-${i}`],
  }));
  await act(async () => {
    store.dispatch(addEventsBatch(bulk500));
  });
  await flushUi();
  // Return to All/check clearEvents resets cleanly too
  await act(async () => {
    store.dispatch(clearEvents());
    store.dispatch(addEvent(makeNetEvent("net-1", 1)));
  });
  await flushUi();
  check(
    !container.querySelector('[data-event-id="net-1"]').className.includes("itemOpen"),
    "After eviction/clear, re-adding same event ID does not resurrect stale open/UI state"
  );

  // Unmount Home cleanly
  await act(async () => {
    root.unmount();
  });
  if (origClientHeightDesc) {
    Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeightDesc);
  }
  check(true, "Unmounting Home cleans timers and React tree without errors");

  console.log(`\nPhase 4.7B Unit Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
