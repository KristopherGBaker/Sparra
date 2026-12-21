import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  canonUnit,
  finishedUnitsOf,
  idleUnits,
  judgeGit,
  lintBrief,
  lintKindOf,
  mergedUnitsOf,
  prunedUnitsOf,
  prunesMerged,
  rmWorktreeUnitsOf,
  unitKey,
  unitOf,
} from '../hooks/register'

const RUN_ROLE = 'mcp__sparra-run__run_role'
const why = (r: { deny?: string; isError?: boolean; text?: string }) => r.deny ?? (r.isError ? r.text : undefined)

type Agent = { id: string; description: string; type: string; status: 'running' | 'completed' }
type File = { text: string; mtimeMs: number }

const NOW = Date.parse('2026-10-09T12:00:00Z')

function base(on: On, opts: { agents?: Agent[]; cwd?: () => string; files?: Record<string, File> } = {}) {
  on('session.root', () => ({ value: '/proj' }))
  on('session.cwd', () => ({ value: opts.cwd?.() ?? '/proj' }))
  on('clock.now', () => ({ value: NOW }))
  on('fs.exists', (_$, e) => ({ value: !!opts.files && e.path in opts.files }))
  if (opts.files) {
    const files = opts.files
    on('fs.read', (_$, e) => (e.path in files ? { value: files[e.path]!.text } : { deny: 'missing' }))
    on('fs.stat', (_$, e) =>
      e.path in files ? { value: { kind: 'file' as const, size: 1, mtimeMs: files[e.path]!.mtimeMs, isLink: false } } : { deny: 'missing' },
    )
  }
  on('agent.list', () => ({ value: opts.agents ?? [] }))
  on('ui.toast', () => ({ value: undefined }))
}

const running = (id: string, description: string): Agent => ({ id, description, type: 'sparra:sparra-role', status: 'running' })
const launch = (description: string, prompt: string) => ({ tool: 'Agent' as const, description, prompt, subagent_type: 'sparra:sparra-role' })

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

  test('unitOf skips a boolean unitWorktree; finishedUnitsOf reads worktree removal and branch deletion', () => {
    expect(unitOf('unitWorktree: true (base main), contract .sparra/contracts/design-review-3.md')).toBe('design-review-3')
    expect(unitOf('unitWorktree: false')).toBeUndefined()
    expect(finishedUnitsOf('git worktree remove ../App-unit-design-review-3 && git branch -d sparra/design-review-3'))
      .toEqual(['design-review-3', 'design-review-3'])
    expect(finishedUnitsOf('git -C /p worktree remove --force /p-unit-u4-x/')).toEqual(['u4-x'])
    expect(finishedUnitsOf('git branch -d feature/x && git worktree list')).toEqual([])
  })

  test('sparra teardown and merge commands name the units they finish', () => {
    expect(rmWorktreeUnitsOf('node bin/sparra.mjs role rm-worktree --name sec-b')).toEqual(['sec-b'])
    expect(rmWorktreeUnitsOf('sparra role rm-worktree --name sec-b --force')).toEqual(['sec-b'])
    expect(rmWorktreeUnitsOf('cd /p && npm run sparra -- role rm-worktree --name=sec-b')).toEqual(['sec-b'])
    expect(rmWorktreeUnitsOf('sparra role run generator --unit-worktree sec-b --json')).toEqual([])
    expect(rmWorktreeUnitsOf('echo sparra role rm-worktree --name sec-b')).toEqual([])
    expect(prunesMerged('sparra worktree prune --merged --yes')).toBe(true)
    expect(prunesMerged('node bin/sparra.mjs worktree prune --merged --into main --yes')).toBe(true)
    expect(prunesMerged('sparra worktree prune --merged')).toBe(false) // a dry run removes nothing
    expect(prunedUnitsOf('\x1b[32m✓\x1b[0m removed sec-b\n  keep sec-c: not merged\n  would remove sec-d\n⚠ could not remove sec-e: dirty'))
      .toEqual(['sec-b'])
    expect(mergedUnitsOf('git merge --ff-only sparra/sec-b')).toEqual(['sec-b'])
    expect(mergedUnitsOf("git merge --no-ff -m 'land' sparra/sec-b && npm test")).toEqual(['sec-b'])
    expect(mergedUnitsOf('git merge --abort')).toEqual([])
    expect(mergedUnitsOf('git log sparra/sec-b')).toEqual([])
  })

  test('canonUnit: one key per unit across brief, contract and worktree names', () => {
    const stems = ['sec-b-holdout', 'simp-e2-loops']
    const keys = ['sec-b', 'sec-b-holdout', 'sec-b-holdout.contract', 'sec-b-holdout.md', '.sparra/contracts/sec-b-holdout.contract.md', '.sparra/briefs/sec-b-holdout.md']
      .map(n => canonUnit(n, stems))
    expect(keys).toEqual(Array(6).fill('sec-b-holdout'))
    expect(canonUnit('sec-c', stems)).toBe('sec-c')
    expect(canonUnit('simp-e1', stems)).toBe('simp-e1')
    expect(canonUnit('simp-e2', stems)).toBe('simp-e2-loops')
    expect(canonUnit('sec-b', ['sec-b-holdout', 'sec-b-other'])).toBe('sec-b') // ambiguous: stays its own
    expect(canonUnit('u7-refute.contract.md', ['u7-x'])).toBe('U7')
    expect(canonUnit('u3-best-round')).toBe('U3')
    expect(canonUnit('U3')).toBe(unitKey('u3'))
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
    expect(lintBrief('A4: run make update-plugin after merge', 'contract')).toHaveLength(1)
    expect(lintBrief('A4: run make update-plugin after merge', 'brief')).toHaveLength(0)
    expect(lintBrief('A4: start a fresh Claude Code session', 'contract')).toHaveLength(1)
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

  test('a lowercase pass verdict counts as accepted', async ($, on) => {
    base(on)
    on('tool.call', (_$, e) => ({
      result: { content: [] },
      text: (e as { roleKind?: string }).roleKind === 'evaluator' ? '{"roleKind":"evaluator","verdict":"pass"}' : 'launched',
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'evaluator', unitWorktree: 'u2-deps' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1', subagent_type: 'sparra:sparra-role' })
    expect(r.context ?? []).toEqual([])
  })

  test('removing a unit worktree or deleting its branch marks the unit done', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'design-review-3' })
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'composer-commands' })
    await $.tool.call({ tool: 'Bash', command: 'git worktree remove ../App-unit-design-review-3' })
    await $.tool.call({ tool: 'mcp__sparra-run__remove_unit_worktree', name: 'composer-commands' })
    const r = await $.tool.call({ tool: 'Agent', description: 'craft-lint gen', prompt: 'unitWorktree: craft-lint', subagent_type: 'sparra:sparra-role' })
    expect(r.context ?? []).toEqual([])
  })

  for (const cmd of [
    'node bin/sparra.mjs role rm-worktree --name sec-b',
    'sparra role rm-worktree --name sec-b',
    'git merge --ff-only sparra/sec-b',
    'git merge sparra/sec-b',
  ])
    test(`\`${cmd}\` marks the unit done`, async ($, on) => {
      base(on)
      on('tool.call', (_$, e) => ({
        result: { content: [] },
        text: (e as { tool?: string }).tool === 'Bash' ? 'Updating 1a2b..3c4d\nFast-forward' : 'ok',
      }))
      await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-b' })
      await $.tool.call({ tool: 'Bash', command: cmd })
      const r = await $.tool.call({ tool: 'Agent', description: 'sec-d gen', prompt: 'unitWorktree: sec-d', subagent_type: 'sparra:sparra-role' })
      expect(r.context ?? []).toEqual([])
    })

  test('a failed git merge leaves the unit idle', async ($, on) => {
    base(on)
    on('tool.call', (_$, e) => ({
      result: { content: [] },
      text:
        (e as { tool?: string }).tool === 'Bash'
          ? 'CONFLICT (content): Merge conflict in src/a.ts\nAutomatic merge failed; fix conflicts and then commit the result.'
          : 'ok',
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-b' })
    await $.tool.call({ tool: 'Bash', command: 'git merge sparra/sec-b' })
    const r = await $.tool.call({ tool: 'Agent', description: 'sec-d gen', prompt: 'unitWorktree: sec-d', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/tripwire .*sec-b/)
  })

  test('`sparra worktree prune --merged --yes` marks only the units it removed', async ($, on) => {
    base(on)
    on('tool.call', (_$, e) => ({
      result: { content: [] },
      text: (e as { tool?: string }).tool === 'Bash' ? '✓ removed sec-b\n  keep sec-c: branch sparra/sec-c is not merged' : 'ok',
    }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-b' })
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-c' })
    await $.tool.call({ tool: 'Bash', command: 'sparra worktree prune --merged --yes' })
    const r = await $.tool.call({ tool: 'Agent', description: 'sec-d gen', prompt: 'unitWorktree: sec-d', subagent_type: 'sparra:sparra-role' })
    const note = (r.context ?? []).join('\n')
    expect(note).toMatch(/tripwire .*sec-c/)
    expect(note).not.toMatch(/sec-b/)
  })

  test('a brief, its contract and its shorter worktree name are one unit', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-b' })
    await $.tool.call({
      tool: RUN_ROLE,
      roleKind: 'evaluator',
      contractPath: '.sparra/contracts/sec-b-holdout.contract.md',
      briefPath: '.sparra/briefs/sec-b-holdout.md',
    })
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'sec-c' })
    const list = (await $.command.run({ command: 'sparra-units', args: 'list' } as never)) as { text?: string }
    expect(list.text).toBe('sparra units:\n  sec-b-holdout: idle\n  sec-c: idle')
    await $.tool.call({ tool: 'Bash', command: 'sparra role rm-worktree --name sec-b' })
    const after = (await $.command.run({ command: 'sparra-units', args: 'list' } as never)) as { text?: string }
    expect(after.text).toMatch(/sec-b-holdout: accepted/)
    expect(after.text).toMatch(/sec-c: idle/)
  })

  test('/sparra-units max 1: one worker in flight is not under-scheduling', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true}' }))
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u2-deps' })
    const set = (await $.command.run({ command: 'sparra-units', args: 'max 1' } as never)) as { text?: string }
    expect(set.text).toMatch(/max in flight: 1\b/)
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    expect(r.context ?? []).toEqual([])
    const shown = (await $.command.run({ command: 'sparra-units', args: 'max' } as never)) as { text?: string }
    expect(shown.text).toMatch(/max in flight: 1\b/)
    await $.command.run({ command: 'sparra-units', args: 'reset' } as never)
    const cleared = (await $.command.run({ command: 'sparra-units', args: 'max' } as never)) as { text?: string }
    expect(cleared.text).toMatch(/unlimited/)
  })

  test('a cap above the in-flight count still fires the tripwire', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true}' }))
    await $.command.run({ command: 'sparra-units', args: 'max 2' } as never)
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u2-deps' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/under-scheduling tripwire .*U2/)
  })

  test('/sparra-units reset clears a cap, so the tripwire fires again', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { content: [] }, text: '{"roleKind":"generator","ok":true}' }))
    await $.command.run({ command: 'sparra-units', args: 'max 1' } as never)
    await $.command.run({ command: 'sparra-units', args: 'reset' } as never)
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u2-deps' })
    const r = await $.tool.call({ tool: 'Agent', description: 'U1 gen', prompt: 'unitWorktree: u1-build', subagent_type: 'sparra:sparra-role' })
    expect((r.context ?? []).join('\n')).toMatch(/under-scheduling tripwire .*U2/)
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

  test('A1: a worktree:true evaluator for another unit does not block a discard in a unit worktree', async ($, on) => {
    const at = { cwd: '/proj-unit-quoted-styles' }
    base(on, { agents: [running('e1', 'mcp-document evaluator')], cwd: () => at.cwd })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call(
      launch('mcp-document evaluator', 'run_role { roleKind: "evaluator", worktree: true, contractPath: ".sparra/contracts/mcp-document.md" }'),
    )
    const r = await $.tool.call({ tool: 'Bash', command: 'git checkout -- golden.txt' })
    expect(why(r)).toBeUndefined()
    expect(r.text).toBe('ok')
    // It writes only its throwaway snapshot, so it blocks the main checkout no more than any other tree.
    at.cwd = '/proj'
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toBeUndefined()
  })

  test('A2: a unit-worktree generator blocks discards in its own tree only', async ($, on) => {
    const at = { cwd: '/proj' }
    base(on, { agents: [running('g1', 'quoted-styles generator')], cwd: () => at.cwd })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call(launch('quoted-styles generator', 'run_role { roleKind: "generator", unitWorktree: "quoted-styles" }'))
    const bash = async (cwd: string, command: string) => {
      at.cwd = cwd
      return $.tool.call({ tool: 'Bash', command })
    }
    const own = await bash('/proj-unit-quoted-styles', 'git checkout -- golden.txt')
    expect(why(own)).toMatch(/discard uncommitted work in \/proj-unit-quoted-styles .*live: 1 sparra-role worker\(s\) \(quoted-styles generator\)/)
    expect(why(await bash('/proj-unit-quoted-styles/Sources', 'git checkout -- golden.txt'))).toMatch(/discard uncommitted work/)
    expect(why(await bash('/proj-unit-other', 'git checkout -- golden.txt'))).toBeUndefined()
    expect(why(await bash('/proj-unit-quoted-styles-2', 'git checkout -- golden.txt'))).toBeUndefined()
    expect(why(await bash('/proj', 'cd ../proj-unit-quoted-styles && git reset --hard'))).toMatch(/discard uncommitted work/)
    expect(why(await bash('/proj', 'git -C /proj-unit-other status && git -C /proj-unit-quoted-styles reset --hard'))).toMatch(/discard uncommitted work/)
    expect(why(await bash('/proj', 'git reset --hard'))).toBeUndefined()
    const commitOwn = await bash('/proj-unit-quoted-styles', 'git commit -m wip')
    expect((commitOwn.context ?? []).join('\n')).toMatch(/still live in \/proj-unit-quoted-styles .*live: 1 sparra-role worker\(s\) \(quoted-styles generator\)/)
    const commitOther = await bash('/proj-unit-other', 'git commit -m wip')
    expect(commitOther.context ?? []).toEqual([])
  })

  test('A3: a root-writing generator or in-place judge blocks root; an unattributable worker blocks root only', async ($, on) => {
    const at = { cwd: '/proj' }
    const agents = [running('g1', 'U1 generator')]
    base(on, { agents, cwd: () => at.cwd })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    await $.tool.call(launch('U1 generator', 'run_role { roleKind: "generator", contractPath: ".sparra/contracts/u1.md" }'))
    await $.tool.call(launch('U2 evaluator', 'run_role { roleKind: "evaluator", contractPath: ".sparra/contracts/u2.md" }'))
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toMatch(/discard uncommitted work.*\(U1 generator\)/)
    agents.splice(0, 1, running('e2', 'U2 evaluator'))
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toMatch(/discard uncommitted work.*\(U2 evaluator\)/)
    at.cwd = '/proj-unit-x'
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toBeUndefined()
    agents.splice(0, 1, running('w1', 'mystery worker'))
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toBeUndefined()
    at.cwd = '/proj'
    expect(why(await $.tool.call({ tool: 'Bash', command: 'git reset --hard' }))).toMatch(/discard uncommitted work.*live: 1 sparra-role worker\(s\) \(mystery worker\)/)
  })

  const STATE = '/proj/.sparra/state.json'
  const ACTIVE = { pid: 4242, startedAt: '2026-10-09T11:59:00Z' }
  for (const c of [
    { name: 'no activeBuild, fresh mtime: allowed', state: { build: {} }, age: 30_000, cwd: '/proj', denied: false },
    { name: 'activeBuild, fresh: denied at root', state: { build: { activeBuild: ACTIVE } }, age: 30_000, cwd: '/proj', denied: true },
    { name: 'activeBuild, fresh: allowed in a unit worktree', state: { build: { activeBuild: ACTIVE } }, age: 30_000, cwd: '/proj-unit-x', denied: false },
    {
      name: 'activeBuild + workspaceDir: denied in the build worktree',
      state: { build: { activeBuild: ACTIVE, workspaceDir: '/proj-build-wt' } },
      age: 30_000,
      cwd: '/proj-build-wt',
      denied: true,
    },
    { name: 'activeBuild, mtime 5 min: allowed', state: { build: { activeBuild: ACTIVE } }, age: 300_000, cwd: '/proj', denied: false },
  ])
    test(`A4: a live sparra build — ${c.name}`, async ($, on) => {
      base(on, { cwd: () => c.cwd, files: { [STATE]: { text: JSON.stringify(c.state), mtimeMs: NOW - c.age } } })
      on('tool.call', () => ({ result: { stdout: '', stderr: '' }, text: 'ok' }))
      const r = await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
      if (c.denied) expect(why(r)).toMatch(/discard uncommitted work.*live: a `sparra build` run/)
      else expect(why(r)).toBeUndefined()
    })

  // U1 (u1-a), U2 (u2-b), U3 (u3-c) are known; an in-place judge (j1) writes U1's worktree.
  const JUDGE = 'in-place judge roleKind: evaluator workspace: /proj-unit-u1-a'
  const UNITS = ['u1-a', 'u2-b', 'u3-c']
  const DISCARD_U1 = 'cd /proj-unit-u1-a && git checkout -- golden.txt'

  test('A5: a guard-blocked unit is not reported idle; /sparra-units reset clears it', async ($, on) => {
    base(on, { agents: [running('j1', JUDGE)] })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    for (const u of UNITS) await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: u })
    expect(why(await $.tool.call({ tool: 'Bash', command: DISCARD_U1 }))).toMatch(/discard uncommitted work in \/proj-unit-u1-a/)
    const r = await $.tool.call(launch('U2 gen', 'unitWorktree: u2-b'))
    const note = (r.context ?? []).join('\n')
    expect(note).toMatch(/tripwire — this step launched ONE sparra-role worker while U3 has no worker in flight/)
    expect(note).toMatch(/U1 blocked by the live-run git guard/)
    const list = (await $.command.run({ command: 'sparra-units', args: 'list' } as never)) as { text?: string }
    expect(list.text).toMatch(/U1: blocked by the live-run git guard/)
    await $.command.run({ command: 'sparra-units', args: 'reset' } as never)
    await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: 'u1-a' })
    const after = (await $.command.run({ command: 'sparra-units', args: 'list' } as never)) as { text?: string }
    expect(after.text).toBe('sparra units:\n  U1: idle')
  })

  test('A6: once its blocker is no longer in flight, the unit is idle again', async ($, on) => {
    const agents = [running('j1', JUDGE)]
    base(on, { agents })
    on('tool.call', () => ({ result: { content: [] }, text: 'ok' }))
    for (const u of UNITS) await $.tool.call({ tool: RUN_ROLE, roleKind: 'generator', unitWorktree: u })
    expect(why(await $.tool.call({ tool: 'Bash', command: DISCARD_U1 }))).toMatch(/discard uncommitted work in \/proj-unit-u1-a/)
    agents[0]!.status = 'completed'
    const r = await $.tool.call(launch('U2 gen', 'unitWorktree: u2-b'))
    const note = (r.context ?? []).join('\n')
    expect(note).toMatch(/while U1, U3 have no worker in flight/)
    expect(note).not.toMatch(/blocked by the live-run git guard/)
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
