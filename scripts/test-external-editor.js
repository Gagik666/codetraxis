/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const {
  detectOriginEditorFromEnv,
  detectPreferredEditorFromEnv,
  ExternalEditorError,
  ExternalEditorService,
  FALLBACK_EDITOR_PRIORITY,
} = require("../server/dist/utils/editor/externalEditorService");
const { createEditorRoutes } = require("../server/dist/routes/editor.route");
const { createUiOriginPolicy } = require("../server/dist/utils/security/uiOriginPolicy");

const TEST_CACHE_ROOT = path.resolve("node_modules/.cache/p10-editor-tests");

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

async function invokeRouter(router, method, url, body = {}, extraHeaders = {}) {
  return await new Promise((resolve, reject) => {
    const headers = {
      host: "127.0.0.1:3333",
      ...(method.toUpperCase() === "POST" ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    };
    const req = {
      method: method.toUpperCase(),
      url,
      originalUrl: url,
      path: url,
      body,
      query: {},
      params: {},
      headers,
      on() {},
      off() {},
    };
    const responseHeaders = {};
    let statusCode = 200;
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader(k, v) {
        responseHeaders[String(k).toLowerCase()] = v;
      },
      status(code) {
        statusCode = code;
        res.statusCode = code;
        return res;
      },
      json(jsonBody) {
        res.headersSent = true;
        res.writableEnded = true;
        resolve({ status: statusCode, headers: responseHeaders, body: jsonBody });
      },
    };
    router(req, res, (err) => {
      if (err) reject(err);
      else resolve({ status: 404, headers: responseHeaders, body: { error: { code: "NOT_FOUND" } } });
    });
  });
}

async function runTests() {
  rmSafe(TEST_CACHE_ROOT);
  const projRoot = path.join(TEST_CACHE_ROOT, "proj");
  const outsideDir = path.join(TEST_CACHE_ROOT, "outside-dir");
  const outsideFile = path.join(TEST_CACHE_ROOT, "outside-secret.txt");
  fs.mkdirSync(path.join(projRoot, "src"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(projRoot, "src/index.ts"), "export const hello = 1;\n");
  fs.writeFileSync(outsideFile, "OUTSIDE_SECRET=1\n");
  fs.writeFileSync(path.join(outsideDir, "secret.ts"), "export const s = 1;\n");

  const symlinkEscape = path.join(projRoot, "src/escape.ts");
  const symlinkDirEscape = path.join(projRoot, "src/linked-outside");
  try {
    fs.symlinkSync(outsideFile, symlinkEscape);
    fs.symlinkSync(outsideDir, symlinkDirEscape);
  } catch {
    // symlink creation may vary on some filesystems
  }

  const fakeLifecycle = {
    listOpenProjects() {
      return [
        {
          projectRoot: projRoot,
          canonicalRoot: fs.realpathSync(projRoot),
          projectName: "proj",
          projectId: "proj-storage-1",
          runtimeProjectId: "proj-runtime-1",
        },
      ];
    },
  };

  try {
    console.log("[1/5] Originating editor detection & deterministic priority vs unknown origin...");
    assert.deepEqual(detectOriginEditorFromEnv({}), { editorId: null, source: "none" });
    assert.deepEqual(detectOriginEditorFromEnv({ CURSOR_TRACE_ID: "abc" }), {
      editorId: "cursor",
      source: "ide_session",
    });
    assert.deepEqual(detectOriginEditorFromEnv({ __CFBundleIdentifier: "com.exafunction.windsurf" }), {
      editorId: "windsurf",
      source: "ide_session",
    });
    assert.deepEqual(
      detectOriginEditorFromEnv({ TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK_CLI: "/tmp/vscode.sock" }),
      { editorId: "vscode", source: "ide_session" }
    );
    assert.deepEqual(
      detectOriginEditorFromEnv({ __CFBundleIdentifier: "com.google.antigravity" }),
      { editorId: "antigravity", source: "ide_session" }
    );
    assert.deepEqual(detectOriginEditorFromEnv({ __CFBundleIdentifier: "dev.zed.Zed" }), {
      editorId: "zed",
      source: "ide_session",
    });
    assert.deepEqual(
      detectOriginEditorFromEnv({
        TERMINAL_EMULATOR: "JetBrains-JediTerm",
        JETBRAINS_IDE: "WebStorm",
      }),
      { editorId: "webstorm", source: "ide_session" }
    );
    assert.deepEqual(detectOriginEditorFromEnv({ EDITOR: "/usr/local/bin/subl" }), {
      editorId: "subl",
      source: "env_config",
    });
    assert.equal(detectPreferredEditorFromEnv({ EDITOR: "code; rm -rf /" }), null);
    assert.equal(detectPreferredEditorFromEnv({ CODETRAXIS_EDITOR: "zed" }), "zed");
    assert.deepEqual(FALLBACK_EDITOR_PRIORITY, [
      "vscode",
      "cursor",
      "windsurf",
      "antigravity",
      "zed",
      "webstorm",
      "subl",
    ]);

    // When no originating editor env is set, do NOT falsely claim first PATH match as detected preferred
    const noOriginSvc = new ExternalEditorService(fakeLifecycle, {
      env: {},
      platform: "darwin",
      fileExists: () => false,
      resolveCliOnPath: async (cli) =>
        cli === "cursor" || cli === "code" ? `/usr/local/bin/${cli}` : null,
    });
    const noOriginList = await noOriginSvc.listEditors();
    assert.equal(noOriginList.preferredEditorId, null, "Must not claim origin detection when env is absent");
    assert.equal(noOriginList.detectedOriginEditorId, null);
    assert.equal(noOriginList.detectionSource, "none");
    assert.equal(noOriginList.fallbackEditorId, "vscode", "Must use deterministic FALLBACK_EDITOR_PRIORITY");
    assert.equal(
      noOriginList.editors.some((e) => e.isPreferred),
      false,
      "No editor may have isPreferred=true without reliable detection"
    );

    console.log("[2/5] Strict path containment, traversal blocking, symlink escape & allowlist guards...");
    const spawnedCalls = [];
    const mockSvc = new ExternalEditorService(fakeLifecycle, {
      env: { CURSOR_TRACE_ID: "1" },
      platform: "darwin",
      fileExists: (p) =>
        p.includes("Cursor.app") ||
        p.includes("WebStorm.app") ||
        p.includes("Windsurf.app") ||
        p.includes("Antigravity.app") ||
        p.includes("Zed.app") ||
        p.includes("Sublime Text.app"),
      resolveCliOnPath: async (cli) => (cli === "code" ? "/usr/local/bin/code" : null),
      spawnDetached: (cmd, args) => {
        spawnedCalls.push({ cmd, args });
        return {
          pid: 12345,
          unref() {},
          once() {},
        };
      },
    });

    for (const badPath of ["", "   ", "src/index.ts\0bad", "src/index.ts\nwhoami"]) {
      await assert.rejects(
        () => mockSvc.openFile({ projectId: "proj-runtime-1", relativePath: badPath }),
        (e) => e instanceof ExternalEditorError && e.statusCode === 400
      );
    }
    for (const escapePath of [
      "/etc/passwd",
      "../outside-secret.txt",
      "..\\..\\etc\\passwd",
      "//etc/passwd",
    ]) {
      await assert.rejects(
        () => mockSvc.openFile({ projectId: "proj-runtime-1", relativePath: escapePath }),
        (e) => e instanceof ExternalEditorError && e.statusCode === 403
      );
    }
    if (fs.existsSync(symlinkEscape)) {
      await assert.rejects(
        () => mockSvc.openFile({ projectId: "proj-runtime-1", relativePath: "src/escape.ts" }),
        (e) => e instanceof ExternalEditorError && e.statusCode === 403
      );
    }
    if (fs.existsSync(symlinkDirEscape)) {
      await assert.rejects(
        () =>
          mockSvc.openFile({
            projectId: "proj-runtime-1",
            relativePath: "src/linked-outside/secret.ts",
          }),
        (e) => e instanceof ExternalEditorError && e.statusCode === 403
      );
    }
    await assert.rejects(
      () => mockSvc.openFile({ projectId: "proj-runtime-1", relativePath: "src/missing.ts" }),
      (e) => e instanceof ExternalEditorError && e.statusCode === 404
    );
    await assert.rejects(
      () => mockSvc.openFile({ projectId: "proj-runtime-1", relativePath: "src" }),
      (e) => e instanceof ExternalEditorError && e.statusCode === 400
    );
    await assert.rejects(
      () =>
        mockSvc.openFile({
          projectId: "proj-runtime-1",
          relativePath: "src/index.ts",
          editorId: "bash; whoami",
        }),
      (e) => e instanceof ExternalEditorError && e.code === "UNSUPPORTED_EDITOR" && e.statusCode === 400
    );

    console.log("[3/5] All 7 allowlisted editors argument formatting, line/col & graceful failure...");
    const listRes = await mockSvc.listEditors();
    assert.equal(listRes.preferredEditorId, "cursor");
    assert.equal(listRes.detectedOriginEditorId, "cursor");
    assert.equal(listRes.detectionSource, "ide_session");
    assert.equal(listRes.editors.length, 7);

    // Preferred launch (Cursor --goto path:line:col)
    const openCursor = await mockSvc.openFile({
      projectId: "proj-runtime-1",
      relativePath: "src/index.ts",
      line: 14,
      column: 7,
    });
    assert.equal(openCursor.opened, true);
    assert.equal(openCursor.editorId, "cursor");
    assert.equal(openCursor.selectionReason, "detected_origin");
    assert.equal(openCursor.line, 14);
    assert.equal(openCursor.column, 7);
    assert.equal(spawnedCalls[0].args[0], "--goto");
    assert.ok(spawnedCalls[0].args[1].endsWith("/src/index.ts:14:7"));

    // Verify all documented CLI allowlisted editors (6 CLI editors)
    const explicitChecks = [
      ["vscode", (args) => args[0] === "--goto" && args[1].endsWith("/src/index.ts:9:2")],
      ["windsurf", (args) => args[0] === "--goto" && args[1].endsWith("/src/index.ts:9:2")],
      ["zed", (args) => args.length === 1 && args[0].endsWith("/src/index.ts:9:2")],
      ["subl", (args) => args.length === 1 && args[0].endsWith("/src/index.ts:9:2")],
      [
        "webstorm",
        (args) =>
          args[0] === "--line" &&
          args[1] === "9" &&
          args[2] === "--column" &&
          args[3] === "2" &&
          args[4].endsWith("/src/index.ts"),
      ],
    ];
    for (const [edId, checkFn] of explicitChecks) {
      const res = await mockSvc.openFile({
        projectId: "proj-runtime-1",
        relativePath: "src/index.ts",
        line: 9,
        column: 2,
        editorId: edId,
      });
      assert.equal(res.editorId, edId);
      assert.equal(res.selectionReason, "explicit");
      const lastCall = spawnedCalls[spawnedCalls.length - 1];
      assert.ok(checkFn(lastCall.args), `Unexpected CLI args for ${edId}: ${JSON.stringify(lastCall.args)}`);
    }

    // Antigravity app-only detection without verified CLI wrapper must remain unverified/non-launchable
    const antigravityOnlySvc = new ExternalEditorService(fakeLifecycle, {
      env: {},
      platform: "darwin",
      fileExists: () => false,
      dirExists: (d) => d === "/Applications/Antigravity.app",
      resolveCliOnPath: async () => null,
    });
    const agyList = await antigravityOnlySvc.listEditors();
    const agyDesc = agyList.editors.find((e) => e.id === "antigravity");
    assert.equal(agyDesc.appInstalled, true);
    assert.equal(agyDesc.cliAvailable, false);
    assert.equal(agyDesc.fileOpenArgsSupported, false);
    assert.equal(agyDesc.guiLaunchVerified, false);
    assert.equal(agyDesc.supportLevel, "app_only_unverified");
    assert.equal(agyDesc.available, false);
    await assert.rejects(
      () =>
        antigravityOnlySvc.openFile({
          projectId: "proj-runtime-1",
          relativePath: "src/index.ts",
          editorId: "antigravity",
        }),
      (e) => e instanceof ExternalEditorError && e.code === "EDITOR_UNAVAILABLE" && e.statusCode === 422
    );

    // Launch ENOENT / child error handling
    const brokenSpawnSvc = new ExternalEditorService(fakeLifecycle, {
      env: {},
      fileExists: () => true,
      resolveCliOnPath: async () => "/nonexistent/code",
      spawnDetached: () => {
        const ee = new EventEmitter();
        ee.pid = undefined;
        ee.unref = () => {};
        setImmediate(() => ee.emit("error", new Error("spawn ENOENT")));
        return ee;
      },
    });
    await assert.rejects(
      () => brokenSpawnSvc.openFile({ projectId: "proj-runtime-1", relativePath: "src/index.ts" }),
      (e) => e instanceof ExternalEditorError && e.code === "EDITOR_LAUNCH_FAILED" && e.statusCode === 500
    );

    const noEditorsSvc = new ExternalEditorService(fakeLifecycle, {
      env: {},
      fileExists: () => false,
      resolveCliOnPath: async () => null,
    });
    await assert.rejects(
      () => noEditorsSvc.openFile({ projectId: "proj-runtime-1", relativePath: "src/index.ts" }),
      (e) => e instanceof ExternalEditorError && e.code === "NO_EDITOR_AVAILABLE" && e.statusCode === 422
    );

    console.log("[4/5] Strict explicit UI Origin Policy, CORS, session bootstrap & Bearer auth (Tests 1-11)...");
    const fakeSecConfig = { token: "secret-cap-token", expiresAtMs: Date.now() + 60_000 };

    // Single-origin production policy (rejects localhost vs 127.0.0.1 mismatch unless explicitly configured)
    const strictSingleProdPolicy = createUiOriginPolicy({
      port: 3333,
      isDevelopment: false,
      explicitOrigins: ["http://127.0.0.1:3333"],
    });
    const strictProdRouter = createEditorRoutes(fakeLifecycle, {
      securityConfig: fakeSecConfig,
      originPolicy: strictSingleProdPolicy,
    });

    // Dev policy (explicit Vite dev origin http://localhost:5173 + production origin)
    const devPolicy = createUiOriginPolicy({
      port: 3333,
      isDevelopment: true,
      explicitOrigins: ["http://127.0.0.1:3333"],
      devOrigins: ["http://localhost:5173"],
    });
    const devRouter = createEditorRoutes(fakeLifecycle, {
      securityConfig: fakeSecConfig,
      originPolicy: devPolicy,
    });

    // 1. Exact configured production origin -> allowed
    const okProd = await invokeRouter(
      strictProdRouter,
      "GET",
      "/session",
      {},
      { origin: "http://127.0.0.1:3333", "x-codetraxis-client": "web-ui" }
    );
    assert.equal(okProd.status, 200);
    assert.equal(okProd.body.token, "secret-cap-token");
    assert.ok(String(okProd.headers["cache-control"] || "").includes("no-store"));

    // 2. Exact configured development origin -> allowed in dev, rejected in prod
    const okDev = await invokeRouter(
      devRouter,
      "GET",
      "/session",
      {},
      { origin: "http://localhost:5173", "x-codetraxis-client": "web-ui" }
    );
    assert.equal(okDev.status, 200);
    assert.equal(okDev.body.token, "secret-cap-token");
    const devBlockedInProd = await invokeRouter(
      strictProdRouter,
      "GET",
      "/session",
      {},
      { origin: "http://localhost:5173", "x-codetraxis-client": "web-ui" }
    );
    assert.equal(devBlockedInProd.status, 403);

    // 3. Same hostname but different port -> rejected
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "http://127.0.0.1:4444", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );

    // 4. localhost vs 127.0.0.1 mismatch -> rejected unless explicitly configured
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "http://localhost:3333", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );
    const dualPolicy = createUiOriginPolicy({
      port: 3333,
      isDevelopment: false,
      explicitOrigins: ["http://127.0.0.1:3333", "http://localhost:3333"],
    });
    assert.equal(dualPolicy.isAllowedOrigin("http://localhost:3333"), true);

    // 5. HTTP vs HTTPS mismatch -> rejected
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "https://127.0.0.1:3333", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );

    // 6. Arbitrary localhost port -> rejected (both session endpoint & shared CORS validator)
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "http://localhost:9999", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );
    assert.equal(strictSingleProdPolicy.validateCorsOrigin("http://localhost:9999").allowed, false);
    assert.equal(strictSingleProdPolicy.validateCorsOrigin("http://127.0.0.1:8080").allowed, false);

    // 7. External origin -> rejected
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "https://evil.example", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { origin: "null", "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );

    // 8. Missing Origin -> rejected for browser session bootstrap (even with spoofed headers)
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          { "x-codetraxis-client": "web-ui" }
        )
      ).status,
      403
    );

    // 9. Spoofed X-CodeTraxis-Client header -> insufficient without allowed Origin
    assert.equal(
      (
        await invokeRouter(
          strictProdRouter,
          "GET",
          "/session",
          {},
          {
            origin: "http://localhost:8888",
            "x-codetraxis-client": "web-ui",
            "sec-fetch-site": "same-site",
          }
        )
      ).status,
      403
    );

    // Non-loopback Host & missing Host -> 403
    assert.equal(
      (
        await invokeRouter(strictProdRouter, "GET", "/available", {}, { host: "evil.example:3333" })
      ).status,
      403
    );
    assert.equal(
      (await invokeRouter(strictProdRouter, "GET", "/available", {}, { host: undefined })).status,
      403
    );

    // 10 & 11. Valid Bearer vs missing / wrong / expired Bearer on POST /open
    const router = strictProdRouter;
    const missingAuth = await invokeRouter(
      router,
      "POST",
      "/open",
      { projectId: "proj-runtime-1", relativePath: "src/index.ts" },
      { origin: "http://127.0.0.1:3333" }
    );
    assert.equal(missingAuth.status, 401);
    assert.ok(String(missingAuth.headers["www-authenticate"] || "").includes("Bearer"));

    const wrongAuth = await invokeRouter(
      router,
      "POST",
      "/open",
      { projectId: "proj-runtime-1", relativePath: "src/index.ts" },
      { origin: "http://127.0.0.1:3333", authorization: "Bearer wrong-token" }
    );
    assert.equal(wrongAuth.status, 401);

    const expiredRouter = createEditorRoutes(fakeLifecycle, {
      securityConfig: { token: "expired-tok", expiresAtMs: Date.now() - 1000 },
      originPolicy: strictSingleProdPolicy,
    });
    const expiredOpen = await invokeRouter(
      expiredRouter,
      "POST",
      "/open",
      { projectId: "proj-runtime-1", relativePath: "src/index.ts" },
      { origin: "http://127.0.0.1:3333", authorization: "Bearer expired-tok" }
    );
    assert.equal(expiredOpen.status, 401);

    // Authorized request from allowed origin + valid Bearer passes auth and reaches path/CSRF guards
    const authedMissingFile = await invokeRouter(
      router,
      "POST",
      "/open",
      { projectId: "proj-runtime-1", relativePath: "src/does-not-exist.ts" },
      { origin: "http://127.0.0.1:3333", authorization: "Bearer secret-cap-token" }
    );
    assert.equal(authedMissingFile.status, 404, "Valid token + allowed origin passes auth to file resolution");

    // Cross-site Fetch Metadata & external Referer blocked even with valid Bearer token
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { relativePath: "src/index.ts" },
          {
            origin: "http://127.0.0.1:3333",
            "sec-fetch-site": "cross-site",
            authorization: "Bearer secret-cap-token",
          }
        )
      ).status,
      403
    );
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { relativePath: "src/index.ts" },
          {
            origin: "http://127.0.0.1:3333",
            referer: "https://evil.example/form.html",
            authorization: "Bearer secret-cap-token",
          }
        )
      ).status,
      403
    );

    // Form CSRF non-JSON content-type blocked
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { relativePath: "src/index.ts" },
          {
            origin: "http://127.0.0.1:3333",
            "content-type": "application/x-www-form-urlencoded",
            authorization: "Bearer secret-cap-token",
          }
        )
      ).status,
      415
    );

    // Invalid body shapes / field types with valid Bearer token
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { projectId: "proj-runtime-1", relativePath: "src/index.ts", line: -1 },
          { origin: "http://127.0.0.1:3333", authorization: "Bearer secret-cap-token" }
        )
      ).status,
      400
    );
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { projectId: "proj-runtime-1", relativePath: "src/index.ts", editorId: 123 },
          { origin: "http://127.0.0.1:3333", authorization: "Bearer secret-cap-token" }
        )
      ).status,
      400
    );
    assert.equal(
      (
        await invokeRouter(
          router,
          "POST",
          "/open",
          { projectId: "proj-runtime-1", relativePath: "../../etc/passwd" },
          { origin: "http://127.0.0.1:3333", authorization: "Bearer secret-cap-token" }
        )
      ).status,
      403
    );

    console.log("[5/5] Real host capability states & non-launching CLI flag checks...");
    const { execFileSync } = require("node:child_process");
    const routeAvail = await invokeRouter(router, "GET", "/available");
    assert.equal(routeAvail.status, 200);
    assert.ok(Array.isArray(routeAvail.body.editors) && routeAvail.body.editors.length === 7);
    const agyHost = routeAvail.body.editors.find((e) => e.id === "antigravity");
    if (agyHost && agyHost.appInstalled) {
      assert.equal(agyHost.cliAvailable, false, "Antigravity app-only install must not claim verified CLI");
      assert.equal(agyHost.available, false, "Antigravity app-only install must not report available=true");
      assert.equal(agyHost.supportLevel, "app_only_unverified");
    }
    console.log(
      "  Host editor capabilities:",
      routeAvail.body.editors
        .map((e) => `${e.id}:${e.supportLevel}(app=${e.appInstalled},cli=${e.cliAvailable})`)
        .join(", "),
      "| origin:",
      routeAvail.body.detectedOriginEditorId || "none",
      `(${routeAvail.body.detectionSource})`,
      "| fallback:",
      routeAvail.body.fallbackEditorId || "none"
    );

    // Non-launching --help CLI flag validation for installed Electron CLI wrappers (VS Code / Cursor)
    for (const editor of routeAvail.body.editors) {
      if (!editor.available || !editor.executable) continue;
      if (editor.id === "vscode" || editor.id === "cursor") {
        const helpOut = execFileSync(editor.executable, ["--help"], {
          encoding: "utf8",
          timeout: 8000,
        });
        assert.ok(
          helpOut.includes("--goto"),
          `Installed ${editor.label} CLI at ${editor.executable} must document --goto support`
        );
        console.log(`  Verified ${editor.label} CLI (--help documents --goto): ${editor.executable}`);
      }
    }

    console.log("ALL External Editor backend security & launch tests PASSED.");
  } finally {
    rmSafe(TEST_CACHE_ROOT);
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
