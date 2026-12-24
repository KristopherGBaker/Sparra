/**
 * `conductors/http/handlers/role.ts` — the holdout-safe `/role` endpoint.
 *
 * This is the load-bearing HOLDOUT WALL over HTTP. It delegates to `conductors/core`'s `runRole` —
 * which already redacts to a `ParentSummary` via `toParentSummary` — and NEVER shells out itself,
 * parses a raw envelope, or reads a holdout file. `/role` returns the core's `ParentSummary`
 * VERBATIM (adding no field of its own); it never carries `resultText`, `traceDir`, a raw verdict
 * dump, or holdout text.
 *
 * Every request-supplied path (`root`/`workspace`, `briefPath`, `contractPath`, `holdoutPath`,
 * `worktree`, `unitWorktree`, each `extraInputs` entry) goes through U1's `resolveWithinAllowlist` BEFORE the core runner is
 * ever called; `holdoutPath` is forwarded as `--holdout <path>` and never opened here.
 *
 * (The full-unit `/unit` endpoint that used to live beside it, in `handlers/conductor.ts`, was removed
 * 2026-11-27 — a host agent running `/sparra-loop` drives the whole loop. `POST /conduct` went with
 * `sparra conduct`, removed 2026-11-28.)
 */

import { z } from "zod";

import { type ParentSummary, type RunRoleSpec } from "../../core/index.ts";
import { resolveWithinAllowlist } from "../paths.ts";
import type { RouteContext, RouteDefinition, RouteResult } from "../server.ts";
import { TargetLock } from "../spawn.ts";

/** The injected core `runRole` — returns an already-redacted `ParentSummary`. */
export type RunRoleFn = (spec: RunRoleSpec) => Promise<ParentSummary>;

/** Injected collaborators for the `/role` route. */
export interface RoleRouteDeps {
  /** Shared per-target mutation lock (created once in `register.ts`). */
  lock: TargetLock;
  /** Core role runner; defaults to `conductors/core`'s `runRole`. */
  runRole?: RunRoleFn;
}

const ROLE_KINDS = [
  "generator",
  "evaluator",
  "reviewer",
  "contract-generator",
  "contract-evaluator",
] as const;

/**
 * The role kinds that WRITE (mutate the target) and therefore acquire the per-target lock. A
 * `generator` produces the implementation; a `contract-generator` model-drafts the contract file.
 * The critics — `evaluator`/`reviewer`/`contract-evaluator` — are read-only and never lock.
 */
const WRITER_KINDS = new Set<(typeof ROLE_KINDS)[number]>(["generator", "contract-generator"]);

const roleSchema = z
  .object({
    root: z.string().optional(),
    workspace: z.string().optional(),
    kind: z.enum(ROLE_KINDS),
    brief: z.string().optional(),
    briefPath: z.string().optional(),
    contractPath: z.string().optional(),
    holdoutPath: z.string().optional(),
    backend: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    worktree: z.string().optional(),
    unitWorktree: z.string().optional(),
    budget: z.number().optional(),
    maxTurns: z.number().optional(),
    extraInputs: z.array(z.string()).optional(),
    existingTestCommand: z.string().optional(),
  })
  .strict()
  .refine((b) => b.root !== undefined || b.workspace !== undefined, {
    message: "one of `root` or `workspace` is required",
  });

function invalidBody(): RouteResult {
  return { status: 400, body: { error: "invalid request body" } };
}

/** Build the `/role` RunRoleSpec, resolving EVERY path field through the guard before it is threaded
 *  into argv. Throws `PathGuardError` (→ 400/403) before the core runner is reached. Exported for the
 *  argv-acceptance seam test (`test/argvAcceptance.test.ts`), which feeds its emitted argv through the
 *  real CLI parser/validator. */
export function buildRoleSpec(
  b: z.infer<typeof roleSchema>,
  roots: string[],
): { spec: RunRoleSpec; target: string } {
  // Guard EVERY supplied target field INDEPENDENTLY: a request that smuggles an out-of-allowlist
  // `root` behind an in-allowlist `workspace` (or vice versa) must be rejected before the core runs —
  // resolving only `workspace ?? root` would leave the other field unchecked (the allowlist bypass).
  const resolvedRoot = b.root !== undefined ? resolveWithinAllowlist(b.root, roots) : undefined;
  const resolvedWorkspace =
    b.workspace !== undefined ? resolveWithinAllowlist(b.workspace, roots) : undefined;
  const target = (resolvedWorkspace ?? resolvedRoot)!;
  const args = ["role", "run", "--kind", b.kind];
  if (b.backend !== undefined) args.push("--backend", b.backend);
  if (b.model !== undefined) args.push("--model", b.model);
  if (b.effort !== undefined) args.push("--effort", b.effort);
  if (b.briefPath !== undefined) args.push("--brief", resolveWithinAllowlist(b.briefPath, roots));
  if (b.brief !== undefined) args.push("--brief-text", b.brief);
  if (b.contractPath !== undefined)
    args.push("--contract", resolveWithinAllowlist(b.contractPath, roots));
  // holdoutPath is forwarded as an ARG and NEVER opened here — the core runner reads it inside the
  // isolation boundary; it must never be read in-process.
  if (b.holdoutPath !== undefined)
    args.push("--holdout", resolveWithinAllowlist(b.holdoutPath, roots));
  if (b.worktree !== undefined) args.push("--worktree", resolveWithinAllowlist(b.worktree, roots));
  if (b.unitWorktree !== undefined)
    args.push("--unit-worktree", resolveWithinAllowlist(b.unitWorktree, roots));
  if (b.budget !== undefined) args.push("--budget", String(b.budget));
  if (b.maxTurns !== undefined) args.push("--max-turns", String(b.maxTurns));
  // Each extra input is a request-supplied PATH: guarded like every other one, forwarded as an arg,
  // and never opened here (the runner reads it, inside its own input checks).
  for (const p of b.extraInputs ?? []) args.push("--extra-input", resolveWithinAllowlist(p, roots));
  // Evaluator-only; `""` (no existing suite) is forwarded as a real value, the CLI validates the rest.
  if (b.existingTestCommand !== undefined) args.push("--existing-test-command", b.existingTestCommand);
  args.push("--json");
  return { spec: { args, cwd: target }, target };
}

/** A 409 result naming the current lock holder. */
function conflict(holder: string, target: string): RouteResult {
  return {
    status: 409,
    body: { error: `target busy: job ${holder} is already running for this target`, jobId: holder },
    jobId: holder,
    root: target,
  };
}

/** Build the `/role` route. */
export function createRoleRoutes(deps: RoleRouteDeps): RouteDefinition[] {
  // Lazily default to the real core runner so importing this module never forces a spawn.
  const getRunRole = async (): Promise<RunRoleFn> =>
    deps.runRole ?? (await import("../../core/index.ts")).runRole;

  return [
    {
      method: "POST",
      path: "/role",
      handler: async (ctx: RouteContext): Promise<RouteResult> => {
        const parsed = roleSchema.safeParse(ctx.body);
        if (!parsed.success) return invalidBody();
        // Resolve paths FIRST — a bad path throws (→400/403) before any lock or core call.
        const { spec, target } = buildRoleSpec(parsed.data, ctx.config.roots);

        const isWriter = WRITER_KINDS.has(parsed.data.kind);
        if (isWriter) {
          const holder = deps.lock.holder(target);
          if (holder !== undefined) return conflict(holder, target);
        }

        const job = ctx.jobs.createJob({ kind: `role:${parsed.data.kind}`, root: target });
        if (isWriter) {
          deps.lock.tryAcquire(target, job.id);
          ctx.jobs.registerCancel(job.id, () => deps.lock.release(target));
        }

        const runRole = await getRunRole();
        try {
          // The summary is core's ParentSummary VERBATIM — we add no field of our own.
          const summary = await runRole(spec);
          job.result = summary;
          ctx.jobs.finish(job.id, { status: "succeeded" });
          return { status: 200, body: summary, jobId: job.id, root: target };
        } catch (err) {
          ctx.jobs.finish(job.id, { status: "failed" });
          throw err;
        } finally {
          if (isWriter) deps.lock.release(target);
        }
      },
    },
  ];
}
