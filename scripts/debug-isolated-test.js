const http = require("http");
const WebSocket = require("ws");
const { setupDebugHub } = require("../server/dist/utils/agent/debugHub.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = http.createServer((req, res) => res.end("ok"));
  setupDebugHub(server);
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  console.log("port", port);

  const v1 = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=proj-b`);
  const v2 = new WebSocket(`ws://127.0.0.1:${port}/debug?projectId=proj-b`);
  const r1 = [], r2 = [];
  v1.on("message", (d) => r1.push(JSON.parse(d.toString())));
  v2.on("message", (d) => r2.push(JSON.parse(d.toString())));
  await new Promise((r) => v1.once("open", r));
  console.log("v1 open");
  await new Promise((r) => v2.once("open", r));
  console.log("v2 open");

  const agent = new WebSocket(`ws://127.0.0.1:${port}/agent?projectId=proj-b`);
  await new Promise((r) => agent.once("open", r));
  console.log("agent open");

  agent.send(JSON.stringify({ id: "e1", type: "console", level: "log", args: ["x"], timestamp: Date.now() }));
  await sleep(200);
  console.log("r1:", JSON.stringify(r1), "r2:", JSON.stringify(r2));

  v1.close(); v2.close(); agent.close();
  server.close(() => { console.log("done"); process.exit(0); });
}

main().catch((e) => { console.error(e); process.exit(1); });
