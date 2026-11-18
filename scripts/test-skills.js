/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const {
  ProjectLifecycleController,
  PROJECT_DISCOVERY_STAGE_ID,
  KNOWLEDGE_INDEX_STAGE_ID,
  ApproxCharTokenCounter,
} = require("../server/dist/utils/indexer");
const {
  SKILL_NAME,
  SKILL_TEMPLATE_VERSION,
  LOCAL_API_PREFIX,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
  generateSkillBundle,
  installSkillForClients,
  updateInstalledSkills,
  uninstallSkillForClients,
  getSkillStatusReport,
  getClientSkillDir,
  resolveRegisteredProject,
} = require("../server/dist/skills");

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-p8r-${label}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function writeFileSyncEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function waitForProjectIndexed(lifecycle, projectRoot, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot);
      if (st.stages[KNOWLEDGE_INDEX_STAGE_ID]?.status === "completed") return st;
    } catch {
      // ignore while starting
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("waitForProjectIndexed timeout");
}

function parseFrontmatter(markdown) {
  assert.ok(markdown.startsWith("---\n"), "SKILL.md must start with YAML frontmatter '---'");
  const endIdx = markdown.indexOf("\n---\n", 4);
  assert.ok(endIdx > 4, "SKILL.md frontmatter must be closed cleanly");
  const rawYaml = markdown.slice(4, endIdx);
  const fields = {};
  for (const line of rawYaml.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  return fields;
}

function runQueryCli(scriptPath, args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [scriptPath, ...args], {
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

async function testSkillFormatGenerationAndInstallation() {
  const tmp = makeTempDir("format-install");
  const repoRoot = path.join(tmp, "repo");
  const customOutside = path.join(tmp, "outside");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(customOutside, { recursive: true });

  // 1. Wrong basename rejected
  assert.throws(
    () =>
      generateSkillBundle({
        outputDir: path.join(tmp, "wrong-skill-dir-name"),
      }),
    /must match skill name/
  );

  // 2. Invalid projectId rejected
  assert.throws(
    () =>
      generateSkillBundle({
        outputDir: path.join(tmp, SKILL_NAME),
        projectId: "../escape/id",
      }),
    /Invalid projectId/
  );

  // 3. Valid generation & format checks
  const bundleDir = path.join(tmp, "generated", SKILL_NAME);
  const genRes = generateSkillBundle({
    outputDir: bundleDir,
    projectId: "proj_12345",
    runtimeDir: path.join(tmp, "nonexistent-runtime"),
  });
  assert.equal(genRes.skillName, SKILL_NAME);
  assert.equal(genRes.projectId, "proj_12345");

  const expectedRelFiles = [
    "SKILL.md",
    "scripts/codetraxis.mjs",
    "scripts/config.mjs",
    "scripts/auth.mjs",
    "scripts/apiClient.mjs",
    "scripts/output.mjs",
    "scripts/errors.mjs",
    "scripts/commands/status.mjs",
    "scripts/commands/project.mjs",
    "scripts/commands/indexing.mjs",
    "scripts/commands/context.mjs",
    "scripts/commands/knowledge.mjs",
    "scripts/commands/symbols.mjs",
    "scripts/commands/graph.mjs",
    "scripts/commands/runtime.mjs",
    "references/cli-commands.md",
    "references/response-schema.md",
    "references/workflows.md",
    "metadata.json",
  ];
  for (const rel of expectedRelFiles) {
    assert.ok(fs.existsSync(path.join(bundleDir, rel)), `Missing Skill file: ${rel}`);
  }

  // Check canonical hash equality (no independent duplicate CLI copies)
  const canonicalCliRoot = path.resolve(__dirname, "../codetraxisAgent/ai/cli");
  for (const rel of expectedRelFiles.filter((r) => r.startsWith("scripts/"))) {
    const cliRel = rel.slice("scripts/".length);
    assert.equal(
      fs.readFileSync(path.join(bundleDir, rel), "utf8"),
      fs.readFileSync(path.join(canonicalCliRoot, cliRel), "utf8"),
      `Bundled CLI file ${rel} must match canonical codetraxisAgent/ai/cli/${cliRel}`
    );
  }

  // Frontmatter & compact disclosure checks
  const skillMd = fs.readFileSync(path.join(bundleDir, "SKILL.md"), "utf8");
  const fm = parseFrontmatter(skillMd);
  assert.equal(fm.name, SKILL_NAME);
  assert.equal(SKILL_NAME, "codetraxis");
  assert.ok(fm.description && fm.description.length > 20 && fm.description.length <= 1024);
  assert.ok(Buffer.byteLength(skillMd, "utf8") < 6 * 1024, "SKILL.md must stay compact");

  // Ensure no secrets or local absolute paths exist in any generated file
  for (const rel of expectedRelFiles) {
    const body = fs.readFileSync(path.join(bundleDir, rel), "utf8");
    assert.ok(!body.includes(os.homedir()), `${rel} must not contain user home path`);
    assert.ok(!body.includes(repoRoot), `${rel} must not contain repo path`);
    if (!rel.startsWith("scripts/")) {
      assert.ok(!body.includes("Bearer "), `${rel} must not embed auth headers or tokens`);
    }
  }

  const meta = JSON.parse(fs.readFileSync(path.join(bundleDir, "metadata.json"), "utf8"));
  assert.equal(meta.skillName, SKILL_NAME);
  assert.equal(meta.skillVersion, SKILL_TEMPLATE_VERSION);
  assert.equal(meta.projectId, "proj_12345");

  // Idempotent regeneration passes cleanly when unmodified
  generateSkillBundle({ outputDir: bundleDir, projectId: "proj_12345" });

  // 4. Shared Skill Ownership & reference counting: codex + antigravity share .agents/skills/codetraxis
  const codexOnlyRes = installSkillForClients({
    projectRoot: repoRoot,
    client: "codex",
    projectId: "proj_abc",
  });
  assert.equal(codexOnlyRes.length, 1);
  let sharedStatus = await getSkillStatusReport({ projectRoot: repoRoot, runtimeDir: path.join(tmp, "none") });
  assert.equal(sharedStatus.clients.find((c) => c.client === "codex").installed, true);
  assert.equal(sharedStatus.clients.find((c) => c.client === "antigravity").installed, false);

  // Adding antigravity records both owners in metadata.json cleanly
  installSkillForClients({ projectRoot: repoRoot, client: "antigravity", projectId: "proj_abc" });
  const sharedMeta = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".agents/skills/codetraxis/metadata.json"), "utf8")
  );
  assert.deepEqual(sharedMeta.installedForClients.sort(), ["antigravity", "codex"]);

  // Modifying SKILL.md -> uninstalling ONLY codex dereferences codex WITHOUT deleting antigravity's files!
  fs.appendFileSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md"), "\n# Shared team note\n");
  const codexRemove = uninstallSkillForClients({ projectRoot: repoRoot, client: "codex" });
  assert.equal(codexRemove[0].action, "dereferenced");
  assert.deepEqual(codexRemove[0].remainingClients, ["antigravity"]);
  assert.equal(codexRemove[0].removedFiles.length, 0);
  assert.ok(fs.existsSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md")));
  sharedStatus = await getSkillStatusReport({ projectRoot: repoRoot, runtimeDir: path.join(tmp, "none") });
  assert.equal(sharedStatus.clients.find((c) => c.client === "codex").installed, false);
  assert.equal(sharedStatus.clients.find((c) => c.client === "antigravity").installed, true);

  // Repeat install + custom user note + upgrade preserving modifications -> remove last owner cleanly
  const sharedNotesPath = path.join(repoRoot, ".agents/skills/codetraxis/user-notes.md");
  writeFileSyncEnsure(sharedNotesPath, "team custom guide");
  updateInstalledSkills({ projectRoot: repoRoot, client: "antigravity", force: true });
  installSkillForClients({ projectRoot: repoRoot, client: "codex", projectId: "proj_abc" });
  updateInstalledSkills({ projectRoot: repoRoot }); // upgrade/up_to_date check preserves both
  const sharedMetaAfterRepeat = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".agents/skills/codetraxis/metadata.json"), "utf8")
  );
  assert.deepEqual(sharedMetaAfterRepeat.installedForClients.sort(), ["antigravity", "codex"]);

  // Modify SKILL.md -> remove antigravity (still shared, files remain), then preserveModified on last owner codex
  fs.appendFileSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md"), "\n# Keep note\n");
  const agRemove = uninstallSkillForClients({ projectRoot: repoRoot, client: "antigravity" });
  assert.equal(agRemove[0].action, "dereferenced");
  assert.ok(fs.existsSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md")));

  const lastPreserve = uninstallSkillForClients({
    projectRoot: repoRoot,
    client: "codex",
    preserveModified: true,
  });
  assert.equal(lastPreserve[0].action, "uninstalled");
  assert.equal(lastPreserve[0].preservedModifiedFiles.includes("SKILL.md"), true);
  assert.equal(lastPreserve[0].preservedCustomFiles.includes("user-notes.md"), true);
  assert.ok(fs.existsSync(sharedNotesPath));
  assert.ok(fs.existsSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md")));

  // Reinstall cleanly with force and perform full final removal
  installSkillForClients({ projectRoot: repoRoot, client: "codex", projectId: "proj_abc", force: true });
  fs.unlinkSync(sharedNotesPath);
  uninstallSkillForClients({ projectRoot: repoRoot, client: "codex" });
  assert.equal(fs.existsSync(path.join(repoRoot, ".agents/skills/codetraxis")), false);

  // 4b. Install to codex, claude, cursor, kiro, antigravity + dry-run + custom conflict safety
  const dryRes = installSkillForClients({
    projectRoot: repoRoot,
    client: "all",
    projectId: "proj_abc",
    dryRun: true,
  });
  assert.equal(dryRes.length, 5);
  assert.equal(fs.existsSync(getClientSkillDir(repoRoot, "cursor")), false);

  const installRes = installSkillForClients({
    projectRoot: repoRoot,
    client: "all",
    projectId: "proj_abc",
  });
  assert.equal(installRes.length, 5);
  assert.ok(fs.existsSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md")));
  assert.ok(fs.existsSync(path.join(repoRoot, ".claude/skills/codetraxis/SKILL.md")));
  assert.ok(fs.existsSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md")));
  assert.ok(fs.existsSync(path.join(repoRoot, ".kiro/skills/codetraxis/SKILL.md")));
  assert.ok(installRes.every((entry) => entry.verification && entry.verification.discoverable === true));

  // Verify CWD-independent workspace-relative CLI invocation paths inside every generated SKILL.md
  assert.ok(
    fs.readFileSync(path.join(repoRoot, ".agents/skills/codetraxis/SKILL.md"), "utf8")
      .includes("node .agents/skills/codetraxis/scripts/codetraxis.mjs status")
  );
  assert.ok(
    fs.readFileSync(path.join(repoRoot, ".claude/skills/codetraxis/SKILL.md"), "utf8")
      .includes("node .claude/skills/codetraxis/scripts/codetraxis.mjs status")
  );
  assert.ok(
    fs.readFileSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md"), "utf8")
      .includes("node .cursor/skills/codetraxis/scripts/codetraxis.mjs status")
  );
  assert.ok(
    fs.readFileSync(path.join(repoRoot, ".kiro/skills/codetraxis/SKILL.md"), "utf8")
      .includes("node .kiro/skills/codetraxis/scripts/codetraxis.mjs status")
  );

  // Add unrelated sibling skill + custom user file inside Cursor skill folder
  const unrelatedSkill = path.join(repoRoot, ".cursor/skills/my-custom-skill/SKILL.md");
  writeFileSyncEnsure(unrelatedSkill, "---\nname: my-custom-skill\ndescription: User skill\n---\n");

  // Modify SKILL.md -> update & uninstall must refuse without --force / preserveModified
  fs.appendFileSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md"), "\n# Custom note\n");
  assert.throws(
    () => updateInstalledSkills({ projectRoot: repoRoot, client: "cursor" }),
    /user-modified files/
  );
  assert.throws(
    () => uninstallSkillForClients({ projectRoot: repoRoot, client: "cursor" }),
    /user-modified/
  );

  // preserveModified leaves user-modified file untouched and removes unmodified managed files
  const preserveRes = uninstallSkillForClients({
    projectRoot: repoRoot,
    client: "cursor",
    preserveModified: true,
  });
  assert.equal(preserveRes[0].preservedModifiedFiles.includes("SKILL.md"), true);
  assert.equal(fs.existsSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, ".cursor/skills/codetraxis/scripts/codetraxis.mjs")), false);

  // Clean reinstall + forced update overwrite
  installSkillForClients({ projectRoot: repoRoot, client: "cursor", projectId: "proj_abc", force: true });
  fs.appendFileSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md"), "\n# Custom note 2\n");
  const forcedUpdate = updateInstalledSkills({ projectRoot: repoRoot, client: "cursor", force: true });
  assert.equal(forcedUpdate[0].action, "updated");

  // Check up_to_date path when clean
  const secondUpdate = updateInstalledSkills({ projectRoot: repoRoot, client: "kiro" });
  assert.equal(secondUpdate[0].action, "up_to_date");

  // Add custom note file inside managed dir + verify uninstall preserves BOTH custom file & sibling skill!
  const userExtraInside = path.join(repoRoot, ".cursor/skills/codetraxis/notes.local.md");
  writeFileSyncEnsure(userExtraInside, "keep me");
  const unRes = uninstallSkillForClients({ projectRoot: repoRoot, client: "cursor" });
  assert.equal(unRes[0].preservedCustomFiles.includes("notes.local.md"), true);
  assert.equal(fs.existsSync(userExtraInside), true);
  assert.equal(fs.existsSync(unrelatedSkill), true);
  assert.equal(fs.existsSync(path.join(repoRoot, ".cursor/skills/codetraxis/SKILL.md")), false);

  // Refuse uninstalling unmanaged directory
  assert.throws(
    () => uninstallSkillForClients({ projectRoot: repoRoot, client: "cursor" }),
    /not managed by CodeTraxis/
  );

  // Clean kiro uninstall removes empty folder cleanly
  uninstallSkillForClients({ projectRoot: repoRoot, client: "kiro" });
  assert.equal(fs.existsSync(path.join(repoRoot, ".kiro/skills/codetraxis")), false);

  // Check symlink protection inside target skill parent dir
  const claudeSymlinkEscape = path.join(repoRoot, ".claude/skills/codetraxis/escape-link");
  try {
    fs.symlinkSync(customOutside, claudeSymlinkEscape);
    assert.throws(
      () => uninstallSkillForClients({ projectRoot: repoRoot, client: "claude" }),
      /Symlink|symlink/
    );
    fs.unlinkSync(claudeSymlinkEscape);
  } catch {
    // ignore environments restricting symlink creation
  }

  // Check status report (codex + antigravity share .agents/skills/codetraxis; claude remains installed)
  const statusReport = await getSkillStatusReport({ projectRoot: repoRoot, runtimeDir: path.join(tmp, "none") });
  const antigravityEntry = statusReport.clients.find((c) => c.client === "antigravity");
  const codexEntry = statusReport.clients.find((c) => c.client === "codex");
  const claudeEntry = statusReport.clients.find((c) => c.client === "claude");
  assert.equal(antigravityEntry.installed, true);
  assert.equal(codexEntry.installed, true);
  assert.equal(claudeEntry.installed, true);

  // 5. Verify root CLI `node bin/cli.js skill ...` commands
  const cliPath = path.resolve(__dirname, "../bin/cli.js");
  const cliHelp = execFileSync("node", [cliPath, "skill", "--help"], { encoding: "utf8" });
  assert.ok(cliHelp.includes("codetraxis skill generate"));
  const cliProj = path.join(tmp, "cli-proj");
  fs.mkdirSync(cliProj, { recursive: true });
  execFileSync("node", [cliPath, "skill", "generate", "--project", cliProj], { encoding: "utf8" });
  execFileSync("node", [cliPath, "skill", "install", "--client", "cursor", "--project", cliProj], {
    encoding: "utf8",
  });
  const cliStatus = JSON.parse(
    execFileSync("node", [cliPath, "skill", "status", "--project", cliProj, "--json"], {
      encoding: "utf8",
    })
  );
  assert.equal(cliStatus.clients.find((c) => c.client === "cursor").installed, true);
  execFileSync("node", [cliPath, "skill", "uninstall", "--client", "cursor", "--project", cliProj], {
    encoding: "utf8",
  });
  assert.equal(fs.existsSync(path.join(cliProj, ".cursor/skills/codetraxis")), false);

  rmSafe(tmp);
  console.log("[PASS] Skill format, generator, conflict safety, client install/update/uninstall & CLI");
}

async function testLocalApiSecurityCliAndIntegration() {
  const tmp = makeTempDir("api-int");
  const dataDir = path.join(tmp, "appdata");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "app");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  writeFileSyncEnsure(path.join(outsideDir, "host-secret.txt"), "HOST_SECRET=outside_only_999\n");
  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "skills-test-app", dependencies: { express: "^5.2.1" } })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "README.md"),
    "# Skills Test App\nAuthentication uses verifyToken and loginController.\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, ".env"),
    "JWT_SECRET=super_secret_env_999\nDB_PASS=secret_db_123\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "secrets/key.pem"),
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEY\n-----END RSA PRIVATE KEY-----\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/auth/tokenService.ts"),
    [
      "export function verifyToken(token: string): boolean {",
      "  const fallback = 'sk_live_0123456789abcdef9999';",
      "  return token.startsWith('ok_') && Boolean(fallback);",
      "}",
      "export function signToken(uid: string): string {",
      "  return `ok_${uid}`;",
      "}",
      "export const refreshToken = (uid: string): string => `ok_${uid}`;",
      "",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/routes/loginController.ts"),
    [
      "import { verifyToken, signToken } from '../auth/tokenService';",
      "export function handleLogin(uid: string, token: string) {",
      "  return verifyToken(token) ? { token: signToken(uid) } : { error: 'denied' };",
      "}",
      "",
    ].join("\n")
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/index.ts"),
    [
      "import express from 'express';",
      "import { handleLogin } from './routes/loginController';",
      "export function startApp() {",
      "  const app = express();",
      "  return { app, handleLogin };",
      "}",
      "",
    ].join("\n")
  );
  try {
    fs.symlinkSync(path.join(outsideDir, "host-secret.txt"), path.join(projectRoot, "src/escape.ts"));
  } catch {
    // ignore symlink-restricted environments
  }

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const pStatus = await waitForProjectIndexed(lifecycle, projectRoot);
  const projectId = pStatus.projectId;

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [projectId],
    rateLimitWindowMs: 10_000,
    rateLimitMaxRequests: 150,
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);
  // Confirm NO /mcp endpoint exists!
  app.use((_req, res) => {
    res.status(404).json({ notFound: true });
  });

  const baseUrl = `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`;
  const token = securityConfig.token;

  const [installed] = installSkillForClients({
    projectRoot,
    client: "cursor",
    projectId,
    runtimeDir,
  });
  const queryScript = path.join(installed.targetDir, "scripts", "codetraxis.mjs");

  try {
    // 1. Verify /mcp is completely absent & runtime descriptor permissions are 0600 outside repo
    const mcpCheck = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" });
    assert.equal(mcpCheck.status, 404);
    assert.ok(fs.existsSync(securityConfig.runtimeInfoPath));
    const statMode = fs.statSync(securityConfig.runtimeInfoPath).mode & 0o777;
    assert.equal(statMode, 0o600);

    // 2. Verify HTTP security controls: no token (401), invalid token (401), bad Origin/Host (403)
    const noAuth = await fetch(`${baseUrl}/status`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`${baseUrl}/status`, {
      headers: { Authorization: "Bearer invalid-secret" },
    });
    assert.equal(badAuth.status, 401);
    const badOrigin = await fetch(`${baseUrl}/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example.com" },
    });
    assert.equal(badOrigin.status, 403);

    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `${LOCAL_API_PREFIX}/status`,
          method: "GET",
          headers: {
            Host: "evil.example.com:3333",
            Authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          assert.equal(res.statusCode, 403);
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end();
    });

    // Oversized body rejected cleanly (413)
    const bigBody = JSON.stringify({ query: "x".repeat(300 * 1024) });
    const bigRes = await fetch(`${baseUrl}/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: bigBody,
    });
    assert.equal(bigRes.status, 413);

    // Traversal, symlink escape & sensitive path rejected cleanly (403)
    for (const badPath of ["../../etc/passwd", "/etc/passwd", ".env", "secrets/key.pem", "src/escape.ts"]) {
      const r = await fetch(`${baseUrl}/files/context`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ relativePath: badPath }),
      });
      assert.equal(r.status, 403, `Expected 403 for forbidden path ${badPath}`);
    }

    // Wrong projectId / path chars rejected
    const wrongProj = await fetch(`${baseUrl}/status?projectId=unknown_proj_id`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(wrongProj.status, 404);
    assert.equal((await wrongProj.json()).error.code, "PROJECT_NOT_REGISTERED");

    const pathProj = await fetch(`${baseUrl}/status?projectId=../bad`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(pathProj.status, 400);

    // 3. Test ALL Helper CLI subcommands using runtimeDir auto-discovery (NO token in Skill dir!)
    // Wait briefly for watcher to settle from installing .cursor/skills inside projectRoot above.
    await new Promise((r) => setTimeout(r, 450));
    await waitForProjectIndexed(lifecycle, projectRoot);
    const discBefore = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot).stages[PROJECT_DISCOVERY_STAGE_ID];
    const tokenFileMtimeBefore = fs.statSync(path.join(projectRoot, "src/auth/tokenService.ts")).mtimeMs;
    const cliEnv = { CODETRAXIS_RUNTIME_DIR: runtimeDir };

    const cliStatus = JSON.parse((await runQueryCli(queryScript, ["status"], cliEnv)).stdout);
    assert.equal(cliStatus.success, true);
    assert.equal(cliStatus.command, "status");
    assert.equal(cliStatus.data.indexingReady, true);
    assert.equal(cliStatus.data.projectId, projectId);
    assert.equal(cliStatus.data.storage.dbPath, undefined);
    assert.equal(cliStatus.data.storage.canonicalRoot, undefined);

    const cliOverview = JSON.parse(
      (await runQueryCli(queryScript, ["project", "overview", "--max-tokens", "1800"], cliEnv)).stdout
    );
    assert.equal(cliOverview.success, true);
    assert.equal(cliOverview.command, "project.overview");
    assert.ok(cliOverview.data.architectureUnits.length > 0);

    const cliSearch = JSON.parse(
      (await runQueryCli(queryScript, ["knowledge", "search", "verifyToken", "--types", "symbol,file"], cliEnv)).stdout
    );
    assert.equal(cliSearch.success, true);
    assert.ok(cliSearch.data.items.some((c) => c.title.includes("verifyToken")));
    assert.ok(!cliSearch.data.items.some((c) => c.relativePath === ".env"));

    const cliSymSearch = JSON.parse(
      (await runQueryCli(queryScript, ["symbols", "find", "verifyToken", "--exported-only"], cliEnv)).stdout
    );
    assert.equal(cliSymSearch.success, true);
    assert.equal(cliSymSearch.data.totalMatched, 1);
    assert.equal(cliSymSearch.data.matches[0].matchTier, "exact_case");
    const symId = cliSymSearch.data.matches[0].symbolId;

    const cliTokenSymSearch = JSON.parse(
      (await runQueryCli(queryScript, ["symbols", "find", "token", "--exported-only", "--kind", "function", "--limit", "5"], cliEnv)).stdout
    );
    assert.equal(cliTokenSymSearch.success, true);
    const verifyHit = cliTokenSymSearch.data.matches.find((m) => m.name === "verifyToken");
    assert.ok(verifyHit, "Lowercase token search 'token' with SQL filters must return verifyToken");
    assert.equal(verifyHit.matchTier, "token");
    assert.ok(
      cliTokenSymSearch.data.matches.some((m) => m.name === "refreshToken" && m.kind === "arrow_function"),
      "--kind function must match arrow_function as well as function"
    );

    const cliEmptyKindSearch = JSON.parse(
      (await runQueryCli(queryScript, ["symbols", "find", "token", "--kind", "class", "--exported-only"], cliEnv)).stdout
    );
    assert.equal(cliEmptyKindSearch.success, true);
    assert.equal(cliEmptyKindSearch.data.totalMatched, 0);
    assert.ok(Array.isArray(cliEmptyKindSearch.data.availableKinds));
    assert.ok(cliEmptyKindSearch.data.availableKinds.includes("function"));
    assert.ok(cliEmptyKindSearch.data.availableKinds.includes("arrow_function"));

    const cliNocaseSymSearch = JSON.parse(
      (await runQueryCli(queryScript, ["symbols", "find", "verifytoken", "--exported-only", "--limit", "200"], cliEnv)).stdout
    );
    assert.equal(cliNocaseSymSearch.success, true);
    assert.equal(cliNocaseSymSearch.data.matches[0].name, "verifyToken");
    assert.equal(cliNocaseSymSearch.data.matches[0].matchTier, "exact_nocase");

    const cliSymById = JSON.parse((await runQueryCli(queryScript, ["symbols", "context", "--id", symId], cliEnv)).stdout);
    assert.equal(cliSymById.success, true);
    assert.equal(cliSymById.data.symbol.name, "verifyToken");
    const excerptText = cliSymById.data.excerpts.map((e) => e.text).join("\n");
    assert.ok(!excerptText.includes("sk_live_0123456789abcdef9999"));
    assert.ok(excerptText.includes("[REDACTED]"));

    const cliFile = JSON.parse(
      (await runQueryCli(queryScript, ["file", "context", "--path", "src/routes/loginController.ts"], cliEnv)).stdout
    );
    assert.equal(cliFile.success, true);
    assert.equal(cliFile.data.file.relativePath, "src/routes/loginController.ts");

    const cliDeps = JSON.parse(
      (await runQueryCli(queryScript, ["graph", "dependencies", "--path", "src/routes/loginController.ts"], cliEnv)).stdout
    );
    assert.equal(cliDeps.success, true);
    assert.ok(cliDeps.data.nodes.some((n) => n.relativePath === "src/auth/tokenService.ts"));

    const cliDependents = JSON.parse(
      (await runQueryCli(queryScript, ["graph", "dependents", "--path", "src/auth/tokenService.ts"], cliEnv)).stdout
    );
    assert.equal(cliDependents.success, true);
    assert.ok(cliDependents.data.nodes.some((n) => n.relativePath === "src/routes/loginController.ts"));

    const cliGraphPath = JSON.parse(
      (await runQueryCli(
        queryScript,
        ["graph", "path", "--from", "src/index.ts", "--to", "src/auth/tokenService.ts", "--depth", "4"],
        cliEnv
      )).stdout
    );
    assert.equal(cliGraphPath.success, true);
    assert.equal(cliGraphPath.data.found, true);
    assert.equal(cliGraphPath.data.hopCount, 2);

    const cliRawStdout = (await runQueryCli(
      queryScript,
      [
        "context",
        "build",
        "--task",
        "token verification",
        "--focus-paths",
        "src/auth/tokenService.ts",
        "--focus-symbols",
        "verifyToken",
        "--max-tokens",
        "2500",
      ],
      cliEnv
    )).stdout;
    assert.ok(!cliRawStdout.trim().includes("\n"), "Default CLI output must be single-line minified JSON");
    const cliContext = JSON.parse(cliRawStdout);
    assert.equal(cliContext.success, true);
    assert.equal(cliContext.data.context.citations, undefined, "citations must be omitted unless --explain is passed");
    assert.ok(
      cliContext.data.context.relevantSymbols.every((s) => s.relativePath && s.lineRange && s.relevanceReasons === undefined),
      "relevantSymbols must retain path and lineRange while omitting relevanceReasons without --explain"
    );
    assert.ok(!JSON.stringify(cliContext).includes("super_secret_env_999"));

    const cliExplainJson = JSON.parse(
      (await runQueryCli(
        queryScript,
        [
          "context",
          "build",
          "--task",
          "token verification",
          "--explain",
          "--max-tokens",
          "2500",
        ],
        cliEnv
      )).stdout
    );
    assert.ok(cliExplainJson.data.context.citations.length > 0, "--explain must restore citations");
    assert.ok(
      cliExplainJson.data.context.relevantSymbols.every((s) => Array.isArray(s.relevanceReasons)),
      "--explain must restore relevanceReasons"
    );

    // API-level check: POST /context returns server-derived ContextPack.relevantFiles even when unitTypes=["symbol"]
    const apiSymCtxRes = await fetch(`${baseUrl}/context`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        projectId,
        query: "verifyToken",
        unitTypes: ["symbol"],
        maxTokens: 2000,
      }),
    });
    assert.equal(apiSymCtxRes.status, 200);
    const apiSymCtxBody = await apiSymCtxRes.json();
    assert.ok(
      Array.isArray(apiSymCtxBody.contextPack.relevantFiles) &&
        apiSymCtxBody.contextPack.relevantFiles.length > 0 &&
        apiSymCtxBody.contextPack.relevantFiles.length <= 8,
      "Local API ContextPack must expose server-derived relevantFiles (1..8)"
    );
    assert.ok(
      apiSymCtxBody.contextPack.relevantFiles.some((f) => f.relativePath === "src/auth/tokenService.ts")
    );

    // Copied Skill with mismatched projectId must fail strictly!
    const badBinding = await runQueryCli(queryScript, ["status", "--project-id", "other_project_999"], cliEnv);
    assert.equal(badBinding.status, 5);
    assert.equal(JSON.parse(badBinding.stdout).error.code, "PROJECT_NOT_REGISTERED");

    // Multi-project resolver check
    assert.throws(
      () =>
        resolveRegisteredProject({
          listOpenProjects: () => [
            { projectRoot, canonicalRoot: projectRoot, projectName: "app", projectId: "a", runtimeProjectId: "a" },
            { projectRoot: outsideDir, canonicalRoot: outsideDir, projectName: "b", projectId: "b", runtimeProjectId: "b" },
          ],
          pipelineManager: lifecycle.pipelineManager,
        }),
      /Specify projectId/
    );

    // Invalid CLI args & unavailable server check
    const badCli = await runQueryCli(queryScript, ["unknown-cmd"], cliEnv);
    assert.equal(badCli.status, 2);
    assert.equal(JSON.parse(badCli.stdout).error.code, "UNKNOWN_COMMAND");
    const unavailCli = await runQueryCli(queryScript, ["status"], {
      CODETRAXIS_RUNTIME_DIR: path.join(tmp, "missing-runtime"),
    });
    assert.equal(unavailCli.status, 3);
    assert.equal(JSON.parse(unavailCli.stdout).error.code, "SERVER_UNAVAILABLE");

    // Verify ZERO rescans & ZERO workspace file modifications occurred
    const discAfter = lifecycle.pipelineManager.getProjectPipelineStatus(projectRoot).stages[PROJECT_DISCOVERY_STAGE_ID];
    assert.equal(discAfter.startedAtMs, discBefore.startedAtMs);
    assert.equal(discAfter.outputRevision, discBefore.outputRevision);
    assert.equal(fs.statSync(path.join(projectRoot, "src/auth/tokenService.ts")).mtimeMs, tokenFileMtimeBefore);

    // 4. Stale index detection via Skill CLI
    lifecycle.pipelineManager.pauseProjectIndexing(projectRoot);
    await lifecycle.pipelineManager.invalidateStage(projectRoot, KNOWLEDGE_INDEX_STAGE_ID, "file_change");
    const staleRes = await runQueryCli(queryScript, ["status"], cliEnv);
    assert.equal(staleRes.status, 0);
    assert.equal(JSON.parse(staleRes.stdout).data.activeProject.stale, true);
    assert.ok(staleRes.stderr.includes("stale"));
    lifecycle.pipelineManager.resumeProjectIndexing(projectRoot);

    // 5. Expired runtime file rejected cleanly by CLI + server expiration enforcement
    for (const fileName of fs.readdirSync(runtimeDir)) {
      if (!fileName.endsWith(".json")) continue;
      const p = path.join(runtimeDir, fileName);
      const activeData = JSON.parse(fs.readFileSync(p, "utf8"));
      fs.writeFileSync(p, JSON.stringify({ ...activeData, expiresAtMs: Date.now() - 10_000 }));
    }
    const expCli = await runQueryCli(queryScript, ["status"], cliEnv);
    assert.equal(expCli.status, 4);
    assert.equal(JSON.parse(expCli.stdout).error.code, "RUNTIME_EXPIRED");

    // Rate limiting check (spoofing different X-CodeTraxis-Client header MUST NOT bypass rate limit)
    let hit429 = false;
    for (let i = 0; i < 260; i++) {
      const r = await fetch(`${baseUrl}/status`, {
        headers: { Authorization: `Bearer ${token}`, "X-CodeTraxis-Client": `spoof-probe-${i}` },
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, "Rate limiter must enforce HTTP 429 regardless of spoofed X-CodeTraxis-Client");

    // 6. Token-efficiency footprint sanity check on Phase 8.1 benchmark workspace
    const skillMdBytes = Buffer.byteLength(
      fs.readFileSync(path.join(installed.targetDir, "SKILL.md"), "utf8"),
      "utf8"
    );
    const approxTokens = new ApproxCharTokenCounter().countTokens(
      fs.readFileSync(path.join(installed.targetDir, "SKILL.md"), "utf8")
    );
    assert.ok(approxTokens < 1000, `Expected compact SKILL.md tokens < 1000, got ${approxTokens}`);
    console.log(
      `[PASS] Local API security, helper CLI, stale/isolation guards & Skill footprint (${skillMdBytes}B / ~${approxTokens} est tok)`
    );
  } finally {
    await skillsHandle.close();
    assert.equal(
      fs.existsSync(securityConfig.runtimeInfoPath),
      false,
      "Shutdown must clean up runtime credential files"
    );
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function testExpiredServerCredential() {
  const tmp = makeTempDir("expired-srv");
  const lifecycle = new ProjectLifecycleController();
  const app = express();
  const securityConfig = initializeLocalApiSecurity({
    token: "expired-srv-token",
    expiresAtMs: Date.now() - 1000,
    writeRuntimeFile: false,
    runtimeDir: tmp,
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}${LOCAL_API_PREFIX}/status`, {
      headers: { Authorization: "Bearer expired-srv-token" },
    });
    assert.equal(resp.status, 401);
    const body = await resp.json();
    assert.equal(body.error.code, "UNAUTHORIZED");
    console.log("[PASS] Server rejects expired local API credentials with HTTP 401");
  } finally {
    await skillsHandle.close();
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function testFocusAnchorsBehavior() {
  const tmp = makeTempDir("b2-anchors");
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "project");

  writeFileSyncEnsure(
    path.join(projectRoot, "src/core/engine.ts"),
    "export function startEngine(mode: string): string {\n  return `engine:${mode}`;\n}\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/routes/router.ts"),
    "export function registerRoutes(): number {\n  return 42;\n}\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/handlers/alpha.ts"),
    "export function dispatchAction(id: string): string {\n  return `alpha:${id}`;\n}\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/handlers/beta.ts"),
    "export function dispatchAction(id: string): string {\n  return `beta:${id}`;\n}\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/handlers/gamma.ts"),
    "export function dispatchAction(id: string): string {\n  return `gamma:${id}`;\n}\n"
  );

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const status = await waitForProjectIndexed(lifecycle, projectRoot);
  const projectId = status.projectId;

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [projectId],
    rateLimitWindowMs: 10_000,
    rateLimitMaxRequests: 100,
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);
  const baseUrl = `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`;
  const headers = {
    Authorization: `Bearer ${securityConfig.token}`,
    "Content-Type": "application/json",
  };

  try {
    // 1. Unrelated lexical query + focusPaths + ambiguous focusSymbol + missing targets
    const res1 = await fetch(`${baseUrl}/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        query: "completely_unrelated_zz_token",
        focusPaths: ["src/core/engine.ts", "src/does/not/exist.ts"],
        focusSymbols: ["dispatchAction", "MissingSym"],
        maxTokens: 4000,
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    const pack1 = body1.contextPack;

    // Pinned focusPath must appear in units and excerpts even when lexical query fails to match
    assert.ok(
      pack1.units.some((u) => u.relativePath === "src/core/engine.ts" && u.relevanceReasons.includes("focus_path_anchor")),
      "focusPath must resolve as hard anchor in units"
    );
    assert.ok(
      pack1.excerpts.some((e) => e.relativePath === "src/core/engine.ts"),
      "focusPath must appear in excerpts"
    );

    // Ambiguous focusSymbol must be capped at 2 and marked "ambiguous"
    const anchoredDispatch = pack1.units.filter(
      (u) => u.unitType === "symbol" && u.title === "dispatchAction"
    );
    assert.equal(anchoredDispatch.length, 2, "Ambiguous focusSymbol must pin at most 2 matches");
    assert.ok(
      anchoredDispatch.every(
        (u) => u.relevanceReasons.includes("focus_symbol_anchor") && u.relevanceReasons.includes("ambiguous")
      ),
      "Pinned ambiguous focusSymbol must carry focus_symbol_anchor and ambiguous reasons"
    );
    assert.ok(
      pack1.warnings.includes("focus_symbol_ambiguous:dispatchAction:3"),
      "Ambiguous focusSymbol must emit explicit count warning"
    );
    assert.ok(pack1.warnings.includes("focus_path_not_found:src/does/not/exist.ts"));
    assert.ok(pack1.warnings.includes("focus_symbol_not_found:MissingSym"));

    // 2. Anchor budget share cap (maxFiles=3 -> floor(3*0.5)=1 file anchor) & strict maxTokens ceiling (400)
    const res2 = await fetch(`${baseUrl}/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        query: "engine",
        focusPaths: ["src/core/engine.ts", "src/routes/router.ts"],
        focusSymbols: ["startEngine", "registerRoutes"],
        maxFiles: 3,
        maxTokens: 400,
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    const pack2 = body2.contextPack;
    assert.ok(pack2.estimatedTokenCount <= pack2.tokenBudget, "Anchors must never exceed tokenBudget");
    assert.ok(
      pack2.warnings.some((w) => w.startsWith("focus_anchor_limit_reached:")),
      "Exceeding 50% anchor budget share must emit focus_anchor_limit_reached warning"
    );

    console.log("[PASS] Hard focusPath/focusSymbol anchors, ambiguity cap, warnings & budget enforcement");
  } finally {
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function testSpecificityWeightingBehavior() {
  const tmp = makeTempDir("b3-specificity");
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  const projectRoot = path.join(tmp, "project");

  for (let i = 1; i <= 8; i++) {
    writeFileSyncEnsure(
      path.join(projectRoot, `src/common/mod${i}.ts`),
      `export function sharedHelper(val: number): number {\n  const localVal = val + ${i};\n  return localVal;\n}\n`
    );
  }
  writeFileSyncEnsure(
    path.join(projectRoot, "src/auth/tokenIssuer.ts"),
    [
      "export function issueAuthToken(userId: string): string {",
      "  return `tok:${userId}`;",
      "}",
      "function localScratchHelper(argItem: string): string {",
      "  return argItem.trim();",
      "}",
      "export const unusedRef = localScratchHelper;",
      "",
    ].join("\n")
  );

  const lifecycle = new ProjectLifecycleController();
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir });
  await managed.startupPromise;
  const status = await waitForProjectIndexed(lifecycle, projectRoot);
  const projectId = status.projectId;

  const app = express();
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const securityConfig = initializeLocalApiSecurity({
    port,
    writeRuntimeFile: true,
    runtimeDir,
    projectIds: [projectId],
    rateLimitWindowMs: 10_000,
    rateLimitMaxRequests: 100,
  });
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);
  const baseUrl = `http://127.0.0.1:${port}${LOCAL_API_PREFIX}`;
  const headers = {
    Authorization: `Bearer ${securityConfig.token}`,
    "Content-Type": "application/json",
  };

  try {
    // 1. Rare symbol (df=1) must rank above high-DF generic symbol (df=8) and both record specificity factor in relevanceReasons
    const sRes = await fetch(`${baseUrl}/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        query: "issueAuthToken sharedHelper",
        unitTypes: ["symbol"],
        limit: 15,
      }),
    });
    assert.equal(sRes.status, 200);
    const sBody = await sRes.json();
    const rareCand = sBody.candidates.find((c) => c.title === "issueAuthToken");
    const commonCand = sBody.candidates.find((c) => c.title === "sharedHelper");
    assert.ok(rareCand, "Expected rare symbol issueAuthToken in candidates");
    assert.ok(commonCand, "Expected common symbol sharedHelper in candidates");
    assert.ok(
      rareCand.relevanceScore > commonCand.relevanceScore,
      `Expected df=1 rare symbol (${rareCand.relevanceScore}) to outrank df=8 common symbol (${commonCand.relevanceScore})`
    );
    const rareSpec = rareCand.relevanceReasons.find((r) => String(r).startsWith("specificity:"));
    const commonSpec = commonCand.relevanceReasons.find((r) => String(r).startsWith("specificity:"));
    assert.equal(rareSpec, "specificity:1.00");
    assert.ok(commonSpec && Number(commonSpec.split(":")[1]) < 0.9, `Expected common symbol specificity < 0.9, got ${commonSpec}`);

    // 2. Non-exported symbol downweight recorded in relevanceReasons + symbolDf cache populated
    const nonExpRes = await fetch(`${baseUrl}/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        query: "localScratchHelper",
        unitTypes: ["symbol"],
        limit: 10,
      }),
    });
    assert.equal(nonExpRes.status, 200);
    const nonExpBody = await nonExpRes.json();
    const localCand = nonExpBody.candidates.find((c) => c.title === "localScratchHelper");
    assert.ok(localCand, "Expected non-exported symbol localScratchHelper");
    assert.ok(localCand.relevanceReasons.includes("non_exported_downweight"));
    assert.ok(localCand.relevanceReasons.some((r) => String(r).startsWith("specificity:")));

    const svcStats = lifecycle.getKnowledgeService(projectRoot).getCacheStats();
    assert.ok(svcStats.symbolDf.entries > 0, "Expected per-revision symbolDf cache to be populated");

    console.log("[PASS] Data-driven symbol IDF & index-signal specificity weighting + revision cache");
  } finally {
    await skillsHandle.close();
    await managed.close().catch(() => {});
    await lifecycle.shutdown().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    rmSafe(tmp);
  }
}

async function main() {
  console.log("=== Phase 8R CodeTraxis Agent Skills & Local API Test Suite ===");
  await testSkillFormatGenerationAndInstallation();
  await testLocalApiSecurityCliAndIntegration();
  await testExpiredServerCredential();
  await testFocusAnchorsBehavior();
  await testSpecificityWeightingBehavior();
  console.log("=== ALL PHASE 8R SKILLS & LOCAL API TESTS PASSED ===");
}

main().catch((err) => {
  console.error("Phase 8R tests failed:", err);
  process.exit(1);
});
