/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const serverDist = path.resolve(process.env.CODETRAXIS_SERVER_DIST || path.join(__dirname, "..", "server", "dist"));
const {
  ProjectLifecycleController,
  PROJECT_DISCOVERY_STAGE_ID,
  KNOWLEDGE_INDEX_STAGE_ID,
  ApproxCharTokenCounter,
} = require(path.join(serverDist, "utils/indexer"));
const {
  SKILL_NAME,
  SKILL_TEMPLATE_VERSION,
  LOCAL_API_PREFIX,
  LOCAL_NAVIGATION_PREFIX,
  LOCAL_API_MAX_RESPONSE_BYTES,
  LocalNavigationAccess,
  isNativeNavigationRequest,
  createSkillsHttpRouter,
  initializeLocalApiSecurity,
  generateSkillBundle,
  installSkillForClients,
  updateInstalledSkills,
  uninstallSkillForClients,
  getSkillStatusReport,
  getClientSkillDir,
  resolveRegisteredProject,
} = require(path.join(serverDist, "skills"));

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

async function testSkillFormatGenerationAndInstallation() {
  const tmp = makeTempDir("format-install");
  const repoRoot = path.join(tmp, "repo");
  const customOutside = path.join(tmp, "outside");
  fs.mkdirSync(repoRoot, { recursive: true });

  const legacy = path.join(repoRoot, ".codetraxis", "offline", "runtime");
  const marker = "server/dist/offline/offlineCli.js";
  fs.mkdirSync(path.join(legacy, path.dirname(marker)), { recursive: true });
  fs.writeFileSync(path.join(legacy, marker), "managed wrapper");
  const legacyHash = require("node:crypto").createHash("sha256");
  for (const segment of ["server", "server/dist", "server/dist/offline", marker]) {
    legacyHash.update(segment.split("/").join(path.sep));
  }
  legacyHash.update("managed wrapper");
  fs.writeFileSync(path.join(legacy, "runtime-manifest.json"), JSON.stringify({ formatVersion: 1, runtimeVersion: legacyHash.digest("hex") }));
  const snapshots = path.join(repoRoot, ".codetraxis", "snapshots");
  fs.mkdirSync(snapshots);
  fs.writeFileSync(path.join(snapshots, "index.sqlite"), "preserved database");
  const { cleanupLegacySkillRuntime } = require(path.join(serverDist, "skills/legacyArtifactCleanup"));
  fs.writeFileSync(path.join(legacy, "user-notes.txt"), "custom");
  assert.equal(cleanupLegacySkillRuntime(repoRoot), false);
  assert.equal(fs.readFileSync(path.join(legacy, "user-notes.txt"), "utf8"), "custom");
  fs.unlinkSync(path.join(legacy, "user-notes.txt"));
  assert.equal(cleanupLegacySkillRuntime(repoRoot), true);
  assert.ok(fs.existsSync(path.join(snapshots, "index.sqlite")));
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

  const expectedRelFiles = ["SKILL.md", "references/rest-api.md", "metadata.json"];
  for (const rel of expectedRelFiles) assert.ok(fs.existsSync(path.join(bundleDir, rel)), rel);
  assert.equal(fs.existsSync(path.join(bundleDir, "scripts")), false);

  // Frontmatter & compact disclosure checks
  const skillMd = fs.readFileSync(path.join(bundleDir, "SKILL.md"), "utf8");
  const fm = parseFrontmatter(skillMd);
  assert.equal(fm.name, SKILL_NAME);
  assert.equal(SKILL_NAME, "codetraxis");
  assert.ok(fm.description && fm.description.length > 20 && fm.description.length <= 1024);
  assert.ok(Buffer.byteLength(skillMd, "utf8") < 6 * 1024, "SKILL.md must stay compact");

  // Tokenless Skills must use host-native, narrowly scoped command approval when loopback is sandbox-blocked.
  const navigationBundleDir = path.join(tmp, "tokenless", SKILL_NAME);
  generateSkillBundle({
    outputDir: navigationBundleDir,
    projectId: "proj_12345",
    connectionPort: 3333,
    localNavigation: true,
  });
  const navigationSkill = fs.readFileSync(path.join(navigationBundleDir, "SKILL.md"), "utf8");
  const navigationReference = fs.readFileSync(path.join(navigationBundleDir, "references/rest-api.md"), "utf8");
  const openingLines = navigationSkill.split("\n").slice(0, 20).join("\n");
  assert.match(openingLines, /relevant question about this project's code, behavior, architecture, or impact/);
  assert.match(openingLines, /attempt Navigate before broad source exploration/);
  assert.match(openingLines, /Navigate first.*POST \/context/);
  assert.match(openingLines, /one-time command approval/);
  assert.match(openingLines, /approval is denied or unavailable, fall back to standard tools/);
  assert.match(openingLines, /Do not invoke CodeTraxis for unrelated tasks or when a query is unnecessary/);
  assert.ok(
    openingLines.indexOf("Navigate first") < openingLines.indexOf("Project ID:"),
    "task-first Navigate workflow must precede connection details"
  );
  for (const body of [navigationSkill, navigationReference]) {
    assert.match(body, /local read-only CodeTraxis Navigation API/);
    assert.match(body, /bound loopback endpoint/);
    assert.match(body, /Never disable the sandbox globally/);
    assert.match(body, /persistent unrestricted/);
    assert.match(body, /automatically bypass restrictions/);
  }
  assert.match(navigationSkill, /Run only after approval/);
  assert.match(navigationSkill, /Antigravity may use its native per-command prompt/);
  assert.match(navigationReference, /native command-approval mechanism/);
  assert.match(navigationReference, /denial or unavailable approval/);
  assert.match(navigationReference, /POST \/context\/continue/);
  assert.match(navigationReference, /nextCursor/);
  assert.match(navigationSkill, /Use ContextPack for workflows/);
  assert.match(navigationSkill, /continuation\.preview\.nextPage.*preview\.maxTokens first/);
  assert.match(navigationSkill, /no visible resolved references/);
  assert.match(navigationSkill, /\/context\/continue/);

  // Ensure no secrets or local absolute paths exist in any generated file
  for (const rel of expectedRelFiles) {
    const body = fs.readFileSync(path.join(bundleDir, rel), "utf8");
    assert.ok(!body.includes(os.homedir()), `${rel} must not contain user home path`);
    assert.ok(!body.includes(repoRoot), `${rel} must not contain repo path`);
    assert.doesNotMatch(body, /Bearer [A-Za-z0-9_-]{20,}/, `${rel} must not embed a bearer token`);
  }

  const meta = JSON.parse(fs.readFileSync(path.join(bundleDir, "metadata.json"), "utf8"));
  assert.equal(meta.skillName, SKILL_NAME);
  assert.equal(meta.skillVersion, SKILL_TEMPLATE_VERSION);
  assert.equal(meta.projectId, "proj_12345");

  // Idempotent regeneration passes cleanly when unmodified
  generateSkillBundle({ outputDir: bundleDir, projectId: "proj_12345" });
  const oldScripts = [
    { relativePath: "scripts/codetraxis.mjs", current: "legacy wrapper", original: "legacy wrapper" },
    { relativePath: "scripts/commands/context.mjs", current: "user-edited wrapper", original: "legacy command" },
  ];
  const metaPath = path.join(bundleDir, "metadata.json");
  const previous = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  previous.skillVersion = "3.1.0";
  for (const file of oldScripts) {
    writeFileSyncEnsure(path.join(bundleDir, file.relativePath), file.current);
    previous.managedFiles.push({ relativePath: file.relativePath, sha256: require("node:crypto").createHash("sha256").update(file.original).digest("hex") });
  }
  fs.writeFileSync(metaPath, JSON.stringify(previous));
  generateSkillBundle({ outputDir: bundleDir, projectId: "proj_12345", force: true });
  assert.equal(fs.existsSync(path.join(bundleDir, oldScripts[0].relativePath)), false);
  assert.equal(fs.readFileSync(path.join(bundleDir, oldScripts[1].relativePath), "utf8"), "user-edited wrapper");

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

  for (const { targetDir } of installRes) {
    const markdown = fs.readFileSync(path.join(targetDir, "SKILL.md"), "utf8");
    assert.match(markdown, /POST \/context/);
    assert.doesNotMatch(markdown, /scripts\/codetraxis\.mjs/);
  }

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

  // Older template metadata is reported and upgraded; a second clean update is idempotent.
  const kiroDir = getClientSkillDir(repoRoot, "kiro");
  const kiroMetaPath = path.join(kiroDir, "metadata.json");
  const oldKiroMeta = JSON.parse(fs.readFileSync(kiroMetaPath, "utf8"));
  oldKiroMeta.skillVersion = "4.2.0";
  fs.writeFileSync(kiroMetaPath, JSON.stringify(oldKiroMeta, null, 2) + "\n");
  const outdatedStatus = await getSkillStatusReport({ projectRoot: repoRoot, runtimeDir: path.join(tmp, "none") });
  assert.equal(outdatedStatus.clients.find((client) => client.client === "kiro").needsUpdate, true);
  const versionUpgrade = updateInstalledSkills({ projectRoot: repoRoot, client: "kiro" });
  assert.equal(versionUpgrade[0].action, "updated");
  assert.equal(versionUpgrade[0].skillVersion, SKILL_TEMPLATE_VERSION);
  const upgradedMeta = JSON.parse(fs.readFileSync(kiroMetaPath, "utf8"));
  assert.equal(upgradedMeta.skillVersion, SKILL_TEMPLATE_VERSION);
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

  // This API fixture installs Skills while testing revision-bound pagination.
  // Drive revision changes explicitly below rather than racing the native watcher.
  const lifecycle = new ProjectLifecycleController({watch:false});
  const managed = await lifecycle.openProject(projectRoot, undefined, { dataDir, watch:false });
  await managed.startupPromise;
  const pStatus = await waitForProjectIndexed(lifecycle, projectRoot);
  const projectId = pStatus.projectId;
  const secondRoot = path.join(tmp, "second-project");
  writeFileSyncEnsure(path.join(secondRoot, "src/other.ts"), "export const other = true;\n");
  const second = await lifecycle.openProject(secondRoot, undefined, { dataDir });
  await second.startupPromise;
  const secondProjectId = (await waitForProjectIndexed(lifecycle, secondRoot)).projectId;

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
  const localNavigation = new LocalNavigationAccess();
  const skillsHandle = createSkillsHttpRouter({ lifecycle, securityConfig, localNavigation });
  app.use(LOCAL_API_PREFIX, skillsHandle.router);
  app.use(LOCAL_NAVIGATION_PREFIX, skillsHandle.router);
  const previousWorkingDir = process.env.WORKING_DIR;
  process.env.WORKING_DIR = projectRoot;
  app.use(express.json());
  app.use("/api/agent", require(path.join(serverDist, "routes/agent.route")).createAgentRoutes({
    lifecycle, securityConfig, localNavigation, port,
    originPolicy: require(path.join(serverDist, "utils/security/uiOriginPolicy")).createUiOriginPolicy({ port }),
    runtimeDir,
  }));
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
        body: JSON.stringify({ projectId, relativePath: badPath }),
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

    // Direct host requests use the binding without a bundled executable.
    const skillText = fs.readFileSync(path.join(installed.targetDir, "SKILL.md"), "utf8");
    assert.ok(skillText.includes(projectId) && skillText.includes(baseUrl));
    assert.ok(!skillText.includes(token));
    const direct = (route, { method = "GET", body, credential = token } = {}) =>
      fetch(baseUrl + route, { method, redirect: "error", headers: {
        Authorization: "Bearer " + credential, "Content-Type": "application/json",
      }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = async (route, options) => {
      const res = await direct(route, options);
      assert.equal(res.status, 200, await res.clone().text());
      return res.json();
    };
    const issue = async ttlSeconds => json("/credentials", { method: "POST", body: { projectId, ttlSeconds } });
    const grant = await issue(120);
    assert.equal(grant.projectId, projectId);
    assert.ok(grant.expiresAtMs > Date.now());
    const scoped = opts => ({ ...opts, credential: grant.token });
    const read = () => scoped({ method: "GET" });
    const post = body => scoped({ method: "POST", body: { projectId, ...body } });
    assert.equal((await direct("/status", read())).status, 403);
    assert.equal((await direct("/status?projectId=another-project", read())).status, 403);
    assert.equal((await direct("/context?projectId=another-project", post({ query: "verifyToken" }))).status, 403);
    assert.equal((await direct("/credentials", post({ ttlSeconds: 60 }))).status, 403);
    assert.equal((await direct("/credentials/" + grant.credentialId, scoped({ method: "DELETE" }))).status, 403);
    assert.equal((await direct("/runtime/capture-config", post({ mode: "all" }))).status, 403);
    const status = await json("/status?projectId=" + projectId, read());
    assert.equal(status.project.projectId, projectId);
    assert.equal(status.project.ready, true);
    assert.equal(status.storage.dbPath, undefined);

    const nav = await json("/context", post({ query: "verifyToken", view: "navigation", focusSymbols: ["verifyToken"] }));
    const hit = nav.navigation.symbols.find(symbol => symbol.name === "verifyToken");
    assert.ok(hit?.lineRange && hit.relevanceReasons.length);
    assert.ok(nav.navigation.sourceRanges.length && nav.navigation.sourceRanges.every(range => !("text" in range)));
    const pack = await json("/context", post({ query: "verifyToken", focusSymbols: ["verifyToken"] }));
    assert.ok(pack.contextPack.excerpts.length);
    const inspected = await json("/symbols/" + hit.symbolId + "?projectId=" + projectId, read());
    assert.equal(inspected.symbol.symbolId, hit.symbolId);
    assert.ok(inspected.contextPack.excerpts.length);
    const file = await json("/files/context", post({ fileId: hit.fileId }));
    assert.equal(file.file.fileId, hit.fileId);
    const graph = await json("/graph/path", post({ fromPath: "src/routes/loginController.ts", toFileId: hit.fileId, includeSource: true }));
    assert.ok(graph.found && graph.source.some(excerpt => excerpt.sourceFingerprint && excerpt.text.includes("verifyToken")));
    const knowledge = await json("/search", post({ query: "verifyToken", unitTypes: ["symbol", "file"] }));
    assert.ok(knowledge.candidates.some(candidate => candidate.symbolId === hit.symbolId));
    const neighbors = await json("/graph/neighbors", post({ nodeId: hit.symbolId, direction: "incoming" }));
    assert.equal(neighbors.rootNodeId, "sym:" + hit.symbolId);

    const host = `http://127.0.0.1:${port}`;
    const localBase = host + LOCAL_NAVIGATION_PREFIX;
    const statusPath = "/status?projectId=" + projectId;
    const native = (route, body, headers = {}) => fetch(localBase + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
    });
    const nativeJson = async (route, body) => {
      const res = await native(route, body);
      assert.equal(res.status, 200, await res.clone().text());
      assert.ok(Buffer.byteLength(await res.clone().text()) <= LOCAL_API_MAX_RESPONSE_BYTES);
      return res.json();
    };
    const manage = (route, method, body, authenticated = true) => fetch(host + "/api/agent/skills/" + route, {
      method,
      headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(isNativeNavigationRequest({ socket: { remoteAddress: "192.0.2.18" }, headers: { host: `localhost:${port}` } }), false);
    assert.equal((await native(statusPath)).status, 403);
    const enable = { clients: ["antigravity"], enableLocalNavigation: true };
    assert.equal((await manage("install", "POST", enable, false)).status, 401);
    assert.equal((await native(statusPath)).status, 403);
    assert.equal((await (await manage("install", "POST", { clients: ["antigravity"] })).json()).localNavigationEnabled, false);
    const installedLocal = await (await manage("install", "POST", enable)).json();
    assert.equal(installedLocal.success, true, JSON.stringify(installedLocal));
    const localSkill = fs.readFileSync(path.join(installedLocal.installed[0].targetDir, "SKILL.md"), "utf8");
    assert.ok(localSkill.includes(localBase) && localSkill.includes(projectId));
    assert.doesNotMatch(localSkill, /CODETRAXIS_LOCAL_API_TOKEN|Authorization|Bearer|scripts\//);
    assert.equal((await nativeJson(statusPath)).project.projectId, projectId);
    assert.equal((await direct("/status?projectId=" + secondProjectId)).status, 200);
    assert.equal((await native("/status?projectId=" + secondProjectId)).status, 403);
    assert.equal((await native("/status?projectId=some-other-project")).status, 403);
    assert.equal((await native("/status")).status, 400);
    assert.equal((await native(statusPath + "&projectId=" + projectId)).status, 400);
    assert.equal((await native(statusPath, undefined, { Origin: "http://localhost:9876" })).status, 403);
    assert.equal((await native(statusPath, undefined, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await native(statusPath, undefined, { "X-Forwarded-For": "127.0.0.1" })).status, 403);
    const rebind = await new Promise(resolve => http.get(localBase + statusPath, { headers: { Host: "rebound.example" } }, res => {
      res.resume();
      resolve(res.statusCode);
    }));
    assert.equal(rebind, 403);
    assert.equal((await native("/credentials", { projectId })).status, 404);
    assert.equal((await native("/runtime/capture-config", { projectId, mode: "all" })).status, 404);
    assert.equal((await native("/runtime/network?projectId=" + projectId)).status, 404);
    assert.equal((await native("/context", { projectId, query: "verifyToken", includeRuntime: true })).status, 400);
    assert.equal((await native("/context", { projectId, query: "verifyToken", sql: "select 1" })).status, 400);
    assert.equal((await native("/context", { projectId, query: "x".repeat(300 * 1024) })).status, 413);
    for (const relativePath of ["../../etc/passwd", "/etc/passwd", ".env", "secrets/key.pem", "src/escape.ts"]) {
      assert.equal((await native("/files/context", { projectId, relativePath })).status, 403);
    }
    const navLocal = await nativeJson("/context", { projectId, query: "verifyToken", view: "navigation" });
    assert.ok(navLocal.navigation.symbols.some(symbol => symbol.symbolId === hit.symbolId));
    for (const maxTokens of [1500, 2000, 4000]) {
      for (const view of ["navigation", "contextPack"]) {
        const request = {projectId, query: "How does authentication work?", view, maxTokens};
        const response = await nativeJson("/context", request);
        assert(Buffer.byteLength(JSON.stringify(response)) <= maxTokens * 4);
        const cursor = (response.navigation ?? response.contextPack).continuation?.cursor;
        if (!cursor) continue;
        const body = {projectId, cursor, maxTokens};
        const page = await nativeJson("/context/continue", body);
        assert.deepEqual(page, await nativeJson("/context/continue", body));
        assert.doesNotMatch(JSON.stringify(page), /sk_live_0123456789abcdef9999/);
        assert.equal((await direct("/context/continue", post(body))).status, 404);
        const auth = await json("/context", post(request));
        const authCursor = (auth.navigation ?? auth.contextPack).continuation?.cursor;
        assert(authCursor);
        assert.equal((await native("/context/continue", {...body, cursor: authCursor})).status, 404);
      }
    }
    const symbolLocal = await nativeJson("/symbols/" + hit.symbolId + "?projectId=" + projectId);
    // Freeze the verification output so this delivery test is independent of retrieval depth.
    {
    const knowledge = lifecycle.getKnowledgeService(managed.canonicalRoot);
    const originalBuild = knowledge.buildProjectContext;
    const rel = "src/auth/tokenService.ts";
    const fingerprint = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(projectRoot, rel))).digest("hex");
    const chain = Array.from({length:15}, (_, i) => {
      const site = n => ({name:"step"+n,relativePath:rel,line:1,sourceFingerprint:fingerprint});
      return {edgeId:"hop"+i,fromNodeId:"sym:step"+i,toNodeId:"sym:step"+(i+1),edgeType:"calls_symbol",
        sourceRecordId:"ref"+i,resolutionStatus:"resolved",verifiedSite:{provenance:"static_reference_index",referenceId:"ref"+i,source:site(i),target:site(i+1)}};
    });
    const proof = {obligationId:"chain",kind:"relationship_path",priority:"required",status:"satisfied",verification:"verified",
      enumeration:"exhausted",delivery:"delivered",counts:{verified:15,delivered:15,discovered:15,deferred:0},
      evidenceIds:chain.map(edge=>"edge:"+edge.edgeId),reasons:[]};
    knowledge.buildProjectContext = async function(...args) {
      const pack = await originalBuild.apply(this,args);
      return {...pack,relationships:chain,evidenceCoverage:{...pack.evidenceCoverage,obligations:[proof]}};
    };
    try {
      for (const budget of [1500,2000,4000]) for (const view of ["contextPack","navigation"]) {
        const response = await nativeJson("/context",{projectId,query:"verifyToken",view,maxTokens:budget});
        const page = response[view], initial = page.relationships.length;
        const delivered = new Set(page.relationships.map(edge=>edge.edgeId));
        const check = row => {
          assert.equal(row.counts.delivered,initial);
          assert.equal(row.counts.deferred,15-initial);
          assert.equal(row.status,initial===15?"satisfied":"partial");
        };
        const coverage = page.evidenceCoverage ?? page.coverage.taskEvidence;
        if (coverage?.obligations) check(coverage.obligations[0]);
        assert(Buffer.byteLength(JSON.stringify(response))<=budget*4);
        let cursor=page.continuation?.cursor, pages=1;
        while(cursor) {
          const next=await nativeJson("/context/continue",{projectId,cursor,maxTokens:budget});
          assert(Buffer.byteLength(JSON.stringify(next))<=budget*4);
          for(const {kind,item} of next.evidence) {
            if(item.edgeId && item.verifiedSite) {assert(!delivered.has(item.edgeId)); delivered.add(item.edgeId);}
            if(kind==="metadata" && ["taskEvidence","evidenceCoverage.obligations"].includes(item.field)) {
              assert.equal(item.deliveryScope,"initial_page");
              check((item.value.obligations??item.value)[0]);
            }
          }
          pages++;cursor=next.nextCursor;
        }
        assert.deepEqual(delivered,new Set(chain.map(edge=>edge.edgeId)));
        console.log("HTTP chain",view,budget,initial,delivered.size,pages);
      }
    } finally { knowledge.buildProjectContext=originalBuild; }
    }
    assert.equal(symbolLocal.symbol.symbolId, hit.symbolId);
    assert.doesNotMatch(JSON.stringify(symbolLocal), /sk_live_0123456789abcdef9999/);
    assert.ok((await nativeJson("/context", { projectId, query: "verifyToken" })).contextPack.excerpts.length);
    assert.ok((await nativeJson("/symbols/" + hit.symbolId + "/references?projectId=" + projectId)).references.some(reference => reference.relativePath.endsWith("loginController.ts")));
    const callers = await nativeJson("/symbols/" + hit.symbolId + "/references?includeSource=true&limit=3&projectId=" + projectId);
    const graphId = encodeURIComponent("sym:" + hit.symbolId);
    const typedReferences = await nativeJson("/symbols/" + graphId + "/references?projectId=" + projectId + "&includeSource=true&limit=3");
    assert.deepEqual(typedReferences, callers);
    assert.equal((await nativeJson("/symbols/" + graphId + "?projectId=" + projectId)).symbol.symbolId, hit.symbolId);
    assert.equal((await native("/symbols/sym%253A" + hit.symbolId + "/references?projectId=" + projectId)).status, 404);
    const callsite = callers.source.find(sample => sample.relativePath.endsWith("loginController.ts"));
    assert.ok(callsite?.text.includes("verifyToken") && callsite.sourceFingerprint);
    const ref = callers.references.find(row => row.referenceId === callsite.referenceId);
    assert.ok(callsite.startLine <= ref.line && ref.line <= callsite.endLine);
    assert.equal(callers.referencesWithoutSource, callers.references.length - callers.source.length);
    assert.doesNotMatch(JSON.stringify(callers), /sk_live_0123456789abcdef9999/);
    const locations = await nativeJson("/literals/search", { projectId, query: "denied" });
    assert.ok(locations.matches.some(location => location.relativePath.endsWith("loginController.ts")));
    assert.doesNotMatch(JSON.stringify(locations), /rawValue|decodedValue/);
    assert.equal((await native("/literals/search", { projectId, query: "sk_live_0123456789abcdef9999" })).status, 400);
    assert.equal((await manage("local-navigation", "DELETE", undefined, false)).status, 401);
    assert.equal((await manage("local-navigation", "DELETE")).status, 200);
    assert.equal((await native(statusPath)).status, 403);
    assert.equal((await (await manage("install", "POST", enable)).json()).success, true);
    assert.equal((await (await manage("uninstall", "DELETE", { clients: ["antigravity"] })).json()).success, true);
    assert.equal((await native(statusPath)).status, 403);
    assert.equal((await direct(statusPath)).status, 200);
    for (let index = 0; index < 150; index++) await native(statusPath);
    assert.equal((await native(statusPath)).status, 429);

    const expired = await issue(1);
    await new Promise(resolve => setTimeout(resolve, 1050));
    assert.equal((await direct("/status?projectId=" + projectId, { credential: expired.token })).status, 401);
    assert.equal((await json("/credentials/" + grant.credentialId, { method: "DELETE" })).revoked, true);
    assert.equal((await direct("/status?projectId=" + projectId, read())).status, 401);

    lifecycle.pipelineManager.pauseProjectIndexing(projectRoot);
    await lifecycle.pipelineManager.invalidateStage(projectRoot, KNOWLEDGE_INDEX_STAGE_ID, "file_change");
    const stale = await json("/status?projectId=" + projectId);
    assert.equal(stale.project.stale, true);
    lifecycle.pipelineManager.resumeProjectIndexing(projectRoot);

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
      `[PASS] Direct REST, scoped credentials, security guards & Skill footprint (${skillMdBytes}B / ~${approxTokens} est tok)`
    );
  } finally {
    if (previousWorkingDir === undefined) delete process.env.WORKING_DIR;
    else process.env.WORKING_DIR = previousWorkingDir;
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
    const serializedPack1 = JSON.stringify(pack1);
    const payloadCounter = new ApproxCharTokenCounter();
    assert.equal(
      pack1.agentVisiblePayloadEstimate.serializedBytes,
      Buffer.byteLength(serializedPack1, "utf8"),
      "Final payload byte estimate must cover the complete agent-visible ContextPack"
    );
    assert.equal(
      pack1.agentVisiblePayloadEstimate.estimatedTokens,
      payloadCounter.countTokens(serializedPack1),
      "Final payload token estimate must cover JSON structure and metadata"
    );
    assert.equal(pack1.agentVisiblePayloadEstimate.isExact, false);
    assert.ok(pack1.excerpts.every((excerpt) => "sourceFingerprint" in excerpt));
    assert.ok(
      pack1.citations.every(
        (citation) => citation.citationId && "sourceFingerprint" in citation
      ),
      "Sanitization must preserve safe citation identity and source provenance"
    );
    assert.ok(
      pack1.relationships.some((relationship) => relationship.edgeId),
      "Sanitization must preserve relationship edge identity"
    );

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

    // 2. A budget below the minimum valid envelope must fail explicitly.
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
    assert.equal(res2.status, 429);
    const body2 = await res2.json();
    assert.equal(body2.error.code, "BUDGET_EXCEEDED");
    assert.equal(body2.error.details.reason, "context_budget_too_small");

    // 3. Anchor budget share cap (maxFiles=3 -> floor(3*0.5)=1 file anchor) under a sufficient envelope.
    const res3 = await fetch(`${baseUrl}/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        query: "engine",
        focusPaths: ["src/core/engine.ts", "src/routes/router.ts"],
        focusSymbols: ["startEngine", "registerRoutes"],
        maxFiles: 3,
        maxTokens: 1600,
      }),
    });
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    const pack2 = body3.contextPack;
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
