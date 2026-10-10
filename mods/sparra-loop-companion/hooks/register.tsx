import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { LoopSnapshot } from '../types'
import {
  isSameCommit,
  loopContext,
  parseNameStatus,
  parsePlan,
  postMergeChecklist,
  resumePrompt,
  roundsByUnit,
  unitsInFlight,
} from './plan'

// sparra-loop-companion — the conveniences around /sparra:sparra-loop:
//   /loop-board   live pane over the active `.sparra/loop/<id>/PLAN.md` (+ workers in flight)
//   /loop-resume  fills the prompt with a resume line for that loop's handoff
//   loop context  a short system-prompt section: done/open units + the standing loop rules
//   stale MCP     run_role's runnerVersion vs the Sparra checkout's HEAD
//   push          a notification when a long (or flagged) role run finishes
//   post-merge    after a merge onto main in the Sparra repo: what it still owes

const PLUGIN = 'sparra-loop-companion'
const PANE = 'sparra-loop-board'
const RUN_ROLE = 'mcp__sparra-run__run_role'
const snapAtom = atom({ plugin: 'sparra-loop-companion', key: 'snapshot' } as const, null as LoopSnapshot | null)

type Options = { notifyAfterMinutes?: number; loopContext?: boolean; sparraRepo?: string }

let boardTimer: { cancel: () => void } | undefined
let contextText: string | undefined
let contextKey = ''
const staleWarned = new Set<string>()

const BUSY = new Set(['pending', 'running', 'waiting'])

// ------------------------------------------------------------------ disk

async function text($: EngineInterface, p: string): Promise<string | undefined> {
  try {
    return (await $.fs.exists(p)) ? String(await $.fs.read(p)) : undefined
  } catch {
    return undefined
  }
}

/** The loop dir whose PLAN.md was written last, under `<root>/.sparra/loop/`. */
async function activeLoopDir($: EngineInterface, want?: string): Promise<{ dir: string; mtimeMs: number } | undefined> {
  try {
    const root = await $.session.root()
    const base = `${root}/.sparra/loop`
    if (!(await $.fs.exists(base))) return undefined
    let best: { dir: string; mtimeMs: number } | undefined
    for (const d of await $.fs.list(base)) {
      if (d.kind !== 'dir' || (want && d.name !== want)) continue
      const plan = `${base}/${d.name}/PLAN.md`
      if (!(await $.fs.exists(plan))) continue
      const st = await $.fs.stat(plan, { resolve: false })
      if (!best || st.mtimeMs > best.mtimeMs) best = { dir: `${base}/${d.name}`, mtimeMs: st.mtimeMs }
    }
    return best
  } catch {
    return undefined
  }
}

async function workerDescriptions($: EngineInterface): Promise<string[]> {
  try {
    return (await $.agent.list()).filter(a => BUSY.has(a.status) && /sparra-role/.test(a.type)).map(a => a.description)
  } catch {
    return []
  }
}

async function snapshot($: EngineInterface, want?: string): Promise<LoopSnapshot | null> {
  const loop = await activeLoopDir($, want)
  if (!loop) return null
  const md = await text($, `${loop.dir}/PLAN.md`)
  if (md === undefined) return null
  const plan = parsePlan(md)
  let files: string[] = []
  try {
    files = (await $.fs.list(loop.dir)).map(f => f.name)
  } catch {
    // no reports
  }
  const rounds = roundsByUnit(files)
  const workers = await workerDescriptions($)
  const live = unitsInFlight(workers)
  const units = plan.units.map(u => ({
    ...u,
    rounds: rounds.get(u.id) ?? 0,
    status: u.status !== 'done' && live.has(u.id) ? ('running' as const) : u.status,
  }))
  return {
    dir: loop.dir,
    title: plan.title,
    updatedAt: loop.mtimeMs,
    units,
    ...(plan.handoff ? { handoff: plan.handoff } : {}),
    rules: plan.rules,
    workers: workers.length,
  }
}

async function refreshBoard($: EngineInterface) {
  const s = await snapshot($)
  await update($, snapAtom, () => s)
}

// ------------------------------------------------------------ notifications

async function push($: EngineInterface, message: string) {
  const msg = message.slice(0, 190)
  try {
    const r = await $.tool.call({ tool: 'PushNotification', message: msg, status: 'proactive' })
    if (r.deny === undefined && !r.isError) return
  } catch {
    // fall through to the OS notification
  }
  try {
    await $.process.run(['osascript', '-e', `display notification ${JSON.stringify(msg)} with title "Sparra"`])
  } catch {
    $.ui.toast(msg)
  }
}

type Envelope = {
  roleKind?: string
  verdict?: string | null
  weightedTotal?: number
  sameModelGrade?: boolean
  hitBudget?: boolean
  limitHit?: unknown
  emptyCompletion?: boolean
  runnerVersion?: string
  ok?: boolean
}

export function parseEnvelope(t: string | undefined): Envelope | undefined {
  if (!t) return undefined
  try {
    const v = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    return v && typeof v === 'object' && typeof v.roleKind === 'string' ? (v as Envelope) : undefined
  } catch {
    return undefined
  }
}

export function pushText(env: Envelope, unit: string, minutes: number): string | undefined {
  const flag = env.sameModelGrade
    ? 'SAME-MODEL grade'
    : env.hitBudget
      ? 'hit its budget cap (resume)'
      : env.limitHit
        ? 'hit a usage limit'
        : env.emptyCompletion
          ? 'ended with an empty completion'
          : undefined
  const what = `${unit} ${env.roleKind}`
  const verdict = env.verdict ? ` ${env.verdict}${env.weightedTotal !== undefined ? ` ${env.weightedTotal.toFixed(1)}` : ''}` : env.ok === false ? ' not ok' : ' done'
  if (flag) return `Sparra: ${what} ${flag}`
  return `Sparra: ${what}${verdict} after ${Math.round(minutes)}m`
}

// ------------------------------------------------------------ sparra repo

async function sparraRepo($: EngineInterface, opts: Options): Promise<string | undefined> {
  if (opts.sparraRepo) return opts.sparraRepo
  try {
    const root = await $.session.root()
    const pkg = await text($, `${root}/package.json`)
    if (pkg && JSON.parse(pkg).name === 'sparra') return root
  } catch {
    // not the Sparra repo
  }
  return undefined
}

async function git($: EngineInterface, repo: string, args: string[]): Promise<string | undefined> {
  try {
    const r = await $.process.run(['git', '-C', repo, ...args])
    return r.exitCode === 0 ? r.stdout.trim() : undefined
  } catch {
    return undefined
  }
}

async function staleNote($: EngineInterface, opts: Options, runnerVersion: string | undefined): Promise<string | undefined> {
  if (!runnerVersion) return undefined
  const repo = await sparraRepo($, opts)
  if (!repo) return undefined
  const head = await git($, repo, ['rev-parse', '--short', 'HEAD'])
  if (!head || isSameCommit(runnerVersion, head) !== false) return undefined
  const key = `${runnerVersion}|${head}`
  if (staleWarned.has(key)) return undefined
  staleWarned.add(key)
  $.ui.toast(`sparra-run MCP is stale: runs ${runnerVersion}, repo HEAD ${head}`, { timeoutMs: 10000 })
  return (
    `${PLUGIN}: the sparra-run MCP server ran ${runnerVersion} but the Sparra checkout is at ${head} — a long-lived MCP server never hot-reloads. ` +
    'For runner changes, use the fresh-process CLI (`sparra role run … --json`) or restart the server; treat this result as old-code evidence.'
  )
}

async function mergeChecklist($: EngineInterface, opts: Options): Promise<string[] | undefined> {
  const repo = await sparraRepo($, opts)
  if (!repo) return undefined
  if ((await git($, repo, ['rev-parse', '--abbrev-ref', 'HEAD'])) !== 'main') return undefined
  const out = await git($, repo, ['diff', '--name-status', 'ORIG_HEAD', 'HEAD'])
  if (!out) return undefined
  return postMergeChecklist(parseNameStatus(out))
}

// ---------------------------------------------------------------- register

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Options

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'loop-board', description: 'Open the Sparra loop board (active .sparra/loop PLAN.md)' })
    await $.command.register({ name: 'loop-resume', description: 'Fill the prompt with a resume line for the active Sparra loop [loop-id]' })
    return next(e)
  })

  // ---- board

  on('command.run', { command: 'loop-board' }, async $ => {
    await refreshBoard($)
    await $.ui.open({ id: PANE, title: 'Sparra loop' })
    if (!boardTimer)
      boardTimer = $.clock.every(10000, () => {
        void refreshBoard($)
      })
    const s = await read($, snapAtom)
    return { text: s ? `Loop board: ${s.title}` : 'No .sparra/loop/*/PLAN.md under this project.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, snapAtom)
    if (!s) return <Text dimColor>No active Sparra loop (.sparra/loop/*/PLAN.md).</Text>
    const now = await $.clock.now()
    const hours = Math.max(0, (now - s.updatedAt) / 3600000)
    const age = hours < 1 ? `${Math.round(hours * 60)}m` : hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`
    const mark = { done: '✓', running: '▸', open: '·', later: '…' } as const
    const color = { done: 'success', running: 'claude', open: undefined, later: 'inactive' } as const
    const room = Math.max(3, (e.viewport?.rows ?? 30) - 5)
    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate-end">{s.title}</Text>
        <Text dimColor wrap="truncate-middle">
          {s.dir.split('/.sparra/')[1] ?? s.dir} · PLAN.md {age} ago · {s.workers} worker(s) in flight
        </Text>
        {s.units.slice(0, room).map(u => (
          <Text key={u.id} color={color[u.status]} dimColor={u.status === 'later'} wrap="truncate-end">
            {mark[u.status]} {u.id.padEnd(4)} {u.status.padEnd(7)}
            {u.score !== undefined ? ` ${u.score.toFixed(1)}` : '     '}
            {u.rounds ? ` r${u.rounds}` : '   '} {u.name}
          </Text>
        ))}
      </Box>
    )
  })

  // ---- resume

  on('command.run', { command: 'loop-resume' }, async ($, e) => {
    const want = e.args.trim() || undefined
    const loop = await activeLoopDir($, want)
    const md = loop && (await text($, `${loop.dir}/PLAN.md`))
    if (!loop || !md) return { text: want ? `No .sparra/loop/${want}/PLAN.md.` : 'No .sparra/loop/*/PLAN.md under this project.' }
    const root = await $.session.root()
    await $.prompt.fill({ text: resumePrompt(loop.dir.replace(`${root}/`, ''), parsePlan(md)), mode: 'replace' })
    return { text: 'Filled the prompt with a resume line — edit it, then send.' }
  })

  // ---- loop context in the system prompt

  on('turn.start', async ($, e, next) => {
    if (opts.loopContext === false) {
      contextText = undefined
      return next(e)
    }
    const loop = await activeLoopDir($)
    const fresh = loop && (await $.clock.now()) - loop.mtimeMs < 3 * 86400000
    if (!loop || !fresh) {
      contextText = undefined
      return next(e)
    }
    const key = `${loop.dir}|${loop.mtimeMs}`
    if (key !== contextKey) {
      const md = await text($, `${loop.dir}/PLAN.md`)
      const root = await $.session.root()
      contextText = md ? loopContext(loop.dir.replace(`${root}/`, ''), parsePlan(md)) : undefined
      contextKey = key
    }
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (!contextText) return r
    return { ...r, sections: [...r.sections, { id: `${PLUGIN}:loop`, text: contextText, scope: 'session' as const }] }
  })

  // ---- role runs: stale MCP + push

  on('tool.call', { tool: RUN_ROLE }, async ($, e, next) => {
    const started = await $.clock.now()
    const r = await next(e)
    const env = parseEnvelope(r.text)
    if (!env || r.deny !== undefined) return r
    const args = e as Record<string, unknown>
    const unit = [args.unitWorktree, args.contractPath, args.briefPath]
      .find((v): v is string => typeof v === 'string')
      ?.split('/')
      .pop()
      ?.replace(/\.(md|json)$/, '') ?? 'ad-hoc'
    const minutes = ((await $.clock.now()) - started) / 60000
    const threshold = opts.notifyAfterMinutes ?? 5
    const flagged = !!(env.sameModelGrade || env.hitBudget || env.limitHit || env.emptyCompletion)
    if (flagged || (threshold > 0 && minutes >= threshold)) {
      const msg = pushText(env, unit, minutes)
      if (msg) await push($, msg)
    }
    const stale = await staleNote($, opts, env.runnerVersion)
    return stale ? { ...r, context: [...(r.context ?? []), stale] } : r
  }).catch(($, e, next) => next(e))

  // ---- post-merge checklist

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const t = e as Extract<typeof e, { tool: 'Bash' }>
    const r = await next(e)
    if (!/\bgit\b[^;&|]*\b(merge|pull)\b/.test(t.command) || r.deny !== undefined || r.isError) return r
    const items = await mergeChecklist($, opts)
    if (!items?.length) return r
    $.ui.toast(`post-merge: ${items.length} follow-up(s)`)
    const note = `${PLUGIN}: merged onto main — still owed:\n${items.map(i => `- [ ] ${i}`).join('\n')}\n(Push only if the user asked.)`
    return { ...r, context: [...(r.context ?? []), note] }
  }).catch(($, e, next) => next(e))
}
