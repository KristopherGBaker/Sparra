import type { EngineInterface, Register } from 'claude-code'

// sparra-loop-discipline — the /sparra:sparra-loop rules that keep getting broken, in code.
//
// 2. Under-scheduling tripwire: a conductor step that launches ONE sparra-role worker while
//    other known units sit idle (no worker in flight, not accepted) gets a note on that
//    launch's result, and a toast if the turn ends that way.
// 4. Live-run git guard: while a role worker or a `sparra build|conduct` run is live, refuse
//    git that silently discards work (reset --hard, checkout/restore of files, clean -f,
//    stash); always refuse `checkout --ours/--theirs` (it drops auto-merged regions) and a
//    branch switch to main inside a worktree. A commit/merge on main while live gets a note.
// 5. Brief/contract lint: suite-count floors (judge-sandbox skips make counts lower),
//    `echo $?` exit checks, and host-only post-merge steps in a contract — flagged on Write/Edit
//    of a brief/contract, refused on an inline run_role brief (it is about to spend).

const PLUGIN = 'sparra-loop-discipline'
const RUN_ROLE = 'mcp__sparra-run__run_role'
const LIVE_WINDOW_MS = 15 * 60 * 1000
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

const normUnit = (u: string) => (/^u\d+[a-z]?$/i.test(u) ? u.toUpperCase() : u)

/** Same key whether a unit is named `U3`, `u3`, or `u3-best-round`. */
export function unitKey(u: string): string {
  const m = /^(u\d+[a-z]?)(?:[-_.]|$)/i.exec(u)
  return m?.[1] ? m[1].toUpperCase() : normUnit(u)
}

const known = new Set<string>()
const accepted = new Set<string>()
const agentUnit = new Map<string, string>()
let step = 0
let stepLaunches = 0
let stepLaunchedUnits = new Set<string>()
let turnLaunches = 0

const BUSY = new Set(['pending', 'running', 'waiting'])
const isSparraRole = (t: string | undefined) => !!t && /sparra-role/.test(t)

async function busyUnits($: EngineInterface): Promise<Set<string>> {
  const busy = new Set(stepLaunchedUnits)
  try {
    for (const a of await $.agent.list()) {
      if (!BUSY.has(a.status)) continue
      const u = agentUnit.get(a.id) ?? (isSparraRole(a.type) ? unitOf(a.description) : undefined)
      if (u) busy.add(unitKey(u))
    }
  } catch {
    // no agent listing — fall back to this step's launches only
  }
  return busy
}

export function idleUnits(all: Iterable<string>, busy: Set<string>, done: Set<string>): string[] {
  return [...all].filter(u => !busy.has(u) && !done.has(u)).sort()
}

export const underScheduledNote = (idle: string[]) =>
  `${PLUGIN}: under-scheduling tripwire — this step launched ONE sparra-role worker while ` +
  `${idle.join(', ')} ${idle.length === 1 ? 'has' : 'have'} no worker in flight and ${idle.length === 1 ? 'is' : 'are'} not accepted. ` +
  `If runnable, launch ${idle.length === 1 ? 'it' : 'them'} now (all in ONE message, in the background); ` +
  `if not (dependency, same-seam conflict, awaiting a decision), say why in one line.`

// --------------------------------------------------------------- git guard

/** Split a shell line into simple commands (best effort: &&, ||, ;, |, newlines). */
const segments = (cmd: string) => cmd.split(/&&|\|\||;|\||\n/).map(s => s.trim()).filter(Boolean)

const gitArgs = (seg: string) => {
  const m = /^(?:\w+=\S+\s+)*git\s+(?:-C\s+\S+\s+)?(.*)$/.exec(seg)
  return m?.[1]?.split(/\s+/).filter(Boolean)
}

export type GitVerdict = { kind: 'deny'; why: string } | { kind: 'warn'; why: string } | { kind: 'ok' }

/**
 * @param live a role worker / sparra run is in flight
 * @param inWorktree the command runs inside a linked git worktree
 */
export function judgeGit(cmd: string, live: boolean, inWorktree: boolean): GitVerdict {
  let cdWorktree = inWorktree
  for (const seg of segments(cmd)) {
    const cd = /^cd\s+(\S+)/.exec(seg)
    if (cd?.[1]) cdWorktree = cdWorktree || /worktrees?\//.test(cd[1])
    const a = gitArgs(seg)
    if (!a || !a.length) continue
    const [sub, ...rest] = a
    const has = (f: string) => rest.includes(f)

    if (sub === 'checkout' && (has('--ours') || has('--theirs')))
      return { kind: 'deny', why: '`git checkout --ours/--theirs` discards the auto-merged regions of a conflicted file — resolve the hunks by hand' }
    if ((sub === 'checkout' || sub === 'switch') && cdWorktree && /^(main|master)$/.test(rest.filter(r => !r.startsWith('-'))[0] ?? ''))
      return { kind: 'deny', why: 'switching a worktree to main — merge from the MAIN checkout, never `git checkout main && merge` inside a worktree' }

    if (!live) continue
    const discard =
      (sub === 'reset' && has('--hard')) ||
      (sub === 'checkout' && !has('-b') && !has('-B') && (has('--') || has('.') || rest.some(r => !r.startsWith('-') && /\.[a-z]{1,5}$/i.test(r)))) ||
      (sub === 'restore' && !has('--staged')) ||
      (sub === 'clean' && rest.some(r => /^-\w*f/.test(r))) ||
      (sub === 'stash' && !/^(list|show|apply)$/.test(rest[0] ?? ''))
    if (discard)
      return { kind: 'deny', why: `\`git ${a.slice(0, 3).join(' ')}\` can discard uncommitted work while a Sparra run is live — commit the generator's work first, or wait for the run to settle` }
    if (sub === 'commit' || sub === 'merge' || sub === 'push')
      return { kind: 'warn', why: `a Sparra run is still live — \`git ${sub}\` now can race its finalization; check run.json updatedAt/status (not ps) before landing` }
  }
  return { kind: 'ok' }
}

async function liveReason($: EngineInterface): Promise<string | undefined> {
  try {
    const running = (await $.agent.list()).filter(a => BUSY.has(a.status) && isSparraRole(a.type))
    if (running.length) return `${running.length} sparra-role worker(s) in flight`
  } catch {
    // ignore
  }
  try {
    const root = await $.session.root()
    const now = await $.clock.now()
    const conduct = `${root}/.sparra/conduct`
    if (await $.fs.exists(conduct)) {
      const dirs = (await $.fs.list(conduct)).filter(d => d.kind === 'dir').map(d => d.name).sort().slice(-3)
      for (const d of dirs) {
        const p = `${conduct}/${d}/run.json`
        if (!(await $.fs.exists(p))) continue
        const run = JSON.parse(String(await $.fs.read(p))) as { status?: string; updatedAt?: string }
        const age = now - Date.parse(run.updatedAt ?? '')
        if (age < LIVE_WINDOW_MS && !/^(completed|failed|aborted|cancelled|stopped)$/.test(run.status ?? ''))
          return `conduct run ${d} is ${run.status ?? 'active'}`
      }
    }
    const state = `${root}/.sparra/state.json`
    if (await $.fs.exists(state)) {
      const st = await $.fs.stat(state, { resolve: false })
      if (now - st.mtimeMs < 2 * 60 * 1000) return 'sparra build state.json was written in the last 2 minutes'
    }
  } catch {
    // unreadable layout — not live as far as we can tell
  }
  return undefined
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
  if (kind === 'contract' && /make update-(?:codex-)?plugin|fresh (?:codex|claude code|cc) (?:thread|session)|\bgit push\b|after (?:the )?merge to main|post-merge/i.test(text))
    out.push('a contract assertion names a host-only / post-merge step (plugin install, fresh thread, push, post-merge) that the generator cannot do in its worktree — carve it out as a conductor step')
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
    const raw = unitOf(`${t.description}\n${t.prompt}`)
    const unit = raw ? unitKey(raw) : undefined
    const myStep = step
    stepLaunches += 1
    turnLaunches += 1
    if (unit) {
      known.add(unit)
      stepLaunchedUnits.add(unit)
    }
    const r = await next(e)
    if (r.deny !== undefined || myStep !== step || stepLaunches !== 1) return r
    const idle = idleUnits(known, await busyUnits($), accepted)
    if (!idle.length) return r
    return { ...r, context: [...(r.context ?? []), underScheduledNote(idle)] }
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if ((e as { agentId?: string }).agentId === undefined && turnLaunches === 1) {
      const idle = idleUnits(known, await busyUnits($), accepted)
      if (idle.length) $.ui.toast(`sparra: launched 1 worker; ${idle.join(', ')} idle`, { timeoutMs: 8000 })
    }
    return r
  })

  // A worker's run_role tells us which unit its agent is on, and whether that unit was accepted.
  on('tool.call', { tool: RUN_ROLE }, async ($, e, next) => {
    const args = e as Record<string, unknown>
    const label = [args.unitWorktree, args.contractPath, args.briefPath].find(v => typeof v === 'string') as string | undefined
    const raw = label ? unitOf(`unitWorktree: ${label.split('/').pop()}`) : undefined
    const unit = raw ? unitKey(raw.replace(/\.(md|json)$/, '')) : undefined
    if (unit) {
      known.add(unit)
      if (e.agentId) agentUnit.set(e.agentId, unit)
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
    if (name && r.deny === undefined && !r.isError) accepted.add(unitKey(name))
    return r
  })

  on('session.start', async ($, e, next) => {
    known.clear()
    accepted.clear()
    agentUnit.clear()
    stepLaunches = 0
    stepLaunchedUnits = new Set()
    turnLaunches = 0
    await $.command.register({
      name: 'sparra-units',
      description: 'sparra-loop-discipline: list | done <U> | reopen <U> | forget <U> | reset',
    })
    return next(e)
  })

  on('command.run', { command: 'sparra-units' }, async ($, e) => {
    const [verb = 'list', ...names] = e.args.trim().split(/\s+/).filter(Boolean)
    const us = names.map(unitKey)
    if (verb === 'done') us.forEach(u => (known.add(u), accepted.add(u)))
    else if (verb === 'reopen') us.forEach(u => (known.add(u), accepted.delete(u)))
    else if (verb === 'forget') us.forEach(u => (known.delete(u), accepted.delete(u)))
    else if (verb === 'reset') (known.clear(), accepted.clear(), agentUnit.clear())
    const busy = await busyUnits($)
    const rows = [...known].sort().map(u => `  ${u}: ${accepted.has(u) ? 'accepted' : busy.has(u) ? 'in flight' : 'idle'}`)
    return { text: rows.length ? `sparra units:\n${rows.join('\n')}` : 'No sparra units seen this session.' }
  })

  // ---- git guard

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Bash' }>
    if (!/\bgit\b/.test(t.command)) return next(e)
    for (const u of finishedUnitsOf(t.command)) known.has(unitKey(u)) && accepted.add(unitKey(u))
    const live = await liveReason($)
    const v = judgeGit(t.command, live !== undefined, await inLinkedWorktree($))
    if (v.kind === 'deny') return { deny: `${PLUGIN}: ${v.why}.${live ? ` (live: ${live})` : ''}` }
    const r = await next(e)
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
