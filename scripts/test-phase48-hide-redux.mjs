#!/usr/bin/env node
/**
 * CodeTraxis — Phase 4.8: Temporarily Hide Redux from Debug Panel Verification Suite
 *
 * Tests:
 * - Client parseDebugMessage legacy & batch suppression of redux.action, redux.state_diff, redux.snapshot
 * - Mixed batch retention ordering: [Console A, Redux B, Network C, Redux D, Console E] -> A -> C -> E
 * - Retention capacity: >500 mixed events do NOT let ignored Redux events evict supported Console/Network events
 * - Legacy individual Redux WS frames ignored without disrupting subsequent Console & Network events
 * - DebugPanel JSDOM UI: Redux filter button/count absent, standalone redux.* hidden under All/Console/Network/Search,
 *   empty states & network methods intact, Console & Network rendering/expansion unchanged.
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
global.Event = dom.window.Event;
global.IS_REACT_ACT_ENVIRONMENT = true;
global.window.open = () => null;

const clientModules = path.resolve(__dirname, "../client/node_modules");
const React = require(path.join(clientModules, "react"));
const ReactDOMClient = require(path.join(clientModules, "react-dom/client"));
const { configureStore } = require(path.join(clientModules, "@reduxjs/toolkit"));
const { Provider } = require(path.join(clientModules, "react-redux"));
const { act } = React;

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
      "client/src/redux/debugSlice/DebugSlice.ts",
      "client/src/hooks/useDebugSocket.ts",
    ],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out-p48-test",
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
    if (id === "axios") {
      const inst = { get: async () => ({ data: {} }), interceptors: { request: { use: () => {} }, response: { use: () => {} } } };
      return { default: { create: () => inst }, create: () => inst };
    }
    if (id.startsWith("@reduxjs/toolkit") || id === "react-redux") {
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
    sliceMod: getExport("DebugSlice"),
    debugReducer: getExport("DebugSlice").default,
    parseDebugMessage: getExport("useDebugSocket").parseDebugMessage,
  };
}

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function main() {
  console.log("=== Phase 4.8 Hide Redux From Debug Panel Verification Suite ===");
  const { DebugPanel, sliceMod, debugReducer, parseDebugMessage } = await buildModules();
  const {
    addEvent,
    addEventsBatch,
    clearEvents,
    selectAllEvents,
    selectFilteredEvents,
    selectFilterCounts,
    selectAvailableNetworkMethods,
  } = sliceMod;

  // 1. Legacy parser behavior
  console.log("\n--- 1. Legacy & Batch Parser Suppression ---");
  const legAct = parseDebugMessage(JSON.stringify({ id: "r1", type: "redux.action", actionType: "INC", timestamp: 1 }));
  const legDiff = parseDebugMessage(JSON.stringify({ id: "r2", type: "redux.state_diff", timestamp: 2 }));
  const legSnap = parseDebugMessage(JSON.stringify({ id: "r3", type: "redux.snapshot", timestamp: 3 }));
  const legCon = parseDebugMessage(JSON.stringify({ id: "c1", type: "console", level: "log", args: ["ok"], timestamp: 4 }));
  const legNet = parseDebugMessage(JSON.stringify({ id: "n1", type: "network", transport: "fetch", method: "GET", url: "/ok", state: "success", timestamp: 5 }));

  check(legAct.kind === "ignored", "Legacy redux.action returns ignored");
  check(legDiff.kind === "ignored", "Legacy redux.state_diff returns ignored");
  check(legSnap.kind === "ignored", "Legacy redux.snapshot returns ignored");
  check(legCon.kind === "legacy" && legCon.event.id === "c1", "Subsequent legacy console event parses cleanly");
  check(legNet.kind === "legacy" && legNet.event.id === "n1", "Subsequent legacy network event parses cleanly");

  const mixedBatchMsg = parseDebugMessage(JSON.stringify({
    kind: "event_batch",
    protocolVersion: 2,
    events: [
      { id: "A", type: "console", level: "log", args: ["Console A"], timestamp: 1 },
      { id: "B", type: "redux.action", actionType: "MOD/ACT_B", timestamp: 2 },
      { id: "C", type: "network", transport: "fetch", method: "POST", url: "https://api.test/c", state: "success", timestamp: 3 },
      { id: "D", type: "redux.state_diff", changedSlices: ["cart"], timestamp: 4 },
      { id: "E", type: "console", level: "info", args: ["Console E"], timestamp: 5 },
    ],
  }));
  check(
    mixedBatchMsg.kind === "batch" &&
      JSON.stringify(mixedBatchMsg.events.map((e) => e.id)) === JSON.stringify(["A", "C", "E"]),
    "Mixed batch parser keeps A, C, E in exact order and skips B, D",
    JSON.stringify(mixedBatchMsg.events?.map((e) => e.id))
  );

  // 2. Reducer & Retention Capacity
  console.log("\n--- 2. Reducer Suppression & 500-Event Retention Capacity ---");
  let state = debugReducer(undefined, { type: "@@init" });
  state = debugReducer(state, addEvent({ id: "r-act", type: "redux.action", actionType: "A", timestamp: 1 }));
  state = debugReducer(state, addEvent({ id: "r-diff", type: "redux.state_diff", timestamp: 2 }));
  state = debugReducer(state, addEvent({ id: "r-snap", type: "redux.snapshot", timestamp: 3 }));
  check(state.events.length === 0, "Standalone redux.action/state_diff/snapshot ignored by addEvent");

  state = debugReducer(
    state,
    addEventsBatch([
      { id: "A", type: "console", level: "log", args: ["Console A"], timestamp: 1 },
      { id: "B", type: "redux.action", actionType: "MOD/ACT_B", timestamp: 2 },
      { id: "C", type: "network", transport: "fetch", method: "POST", url: "https://api.test/c", state: "success", timestamp: 3 },
      { id: "D", type: "redux.state_diff", changedSlices: ["cart"], timestamp: 4 },
      { id: "E", type: "console", level: "info", args: ["Console E"], timestamp: 5 },
    ])
  );
  // Newest-first in Redux slice: chronological A -> C -> E corresponds to [E, C, A]
  check(
    JSON.stringify(state.events.map((e) => e.id)) === JSON.stringify(["E", "C", "A"]),
    "Mixed batch retained only A, C, E (chronological order A -> C -> E preserved)"
  );

  // Retention test: send 500 supported events mixed with 350 Redux events (850 total mixed)
  state = debugReducer(state, clearEvents());
  const mixed850 = [];
  for (let i = 0; i < 500; i++) {
    mixed850.push({
      id: `sup-${i}`,
      type: i % 5 === 0 ? "network" : "console",
      ...(i % 5 === 0
        ? { transport: "fetch", method: "GET", url: `https://api.test/${i}`, state: "success", status: 200 }
        : { level: "log", args: [`msg-${i}`] }),
      timestamp: 1000 + i,
    });
    if (i < 350) {
      mixed850.push({
        id: `rdx-noise-${i}`,
        type: i % 3 === 0 ? "redux.action" : i % 3 === 1 ? "redux.state_diff" : "redux.snapshot",
        actionType: `NOISE/${i}`,
        timestamp: 1000 + i,
      });
    }
  }
  state = debugReducer(state, addEventsBatch(mixed850));
  const countsAfterMixed = selectFilterCounts({ debugReducer: state });
  const methodsAfterMixed = selectAvailableNetworkMethods({ debugReducer: state });
  check(
    state.events.length === 500 &&
      state.events.every((e) => e.id.startsWith("sup-")) &&
      state.events[state.events.length - 1].id === "sup-0" &&
      countsAfterMixed.all === 500 &&
      countsAfterMixed.console === 400 &&
      countsAfterMixed.network === 100 &&
      countsAfterMixed.redux === undefined &&
      JSON.stringify(methodsAfterMixed) === JSON.stringify(["GET"]),
    "350 Redux events inside 850 mixed stream do not consume MAX_EVENTS=500 capacity or evict supported events",
    JSON.stringify(countsAfterMixed)
  );

  // 3. Rendered UI checks in JSDOM
  console.log("\n--- 3. Rendered Debug Panel UI Checks ---");
  const store = configureStore({ reducer: { debugReducer } });
  const container = document.getElementById("root");
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(React.createElement(Provider, { store }, React.createElement(DebugPanel)));
  });
  await flushUi();

  // Feed standalone redux.* events while empty -> must keep empty state
  await act(async () => {
    store.dispatch(addEvent({ id: "solo-1", type: "redux.action", actionType: "SOLO/TEST", timestamp: 1 }));
    store.dispatch(addEvent({ id: "solo-2", type: "redux.state_diff", summary: "Solo Diff", timestamp: 2 }));
    store.dispatch(addEvent({ id: "solo-3", type: "redux.snapshot", summary: "Solo Snap", timestamp: 3 }));
  });
  await flushUi();
  check(
    container.querySelectorAll("[data-event-id]").length === 0 &&
      container.textContent.includes("No Activity"),
    "Standalone redux.* events leave timeline in clean EmptyState"
  );

  // Feed mixed batch into live UI
  await act(async () => {
    store.dispatch(
      addEventsBatch([
        { id: "A", type: "console", level: "log", args: ["Console A"], timestamp: 10 },
        { id: "B", type: "redux.action", actionType: "HIDDEN/ACTION_B", payload: { secretKey: "needle-b" }, timestamp: 20 },
        { id: "C", type: "network", transport: "fetch", method: "POST", url: "https://api.test/c", state: "success", status: 201, timestamp: 30 },
        { id: "D", type: "redux.state_diff", actionType: "HIDDEN/DIFF_D", changedSlices: ["sliceD"], timestamp: 40 },
        { id: "E", type: "console", level: "info", args: ["Console E"], timestamp: 50 },
      ])
    );
  });
  await flushUi();

  const buttons = Array.from(container.querySelectorAll("button")).map((b) => b.textContent.trim());
  const renderedIds = Array.from(container.querySelectorAll("[data-event-id]")).map((el) =>
    el.getAttribute("data-event-id")
  );
  check(!buttons.some((b) => /redux/i.test(b)), "Redux filter button & count absent from UI", JSON.stringify(buttons));
  check(
    JSON.stringify(renderedIds) === JSON.stringify(["E", "C", "A"]) &&
      !container.textContent.includes("REDUX") &&
      !container.textContent.includes("HIDDEN/ACTION_B"),
    "Only Console A, Network C, Console E rendered in order",
    JSON.stringify(renderedIds)
  );
  check(
    buttons.some((b) => /^All\s*3$/.test(b)) &&
      buttons.some((b) => /^Network\s*1$/.test(b)) &&
      buttons.some((b) => /^Console\s*2$/.test(b)),
    "Visible filter counts match only supported events (All 3, Network 1, Console 2)"
  );

  // Search excludes hidden Redux events & payloads
  const input = container.querySelector('input[placeholder="Поиск..."]');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "HIDDEN");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flushUi();
  check(container.querySelectorAll("[data-event-id]").length === 0, "Search for HIDDEN returns 0 events");

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "Console");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flushUi();
  const consoleSearchIds = Array.from(container.querySelectorAll("[data-event-id]")).map((el) =>
    el.getAttribute("data-event-id")
  );
  check(
    JSON.stringify(consoleSearchIds) === JSON.stringify(["E", "A"]),
    "Search for Console returns supported Console E, A",
    JSON.stringify(consoleSearchIds)
  );

  await act(async () => {
    root.unmount();
  });

  console.log(`\nPhase 4.8 Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
