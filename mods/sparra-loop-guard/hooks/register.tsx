import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { RoleRun } from '../types'

// sparra-loop-guard — host-side guardrails for /sparra:sparra-loop.
//
// 1. Holdout wall: the conductor (and its sparra-role workers) never read
//    HOLDOUT.md / HOLDOUT.frozen.md or an evaluator's trace dir
//    (`traces/role-run-evaluator-*`; the redacted `verdicts/role-run-evaluator-*.verdict.md`
//    is what the conductor consumes, so it stays readable). Sparra's
//    runner enforces this for ROLE sessions; the skill only asks the HOST to
//    behave. This makes the host side code, not prose. Bash is best-effort.
// 2. Independence alarm: a run_role evaluator result with sameModelGrade /
//    fallbackFrom (or an evaluator matching its unit's generator) gets a
//    toast, a status line and a model-facing note — a same-model PASS is not
//    cross-model evidence.
// 3. Band: in-flight and recent role runs above the prompt, amber near the
//    per-call budget cap.

const PLUGIN = 'sparra-loop-guard'
const runsAtom = atom({ plugin: 'sparra-loop-guard', key: 'runs' } as const, [] as RoleRun[])
const wallOffAtom = atom({ plugin: 'sparra-loop-guard', key: 'wallOff' } as const, false)
const tickAtom = atom({ plugin: 'sparra-loop-guard', key: 'tick' } as const, 0)

const RUN_ROLE = 'mcp__sparra-run__run_role'
const MAX_RUNS = 12
const BUDGET_WARN = 0.8

// ---------------------------------------------------------------- holdout wall

const HOLDOUT_BASENAME = /^holdout(\.frozen)?\.md$/i
/** A holdout NAME in a command: a whole basename, not a word inside another file's (`sec-b-holdout.md`). */
const HOLDOUT_MENTION = /(^|[^\w.-])holdout(\.frozen)?\.md(?![\w.-])/i

export const basename = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? ''
export const isHoldoutName = (p: string) => HOLDOUT_BASENAME.test(basename(p))

const joinPath = (cwd: string, p: string) =>
  p.startsWith('/') ? p : `${cwd.replace(/\/+$/, '')}/${p.replace(/^\.\//, '')}`

/** Where a holdout can sit under a search root (Sparra's layout + a bare repo-root one). */
const HOLDOUT_SPOTS = [
  'HOLDOUT.md',
  '.sparra/HOLDOUT.md',
  '.sparra/frozen/HOLDOUT.frozen.md',
  'frozen/HOLDOUT.frozen.md',
]

/** Minimal glob → regex for a Grep `glob` (basename match is all we need). */
export const globMatches = (glob: string, name: string) => {
  const g = glob.replace(/^\*\*\//, '').split('/').pop() ?? glob
  const braces = g.replace(/\{([^}]*)\}/g, (_, alt: string) => `(${alt.split(',').join('|')})`)
  const re = braces
    .replace(/[.+^$()|[\]\\]/g, c => (c === '(' || c === ')' || c === '|' ? c : `\\${c}`))
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  try {
    return new RegExp(`^${re}$`, 'i').test(name)
  } catch {
    return true
  }
}

/**
 * Strip the one legitimate holdout mention in a command: passing its PATH to
 * Sparra's runner (`sparra role run … --holdout <path>` / `"holdoutPath": …`).
 */
export const stripHoldoutArgs = (cmd: string) =>
  cmd
    .replace(/--holdout(=|\s+)("[^"]*"|'[^']*'|\S+)/g, '--holdout <path>')
    .replace(/"holdoutPath"\s*:\s*"[^"]*"/g, '"holdoutPath":"<path>"')

/** Recursive search / glob-dump operands that sweep a holdout-bearing dir whole. */
const SWEEP_TOOL = /(^|[;&|(\s])(rg|ag|ack|grep\s+-[a-zA-Z]*[rR]|cat|head|tail|less|more|bat)\b/
const SWEEP_OPERAND = /(^|\s|=|['"])(\S*\/)?\.sparra(\/frozen)?\/?(\*\S*)?(['"]|\s|$)/
/** Any file under `.sparra/frozen/` but the two non-holdout frozen copies Sparra writes there. */
const FROZEN_OPERAND = /(^|\s|=|['"])(\S*\/)?\.sparra\/frozen\/(?!(?:PLAN|CODEBASE_MAP)\.frozen\.md(?:['"]|\s|$))\S/

/**
 * Evaluator traces are holdout-bearing (Sparra omits their traceDir from the envelope). Only a dir
 * under `traces/` is one: `verdicts/role-run-evaluator-<stamp>.verdict.md` is the REDACTED verdict.
 */
const EVAL_TRACE = /(^|\/)traces\/role-run-evaluator-[^/\s]*/i

/** Shell quoting and escapes removed, so `"HOLD"OUT.md` and `.sparra/'*'` read as the shell sees them. */
const unquote = (c: string) => c.replace(/\\(.)/g, '$1').replace(/["'`]/g, '')

/** `&&` / `||` / `;` / newline lists, each split into its `|` pipeline segments. */
const pipelines = (c: string) =>
  c.split(/&&|\|\||;|\n/).map(l => l.split('|').map(s => s.trim()).filter(Boolean)).filter(p => p.length)

/** Command words that EXECUTE what they are fed (a heredoc body, a file written a moment ago). */
const EXECUTORS = /^(?:sh|bash|zsh|dash|ksh|fish|source|eval|exec|xargs|env|sudo|python[\d.]*|node|deno|bun|tsx|ruby|perl|php|lua|osascript|awk|gawk|sed|make|npm|npx)$/

/** The first word of each simple command, past `VAR=value` assignments. */
const commandWords = (c: string) =>
  c
    .split(/&&|\|\||;|\||\n|\$\(|[(`]/)
    .map(s => s.trim().replace(/^(?:\w+=\S*\s+)*/, '').split(/\s+/)[0] ?? '')
    .filter(Boolean)

const runsCode = (c: string) => commandWords(c).some(w => EXECUTORS.test(w) || w.includes('/'))

const HEREDOC = /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/g

/**
 * Drop heredoc bodies that are DATA (a commit message, a PR body, a file being written), so prose
 * in them is not read as a command. A body stays when it could run: its delimiter is unquoted and
 * the body holds `$(…)` or backticks, its command is not a data sink (`git`/`gh` stdin, or
 * `cat`/`tee` not piped onward), or the line runs code at all (`bash`, `python`, `./x.sh`, …).
 */
export function stripHeredocs(cmd: string): string {
  const lines = cmd.split('\n')
  const docs: { start: number; end: number; data: boolean; file: boolean }[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    let j = i + 1
    for (const op of line.matchAll(HEREDOC)) {
      const delim = op[2] ?? op[3] ?? op[4] ?? ''
      const start = j
      while (j < lines.length && (op[1] === '-' ? (lines[j] ?? '').replace(/^\t+/, '') : lines[j]) !== delim) j++
      const before = line.slice(0, op.index).split(/&&|\|\||;|\||\$\(|\(/).pop() ?? ''
      const owner = before.trim().replace(/^(?:\w+=\S*\s+)*/, '').split(/\s+/)[0] ?? ''
      const piped = /(^|[^|])\|(?!\|)/.test(line.slice((op.index ?? 0) + op[0].length))
      const literal = op[2] !== undefined || op[3] !== undefined || op[0].includes('\\')
      const body = lines.slice(start, j).join('\n')
      const file = (owner === 'cat' || owner === 'tee') && !piped
      const data = (owner === 'git' || owner === 'gh' || file) && (literal || !/\$\(|`/.test(body))
      docs.push({ start, end: j, data, file })
      j += 1
    }
    if (j > i + 1) i = j - 1
  }
  if (!docs.length) return cmd
  const inBody = (n: number) => docs.some(d => n >= d.start && n < d.end)
  // A body written to a file is data only if nothing on the line could run that file.
  const execs = runsCode(lines.filter((_, n) => !inBody(n)).join('\n'))
  const strip = docs.filter(d => d.data && !(d.file && execs))
  return lines.filter((_, n) => !strip.some(d => n >= d.start && n < d.end)).join('\n')
}

/** End of the shell word starting at `i` (quotes and backslash escapes respected). */
function wordEnd(s: string, i: number): number {
  let q: string | undefined
  for (; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === q) q = undefined
      else if (ch === '\\' && q === '"') i++
    } else if (ch === '"' || ch === "'") q = ch
    else if (ch === '\\') i++
    else if (/[\s;&|()]/.test(ch ?? '')) break
  }
  return i
}

/** A message is prose unless the shell would run something inside it (`$(…)`, backticks, `<(…)`). */
const inert = (msg: string) => !/\$\(|`|<\(/.test(msg.replace(/'[^']*'/g, ''))

/**
 * Replace the message of `git commit -m|--message …` with `<msg>`, so prose in it is not read as a
 * command. `-F <file>` is kept: it READS that file into the commit.
 */
export function stripCommitMessages(cmd: string): string {
  let out = ''
  let last = 0
  for (const m of cmd.matchAll(/\bgit\s+(?:-[Cc]\s+\S+\s+)*commit\b/g)) {
    if ((m.index ?? 0) < last) continue
    let i = (m.index ?? 0) + m[0].length
    out += cmd.slice(last, i)
    let takeNext = false
    while (i < cmd.length) {
      const ws = /^[ \t]*/.exec(cmd.slice(i))?.[0] ?? ''
      out += ws
      i += ws.length
      if (i >= cmd.length || /[;&|()\n]/.test(cmd[i] ?? '')) break
      const end = wordEnd(cmd, i)
      const word = cmd.slice(i, end)
      const attached = /^(-[a-zA-Z]*m|--message=)(.+)$/s.exec(word)
      if (takeNext) out += inert(word) ? '<msg>' : word
      else if (attached?.[1] && attached[2] && /^-[a-zA-Z]*m$|^--message=$/.test(attached[1]))
        out += inert(attached[2]) ? `${attached[1]}<msg>` : word
      else out += word
      takeNext = !takeNext && /^(-[a-zA-Z]*m|--message)$/.test(word)
      i = end
    }
    last = i
  }
  return out + cmd.slice(last)
}

/** A sweep only when the `.sparra` operand sits in the SAME segment as the reading tool (or feeds `xargs`). */
function sweepsSparra(c: string): boolean {
  const hit = (s: string) => SWEEP_OPERAND.test(s) || FROZEN_OPERAND.test(s)
  return pipelines(c).some(p =>
    p.some((s, i) => hit(s) && (SWEEP_TOOL.test(s) || p.slice(i + 1).some(n => /^xargs\b/.test(n)))),
  )
}

export function bashHoldoutReason(cmd: string): string | undefined {
  const c = unquote(stripCommitMessages(stripHeredocs(stripHoldoutArgs(cmd))))
  if (HOLDOUT_MENTION.test(c)) return 'the command names a holdout file'
  if (sweepsSparra(c))
    return 'the command sweeps `.sparra/` or `.sparra/frozen/` whole (or reads a file under `.sparra/frozen/`), which holds the holdout — target a subdir such as `.sparra/verdicts/`'
  // A path into the trace, not prose that names the pattern (docs, commit messages).
  if (/traces\/role-run-evaluator-/i.test(c)) return 'the command touches an evaluator trace dir'
  return undefined
}

/** A Glob that names a holdout file or an evaluator trace dir outright (a broad `**\/*.md` only lists names). */
export function globPatternReason(pattern: string): string | undefined {
  if (pattern.split('/').some(seg => HOLDOUT_BASENAME.test(seg))) return `the pattern ${pattern} names a holdout file`
  if (EVAL_TRACE.test(pattern)) return `the pattern ${pattern} reaches into an evaluator trace dir`
  return undefined
}

async function resolved($: EngineInterface, p: string): Promise<string | undefined> {
  try {
    return (await $.fs.stat(p, { resolve: true })).realPath
  } catch {
    return undefined
  }
}

async function exists($: EngineInterface, p: string) {
  try {
    return await $.fs.exists(p)
  } catch {
    return false
  }
}

async function fileReason($: EngineInterface, raw: string): Promise<string | undefined> {
  const cwd = await $.session.cwd()
  const abs = joinPath(cwd, raw)
  const real = (await resolved($, abs)) ?? abs
  if (isHoldoutName(abs) || isHoldoutName(real)) return `${raw} is a holdout file`
  if (EVAL_TRACE.test(abs) || EVAL_TRACE.test(real)) return `${raw} is inside an evaluator trace dir`
  return undefined
}

const deny = (why: string) => ({
  deny:
    `${PLUGIN}: holdout wall — ${why}. The conductor passes only the holdout PATH to the ` +
    `evaluator and consumes the redacted verdict (verdictPath). (Session override: /sparra-guard wall off)`,
})

// ------------------------------------------------------------ envelope parsing

type Envelope = {
  roleKind?: string
  backend?: string
  model?: string
  ok?: boolean
  verdict?: string | null
  weightedTotal?: number
  sameModelGrade?: boolean
  fallbackFrom?: { backend: string; model?: string }
  hitBudget?: boolean
  hitMaxTurns?: boolean
  limitHit?: unknown
  emptyCompletion?: boolean
  verifyGateWarning?: string
  traceDir?: string
  costUsd?: number
  unitWorktree?: { name?: string } | string
}

/** The run_role / `--json` CLI envelope: the outermost JSON object in the text. */
export function parseEnvelope(text: string | undefined): Envelope | undefined {
  if (!text) return undefined
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const v = JSON.parse(text.slice(start, end + 1))
    return v && typeof v === 'object' && typeof v.roleKind === 'string' ? (v as Envelope) : undefined
  } catch {
    return undefined
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** A stable unit label from the call's own arguments. */
export function unitLabel(args: Record<string, unknown>): string {
  const wt = args.unitWorktree
  if (typeof wt === 'string' && wt) return wt
  const contract = str(args.contractPath)
  if (contract) return basename(contract).replace(/\.(md|json)$/, '')
  const brief = str(args.briefPath)
  if (brief) return basename(brief).replace(/\.(md|json)$/, '')
  return 'ad-hoc'
}

/** Arguments of a CLI `sparra role run …` / `sparra eval …` call, best effort. */
export function cliRoleArgs(cmd: string): Record<string, unknown> | undefined {
  const m = /\bsparra(?:\.mjs)?\b(?:\s+--\s+)?\s+(role\s+run\s+([a-z-]+)|eval)\b/.exec(cmd)
  if (!m || !/--json\b/.test(cmd)) return undefined
  const flag = (name: string) => {
    const r = new RegExp(`--${name}(?:=|\\s+)("[^"]*"|'[^']*'|\\S+)`).exec(cmd)
    return r?.[1] ? r[1].replace(/^['"]|['"]$/g, '') : undefined
  }
  return {
    roleKind: m[2] ?? 'evaluator',
    backend: flag('backend'),
    model: flag('model'),
    contractPath: flag('contract'),
    briefPath: flag('brief'),
    unitWorktree: flag('unit-worktree'),
    maxBudgetUsd: num(Number(flag('max-budget-usd') ?? NaN)),
  }
}

// ---------------------------------------------------------------- independence

export function independenceIssue(
  env: Envelope,
  args: Record<string, unknown>,
  generator: { backend: string; model: string } | undefined,
): string | undefined {
  if (env.roleKind !== 'evaluator') return undefined
  const who = `${env.backend ?? '?'}/${env.model ?? '?'}`
  if (env.sameModelGrade)
    return `SAME-MODEL GRADE: the evaluator (${who}) matched the generator${env.fallbackFrom ? ` after falling back from ${env.fallbackFrom.backend}/${env.fallbackFrom.model ?? '?'}` : ''}`
  if (generator && generator.backend === env.backend && generator.model === env.model)
    return `SAME-MODEL GRADE: the evaluator (${who}) is the model that generated this unit`
  if (env.fallbackFrom)
    return `evaluator fell back from ${env.fallbackFrom.backend}/${env.fallbackFrom.model ?? '?'} to ${who} — confirm it is still a different family than the generator`
  if (!args.crossModelBaseline && !generator)
    return 'no crossModelBaseline was passed, so independence was not checked'
  return undefined
}

// ----------------------------------------------------------------------- band

const short = (s: string) => s.replace(/^claude-/, '').replace(/-\d{8}$/, '')
const ROLE_ABBR: Record<string, string> = {
  generator: 'gen',
  evaluator: 'eval',
  reviewer: 'review',
  'contract-generator': 'c-gen',
  'contract-evaluator': 'c-eval',
}

export function describeRun(r: RoleRun, now: number) {
  const secs = Math.max(0, Math.round(((r.endedAt ?? now) - r.startedAt) / 1000))
  const t = secs >= 60 ? `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s` : `${secs}s`
  const parts = [`${r.label} ${ROLE_ABBR[r.roleKind] ?? r.roleKind}`, `${r.backend}/${short(r.model)}`, t]
  if (r.verdict) parts.push(r.score !== undefined ? `${r.verdict} ${r.score.toFixed(1)}` : r.verdict)
  if (r.costUsd !== undefined) parts.push(r.budgetUsd ? `$${r.costUsd.toFixed(2)}/$${r.budgetUsd}` : `$${r.costUsd.toFixed(2)}`)
  if (r.flags.length) parts.push(r.flags.join(' '))
  const amber = !!r.budgetUsd && (r.costUsd ?? 0) >= r.budgetUsd * BUDGET_WARN
  const red = !!r.sameModel || r.flags.some(f => f === 'hitBudget' || f === 'limit')
  return { text: parts.join(' · '), color: red ? 'error' : amber ? 'warning' : r.endedAt ? undefined : 'claude' }
}

// ------------------------------------------------------- role-run tracking

let ticker: { cancel: () => void } | undefined
let seq = 0

function ensureTicker($: EngineInterface) {
  if (ticker) return
  ticker = $.clock.every(5000, () => {
    void tick($)
  })
}

async function tick($: EngineInterface) {
  const runs = await read($, runsAtom)
  if (!runs.some(r => !r.endedAt)) {
    ticker?.cancel()
    ticker = undefined
    return
  }
  await update($, tickAtom, n => n + 1)
}

async function wallOn($: EngineInterface) {
  return !(await read($, wallOffAtom))
}

async function finish($: EngineInterface, id: string, patch: Partial<RoleRun>) {
  const endedAt = await $.clock.now()
  await update($, runsAtom, rs =>
    rs.map(r => (r.id === id ? { ...r, ...patch, endedAt, flags: patch.flags ?? r.flags } : r)),
  )
}

async function trackRole<R extends { text?: string; context?: readonly string[] }>(
  $: EngineInterface,
  args: Record<string, unknown>,
  run: () => Promise<R>,
): Promise<R> {
  const startedAt = await $.clock.now()
  const id = `r${++seq}-${startedAt}`
  const entry: RoleRun = {
    id,
    label: unitLabel(args),
    roleKind: str(args.roleKind) ?? '?',
    backend: str(args.backend) ?? 'cfg',
    model: str(args.model) ?? 'cfg',
    startedAt,
    budgetUsd: num(args.maxBudgetUsd) || undefined,
    flags: [],
  }
  await update($, runsAtom, rs => [...rs, entry].slice(-MAX_RUNS))
  ensureTicker($)

  let result: R
  try {
    result = await run()
  } catch (err) {
    await finish($, id, { flags: ['error'] })
    throw err
  }

  const env = parseEnvelope(result.text)
  if (!env) {
    await finish($, id, { flags: ['no-envelope'] })
    return result
  }

  const flags: string[] = []
  if (env.hitBudget) flags.push('hitBudget')
  if (env.hitMaxTurns) flags.push('hitMaxTurns')
  if (env.limitHit) flags.push('limit')
  if (env.emptyCompletion) flags.push('empty')
  if (env.verifyGateWarning) flags.push('verify-gate')

  const label = entry.label
  const runs = await read($, runsAtom)
  const gen = [...runs]
    .reverse()
    .find(r => r.label === label && r.roleKind === 'generator' && r.endedAt !== undefined && r.id !== id)
  const issue = independenceIssue(env, args, gen && { backend: gen.backend, model: gen.model })
  const sameModel = !!issue?.startsWith('SAME-MODEL')
  if (sameModel) flags.push('SAME-MODEL')

  await finish($, id, {
    backend: env.backend ?? entry.backend,
    model: env.model ?? entry.model,
    verdict: env.verdict ?? (env.roleKind !== 'evaluator' && env.ok === false ? 'not-ok' : undefined),
    score: num(env.weightedTotal),
    costUsd: num(env.costUsd),
    sameModel,
    flags,
  })


  const notes: string[] = []
  if (issue) {
    if (sameModel || env.fallbackFrom) {
      $.ui.toast(`⚠ ${label}: ${sameModel ? 'same-model grade' : 'evaluator fell back'} — not cross-model evidence`, {
        timeoutMs: 10000,
      })
      $.ui.status(`⚠ ${label} ${sameModel ? 'same-model grade' : 'evaluator fallback'}`)
    }
    notes.push(
      `${PLUGIN}: ${label} — ${issue}. ` +
        (sameModel
          ? 'A same-model PASS is NOT cross-model evidence: report it as such and obtain an independent grade (different backend/model) before accepting.'
          : 'Pass crossModelBaseline: { backend, model } from the generator result on evaluator calls.'),
    )
  }
  const cost = num(env.costUsd)
  if (env.hitBudget) $.ui.toast(`${label}: hit its budget cap — RESUME via sessionId, not a fail`)
  else if (entry.budgetUsd && cost !== undefined && cost >= entry.budgetUsd * BUDGET_WARN)
    $.ui.toast(`${label}: $${cost.toFixed(2)} of $${entry.budgetUsd} budget used`)

  return notes.length ? { ...result, context: [...(result.context ?? []), ...notes] } : result
}

type GrepDecision = { kind: 'deny'; why: string } | { kind: 'rewrite'; glob: string } | { kind: 'pass' }

async function grepGuard($: EngineInterface, e: Record<string, unknown>): Promise<GrepDecision> {
  const cwd = await $.session.cwd()
  const path = str(e.path)
  const glob = str(e.glob)
  const root = joinPath(cwd, path ?? '.')
  const direct = await fileReason($, root)
  if (direct) return { kind: 'deny', why: direct }
  const spots = await Promise.all(HOLDOUT_SPOTS.map(s => exists($, `${root.replace(/\/+$/, '')}/${s}`)))
  if (!spots.some(Boolean)) return { kind: 'pass' }
  if (glob === undefined) return { kind: 'rewrite', glob: '!**/HOLDOUT*.md' }
  if (globMatches(glob, 'HOLDOUT.md') || globMatches(glob, 'HOLDOUT.frozen.md'))
    return { kind: 'deny', why: `this search (glob ${glob}) under ${path ?? 'the project'} would read a holdout file` }
  return { kind: 'pass' }
}

// ------------------------------------------------------------------- register

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'sparra-guard',
      description: 'sparra-loop-guard: status | wall on | wall off | clear',
    })
    return next(e)
  })

  on('command.run', { command: 'sparra-guard' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'wall off') {
      await update($, wallOffAtom, () => true)
      return { text: 'Holdout wall OFF for this session (independence alarm + band stay on).' }
    }
    if (arg === 'wall on') {
      await update($, wallOffAtom, () => false)
      return { text: 'Holdout wall ON.' }
    }
    if (arg === 'clear') {
      await update($, runsAtom, () => [])
      return { text: 'Cleared the role-run band.' }
    }
    const runs = await read($, runsAtom)
    const now = await $.clock.now()
    return {
      text: [
        `holdout wall: ${(await read($, wallOffAtom)) ? 'OFF' : 'on'}`,
        ...(runs.length ? runs.map(r => `  ${describeRun(r, now).text}`) : ['  (no role runs this session)']),
      ].join('\n'),
    }
  })

  // ---- 1. holdout wall

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Read' }>
    const why = (await wallOn($)) ? await fileReason($, t.file_path) : undefined
    return why ? deny(why) : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${PLUGIN}: its guard failed.` }))

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Edit' }>
    const why = (await wallOn($)) ? await fileReason($, t.file_path) : undefined
    return why ? deny(why) : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${PLUGIN}: its guard failed.` }))

  // Grep and Glob are not built-in tools on every build; match them by name when present
  // (one matcher-less hook — the validator forbids registering two).
  on('tool.call', async ($, e, next) => {
    const tool = (e as { tool?: string }).tool
    if ((tool !== 'Grep' && tool !== 'Glob') || !(await wallOn($))) return next(e)
    if (tool === 'Grep') {
      const g = await grepGuard($, e as unknown as Record<string, unknown>)
      if (g.kind === 'deny') return deny(g.why)
      if (g.kind === 'rewrite') return next({ ...e, glob: g.glob } as typeof e)
      return next(e)
    }
    // Glob lists names only, so it is refused only when rooted at (or naming) a holdout / trace.
    const g = e as unknown as Record<string, unknown>
    const root = joinPath(await $.session.cwd(), str(g.path) ?? '.')
    const why = (await fileReason($, root)) ?? globPatternReason(str(g.pattern) ?? '')
    return why ? deny(why) : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${PLUGIN}: its guard failed.` }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Bash' }>
    if (await wallOn($)) {
      const why = bashHoldoutReason(t.command)
      if (why) return deny(`${why} (best-effort shell check)`)
    }
    const args = cliRoleArgs(t.command)
    if (!args) return next(e)
    return trackRole($, args, () => next(e))
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${PLUGIN}: its guard failed.` }))

  // ---- 2 + 3. role-run tracking, independence alarm, band

  on('tool.call', { tool: RUN_ROLE }, async ($, e, next) => {
    const { tool: _t, tool_use_id: _id, agentId: _a, ...args } = e as Record<string, unknown>
    return trackRole($, args, () => next(e))
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const runs = await read($, runsAtom)
    await read($, tickAtom)
    if (e.props.hasSurvey || runs.length === 0) return next(e)
    const now = await $.clock.now()
    const live = runs.filter(r => !r.endedAt)
    const recent = runs.filter(r => r.endedAt).slice(-Math.max(1, 3 - live.length))
    const total = runs.reduce((s, r) => s + (r.costUsd ?? 0), 0)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {[...live, ...recent].map(r => {
          const d = describeRun(r, now)
          return (
            <Text key={r.id} color={d.color} dimColor={!d.color && r.endedAt !== undefined} wrap="truncate-end">
              {r.endedAt ? '  ' : '▸ '}
              {d.text}
            </Text>
          )
        })}
        <Text key="total" dimColor>
          sparra · {live.length} running · ${total.toFixed(2)} this session
        </Text>
      </Box>
    )
  })
}
