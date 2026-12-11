import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Retire only a byte-for-byte managed runtime. Legacy databases and keys are preserved. */
export function cleanupLegacySkillRuntime(projectRoot: string): boolean {
  const control = path.join(fs.realpathSync(projectRoot), ".codetraxis");
  const parent = path.join(control, "offline");
  const root = path.join(parent, "runtime");
  for (const dir of [control, parent, root]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  const manifestPath = path.join(root, "runtime-manifest.json");
  if (!fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return false;
  const marker = path.join(root, "server", "dist", "offline", "offlineCli.js");
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest.formatVersion !== 1 || !/^[a-f0-9]{64}$/.test(manifest.runtimeVersion)) return false;
    const hash = crypto.createHash("sha256");
    let foundMarker = false;
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const target = path.join(dir, entry.name);
        if (target === manifestPath) continue;
        if ((!entry.isDirectory() && !entry.isFile()) || /(?:runtime-manifest\.json|\.(?:db|sqlite3?)(?:-wal|-shm)?)$/i.test(entry.name)) {
          throw new Error("Unexpected legacy runtime entry");
        }
        hash.update(path.relative(root, target));
        if (entry.isDirectory()) walk(target);
        else {
          const content = fs.readFileSync(target);
          if (content.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))) {
            throw new Error("Legacy runtime contains a database");
          }
          hash.update(content);
          foundMarker ||= target === marker;
        }
      }
    };
    walk(root);
    if (!foundMarker || hash.digest("hex") !== manifest.runtimeVersion) return false;
  } catch {
    return false;
  }
  try {
    fs.rmSync(root, { recursive: true });
    return true;
  } catch {
    return false;
  }
}
