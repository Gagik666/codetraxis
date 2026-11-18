import { ResourceBudgetError } from "./stageErrors";
import type { ResourceProfile, StageResourceBudget, WorkloadKind } from "./stageTypes";

export interface ResourceBudgetConfig {
  /** Maximum concurrently executing stages across all projects (default: 2). */
  maxGlobalActiveStages: number;
  /** Maximum concurrently executing stages per individual project (default: 1). */
  maxActiveStagesPerProject: number;
  /** Maximum concurrent CPU-bound stages globally (default: 1). */
  maxGlobalCpuStages: number;
  /** Maximum concurrent I/O-bound stages globally (default: 2). */
  maxGlobalIoStages: number;
  /** Maximum pending jobs held in the scheduler queue (default: 64). */
  maxQueuedJobs: number;
  /** Maximum simultaneously open/actively indexed projects (default: 4). */
  maxActiveProjects: number;
  /** Maximum total estimated RAM allocated across running stages (default: 128 MiB). */
  maxMemoryBudgetBytes: number;
  /** Default stage batch size aligned with Phase 5.1 optimal range 1k–5k (default: 2,000). */
  defaultMaxBatchSize: number;
  /** Maximum concurrent NAPI SQLite storage calls matching Rust ReaderPool (default: 4). */
  maxConcurrentStorageOps: number;
}

export const DEFAULT_RESOURCE_CONFIG: ResourceBudgetConfig = {
  maxGlobalActiveStages: 2,
  maxActiveStagesPerProject: 1,
  maxGlobalCpuStages: 1,
  maxGlobalIoStages: 2,
  maxQueuedJobs: 64,
  maxActiveProjects: 4,
  maxMemoryBudgetBytes: 128 * 1024 * 1024,
  defaultMaxBatchSize: 2000,
  maxConcurrentStorageOps: 4,
};

export interface StageSlotLease {
  projectId: string;
  stageId: string;
  workloadKind: WorkloadKind;
  memoryBytes: number;
}

export class ResourceLimiter {
  public readonly config: ResourceBudgetConfig;

  private activeGlobal = 0;
  private activeCpu = 0;
  private activeIo = 0;
  private allocatedMemoryBytes = 0;
  private readonly activePerProject = new Map<string, number>();

  private activeStorageOps = 0;
  private readonly storageWaiters: Array<() => void> = [];

  constructor(overrides: Partial<ResourceBudgetConfig> = {}) {
    this.config = { ...DEFAULT_RESOURCE_CONFIG, ...overrides };
  }

  public resolveStageBudget(profile?: ResourceProfile): StageResourceBudget {
    const workloadKind: WorkloadKind = profile?.workloadKind ?? "mixed";
    const defaultMem =
      workloadKind === "cpu" ? 24 * 1024 * 1024 : 8 * 1024 * 1024;
    const requestedMem = profile?.estimatedMemoryBytes ?? defaultMem;

    if (requestedMem > this.config.maxMemoryBudgetBytes) {
      throw new ResourceBudgetError(
        `Stage requested ${requestedMem} bytes which exceeds global maxMemoryBudgetBytes (${this.config.maxMemoryBudgetBytes})`
      );
    }

    return {
      workloadKind,
      estimatedMemoryBytes: requestedMem,
      maxBatchSize: Math.min(
        profile?.maxBatchSize ?? this.config.defaultMaxBatchSize,
        20_000
      ),
      maxConcurrentStorageOps: Math.min(
        profile?.maxConcurrentStorageOps ?? this.config.maxConcurrentStorageOps,
        this.config.maxConcurrentStorageOps
      ),
    };
  }

  public canAcquireStageSlot(
    projectId: string,
    budget: StageResourceBudget
  ): boolean {
    if (this.activeGlobal >= this.config.maxGlobalActiveStages) {
      return false;
    }

    const projectActive = this.activePerProject.get(projectId) ?? 0;
    if (projectActive >= this.config.maxActiveStagesPerProject) {
      return false;
    }

    if (
      this.allocatedMemoryBytes + budget.estimatedMemoryBytes >
      this.config.maxMemoryBudgetBytes
    ) {
      return false;
    }

    if (budget.workloadKind === "cpu" || budget.workloadKind === "mixed") {
      if (this.activeCpu >= this.config.maxGlobalCpuStages) {
        return false;
      }
    }
    if (budget.workloadKind === "io" || budget.workloadKind === "mixed") {
      if (this.activeIo >= this.config.maxGlobalIoStages) {
        return false;
      }
    }

    return true;
  }

  public tryAcquireStageSlot(
    projectId: string,
    stageId: string,
    budget: StageResourceBudget
  ): StageSlotLease | null {
    if (!this.canAcquireStageSlot(projectId, budget)) {
      return null;
    }

    this.activeGlobal++;
    if (budget.workloadKind === "cpu" || budget.workloadKind === "mixed") {
      this.activeCpu++;
    }
    if (budget.workloadKind === "io" || budget.workloadKind === "mixed") {
      this.activeIo++;
    }
    this.allocatedMemoryBytes += budget.estimatedMemoryBytes;
    this.activePerProject.set(
      projectId,
      (this.activePerProject.get(projectId) ?? 0) + 1
    );

    return {
      projectId,
      stageId,
      workloadKind: budget.workloadKind,
      memoryBytes: budget.estimatedMemoryBytes,
    };
  }

  public releaseStageSlot(lease: StageSlotLease): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    if (lease.workloadKind === "cpu" || lease.workloadKind === "mixed") {
      this.activeCpu = Math.max(0, this.activeCpu - 1);
    }
    if (lease.workloadKind === "io" || lease.workloadKind === "mixed") {
      this.activeIo = Math.max(0, this.activeIo - 1);
    }
    this.allocatedMemoryBytes = Math.max(
      0,
      this.allocatedMemoryBytes - lease.memoryBytes
    );

    const prev = this.activePerProject.get(lease.projectId) ?? 0;
    if (prev <= 1) {
      this.activePerProject.delete(lease.projectId);
    } else {
      this.activePerProject.set(lease.projectId, prev - 1);
    }
  }

  /**
   * Bounds concurrent NAPI SQLite calls so libuv worker pool and ReaderPool
   * are never saturated by burst stage state writes or file metadata queries.
   */
  public async withStorageSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeStorageOps >= this.config.maxConcurrentStorageOps) {
      await new Promise<void>((resolve) => {
        this.storageWaiters.push(resolve);
      });
    }

    this.activeStorageOps++;
    try {
      return await fn();
    } finally {
      this.activeStorageOps = Math.max(0, this.activeStorageOps - 1);
      const next = this.storageWaiters.shift();
      if (next) {
        next();
      }
    }
  }

  public getStats() {
    return {
      activeGlobal: this.activeGlobal,
      activeCpu: this.activeCpu,
      activeIo: this.activeIo,
      allocatedMemoryBytes: this.allocatedMemoryBytes,
      availableGlobalSlots: Math.max(
        0,
        this.config.maxGlobalActiveStages - this.activeGlobal
      ),
      availableMemoryBytes: Math.max(
        0,
        this.config.maxMemoryBudgetBytes - this.allocatedMemoryBytes
      ),
      activeStorageOps: this.activeStorageOps,
    };
  }
}
