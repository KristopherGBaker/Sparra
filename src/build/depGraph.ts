/**
 * Pure dependency-graph validation + ordering over a minimal `{ id, dependsOn }` shape — no build
 * types, no I/O — so both the build decomposer and (later) the conductor can share it.
 *
 * Policies (deterministic; never invents an edge):
 *  - duplicate ids → the FIRST occurrence is kept, later ones are dropped;
 *  - an edge to an unknown id, or to the item itself, is dropped (repeated edges are collapsed);
 *  - each cycle is broken by removing ONE edge: among the cycle's "forward" edges (an earlier item
 *    depending on a later one — every cycle has at least one) the one whose dependent has the
 *    smallest input index; repeated until the graph is acyclic;
 *  - `order` is a Kahn topological sort with ties broken by input index, so an already-valid graph
 *    listed in dependency order comes back unchanged.
 */

export interface DepNode {
  id: string;
  dependsOn: string[];
}

export interface DepCycle {
  /** The ids on the cycle, starting from the smallest input index, in dependency direction. */
  ids: string[];
  /** The edge removed to break it: `from` no longer depends on `to`. */
  removedEdge: { from: string; to: string };
}

export interface DepGraphReport<T extends DepNode = DepNode> {
  /** Sanitized items in input order (duplicates dropped, bad/cycle edges removed). */
  items: T[];
  /** A stable topological execution order (dependencies first). */
  order: string[];
  unknown: { id: string; dep: string }[];
  selfDeps: string[];
  duplicateIds: string[];
  cycles: DepCycle[];
  /** One human-readable line per defect, naming the offending id(s). */
  warnings: string[];
}

/** Dependency statuses that will never become "passed" on their own — a dependent can't proceed. */
export const NON_PASS_TERMINAL: ReadonlySet<string> = new Set(["failed", "abandoned", "budget_exceeded", "blocked"]);

export function validateDepGraph<T extends DepNode>(input: T[]): DepGraphReport<T> {
  const warnings: string[] = [];
  const duplicateIds: string[] = [];
  const kept: T[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (seen.has(item.id)) {
      if (!duplicateIds.includes(item.id)) duplicateIds.push(item.id);
      warnings.push(`duplicate item id "${item.id}" — keeping the first occurrence, dropping the later one.`);
      continue;
    }
    seen.add(item.id);
    kept.push(item);
  }

  const index = new Map(kept.map((it, i) => [it.id, i] as const));
  const unknown: { id: string; dep: string }[] = [];
  const selfDeps: string[] = [];
  // Edges by index: deps[i] = indices item i depends on (input order, de-duplicated).
  const deps: number[][] = kept.map((it) => {
    const out: number[] = [];
    for (const raw of Array.isArray(it.dependsOn) ? it.dependsOn : []) {
      const dep = String(raw);
      const j = index.get(dep);
      if (dep === it.id) {
        if (!selfDeps.includes(it.id)) {
          selfDeps.push(it.id);
          warnings.push(`${it.id} depends on itself — edge dropped.`);
        }
      } else if (j === undefined) {
        unknown.push({ id: it.id, dep });
        warnings.push(`${it.id} depends on unknown item "${dep}" — edge dropped.`);
      } else if (!out.includes(j)) {
        out.push(j);
      }
    }
    return out;
  });

  // Break cycles one edge at a time until a full topological order exists.
  const cycles: DepCycle[] = [];
  let order = kahn(deps);
  while (order.length < kept.length) {
    const cycle = findCycle(deps, new Set(order));
    let from = -1;
    let to = -1;
    for (let k = 0; k < cycle.length; k++) {
      const x = cycle[k]!;
      const y = cycle[(k + 1) % cycle.length]!;
      if (y > x && (from < 0 || x < from)) {
        from = x;
        to = y;
      }
    }
    deps[from] = deps[from]!.filter((j) => j !== to);
    const ids = cycle.map((i) => kept[i]!.id);
    const removedEdge = { from: kept[from]!.id, to: kept[to]!.id };
    cycles.push({ ids, removedEdge });
    warnings.push(
      `dependency cycle ${[...ids, ids[0]].join(" → ")} — broke it by removing edge ${removedEdge.from} → ${removedEdge.to} ` +
        `(${removedEdge.from} no longer depends on ${removedEdge.to}).`
    );
    order = kahn(deps);
  }

  return {
    items: kept.map((it, i) => ({ ...it, dependsOn: deps[i]!.map((j) => kept[j]!.id) })),
    order: order.map((i) => kept[i]!.id),
    unknown,
    selfDeps,
    duplicateIds,
    cycles,
    warnings,
  };
}

/** Kahn's algorithm; when several nodes are ready the lowest index goes first. Returns the indices
 *  it could order — fewer than `deps.length` means a cycle remains among the rest. Work-item graphs
 *  are small, so a quadratic scan keeps the tie-break rule obvious. */
function kahn(deps: number[][]): number[] {
  const done = new Set<number>();
  const order: number[] = [];
  for (;;) {
    const next = deps.findIndex((ds, i) => !done.has(i) && ds.every((j) => done.has(j)));
    if (next < 0) return order;
    done.add(next);
    order.push(next);
  }
}

/** One cycle among the nodes Kahn could not order. Every such node has an unordered dependency, so
 *  walking "first unordered dependency" from the lowest unordered index must revisit a node. The
 *  cycle is returned rotated to start at its smallest index, in dependency direction. */
function findCycle(deps: number[][], ordered: Set<number>): number[] {
  let cur = deps.findIndex((_, i) => !ordered.has(i));
  const path: number[] = [];
  const pos = new Map<number, number>();
  while (!pos.has(cur)) {
    pos.set(cur, path.length);
    path.push(cur);
    cur = deps[cur]!.find((j) => !ordered.has(j))!;
  }
  const cycle = path.slice(pos.get(cur)!);
  const start = cycle.indexOf(Math.min(...cycle));
  return [...cycle.slice(start), ...cycle.slice(0, start)];
}

export interface Readiness {
  /** Not yet passed, not terminally non-passed, every direct dependency passed. */
  ready: string[];
  /** Has a direct dependency that ended non-passed or is itself blocked (transitive); `blockedBy`
   *  names those direct dependencies. */
  blocked: { id: string; blockedBy: string[] }[];
}

/**
 * Which items can run and which are blocked, given each item's status (`undefined` = never run).
 * Assumes a validated (acyclic) graph; evaluates in topological order so blocking propagates
 * transitively. A dependency that is merely pending/in-flight neither readies nor blocks.
 */
export function readiness(items: DepNode[], statusOf: (id: string) => string | undefined): Readiness {
  const { order, items: clean } = validateDepGraph(items);
  const byId = new Map(clean.map((it) => [it.id, it] as const));
  const blockedSet = new Set<string>();
  const blockedBy = new Map<string, string[]>();
  const ready: string[] = [];
  for (const id of order) {
    const status = statusOf(id);
    if (status === "passed") continue;
    const dependsOn = byId.get(id)!.dependsOn;
    const blockers = dependsOn.filter((d) => blockedSet.has(d) || NON_PASS_TERMINAL.has(statusOf(d) ?? ""));
    if (blockers.length) {
      blockedSet.add(id);
      blockedBy.set(id, blockers);
      continue;
    }
    const terminal = status !== undefined && status !== "blocked" && NON_PASS_TERMINAL.has(status);
    if (!terminal && dependsOn.every((d) => statusOf(d) === "passed")) ready.push(id);
  }
  // Report in input order (stable, matches how callers list items).
  return {
    ready: clean.filter((it) => ready.includes(it.id)).map((it) => it.id),
    blocked: clean.filter((it) => blockedSet.has(it.id)).map((it) => ({ id: it.id, blockedBy: blockedBy.get(it.id)! })),
  };
}
