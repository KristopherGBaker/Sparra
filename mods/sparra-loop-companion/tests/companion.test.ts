import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  boardText,
  buildSnapshot,
  isSameCommit,
  ledgerStats,
  otherLoopsNote,
  parseNameStatus,
  parsePlan,
  pickLoop,
  postMergeChecklist,
  resumePrompt,
  roundsByUnit,
  unitsInFlight,
  withUnitStats,
} from '../hooks/plan'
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

// The PLAN.md template from skills/sparra-loop/references/loop-plan.md, VERBATIM (a repo vitest,
// test/loopPlanTemplate.test.ts, fails if the two drift apart).
const TEMPLATE = `# Auth hardening — loop plan

Loop id: \`auth-batch\` · branch \`sparra/auth-batch\` · started 2026-11-30

## Units

| Unit | What | Status |
|---|---|---|
| auth-i1 | session token rotation | ✅ 93.0 |
| auth-i2 | rate-limit the login route | open |
| U3 | audit log export | later |

## Standing loop rules

- Evaluator runs with \`worktree: true\` on a different model family than the generator.
- Pass \`loop: { id: "auth-batch", unit: "<unit>" }\` on every run_role.
- Append the \`sparra loop trailer auth-batch <unit>\` line to each unit's commit message.

## Decisions

- 2026-11-30: auth-i2 keeps the existing limiter library (no new dependency).

## Handoff (2026-11-30 14:10)

- Branch \`sparra/auth-batch\`, HEAD \`abc1234\` (auth-i1 merged).
- Next: auth-i2 contract round 1.
- Open decisions: none.
`

describe('loop-plan template + safe unit ids', () => {
  test('the skill template parses: title, units (incl. non-U<n> ids), status column, rules, handoff', () => {
    const p = parsePlan(TEMPLATE)
    expect(p.title).toBe('Auth hardening — loop plan')
    expect(p.units.map(u => [u.id, u.name, u.status, u.score])).toEqual([
      ['auth-i1', 'session token rotation', 'done', 93],
      ['auth-i2', 'rate-limit the login route', 'open', undefined],
      ['U3', 'audit log export', 'later', undefined],
    ])
    expect(p.rules).toEqual([
      'Evaluator runs with `worktree: true` on a different model family than the generator.',
      'Pass `loop: { id: "auth-batch", unit: "<unit>" }` on every run_role.',
      "Append the `sparra loop trailer auth-batch <unit>` line to each unit's commit message.",
    ])
    expect(p.handoff).toMatch(/^## Handoff \(2026-11-30 14:10\)[\s\S]*Next: auth-i2 contract round 1\./)
    expect(resumePrompt('.sparra/loop/auth-batch', p)).toMatch(/continue with the open units: auth-i2\./)
  })

  test('a safe id in a units table is a unit; header, separator and other tables are not', () => {
    const p = parsePlan(
      [
        '# L',
        '| Unit | What |',
        '| :--- | ---: |',
        '| simp-i1 | simplify config |',
        '| `loop-l1` | ledger |',
        '| U3 | trace |',
        '| ../x | not safe |',
        '| a..b | not safe |',
        '',
        '| Branch | Value |',
        '|---|---|',
        '| HEAD | abc1234 |',
        '| main-x | other table |',
        '',
        '| Id | Title |',
        '|---|---|',
        '| U4 | in an Id table |',
      ].join('\n'),
    )
    expect(p.units.map(u => [u.id, u.name])).toEqual([
      ['simp-i1', 'simplify config'],
      ['loop-l1', 'ledger'],
      ['U3', 'trace'],
      ['U4', 'in an Id table'],
    ])
  })

  test('✅ marks and Done: lines work for any safe id (whole-token: auth-i1 never matches auth-i10)', () => {
    const p = parsePlan('# L\n| Unit | What |\n|---|---|\n| auth-i1 | a |\n| auth-i10 | b |\n| simp-i2 | c |\n- auth-i10 ✅ 88.5\nDone: simp-i2 91\n')
    expect(p.units.map(u => [u.id, u.status, u.score])).toEqual([
      ['auth-i1', 'open', undefined],
      ['auth-i10', 'done', 88.5],
      ['simp-i2', 'done', 91],
    ])
  })
})

describe('ledger-derived rounds and cost', () => {
  const LEDGER = [
    { unit: 'simp-i1', role: 'contract-evaluator', costUsd: 0.1 },
    { unit: 'simp-i1', role: 'generator', costUsd: 1.5 },
    { unit: 'simp-i1', role: 'evaluator', costUsd: 0.4 },
    { unit: 'simp-i1', role: 'generator', costUsd: 0.75 },
    { unit: 'U3', role: 'generator', costUsd: 2 },
  ]
    .map(r => JSON.stringify(r))
    .join('\n') + '\n{"torn'

  test('rounds = generator runs, cost = every role-run; torn lines skipped', () => {
    const s = ledgerStats(LEDGER)
    expect(s.get('simp-i1')).toEqual({ rounds: 2, costUsd: 2.75, runs: 4 })
    expect(s.get('u3')).toEqual({ rounds: 1, costUsd: 2, runs: 1 })
  })

  test('the ledger wins when it has the unit; the uN-report-rM.md fallback still works without it', () => {
    const units = parsePlan('# L\n| Unit | What |\n|---|---|\n| simp-i1 | a |\n| U3 | b |\n| U4 | c |\n').units
    const out = withUnitStats(units, ledgerStats(LEDGER), roundsByUnit(['simp-i1-report-r5.md', 'u4-report-r2.md', 'u3-report-r9.md']))
    expect(out.map(u => [u.id, u.rounds, u.costUsd])).toEqual([
      ['simp-i1', 2, 2.75],
      ['U3', 1, 2],
      ['U4', 2, undefined],
    ])
    expect(withUnitStats(units, ledgerStats(undefined), roundsByUnit(['simp-i1-report-r5.md'])).map(u => u.rounds)).toEqual([5, 0, 0])
  })

  test('workers in flight match plan ids as whole tokens', () => {
    expect([...unitsInFlight(['sparra-role auth-i10 generator', 'evaluate simp-i1.'], ['auth-i1', 'auth-i10', 'simp-i1'])]).toEqual(['auth-i10', 'simp-i1'])
    expect([...unitsInFlight(['U2 generator'])]).toEqual(['U2'])
  })
})

describe('loop selection', () => {
  const loops = [
    { name: 'old-loop', dir: '/r/.sparra/loop/old-loop', mtimeMs: 1 },
    { name: 'new-loop', dir: '/r/.sparra/loop/new-loop', mtimeMs: 3 },
    { name: 'mid-loop', dir: '/r/.sparra/loop/mid-loop', mtimeMs: 2 },
  ]

  test('default = newest; a named loop is selected; others are listed newest first', () => {
    expect(pickLoop(loops)).toEqual({ loop: loops[1], others: ['mid-loop', 'old-loop'] })
    expect(pickLoop(loops, 'old-loop')).toEqual({ loop: loops[0], others: ['new-loop', 'mid-loop'] })
    expect(pickLoop(loops, 'nope').loop).toBeUndefined()
    expect(pickLoop([loops[0]!])).toEqual({ loop: loops[0], others: [] })
  })

  test('the board snapshot + reply name the selected loop and the other loops, newest first', () => {
    const { loop, others } = pickLoop(loops, 'mid-loop')
    const s = buildSnapshot({ loop: loop!, md: TEMPLATE, ledger: '{"unit":"auth-i2","role":"generator","costUsd":1.2}\n', files: [], workers: ['auth-i2 generator'], others })
    expect(s.loopId).toBe('mid-loop')
    expect(s.otherLoops).toEqual(['new-loop', 'old-loop'])
    expect(s.units.map(u => [u.id, u.status, u.rounds, u.costUsd])).toEqual([
      ['auth-i1', 'done', 0, undefined],
      ['auth-i2', 'running', 1, 1.2],
      ['U3', 'later', 0, undefined],
    ])
    expect(boardText(s, 'mid-loop', [])).toBe(
      'Loop board: Auth hardening — loop plan (mid-loop). Other loops (newest first): new-loop, old-loop — /loop-board <loop-id> to pick one.',
    )
    expect(boardText(null, 'nope', ['new-loop', 'mid-loop'])).toBe('No .sparra/loop/nope/PLAN.md. Loops (newest first): new-loop, mid-loop.')
    expect(otherLoopsNote([], 'loop-resume')).toBe('')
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

function sparraRepo(on: On, files: Record<string, string> = {}, mtimes: Record<string, number> = {}) {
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
  on('fs.stat', (_$, e) => ({
    value: { kind: 'file' as const, size: 1, mtimeMs: mtimes[e.path] ?? Date.parse('2026-10-09T00:00:00Z'), isLink: false },
  }))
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

  test('/loop-resume with several loops: newest by default, a named one on request, the others named newest first', async ($, on) => {
    sparraRepo(
      on,
      { '/sparra/.sparra/loop/old-loop/PLAN.md': PLAN, '/sparra/.sparra/loop/auth-batch/PLAN.md': TEMPLATE },
      { '/sparra/.sparra/loop/old-loop/PLAN.md': Date.parse('2026-10-01T00:00:00Z') },
    )
    const filled: string[] = []
    on('prompt.fill', (_$, e) => {
      filled.push(e.text)
      return { isFilled: true } as never
    })
    const r1 = (await $.command.run({ command: 'loop-resume', args: '' } as never)) as { text?: string }
    expect(filled[0]).toMatch(/Resume the Sparra loop "Auth hardening — loop plan" from \.sparra\/loop\/auth-batch\/PLAN\.md.*auth-i2/)
    expect(r1.text).toMatch(/for auth-batch .*Other loops \(newest first\): old-loop — \/loop-resume <loop-id> to pick one\./)
    const r2 = (await $.command.run({ command: 'loop-resume', args: 'old-loop' } as never)) as { text?: string }
    expect(filled[1]).toMatch(/"Demo loop — plan" from \.sparra\/loop\/old-loop\/PLAN\.md/)
    expect(r2.text).toMatch(/Other loops \(newest first\): auth-batch —/)
    const r3 = (await $.command.run({ command: 'loop-resume', args: 'nope' } as never)) as { text?: string }
    expect(r3.text).toBe('No .sparra/loop/nope/PLAN.md. Loops (newest first): auth-batch, old-loop.')
    expect(filled).toHaveLength(2)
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
