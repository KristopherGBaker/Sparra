import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  bashHoldoutReason,
  cliRoleArgs,
  globMatches,
  globPatternReason,
  independenceIssue,
  parseEnvelope,
  stripCommitMessages,
  stripHeredocs,
} from '../hooks/register'

const VERDICT = '.sparra/verdicts/role-run-evaluator-2026-11-27T05-16-46-372b247d.verdict.md'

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

  test('the redacted verdict is readable; a trace dir, or a symlink into one, is not', async ($, on) => {
    base(on, {
      links: {
        '/proj/notes.jsonl': '/proj/.sparra/traces/role-run-evaluator-x/trace.jsonl',
        '/proj/peek/trace.jsonl': '/proj/.sparra/traces/role-run-evaluator-x/trace.jsonl',
      },
    })
    on('tool.call', () => ({ result: 'ok', text: 'ok' }))
    const verdict = await $.tool.call({ tool: 'Read', file_path: VERDICT })
    expect(verdict.text).toBe('ok')
    const trace = await $.tool.call({ tool: 'Read', file_path: '.sparra/traces/role-run-evaluator-x/trace.jsonl' })
    expect(why(trace)).toMatch(/evaluator trace/)
    const link = await $.tool.call({ tool: 'Read', file_path: 'notes.jsonl' })
    expect(why(link)).toMatch(/evaluator trace/)
    const dirLink = await $.tool.call({ tool: 'Read', file_path: '/proj/peek/trace.jsonl' })
    expect(why(dirLink)).toMatch(/evaluator trace/)
  })

  test('a brief or contract whose name contains "holdout" is readable', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: 'ok', text: 'ok' }))
    const brief = await $.tool.call({ tool: 'Read', file_path: '.sparra/briefs/sec-b-holdout.md' })
    expect(brief.text).toBe('ok')
    const contract = await $.tool.call({ tool: 'Read', file_path: '.sparra/contracts/sec-b-holdout.contract.md' })
    expect(contract.text).toBe('ok')
  })

  test('Bash: the verdict is readable, the trace dir is not (only `traces/` is a trace)', () => {
    expect(bashHoldoutReason(`cat ${VERDICT}`)).toBeUndefined()
    expect(bashHoldoutReason(`head -40 ${VERDICT}`)).toBeUndefined()
    expect(bashHoldoutReason('rg -n blocking .sparra/verdicts/')).toBeUndefined()
    expect(bashHoldoutReason('ls .sparra/traces/role-run-evaluator-x')).toMatch(/evaluator trace/)
    expect(bashHoldoutReason('cat .sparra/traces/role-run-evaluator-x/trace.jsonl')).toMatch(/evaluator trace/)
  })

  test('Bash: a word containing "holdout" in another basename is not a holdout name', () => {
    expect(bashHoldoutReason('ls .sparra/briefs/sec-b-holdout.md .sparra/contracts/sec-b-holdout.contract.md')).toBeUndefined()
    expect(
      bashHoldoutReason(
        'sparra role run generator --brief .sparra/briefs/sec-b-holdout.md --contract .sparra/contracts/sec-b-holdout.contract.md --unit-worktree sec-b --json',
      ),
    ).toBeUndefined()
    expect(bashHoldoutReason('cat .sparra/x-HOLDOUT.md')).toBeUndefined()
    // the real names still deny, in any case or quoting
    for (const c of [
      'cat .sparra/HOLDOUT.md',
      'ls HOLDOUT.md',
      'cat holdout.md',
      'head .sparra/frozen/HOLDOUT.frozen.md',
      'cat .sparra/HOLDOUT.MD',
      'cat ".sparra/HOLD"OUT.md',
      'echo x | cat - .sparra/HOLDOUT.md',
    ])
      expect(bashHoldoutReason(c)).toMatch(/names a holdout file/)
    // …except as the PATH handed to the runner
    expect(
      bashHoldoutReason('npm run sparra -- role run evaluator --contract .sparra/contracts/sec-b-holdout.contract.md --holdout .sparra/HOLDOUT.md --json'),
    ).toBeUndefined()
    expect(bashHoldoutReason('echo \'{"holdoutPath": ".sparra/frozen/HOLDOUT.frozen.md"}\'')).toBeUndefined()
    expect(bashHoldoutReason('sparra role run evaluator --holdout .sparra/HOLDOUT.md --json && cat .sparra/HOLDOUT.md')).toBeDefined()
  })

  test('Bash: commit-message and heredoc prose is not a sweep; real sweeps still are', () => {
    expect(bashHoldoutReason("git commit -F - <<'EOF' | tail -1\nfix: the guard mentions .sparra/ and cat .sparra/*\nEOF")).toBeUndefined()
    expect(bashHoldoutReason("git add -A && git commit -F - <<'EOF'\nprose about .sparra/\nEOF\ngit log --oneline | tail -1")).toBeUndefined()
    expect(bashHoldoutReason('git commit -F - <<-EOF\n\ttail .sparra/frozen/x\n\tEOF')).toBeUndefined()
    expect(bashHoldoutReason('git commit -m "walls .sparra/ sweeps; cat .sparra/*" && git log --oneline | tail -1')).toBeUndefined()
    expect(bashHoldoutReason('git log --oneline -- .sparra/verdicts | tail -1')).toBeUndefined()
    // `.sparra` in one segment, a reading tool in another: not a sweep
    expect(bashHoldoutReason('git add .sparra/ && git commit -m wip | tail -1')).toBeUndefined()
    expect(bashHoldoutReason('git status --short .sparra | tail -5')).toBeUndefined()
    expect(bashHoldoutReason("cat > notes.md <<'EOF'\nsee cat .sparra/*\nEOF")).toBeUndefined()
    for (const c of [
      'cat .sparra/*',
      'rg foo .sparra/',
      'grep -r foo .sparra',
      'tail .sparra/frozen/x',
      'head .sparra/frozen/*',
      'find .sparra -type f | xargs cat',
      'git log | tail -1; cat .sparra/*',
      'git commit -m "msg" && cat .sparra/*',
    ])
      expect(bashHoldoutReason(c)).toMatch(/sweeps/)
    expect(bashHoldoutReason('cat .sparra/frozen/PLAN.frozen.md')).toBeUndefined()
  })

  test('Bash: prose stripping never hides a command that could run or read', () => {
    for (const c of [
      'git commit -m "$(cat .sparra/HOLDOUT.md)"',
      'git commit -F .sparra/HOLDOUT.md',
      'git commit -m x -- .sparra/HOLDOUT.md',
      "bash <<'EOF'\ncat .sparra/HOLDOUT.md\nEOF",
      "python3 - <<'EOF'\nprint(open('.sparra/HOLDOUT.md').read())\nEOF",
      "cat <<'EOF' | bash\ncat .sparra/*\nEOF",
      "cat > /tmp/x.sh <<'EOF'\ncat .sparra/HOLDOUT.md\nEOF\nbash /tmp/x.sh",
      'git commit -F - <<EOF\n$(cat .sparra/HOLDOUT.md)\nEOF',
      "tee .sparra/HOLDOUT.md <<'EOF'\nx\nEOF",
    ])
      expect(bashHoldoutReason(c)).toBeDefined()
    expect(stripCommitMessages('git commit -m "a b" -am c --message=d')).toBe('git commit -m <msg> -am <msg> --message=<msg>')
    expect(stripHeredocs("git commit -F - <<'EOF'\nbody\nEOF\necho hi")).toBe("git commit -F - <<'EOF'\nEOF\necho hi")
  })

  test('Glob: a pattern naming a holdout or a trace dir is refused, a broad one is not', () => {
    expect(globPatternReason('**/HOLDOUT.md')).toMatch(/holdout/)
    expect(globPatternReason('.sparra/frozen/holdout.frozen.md')).toMatch(/holdout/)
    expect(globPatternReason('.sparra/traces/role-run-evaluator-x/*')).toMatch(/evaluator trace/)
    expect(globPatternReason('**/*.md')).toBeUndefined()
    expect(globPatternReason('.sparra/verdicts/role-run-evaluator-*.verdict.md')).toBeUndefined()
    expect(globPatternReason('.sparra/briefs/sec-b-holdout.md')).toBeUndefined()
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
