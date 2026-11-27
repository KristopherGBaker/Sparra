import fs from "node:fs";
import path from "node:path";

/**
 * Symlink containment for repo-sourced content Sparra reads or copies (skill dirs, prompt-ratchet
 * gold cases, the ratchet's replay repo). A repo can carry a symlink pointing anywhere on the
 * operator's machine, so these surfaces never follow one out of the directory they trust.
 */

/** Is `child` lexically `parent` or inside it? (Callers pass realpaths for a containment check.) */
export function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Every entry under `dir` (lstat — links are never followed), excluding `.git` at the top. */
export function walkEntries(dir: string, visit: (abs: string, entry: fs.Dirent) => void): void {
  const step = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (d === dir && e.name === ".git") continue;
      visit(abs, e);
      if (e.isDirectory() && !e.isSymbolicLink()) step(abs);
    }
  };
  step(dir);
}

/** Does the symlink `abs` resolve to a path inside `rootReal` (a realpath)? Dangling → false. */
export function symlinkStaysWithin(abs: string, rootReal: string): boolean {
  try {
    return within(fs.realpathSync(abs), rootReal);
  } catch {
    return false;
  }
}

/** The first symlink under `dir` that does not resolve to a path inside `dir` (dangling counts). */
export function escapingSymlink(dir: string): string | null {
  const rootReal = fs.realpathSync(dir);
  let bad: string | null = null;
  walkEntries(dir, (abs, e) => {
    if (bad || !e.isSymbolicLink()) return;
    if (!symlinkStaysWithin(abs, rootReal)) bad = abs;
  });
  return bad;
}

/**
 * Check `rel` names a REGULAR, non-symlink file whose realpath stays inside `dir`'s realpath —
 * BEFORE any read. Returns the absolute path, or why it is refused. (A symlinked parent dir that
 * escapes is caught by the realpath comparison even though the file itself is not a link.)
 */
export function containedRegularFile(
  dir: string,
  rel: string
): { ok: true; file: string } | { ok: false; kind: "missing" | "not-file" | "escapes"; reason: string } {
  const file = path.resolve(dir, rel);
  if (!within(file, dir)) return { ok: false, kind: "escapes", reason: `${rel} is outside ${dir}` };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { ok: false, kind: "missing", reason: `${rel} is missing` };
  }
  if (st.isSymbolicLink()) return { ok: false, kind: "escapes", reason: `${rel} is a symlink` };
  if (!st.isFile()) return { ok: false, kind: "not-file", reason: `${rel} is not a regular file` };
  try {
    if (!within(fs.realpathSync(file), fs.realpathSync(dir))) return { ok: false, kind: "escapes", reason: `${rel} resolves outside ${dir}` };
  } catch (e) {
    return { ok: false, kind: "escapes", reason: `${rel} cannot be resolved (${(e as Error).message})` };
  }
  return { ok: true, file };
}
