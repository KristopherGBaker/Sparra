import type { LoopSnapshot, LoopUnit } from '../types'

// Pure readers over a /sparra-loop handoff (`.sparra/loop/<id>/PLAN.md`), its runner-written
// `ledger.jsonl`, and what a merge changed. No `$` here — everything is testable as plain functions.

export type ParsedPlan = {
  title: string
  units: LoopUnit[]
  handoff?: string
  rules: string[]
}

/** Sparra's one id rule (`src/util/safeId.ts`): one path segment, alphanumeric first, ≤ 64 chars, no `..`. */
export function isSafeId(s: string): boolean {
  return s.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.includes('..')
}

/** The old `U<n>` convention: matched in any table (header or not), normalized to upper case. */
const LEGACY_ID = /^U\d+[a-z]?$/i
/** A units table's header: its first column names the unit id. */
const UNITS_HEADER = /^(units?|unit id|ids?)$/i
const SEPARATOR_ROW = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

function cells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
}

/** `**\`simp-i1\`**` → `simp-i1`. */
function bare(token: string): string {
  return token.replace(/^[*_`~]+|[*_`~]+$/g, '')
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A regex matching `id` as a whole token (not inside a longer id). */
function idToken(id: string, flags = 'i'): RegExp {
  return new RegExp(`(?<![A-Za-z0-9._-])${escapeRe(id)}(?![A-Za-z0-9_-])`, flags)
}

const DONE_STATUS = /✅|\b(done|merged|accepted|passed)\b/i
const LATER_STATUS = /\b(later|deferred|not doing)\b/i

/**
 * Units come from table rows whose first cell starts with a unit id: any safe id in a units table
 * (header's first column `Unit`/`Id`), or an old-style `U<n>` id in any table. Header and `|---|`
 * separator rows are never units. Status comes from a `Status` column, ✅ marks and `Done:` lines.
 */
export function parsePlan(md: string): ParsedPlan {
  const lines = md.split(/\r?\n/)
  const title = (lines.find(l => /^#\s/.test(l)) ?? '# (untitled loop)').replace(/^#\s+/, '').trim()

  const units: LoopUnit[] = []
  const statusCell = new Map<string, string>()
  let later = false
  let header: string[] | undefined
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    if (/^#{2,}\s/.test(l)) later = LATER_STATUS.test(l)
    if (!/^\s*\|/.test(l)) {
      header = undefined
      continue
    }
    if (SEPARATOR_ROW.test(l)) continue
    const row = cells(l)
    if (SEPARATOR_ROW.test(lines[i + 1] ?? '')) {
      header = row
      continue
    }
    const [first = '', ...rest] = row
    const [token = '', ...nameWords] = first.split(/\s+/)
    const raw = bare(token)
    const legacy = LEGACY_ID.test(raw)
    const inUnitsTable = !!header && UNITS_HEADER.test(bare(header[0] ?? ''))
    if (!legacy && !(inUnitsTable && isSafeId(raw))) continue
    const id = legacy ? raw.toUpperCase() : raw
    if (units.some(u => u.id.toLowerCase() === id.toLowerCase())) continue
    const name = nameWords.join(' ').trim() || (rest[0] ?? '').trim()
    const statusCol = header ? header.findIndex(h => /^status$/i.test(bare(h))) : -1
    const st = statusCol > 0 ? (row[statusCol] ?? '') : ''
    if (st) statusCell.set(id, st)
    units.push({ id, name, status: later || LATER_STATUS.test(st) ? 'later' : 'open', rounds: 0 })
  }

  const done = new Map<string, number | undefined>()
  const doneLines = [...md.matchAll(/^\s*(?:[-*]\s*)?Done:\s*([^\n]+)/gim)].map(m => m[1]!)
  for (const u of units) {
    const st = statusCell.get(u.id)
    if (st && DONE_STATUS.test(st)) {
      // `✅ 94.5 r2` → 94.5 (a round count `rN` is not a score)
      const score = /(\d+(?:\.\d+)?)/.exec(st.replace(/\br\d+\b/gi, ''))?.[1]
      done.set(u.id, score ? Number(score) : undefined)
    }
    const mark = new RegExp(`${idToken(u.id).source}\\s*✅\\s*(\\d+(?:\\.\\d+)?)?`, 'i').exec(md)
    if (mark) done.set(u.id, mark[1] ? Number(mark[1]) : done.get(u.id))
    for (const line of doneLines) {
      const m = new RegExp(`${idToken(u.id).source}\\s+(\\d+(?:\\.\\d+)?)`, 'i').exec(line)
      if (m) done.set(u.id, Number(m[1]))
    }
  }
  for (const u of units)
    if (done.has(u.id)) {
      u.status = 'done'
      const s = done.get(u.id)
      if (s !== undefined) u.score = s
    }

  const sections = md.split(/^(?=##\s)/m)
  const handoffs = sections.filter(s => /^##\s+Handoff/i.test(s))
  const handoff = handoffs.length ? handoffs[handoffs.length - 1]!.trim() : undefined
  const rulesSec = sections.find(s => /^##\s+Standing loop rules/i.test(s))
  const rules = rulesSec
    ? rulesSec
        .split(/\n(?=[-*]\s)/)
        .slice(1)
        .map(r => r.replace(/^[-*]\s+/, '').replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean)
    : []
  return { title, units, ...(handoff ? { handoff } : {}), rules }
}

/** The old report-file fallback: `u3-report-r2.md` → U3 has had 2 rounds (`simp-i1-report-r2.md` →
 *  simp-i1). `U<n>` ids are upper-cased; other ids keep their case. */
export function roundsByUnit(fileNames: readonly string[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const f of fileNames) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*?)-report-r(\d+)/.exec(f)
    if (!m) continue
    const id = LEGACY_ID.test(m[1]!) ? m[1]!.toUpperCase() : m[1]!
    out.set(id, Math.max(out.get(id) ?? 0, Number(m[2])))
  }
  return out
}

export type UnitLedgerStats = { rounds: number; costUsd: number; runs: number }

/**
 * Per-unit stats from a loop's runner-written `ledger.jsonl` (one JSON line per role-run): rounds =
 * the unit's generator runs, cost = the sum over all its role-runs. Keys are lower-cased unit ids.
 * Torn or non-object lines are skipped.
 */
export function ledgerStats(jsonl: string | undefined): Map<string, UnitLedgerStats> {
  const out = new Map<string, UnitLedgerStats>()
  for (const line of (jsonl ?? '').split('\n')) {
    if (!line.trim()) continue
    let r: { unit?: unknown; role?: unknown; costUsd?: unknown }
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || typeof r.unit !== 'string') continue
    const key = r.unit.toLowerCase()
    const s = out.get(key) ?? { rounds: 0, costUsd: 0, runs: 0 }
    s.runs++
    if (r.role === 'generator') s.rounds++
    if (typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)) s.costUsd += r.costUsd
    out.set(key, s)
  }
  return out
}

/** Rounds + cost per unit: the ledger when it has the unit, else the report-file fallback. */
export function withUnitStats(units: readonly LoopUnit[], ledger: Map<string, UnitLedgerStats>, reportRounds: Map<string, number>): LoopUnit[] {
  const fallback = new Map<string, number>()
  for (const [k, v] of reportRounds) fallback.set(k.toLowerCase(), v)
  return units.map(u => {
    const s = ledger.get(u.id.toLowerCase())
    if (s) return { ...u, rounds: s.rounds, costUsd: s.costUsd }
    return { ...u, rounds: fallback.get(u.id.toLowerCase()) ?? 0 }
  })
}

/** The plan's unit ids that live sparra-role workers are on, from their descriptions (a whole-token
 *  match, so `auth-i1` never matches inside `auth-i10`). Without `ids`, any `U<n>` mentioned. */
export function unitsInFlight(descriptions: readonly string[], ids?: readonly string[]): Set<string> {
  const s = new Set<string>()
  if (ids) {
    for (const id of ids) if (descriptions.some(d => idToken(id).test(d))) s.add(id)
    return s
  }
  for (const d of descriptions) for (const m of d.matchAll(/\b(U\d+[a-z]?)\b/gi)) s.add(m[1]!.toUpperCase())
  return s
}

// ------------------------------------------------------------ loops

export type LoopDir = { name: string; dir: string; mtimeMs: number }

/** Loops newest first (by PLAN.md mtime; ties by name). */
export function newestFirst(loops: readonly LoopDir[]): LoopDir[] {
  return [...loops].sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
}

/** The loop a command means: `want` when given (undefined if absent), else the newest. Plus every
 *  other loop's id, newest first. */
export function pickLoop(loops: readonly LoopDir[], want?: string): { loop: LoopDir | undefined; others: string[] } {
  const sorted = newestFirst(loops)
  const loop = want ? sorted.find(l => l.name === want) : sorted[0]
  return { loop, others: sorted.filter(l => l !== loop).map(l => l.name) }
}

/** ` Other loops (newest first): a, b — /<command> <loop-id> to pick one.` or '' with one loop. */
export function otherLoopsNote(others: readonly string[], command: string): string {
  return others.length ? ` Other loops (newest first): ${others.join(', ')} — /${command} <loop-id> to pick one.` : ''
}

/** The board snapshot for one loop (pure: every input already read from disk). */
export function buildSnapshot(args: {
  loop: LoopDir
  md: string
  ledger?: string | undefined
  files: readonly string[]
  workers: readonly string[]
  others: readonly string[]
}): LoopSnapshot {
  const plan = parsePlan(args.md)
  const live = unitsInFlight(args.workers, plan.units.map(u => u.id))
  const units = withUnitStats(plan.units, ledgerStats(args.ledger), roundsByUnit(args.files)).map(u => ({
    ...u,
    status: u.status !== 'done' && live.has(u.id) ? ('running' as const) : u.status,
  }))
  return {
    dir: args.loop.dir,
    loopId: args.loop.name,
    title: plan.title,
    updatedAt: args.loop.mtimeMs,
    units,
    ...(plan.handoff ? { handoff: plan.handoff } : {}),
    rules: plan.rules,
    workers: args.workers.length,
    otherLoops: [...args.others],
  }
}

/** The `/loop-board [loop-id]` reply. */
export function boardText(s: LoopSnapshot | null, want: string | undefined, available: readonly string[]): string {
  if (!s) {
    if (!want) return 'No .sparra/loop/*/PLAN.md under this project.'
    return `No .sparra/loop/${want}/PLAN.md.${available.length ? ` Loops (newest first): ${available.join(', ')}.` : ''}`
  }
  return `Loop board: ${s.title} (${s.loopId}).${otherLoopsNote(s.otherLoops, 'loop-board')}`
}

export function loopContext(dir: string, p: ParsedPlan, maxChars = 1800): string {
  const by = (st: LoopUnit['status']) => p.units.filter(u => u.status === st).map(u => u.id)
  const lines = [
    `Active Sparra loop (sparra-loop-companion): ${p.title} — ${dir}/PLAN.md`,
    `Done: ${by('done').join(', ') || 'none'} · Open: ${by('open').join(', ') || 'none'}${by('later').length ? ` · Later: ${by('later').join(', ')}` : ''}`,
    ...(p.rules.length ? ['Standing loop rules:', ...p.rules.map(r => `- ${r}`)] : []),
  ]
  const text = lines.join('\n')
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

export function resumePrompt(dir: string, p: ParsedPlan): string {
  const open = p.units.filter(u => u.status === 'open').map(u => u.id)
  const later = p.units.filter(u => u.status === 'later').map(u => u.id)
  const next = open.length
    ? `continue with the open units: ${open.join(', ')}`
    : later.length
      ? `waves are done; ${later.join(', ')} ${later.length === 1 ? 'is' : 'are'} planned "later" — confirm with me before starting`
      : 'every unit is done — summarize what is left (push, reflect, archive)'
  return (
    `/sparra:sparra-loop Resume the Sparra loop "${p.title}" from ${dir}/PLAN.md. ` +
    `Read its Handoff section and standing loop rules first, then ${next}. ` +
    `Verify the repo state (branch, HEAD, unpushed commits) against the handoff before spending a role run.`
  )
}

// ------------------------------------------------------------ post-merge checklist

export type Change = { status: string; path: string }

export function parseNameStatus(out: string): Change[] {
  return out
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => {
      const [status = '', ...rest] = l.split(/\t+/)
      return { status: status.charAt(0), path: rest[rest.length - 1] ?? '' }
    })
    .filter(c => c.path)
}

/** What a Sparra-repo merge to main still owes, from the files it changed. */
export function postMergeChecklist(changes: readonly Change[]): string[] {
  const paths = changes.map(c => c.path)
  const any = (re: RegExp) => paths.some(p => re.test(p))
  const items: string[] = []
  if (any(/^skills\//) && !any(/^\.claude-plugin\/marketplace\.json$/))
    items.push('skills/ changed but `.claude-plugin/marketplace.json` was not bumped')
  if (any(/^skills\/|^\.claude-plugin\//))
    items.push('`make update-plugin`, then a fresh Claude Code session to pick up the skill')
  if (any(/^src\/prompts\.ts$/)) items.push('`src/prompts.ts` changed: `sparra prompts status` (and `sync`) in projects with prompt overrides')
  const added = changes.filter(c => c.status === 'A' && /^(src|conductors)\/.*\.ts$/.test(c.path) && !/\.test\.ts$/.test(c.path))
  if (added.length && !(any(/^CLAUDE\.md$/) && any(/^docs\/phases\.md$/)))
    items.push(`new module(s) ${added.map(c => c.path).join(', ')}: update CLAUDE.md Architecture + docs/phases.md (repo map)`)
  if (any(/^(src|conductors)\//) && !any(/^(docs\/|README\.md$|skills\/|CLAUDE\.md$)/))
    items.push('code changed with no docs/README/skills/CLAUDE.md change — confirm no user-facing behavior moved (docs-sync)')
  if (any(/^src\//)) items.push('the sparra-run MCP server does not hot-reload — restart it before relying on run_role')
  if (any(/^conductors\/http\/|^src\//)) items.push('if the HTTP bridge runs on this Mac: `make bridge-update`')
  return items
}

export function isSameCommit(runnerVersion: string, head: string): boolean | undefined {
  const sha = /\+([0-9a-f]{6,40})/i.exec(runnerVersion)?.[1]
  if (!sha || !head) return undefined
  return sha.startsWith(head) || head.startsWith(sha)
}
