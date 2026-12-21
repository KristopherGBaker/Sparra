import type { EngineInterface, Register } from 'claude-code'

// sparra-loop-discipline — the /sparra:sparra-loop rules that keep getting broken, in code.
//
// 2. Under-scheduling tripwire: a conductor step that launches ONE sparra-role worker while
//    other known units sit idle (no worker in flight, not accepted) gets a note on that
//    launch's result, and a toast if the turn ends that way. A unit is finished by a non-same-model
//    PASS, a worktree teardown (git, `sparra role rm-worktree`, `sparra worktree prune --merged
//    --yes`, the MCP tool), a branch delete, or a successful `git merge` of `sparra/<unit>`.
//    `/sparra-units max <N>` declares a parallelism cap: at N workers in flight it stays silent.
//    A unit whose discard the git guard refused (its tree has a live writer) is not called idle.
// 4. Live-run git guard: refuse git that silently discards work (reset --hard, checkout/restore
//    of files, clean -f, stash) only in a tree a live writer writes — each git segment's own
//    target (cwd, `cd`, `-C`) checked against the trees of the in-flight `sparra-role` workers
//    (a unit-worktree generator's tree, a generator / in-place judge's workspace; a `worktree:
//    true` judge writes only its throwaway snapshot) and of a `sparra build` that marked itself
//    running (`build.activeBuild` in a fresh state.json). An unattributable worker counts as
//    writing the main checkout. Always refuse `checkout --ours/--theirs` (it drops auto-merged
//    regions) and a branch switch to main inside a worktree. A commit/merge/push in a live
//    writer's tree gets a note.
// 5. Brief/contract lint: suite-count floors (judge-sandbox skips make counts lower),
//    `echo $?` exit checks, and host-only post-merge steps in a contract — flagged on Write/Edit
//    of a brief/contract, refused on an inline run_role brief (it is about to spend).

const PLUGIN = 'sparra-loop-discipline'
const RUN_ROLE = 'mcp__sparra-run__run_role'
const LINT_OK = 'sparra-lint: ok'

// ------------------------------------------------------------------ units

/** The unit a sparra-role launch is for, from its prompt. */
export function unitOf(text: string): string | undefined {
  const pats = [
    // `unitWorktree: true` (a prose launch) names no unit
    /unitWorktree["'`]?\s*[:=]\s*["'`]?(?!(?:true|false)\b)([\w.-]+)/,
    /--unit-worktree[=\s]+["']?([\w.-]+)/,
    /\.sparra\/contracts\/([\w-]+?)(?:[.-](?:contract|r\d+))*\.(?:md|json)/,
    /\b(U\d+[a-z]?)\b/,
  ]
  for (const p of pats) {
    const m = p.exec(text)
    if (m?.[1]) return m[1]
  }
  return undefined
}

/** A unit the conductor finished with: its unit worktree removed or its `sparra/<unit>` branch deleted. */
export function finishedUnitsOf(cmd: string): string[] {
  const out: string[] = []
  for (const seg of segments(cmd)) {
    const args = gitArgs(seg)
    if (!args) continue
    if (args[0] === 'worktree' && args[1] === 'remove') {
      for (const a of args.slice(2)) {
        const m = /-unit-([\w.-]+?)\/?$/.exec(a)
        if (m?.[1]) out.push(m[1])
      }
    } else if (args[0] === 'branch' && (args.includes('-d') || args.includes('-D'))) {
      for (const a of args.slice(1)) {
        const m = /^sparra\/([\w.-]+)$/.exec(a)
        if (m?.[1]) out.push(m[1])
      }
    }
  }
  return out
}

/** A `sparra …` CLI call (bin, `node bin/sparra.mjs`, `npm run sparra --`, `npx sparra`): its argv tail. */
const SPARRA_CLI = /^(?:\w+=\S+\s+)*(?:npx\s+)?(?:sparra|node\s+\S*sparra\.mjs|npm\s+(?:--prefix\s+\S+\s+)?run(?:-script)?\s+sparra(?:\s+--)?)\s+(.*)$/

/** Units the conductor tore down with `sparra role rm-worktree --name <U>`. */
export function rmWorktreeUnitsOf(cmd: string): string[] {
  const out: string[] = []
  for (const seg of segments(cmd)) {
    const rest = SPARRA_CLI.exec(seg)?.[1]
    if (!rest || !/^role\s+rm-worktree\b/.test(rest)) continue
    const m = /--name(?:=|\s+)["']?([\w.-]+)/.exec(rest)
    if (m?.[1]) out.push(m[1])
  }
  return out
}

/** `sparra worktree prune --merged … --yes` (a dry run without `--yes` removes nothing). */
export const prunesMerged = (cmd: string) =>
  segments(cmd).some(seg => {
    const rest = SPARRA_CLI.exec(seg)?.[1]
    return !!rest && /^worktree\s+prune\b/.test(rest) && /(^|\s)--merged\b/.test(rest) && /(^|\s)--yes\b/.test(rest)
  })

/** The units a prune's output reports as removed (`✓ removed <name>`), never `would remove` / `keep`. */
export function prunedUnitsOf(output: string): string[] {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '')
  return [...plain.matchAll(/^\s*(?:\S\s+)?removed\s+([\w.-]+)\s*$/gm)].flatMap(m => (m[1] ? [m[1]] : []))
}

/** Units whose `sparra/<U>` branch a `git merge` (incl. `--ff-only`) folds in. */
export function mergedUnitsOf(cmd: string): string[] {
  const out: string[] = []
  for (const seg of segments(cmd)) {
    const args = gitArgs(seg)
    if (args?.[0] !== 'merge' || args.some(a => /^--(abort|quit|continue|skip)$/.test(a))) continue
    for (const a of args.slice(1)) {
      const m = /^(?:refs\/heads\/)?sparra\/([\w.-]+)$/.exec(a.replace(/^['"]|['"]$/g, ''))
      if (m?.[1]) out.push(m[1])
    }
  }
  return out
}

/** Git's own words for a merge that did not land. */
const MERGE_FAILED = /CONFLICT|Automatic merge failed|Not possible to fast-forward|not something we can merge|^(?:fatal|error):|Aborting/m

const normUnit = (u: string) => (/^u\d+[a-z]?$/i.test(u) ? u.toUpperCase() : u)

/** Same key whether a unit is named `U3`, `u3`, or `u3-best-round`. */
export function unitKey(u: string): string {
  const m = /^(u\d+[a-z]?)(?:[-_.]|$)/i.exec(u)
  return m?.[1] ? m[1].toUpperCase() : normUnit(u)
}

const isUKey = (s: string) => /^u\d+[a-z]?(?:[-_.]|$)/i.test(s)

/** A unit's stem from any of its names: a path, `<stem>.md`, `<stem>.contract(.md)`, `<stem>.r2.md`. */
export const unitStem = (raw: string) =>
  (raw.replace(/\/+$/, '').split('/').pop() ?? raw)
    .replace(/\.(md|json)$/i, '')
    .replace(/(?:[.-](?:contract|brief|r\d+))+$/i, '')

/**
 * One key per unit across briefs, contracts and worktrees: `u<N>` names key on `U<N>`; any other
 * name keys on its stem, and a worktree name that is a dash-prefix of exactly one known brief /
 * contract stem (`sec-b` → `sec-b-holdout`) is that unit.
 */
export function canonUnit(raw: string, stemsSeen: Iterable<string> = []): string {
  const s = unitStem(raw)
  if (isUKey(s)) return unitKey(s)
  const longer = [...stemsSeen].filter(t => t.startsWith(`${s}-`))
  return longer.length === 1 && longer[0] ? longer[0] : s
}

const known = new Set<string>()
const accepted = new Set<string>()
const stems = new Set<string>()
const agentUnit = new Map<string, string>()
/** Agent id → what its run_role says it writes. */
const agentRun = new Map<string, RunArgs>()
/** Launch description → what its `Agent` prompt says it writes (until its run_role arrives). */
const launchRun = new Map<string, RunArgs>()
/** Unit → the live writers (agent ids / BUILD) whose tree made the git guard refuse a discard in its worktree. */
const guardBlocked = new Map<string, Set<string>>()
let step = 0
let stepLaunches = 0
let stepLaunchedUnits = new Set<string>()
let turnLaunches = 0
let maxInFlight: number | undefined

const canon = (raw: string) => canonUnit(raw, stems)

/** Learn a brief / contract stem, re-keying a shorter worktree name already tracked for it. */
function learnStem(raw: string) {
  const s = unitStem(raw)
  if (!s || isUKey(s) || stems.has(s)) return
  stems.add(s)
  const moved = (k: string) => k !== s && !stems.has(k) && s.startsWith(`${k}-`) && canon(k) === s
  for (const set of [known, accepted, stepLaunchedUnits])
    for (const k of [...set]) if (moved(k)) (set.delete(k), set.add(s))
  for (const [id, k] of agentUnit) if (moved(k)) agentUnit.set(id, s)
  for (const [k, by] of [...guardBlocked]) if (moved(k)) (guardBlocked.delete(k), guardBlocked.set(s, by))
}

/** Brief / contract stems a launch prompt names. */
export const stemsIn = (text: string) =>
  [...text.matchAll(/\.sparra\/(?:briefs|contracts)\/([\w.-]+?\.(?:md|json))/g)].flatMap(m => (m[1] ? [m[1]] : []))

const BUSY = new Set(['pending', 'running', 'waiting'])
const isSparraRole = (t: string | undefined) => !!t && /sparra-role/.test(t)

async function busyUnits($: EngineInterface): Promise<Set<string>> {
  const busy = new Set(stepLaunchedUnits)
  try {
    for (const a of await $.agent.list()) {
      if (!BUSY.has(a.status)) continue
      const u = agentUnit.get(a.id) ?? (isSparraRole(a.type) ? unitOf(a.description) : undefined)
      if (u) busy.add(canon(u))
    }
  } catch {
    // no agent listing — fall back to this step's launches only
  }
  return busy
}

/** At or over the declared `/sparra-units max <N>` cap, so one more launch is not under-scheduling. */
async function atCap($: EngineInterface, launched: number): Promise<boolean> {
  if (maxInFlight === undefined) return false
  let listed = 0
  try {
    listed = (await $.agent.list()).filter(a => BUSY.has(a.status) && isSparraRole(a.type)).length
  } catch {
    // no agent listing — count this step's / turn's launches
  }
  return Math.max(listed, launched) >= maxInFlight
}

export function idleUnits(all: Iterable<string>, busy: Set<string>, done: Set<string>): string[] {
  return [...all].filter(u => !busy.has(u) && !done.has(u)).sort()
}

/** Drop a guard-blocked unit once none of its blockers is in flight (no agent listing: keep it). */
async function pruneGuardBlocked($: EngineInterface): Promise<void> {
  if (!guardBlocked.size) return
  try {
    const inFlight = new Set((await $.agent.list()).filter(a => BUSY.has(a.status)).map(a => a.id))
    const root = await sessionDir($, 'root')
    const build = root !== undefined && (await liveBuildTrees($, root)) !== undefined
    for (const [u, by] of [...guardBlocked]) if (![...by].some(b => (b === BUILD ? build : inFlight.has(b)))) guardBlocked.delete(u)
  } catch {
    // no agent listing — keep the entries
  }
}

/** Known units with no worker in flight and not accepted: the idle ones, and those the git guard holds. */
async function idleNow($: EngineInterface): Promise<{ idle: string[]; blocked: string[] }> {
  const busy = await busyUnits($)
  await pruneGuardBlocked($)
  const free = idleUnits(known, busy, accepted)
  return { idle: free.filter(u => !guardBlocked.has(u)), blocked: free.filter(u => guardBlocked.has(u)) }
}

export const underScheduledNote = (idle: string[], guardBlocked: string[] = []) =>
  `${PLUGIN}: under-scheduling tripwire — this step launched ONE sparra-role worker while ` +
  `${idle.join(', ')} ${idle.length === 1 ? 'has' : 'have'} no worker in flight and ${idle.length === 1 ? 'is' : 'are'} not accepted. ` +
  `If runnable, launch ${idle.length === 1 ? 'it' : 'them'} now (all in ONE message, in the background); ` +
  `if not (dependency, same-seam conflict, awaiting a decision), say why in one line.` +
  (guardBlocked.length ? ` (${guardBlocked.join(', ')} blocked by the live-run git guard until its writer settles — not idle.)` : '')

// --------------------------------------------------------------- git guard

/** Split a shell line into simple commands (best effort: &&, ||, ;, |, newlines). */
const segments = (cmd: string) => cmd.split(/&&|\|\||;|\||\n/).map(s => s.trim()).filter(Boolean)

const gitArgs = (seg: string) => {
  const m = /^(?:\w+=\S+\s+)*git\s+(?:-C\s+\S+\s+)?(.*)$/.exec(seg)
  return m?.[1]?.split(/\s+/).filter(Boolean)
}

/**
 * `p` resolved against `dir` and normalized (quotes stripped, no `.` / `..` segments, no trailing
 * `/`). Undefined when it can't be resolved without a shell (`~`, `$VAR`, a glob, `cd -`) or is
 * relative to an unknown `dir`.
 */
export function resolveDir(dir: string | undefined, p: string): string | undefined {
  const raw = p.trim().replace(/^(['"])(.*)\1$/, '$2')
  if (!raw || raw === '-' || /[$`~*?]/.test(raw)) return undefined
  if (!raw.startsWith('/') && dir === undefined) return undefined
  const out: string[] = []
  for (const s of (raw.startsWith('/') ? raw : `${dir}/${raw}`).split('/')) {
    if (!s || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  return `/${out.join('/')}`
}

const norm = (p: string) => resolveDir('/', p) ?? p

/** `target` is `tree` or inside it — a path-boundary match, never a bare prefix (`/a-unit-x-2` is not in `/a-unit-x`). */
export function inTree(target: string, tree: string): boolean {
  const t = norm(target)
  const r = norm(tree)
  return t === r || t.startsWith(r === '/' ? '/' : `${r}/`)
}

/** One git call's global options: every `-C <dir>` (cumulative, as git applies them) and a `--work-tree`. */
function gitCall(seg: string): { dirs: string[]; workTree?: string; args: string[] } | undefined {
  const m = /^(?:\w+=\S+\s+)*git\s+(.*)$/.exec(seg)
  if (!m?.[1]) return undefined
  const toks = m[1].split(/\s+/).filter(Boolean)
  const dirs: string[] = []
  let workTree: string | undefined
  let i = 0
  while (i < toks.length && toks[i]!.startsWith('-')) {
    const t = toks[i]!
    const eq = /^--(work-tree|git-dir|namespace)=(.*)$/.exec(t)
    if (eq) {
      if (eq[1] === 'work-tree') workTree = eq[2]
      i += 1
    } else if (t === '-C' || t === '-c' || t === '--work-tree' || t === '--git-dir' || t === '--namespace') {
      if (t === '-C') dirs.push(toks[i + 1] ?? '')
      if (t === '--work-tree') workTree = toks[i + 1]
      i += 2
    } else i += 1
  }
  return { dirs, workTree, args: toks.slice(i) }
}

type GitSeg = { args: string[]; target: string | undefined; cdWorktree: boolean; mutating: boolean; discard: boolean }

/** Every git segment of a shell line with the tree it targets: the running `cd`, then its `-C` / `--work-tree`. */
function gitSegments(cmd: string, cwd: string | undefined, inWorktree: boolean): GitSeg[] {
  const out: GitSeg[] = []
  let dir = cwd === undefined ? undefined : norm(cwd)
  let cdWorktree = inWorktree
  for (const raw of segments(cmd)) {
    const seg = raw.replace(/^[({!\s]+/, '').replace(/[)}\s]+$/, '')
    const cd = /^(?:cd|pushd)(?:\s+(.+))?$/.exec(seg)
    if (cd) {
      if (cd[1]) cdWorktree = cdWorktree || /worktrees?\//.test(cd[1])
      dir = cd[1] ? resolveDir(dir, cd[1]) : undefined
      continue
    }
    const g = gitCall(seg)
    if (!g || !g.args.length) continue
    let target = dir
    for (const d of g.dirs) target = resolveDir(target, d)
    if (g.workTree !== undefined) target = resolveDir(target, g.workTree)
    const [sub, ...rest] = g.args
    const has = (f: string) => rest.includes(f)
    const discard =
      (sub === 'reset' && has('--hard')) ||
      (sub === 'checkout' && !has('-b') && !has('-B') && (has('--') || has('.') || rest.some(r => !r.startsWith('-') && /\.[a-z]{1,5}$/i.test(r)))) ||
      (sub === 'restore' && !has('--staged')) ||
      (sub === 'clean' && rest.some(r => /^-\w*f/.test(r))) ||
      (sub === 'stash' && !/^(list|show|apply)$/.test(rest[0] ?? ''))
    out.push({ args: g.args, target, cdWorktree, discard, mutating: discard || sub === 'commit' || sub === 'merge' || sub === 'push' })
  }
  return out
}

/**
 * The tree a shell line's git touches, from `cwd`: the target of its discarding or mutating git
 * segment, else of its last git segment, else the dir it ends in. `?` when a `cd` / `-C` can't be
 * resolved without a shell.
 */
export function commandTreeOf(cmd: string, cwd: string): string {
  const segs = gitSegments(cmd, cwd, false)
  const pick = segs.find(s => s.mutating) ?? segs[segs.length - 1]
  if (pick) return pick.target ?? '?'
  return gitSegments(`${cmd}\ngit status`, cwd, false).pop()?.target ?? '?'
}

/** What a run writes: `roleKind`, a unit worktree name, a judge's `worktree: true`, a `workspace`. */
export type RunArgs = { roleKind?: string; unitWorktree?: string; worktree?: boolean; workspace?: string }

/**
 * The tree a live run writes, or null when it writes none another command could clobber: a
 * unit-worktree generator writes `<dirname(root)>/<basename(root)>-unit-<name>` (the runner's
 * `defaultUnitWorktreeDir`); any other generator, and an in-place judge, writes its `workspace`
 * (default root); a judge with `worktree: true` writes only its own throwaway snapshot.
 */
export function writeTreeOf(run: RunArgs, root: string): string | null {
  const r = norm(root)
  const unit = run.unitWorktree && !/^(true|false)$/.test(run.unitWorktree) ? run.unitWorktree : undefined
  const gen = run.roleKind === 'generator' || (run.roleKind === undefined && unit !== undefined)
  if (gen && unit) {
    const cut = r.lastIndexOf('/')
    return `${r.slice(0, cut)}/${r.slice(cut + 1)}-unit-${unit}`
  }
  if (!gen && run.worktree === true) return null
  return run.workspace ? (resolveDir(r, run.workspace) ?? r) : r
}

const ROLE_KIND = '(contract-generator|contract-evaluator|generator|evaluator|reviewer)'

/** What a `sparra-role` launch says it will write, from its description and prompt (best effort). */
export function launchRunOf(description: string, prompt: string): RunArgs {
  const text = `${description}\n${prompt}`
  const roleKind =
    new RegExp(`roleKind["'\`]?\\s*[:=]\\s*["'\`]?${ROLE_KIND}\\b`).exec(text)?.[1] ??
    new RegExp(`--kind[=\\s]+${ROLE_KIND}\\b`).exec(text)?.[1] ??
    new RegExp(`\\b${ROLE_KIND}\\b`).exec(description)?.[1] ??
    new RegExp(`\\b${ROLE_KIND}\\b`).exec(prompt)?.[1]
  const unitWorktree =
    /unitWorktree["'`]?\s*[:=]\s*["'`]?(?!(?:true|false)\b)([\w.-]+)/.exec(text)?.[1] ?? /--unit-worktree[=\s]+["']?([\w.-]+)/.exec(text)?.[1]
  const worktree = /(?<![\w-])worktree["'`]?\s*[:=]\s*["'`]?true\b/.test(text) || /(?:^|\s)--worktree(?![\w-])/.test(text)
  const workspace =
    /(?<![\w-])workspace["'`]?\s*[:=]\s*["'`]?([^\s"'`,})]+)/.exec(text)?.[1] ?? /--workspace[=\s]+["']?([^\s"']+)/.exec(text)?.[1]
  return { roleKind, unitWorktree, worktree: worktree || undefined, workspace }
}

/** A `sparra build` is live iff state.json changed under 2 minutes ago AND it says a build marked itself running. */
export function liveBuildFromState(state: unknown, mtimeMs: number, nowMs: number): boolean {
  const active = (state as { build?: { activeBuild?: unknown } } | null)?.build?.activeBuild
  return nowMs - mtimeMs < 2 * 60 * 1000 && typeof active === 'object' && active !== null
}

/** The unit whose worktree (`<dirname(root)>/<basename(root)>-unit-<name>`) holds `target`. */
export function unitOfTree(target: string, root: string): string | undefined {
  const r = norm(root)
  const cut = r.lastIndexOf('/')
  const prefix = `${r.slice(0, cut)}/${r.slice(cut + 1)}-unit-`
  const t = norm(target)
  return t.startsWith(prefix) ? t.slice(prefix.length).split('/')[0] || undefined : undefined
}

export type GitVerdict =
  | { kind: 'deny'; why: string; target?: string; blockers?: string[] }
  | { kind: 'warn'; why: string; target?: string; blockers?: string[] }
  | { kind: 'ok' }

/** The live writers (ids) whose tree holds `target`; an unresolvable target (undefined) is held by every live writer. */
export type LiveWriters = (target: string | undefined) => string[]

/**
 * Judge every git segment of `cmd` against its own target tree: a discard denies the whole line when
 * a live writer writes that tree; a commit/merge/push there warns.
 * @param live the live writers by tree (or `true` / `false`: everything / nothing is live)
 * @param inWorktree the command runs inside a linked git worktree
 * @param cwd the dir the command starts in (targets are resolved from it)
 */
export function judgeGit(cmd: string, live: boolean | LiveWriters, inWorktree: boolean, cwd?: string): GitVerdict {
  const writersAt: LiveWriters = typeof live === 'function' ? live : () => (live ? ['live'] : [])
  let warn: GitVerdict | undefined
  for (const s of gitSegments(cmd, cwd, inWorktree)) {
    const [sub, ...rest] = s.args
    const has = (f: string) => rest.includes(f)

    if (sub === 'checkout' && (has('--ours') || has('--theirs')))
      return { kind: 'deny', why: '`git checkout --ours/--theirs` discards the auto-merged regions of a conflicted file — resolve the hunks by hand' }
    if ((sub === 'checkout' || sub === 'switch') && s.cdWorktree && /^(main|master)$/.test(rest.filter(r => !r.startsWith('-'))[0] ?? ''))
      return { kind: 'deny', why: 'switching a worktree to main — merge from the MAIN checkout, never `git checkout main && merge` inside a worktree' }

    if (!s.mutating) continue
    const blockers = writersAt(s.target)
    if (!blockers.length) continue
    const where = s.target ? ` in ${s.target}` : ''
    if (s.discard)
      return {
        kind: 'deny',
        why: `\`git ${s.args.slice(0, 3).join(' ')}\` can discard uncommitted work${where} while a live Sparra run writes there — commit the generator's work first, or wait for the run to settle`,
        target: s.target,
        blockers,
      }
    warn ??= {
      kind: 'warn',
      why: `a Sparra run is still live${where} — \`git ${sub}\` now can race its finalization; check .sparra/state.json and the worker status (not ps) before landing`,
      target: s.target,
      blockers,
    }
  }
  return warn ?? { kind: 'ok' }
}

/** The id the live-build blocker goes by (agent ids never look like this). */
const BUILD = 'sparra build'

type Writer = { id: string; label: string; tree: string }

/** Each in-flight `sparra-role` worker's write tree: its run_role args, else its launch prompt (or listed
 *  description), else root — a worker nothing attributes counts as writing the main checkout. */
async function liveWriters($: EngineInterface, root: string): Promise<Writer[]> {
  try {
    const running = (await $.agent.list()).filter(a => BUSY.has(a.status) && isSparraRole(a.type))
    return running.flatMap(a => {
      const run = agentRun.get(a.id) ?? launchRun.get(a.description) ?? launchRunOf(a.description, '')
      const tree = writeTreeOf(run, root)
      return tree === null ? [] : [{ id: a.id, label: a.description || a.id, tree }]
    })
  } catch {
    return [] // no agent listing — no worker known to be live
  }
}

/** The trees a live `sparra build` writes (root + its recorded `build.workspaceDir`), or undefined. */
async function liveBuildTrees($: EngineInterface, root: string): Promise<string[] | undefined> {
  try {
    const p = `${root}/.sparra/state.json`
    if (!(await $.fs.exists(p))) return undefined
    const st = await $.fs.stat(p, { resolve: false })
    const state = JSON.parse(String(await $.fs.read(p))) as { build?: { workspaceDir?: unknown } }
    if (!liveBuildFromState(state, st.mtimeMs, await $.clock.now())) return undefined
    const ws = state.build?.workspaceDir
    return [root, ...(typeof ws === 'string' && ws ? [resolveDir(root, ws) ?? root] : [])]
  } catch {
    return undefined // unreadable / mid-write state — no build known to be live
  }
}

const liveText = (blockers: string[], writers: Writer[]) => {
  const ws = writers.filter(w => blockers.includes(w.id))
  return [
    ...(ws.length ? [`${ws.length} sparra-role worker(s) (${ws.map(w => w.label).join(', ')})`] : []),
    ...(blockers.includes(BUILD) ? ['a `sparra build` run (state.json marks build.activeBuild and changed in the last 2 minutes)'] : []),
  ].join('; ')
}

async function sessionDir($: EngineInterface, which: 'root' | 'cwd'): Promise<string | undefined> {
  try {
    return norm(which === 'root' ? await $.session.root() : await $.session.cwd())
  } catch {
    return undefined
  }
}

async function inLinkedWorktree($: EngineInterface): Promise<boolean> {
  try {
    const cwd = await $.session.cwd()
    const st = await $.fs.stat(`${cwd}/.git`, { resolve: false })
    return st.kind === 'file'
  } catch {
    return false
  }
}

// ------------------------------------------------------------------- lint

export function lintBrief(text: string, kind: 'brief' | 'contract'): string[] {
  if (text.includes(LINT_OK)) return []
  const out: string[] = []
  if (/(?:>=?|≥|at least|no fewer than|~|about|approximately)\s*\d{3,}\s*(?:tests?|passing|specs?|cases)\b|\bsuite is\s*~?\s*\d{3,}/i.test(text))
    out.push('quotes a test-suite count — judge-sandbox skips make the evaluator count lower, so a count floor is unwinnable; assert "no NEW failures" against a measured baseline')
  if (/\becho\s+\$\?/.test(text))
    out.push('checks an exit code with `echo $?` — use `cmd; rc=$?; test "$rc" -eq 0` so a failure fails the check')
  if (kind === 'contract' && /make update-plugin|fresh (?:claude code|cc) session|\bgit push\b|after (?:the )?merge to main|post-merge/i.test(text))
    out.push('a contract assertion names a host-only / post-merge step (plugin update, fresh session, push, post-merge) that the generator cannot do in its worktree — carve it out as a conductor step')
  return out
}

export const lintKindOf = (path: string): 'brief' | 'contract' | undefined =>
  /(^|\/)\.sparra\/contracts\//.test(path) || /contract[^/]*\.md$/i.test(path)
    ? 'contract'
    : /(^|\/)\.sparra\/(briefs|loop[^/]*)\//.test(path) && /brief|\.md$/i.test(path)
      ? 'brief'
      : undefined

const lintNote = (where: string, issues: string[]) =>
  `${PLUGIN}: lint on ${where} —\n${issues.map(i => `- ${i}`).join('\n')}\n(Add "${LINT_OK}" to the text to silence a deliberate one.)`

// --------------------------------------------------------------- register

export const register: Register = on => {
  // ---- tripwire bookkeeping

  on('turn.start', ($, e, next) => {
    turnLaunches = 0
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      step += 1
      stepLaunches = 0
      stepLaunchedUnits = new Set()
    }
    return yield* next(e)
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Agent' }>
    if (t.agentId !== undefined || !isSparraRole(t.subagent_type)) return next(e)
    const text = `${t.description}\n${t.prompt}`
    launchRun.set(t.description, launchRunOf(t.description, t.prompt))
    stemsIn(text).forEach(learnStem)
    const raw = unitOf(text)
    const unit = raw ? canon(raw) : undefined
    const myStep = step
    stepLaunches += 1
    turnLaunches += 1
    if (unit) {
      known.add(unit)
      stepLaunchedUnits.add(unit)
    }
    const r = await next(e)
    if (r.deny !== undefined || myStep !== step || stepLaunches !== 1 || (await atCap($, stepLaunches))) return r
    const { idle, blocked } = await idleNow($)
    if (!idle.length) return r
    return { ...r, context: [...(r.context ?? []), underScheduledNote(idle, blocked)] }
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if ((e as { agentId?: string }).agentId === undefined && turnLaunches === 1 && !(await atCap($, turnLaunches))) {
      const { idle } = await idleNow($)
      if (idle.length) $.ui.toast(`sparra: launched 1 worker; ${idle.join(', ')} idle`, { timeoutMs: 8000 })
    }
    return r
  })

  // A worker's run_role tells us which unit its agent is on, and whether that unit was accepted.
  on('tool.call', { tool: RUN_ROLE }, async ($, e, next) => {
    const args = e as Record<string, unknown>
    for (const p of [args.contractPath, args.briefPath]) if (typeof p === 'string') learnStem(p)
    const label = [args.unitWorktree, args.contractPath, args.briefPath].find(v => typeof v === 'string') as string | undefined
    const raw = label ? unitOf(`unitWorktree: ${label.split('/').pop()}`) : undefined
    const unit = raw ? canon(raw) : undefined
    if (unit) {
      known.add(unit)
      if (e.agentId) agentUnit.set(e.agentId, unit)
    }
    if (e.agentId) {
      const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
      agentRun.set(e.agentId, {
        roleKind: str(args.roleKind),
        unitWorktree: str(args.unitWorktree),
        worktree: args.worktree === true || undefined,
        workspace: str(args.workspace),
      })
    }

    const brief = typeof args.brief === 'string' ? args.brief : undefined
    if (brief) {
      const issues = lintBrief(brief, 'brief')
      if (issues.length) return { deny: `${lintNote('the inline run_role brief', issues)}\nFix the brief before spending a role run.` }
    }

    const r = await next(e)
    if (unit && args.roleKind === 'evaluator' && typeof r.text === 'string') {
      try {
        const env = JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)) as { verdict?: string; sameModelGrade?: boolean }
        if (env.verdict?.toUpperCase() === 'PASS' && !env.sameModelGrade) accepted.add(unit)
        else accepted.delete(unit)
      } catch {
        // not an envelope
      }
    }
    return r
  })

  // Tearing a unit's worktree down is the conductor finishing with it (accepted or abandoned).
  on('tool.call', { tool: 'mcp__sparra-run__remove_unit_worktree' }, async ($, e, next) => {
    const r = await next(e)
    const args = e as Record<string, unknown>
    const name = [args.name, args.unit, args.unitWorktree].find(v => typeof v === 'string') as string | undefined
    if (name && r.deny === undefined && !r.isError) accepted.add(canon(name))
    return r
  })

  on('session.start', async ($, e, next) => {
    known.clear()
    accepted.clear()
    stems.clear()
    agentUnit.clear()
    agentRun.clear()
    launchRun.clear()
    guardBlocked.clear()
    stepLaunches = 0
    stepLaunchedUnits = new Set()
    turnLaunches = 0
    maxInFlight = undefined
    await $.command.register({
      name: 'sparra-units',
      description: 'sparra-loop-discipline: list | done <U> | reopen <U> | forget <U> | max [N|off] | reset',
    })
    return next(e)
  })

  on('command.run', { command: 'sparra-units' }, async ($, e) => {
    const [verb = 'list', ...names] = e.args.trim().split(/\s+/).filter(Boolean)
    if (verb === 'max') {
      const n = names[0]
      if (n !== undefined) {
        if (/^(0|off|none|unlimited)$/i.test(n)) maxInFlight = undefined
        else if (/^[1-9]\d*$/.test(n)) maxInFlight = Number(n)
        else return { text: `/sparra-units max takes a positive worker count, or off (got "${n}").` }
      }
      return {
        text:
          maxInFlight === undefined
            ? 'max in flight: unlimited (the tripwire fires on any single launch with idle units)'
            : `max in flight: ${maxInFlight} (the tripwire stays silent at ${maxInFlight}+ worker(s) in flight)`,
      }
    }
    const us = names.map(canon)
    if (verb === 'done') us.forEach(u => (known.add(u), accepted.add(u)))
    else if (verb === 'reopen') us.forEach(u => (known.add(u), accepted.delete(u)))
    else if (verb === 'forget') us.forEach(u => (known.delete(u), accepted.delete(u), guardBlocked.delete(u)))
    else if (verb === 'reset') {
      for (const m of [known, accepted, stems, agentUnit, agentRun, launchRun, guardBlocked]) m.clear()
      maxInFlight = undefined
    }
    const busy = await busyUnits($)
    await pruneGuardBlocked($)
    const rows = [...known]
      .sort()
      .map(u => `  ${u}: ${accepted.has(u) ? 'accepted' : busy.has(u) ? 'in flight' : guardBlocked.has(u) ? 'blocked by the live-run git guard' : 'idle'}`)
    const cap = maxInFlight === undefined ? '' : `\n(max in flight: ${maxInFlight})`
    return { text: (rows.length ? `sparra units:\n${rows.join('\n')}` : 'No sparra units seen this session.') + cap }
  })

  // ---- git guard + unit teardown

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Bash' }>
    const git = /\bgit\b/.test(t.command)
    const removing = rmWorktreeUnitsOf(t.command)
    const pruning = prunesMerged(t.command)
    const merging = git ? mergedUnitsOf(t.command) : []
    if (!git && !removing.length && !pruning) return next(e)
    let v: GitVerdict = { kind: 'ok' }
    let live: string | undefined
    if (git) {
      for (const u of finishedUnitsOf(t.command)) known.has(canon(u)) && accepted.add(canon(u))
      const cwd = await sessionDir($, 'cwd')
      const root = (await sessionDir($, 'root')) ?? cwd ?? '/'
      const writers = await liveWriters($, root)
      const build = await liveBuildTrees($, root)
      const at: LiveWriters = target => [
        ...writers.filter(w => target === undefined || inTree(target, w.tree)).map(w => w.id),
        ...(build && (target === undefined || build.some(b => inTree(target, b))) ? [BUILD] : []),
      ]
      v = judgeGit(t.command, at, await inLinkedWorktree($), cwd)
      if (v.kind !== 'ok' && v.blockers) live = liveText(v.blockers, writers)
      if (v.kind === 'deny') {
        const unit = v.target && v.blockers ? unitOfTree(v.target, root) : undefined
        if (unit) guardBlocked.set(canon(unit), new Set([...(guardBlocked.get(canon(unit)) ?? []), ...v.blockers!]))
        return { deny: `${PLUGIN}: ${v.why}.${live ? ` (live: ${live})` : ''}` }
      }
    }
    const r = await next(e)
    if (r.deny === undefined && !r.isError) {
      const out = typeof r.text === 'string' ? r.text : ''
      const done = [...removing, ...(pruning ? prunedUnitsOf(out) : []), ...(MERGE_FAILED.test(out) ? [] : merging)]
      for (const u of done) accepted.add(canon(u))
    }
    if (v.kind === 'warn' && r.deny === undefined) return { ...r, context: [...(r.context ?? []), `${PLUGIN}: ${v.why} (live: ${live}).`] }
    return r
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${PLUGIN}: its git guard failed.` }))

  // ---- brief / contract lint on write

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Write' }>
    const kind = lintKindOf(t.file_path)
    const r = await next(e)
    if (!kind || r.deny !== undefined) return r
    const issues = lintBrief(t.content, kind)
    if (!issues.length) return r
    $.ui.toast(`${kind} lint: ${issues.length} issue(s) in ${t.file_path.split('/').pop()}`)
    return { ...r, context: [...(r.context ?? []), lintNote(t.file_path, issues)] }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Edit' }>
    const kind = lintKindOf(t.file_path)
    const r = await next(e)
    if (!kind || r.deny !== undefined) return r
    const issues = lintBrief(t.new_string, kind)
    if (!issues.length) return r
    $.ui.toast(`${kind} lint: ${issues.length} issue(s) in ${t.file_path.split('/').pop()}`)
    return { ...r, context: [...(r.context ?? []), lintNote(t.file_path, issues)] }
  }).catch(($, e, next) => next(e))
}
