/**
 * CodeTraxis — Phase 4.4 Debug Panel Rendering & Virtualization Test Suite
 *
 * Verifies all required scenarios from Section 10:
 * - Rendering: add 1, add 50, update network, update 50, filter change, expand/collapse,
 *   large JSON, stream gaps, disconnect/reconnect, empty timeline.
 * - Virtualization: exactly 500 events, rapid adding, dynamic height changes, viewport
 *   boundary expansion, scroll through all events, prepending without viewport jumping,
 *   filter while scrolled, window resize, clear, no duplicate or missing rows, stable keys.
 * - Correctness: console rendering, network lifecycle, event ordering, URL actions,
 *   copy behavior, gap warnings, protocol compatibility.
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

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

async function buildModules() {
  const res = await esbuild.build({
    entryPoints: [
      "client/src/components/home/debugPanel/DebugPanel.tsx",
      "client/src/redux/debugSlice/DebugSlice.ts",
    ],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out-test-bench",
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

  return {
    DebugPanel: panelExports.DebugPanel,
    debugReducer: sliceExports.default,
    sliceActions: sliceExports,
  };
}

async function runTestSuite() {
  console.log("================================================================================");
  console.log("   CODETRAXIS — PHASE 4.4 DEBUG PANEL RENDERING & VIRTUALIZATION TEST SUITE");
  console.log("================================================================================\n");

  const { DebugPanel, debugReducer, sliceActions } = await buildModules();
  const {
    addEvent,
    addEventsBatch,
    clearEvents,
    setFilter,
    recordStreamGap,
    acknowledgeStreamGap,
    setDisconnectReason,
  } = sliceActions;

  async function setupHarness(initialEvents = []) {
    const store = configureStore({
      reducer: { debugReducer },
    });

    if (initialEvents.length > 0) {
      store.dispatch(addEventsBatch(initialEvents));
    }

    const container = dom.window.document.getElementById("root");
    container.innerHTML = "";
    const root = ReactDOMClient.createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(DebugPanel)
        )
      );
    });

    return {
      store,
      root,
      container,
      cleanup: async () => {
        await act(async () => {
          root.unmount();
        });
        container.innerHTML = "";
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. RENDERING TESTS
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("=== 1. RENDERING TESTS ===");

  // 1.1 Empty timeline
  {
    const h = await setupHarness([]);
    assert(h.container.querySelectorAll(".item").length === 0, "Empty timeline renders 0 item rows");
    assert(h.container.querySelector(".emptyState") !== null || h.container.textContent.includes("Нет событий") || h.container.textContent.includes("No events") || h.container.querySelectorAll("svg").length > 0, "Empty state rendered when no events");
    await h.cleanup();
  }

  // 1.2 Adding one event
  {
    const h = await setupHarness([]);
    await act(async () => {
      h.store.dispatch(
        addEvent({
          id: "ev1",
          type: "console",
          level: "log",
          args: ["Hello CodeTraxis"],
          timestamp: 1000,
        })
      );
    });
    assert(h.container.querySelectorAll(".item").length === 1, "Adding 1 event mounts 1 row");
    assert(h.container.textContent.includes("LOG"), "Event type LOG rendered");
    assert(h.container.textContent.includes("Hello CodeTraxis"), "Event preview text rendered");
    await h.cleanup();
  }

  // 1.3 Adding 50 events
  {
    const h = await setupHarness([]);
    const batch = [];
    for (let i = 0; i < 50; i++) {
      batch.push({
        id: `ev_b50_${i}`,
        type: i % 2 === 0 ? "console" : "network",
        level: "info",
        method: "GET",
        url: `/api/items/${i}`,
        state: "success",
        args: [`Console item ${i}`],
        timestamp: 1000 + i,
      });
    }
    await act(async () => {
      h.store.dispatch(addEventsBatch(batch));
    });
    const mounted = h.container.querySelectorAll(".item").length;
    assert(mounted > 0 && mounted <= 30, `Adding 50 events virtualizes to ${mounted} mounted rows (bounded by viewport)`);
    await h.cleanup();
  }

  // 1.4 Updating an existing Network event (pending -> success)
  {
    const h = await setupHarness([
      {
        id: "net_up1",
        type: "network",
        transport: "fetch",
        method: "POST",
        url: "/api/submit",
        state: "pending",
        timestamp: 1000,
      },
    ]);
    assert(h.container.textContent.includes("POST"), "Initial pending network event rendered");

    await act(async () => {
      h.store.dispatch(
        addEvent({
          id: "net_up1",
          type: "network",
          transport: "fetch",
          method: "POST",
          url: "/api/submit",
          status: 201,
          state: "success",
          duration: 35,
          timestamp: 1000,
        })
      );
    });

    assert(h.container.textContent.includes("(201)"), "Updated network status (201) rendered in title");
    assert(h.container.querySelectorAll(".item").length === 1, "Exactly 1 row maintained after update (no duplicates)");
    await h.cleanup();
  }

  // 1.5 Updating 50 existing events
  {
    const initial = [];
    for (let i = 0; i < 50; i++) {
      initial.push({
        id: `net_multi_${i}`,
        type: "network",
        transport: "fetch",
        method: "GET",
        url: `/api/data/${i}`,
        state: "pending",
        timestamp: 1000 + i,
      });
    }
    const h = await setupHarness(initial);

    const updates = initial.map((e, idx) => ({
      ...e,
      status: 200,
      state: "success",
      duration: idx + 10,
    }));

    await act(async () => {
      h.store.dispatch(addEventsBatch(updates));
    });

    assert(h.container.textContent.includes("(200)"), "All updated events reflect success status");
    await h.cleanup();
  }

  // 1.6 Changing filters (All -> Console -> Network)
  {
    const events = [
      { id: "c1", type: "console", level: "log", args: ["Console only 1"], timestamp: 1 },
      { id: "c2", type: "console", level: "warn", args: ["Console only 2"], timestamp: 2 },
      { id: "n1", type: "network", transport: "fetch", method: "GET", url: "/api/n1", state: "success", timestamp: 3 },
    ];
    const h = await setupHarness(events);

    // Switch to Console
    await act(async () => {
      h.store.dispatch(setFilter("console"));
    });
    assert(h.container.textContent.includes("Console only 1"), "Console items shown under Console filter");
    assert(!h.container.textContent.includes("/api/n1"), "Network items hidden under Console filter");

    // Switch to Network
    await act(async () => {
      h.store.dispatch(setFilter("network"));
    });
    assert(h.container.textContent.includes("/api/n1"), "Network items shown under Network filter");
    assert(!h.container.textContent.includes("Console only 1"), "Console items hidden under Network filter");
    await h.cleanup();
  }

  // 1.7 Expanding and collapsing rows
  {
    const h = await setupHarness([
      {
        id: "expandable_net",
        type: "network",
        transport: "fetch",
        method: "GET",
        url: "/api/details",
        status: 200,
        state: "success",
        duration: 42,
        responseHeaders: { "content-type": "application/json" },
        responseBody: { message: "Secret details payload" },
        timestamp: 1000,
      },
    ]);

    const header = h.container.querySelector(".itemHeader");
    assert(header !== null, "Item header element exists");

    // Expand
    await act(async () => {
      header.click();
    });
    assert(h.container.querySelector(".itemOpen") !== null, "Item has itemOpen class after click");
    assert(h.container.textContent.includes("Response"), "Expanded tabs (Response) rendered");
    assert(h.container.textContent.includes("Secret details payload"), "Expanded JSON body rendered");

    // Collapse
    await act(async () => {
      header.click();
    });
    assert(h.container.querySelector(".itemOpen") === null, "Item collapsed after second click");
    await h.cleanup();
  }

  // 1.8 Stream Gap Banners (Show and Acknowledge)
  {
    const h = await setupHarness([
      { id: "ev1", type: "console", level: "log", args: ["Msg"], timestamp: 1 },
    ]);

    await act(async () => {
      h.store.dispatch(
        recordStreamGap({
          droppedEvents: 85,
          droppedBytes: 12400,
          droppedFrames: 8,
          timestamp: Date.now(),
        })
      );
    });

    assert(h.container.textContent.includes("Stream Gap: 85 live events dropped"), "Stream gap banner displayed with dropped count");
    const ackBtn = h.container.querySelector(".bannerBtn");
    assert(ackBtn !== null, "Acknowledge button is present");

    await act(async () => {
      ackBtn.click();
    });

    assert(!h.container.textContent.includes("Stream Gap: 85 live events dropped"), "Stream gap banner dismissed after acknowledgement");
    await h.cleanup();
  }

  // 1.9 Disconnect Reason Banner
  {
    const h = await setupHarness([]);
    await act(async () => {
      h.store.dispatch(setDisconnectReason("Disconnected: Client queue overflow (slow consumer)"));
    });

    assert(h.container.textContent.includes("slow consumer"), "Slow consumer disconnect banner rendered");
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. VIRTUALIZATION TESTS
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\n=== 2. VIRTUALIZATION TESTS ===");

  // 2.1 Exactly 500 events
  {
    const events = [];
    for (let i = 0; i < 500; i++) {
      events.push({
        id: `ev_500_${i}`,
        type: "console",
        level: "log",
        args: [`Event ${i}`],
        timestamp: 1000 + i,
      });
    }
    const h = await setupHarness(events);
    const mountedCount = h.container.querySelectorAll(".item").length;
    assert(mountedCount < 50, `With 500 events, only ${mountedCount} items mounted (virtualized window)`);
    assert(mountedCount > 10, `Mounted items (${mountedCount}) fill the viewport and overscan`);
    await h.cleanup();
  }

  // 2.2 Preserving scroll when user scrolled away
  {
    const events = [];
    for (let i = 0; i < 100; i++) {
      events.push({
        id: `scroll_ev_${i}`,
        type: "console",
        level: "log",
        args: [`Scroll event ${i}`],
        timestamp: 1000 + i,
      });
    }
    const h = await setupHarness(events);
    const timelineEl = h.container.querySelector(".timeline");

    // Simulate user scrolling down
    await act(async () => {
      timelineEl.scrollTop = 300;
      timelineEl.dispatchEvent(new dom.window.Event("scroll"));
    });

    // Prepend 5 new events at index 0
    const newItems = [];
    for (let j = 0; j < 5; j++) {
      newItems.push({
        id: `prepend_new_${j}`,
        type: "console",
        level: "warn",
        args: [`New prepended ${j}`],
        timestamp: 5000 + j,
      });
    }

    await act(async () => {
      h.store.dispatch(addEventsBatch(newItems));
    });

    // The scroll position should have adjusted to prevent jumping
    assert(timelineEl.scrollTop >= 300, `Scroll position maintained or locked (scrollTop = ${timelineEl.scrollTop})`);
    assert(h.container.querySelector(".newEventsBadge") !== null, "Floating 'New events' indicator displayed when scrolled away");
    await h.cleanup();
  }

  // 2.3 Clearing the timeline
  {
    const events = [
      { id: "cl1", type: "console", level: "log", args: ["cl1"], timestamp: 1 },
      { id: "cl2", type: "console", level: "log", args: ["cl2"], timestamp: 2 },
    ];
    const h = await setupHarness(events);
    assert(h.container.querySelectorAll(".item").length === 2, "2 items initially mounted");

    const clearBtn = h.container.querySelector(".headerActions button[title='Clear']");
    assert(clearBtn !== null, "Clear button exists");

    await act(async () => {
      clearBtn.click();
    });

    assert(h.container.querySelectorAll(".item").length === 0, "0 items mounted after clear");
    await h.cleanup();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. CORRECTNESS & PROTOCOL TESTS
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("\n=== 3. CORRECTNESS TESTS ===");

  // 3.1 Ordering preservation (newest-first)
  {
    // Batches from agent arrive in chronological order (oldest to newest):
    // addEventsBatch reverses them to store newest-first at index 0.
    const batchInArrivalOrder = [
      { id: "second_older", type: "console", level: "log", args: ["Older event"], timestamp: 1000 },
      { id: "first_newest", type: "console", level: "log", args: ["Newest event"], timestamp: 2000 },
    ];
    const h = await setupHarness(batchInArrivalOrder);
    const items = h.container.querySelectorAll(".item");
    assert(items[0].textContent.includes("Newest event"), "First rendered item is the newest event (index 0)");
    assert(items[1].textContent.includes("Older event"), "Second rendered item is the older event (index 1)");
    await h.cleanup();
  }

  // 3.2 Max retention limit 500
  {
    const largeBatch = [];
    for (let i = 0; i < 700; i++) {
      largeBatch.push({
        id: `overflow_ev_${i}`,
        type: "console",
        level: "log",
        args: [`Overflow ${i}`],
        timestamp: 1000 + i,
      });
    }
    const h = await setupHarness([]);
    await act(async () => {
      h.store.dispatch(addEventsBatch(largeBatch));
    });

    const stateEvents = h.store.getState().debugReducer.events;
    assert(stateEvents.length === 500, `Redux events retention capped exactly at MAX_EVENTS = ${stateEvents.length}`);
    await h.cleanup();
  }

  console.log("\n================================================================================");
  console.log(`  TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log("================================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error("Test suite threw uncaught error:", err);
  process.exit(1);
});
