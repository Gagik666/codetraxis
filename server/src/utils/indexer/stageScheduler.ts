import { QueueCapacityError } from "./stageErrors";
import { mergeInvalidationScopes, createEmptyInvalidationScope } from "./stageInvalidation";
import type { ResourceLimiter } from "./resourceLimiter";
import type {
  InvalidationScope,
  StageResourceBudget,
} from "./stageTypes";

export interface QueuedStageJob {
  key: string;
  projectId: string;
  canonicalRoot: string;
  stageId: string;
  priority: number;
  dagDepth: number;
  enqueuedAtSeq: number;
  budget: StageResourceBudget;
  scope: InvalidationScope;
  reason?: string;
}

export interface EnqueueResult {
  enqueued: boolean;
  deduplicated: boolean;
  job: QueuedStageJob;
}

/**
 * Bounded, deduplicating, dependency-aware & multi-project fair scheduler queue.
 */
export class StageScheduler {
  private readonly queue = new Map<string, QueuedStageJob>();
  private seqCounter = 0;
  private lastServedProjectIndex = 0;
  private rejectedJobs = 0;
  private deduplicatedJobs = 0;

  constructor(private readonly limiter: ResourceLimiter) {}

  private static makeKey(canonicalRoot: string, stageId: string): string {
    return `${canonicalRoot}::${stageId}`;
  }

  public enqueue(params: {
    projectId: string;
    canonicalRoot: string;
    stageId: string;
    priority: number;
    dagDepth: number;
    budget: StageResourceBudget;
    scope?: InvalidationScope;
    reason?: string;
  }): EnqueueResult {
    const key = StageScheduler.makeKey(params.canonicalRoot, params.stageId);
    const existing = this.queue.get(key);

    if (existing) {
      this.deduplicatedJobs++;
      existing.priority = Math.max(existing.priority, params.priority);
      existing.scope = mergeInvalidationScopes(
        existing.scope,
        params.scope ?? createEmptyInvalidationScope()
      );
      if (params.reason) {
        existing.reason = params.reason;
      }
      return { enqueued: false, deduplicated: true, job: existing };
    }

    if (this.queue.size >= this.limiter.config.maxQueuedJobs) {
      this.rejectedJobs++;
      throw new QueueCapacityError(this.limiter.config.maxQueuedJobs);
    }

    const job: QueuedStageJob = {
      key,
      projectId: params.projectId,
      canonicalRoot: params.canonicalRoot,
      stageId: params.stageId,
      priority: params.priority,
      dagDepth: params.dagDepth,
      enqueuedAtSeq: ++this.seqCounter,
      budget: params.budget,
      scope: params.scope ?? createEmptyInvalidationScope(),
      reason: params.reason,
    };

    this.queue.set(key, job);
    return { enqueued: true, deduplicated: false, job };
  }

  public remove(canonicalRoot: string, stageId: string): QueuedStageJob | undefined {
    const key = StageScheduler.makeKey(canonicalRoot, stageId);
    const existing = this.queue.get(key);
    if (existing) {
      this.queue.delete(key);
    }
    return existing;
  }

  public removeProjectJobs(canonicalRoot: string): QueuedStageJob[] {
    const removed: QueuedStageJob[] = [];
    for (const [key, job] of this.queue) {
      if (job.canonicalRoot === canonicalRoot) {
        removed.push(job);
        this.queue.delete(key);
      }
    }
    return removed;
  }

  public getProjectJobs(canonicalRoot: string): QueuedStageJob[] {
    const out: QueuedStageJob[] = [];
    for (const job of this.queue.values()) {
      if (job.canonicalRoot === canonicalRoot) {
        out.push(job);
      }
    }
    return out;
  }

  public hasJob(canonicalRoot: string, stageId: string): boolean {
    return this.queue.has(StageScheduler.makeKey(canonicalRoot, stageId));
  }

  /**
   * Selects the next runnable job that passes dependency readiness, pause state,
   * global/per-project concurrency, CPU/IO limits, and RAM budgets, using fair
   * project rotation so a single project cannot starve others at equal priority.
   */
  public popNextEligible(
    isProjectPaused: (canonicalRoot: string) => boolean,
    areDependenciesReady: (job: QueuedStageJob) => boolean
  ): QueuedStageJob | null {
    if (this.queue.size === 0) return null;

    const candidates: QueuedStageJob[] = [];
    for (const job of this.queue.values()) {
      if (isProjectPaused(job.canonicalRoot)) continue;
      if (!areDependenciesReady(job)) continue;
      if (!this.limiter.canAcquireStageSlot(job.projectId, job.budget)) continue;
      candidates.push(job);
    }

    if (candidates.length === 0) return null;

    // Distinct active project list for deterministic fair tie-breaking
    const distinctProjects = Array.from(
      new Set(candidates.map((c) => c.projectId))
    ).sort();
    const projectRank = new Map<string, number>();
    const offset = this.lastServedProjectIndex % distinctProjects.length;
    for (let i = 0; i < distinctProjects.length; i++) {
      const idx = (i + offset) % distinctProjects.length;
      projectRank.set(distinctProjects[idx], i);
    }

    candidates.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.dagDepth !== b.dagDepth) return a.dagDepth - b.dagDepth;
      const rankA = projectRank.get(a.projectId) ?? 0;
      const rankB = projectRank.get(b.projectId) ?? 0;
      if (rankA !== rankB) return rankA - rankB;
      return a.enqueuedAtSeq - b.enqueuedAtSeq;
    });

    const chosen = candidates[0];
    this.queue.delete(chosen.key);
    this.lastServedProjectIndex = (this.lastServedProjectIndex + 1) % Math.max(1, distinctProjects.length);
    return chosen;
  }

  public getDiagnostics() {
    return {
      queuedCount: this.queue.size,
      rejectedJobs: this.rejectedJobs,
      deduplicatedJobs: this.deduplicatedJobs,
    };
  }

  public clear(): void {
    this.queue.clear();
  }
}
