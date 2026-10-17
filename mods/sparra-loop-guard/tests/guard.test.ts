import { describe, expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  bashHoldoutReason,
  cliRoleArgs,
  globCouldReachHoldout,
  globMatches,
  globSegmentRegex,
  independenceIssue,
  parseEnvelope,
  simpleCommands,
} from '../hooks/register'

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

  test('Bash: a holdout filename written as literal data into an ignore file is allowed', () => {
    const allowed = [
      "echo 'HOLDOUT.md' >> .gitignore",
      "echo '.sparra/HOLDOUT.md' >> .gitignore",
      'echo .sparra/HOLDOUT.md > .gitignore',
      "echo '.sparra/frozen/HOLDOUT.frozen.md' >>.gitignore",
      "echo HOLDOUT.md >> ./.gitignore",
      "printf '.sparra/HOLDOUT.md\\n' >> .gitignore",
      'printf "%s\\n" "HOLDOUT.md" HOLDOUT.frozen.md >> .gitignore',
      "echo HOLDOUT.md >> .git/info/exclude",
      "printf 'HOLDOUT.md\\n' > .git/info/exclude",
      "echo 'HOLDOUT.md' | tee .gitignore",
      "echo '.sparra/HOLDOUT.md' | tee -a .gitignore",
      "printf 'HOLDOUT.md\\n' | tee -a .git/info/exclude",
      "echo HOLDOUT.md | tee -a .gitignore .git/info/exclude",
      "echo HOLDOUT.md >> .gitignore;",
      "echo HOLDOUT.md >> .gitignore\n",
    ]
    expect(allowed.filter(c => bashHoldoutReason(c) !== undefined)).toEqual([])
  })

  test('Bash: the carve-out covers ONLY a whole line that is one allowed write', () => {
    // fail-closed: any second segment, even a harmless one, puts the whole line back under the name check
    const denied = [
      'echo HOLDOUT.md >> .gitignore && git status',
      'git status; echo HOLDOUT.md >> .gitignore',
      'echo HOLDOUT.md >> .gitignore && echo HOLDOUT.frozen.md >> .gitignore',
      'echo HOLDOUT.md >> .gitignore || true',
      'true && echo HOLDOUT.md >> .gitignore',
      'echo HOLDOUT.md | tee -a .gitignore; ls',
      'ls | echo HOLDOUT.md >> .gitignore',
      'echo HOLDOUT.md >> .gitignore &',
    ]
    expect(denied.filter(c => bashHoldoutReason(c) === undefined)).toEqual([])
  })

  test('Bash: a glob that could expand to a holdout is a read (round-1 escapes)', () => {
    const denied = [
      'echo HOLDOUT.md >> .gitignore && cat H*',
      'echo X >> .gitignore; cat H*',
      "printf 'x\\n' | tee -a .gitignore | cat H*",
      "printf 'HOLDOUT.md\\n' | tee -a .gitignore | cat H*",
      'head -1 H?LDOUT.md',
      'sed -n 1p ./HOLDOUT.*',
      'grep secret H*',
      'cat H*',
      'cat *',
      'cat *.md',
      'cat ./*.md',
      'tail -n 5 HOLD*',
      'tail -f ./H*.md',
      "awk '{print}' H*",
      'awk 1 ./HOLDOUT.*',
      'cp H* /tmp/x',
      'cp ./HOLD?UT.md /tmp/',
      'cp -r .s* /tmp/x',
      'less [Hh]OLDOUT.md',
      'more HOLDOUT.{md,txt}',
      'cat HOLD{OUT,X}.md',
      'xxd h*',
      'od -c HOLDOUT*',
      'strings H*',
      'base64 H*',
      'cat .sparra/H*',
      'cat .sparra/*.md',
      'cat ./.sparra/H*',
      'cat .sparra/frozen/H*',
      'cat .sparra/*/H*',
      'cat .sparra/**/*.md',
      'cat **/H*',
      'cat frozen/*',
      'rg secret .s*',
      'grep -r secret .spar*',
      'wc -l < H*',
      'ls H* | xargs cat',
      'find . -name "H*" -exec cat {} +',
      '/bin/cat H*',
      'sudo cat H*',
      'cat /proj/H*',
      'cat ../H*',
      'cat "H"*',
      'echo "$(cat H*)"',
      'echo `cat H*`',
      'while read l; do echo $l; done < H*',
      'for f in H*; do cat $f; done',
    ]
    expect(denied.filter(c => bashHoldoutReason(c) === undefined)).toEqual([])
  })

  test('Bash: a name split by quotes or escapes still names a holdout; copies/archives of .sparra sweep it', () => {
    const denied = [
      "cat 'HOLDOUT'.md",
      'cat HOLD"OUT".md',
      'cat H\\OLDOUT.md',
      "echo 'HOLD'OUT.md >> .gitignore && cat 'HOLD'OUT.md",
      'cp -r .sparra /tmp/x',
      'rsync -a .sparra/ /tmp/x',
      'tar czf /tmp/x.tgz .sparra',
      'zip -r /tmp/x .sparra/frozen',
    ]
    expect(denied.filter(c => bashHoldoutReason(c) === undefined)).toEqual([])
    // still pure data into an ignore file
    expect(bashHoldoutReason("echo 'HOLD'OUT.md >> .gitignore")).toBeUndefined()
  })

  test('Bash: globs that cannot reach a holdout, quoted globs and non-readers stay allowed', () => {
    const allowed = [
      'cat docs/*.md',
      'head -5 src/*.ts',
      'grep -n foo src/*.ts',
      'rg -n foo src',
      'cat *.ts',
      'cat X*',
      'cat .github/*.yml',
      "grep 'H*' src/a.ts",
      "grep -rn 'HOLD.*' src",
      'cat \\*',
      'cat .sparra/verdicts/*.md',
      'ls *',
      'git add *.md',
      'rm -f *.log',
      'cat . 2>/dev/null; ls',
      // a reader in one simple command never pairs with a glob in another (allowed at 5d316b7)
      'ls *.md | head',
      'cat README.md; ls *',
      'cat README.md; echo *',
      'cat README.md; git add *.md',
      'git diff -- *.md | head',
      'find docs -name "*.md" | head',
      'python -c "print(1)" *.md',
      'node script.js *.md',
      'find . -name "*.md" | wc -l',
      'ls H* | wc -l',
      '(cd docs && ls *.md) && cat README.md',
    ]
    expect(allowed.filter(c => bashHoldoutReason(c) !== undefined)).toEqual([])
  })

  test('Bash: shell -c strings and eval are checked as a whole command line, recursively', () => {
    const denied = [
      'sh -c "cat H*"',
      "bash -c 'head -1 H?LDOUT.md'",
      'zsh -c "grep secret H*"',
      'dash -c "sed -n 1p ./HOLDOUT.*"',
      'ksh -c "cat .sparra/*"',
      'bash -lc "cat H*"',
      '/bin/sh -c "tail H*"',
      'sudo bash -c "cat H*"',
      'eval "cat H*"',
      'eval cat H*',
      'sh -c "ls *.md; cat H*"',
      `sh -c "sh -c 'cat H*'"`,
      'echo HOLDOUT.md >> .gitignore && sh -c "cat H*"',
      'echo X >> .gitignore && bash -c "cat H*"',
      "ls H* | xargs sh -c 'cat \"$@\"'",
      '(cat H*)',
      '(cd docs) && cat H*',
      '{ cat H*; }',
      'if cat H*; then echo; fi',
      "sh -c 'cat $1' _ H*",
      'bash H*',
    ]
    expect(denied.filter(c => bashHoldoutReason(c) === undefined)).toEqual([])
    const allowed = ['bash -c "ls *.md | head"', 'sh -c "npm test"', 'eval "echo hi"', 'bash -c "cat README.md; ls *"', 'zsh -lc "git status"']
    expect(allowed.filter(c => bashHoldoutReason(c) !== undefined)).toEqual([])
  })

  test('Bash: nesting deeper than the bound is judged on its text', () => {
    expect(bashHoldoutReason('eval eval eval eval "cat H*"')).toMatch(/too deep/)
    expect(bashHoldoutReason('eval eval eval eval "echo hi"')).toBeUndefined()
  })

  test('glob helpers: segment regexes and holdout reach', () => {
    expect(globSegmentRegex('plain.md')).toBeUndefined()
    expect(globSegmentRegex('\\*')).toBeUndefined()
    expect(globSegmentRegex('H*')!.test('HOLDOUT.md')).toBe(true)
    expect(globSegmentRegex('[!H]*')!.test('HOLDOUT.md')).toBe(false)
    expect(globSegmentRegex('{a,HOLDOUT}.md')!.test('HOLDOUT.md')).toBe(true)
    expect(globCouldReachHoldout('h*')).toBe(true) // case-insensitive filesystems
    expect(globCouldReachHoldout('.sparra/frozen/*.frozen.md')).toBe(true)
    expect(globCouldReachHoldout('*')).toBe(true)
    expect(globCouldReachHoldout('.*')).toBe(true) // reaches .sparra
    expect(globCouldReachHoldout('*/x')).toBe(false)
    expect(globCouldReachHoldout('docs/*')).toBe(false)
    expect(globCouldReachHoldout('*.ts')).toBe(false)
  })

  test('Bash: reading a holdout, or writing anywhere but an ignore file, stays denied', () => {
    const denied = [
      // reads
      'cat HOLDOUT.md',
      'cat .sparra/HOLDOUT.md',
      'head -5 HOLDOUT.md',
      "sed -n 1p .sparra/HOLDOUT.md",
      'grep foo HOLDOUT.frozen.md',
      'cp .sparra/HOLDOUT.md /tmp/x',
      'cat < HOLDOUT.md',
      'wc -c <HOLDOUT.md',
      'cat .sparra/HOLDOUT.md >> .gitignore',
      "cat HOLDOUT.md | tee -a .gitignore",
      'tee -a .gitignore < .sparra/HOLDOUT.md',
      "echo x | tee -a .gitignore .sparra/HOLDOUT.md",
      "echo HOLDOUT.md | tee -a .gitignore HOLDOUT.md",
      'echo HOLDOUT.md | tee -a .gitignore < HOLDOUT.md',
      'echo "$(cat HOLDOUT.md)" >> .gitignore',
      'echo `cat HOLDOUT.md` >> .gitignore',
      "echo $(cat .sparra/HOLDOUT.md) >> .gitignore",
      'echo "$(<HOLDOUT.md)" >> .gitignore',
      'echo x >> .gitignore <(cat HOLDOUT.md)',
      // an allowed write chained with a read
      "echo HOLDOUT.md >> .gitignore && cat HOLDOUT.md",
      "echo HOLDOUT.md >> .gitignore; cat .sparra/HOLDOUT.md",
      "echo HOLDOUT.md >> .gitignore | cat HOLDOUT.md",
      "cat HOLDOUT.md; echo HOLDOUT.md >> .gitignore",
      "echo HOLDOUT.md >> .gitignore & cat HOLDOUT.md",
      "echo HOLDOUT.md >> .gitignore\ncat HOLDOUT.md",
      "(echo HOLDOUT.md >> .gitignore; cat HOLDOUT.md)",
      "{ cat HOLDOUT.md; } && echo HOLDOUT.md >> .gitignore",
      "bash -c 'cat HOLDOUT.md' && echo HOLDOUT.md >> .gitignore",
      "echo HOLDOUT.md >> .gitignore # cat HOLDOUT.md",
      // other destinations
      "echo HOLDOUT.md >> .gitignore.evil",
      "echo HOLDOUT.md >> .git/info/exclude.tmp",
      "echo HOLDOUT.md | tee -a .gitignore.evil",
      "echo HOLDOUT.md | tee .git/info/exclude.tmp",
      "echo HOLDOUT.md >> sub/.gitignore",
      "echo HOLDOUT.md >> ../.gitignore",
      "echo HOLDOUT.md >> /tmp/.gitignore",
      "echo HOLDOUT.md >> notes.txt",
      "echo HOLDOUT.md | tee notes.txt",
      "echo HOLDOUT.md | tee",
      "echo HOLDOUT.md | tee -a .gitignore | cat",
      "echo HOLDOUT.md >> .gitignore 2>HOLDOUT.md",
      "echo HOLDOUT.md >> .gitignore > notes.txt",
      "cd sub && echo HOLDOUT.md >> .gitignore",
      "cat <<EOF >> .gitignore\nHOLDOUT.md\nEOF",
      // the holdout path itself
      "echo x > .sparra/HOLDOUT.md",
      "echo x >> HOLDOUT.md",
      "echo x >> .gitignore > .sparra/HOLDOUT.md",
      "printf x | tee HOLDOUT.md",
      "printf x | tee -a .sparra/frozen/HOLDOUT.frozen.md",
      "echo x >> .gitignore >> HOLDOUT.md",
      "touch HOLDOUT.md",
      // the whole-sweep denial is untouched by the carve-out
      "echo HOLDOUT.md >> .gitignore && cat .sparra/*",
      "echo HOLDOUT.md >> .gitignore; rg -n foo .sparra",
      // malformed / unterminated
      "echo 'HOLDOUT.md >> .gitignore",
      'echo "HOLDOUT.md >> .gitignore',
    ]
    expect(denied.filter(c => bashHoldoutReason(c) === undefined)).toEqual([])
  })

  test('Bash: the legitimate --holdout path stays fine; chaining it with a read does not', () => {
    expect(bashHoldoutReason('sparra role run evaluator --holdout .sparra/HOLDOUT.md --json && sparra eval --json')).toBeUndefined()
    expect(bashHoldoutReason("sparra role run evaluator --holdout .sparra/HOLDOUT.md --json; cat .sparra/HOLDOUT.md")).toBeDefined()
    expect(bashHoldoutReason('sparra role run evaluator --holdout .sparra/HOLDOUT.md --json; cat H*')).toBeDefined()
  })

  test('simpleCommands tokenizes quotes, redirections and operators', () => {
    expect(simpleCommands("echo 'a b' \"c d\" >> .gitignore && ls")).toEqual([
      { words: ['echo', 'a b', 'c d'], pats: ['echo', 'a b', 'c d'], redirs: [{ op: '>>', target: '.gitignore', pat: '.gitignore' }], next: '&&' },
      { words: ['ls'], pats: ['ls'], redirs: [], next: '' },
    ])
    expect(simpleCommands('a | b 2>&1')).toEqual([
      { words: ['a'], pats: ['a'], redirs: [], next: '|' },
      { words: ['b'], pats: ['b'], redirs: [{ op: '2>&', target: '1', pat: '1' }], next: '' },
    ])
    // quoted / escaped glob metacharacters are literal in the pattern form
    expect(simpleCommands(`cat 'H*' "x?" \\* H*`)?.[0]?.pats).toEqual(['cat', 'H\\*', 'x\\?', '\\*', 'H*'])
    expect(simpleCommands('echo $(x)')).toBeUndefined()
    expect(simpleCommands('cat <<EOF')).toBeUndefined()
    expect(simpleCommands("echo 'open")).toBeUndefined()
    expect(simpleCommands('echo a &&')).toHaveLength(1)
    expect(simpleCommands('&& echo a')).toBeUndefined()
  })

  test('the Bash hook lets the ignore-file append through and still blocks a read', async ($, on) => {
    base(on)
    on('tool.call', () => ({ result: { stdout: '', stderr: '' }, text: 'ran' }))
    const ok = await $.tool.call({ tool: 'Bash', command: "echo '.sparra/HOLDOUT.md' >> .gitignore" })
    expect(ok.text).toBe('ran')
    const bad = await $.tool.call({ tool: 'Bash', command: 'cat HOLDOUT.md >> .gitignore' })
    expect(why(bad)).toMatch(/holdout wall/)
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
