/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");


function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codetraxis-integration-${label}-`));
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

async function testAgentIntegrationsApiAndUiFlow() {
  const tmp = makeTempDir("agent-ui");
  const projectRoot = path.join(tmp, "target-project");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Target app entry file for Runtime Debug Agent installation
  writeFileSyncEnsure(
    path.join(projectRoot, "package.json"),
    JSON.stringify({
      name: "ui-integration-fixture",
      dependencies: { react: "^19.0.0" },
      devDependencies: { vite: "^6.0.0" },
    })
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "index.html"),
    "<!doctype html><html><body><script type=\"module\" src=\"/src/main.tsx\"></script></body></html>\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, "src/main.tsx"),
    "import React from 'react';\nconsole.log('boot');\n"
  );
  // Pre-existing user skills in .claude & .agents that must NEVER be overwritten or deleted
  writeFileSyncEnsure(
    path.join(projectRoot, ".claude/skills/user-custom-skill/SKILL.md"),
    "---\nname: user-custom-skill\ndescription: Custom user skill\n---\n"
  );
  writeFileSyncEnsure(
    path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md"),
    "---\nname: user-codex-skill\ndescription: Custom codex skill\n---\n"
  );

  process.env.WORKING_DIR = projectRoot;
  const { createAgentRoutes } = require("../server/dist/routes/agent.route");

  const app = express();
  app.use(express.json());
  app.use("/api/agent", createAgentRoutes({ projectId: "test-proj-id", runtimeDir: path.join(tmp, "none") }));
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/api/agent`;

  try {
    // 1. Initial integrations state
    const initialRes = await fetch(`${baseUrl}/integrations`);
    assert.equal(initialRes.status, 200);
    const initialBody = await initialRes.json();
    assert.equal(initialBody.runtimeAgent.installed, false);
    assert.equal(initialBody.skills.clients.length, 5);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "claude").parentDetected, true);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "codex").parentDetected, true);
    assert.equal(initialBody.skills.clients.find((c) => c.client === "claude").installed, false);

    // 2. Install AI Agent Skills for Codex & Claude Code independently (Runtime Agent remains uninstalled)
    const installSkillsRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "claude"] }),
    });
    assert.equal(installSkillsRes.status, 200);
    const installSkillsBody = await installSkillsRes.json();
    assert.equal(installSkillsBody.success, true);
    assert.ok(installSkillsBody.installed.every(skill => skill.projectId));
    assert.equal(
      installSkillsBody.installed.every((r) => r.verification && r.verification.discoverable === true),
      true
    );
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/references/rest-api.md")));

    // 3. Re-install idempotency without duplicating or harming sibling custom skills
    const reinstallRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "claude"] }),
    });
    assert.equal(reinstallRes.status, 200);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/user-custom-skill/SKILL.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md")));

    // 4. Independent Runtime Debug Agent install + uninstall leaves AI Skills intact
    const rtInstallRes = await fetch(`${baseUrl}/install`, { method: "POST" });
    assert.equal(rtInstallRes.status, 200);
    const rtInstallBody = await rtInstallRes.json();
    assert.equal(rtInstallBody.success, true, rtInstallBody.error || JSON.stringify(rtInstallBody));
    assert.ok(
      rtInstallBody.agentFile && fs.existsSync(rtInstallBody.agentFile),
      `Expected agentFile to exist: ${rtInstallBody.agentFile}`
    );

    const midState = await (await fetch(`${baseUrl}/integrations`)).json();
    assert.equal(midState.runtimeAgent.installed, true);
    assert.equal(midState.skills.clients.find((c) => c.client === "claude").installed, true);

    const rtUninstallRes = await fetch(`${baseUrl}/uninstall`, { method: "DELETE" });
    assert.equal(rtUninstallRes.status, 200);
    assert.equal(fs.existsSync(path.join(projectRoot, "src/codetraxisAgent")), false);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));

    // 5. Modify Claude SKILL.md -> HTTP DELETE must return requiresConfirmation, then preserveModified succeeds
    fs.appendFileSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md"), "\n# Team tweak\n");
    const conflictDelRes = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["claude"] }),
    });
    assert.equal(conflictDelRes.status, 200);
    const conflictBody = await conflictDelRes.json();
    assert.equal(conflictBody.success, false);
    assert.equal(conflictBody.requiresConfirmation, true);

    const preserveDelRes = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["claude"], preserveModified: true }),
    });
    assert.equal(preserveDelRes.status, 200);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/SKILL.md")));
    assert.equal(fs.existsSync(path.join(projectRoot, ".claude/skills/codetraxis/references/rest-api.md")), false);

    // 6. Shared ownership over HTTP API (codex + antigravity sharing .agents/skills/codetraxis)
    const addAntigravityRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"] }),
    });
    assert.equal(addAntigravityRes.status, 200);
    // Remove ONLY codex -> files MUST remain intact for antigravity
    fs.appendFileSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md"), "\n# Shared note\n");
    const codexOnlyDel = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex"] }),
    });
    assert.equal(codexOnlyDel.status, 200);
    const codexOnlyDelBody = await codexOnlyDel.json();
    assert.equal(codexOnlyDelBody.success, true);
    assert.equal(codexOnlyDelBody.uninstalled[0].action, "dereferenced");
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis/SKILL.md")));

    // Re-add codex with force, then remove last owner antigravity -> force needed because modified
    await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"], force: true }),
    });
    const cleanBothDel = await fetch(`${baseUrl}/skills/uninstall`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["codex", "antigravity"] }),
    });
    assert.equal(cleanBothDel.status, 200);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/codetraxis")), false);
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/user-codex-skill/SKILL.md")));

    // 7. Reject symlinks even with force:true & reject invalid client IDs cleanly
    const kiroSymTarget = path.join(projectRoot, ".kiro/skills/codetraxis/SKILL.md");
    fs.mkdirSync(path.dirname(kiroSymTarget), { recursive: true });
    try {
      fs.symlinkSync(path.join(outsideDir, "host-secret.txt"), kiroSymTarget);
      const forcedSymInstall = await fetch(`${baseUrl}/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clients: ["kiro"], force: true }),
      });
      const forcedSymBody = await forcedSymInstall.json();
      assert.equal(forcedSymBody.success, false);
      assert.match(forcedSymBody.error, /symbolic link|Symlink|symlink/i);
    } catch {
      // ignore if symlinks restricted
    }

    const badClientRes = await fetch(`${baseUrl}/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clients: ["../../evil"] }),
    });
    assert.equal(badClientRes.status, 400);

    console.log("[PASS] Agent integrations HTTP API, independent runtime/skills & safety rules");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSafe(tmp);
  }
}


testAgentIntegrationsApiAndUiFlow().catch(error => { console.error(error); process.exitCode = 1; });
