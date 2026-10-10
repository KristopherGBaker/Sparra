import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { bashHoldoutReason, cliRoleArgs, globMatches, independenceIssue, parseEnvelope } from '../hooks/register'

const RUN_ROLE = 'mcp__sparra-run__run_role'

/** A deny reads as `{ deny }` or as an errored result, depending on who raised the call. */
const why = (r: { deny?: string; isError?: boolean; text?: string }) =>
  r.deny ?? (r.isError ? r.text : undefined)

/** The engine pieces the guard leans on, stubbed beneath it. */
function base(on: On, opts: { links?: Record<string, string>; files?: string[] } = {}) {
  on('session.cwd', () => ({ value: '/proj' }))
  on('fs.stat', (_$, e) => {
    const realPath = opts.links?.[e.path] ?? e.path
    return { value: { kind: 'file' as const, size: 1, mtimeMs: 0, isLink: realPath !== e.path, realPath } }
  })
  on('fs.exists', (_$, e) => ({ value: (opts.files ?? []).includes(e.path) }))
}

describe('holdout wall', () => {
  test('denies a Read of HOLDOUT.md', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: 'leaked', text: 'leaked' }))
    const r = await $.tool.call({ tool: 'Read', file_path: '.sparra/HOLDOUT.md' })
    expect(why(r)).toMatch(/holdout wall/)
  })

  test('denies a Read through a symlink that lands on the frozen holdout', async ($, on) => {
    base(on, { links: { '/proj/notes.md': '/proj/.sparra/frozen/HOLDOUT.frozen.md' } })
    on('tool.call', () => ({ result: 'leaked', text: 'leaked' }))
    const r = await $.tool.call({ tool: 'Read', file_path: '/proj/notes.md' })
    expect(why(r)).toMatch(/holdout wall/)
  })

  test('denies a Read inside an evaluator trace dir, allows a generator one', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: 'ok', text: 'ok' }))
    const ev = await $.tool.call({ tool: 'Read', file_path: '.sparra/traces/role-run-evaluator-20261009-ab12/01-x.md' })
    expect(why(ev)).toMatch(/evaluator trace/)
    const gen = await $.tool.call({ tool: 'Read', file_path: '.sparra/traces/role-run-generator-20261009-ab12/01-x.md' })
    expect(gen.text).toBe('ok')
  })

  test('lets an ordinary Read through', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: 'ok', text: 'ok' }))
    const r = await $.tool.call({ tool: 'Read', file_path: 'src/cli.ts' })
    expect(r.text).toBe('ok')
  })

  test('/sparra-guard wall off lifts the wall for the session', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: 'ok', text: 'ok' }))
    await $.command.run({ command: 'sparra-guard', args: 'wall off' } as never)
    const r = await $.tool.call({ tool: 'Read', file_path: '.sparra/HOLDOUT.md' })
    expect(r.text).toBe('ok')
  })

  test('Bash: names and sweeps are denied, passing the PATH to sparra is not', () => {
    expect(bashHoldoutReason('cat .sparra/HOLDOUT.md')).toBeDefined()
    expect(bashHoldoutReason('sed -n 1,20p .sparra/frozen/holdout.frozen.md')).toBeDefined()
    expect(bashHoldoutReason('rg -n foo .sparra')).toBeDefined()
    expect(bashHoldoutReason('cat .sparra/frozen/*')).toBeDefined()
    expect(bashHoldoutReason('tail -f .sparra/traces/role-run-evaluator-x/01.md')).toBeDefined()
    expect(bashHoldoutReason('sparra role run evaluator --contract c.md --holdout .sparra/HOLDOUT.md --json')).toBeUndefined()
    expect(bashHoldoutReason('rg -n foo .sparra/verdicts')).toBeUndefined()
    expect(bashHoldoutReason('cat .sparra/verdicts/u1.r1.md')).toBeUndefined()
    expect(bashHoldoutReason('npm test')).toBeUndefined()
    // prose naming the trace pattern (a docs edit, a commit message) is not a trace read
    expect(bashHoldoutReason("git commit -m 'walls role-run-evaluator-* traces'")).toBeUndefined()
  })

  test('Grep globs: a holdout-matching glob is caught, a narrow one is not', () => {
    expect(globMatches('*.md', 'HOLDOUT.md')).toBe(true)
    expect(globMatches('**/*.{md,ts}', 'HOLDOUT.frozen.md')).toBe(true)
    expect(globMatches('*.ts', 'HOLDOUT.md')).toBe(false)
    expect(globMatches('verdicts/*.md', 'HOLDOUT.md')).toBe(true) // basename-only check errs safe
  })
})

describe('independence alarm', () => {
  const evalEnv = (extra: Record<string, unknown>) =>
    JSON.stringify({ roleKind: 'evaluator', backend: 'claude', model: 'opus', ok: true, verdict: 'PASS', weightedTotal: 91, costUsd: 1.2, errors: [], tokens: 1, ...extra })

  test('a sameModelGrade evaluator result toasts and tells the model', async ($, on) => {
    base(on)
    on('clock.now', () => ({ value: 1000 }))
    on('clock.every', () => ({ value: undefined }))
    const toasts: string[] = []
    on('ui.toast', (_$, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('ui.status', () => ({ value: undefined }))
    on('tool.call', () => ({
      result: { content: [] },
      text: evalEnv({ sameModelGrade: true, fallbackFrom: { backend: 'codex', model: 'gpt-5.5' } }),
    }))
    const r = await $.tool.call({ tool: RUN_ROLE, roleKind: 'evaluator', contractPath: '.sparra/contracts/u3.md' })
    expect(toasts.some(t => /same-model/.test(t))).toBe(true)
    expect((r.context ?? []).join('\n')).toMatch(/NOT cross-model evidence/)
  })

  test('a clean cross-model grade adds nothing', async ($, on) => {
    base(on)
    on('clock.now', () => ({ value: 1000 }))
    on('clock.every', () => ({ value: undefined }))
    const toasts: string[] = []
    on('ui.toast', (_$, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('tool.call', () => ({ result: { content: [] }, text: evalEnv({}) }))
    const r = await $.tool.call({
      tool: RUN_ROLE,
      roleKind: 'evaluator',
      contractPath: 'c.md',
      crossModelBaseline: { backend: 'claude', model: 'sonnet' },
    })
    expect(toasts).toEqual([])
    expect(r.context ?? []).toEqual([])
  })

  test('pure: matching the unit generator is same-model even without the flag', () => {
    const env = parseEnvelope(evalEnv({}))!
    expect(independenceIssue(env, {}, { backend: 'claude', model: 'opus' })).toMatch(/^SAME-MODEL/)
    expect(independenceIssue(env, {}, { backend: 'codex', model: 'gpt-5.5' })).toBeUndefined()
    expect(independenceIssue(env, {}, undefined)).toMatch(/crossModelBaseline/)
  })

  test('pure: CLI role runs are recognized only with --json', () => {
    expect(cliRoleArgs('sparra role run evaluator --contract c.md --backend codex --json')).toMatchObject({
      roleKind: 'evaluator',
      backend: 'codex',
      contractPath: 'c.md',
    })
    expect(cliRoleArgs('sparra role run evaluator --contract c.md')).toBeUndefined()
    expect(cliRoleArgs('sparra eval --contract c.md --json')).toMatchObject({ roleKind: 'evaluator' })
  })
})

describe('band', () => {
  test('shows a finished role run with its score and spend on terminal and desktop', async ($, on) => {
    base(on)
    on('clock.now', () => ({ value: 1000 }))
    on('clock.every', () => ({ value: undefined }))
    on('ui.toast', () => ({ value: undefined }))
    on('tool.call', () => ({
      result: { content: [] },
      text: JSON.stringify({ roleKind: 'generator', backend: 'claude', model: 'claude-sonnet-5-5', ok: true, costUsd: 9.9, errors: [], tokens: 1 }),
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u3', maxBudgetUsd: 12 })
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({
        plugin: 'sparra-loop-guard',
        surface,
        component: 'AbovePrompt',
        props: { hasSurvey: false, isWorking: false, maxRows: 10 } as never,
      })
      expect(await ui.find({ type: 'Text', text: /u3 gen · claude\/sonnet-5-5 .*\$9\.90\/\$12/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /\$9\.90 this session/ })).toBeDefined()
      await ui.unmount()
    }
  })
})
