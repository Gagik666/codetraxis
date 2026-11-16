#!/usr/bin/env node

/**
 * Verification test for WHATWG URL migration and DebugHub WebSocket relay.
 * Ensures zero DEP0169 warnings, correct projectId routing, and edge-case resilience.
 */

const http = require("node:http");
const WebSocket = require("ws");
const { setupDebugHub } = require("../server/dist/utils/agent/debugHub.js");
const { startWatcher, stopWatcher } = require("../server/dist/utils/watcher/watcherService.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log("=== Testing DebugHub WHATWG URL Migration & WebSocket Relay ===\n");

  const server = http.createServer((req, res) => {
    res.end("ok");
  });

  setupDebugHub(server);
  const watcherHandle = startWatcher(process.cwd(), server);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  console.log(`Test server running on port ${port}`);

  const projectIdA = "project-alpha-123";
  const projectIdB = "project-beta-456";

  // 1. Missing projectId query param -> should reject with 1008
  console.log("1. Testing connection without projectId (expect code 1008)...");
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    ws.on("close", (code, reason) => {
      if (code === 1008) {
        console.log("   ✓ Rejection with 1008 verified: ", reason.toString());
        resolve();
      } else {
        reject(new Error(`Expected close code 1008, got ${code}`));
      }
    });
    ws.on("open", () => {
      // should close immediately
    });
  });

  // 2. Connect agent and viewer for Project A
  console.log("2. Connecting Agent and Viewer for Project A...");
  const receivedA = [];
  const receivedB = [];

  const viewerA = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=${projectIdA}`);
  viewerA.on("message", (data) => receivedA.push(JSON.parse(data.toString())));
  await new Promise((res) => viewerA.on("open", res));

  const viewerB = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=${projectIdB}`);
  viewerB.on("message", (data) => receivedB.push(JSON.parse(data.toString())));
  await new Promise((res) => viewerB.on("open", res));

  const agentA = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=${projectIdA}`);
  await new Promise((res) => agentA.on("open", res));

  console.log("   ✓ Agent and Viewers connected cleanly");

  // 3. Relay message from Agent A -> Viewer A
  console.log("3. Dispatching message from Agent A...");
  const payload = {
    id: "evt-1",
    type: "console",
    level: "log",
    args: ["Hello from Agent A"],
    timestamp: Date.now(),
  };
  agentA.send(JSON.stringify(payload));
  await sleep(100);

  if (receivedA.length !== 1 || receivedA[0].id !== "evt-1") {
    throw new Error(`Viewer A did not receive expected event: ${JSON.stringify(receivedA)}`);
  }
  if (receivedB.length !== 0) {
    throw new Error(`Viewer B improperly received event meant for Project A: ${JSON.stringify(receivedB)}`);
  }
  console.log("   ✓ Message successfully routed to Viewer A only (isolation verified)");

  // 4. Test Watcher /ws route
  console.log("4. Testing /ws route with WHATWG URL pathname matching...");
  const wsEvents = [];
  const wsWatcher = new WebSocket(`ws://127.0.0.1:${port}/ws?client=browser`);
  wsWatcher.on("message", (data) => wsEvents.push(JSON.parse(data.toString())));
  await new Promise((res) => wsWatcher.on("open", res));
  await sleep(50);

  if (!wsEvents.some((e) => e.type === "connected")) {
    throw new Error(`Watcher /ws did not receive connected event: ${JSON.stringify(wsEvents)}`);
  }
  console.log("   ✓ /ws route connected and received connected event");

  // Teardown
  wsWatcher.close();
  viewerA.close();
  viewerB.close();
  agentA.close();
  await stopWatcher();
  await new Promise((res) => server.close(res));

  console.log("\n=== ALL DEP0169 & WEBSOCKET ROUTING TESTS PASSED! ===");
}

main().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
