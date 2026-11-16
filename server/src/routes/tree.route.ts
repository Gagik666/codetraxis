// server/src/routes/tree.route.ts

import { Router } from "express";
import { buildTree, buildTreeAsync } from "../utils/file/buildTree";
import { snapshotManager } from "../utils/tree/snapshotManager";
import { PROJECT_ID } from "../index";

const router = Router();

router.get("/", async (_req, res) => {
  // WORKING_DIR передаётся из bin/cli.js через env при запуске сервера
  const targetDir = process.env.WORKING_DIR || process.cwd();
  try {
    const engine = snapshotManager.getEngine(PROJECT_ID);
    if (engine) {
      const snapshot = engine.getSnapshot() || (await engine.initialize());
      res.json({
        app: {
          name: snapshot.appName,
          rootPath: snapshot.rootPath,
        },
        projectId: engine.projectId,
        revision: snapshot.getRevision(),
        tree: snapshot.toTree(),
      });
      return;
    }

    const tree = await buildTreeAsync(targetDir);
    res.json({
      ...tree,
      projectId: PROJECT_ID,
      revision: 1,
    });
  } catch {
    const fallbackTree = buildTree(targetDir);
    res.json({
      ...fallbackTree,
      projectId: PROJECT_ID,
      revision: 1,
    });
  }
});

export default router;
