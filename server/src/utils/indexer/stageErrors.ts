export type IndexerErrorCode =
  | "DUPLICATE_STAGE"
  | "MISSING_DEPENDENCY"
  | "CYCLIC_DEPENDENCY"
  | "INVALID_STAGE_DEFINITION"
  | "UNKNOWN_STAGE"
  | "QUEUE_CAPACITY_EXCEEDED"
  | "RESOURCE_BUDGET_EXCEEDED"
  | "STAGE_CANCELLED"
  | "INCOMPLETE_INPUT"
  | "STALE_REVISION"
  | "PIPELINE_SHUTTING_DOWN"
  | "PROJECT_NOT_INITIALIZED";

export class IndexerError extends Error {
  public readonly code: IndexerErrorCode;

  constructor(code: IndexerErrorCode, message: string) {
    super(message);
    this.name = "IndexerError";
    this.code = code;
  }
}

export class DuplicateStageError extends IndexerError {
  constructor(stageId: string) {
    super("DUPLICATE_STAGE", `Stage '${stageId}' is already registered`);
    this.name = "DuplicateStageError";
  }
}

export class MissingDependencyError extends IndexerError {
  constructor(stageId: string, dependencyId: string) {
    super(
      "MISSING_DEPENDENCY",
      `Stage '${stageId}' declares missing dependency '${dependencyId}'`
    );
    this.name = "MissingDependencyError";
  }
}

export class CyclicDependencyError extends IndexerError {
  public readonly cyclePath: string[];

  constructor(cyclePath: string[]) {
    super(
      "CYCLIC_DEPENDENCY",
      `Circular stage dependency detected: ${cyclePath.join(" -> ")}`
    );
    this.name = "CyclicDependencyError";
    this.cyclePath = cyclePath;
  }
}

export class InvalidStageDefinitionError extends IndexerError {
  constructor(message: string) {
    super("INVALID_STAGE_DEFINITION", message);
    this.name = "InvalidStageDefinitionError";
  }
}

export class UnknownStageError extends IndexerError {
  constructor(stageId: string) {
    super("UNKNOWN_STAGE", `Unknown indexing stage '${stageId}'`);
    this.name = "UnknownStageError";
  }
}

export class QueueCapacityError extends IndexerError {
  constructor(maxQueued: number) {
    super(
      "QUEUE_CAPACITY_EXCEEDED",
      `Indexing queue capacity exceeded (max ${maxQueued} queued stages)`
    );
    this.name = "QueueCapacityError";
  }
}

export class ResourceBudgetError extends IndexerError {
  constructor(message: string) {
    super("RESOURCE_BUDGET_EXCEEDED", message);
    this.name = "ResourceBudgetError";
  }
}

export class StageCancelledError extends IndexerError {
  constructor(stageId: string, reason?: string) {
    super(
      "STAGE_CANCELLED",
      reason
        ? `Stage '${stageId}' cancelled: ${reason}`
        : `Stage '${stageId}' cancelled`
    );
    this.name = "StageCancelledError";
  }
}

export class IncompleteInputError extends IndexerError {
  constructor(stageId: string, message: string) {
    super("INCOMPLETE_INPUT", `Stage '${stageId}' has incomplete input: ${message}`);
    this.name = "IncompleteInputError";
  }
}
