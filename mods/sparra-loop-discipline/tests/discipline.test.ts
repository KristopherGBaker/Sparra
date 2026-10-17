import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { idleUnits, judgeGit, lintBrief, lintKindOf, parseMaxConcurrentRoles, unitKey, unitOf, unitsOf } from '../hooks/register'

const RUN_ROLE = 'mcp__sparra-run__run_role'
const why = (r: { deny?: string; isError?: boolean; text?: string }) => r.deny ?? (r.isError ? r.text : undefined)

type Agent = { id: string; description: string; type: string; status: 'running' | 'completed' }

/** `config`: the text of the project's .sparra/config.yaml; undefined → the file cannot be read. */
function base(on: On, opts: { agents?: Agent[]; config?: string } = {}) {
  on('session.root', () => ({ value: '/proj' }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('clock.now', () => ({ value: Date.parse('2026-10-09T12:00:00Z') }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', (_$, e) => {
    if (opts.config === undefined || e.path !== '/proj/.sparra/config.yaml') throw new Error('ENOENT')
    return { value: opts.config }
  })
  on('agent.list', () => ({ value: opts.agents ?? [] }))
  on('ui.toast', () => ({ value: undefined }))
}

describe('pure', () => {
  test('unitOf / unitKey', () => {
    expect(unitOf('run_role { unitWorktree: "u3-best-round", roleKind: "generator" }')).toBe('u3-best-round')
    expect(unitOf('contractPath .sparra/contracts/u7-refute.contract.md')).toBe('u7-refute')
    expect(unitOf('U4 evaluator round 2')).toBe('U4')
    expect(unitKey('u3-best-round')).toBe('U3')
    expect(unitKey('U3')).toBe('U3')
    expect(unitKey('ad-hoc')).toBe('ad-hoc')
    expect(idleUnits(['U1', 'U2', 'U3'], new Set(['U1']), new Set(['U3']))).toEqual(['U2'])
  })

  test('judgeGit: always-deny cases', () => {
    expect(judgeGit('git checkout --ours src/a.ts', false, false).kind).toBe('deny')
    expect(judgeGit('cd .sparra/worktrees/u3 && git checkout main && git merge sparra/u3', false, false).kind).toBe('deny')
    expect(judgeGit('git checkout main', false, true).kind).toBe('deny')
    expect(judgeGit('git checkout main', false, false).kind).toBe('ok')
  })

  test('judgeGit: discards are denied only while live; commits warn', () => {
    for (const c of ['git reset --hard HEAD', 'git checkout -- src/a.ts', 'git checkout src/a.ts', 'git restore src/a.ts', 'git clean -fd', 'git stash']) {
      expect(judgeGit(c, true, false).kind).toBe('deny')
      expect(judgeGit(c, false, false).kind).toBe('ok')
    }
    expect(judgeGit('git restore --staged src/a.ts', true, false).kind).toBe('ok')
    expect(judgeGit('git stash list', true, false).kind).toBe('ok')
    expect(judgeGit('git checkout -b sparra/topic', true, false).kind).toBe('ok')
    expect(judgeGit('git status && git diff', true, false).kind).toBe('ok')
    expect(judgeGit('git add -A && git commit -m wip', true, false).kind).toBe('warn')
  })

  test('lintBrief', () => {
    expect(lintBrief('Verify with npm test (suite is ~2478 tests).', 'brief')).toHaveLength(1)
    expect(lintBrief('Assert >= 2478 passing.', 'brief')).toHaveLength(1)
    expect(lintBrief('run it; echo $?', 'brief')).toHaveLength(1)
    expect(lintBrief('A4: run make update-codex-plugin after merge', 'contract')).toHaveLength(1)
    expect(lintBrief('A4: run make update-codex-plugin after merge', 'brief')).toHaveLength(0)
    expect(lintBrief('no NEW failures vs the measured baseline; cmd; rc=$?; test "$rc" -eq 0', 'contract')).toHaveLength(0)
    expect(lintBrief('suite is ~2478 tests <!-- sparra-lint: ok -->', 'brief')).toHaveLength(0)
    expect(lintKindOf('/proj/.sparra/contracts/u1.md')).toBe('contract')
    expect(lintKindOf('/proj/.sparra/briefs/u1.md')).toBe('brief')
    expect(lintKindOf('/proj/src/cli.ts')).toBeUndefined()
  })
})

describe('tripwire', () => {
  test('one launch while another known unit is idle gets a note', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true}' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u2-deps' })
    const r = await $.tool.call({
      tool: 'Agent',
      description: 'U1 evaluator',
      prompt: 'run_role evaluator unitWorktree: u1-build',
      subagent_type: 'sparra:sparra-role',
    })
    expect((r.context ?? []).join('\n')).toMatch(/under-scheduling tripwire .*U2/)
  })

  test('no note when the other unit is accepted or in flight', async ($, on) => {
    base(on, { agents: [{ id: 'a9', description: 'U3 generator', type: 'sparra:sparra-role', status: 'running' }] })
    on('tool.call', (_$, e) => ({
      result: { content: [] },
      text: (e as { roleKind?: string }).roleKind === 'evaluator' ? '{"roleKind":"evaluator","verdict":"PASS"}' : 'launched',
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'evaluator', unitWorktree: 'u2-deps' }) // U2 accepted
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u3-x' }) // U3 known, agent running
    const r = await $.tool.call({
      tool: 'Agent',
      description: 'U1 evaluator',
      prompt: 'unitWorktree: u1-build',
      subagent_type: 'sparra:sparra-role',
    })
    expect(r.context ?? []).toEqual([])
  })

  test('a same-model PASS does not count as accepted', async ($, on) => {
    base(on)
    on('tool.call', (_$, e) => ({
      result: { content: [] },
      text: (e as { roleKind?: string }).roleKind === 'evaluator' ? '{"roleKind":"evaluator","verdict":"PASS","sameModelGrade":true}' : 'launched',
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'evaluator', unitWorktree: 'u2-deps' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/U2/)
  })
})

describe('declared concurrency bound', () => {
  const bound = (n: string | number) => `build:\n  maxRoundsPerItem: 3\nconduct:\n  brain: hybrid\n  maxConcurrentRoles: ${n}  # strictly serial\nreflect:\n  x: 1\n`
  const role = (id: string, unit: string): Agent => ({ id, description: `${unit} gen`, type: 'sparra:sparra-role', status: 'running' })

  /** U2 is known and idle; one sparra-role worker is launched for U1. Returns the tripwire notes. */
  async function launch(
    call: (c: Record<string, unknown>) => Promise<{ context?: readonly string[] }>,
    on: On,
    opts: { agents?: Agent[]; config?: string },
  ) {
    base(on, opts)
    on('tool.call', () => ({ result: { content: [] }, text: 'launched' }))
    await call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u2-deps' })
    const r = await call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    return (r.context ?? []).join('\n')
  }

  test('pure: parseMaxConcurrentRoles reads a positive integer under conduct only', () => {
    expect(parseMaxConcurrentRoles(bound(1))).toBe(1)
    expect(parseMaxConcurrentRoles(bound(3))).toBe(3)
    expect(parseMaxConcurrentRoles('conduct: { brain: hybrid, maxConcurrentRoles: 2 }\n')).toBe(2)
    expect(parseMaxConcurrentRoles('conduct:\r\n  maxConcurrentRoles: 4\r\n')).toBe(4)
    expect(parseMaxConcurrentRoles('conduct:\n\n  # note\n  maxConcurrentRoles: 2\n')).toBe(2)
    // not a direct child of the top-level conduct block
    expect(parseMaxConcurrentRoles('maxConcurrentRoles: 1\n')).toBeUndefined()
    expect(parseMaxConcurrentRoles('build:\n  maxConcurrentRoles: 1\n')).toBeUndefined()
    expect(parseMaxConcurrentRoles('conduct:\n  decisions:\n    maxConcurrentRoles: 1\n')).toBeUndefined()
    expect(parseMaxConcurrentRoles('conduct:\n  brain: hybrid\nbuild:\n  maxConcurrentRoles: 1\n')).toBeUndefined()
    expect(parseMaxConcurrentRoles('conduct:\n  brain: hybrid\n')).toBeUndefined()
  })

  test('control: no bound declared → a single launch with U2 idle fires', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, {})).toMatch(/under-scheduling tripwire .*U2/)
  })

  test('bound 1: a single launch with other units idle stays silent (serial by choice)', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(1) })).toBe('')
  })

  test('boundary at N=2: the lone launch fires', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(2) })).toMatch(/under-scheduling tripwire .*U2/)
  })

  test('N=2: the just-launched worker also listed by agent.list is still one worker — fires', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(2), agents: [role('a1', 'U1')] })).toMatch(/under-scheduling tripwire .*U2/)
  })

  test('N=2: one other worker plus the launch is two — silent', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(2), agents: [role('a3', 'U3')] })).toBe('')
  })

  test('N=2: three workers — silent', async ($, on) => {
    const agents = [role('a1', 'U1'), role('a3', 'U3'), role('a4', 'U4')]
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(2), agents })).toBe('')
  })

  test('N=3: two workers in flight is below the bound — fires', async ($, on) => {
    expect(await launch(c => $.tool.call(c as never), on, { config: bound(3), agents: [role('a3', 'U3')] })).toMatch(/under-scheduling tripwire/)
  })

  // Every unusable declaration keeps today's tripwire — end to end, one engine per case.
  const unusable: Array<[string, string | undefined]> = [
    ['config absent / unreadable', undefined],
    ['no conduct block', 'build:\n  maxRoundsPerItem: 3\n'],
    ['empty file', ''],
    ['conduct without the key', 'conduct:\n  brain: hybrid\n'],
    ['malformed: unclosed flow value', 'conduct: [oops\n  maxConcurrentRoles: 1\n'],
    ['malformed: stray line in block', 'conduct:\n  maxConcurrentRoles: 1\n  this is not yaml\n'],
    ['malformed: tab indent', 'conduct:\n\tmaxConcurrentRoles: 1\n'],
    ['malformed: duplicate key', 'conduct:\n  maxConcurrentRoles: 1\n  maxConcurrentRoles: 1\n'],
    ['malformed: garbage', '\u0000\u0001{{{ : :'],
    ['wrong type: double-quoted string', bound('"1"')],
    ['wrong type: single-quoted string', bound("'1'")],
    ['wrong type: bare word', bound('one')],
    ['wrong type: boolean', bound('true')],
    ['wrong type: list', bound('[1]')],
    ['empty value', bound('')],
    ['zero', bound(0)],
    ['negative', bound(-1)],
    ['fractional', bound(1.5)],
    ['fractional below one', bound(0.5)],
    ['non-finite: .inf', bound('.inf')],
    ['non-finite: -.inf', bound('-.inf')],
    ['non-finite: .nan', bound('.nan')],
    ['non-finite: Infinity', bound('Infinity')],
    ['exponent form', bound('1e0')],
    ['beyond a safe integer', bound('99999999999999999999')],
  ]

  test('pure: every unusable declaration parses to undefined', () => {
    const usable = unusable.filter(([, text]) => text !== undefined && parseMaxConcurrentRoles(text) !== undefined)
    expect(usable.map(([name]) => name)).toEqual([])
  })

  for (const [name, config] of unusable)
    test(`fail-open: ${name} → the tripwire still fires`, async ($, on) => {
      expect(await launch(c => $.tool.call(c as never), on, { config })).toMatch(/under-scheduling tripwire .*U2/)
    })
})

describe('unit aliasing', () => {
  const both = 'run_role generator\nunitWorktree: v2-baseline\ncontractPath: .sparra/contracts/v2-eval-baseline.md'

  test('pure: unitsOf lists every name a launch carries; unitOf is the first', () => {
    expect(unitsOf('v2 baseline', both)).toEqual(['v2-baseline', 'v2-eval-baseline'])
    expect(unitOf(`v2 baseline\n${both}`)).toBe('v2-baseline')
    expect(unitsOf('U1 evaluator', 'unitWorktree: u1-build')).toEqual(['U1'])
    expect(unitsOf('U2 gen', 'unitWorktree: v2-baseline')).toEqual(['v2-baseline', 'U2'])
    // a prompt that merely mentions another unit does not alias it
    expect(unitsOf('v2 baseline', 'unitWorktree: v2-baseline; U7 is blocked on this')).toEqual(['v2-baseline'])
    expect(unitsOf('U4 evaluator round 2')).toEqual(['U4'])
    expect(unitsOf('nothing here')).toEqual([])
  })

  test('just launched: a worker naming a unitWorktree and a contract keeps both busy', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'contract-evaluator', contractPath: '.sparra/contracts/v2-eval-baseline.md' })
    const r = await $.tool.call({ tool: 'Agent', description: 'v2 baseline generator', prompt: both, subagent_type: 'sparra:sparra-role' })
    expect(r.context ?? []).toEqual([])
  })

  test('just launched (control): naming only the worktree leaves the contract unit idle', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'contract-evaluator', contractPath: '.sparra/contracts/v2-eval-baseline.md' })
    const r = await $.tool.call({ tool: 'Agent', description: 'v2 baseline generator', prompt: 'unitWorktree: v2-baseline', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/under-scheduling tripwire .*v2-eval-baseline/)
  })

  const listed = (description: string): Agent => ({ id: 'a7', description, type: 'sparra:sparra-role', status: 'running' })

  test('in flight (agent.list): a running worker whose description carries both names is busy under both', async ($, on) => {
    base(on, { agents: [listed('unitWorktree: v2-baseline contract .sparra/contracts/v2-eval-baseline.md')] })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'contract-evaluator', contractPath: '.sparra/contracts/v2-eval-baseline.md' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    expect(r.context ?? []).toEqual([])
  })

  test('in flight (control): a description naming only the worktree leaves the contract unit idle', async ($, on) => {
    base(on, { agents: [listed('unitWorktree: v2-baseline')] })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'contract-evaluator', contractPath: '.sparra/contracts/v2-eval-baseline.md' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/under-scheduling tripwire .*v2-eval-baseline/)
  })
})

describe('git guard + lint hooks', () => {
  test('reset --hard is refused while a sparra-role worker runs, allowed when idle', async ($, on) => {
    base(on, { agents: [{ id: 'a1', description: 'U1 gen', type: 'sparra:sparra-role', status: 'running' }] })
    on('tool.call', () => ({ result: { stdout: '', stderr: '' }, text: 'ok' }))
    const r = await $.tool.call({ tool: 'Bash', command: 'git reset --hard HEAD' })
    expect(why(r)).toMatch(/discard uncommitted work.*live: 1 sparra-role/)
  })

  test('reset --hard passes with nothing live', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { stdout: '', stderr: '' }, text: 'ok' }))
    const r = await $.tool.call({ tool: 'Bash', command: 'git reset --hard HEAD' })
    expect(r.text).toBe('ok')
  })

  test('an inline run_role brief with a suite-count floor is refused before spending', async ($, on) => {
    base(on)
    let spent = false
    on('tool.call', () => {
      spent = true
      return { result: { content: [] }, text: '{}' }
    })
    const r = await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', brief: 'Keep >= 2478 tests passing.' })
    expect(why(r)).toMatch(/test-suite count/)
    expect(spent).toBe(false)
  })

  test('writing a contract with a host-only step lands, with a lint note', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { type: 'create' }, text: 'written' }))
    const r = await $.tool.call({
      tool: 'Write',
      file_path: '/proj/.sparra/contracts/u5.md',
      content: '- A9: git push to origin succeeds',
    })
    expect(r.text).toBe('written')
    expect((r.context ?? []).join('\n')).toMatch(/host-only/)
  })
})
