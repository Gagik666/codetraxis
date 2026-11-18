import {
  DuplicateStageError,
  InvalidStageDefinitionError,
  UnknownStageError,
} from "./stageErrors";
import { StageGraph } from "./stageGraph";
import type { IndexStage } from "./stageTypes";

const STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class StageRegistry {
  private readonly stages = new Map<string, IndexStage>();
  private cachedGraph: StageGraph = new StageGraph([]);

  private validateStageDefinition(stage: IndexStage): void {
    if (!stage || typeof stage !== "object") {
      throw new InvalidStageDefinitionError("Stage definition must be an object");
    }
    if (typeof stage.id !== "string" || !STAGE_ID_PATTERN.test(stage.id)) {
      throw new InvalidStageDefinitionError(
        `Invalid stage id '${String(stage.id)}': must match /^[a-z0-9][a-z0-9_-]{0,63}$/`
      );
    }
    if (!Number.isInteger(stage.version) || stage.version < 1) {
      throw new InvalidStageDefinitionError(
        `Invalid version for stage '${stage.id}': expected integer >= 1, received ${String(stage.version)}`
      );
    }
    if (!Array.isArray(stage.dependencies)) {
      throw new InvalidStageDefinitionError(
        `Stage '${stage.id}' dependencies must be an array`
      );
    }
    if (typeof stage.priority !== "number" || !Number.isFinite(stage.priority)) {
      throw new InvalidStageDefinitionError(
        `Stage '${stage.id}' priority must be a finite number`
      );
    }
    if (typeof stage.execute !== "function") {
      throw new InvalidStageDefinitionError(
        `Stage '${stage.id}' must define an execute(context) function`
      );
    }
    if (stage.resourceProfile) {
      const { estimatedMemoryBytes, maxBatchSize, maxConcurrentStorageOps } =
        stage.resourceProfile;
      if (estimatedMemoryBytes !== undefined && estimatedMemoryBytes < 0) {
        throw new InvalidStageDefinitionError(
          `Stage '${stage.id}' estimatedMemoryBytes cannot be negative`
        );
      }
      if (maxBatchSize !== undefined && maxBatchSize < 1) {
        throw new InvalidStageDefinitionError(
          `Stage '${stage.id}' maxBatchSize must be >= 1`
        );
      }
      if (maxConcurrentStorageOps !== undefined && maxConcurrentStorageOps < 1) {
        throw new InvalidStageDefinitionError(
          `Stage '${stage.id}' maxConcurrentStorageOps must be >= 1`
        );
      }
    }
  }

  /**
   * Registers a single stage, immediately validating uniqueness, schema,
   * existence of declared dependencies, and acyclic DAG integrity.
   */
  public registerStage(stage: IndexStage): void {
    this.validateStageDefinition(stage);
    if (this.stages.has(stage.id)) {
      throw new DuplicateStageError(stage.id);
    }

    const candidate = new Map(this.stages);
    candidate.set(stage.id, stage);
    // Validates dependencies exist and graph has no cycles before mutating registry.
    const nextGraph = new StageGraph(candidate.values());
    this.stages.set(stage.id, stage);
    this.cachedGraph = nextGraph;
  }

  /**
   * Registers an interdependent batch of stages regardless of array order,
   * atomically rejecting the batch if any stage is invalid, duplicated, or cyclic.
   */
  public registerStages(stages: IndexStage[]): void {
    const candidate = new Map(this.stages);
    for (const stage of stages) {
      this.validateStageDefinition(stage);
      if (candidate.has(stage.id)) {
        throw new DuplicateStageError(stage.id);
      }
      candidate.set(stage.id, stage);
    }
    const nextGraph = new StageGraph(candidate.values());
    this.stages.clear();
    for (const [id, s] of candidate) {
      this.stages.set(id, s);
    }
    this.cachedGraph = nextGraph;
  }

  public getStage(stageId: string): IndexStage | undefined {
    return this.stages.get(stageId);
  }

  public requireStage(stageId: string): IndexStage {
    const found = this.stages.get(stageId);
    if (!found) {
      throw new UnknownStageError(stageId);
    }
    return found;
  }

  public getRegisteredStages(): IndexStage[] {
    return this.cachedGraph
      .getTopologicalOrder()
      .map((id) => this.stages.get(id)!)
      .filter(Boolean);
  }

  public getGraph(): StageGraph {
    return this.cachedGraph;
  }

  public size(): number {
    return this.stages.size;
  }

  public clear(): void {
    this.stages.clear();
    this.cachedGraph = new StageGraph([]);
  }
}
