import { IncrementalTreeEngine } from "./incrementalTreeEngine";

/**
 * Manages incremental tree engines and snapshots across active projects.
 * Enforces project isolation and bounded memory management.
 */
class SnapshotManager {
  private engines = new Map<string, IncrementalTreeEngine>();

  public getEngine(projectId: string): IncrementalTreeEngine | undefined {
    return this.engines.get(projectId);
  }

  public async getOrCreateEngine(
    projectId: string,
    rootPath: string
  ): Promise<IncrementalTreeEngine> {
    let engine = this.engines.get(projectId);
    if (!engine) {
      engine = new IncrementalTreeEngine(projectId, rootPath);
      this.engines.set(projectId, engine);
      await engine.initialize();
    }
    return engine;
  }

  public registerEngine(engine: IncrementalTreeEngine): void {
    this.engines.set(engine.projectId, engine);
  }

  public removeEngine(projectId: string): void {
    const engine = this.engines.get(projectId);
    if (engine) {
      engine.dispose();
      this.engines.delete(projectId);
    }
  }

  public clear(): void {
    for (const engine of this.engines.values()) {
      engine.dispose();
    }
    this.engines.clear();
  }
}

export const snapshotManager = new SnapshotManager();
