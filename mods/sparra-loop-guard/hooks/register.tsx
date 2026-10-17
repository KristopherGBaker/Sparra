import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { RoleRun } from '../types'

// sparra-loop-guard — host-side guardrails for /sparra:sparra-loop.
//
// 1. Holdout wall: the conductor (and its sparra-role workers) never read
//    HOLDOUT.md / HOLDOUT.frozen.md or an evaluator's trace dir
//    (`role-run-evaluator-*`). Sparra's
//    runner enforces this for ROLE sessions; the skill only asks the HOST to
//    behave. This makes the host side code, not prose. Bash is best-effort: a command naming a
//    holdout file is denied unless the WHOLE line is one `echo`/`printf` writing the name as
//    literal data into the repo-root `.gitignore` / `.git/info/exclude`; a file reader given a
//    glob that could expand to a holdout is denied too.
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
const HOLDOUT_MENTION = /holdout(\.frozen)?\.md/i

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
export const stripHoldoutArgs = (cmd: string, placeholder = '<path>') =>
  cmd
    .replace(/--holdout(=|\s+)("[^"]*"|'[^']*'|\S+)/g, `--holdout ${placeholder}`)
    .replace(/"holdoutPath"\s*:\s*"[^"]*"/g, `"holdoutPath":"${placeholder}"`)

// ------------------------------------------------- ignore-file carve-out

type Redir = { op: string; target: string; pat: string }
/** `pats[i]` is `words[i]` as a glob: quoted/escaped glob metacharacters are `\`-escaped. */
type Simple = { words: string[]; pats: string[]; redirs: Redir[]; next: string }

/** A literal (quoted or escaped) run of text, as glob-pattern text. */
const literalPat = (s: string) => s.replace(/[*?[\]{}\\]/g, '\\$&')

/**
 * Split a shell line into simple commands (words, redirections, the operator that follows) with
 * quotes resolved. Returns undefined for anything this check will not reason about — command or
 * process substitution, `$'…'`, heredocs/herestrings, an unterminated quote, a dangling operator.
 */
export function simpleCommands(line: string): Simple[] | undefined {
  const out: Simple[] = []
  let cur: Simple = { words: [], pats: [], redirs: [], next: '' }
  let word: string | undefined
  let pat = ''
  let pending: string | undefined // a redirection operator waiting for its target word
  let closed = false // the last token was `)`: an operator after it joins the group to what follows
  const add = (text: string, asPat: string) => {
    word = (word ?? '') + text
    pat += asPat
    closed = false
  }
  const endWord = () => {
    if (word === undefined) return
    if (pending !== undefined) cur.redirs.push({ op: pending, target: word, pat })
    else {
      cur.words.push(word)
      cur.pats.push(pat)
    }
    pending = undefined
    word = undefined
    pat = ''
  }
  const endCmd = (op: string): boolean => {
    endWord()
    if (pending !== undefined) return false
    if (cur.words.length || cur.redirs.length) {
      out.push({ ...cur, next: op })
      cur = { words: [], pats: [], redirs: [], next: '' }
      return true
    }
    const prev = out[out.length - 1]
    if (closed && prev && op) {
      prev.next = op // `(…) && x`, `(…) | x`
      closed = false
      return true
    }
    return op === ';' || op === '' // a lone separator or the end is fine; `&& &&` or a leading `|` is not
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    const nx = line[i + 1] ?? ''
    if (ch === "'") {
      const j = line.indexOf("'", i + 1)
      if (j < 0) return undefined
      add(line.slice(i + 1, j), literalPat(line.slice(i + 1, j)))
      i = j
    } else if (ch === '"') {
      let s = ''
      let j = i + 1
      for (; j < line.length && line[j] !== '"'; j++) {
        const d = line[j]!
        const n = line[j + 1] ?? ''
        if (d === '`' || (d === '$' && /[({]/.test(n))) return undefined
        if (d === '\\') {
          if (!n) return undefined
          s += /["\\$`]/.test(n) ? n : d + n
          j++
        } else s += d
      }
      if (j >= line.length) return undefined
      add(s, literalPat(s))
      i = j
    } else if (ch === '\\') {
      if (!nx) return undefined
      if (nx !== '\n') add(nx, literalPat(nx))
      i++
    } else if (ch === '`' || (ch === '$' && /['"({]/.test(nx))) {
      return undefined
    } else if (ch === ' ' || ch === '\t') {
      endWord()
    } else if (ch === '#' && word === undefined) {
      const j = line.indexOf('\n', i)
      i = j < 0 ? line.length : j - 1
    } else if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      // a subshell / group boundary separates commands like `;` does: `(cat H*)` runs `cat H*`
      if (!endCmd(';')) return undefined
      closed = ch === ')'
    } else if (ch === '|') {
      const op = nx === '|' ? '||' : nx === '&' ? '|&' : '|'
      if (!endCmd(op)) return undefined
      if (op.length > 1) i++
    } else if (ch === '&' && nx !== '>') {
      const op = nx === '&' ? '&&' : '&'
      if (!endCmd(op)) return undefined
      if (op === '&&') i++
    } else if (ch === '&' || ch === '>' || ch === '<') {
      // a redirection: `>` `>>` `>|` `>&` `<` `<&` `&>` `&>>`, optionally fd-prefixed (`2>`)
      if (nx === '(' || (ch === '<' && (nx === '<' || nx === '>'))) return undefined
      let op: string = ch
      if (ch === '&') {
        op = line[i + 2] === '>' ? '&>>' : '&>'
        i += op.length - 1
      } else if (nx === '>' || nx === '|' || nx === '&') {
        op += nx
        i++
      }
      if (word !== undefined && /^\d+$/.test(word)) {
        op = word + op
        word = undefined
        pat = ''
      }
      endWord()
      if (pending !== undefined) return undefined
      pending = op
    } else {
      add(ch, ch)
    }
  }
  return endCmd('') ? out : undefined
}

const IGNORE_FILES = new Set(['.gitignore', './.gitignore', '.git/info/exclude', './.git/info/exclude'])
const MENTION_G = new RegExp(HOLDOUT_MENTION.source, 'gi')
const mentions = (s: string) => (s.match(MENTION_G) ?? []).length

/**
 * True when the WHOLE command is one allowed write: a single `echo`/`printf` whose only
 * destination is exactly the repo-root `.gitignore` or `.git/info/exclude` (via `>`/`>>`, or
 * `| tee [-a] <that file>`), and every holdout filename in it is that command's literal data.
 * Fail-closed: any other segment (`&&`, `||`, `;`, a newline, a further pipe, `&`), substitution,
 * a subshell, a heredoc, a prefix destination such as `.gitignore.evil` or an extra operand
 * returns false, and the caller runs the ordinary check over the whole line.
 */
export function writesHoldoutNameToIgnoreFileOnly(cmd: string): boolean {
  const cmds = simpleCommands(cmd)
  if (!cmds || cmds.length === 0 || cmds.length > 2) return false
  const [data, tee] = cmds as [Simple, Simple | undefined]
  const last = tee ?? data
  if (last.next !== '' && last.next !== ';') return false // only a trailing `;`/newline may follow
  if (data.words[0] !== 'echo' && data.words[0] !== 'printf') return false
  if (tee) {
    const dests = tee.words.slice(1).filter(a => a !== '-a' && a !== '--append')
    if (data.next !== '|' || data.redirs.length || tee.words[0] !== 'tee' || tee.redirs.length) return false
    if (!dests.length || !dests.every(a => IGNORE_FILES.has(a))) return false
  } else if (!data.redirs.length || !data.redirs.every(r => (r.op === '>' || r.op === '>>') && IGNORE_FILES.has(r.target))) {
    return false
  }
  // Destinations are ignore files, so every tokenized name is data; a raw surplus is a comment.
  const n = mentions(data.words.join('\n'))
  return n > 0 && mentions(cmd) <= n
}

/** A holdout filename in the raw text, or once quotes/escapes are resolved (`'HOLD'OUT.md`). */
function namesHoldout(cmd: string): boolean {
  if (HOLDOUT_MENTION.test(cmd)) return true
  const cmds = simpleCommands(cmd)
  return !!cmds?.some(c => [...c.words, ...c.redirs.map(r => r.target)].some(w => HOLDOUT_MENTION.test(w)))
}

// ------------------------------------------------ glob reads (best effort)

/**
 * Commands whose file operands are read (or copied, archived, hashed). Best effort, not exhaustive.
 * Interpreters (`python`, `node`, …) are left out: their operands are script arguments, and what a
 * script opens is out of reach of a shell check.
 */
const READERS = new Set(
  (
    'cat tac nl head tail less more most bat batcat view vi vim nvim nano emacs ed ex sed awk gawk mawk nawk ' +
    'grep egrep fgrep zgrep rg ag ack cp mv scp rsync install ' +
    'tar zip gzip gunzip zcat bzip2 bzcat xz xzcat zstd 7z xxd od hexdump strings base64 base32 wc sort uniq ' +
    'cut paste join diff cmp comm sdiff fold fmt pr iconv tee jq yq column split csplit shuf rev ' +
    'md5 md5sum sha1sum sha256sum sha512sum shasum cksum b2sum openssl gpg source'
  ).split(' '),
)
/** Shells whose `-c <string>` is itself a command line; checked recursively, like `eval`. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish'])
/** Words that precede the command that actually runs, with the flags that take a value. */
const WRAPPERS = new Map<string, string[]>([
  ['sudo', ['-u', '-g', '-C', '-p', '-h', '-U']],
  ['doas', ['-u', '-C']],
  ['env', ['-u', '-C', '-S']],
  ['command', []],
  ['builtin', []],
  ['exec', ['-a']],
  ['nice', ['-n']],
  ['nohup', []],
  ['stdbuf', ['-i', '-o', '-e']],
  ['timeout', ['-s', '-k']],
  ['caffeinate', ['-t', '-w']],
  ['time', []],
])
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', '[[', ']]'])
const XARGS_VALUE_FLAGS = new Set(['-I', '-i', '-n', '-L', '-l', '-P', '-d', '-E', '-e', '-s', '-a', '-R', '-S', '-J'])
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const NESTED_DEPTH = 3
const HOLDOUT_FILES = ['HOLDOUT.md', 'HOLDOUT.frozen.md']
const HOLDOUT_DIRS = ['.sparra', 'frozen']
const FIND_PATTERN_FLAGS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename'])

/**
 * One path segment of a shell glob as a regex — `*`, `?`, `[…]`/`[!…]`, `{a,b}` — or undefined
 * when it has no live (unescaped) glob metacharacter. Case-insensitive: the default macOS
 * filesystem is, so `h*` reaches `HOLDOUT.md` there.
 */
export function globSegmentRegex(seg: string): RegExp | undefined {
  let re = ''
  let live = false
  let depth = 0
  const braces = (seg.replace(/\\./g, '').match(/\{/g) ?? []).length === (seg.replace(/\\./g, '').match(/\}/g) ?? []).length
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!
    if (ch === '\\') {
      re += (seg[i + 1] ?? '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      i++
    } else if (ch === '*') {
      re += '.*'
      live = true
    } else if (ch === '?') {
      re += '.'
      live = true
    } else if (ch === '[') {
      const end = seg.indexOf(']', i + 2)
      if (end < 0) {
        re += '\\['
        continue
      }
      const body = seg.slice(i + 1, end).replace(/^[!^]/, '^').replace(/\\/g, '\\\\')
      re += `[${body}]`
      live = true
      i = end
    } else if (ch === '{' && braces) {
      re += '(?:'
      depth++
      live = true
    } else if (ch === '}' && braces && depth > 0) {
      re += ')'
      depth--
    } else if (ch === ',' && depth > 0) {
      re += '|'
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    }
  }
  if (!live) return undefined
  try {
    return new RegExp(`^${re}$`, 'i')
  } catch {
    return /^/ // an unparseable pattern: assume it could match
  }
}

/** Where a holdout (or a dir holding one) sits, relative to the project root, as path segments. */
const HOLDOUT_TARGETS: string[][] = [[], ['.sparra'], ['.sparra', 'frozen'], ['frozen']].flatMap(dir => [
  ...HOLDOUT_FILES.map(f => [...dir, f]),
  ...(dir.length ? [dir] : []),
])

/** Does one glob path segment match one name? A glob never matches a leading dot it does not spell. */
function segmentMatches(seg: string, name: string): boolean {
  const re = globSegmentRegex(seg)
  if (!re) return seg.replace(/\\(.)/g, '$1').toLowerCase() === name.toLowerCase()
  if (name.startsWith('.') && !seg.startsWith('.') && !seg.startsWith('\\.')) return false
  return re.test(name)
}

function segmentsMatch(segs: string[], target: string[]): boolean {
  const [s, ...rest] = segs
  if (s === undefined) return target.length === 0
  if (s === '**') return target.some((_, i) => segmentsMatch(rest, target.slice(i))) || segmentsMatch(rest, [])
  const [t, ...tail] = target
  return t !== undefined && segmentMatches(s, t) && segmentsMatch(rest, tail)
}

/**
 * Could this glob operand expand to a holdout file, or to a dir holding one? Relative patterns are
 * matched against the holdout spots under the project root (`./` ignored), so `docs/*.md` is fine
 * and `H*`, `./HOLDOUT.*`, `.sparra/*`, `.s*` are not. A pattern anchored elsewhere (`/…`, `~…`,
 * `..`) whose last segment could match a holdout name is treated as reaching one.
 */
export function globCouldReachHoldout(pattern: string): boolean {
  const segs = pattern.split('/').filter(s => s && s !== '.')
  if (!segs.some(s => globSegmentRegex(s))) return false // a literal path: the name checks cover it
  const anchoredElsewhere = pattern.startsWith('/') || pattern.startsWith('~') || segs.includes('..')
  if (anchoredElsewhere) {
    const last = segs[segs.length - 1] ?? ''
    return [...HOLDOUT_FILES, ...HOLDOUT_DIRS].some(n => segmentMatches(last, n))
  }
  return HOLDOUT_TARGETS.some(t => segmentsMatch(segs, t))
}

/** Index of the word that actually runs — past `VAR=x`, shell keywords and wrappers — or -1. */
export function commandIndex(words: string[], from = 0): number {
  let i = from
  while (i < words.length) {
    const w = words[i]!
    const wrapper = WRAPPERS.get(basename(w))
    if (/^[A-Za-z_]\w*=/.test(w) || KEYWORDS.has(w)) i++
    else if (wrapper) {
      i++
      while (i < words.length && words[i]!.startsWith('-')) i += wrapper.includes(words[i]!) ? 2 : 1
      if (basename(w) === 'timeout' && i < words.length) i++ // the duration
    } else return i
  }
  return -1
}

/** The command a simple command runs (`.` in command position is `source`), and where it sits. */
function runs(words: string[], from = 0): { name: string; at: number } | undefined {
  const at = commandIndex(words, from)
  if (at < 0) return undefined
  return { name: words[at] === '.' ? 'source' : basename(words[at]!), at }
}

/** For `xargs [flags] <cmd> …`: what xargs runs, and where. */
function xargsTarget(words: string[], at: number): { name: string; at: number } | undefined {
  let i = at + 1
  while (i < words.length && words[i]!.startsWith('-')) i += XARGS_VALUE_FLAGS.has(words[i]!) ? 2 : 1
  return runs(words, i)
}

/** A command reached through `xargs` or `find -exec` that reads its (name) arguments. */
const readsNames = (t: { name: string } | undefined) => !!t && (READERS.has(t.name) || SHELLS.has(t.name))

/** The globs a simple command carries: its operands, and find's own (even quoted) name patterns. */
const globsOf = (c: Simple, from: number) => [
  ...c.pats.slice(from),
  ...c.words.filter((_, i) => i > from && FIND_PATTERN_FLAGS.has(c.words[i - 1] ?? '')),
]

/** The command-line string a shell `-c` or `eval` runs, if this simple command is one. */
export function nestedScript(c: Simple): string | undefined {
  const r = runs(c.words)
  if (!r) return undefined
  if (r.name === 'eval') return c.words.slice(r.at + 1).join(' ')
  if (!SHELLS.has(r.name)) return undefined
  const flag = c.words.findIndex((w, i) => i > r.at && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))
  return flag < 0 ? undefined : (c.words[flag + 1] ?? '')
}

/** Does this one simple command read a glob operand (or `<` redirect) that could reach a holdout? */
function segmentGlobsHoldout(c: Simple): boolean {
  // `< H*` feeds a holdout to whatever runs (`while read …; done < H*`), reader or not
  if (c.redirs.some(r => r.op.includes('<') && globCouldReachHoldout(r.pat))) return true
  const r = runs(c.words)
  if (!r) return false
  // A shell reads its operands too: a script file, or the `$1…` of a `-c` string (`sh -c 'cat $1' _ H*`).
  if (READERS.has(r.name) || SHELLS.has(r.name)) return globsOf(c, r.at + 1).some(globCouldReachHoldout)
  if (r.name === 'xargs') {
    const t = xargsTarget(c.words, r.at)
    return readsNames(t) && globsOf(c, t!.at + 1).some(globCouldReachHoldout)
  }
  if (r.name === 'find') {
    const exec = c.words.findIndex((w, i) => i > r.at && FIND_EXEC.has(w))
    return exec > 0 && readsNames(runs(c.words, exec + 1)) && globsOf(c, r.at + 1).some(globCouldReachHoldout)
  }
  return false
}

/**
 * Why this line reads a holdout through a glob, per simple command: a reader whose OWN operand or
 * `<` redirect could expand to one; a pipeline that hands such names to `xargs <reader>`; a
 * `for … in <glob>` loop whose body runs a reader; a shell `-c` / `eval` string, re-checked whole
 * (to depth 3). An unparseable line (substitution, heredoc) is tokenized roughly, quotes ignored,
 * and denied when it runs a reader or a shell and carries such a glob.
 */
function globReadReason(cmd: string, depth: number): string | undefined {
  const reason = 'the command reads a glob that could expand to a holdout file — name the files you mean'
  const cmds = simpleCommands(cmd)
  if (!cmds) {
    const toks = cmd.split(/[\s;&|<>()`$"']+/).filter(Boolean)
    const runsSomething = toks.some(t => READERS.has(basename(t)) || SHELLS.has(basename(t)) || t === 'eval')
    return runsSomething && toks.some(globCouldReachHoldout) ? reason : undefined
  }
  let feed = false // an earlier command of this pipeline globs toward a holdout
  let loop = false // a `for … in <glob>` toward a holdout precedes
  for (const c of cmds) {
    const script = nestedScript(c)
    if (script !== undefined) {
      const inner =
        depth >= NESTED_DEPTH
          ? namesHoldout(script) || script.split(/\s+/).some(globCouldReachHoldout)
            ? 'it nests shells too deep to check and names or globs toward a holdout'
            : undefined
          : bashHoldoutReason(script, depth + 1)
      if (inner) return `a nested shell string: ${inner}`
    }
    if (segmentGlobsHoldout(c)) return reason
    const r = runs(c.words)
    if (feed && r?.name === 'xargs' && readsNames(xargsTarget(c.words, r.at))) return reason
    if (loop && r && READERS.has(r.name)) return reason
    if (c.words[0] === 'for' && c.words[2] === 'in' && c.pats.slice(3).some(globCouldReachHoldout)) loop = true
    const globs = globsOf(c, 0).some(globCouldReachHoldout)
    feed = c.next === '|' || c.next === '|&' ? feed || globs : false
  }
  return undefined
}

/** Recursive search / glob-dump operands that sweep a holdout-bearing dir whole. */
const SWEEP_TOOL = /(^|[;&|(\s])(rg|ag|ack|grep\s+-[a-zA-Z]*[rR]|cat|head|tail|less|more|bat)\b/
const SWEEP_OPERAND = /(^|\s|=|['"])(\S*\/)?\.sparra(\/frozen)?\/?(\*\S*)?(['"]|\s|$)/
/** Copiers / archivers, judged per simple command: `cp -r .sparra /tmp` carries the holdout out. */
const COPY_TOOLS = new Set(['cp', 'mv', 'rsync', 'scp', 'tar', 'zip', '7z', 'ditto'])

const copiesSparraWhole = (cmd: string) =>
  !!simpleCommands(cmd)?.some(c => {
    const r = runs(c.words)
    return !!r && COPY_TOOLS.has(r.name) && SWEEP_OPERAND.test(` ${c.words.slice(r.at + 1).join(' ')} `)
  })

/** Evaluator traces are holdout-bearing (Sparra omits their traceDir from the envelope). */
const EVAL_TRACE = /(^|\/)role-run-evaluator-[^/\s]*/

/** @param depth how deep inside shell `-c` / `eval` strings this line sits (bounded). */
export function bashHoldoutReason(cmd: string, depth = 0): string | undefined {
  const c = stripHoldoutArgs(cmd)
  const neutral = stripHoldoutArgs(cmd, 'PATH') // tokenizable: no `<path>` placeholder
  // Naming one is a read unless the whole line only writes the name into a git ignore file.
  if (namesHoldout(neutral) && !writesHoldoutNameToIgnoreFileOnly(neutral)) return 'the command names a holdout file'
  const glob = globReadReason(neutral, depth)
  if (glob) return glob
  if ((SWEEP_TOOL.test(c) && SWEEP_OPERAND.test(c)) || copiesSparraWhole(neutral))
    return 'the command sweeps `.sparra/` (or `.sparra/frozen/`) whole, which holds the holdout — target a subdir such as `.sparra/verdicts/`'
  // A path into the trace, not prose that names the pattern (docs, commit messages).
  if (/traces\/role-run-evaluator-/.test(c)) return 'the command touches an evaluator trace dir'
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

  // Grep is not a built-in tool on every build; match it by name when present.
  on('tool.call', async ($, e, next) => {
    if (((e as { tool?: string }).tool) !== 'Grep' || !(await wallOn($))) return next(e)
    const g = await grepGuard($, e as unknown as Record<string, unknown>)
    if (g.kind === 'deny') return deny(g.why)
    if (g.kind === 'rewrite') return next({ ...e, glob: g.glob } as typeof e)
    return next(e)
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
