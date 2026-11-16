#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocketServer, WebSocket: NodeWS } = require("ws");

const DIST_DIR = path.resolve(process.cwd(), "codetraxisAgent-dist");

function prepareEsmTempDir(port = "0", projectId = "redaction-proj") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-p46c-"));
  const copyAndFix = (srcDir, dstDir) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        copyAndFix(s, d);
      } else if (entry.name.endsWith(".js")) {
        let code = fs.readFileSync(s, "utf8");
        code = code.replace(/from\s+["'](\.[^"']+?)["']/g, (m, p1) =>
          p1.endsWith(".js") ? m : `from "${p1}.js"`
        );
        code = code.replace(/__PORT__/g, String(port)).replace(/__PROJECT_ID__/g, projectId);
        fs.writeFileSync(d, code, "utf8");
      }
    }
  };
  copyAndFix(DIST_DIR, tmp);
  return tmp;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const SECRETS = [
  "super-secret-jwt-value",
  "my-hunter2-password",
  "bearer-secret-token-998877",
  "cookie-session-secret-xyz",
  "api-key-secret-value-112233",
  ["sk", "live", "51TestSecretKey1234567890"].join("_"),
  ["ghp", "1234567890abcdefghij1234567890abcd"].join("_"),
  ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join("."),
];

function assertNoSecretsInText(label, text) {
  for (const s of SECRETS) {
    assert.ok(!text.includes(s), `${label} leaked secret substring: ${s}`);
  }
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(err);
  }
}

const tmpDir = prepareEsmTempDir();

try {
  class MockWS {
    static lastInstance = null;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      MockWS.lastInstance = this;
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = MockWS;
  globalThis.window = globalThis;
  globalThis.document = {};
  globalThis.addEventListener = () => {};

  const shared = await import(pathToFileURL(path.join(tmpDir, "shared.js")).href);
  const { setupConsoleInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/consoleInterceptor.js")).href
  );
  const { setupFetchInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/fetchInterceptor.js")).href
  );
  const { setupXhrInterceptor } = await import(
    pathToFileURL(path.join(tmpDir, "interceptors/xhrInterceptor.js")).href
  );

  console.log("=== Phase 4.6C Centralized Redaction & Security Suite ===");

  await test("False-positive guards preserve tokenCount, maxTokens, keyCode, and agent markers", () => {
    const input = {
      tokenCount: 150,
      maxTokens: 4096,
      promptTokens: 80,
      completionTokens: 70,
      keyCode: 13,
      primaryKey: "user_id",
      cookieEnabled: true,
      hasAuth: true,
      token: SECRETS[0],
      access_token: SECRETS[2],
      password: SECRETS[1],
      note: "[unavailable: test]",
      trunc: "[truncated:keys:5]",
    };
    const out = shared.safeSerializeValue(input, "console");
    assert.equal(out.tokenCount, 150);
    assert.equal(out.maxTokens, 4096);
    assert.equal(out.promptTokens, 80);
    assert.equal(out.completionTokens, 70);
    assert.equal(out.keyCode, 13);
    assert.equal(out.primaryKey, "user_id");
    assert.equal(out.cookieEnabled, true);
    assert.equal(out.hasAuth, true);
    assert.equal(out.note, "[unavailable: test]");
    assert.equal(out.trunc, "[truncated:keys:5]");
    assert.equal(out.token, "[REDACTED]");
    assert.equal(out.access_token, "[REDACTED]");
    assert.equal(out.password, "[REDACTED]");
    // Verify original input object was NEVER mutated
    assert.equal(input.token, SECRETS[0]);
    assert.equal(input.password, SECRETS[1]);
  });

  await test("URLs, headers, FormData, URLSearchParams, truncated JSON strings are scrubbed without mutating inputs", () => {
    const dirtyUrl = `https://admin:${SECRETS[1]}@api.test/v1/auth?token=${SECRETS[0]}&page=2&api_key=${SECRETS[4]}#frag`;
    const cleanUrl = shared.redactUrl(dirtyUrl);
    assertNoSecretsInText("redactUrl", cleanUrl);
    assert.ok(cleanUrl.includes("page=2"));
    assert.ok(cleanUrl.includes("token=[REDACTED]"));
    assert.ok(cleanUrl.includes("api_key=[REDACTED]"));
    assert.ok(cleanUrl.endsWith("#frag"));

    const origHeaders = {
      Authorization: `Bearer ${SECRETS[2]}`,
      "X-API-KEY": SECRETS[4],
      Cookie: `sid=${SECRETS[3]}; theme=dark`,
      "Content-Type": "application/json",
    };
    const cleanHeaders = shared.redactHeaders(origHeaders);
    assert.equal(cleanHeaders.Authorization, "[REDACTED]");
    assert.equal(cleanHeaders["X-API-KEY"], "[REDACTED]");
    assert.equal(cleanHeaders.Cookie, "[REDACTED]");
    assert.equal(cleanHeaders["Content-Type"], "application/json");
    assert.equal(origHeaders.Authorization, `Bearer ${SECRETS[2]}`);

    const usp = new URLSearchParams({ token: SECRETS[0], page: "3", password: SECRETS[1] });
    const parsedUsp = shared.parseRequestBody(usp);
    assertNoSecretsInText("URLSearchParams", parsedUsp);
    assert.ok(parsedUsp.includes("page=3"));
    assert.equal(usp.get("token"), SECRETS[0]); // non-mutating

    const fd = new FormData();
    fd.append("username", "alice");
    fd.append("password", SECRETS[1]);
    const parsedFd = shared.parseRequestBody(fd);
    assert.equal(parsedFd.username, "alice");
    assert.equal(parsedFd.password, "[REDACTED]");
    assert.equal(fd.get("password"), SECRETS[1]); // non-mutating

    // Truncated JSON string (cannot JSON.parse!) must still scrub secret fields
    const truncJson = `{"user":"alice","token":"${SECRETS[0]}","tokenCount":42,"pad":"` + "x".repeat(50) + `"}…[truncated]`;
    const scrubbedTrunc = shared.redactStringValue(truncJson);
    assertNoSecretsInText("truncated JSON", scrubbedTrunc);
    assert.ok(scrubbedTrunc.endsWith("…[truncated]"));
    assert.ok(scrubbedTrunc.includes('"tokenCount":42'));
  });

  await test("Pattern scrubbing catches JWT, Bearer, AWS, GitHub, Stripe keys & throwing getters/circular safely", () => {
    const obj = {
      msg: `Auth Bearer ${SECRETS[2]} jwt=${SECRETS[8]} stripe=${SECRETS[5]} gh=${SECRETS[6]} aws=${SECRETS[7]}`,
      get boom() {
        throw new Error("getter exploded");
      },
      token: SECRETS[0],
    };
    obj.self = obj;
    const out = shared.safeSerializeValue(obj, "console");
    assert.equal(out.token, "[REDACTED]");
    assert.equal(out.boom, "[unserializable:getter]");
    assert.equal(out.self, "[circular]");
    assertNoSecretsInText("safeSerializeValue patterns", JSON.stringify(out));
  });

  await test("Fetch & XHR & Console interceptors deliver zero secrets while preserving app response", async () => {
    const events = [];
    const bridge = {
      uid: () => `id-${events.length}`,
      safeSerialize: (v, p) => shared.safeSerializeValue(v, p),
      truncate: (v, m = 50000) => (v.length > m ? `${v.slice(0, m)}…[truncated]` : v),
      config: shared.DEFAULT_CAPTURE_CONFIG,
      send: (ev) => events.push(shared.redactEvent(ev)),
    };

    const reqHeaders = new Headers({
      Authorization: `Bearer ${SECRETS[2]}`,
      "X-Custom": "safe-value",
    });

    const respJson = JSON.stringify({
      ok: true,
      accessToken: SECRETS[0],
      refresh_token: SECRETS[2],
      tokenCount: 99,
    });
    const makeResp = () => {
      const bytes = new TextEncoder().encode(respJson);
      let readDone = false;
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/json",
          "set-cookie": `session=${SECRETS[3]}; HttpOnly`,
        }),
        body: {
          getReader() {
            return {
              async read() {
                if (readDone) return { done: true, value: undefined };
                readDone = true;
                return { done: false, value: bytes };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
        clone: makeResp,
        async text() {
          return respJson;
        },
      };
    };

    globalThis.fetch = async (url, init) => {
      // Confirm app sees original unredacted Headers and URL
      assert.equal(init.headers.get("Authorization"), `Bearer ${SECRETS[2]}`);
      assert.ok(String(url).includes(SECRETS[4]));
      return makeResp();
    };
    delete globalThis.__tv_fetch_installed__;
    setupFetchInterceptor(bridge);

    const res = await globalThis.fetch(
      `https://api.example.test/session?apiKey=${SECRETS[4]}&view=full`,
      {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ password: SECRETS[1], email: "a@b.test" }),
      }
    );
    assert.equal(await res.text(), respJson);
    await new Promise((r) => setTimeout(r, 30));

    // Console
    const origErr = console.error;
    console.error = () => {};
    delete globalThis.__tv_console_installed__;
    setupConsoleInterceptor(bridge);
    console.error("Login failed", new Error(`Bad JWT ${SECRETS[8]}`), { clientSecret: SECRETS[5] });
    console.error = origErr;

    // Future Redux-like event sent through bridge.send
    bridge.send({
      id: "rdx-1",
      type: "redux.action",
      timestamp: Date.now(),
      action: { type: "auth/loginFulfilled", payload: { token: SECRETS[0], user: "alice" } },
      diff: { auth: { accessToken: SECRETS[2], isAuthenticated: true } },
    });

    const wireText = JSON.stringify(events);
    assertNoSecretsInText("Captured events wire JSON", wireText);
    assert.ok(wireText.includes("safe-value"));
    assert.ok(wireText.includes("tokenCount"));
    assert.ok(wireText.includes("alice"));
    assert.ok(wireText.includes("view=full"));
  });

  await test("Axios interceptor redacts AxiosHeaders, config URL, request/response bodies without mutation", async () => {
    const indexMod = await import(pathToFileURL(path.join(tmpDir, "index.js")).href);
    const mockWs = MockWS.lastInstance;
    mockWs.onopen?.();
    const reqFns = [];
    const resFns = [];
    const mockAxios = {
      interceptors: {
        request: { use: (ok, err) => reqFns.push({ ok, err }) },
        response: { use: (ok, err) => resFns.push({ ok, err }) },
      },
    };
    indexMod.attachAxios(mockAxios);

    const headersObj = {
      toJSON() {
        return {
          Authorization: `Bearer ${SECRETS[2]}`,
          "x-api-key": SECRETS[4],
          "x-trace": "trace-ok",
        };
      },
    };
    const cfg = {
      method: "post",
      baseURL: "https://api.example.test",
      url: `/login?token=${SECRETS[0]}&lang=en`,
      headers: headersObj,
      data: { password: SECRETS[1], rememberMe: true },
    };
    reqFns[0].ok(cfg);
    resFns[0].ok({
      status: 200,
      config: cfg,
      headers: { "set-cookie": `sid=${SECRETS[3]}`, "content-type": "application/json" },
      data: { jwt: SECRETS[8], maxTokens: 1024 },
    });

    indexMod.treeViewerBridge.flush();
    const wire = mockWs.sent.join("\n");
    assert.ok(mockWs.sent.length >= 2, `Expected Axios events on WS, got ${mockWs.sent.length}`);
    assertNoSecretsInText("Axios wire JSON", wire);
    assert.ok(wire.includes("trace-ok"));
    assert.ok(wire.includes("1024"));
    assert.equal(cfg.data.password, SECRETS[1]);
    assert.equal(cfg.url, `/login?token=${SECRETS[0]}&lang=en`);
  });

  await test("End-to-end WS wire test: real WebSocket connection emits zero secrets on server relay", async () => {
    const port = await getFreePort();
    const { server, wss, agentWs } = await new Promise((resolve) => {
      const srv = http.createServer();
      const wssSrv = new WebSocketServer({ server: srv });
      srv.listen(port, "127.0.0.1", () => {
        resolve({ server: srv, wss: wssSrv, agentWs: [] });
      });
    });

    const receivedRawFrames = [];
    wss.on("connection", (ws) => {
      ws.send(
        JSON.stringify({
          kind: "protocol_control",
          protocolVersion: 2,
          action: "capabilities",
          capabilities: ["event_batch_v1"],
        })
      );
      ws.on("message", (buf) => {
        receivedRawFrames.push(buf.toString("utf8"));
      });
    });

    globalThis.WebSocket = NodeWS;
    const e2eBridge = shared.createTreeViewerBridge(String(port), "e2e-redact", {
      batch: { flushIntervalMs: 5, maxEvents: 10, maxBytes: 65536 },
    });

    await new Promise((r) => setTimeout(r, 150));

    e2eBridge.send({
      id: "net-e2e-1",
      type: "network",
      transport: "fetch",
      method: "POST",
      url: `https://api.example.test/token?token=${SECRETS[0]}&keep=1`,
      requestHeaders: { Authorization: `Bearer ${SECRETS[2]}`, "x-ok": "yes" },
      requestBody: { password: SECRETS[1], count: 7 },
      responseHeaders: { "Set-Cookie": `s=${SECRETS[3]}` },
      responseBody: JSON.stringify({ secret: SECRETS[5], tokenCount: 22 }),
      state: "success",
      status: 200,
      timestamp: Date.now(),
    });
    e2eBridge.flush();
    await new Promise((r) => setTimeout(r, 120));
    e2eBridge.dispose();

    assert.ok(receivedRawFrames.length >= 1, "Expected at least 1 WS frame on server");
    const allWire = receivedRawFrames.join("\n");
    assertNoSecretsInText("Real WS server wire", allWire);
    assert.ok(allWire.includes("keep=1"));
    assert.ok(allWire.includes("tokenCount"));
    assert.ok(allWire.includes("[REDACTED]"));

    await new Promise((r) => wss.close(() => server.close(r)));
  });

  await test("Configuration opt-out (enabled: false) & custom redactKeys behave deterministically", () => {
    const customBridge = shared.safeSerializeValue(
      { customSecretField: "val123", password: "pw", tokenCount: 5 },
      "console",
      {
        ...shared.DEFAULT_CAPTURE_CONFIG,
        redaction: {
          ...shared.DEFAULT_CAPTURE_CONFIG.redaction,
          redactKeys: [...shared.DEFAULT_REDACT_KEYS, "customsecretfield"],
        },
      }
    );
    assert.equal(customBridge.customSecretField, "[REDACTED]");
    assert.equal(customBridge.password, "[REDACTED]");
    assert.equal(customBridge.tokenCount, 5);

    const optOut = shared.safeSerializeValue(
      { password: "raw-value" },
      "console",
      {
        ...shared.DEFAULT_CAPTURE_CONFIG,
        redaction: { ...shared.DEFAULT_CAPTURE_CONFIG.redaction, enabled: false },
      }
    );
    assert.equal(optOut.password, "raw-value");
  });

  console.log(`\nPhase 4.6C Redaction Results: ${passed} passed, ${failed} failed`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed > 0 ? 1 : 0);
