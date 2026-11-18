import {
  CyclicDependencyError,
  MissingDependencyError,
} from "./stageErrors";
import type { IndexStage } from "./stageTypes";

export interface StageDagNode {
  stage: IndexStage;
  dependencies: string[];
  dependents: string[];
  depth: number;
}

/**
 * Pure Directed Acyclic Graph for stage dependencies.
 * Guarantees cycle-free topological order, deterministic tie-breaking,
 * ancestor lookup, and downstream invalidation closure.
 */
export class StageGraph {
  private readonly nodes = new Map<string, StageDagNode>();
  private readonly topoOrder: string[] = [];

  constructor(stages: Iterable<IndexStage>) {
    for (const stage of stages) {
      const uniqueDeps = Array.from(new Set(stage.dependencies));
      this.nodes.set(stage.id, {
        stage,
        dependencies: uniqueDeps,
        dependents: [],
        depth: 0,
      });
    }

    // Validate all declared dependencies exist and wire reverse edges.
    for (const [id, node] of this.nodes) {
      for (const depId of node.dependencies) {
        if (depId === id) {
          throw new CyclicDependencyError([id, id]);
        }
        const depNode = this.nodes.get(depId);
        if (!depNode) {
          throw new MissingDependencyError(id, depId);
        }
        depNode.dependents.push(id);
      }
    }

    this.topoOrder = this.computeTopologicalOrder();
    this.computeDepths();
  }

  private computeTopologicalOrder(): string[] {
    const inDegree = new Map<string, number>();
    const ready: StageDagNode[] = [];

    for (const [id, node] of this.nodes) {
      const deg = node.dependencies.length;
      inDegree.set(id, deg);
      if (deg === 0) {
        ready.push(node);
      }
    }

    const order: string[] = [];
    while (ready.length > 0) {
      // Deterministic highest priority first, then lexicographical ID.
      ready.sort((a, b) => {
        if (b.stage.priority !== a.stage.priority) {
          return b.stage.priority - a.stage.priority;
        }
        return a.stage.id.localeCompare(b.stage.id);
      });

      const current = ready.shift()!;
      order.push(current.stage.id);

      for (const dependentId of current.dependents) {
        const nextDeg = (inDegree.get(dependentId) ?? 0) - 1;
        inDegree.set(dependentId, nextDeg);
        if (nextDeg === 0) {
          ready.push(this.nodes.get(dependentId)!);
        }
      }
    }

    if (order.length !== this.nodes.size) {
      throw new CyclicDependencyError(this.findExactCycle());
    }

    return order;
  }

  private findExactCycle(): string[] {
    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const stack: string[] = [];

    const dfs = (id: string): string[] | null => {
      state.set(id, 1);
      stack.push(id);
      const node = this.nodes.get(id)!;
      for (const depId of node.dependencies) {
        const st = state.get(depId) ?? 0;
        if (st === 1) {
          const idx = stack.indexOf(depId);
          return [...stack.slice(idx), depId];
        }
        if (st === 0) {
          const found = dfs(depId);
          if (found) return found;
        }
      }
      stack.pop();
      state.set(id, 2);
      return null;
    };

    for (const id of this.nodes.keys()) {
      if ((state.get(id) ?? 0) === 0) {
        const found = dfs(id);
        if (found) return found;
      }
    }

    return Array.from(this.nodes.keys());
  }

  private computeDepths(): void {
    for (const id of this.topoOrder) {
      const node = this.nodes.get(id)!;
      let maxParentDepth = -1;
      for (const depId of node.dependencies) {
        const depDepth = this.nodes.get(depId)!.depth;
        if (depDepth > maxParentDepth) {
          maxParentDepth = depDepth;
        }
      }
      node.depth = maxParentDepth + 1;
    }
  }

  public getTopologicalOrder(): readonly string[] {
    return this.topoOrder;
  }

  public getNode(stageId: string): StageDagNode | undefined {
    return this.nodes.get(stageId);
  }

  /**
   * Returns all transitive downstream dependent stage IDs in topological order.
   */
  public getDescendants(stageId: string): string[] {
    const visited = new Set<string>();
    const queue = [...(this.nodes.get(stageId)?.dependents ?? [])];

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nextDeps = this.nodes.get(cur)?.dependents ?? [];
      for (const d of nextDeps) {
        if (!visited.has(d)) {
          queue.push(d);
        }
      }
    }

    return this.topoOrder.filter((id) => visited.has(id));
  }

  /**
   * Returns all transitive upstream prerequisite stage IDs + target stage itself in topological order.
   */
  public getAncestorsInclusive(stageId: string): string[] {
    const visited = new Set<string>();
    const queue = [stageId];

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const deps = this.nodes.get(cur)?.dependencies ?? [];
      for (const dep of deps) {
        if (!visited.has(dep)) {
          queue.push(dep);
        }
      }
    }

    return this.topoOrder.filter((id) => visited.has(id));
  }
}
