import type { LoopUnit } from '../types'

// Pure readers over a /sparra-loop handoff (`.sparra/loop/<id>/PLAN.md`) and over what a merge
// changed. No `$` here — everything is testable as plain functions.

export type ParsedPlan = {
  title: string
  units: LoopUnit[]
  handoff?: string
  rules: string[]
}

const UNIT_CELL = /^\|\s*(U\d+[a-z]?)\b\s*([^|]*)\|/i

/** Units come from table rows; status from ✅ marks and `Done:` lines anywhere in the plan. */
export function parsePlan(md: string): ParsedPlan {
  const lines = md.split(/\r?\n/)
  const title = (lines.find(l => /^#\s/.test(l)) ?? '# (untitled loop)').replace(/^#\s+/, '').trim()

  const units: LoopUnit[] = []
  let later = false
  for (const l of lines) {
    if (/^#{2,}\s/.test(l)) later = /\blater\b|deferred|not doing/i.test(l)
    const m = UNIT_CELL.exec(l)
    if (!m?.[1]) continue
    const id = m[1].toUpperCase()
    if (units.some(u => u.id === id)) continue
    units.push({ id, name: (m[2] ?? '').trim(), status: later ? 'later' : 'open', rounds: 0 })
  }

  const done = new Map<string, number | undefined>()
  for (const m of md.matchAll(/\b(U\d+[a-z]?)\s*✅\s*(\d+(?:\.\d+)?)?/gi)) done.set(m[1]!.toUpperCase(), m[2] ? Number(m[2]) : undefined)
  for (const line of md.matchAll(/^\s*(?:[-*]\s*)?Done:\s*([^\n]+)/gim))
    for (const m of line[1]!.matchAll(/\b(U\d+[a-z]?)\s+(\d+(?:\.\d+)?)/gi)) done.set(m[1]!.toUpperCase(), Number(m[2]))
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

/** `u3-report-r2.md` → U3 has had 2 rounds. */
export function roundsByUnit(fileNames: readonly string[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const f of fileNames) {
    const m = /^(u\d+[a-z]?)-report-r(\d+)/i.exec(f)
    if (!m) continue
    const id = m[1]!.toUpperCase()
    out.set(id, Math.max(out.get(id) ?? 0, Number(m[2])))
  }
  return out
}

/** The unit ids live sparra-role workers are on, from their descriptions. */
export function unitsInFlight(descriptions: readonly string[]): Set<string> {
  const s = new Set<string>()
  for (const d of descriptions) for (const m of d.matchAll(/\b(U\d+[a-z]?)\b/gi)) s.add(m[1]!.toUpperCase())
  return s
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
  if (any(/^\.codex-plugin\//))
    items.push('Codex plugin content changed: refresh `.codex-plugin/plugin.json` version, `make update-codex-plugin`, fresh Codex thread')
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
