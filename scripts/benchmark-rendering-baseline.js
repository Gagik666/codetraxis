/**
 * CodeTraxis — Phase 4.4 Debug Panel Rendering Benchmark Suite
 *
 * Measures React Profiler render durations, component render counts,
 * mounted DOM node counts, filtering durations, and filter-count calculation
 * timings across the exact scenarios specified in Phase 4.4 Section 2.
 */

const path = require("path");
const { JSDOM } = require("jsdom");
const esbuild = require("esbuild");

const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
global.navigator = dom.window.navigator;
global.IS_REACT_ACT_ENVIRONMENT = true;
global.window.open = () => null;

const clientModules = path.resolve(__dirname, "../client/node_modules");
const React = require(path.join(clientModules, "react"));
const ReactDOMClient = require(path.join(clientModules, "react-dom/client"));
const { configureStore } = require(path.join(clientModules, "@reduxjs/toolkit"));
const { Provider } = require(path.join(clientModules, "react-redux"));
const { act } = React;

const mockPlugin = {
  name: "mocks",
  setup(build) {
    build.onResolve({ filter: /\.css$/ }, () => ({ path: "css", namespace: "mock-css" }));
    build.onLoad({ filter: /.*/, namespace: "mock-css" }, () => ({
      contents: "module.exports = new Proxy({}, { get: (t, p) => String(p) });",
      loader: "js",
    }));
    build.onResolve({ filter: /^@uiw\/react-json-view/ }, () => ({ path: "rjv", namespace: "mock-rjv" }));
    build.onLoad({ filter: /.*/, namespace: "mock-rjv" }, () => ({
      contents: `
        const React = require("react");
        const JV = ({value}) => React.createElement("div", { className: "json-view" }, JSON.stringify(value));
        JV.String = () => null;
        module.exports = JV;
        module.exports.darkTheme = {};
      `,
      loader: "js",
    }));
  },
};

function generateEvent(id, type = "console", options = {}) {
  const ts = options.timestamp || Date.now();
  if (type === "console") {
    return {
      id: `ev_console_${id}`,
      type: "console",
      level: options.level || "log",
      args: options.args || [`Console log message number ${id}`, { key: `val_${id}`, count: id }],
      timestamp: ts,
    };
  }
  return {
    id: `ev_network_${id}`,
    type: "network",
    transport: "fetch",
    method: options.method || "GET",
    url: options.url || `https://api.example.com/items/${id}?filter=active`,
    status: options.status || 200,
    state: options.state || "success",
    duration: options.duration || 45.2,
    requestHeaders: { "Content-Type": "application/json" },
    responseHeaders: { "Content-Type": "application/json", "X-Server-Time": "23ms" },
    requestBody: options.requestBody || { query: `item_${id}` },
    responseBody: options.responseBody || { id, title: `Item ${id}`, status: "ok" },
    timestamp: ts,
  };
}

function generateEvents(count, mixed = true, largePayload = false) {
  const events = [];
  for (let i = 0; i < count; i++) {
    const isNetwork = mixed && i % 2 === 1;
    let extraArgs = null;
    let extraResp = null;
    if (largePayload) {
      const largeObj = {};
      for (let k = 0; k < 40; k++) {
        largeObj[`field_${k}`] = `payload_data_string_value_${k}_${"x".repeat(100)}`;
      }
      extraArgs = ["Heavy payload", largeObj];
      extraResp = largeObj;
    }
    events.push(
      generateEvent(i, isNetwork ? "network" : "console", {
        args: extraArgs,
        responseBody: extraResp,
        timestamp: Date.now() + i * 10,
      })
    );
  }
  return events;
}

async function buildModules() {
  const res = await esbuild.build({
    entryPoints: [
      "client/src/components/home/debugPanel/DebugPanel.tsx",
      "client/src/redux/debugSlice/DebugSlice.ts",
      "client/src/components/home/debugPanel/utils/filters.ts",
    ],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out-bench",
    write: false,
    plugins: [mockPlugin],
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
      "@monaco-editor/react",
      "@babel/standalone",
    ],
  });

  const customRequire = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime" || id === "react/jsx-dev-runtime") {
      return require(path.join(clientModules, id));
    }
    if (id === "react-dom/client") return ReactDOMClient;
    if (id.startsWith("@reduxjs/toolkit") || id === "react-redux") {
      return require(path.join(clientModules, id));
    }
    return require(id);
  };

  const getExport = (filename) => {
    const file = res.outputFiles.find((f) => f.path.includes(filename));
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

  const sliceExports = getExport("DebugSlice");
  const panelExports = getExport("DebugPanel");
  const filterExports = getExport("filters");

  return {
    DebugPanel: panelExports.DebugPanel,
    debugReducer: sliceExports.default,
    sliceActions: sliceExports,
    filterUtils: filterExports,
  };
}

async function runBenchmarkSuite() {
  console.log("================================================================================");
  console.log("     CODETRAXIS — PHASE 4.4 DEBUG PANEL RENDERING BENCHMARK SUITE");
  console.log("================================================================================\n");

  const { DebugPanel, debugReducer, sliceActions, filterUtils } = await buildModules();
  const {
    addEvent,
    addEventsBatch,
    setFilter,
    recordStreamGap,
    acknowledgeStreamGap,
    setDisconnectReason,
  } = sliceActions;

  const results = {};

  async function createHarness(initialEvents = []) {
    const store = configureStore({
      reducer: { debugReducer },
    });

    if (initialEvents.length > 0) {
      store.dispatch(addEventsBatch(initialEvents));
    }

    const profilerEntries = [];
    const onRender = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
      profilerEntries.push({
        phase,
        actualDuration,
        baseDuration,
        commitTime,
      });
    };

    const container = dom.window.document.getElementById("root");
    container.innerHTML = "";
    const root = ReactDOMClient.createRoot(container);

    let mountDuration = 0;
    await act(async () => {
      const t0 = performance.now();
      root.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(
            React.Profiler,
            { id: "DebugPanel", onRender },
            React.createElement(DebugPanel)
          )
        )
      );
      mountDuration = performance.now() - t0;
    });

    const getTimelineItemCount = () =>
      container.querySelectorAll(".item").length;

    return {
      store,
      root,
      container,
      profilerEntries,
      getTimelineItemCount,
      mountDuration,
      cleanup: async () => {
        await act(async () => {
          root.unmount();
        });
        container.innerHTML = "";
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. Initial Mount Scenarios: 50, 250, 500 events
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("Scenario 1: Initial Mount with 50, 250, 500 events...");
  for (const count of [50, 250, 500]) {
    const events = generateEvents(count, true);
    const h = await createHarness(events);
    const entry = h.profilerEntries[0] || { actualDuration: h.mountDuration };
    results[`mount_${count}`] = {
      eventCount: count,
      renderDurationMs: entry.actualDuration,
      mountedItems: h.getTimelineItemCount(),
      renderCount: h.profilerEntries.length,
    };
    console.log(
      `  - Mount ${count} events: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. Insert 1 event into 500 existing events
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 2: Insert 1 event into 500 existing events...");
  {
    const events = generateEvents(500, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const singleEvent = generateEvent(9999, "console");
    await act(async () => {
      h.store.dispatch(addEvent(singleEvent));
    });

    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["insert_1_event"] = {
      renderDurationMs: entry.actualDuration,
      renderCount: h.profilerEntries.length,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Insert 1 event: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. Insert a batch of 50 events into 450 existing events
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 3: Insert batch of 50 events into 450 existing events...");
  {
    const initialEvents = generateEvents(450, true);
    const h = await createHarness(initialEvents);
    h.profilerEntries.length = 0;

    const batch = generateEvents(50, true);
    await act(async () => {
      h.store.dispatch(addEventsBatch(batch));
    });

    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["insert_batch_50"] = {
      renderDurationMs: entry.actualDuration,
      renderCount: h.profilerEntries.length,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Batch 50 events: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. Network pending-to-success update
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 4: Network pending-to-success update...");
  {
    const events = generateEvents(499, true);
    const pendingNet = {
      id: "net_lifecycle_test",
      type: "network",
      transport: "fetch",
      method: "POST",
      url: "https://api.example.com/checkout",
      state: "pending",
      timestamp: Date.now(),
    };
    events.unshift(pendingNet);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const successNet = {
      ...pendingNet,
      state: "success",
      status: 200,
      duration: 125,
      responseBody: { orderId: 88291, status: "confirmed" },
    };

    await act(async () => {
      h.store.dispatch(addEvent(successNet));
    });

    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["network_pending_to_success"] = {
      renderDurationMs: entry.actualDuration,
      renderCount: h.profilerEntries.length,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Net update: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 5. Batch of 50 updates to existing events
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 5: Batch of 50 updates to existing events...");
  {
    const events = generateEvents(500, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const updates = events.slice(0, 50).map((e) => ({
      ...e,
      status: 204,
      duration: 99,
    }));

    await act(async () => {
      h.store.dispatch(addEventsBatch(updates));
    });

    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["batch_50_updates"] = {
      renderDurationMs: entry.actualDuration,
      renderCount: h.profilerEntries.length,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Batch 50 updates: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 6. Filter Switching: All -> Console -> Network
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 6: Filter Switching (All -> Console -> Network)...");
  {
    const events = generateEvents(500, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    // Switch to Console
    await act(async () => {
      h.store.dispatch(setFilter("console"));
    });
    const consoleEntry = h.profilerEntries[h.profilerEntries.length - 1];

    // Switch to Network
    await act(async () => {
      h.store.dispatch(setFilter("network"));
    });
    const networkEntry = h.profilerEntries[h.profilerEntries.length - 1];

    results["filter_switch_console"] = {
      renderDurationMs: consoleEntry.actualDuration,
      mountedItems: h.getTimelineItemCount(),
    };
    results["filter_switch_network"] = {
      renderDurationMs: networkEntry.actualDuration,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Switch to Console: ${consoleEntry.actualDuration.toFixed(2)} ms, mounted: ${h.getTimelineItemCount()}`
    );
    console.log(
      `  - Switch to Network: ${networkEntry.actualDuration.toFixed(2)} ms, mounted: ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 7. Expand and Collapse an event
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 7: Expand and Collapse an event...");
  {
    const events = generateEvents(500, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const firstItemHeader = h.container.querySelector(".itemHeader");
    if (firstItemHeader) {
      await act(async () => {
        firstItemHeader.click();
      });
      const expandEntry = h.profilerEntries[0] || { actualDuration: 0 };
      console.log(`  - Expand item: ${expandEntry.actualDuration.toFixed(2)} ms`);

      await act(async () => {
        firstItemHeader.click();
      });
      const collapseEntry = h.profilerEntries[1] || { actualDuration: 0 };
      console.log(`  - Collapse item: ${collapseEntry.actualDuration.toFixed(2)} ms`);

      results["expand_item"] = { renderDurationMs: expandEntry.actualDuration };
      results["collapse_item"] = { renderDurationMs: collapseEntry.actualDuration };
    }
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 8. Large JSON Payload Previews
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 8: 500 events with large payload previews...");
  {
    const events = generateEvents(500, true, true);
    const h = await createHarness(events);
    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["mount_500_large_payload"] = {
      renderDurationMs: entry.actualDuration,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Mount 500 large payloads: actualDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 9. Stream-Gap Banner Show and Acknowledge
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 9: Stream-gap banner show & acknowledge...");
  {
    const events = generateEvents(500, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    await act(async () => {
      h.store.dispatch(
        recordStreamGap({
          droppedEvents: 150,
          droppedBytes: 32000,
          droppedFrames: 15,
          timestamp: Date.now(),
        })
      );
    });
    const showEntry = h.profilerEntries[0] || { actualDuration: 0 };

    await act(async () => {
      h.store.dispatch(acknowledgeStreamGap());
    });
    const ackEntry = h.profilerEntries[1] || { actualDuration: 0 };

    results["stream_gap_show"] = { renderDurationMs: showEntry.actualDuration };
    results["stream_gap_ack"] = { renderDurationMs: ackEntry.actualDuration };
    console.log(`  - Show stream gap: ${showEntry.actualDuration.toFixed(2)} ms`);
    console.log(`  - Acknowledge stream gap: ${ackEntry.actualDuration.toFixed(2)} ms`);
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 10. Continuous Updates at 50 events/sec (10 batches of 5 events)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 10: Continuous updates at 50 events/second (simulated 10 ticks)...");
  {
    const events = generateEvents(450, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const durations = [];
    for (let tick = 0; tick < 10; tick++) {
      const miniBatch = generateEvents(5, true);
      await act(async () => {
        h.store.dispatch(addEventsBatch(miniBatch));
      });
      durations.push(h.profilerEntries[h.profilerEntries.length - 1].actualDuration);
    }
    const avg50 = durations.reduce((a, b) => a + b, 0) / durations.length;
    results["continuous_50_eps"] = {
      avgRenderDurationMs: avg50,
      p95: durations.sort((a, b) => a - b)[Math.floor(durations.length * 0.95)],
    };
    console.log(`  - 50 events/sec tick average: ${avg50.toFixed(2)} ms`);
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 11. Continuous Updates at 300 events/sec (10 batches of 30 events)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 11: Continuous updates at 300 events/second (simulated 10 ticks)...");
  {
    const events = generateEvents(450, true);
    const h = await createHarness(events);
    h.profilerEntries.length = 0;

    const durations = [];
    for (let tick = 0; tick < 10; tick++) {
      const miniBatch = generateEvents(30, true);
      await act(async () => {
        h.store.dispatch(addEventsBatch(miniBatch));
      });
      durations.push(h.profilerEntries[h.profilerEntries.length - 1].actualDuration);
    }
    const avg300 = durations.reduce((a, b) => a + b, 0) / durations.length;
    results["continuous_300_eps"] = {
      avgRenderDurationMs: avg300,
      p95: durations.sort((a, b) => a - b)[Math.floor(durations.length * 0.95)],
    };
    console.log(`  - 300 events/sec tick average: ${avg300.toFixed(2)} ms`);
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 12. Burst of 1,000 incoming events (retained up to 500)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 12: Burst of 1,000 incoming events...");
  {
    const h = await createHarness([]);
    h.profilerEntries.length = 0;

    const burst = generateEvents(1000, true);
    const t0 = performance.now();
    await act(async () => {
      h.store.dispatch(addEventsBatch(burst));
    });
    const burstDuration = performance.now() - t0;
    const entry = h.profilerEntries[0] || { actualDuration: 0 };
    results["burst_1000_events"] = {
      renderDurationMs: entry.actualDuration,
      totalDispatchDurationMs: burstDuration,
      mountedItems: h.getTimelineItemCount(),
    };
    console.log(
      `  - Burst 1,000 events: renderDuration = ${entry.actualDuration.toFixed(2)} ms, mounted items = ${h.getTimelineItemCount()}`
    );
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 13. Isolated Filtering & Count Computation Duration Benchmark
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\nScenario 13: Isolated Filtering and Count Computation Benchmarks...");
  {
    const testEvents = generateEvents(500, true);
    const { applyFilter, getFilterCount } = filterUtils;

    // Time getFilterCount for All, Network, Console (current implementation)
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      getFilterCount(testEvents, "all");
      getFilterCount(testEvents, "network");
      getFilterCount(testEvents, "console");
    }
    const filterCountTotalMs = performance.now() - t0;
    const filterCountPerRenderMs = filterCountTotalMs / 1000;

    // Time applyFilter for active filter
    const t1 = performance.now();
    for (let i = 0; i < 1000; i++) {
      applyFilter(testEvents, "all");
    }
    const applyFilterTotalMs = performance.now() - t1;
    const applyFilterPerRenderMs = applyFilterTotalMs / 1000;

    results["filter_metrics"] = {
      filterCountPerRenderMs,
      applyFilterPerRenderMs,
    };
    console.log(`  - 3-filter count scans: ${filterCountPerRenderMs.toFixed(3)} ms per render`);
    console.log(`  - active filter scan: ${applyFilterPerRenderMs.toFixed(3)} ms per render`);
  }

  console.log("\n================================================================================");
  console.log("                           BASELINE BENCHMARK SUMMARY                           ");
  console.log("================================================================================");
  console.log(JSON.stringify(results, null, 2));

  return results;
}

runBenchmarkSuite().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
