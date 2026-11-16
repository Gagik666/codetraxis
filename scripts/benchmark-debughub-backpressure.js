/**
 * Phase 4.3 Server Event Gateway & Backpressure Benchmark
 *
 * Compares delivery performance, memory usage, and viewer isolation
 * under sustained high event loads across three test topologies:
 * 1. 1 fast viewer
 * 2. 1 fast viewer + 1 slow viewer (slow consumer with paused TCP socket)
 * 3. 10 viewers with mixed receive speeds (7 fast, 3 slow/paused)
 */

const http = require("http");
const WebSocket = require("ws");
const { setupDebugHub, getHubDiagnostics, getGlobalQueuedBytes } = require("../server/dist/utils/agent/debugHub");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createServer(port) {
  const server = http.createServer();
  const hub = setupDebugHub(server);
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ server, hub }));
  });
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function createBatchFrame(seq, eventCount = 10, payloadPadding = 800) {
  const events = [];
  const padding = "x".repeat(payloadPadding);
  for (let i = 0; i < eventCount; i++) {
    events.push({
      id: `ev_${seq}_${i}`,
      type: "console",
      level: "log",
      args: [`Benchmark message ${seq}-${i}`, padding],
      timestamp: Date.now(),
    });
  }
  return JSON.stringify({
    kind: "event_batch",
    protocolVersion: 2,
    batchId: `batch_${seq}`,
    sequence: seq,
    events,
    timestamp: Date.now(),
  });
}

async function runBenchmarkTopology({
  name,
  port,
  projectId,
  numFastViewers,
  numSlowViewers,
  totalBatches,
  batchEventCount,
}) {
  const { server } = await createServer(port);
  const baselineDiag = getHubDiagnostics();

  // Connect Agent
  const agent = await connect(`ws://127.0.0.1:${port}/agent?projectId=${projectId}`);

  // Connect Fast Viewers
  const fastViewers = [];
  const fastReceived = [];
  for (let i = 0; i < numFastViewers; i++) {
    const v = await connect(`ws://127.0.0.1:${port}/debug?projectId=${projectId}`);
    v.send(
      JSON.stringify({
        kind: "protocol_control",
        action: "viewer_hello",
        protocolVersion: 2,
        capabilities: ["event_batch_v1"],
      })
    );
    const received = { batches: 0, events: 0, gaps: 0, latencies: [] };
    v.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.kind === "event_batch") {
          received.batches++;
          received.events += msg.events.length;
          received.latencies.push(Date.now() - msg.timestamp);
        } else if (msg.kind === "protocol_control" && msg.action === "stream_gap") {
          received.gaps++;
        }
      } catch {}
    });
    fastViewers.push(v);
    fastReceived.push(received);
  }

  // Connect Slow Viewers
  const slowViewers = [];
  const slowReceived = [];
  for (let i = 0; i < numSlowViewers; i++) {
    const v = await connect(`ws://127.0.0.1:${port}/debug?projectId=${projectId}`);
    v.send(
      JSON.stringify({
        kind: "protocol_control",
        action: "viewer_hello",
        protocolVersion: 2,
        capabilities: ["event_batch_v1"],
      })
    );
    const received = { batches: 0, events: 0, gaps: 0 };
    v.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.kind === "event_batch") {
          received.batches++;
          received.events += msg.events.length;
        } else if (msg.kind === "protocol_control" && msg.action === "stream_gap") {
          received.gaps++;
        }
      } catch {}
    });
    slowViewers.push(v);
    slowReceived.push(received);
  }

  await sleep(100); // allow capability handshakes to settle

  // Pause slow viewers' TCP sockets to simulate transport backpressure
  for (const v of slowViewers) {
    if (v._socket && typeof v._socket.pause === "function") {
      v._socket.pause();
    }
  }

  const initialMem = process.memoryUsage();
  let peakMem = { ...initialMem };
  let peakQueuedBytes = 0;

  const memTracker = setInterval(() => {
    const cur = process.memoryUsage();
    if (cur.rss > peakMem.rss) peakMem = { ...cur };
    const curQueued = getGlobalQueuedBytes();
    if (curQueued > peakQueuedBytes) peakQueuedBytes = curQueued;
  }, 10);

  const startTime = Date.now();

  // Burst dispatch batches through the agent
  for (let seq = 1; seq <= totalBatches; seq++) {
    agent.send(createBatchFrame(seq, batchEventCount));
    if (seq % 50 === 0) {
      await sleep(10); // yield event loop slightly during large bursts
    }
  }

  const burstEndTime = Date.now();
  const burstDuration = burstEndTime - startTime;

  // Wait for fast viewers to receive all dispatched batches
  const targetFastEvents = totalBatches * batchEventCount;
  const timeoutLimit = 15000;
  const waitStart = Date.now();
  while (Date.now() - waitStart < timeoutLimit) {
    const allFastDone = fastReceived.every((r) => r.events >= targetFastEvents);
    if (allFastDone) break;
    await sleep(20);
  }
  const fastDeliveryDoneTime = Date.now();

  // Now resume slow viewers and measure drain time
  const drainStartTime = Date.now();
  for (const v of slowViewers) {
    if (v._socket && typeof v._socket.resume === "function") {
      v._socket.resume();
    }
  }

  while (Date.now() - drainStartTime < 5000) {
    if (getGlobalQueuedBytes() === 0) break;
    await sleep(25);
  }
  const drainEndTime = Date.now();
  const drainDuration = drainEndTime - drainStartTime;

  clearInterval(memTracker);

  // Compute Fast Viewer Latency statistics
  const allLatencies = fastReceived.flatMap((r) => r.latencies);
  allLatencies.sort((a, b) => a - b);
  const avgLatency =
    allLatencies.length > 0
      ? (allLatencies.reduce((sum, v) => sum + v, 0) / allLatencies.length).toFixed(2)
      : "0";
  const p50 = allLatencies[Math.floor(allLatencies.length * 0.5)] || 0;
  const p95 = allLatencies[Math.floor(allLatencies.length * 0.95)] || 0;
  const p99 = allLatencies[Math.floor(allLatencies.length * 0.99)] || 0;

  const currentDiag = getHubDiagnostics();
  const droppedEventsDelta =
    (currentDiag.aggregate.totalDroppedEvents || 0) - (baselineDiag.aggregate.totalDroppedEvents || 0);
  const overflowIncidentsDelta =
    (currentDiag.aggregate.overflowIncidents || 0) - (baselineDiag.aggregate.overflowIncidents || 0);

  // Cleanup
  agent.close();
  fastViewers.forEach((v) => v.close());
  slowViewers.forEach((v) => v.close());
  await new Promise((resolve) => server.close(resolve));

  const result = {
    name,
    totalBatches,
    totalEvents: totalBatches * batchEventCount,
    numFastViewers,
    numSlowViewers,
    burstDurationMs: burstDuration,
    fastDeliveryTimeMs: fastDeliveryDoneTime - startTime,
    drainDurationMs: drainDuration,
    peakRssMb: ((peakMem.rss - initialMem.rss) / (1024 * 1024)).toFixed(2),
    peakQueuedKb: (peakQueuedBytes / 1024).toFixed(1),
    latencyMs: { avg: avgLatency, p50, p95, p99 },
    fastDeliveredEvents: fastReceived.map((r) => r.events),
    fastStreamGaps: fastReceived.reduce((acc, r) => acc + r.gaps, 0),
    slowStreamGaps: slowReceived.reduce((acc, r) => acc + r.gaps, 0),
    totalDroppedEvents: droppedEventsDelta,
    totalOverflowIncidents: overflowIncidentsDelta,
  };

  return result;
}

async function main() {
  console.log("================================================================================");
  console.log("  CODETRAXIS — PHASE 4.3 SERVER EVENT GATEWAY & BACKPRESSURE BENCHMARK SUITE");
  console.log("================================================================================\n");

  const results = [];

  // Topology 1: 1 Fast Viewer
  console.log("Running Scenario 1: 1 Fast Viewer (1,000 batches, 10,000 events)...");
  const t1 = await runBenchmarkTopology({
    name: "1 Fast Viewer",
    port: 3911,
    projectId: "bench-p1",
    numFastViewers: 1,
    numSlowViewers: 0,
    totalBatches: 1000,
    batchEventCount: 10,
  });
  results.push(t1);
  console.log(`  Done in ${t1.fastDeliveryTimeMs} ms. Fast latency avg: ${t1.latencyMs.avg} ms, p99: ${t1.latencyMs.p99} ms.`);

  // Topology 2: 1 Fast Viewer + 1 Slow Viewer
  console.log("Running Scenario 2: 1 Fast + 1 Slow Viewer (1,000 batches, 10,000 events)...");
  const t2 = await runBenchmarkTopology({
    name: "1 Fast + 1 Slow Viewer",
    port: 3912,
    projectId: "bench-p2",
    numFastViewers: 1,
    numSlowViewers: 1,
    totalBatches: 1000,
    batchEventCount: 10,
  });
  results.push(t2);
  console.log(`  Done in ${t2.fastDeliveryTimeMs} ms. Fast latency avg: ${t2.latencyMs.avg} ms, p99: ${t2.latencyMs.p99} ms.`);
  console.log(`  Slow viewer dropped events: ${t2.totalDroppedEvents}, overflow incidents: ${t2.totalOverflowIncidents}`);

  // Topology 3: 10 Mixed Viewers (7 Fast + 3 Slow)
  console.log("Running Scenario 3: 10 Mixed Viewers (7 Fast + 3 Slow, 1,000 batches, 10,000 events)...");
  const t3 = await runBenchmarkTopology({
    name: "10 Mixed Viewers (7 Fast + 3 Slow)",
    port: 3913,
    projectId: "bench-p3",
    numFastViewers: 7,
    numSlowViewers: 3,
    totalBatches: 1000,
    batchEventCount: 10,
  });
  results.push(t3);
  console.log(`  Done in ${t3.fastDeliveryTimeMs} ms. Fast latency avg: ${t3.latencyMs.avg} ms, p99: ${t3.latencyMs.p99} ms.`);
  console.log(`  Total dropped events: ${t3.totalDroppedEvents}, overflow incidents: ${t3.totalOverflowIncidents}\n`);

  console.log("================================================================================");
  console.log("                      BENCHMARK RESULTS & COMPARATIVE SUMMARY                   ");
  console.log("================================================================================");
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
