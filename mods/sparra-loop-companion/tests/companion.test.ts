import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { isSameCommit, parseNameStatus, parsePlan, postMergeChecklist, resumePrompt, roundsByUnit } from '../hooks/plan'
import { pushText } from '../hooks/register'

const RUN_ROLE = 'mcp__sparra-run__run_role'

const ran = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

const PLAN = `# Demo loop — plan

## Wave 1

| Unit | What |
|---|---|
| U1 deps | dependency graph |
| U2 trace | sparra trace |

## Wave 2 — outer loop (later)

| Unit | What |
|---|---|
| U3 feedback | ingest issues |

## Standing loop rules

- Never quote suite counts in briefs.
- Evaluator always \`worktree: true\`;
  reject sameModelGrade.

## Progress

- U1 ✅ 94.5 r1 (abc1234)

## Handoff (2026-10-05) — U2 next
Resume at U2.
`

describe('plan parsing', () => {
  test('units, status, rules, handoff', () => {
    const p = parsePlan(PLAN)
    expect(p.title).toBe('Demo loop — plan')
    expect(p.units.map(u => [u.id, u.status, u.score])).toEqual([
      ['U1', 'done', 94.5],
      ['U2', 'open', undefined],
      ['U3', 'later', undefined],
    ])
    expect(p.rules).toEqual(['Never quote suite counts in briefs.', 'Evaluator always `worktree: true`; reject sameModelGrade.'])
    expect(p.handoff).toMatch(/^## Handoff \(2026-10-05\)/)
    expect(resumePrompt('.sparra/loop/demo', p)).toMatch(/continue with the open units: U2\./)
  })

  test('a Done: line marks units done with scores', () => {
    const p = parsePlan(`# L\n| U1 a | x |\n| U2 b | y |\nDone: U1 90.1 · U2 88.0\n`)
    expect(p.units.map(u => u.score)).toEqual([90.1, 88])
  })

  test('rounds from report files', () => {
    expect(roundsByUnit(['u1-report-r1.md', 'u1-report-r3.md', 'u2-report-r1.md', 'PLAN.md'])).toEqual(
      new Map([
        ['U1', 3],
        ['U2', 1],
      ]),
    )
  })
})

describe('post-merge checklist', () => {
  test('skills without a marketplace bump, new module without repo map, prompts', () => {
    const items = postMergeChecklist(
      parseNameStatus('M\tskills/sparra/SKILL.md\nA\tsrc/build/newThing.ts\nM\tsrc/prompts.ts\nA\ttest/newThing.test.ts\n'),
    )
    const all = items.join('\n')
    expect(all).toMatch(/marketplace\.json` was not bumped/)
    expect(all).toMatch(/src\/build\/newThing\.ts: update CLAUDE\.md Architecture/)
    expect(all).toMatch(/sparra prompts status/)
    expect(all).toMatch(/MCP server does not hot-reload/)
    expect(all).not.toMatch(/docs-sync/) // skills/ counts as a docs layer
  })

  test('a docs-only merge owes nothing', () => {
    expect(postMergeChecklist(parseNameStatus('M\tdocs/build-loop.md\n'))).toEqual([])
  })

  test('code with no docs layer touched is flagged', () => {
    expect(postMergeChecklist(parseNameStatus('M\tsrc/cli.ts\n')).join('\n')).toMatch(/docs-sync/)
  })
})

describe('misc pure', () => {
  test('isSameCommit', () => {
    expect(isSameCommit('0.1.0+5e2b75b', '5e2b75b')).toBe(true)
    expect(isSameCommit('0.1.0+717cc4c', '5e2b75b')).toBe(false)
    expect(isSameCommit('0.1.0', '5e2b75b')).toBeUndefined()
  })

  test('pushText', () => {
    expect(pushText({ roleKind: 'evaluator', verdict: 'PASS', weightedTotal: 92.4 }, 'u4', 12)).toBe('Sparra: u4 evaluator PASS 92.4 after 12m')
    expect(pushText({ roleKind: 'generator', hitBudget: true }, 'u3', 2)).toBe('Sparra: u3 generator hit its budget cap (resume)')
  })
})

// ------------------------------------------------------------------ hooks

function sparraRepo(on: On, files: Record<string, string> = {}) {
  const all: Record<string, string> = { '/sparra/package.json': '{"name":"sparra"}', ...files }
  on('session.root', () => ({ value: '/sparra' }))
  on('session.cwd', () => ({ value: '/sparra' }))
  on('fs.exists', (_$, e) => ({ value: e.path in all || Object.keys(all).some(k => k.startsWith(`${e.path}/`)) }))
  on('fs.read', (_$, e) => (e.path in all ? { value: all[e.path]! } : { deny: 'missing' }))
  on('fs.list', (_$, e) => {
    const names = new Set<string>()
    for (const k of Object.keys(all)) {
      if (!k.startsWith(`${e.path}/`)) continue
      const rest = k.slice(e.path.length + 1)
      names.add(rest.split('/')[0]!)
    }
    return {
      value: [...names].map(name => ({
        name,
        kind: Object.keys(all).some(k => k.startsWith(`${e.path}/${name}/`)) ? ('dir' as const) : ('file' as const),
        size: 1,
        mtimeMs: 0,
        isLink: false,
      })),
    }
  })
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: 1, mtimeMs: Date.parse('2026-10-09T00:00:00Z'), isLink: false } }))
  on('clock.now', () => ({ value: Date.parse('2026-10-09T12:00:00Z') }))
  on('agent.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
}

describe('hooks', () => {
  test('a run_role result from a stale MCP server gets a note', async ($, on) => {
    sparraRepo(on)
    on('process.run', () => (ran('5e2b75b\n')))
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true,"runnerVersion":"0.1.0+717cc4c"}' }))
    const r = await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u1' })
    expect((r.context ?? []).join('\n')).toMatch(/ran 0\.1\.0\+717cc4c but the Sparra checkout is at 5e2b75b/)
  })

  test('a current MCP server adds nothing', async ($, on) => {
    sparraRepo(on)
    on('process.run', () => (ran('5e2b75b\n')))
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true,"runnerVersion":"0.1.0+5e2b75b"}' }))
    const r = await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u1' })
    expect(r.context ?? []).toEqual([])
  })

  test('a flagged role run pushes a notification', async ($, on) => {
    sparraRepo(on)
    on('process.run', () => (ran('5e2b75b\n')))
    const pushed: string[] = []
    on('tool.call', (_$, e) => {
      if ((e as { tool?: string }).tool === 'PushNotification') {
        pushed.push((e as { message: string }).message)
        return { result: {}, text: 'sent' }
      }
      return { result: { content: [] }, text: '{"roleKind":"evaluator","verdict":"PASS","sameModelGrade":true}' }
    })
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'evaluator', unitWorktree: 'u2' })
    expect(pushed).toEqual(['Sparra: u2 evaluator SAME-MODEL grade'])
  })

  test('/loop-resume fills the prompt from the newest PLAN.md', async ($, on) => {
    sparraRepo(on, { '/sparra/.sparra/loop/demo/PLAN.md': PLAN, '/sparra/.sparra/loop/demo/u1-report-r1.md': 'x' })
    const filled: string[] = []
    on('prompt.fill', (_$, e) => {
      filled.push(e.text)
      return { isFilled: true } as never
    })
    await $.command.run({ command: 'loop-resume', args: '' } as never)
    expect(filled[0]).toMatch(/^\/sparra:sparra-loop Resume the Sparra loop "Demo loop — plan" from \.sparra\/loop\/demo\/PLAN\.md.*U2/)
  })

  test('a merge onto main in the Sparra repo lists what it still owes', async ($, on) => {
    sparraRepo(on)
    on('process.run', (_$, e) => {
      const a = e.argv.join(' ')
      if (a.includes('--abbrev-ref')) return ran('main\n')
      if (a.includes('--name-status')) return ran('M\tskills/sparra/SKILL.md\n')
      return ran('')
    })
    on('tool.call', () => ({ result: { stdout: 'Fast-forward', stderr: '' }, text: 'Fast-forward' }))
    const r = await $.tool.call({ tool: 'Bash', command: 'git merge --ff-only sparra/topic' })
    expect((r.context ?? []).join('\n')).toMatch(/still owed:[\s\S]*marketplace\.json` was not bumped/)
  })

  test('the active loop is added to the system prompt', async ($, on) => {
    sparraRepo(on, { '/sparra/.sparra/loop/demo/PLAN.md': PLAN })
    on('turn.start', (_$, e) => ({ turnId: (e as { turnId: string }).turnId }) as never)
    on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' as const }] }))
    await $.turn.start({ text: 'go', turnId: 't1' } as never)
    const r = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: { name: 'default', isKeepingCodingInstructions: true }, traits: [] })
    const mine = r.sections.find(s => s.id === 'sparra-loop-companion:loop')
    expect(mine?.text).toMatch(/Done: U1 · Open: U2 · Later: U3/)
    expect(mine?.scope).toBe('session')
  })
})
