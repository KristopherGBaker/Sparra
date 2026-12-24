import path from "node:path";
import { ensureDir, writeTextIfAbsent } from "./util/io.ts";
import { containedJoin } from "./util/safeId.ts";
import { warn } from "./util/log.ts";

/**
 * The Sparra-owned nested `.sparra/.gitignore` (the terraform/direnv pattern). A FAIL-CLOSED
 * ALLOWLIST: the first effective rule ignores everything under `.sparra/`, then re-includes ONLY
 * the durable, cross-machine-shareable set — this file, `config.yaml`, `prompts/` (incl.
 * `.baseline.json`), and `calibration/`. Everything else — `state.json` (machine-local absolute
 * paths), `environment.md`/`memory.md`/`memory.jsonl` (per-machine), `frozen/` (holds `HOLDOUT.frozen.md`),
 * `traces/`, `verdicts/`, `runs/`, and ANY future dir — stays ignored by construction. A new
 * holdout-bearing subdir is ignored automatically: it must be explicitly allowlisted to ride git.
 *
 * The isolation invariant is therefore NOT "the whole `.sparra` dir is untracked" but "no
 * HOLDOUT-BEARING `.sparra` content is ever tracked — the allowlist admits only
 * config.yaml/prompts/calibration".
 *
 * Written write-if-absent so a user's own edits to this file are never clobbered.
 */
export const SPARRA_GITIGNORE = `# Sparra-owned nested .gitignore — fail-closed allowlist.
#
# Ignore EVERYTHING under .sparra/ by default, then re-include ONLY the durable set that is
# safe to commit and share across machines. Machine-local and holdout-bearing artifacts
# (state.json, environment.md, memory.md, memory.jsonl, frozen/, traces/, verdicts/, runs/, conduct/, …
# and any FUTURE dir) stay ignored by construction — a new subdir must be explicitly
# allowlisted here to be tracked, so a future holdout-bearing dir is ignored automatically.
#
# To share the durable set across machines, drop your top-level \`.sparra/\` ignore line (if
# any). NEVER commit HOLDOUT.md — \`sparra finish\` refuses to land while it is tracked.
*
!/.gitignore
!/config.yaml
!/prompts/
!/prompts/**
!/calibration/
!/calibration/**
`;

/**
 * Is `rel` (a repo-relative path) one of Sparra's tracked CONTROL files — anything under `.sparra/`:
 * `config.yaml`, `prompts/**`, `calibration/**` (the allowlisted, git-tracked set), its `.gitignore`,
 * or anything a generator un-ignored there? Harness auto-commits (`commitItem` / `commitUnit`) never
 * include one: a generator's edit to them would otherwise land on the branch (and, via `--land`, the
 * default branch). Case-insensitive, so a case-folding filesystem can't sneak one past.
 */
export function isSparraControlPath(rel: string): boolean {
  const norm = path.posix.normalize(rel.replace(/\\/g, "/")).replace(/^\.\//, "").toLowerCase();
  return norm === ".sparra" || norm.startsWith(".sparra/");
}

/** Split repo-relative changed paths into those a harness commit may include and the control files. */
export function partitionControlPaths(rels: string[]): { commit: string[]; control: string[] } {
  const commit: string[] = [];
  const control: string[] = [];
  for (const rel of rels) (isSparraControlPath(rel) ? control : commit).push(rel);
  return { commit, control };
}

/** The one warning both commit paths emit for control files they left uncommitted. */
export function warnUncommittedControlFiles(what: string, dir: string, control: string[]): void {
  warn(
    `${what}: NOT committing Sparra control file(s) ${control.join(", ")} — harness commits never include ` +
      `.sparra/ control files; they stay uncommitted in ${dir} for you to review and commit yourself.`
  );
}

/**
 * Canonical on-disk layout. The filesystem is Sparra's source of truth and the
 * only state shared between sessions. Human-facing docs live in `docsDir`
 * (the project root by default, or a subfolder like `docs/` set at `sparra init`);
 * machinery lives under .sparra/.
 */
export class Paths {
  /**
   * @param root     project root
   * @param docsDir  subfolder (relative to root) for human-facing docs, or "" for the root
   */
  constructor(
    public readonly root: string,
    public readonly docsDir: string = ""
  ) {}

  // --- human-facing docs (root by default, or `docsDir`) ---
  /** Directory the human-facing docs live in (root when `docsDir` is empty). */
  get docsBase() {
    return this.docsDir ? path.join(this.root, this.docsDir) : this.root;
  }
  get codebaseMap() {
    return path.join(this.docsBase, "CODEBASE_MAP.md");
  }
  get plan() {
    return path.join(this.docsBase, "PLAN.md");
  }
  get changelog() {
    return path.join(this.docsBase, "CHANGELOG.md");
  }
  get prototypes() {
    return path.join(this.root, "prototypes");
  }

  // --- .sparra machinery ---
  get dir() {
    return path.join(this.root, ".sparra");
  }
  get config() {
    return path.join(this.dir, "config.yaml");
  }
  /** The Sparra-owned nested allowlist `.gitignore` (see `SPARRA_GITIGNORE`). */
  get gitignore() {
    return path.join(this.dir, ".gitignore");
  }
  get state() {
    return path.join(this.dir, "state.json");
  }
  /** Human-facing rendered view of the learnings (capped; the `"recent"` retrieval source). */
  get memory() {
    return path.join(this.dir, "memory.md");
  }
  /** Structured learning record store: append-only JSONL, one versioned record per line. */
  get memoryRecords() {
    return path.join(this.dir, "memory.jsonl");
  }
  get environment() {
    return path.join(this.dir, "environment.md");
  }
  get frozen() {
    return path.join(this.dir, "frozen");
  }
  get frozenPlan() {
    return path.join(this.frozen, "PLAN.frozen.md");
  }
  get frozenMap() {
    return path.join(this.frozen, "CODEBASE_MAP.frozen.md");
  }
  /** Evaluator-only acceptance checks the generator never sees (isolation wall). */
  get holdout() {
    return path.join(this.docsBase, "HOLDOUT.md");
  }
  get frozenHoldout() {
    return path.join(this.frozen, "HOLDOUT.frozen.md");
  }
  get snapshots() {
    return path.join(this.dir, "snapshots");
  }
  get workitems() {
    return path.join(this.dir, "workitems");
  }
  get workitemsFile() {
    return path.join(this.workitems, "items.json");
  }
  get contracts() {
    return path.join(this.dir, "contracts");
  }
  /** Unit BRIEFS — the input a conductor hands a contract-generator/generator (`--brief <file>`),
   *  written by a human or a conducting agent. Never evaluator-derived. */
  get briefs() {
    return path.join(this.dir, "briefs");
  }
  /**
   * The `.sparra` subtrees that are role INPUTS rather than evaluator-derived artifacts: the unit
   * brief a role is asked to work from, and the negotiated contracts (which the generator is handed
   * verbatim anyway, and which no forbid role could have tainted — contract roles never see the
   * holdout). The holdout wall allows a forbid role to READ these and denies the rest of `.sparra` —
   * verdicts, evaluator traces, frozen copies, memory, proposals — so an allowlist of two named dirs
   * keeps default-deny intact. Single source of truth for the deny-hook and the read scope.
   */
  get roleInputDirs(): string[] {
    return [this.briefs, this.contracts];
  }
  get verdicts() {
    return path.join(this.dir, "verdicts");
  }
  get reviews() {
    return path.join(this.dir, "reviews");
  }
  get proposals() {
    return path.join(this.dir, "proposals");
  }
  get prompts() {
    return path.join(this.dir, "prompts");
  }
  get calibration() {
    return path.join(this.dir, "calibration");
  }
  get reflect() {
    return path.join(this.dir, "reflect");
  }
  /** Post-accept measure artifacts (rendered reports) + the default baseline location. Lives under
   *  the MAIN repo `.sparra` so a baseline survives an isolated worktree build's teardown. */
  get measure() {
    return path.join(this.dir, "measure");
  }
  get measureBaseline() {
    return path.join(this.measure, "baseline.json");
  }
  get traces() {
    return path.join(this.dir, "traces");
  }
  get runs() {
    return path.join(this.dir, "runs");
  }
  /** Structured stop reports for terminal non-pass BUILD outcomes, run-scoped so two runs that reuse
   *  item ids never clobber each other (mirrors the run-scoped verdict layout). */
  get reports() {
    return path.join(this.dir, "reports");
  }
  reportsDir(runId: string) {
    return path.join(this.reports, runId);
  }
  /** A build item's stop report: `.sparra/reports/<runId>/<itemId>.stop.md`. */
  stopReportFile(runId: string, itemId: string) {
    // Like every id-joining helper below: throws when an id is not one safe segment (containedJoin).
    return containedJoin(this.reports, runId, `${itemId}.stop.md`);
  }
  /** The run-level stop summary when a RUN cap stopped the build: `.sparra/reports/<runId>/run.stop.md`. */
  runStopReportFile(runId: string) {
    return path.join(this.reportsDir(runId), "run.stop.md");
  }
  /** Archived past cycles (one subdir per completed plan→build cycle). */
  get cycles() {
    return path.join(this.dir, "cycles");
  }
  cycleDir(name: string) {
    return path.join(this.cycles, name);
  }

  /** Records the hash of the DEFAULT_PROMPTS text last seeded/synced per role, so `promptDrift`
   *  can tell a stale-vs-default copy from your own local edit. A dotfile — never a role prompt. */
  get promptBaseline() {
    return path.join(this.prompts, ".baseline.json");
  }

  promptFile(role: string) {
    return path.join(this.prompts, `${role}.md`);
  }
  contractFile(itemId: string) {
    return containedJoin(this.contracts, `${itemId}.contract.md`);
  }
  /** Autonomous evaluator verdict file. When a `runId` is given the file lands in a RUN-SCOPED
   *  subdir (`verdicts/<runId>/<item>.rN.verdict.md`) so two build runs that reuse item ids (the
   *  common u1–u4 convention) never clobber each other; a resumed run keeps the same `runId`, so it
   *  writes alongside its own earlier rounds. Omitting `runId` preserves the flat legacy layout. */
  verdictFile(itemId: string, round: number, runId?: string) {
    const file = `${itemId}.r${round}.verdict.md`;
    return runId ? containedJoin(this.verdicts, runId, file) : containedJoin(this.verdicts, file);
  }
  /** Interactive role-run verdict file. Named with a caller-supplied unique token (a timestamp +
   *  random suffix) so two evaluator role-runs grading the same item across process restarts produce
   *  DISTINCT files (uniqueness never rides on an in-process counter alone). */
  roleRunVerdictFile(roleKind: string, token: string) {
    return path.join(this.verdicts, `role-run-${roleKind}-${token}.verdict.md`);
  }
  /** Contract CRITIQUES from an interactive `contract-evaluator` run. The loop threads a round's
   *  critique into the next round by PATH (`priorCritiquePaths`), so the runner has to leave one. */
  get critiques() {
    return path.join(this.dir, "critiques");
  }
  roleRunCritiqueFile(roleKind: string, token: string) {
    return path.join(this.critiques, `role-run-${roleKind}-${token}.critique.md`);
  }
  /** Runner-owned HARNESS EVIDENCE bundles (`src/build/evidence.ts`): the gates the harness ran (a failing one twice)
   *  in the graded workspace, as JSON. Holdout-free (contract + config commands only). */
  get evidence() {
    return path.join(this.dir, "evidence");
  }
  /** A build-loop evaluator round's bundle; run-scoped like {@link verdictFile}. */
  evidenceFile(itemId: string, round: number, runId?: string) {
    const file = `${itemId}.r${round}.evidence.json`;
    return runId ? containedJoin(this.evidence, runId, file) : containedJoin(this.evidence, file);
  }
  /** An interactive evaluator role-run's bundle, named by the same unique token as its verdict file. */
  roleRunEvidenceFile(roleKind: string, token: string) {
    return containedJoin(this.evidence, `role-run-${roleKind}-${token}.evidence.json`);
  }
  /** The full output log of bundle command `index` (1-based; `rerun` for its one rerun), in the SAME
   *  dir as its bundle JSON `evidenceFile` and named after it:
   *  `<item>.r1.evidence.json` → `<item>.r1.cmd2.log` / `<item>.r1.cmd2.rerun.log`. Throws (containedJoin)
   *  when `evidenceFile` is not under {@link evidence}. */
  evidenceLogFile(evidenceFile: string, index: number, rerun = false) {
    const rel = path.relative(this.evidence, path.dirname(path.resolve(evidenceFile)));
    const dirs = rel ? rel.split(path.sep) : [];
    const stem = path.basename(evidenceFile).replace(/\.evidence\.json$|\.json$/, "");
    return containedJoin(this.evidence, ...dirs, `${stem}.cmd${index}${rerun ? ".rerun" : ""}.log`);
  }
  reviewFile(itemId: string, round: number) {
    return containedJoin(this.reviews, `${itemId}.r${round}.review.md`);
  }
  /** An interactive `reviewer` role-run's findings, named by a unique stamp+uuid token like the
   *  critique — the findings otherwise exist only in the returned result text. */
  roleRunReviewFile(roleKind: string, token: string) {
    return containedJoin(this.reviews, `role-run-${roleKind}-${token}.review.md`);
  }
  /** Runner-owned GENERATOR REPORTS from interactive role-runs: each generator run's final report, so
   *  a loop's evaluator can be handed it by path (`reportPath`) without the conductor saving it. */
  get generatorReports() {
    return path.join(this.dir, "gen-reports");
  }
  roleRunGeneratorReportFile(roleKind: string, token: string) {
    return containedJoin(this.generatorReports, `role-run-${roleKind}-${token}.report.md`);
  }
  traceDir(runId: string) {
    return path.join(this.traces, runId);
  }

  async ensureScaffold(): Promise<void> {
    await Promise.all([
      ensureDir(this.docsBase),
      ensureDir(this.dir),
      ensureDir(this.frozen),
      ensureDir(this.snapshots),
      ensureDir(this.workitems),
      ensureDir(this.contracts),
      ensureDir(this.briefs),
      ensureDir(this.verdicts),
      ensureDir(this.critiques),
      ensureDir(this.evidence),
      ensureDir(this.reviews),
      ensureDir(this.generatorReports),
      ensureDir(this.proposals),
      ensureDir(this.prompts),
      ensureDir(path.join(this.calibration, "good")),
      ensureDir(path.join(this.calibration, "slop")),
      ensureDir(this.reflect),
      ensureDir(this.measure),
      ensureDir(this.traces),
      ensureDir(this.runs),
      ensureDir(this.cycles),
    ]);
    // Sparra-owned nested allowlist `.gitignore` — write-if-absent so config/prompts/calibration
    // can ride git across machines while everything else (incl. any future dir) stays ignored by
    // construction. Never clobbers a user-edited file. Shared by init/new/finish via this choke point.
    await writeTextIfAbsent(this.gitignore, SPARRA_GITIGNORE);
  }
}
