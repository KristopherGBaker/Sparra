import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NO_HOOKS_CONFIG } from "../util/git.ts";

/**
 * Source-integrity guard for the EXERCISING evaluator. When the Codex evaluator runs under
 * `workspace-write` (so test/build tools can write the scratch they need — node_modules/.vite-temp,
 * tsc/test caches), the OS sandbox can no longer stop it writing the artifact source it grades.
 * This guard restores that boundary at the runner level: snapshot the artifact surface before the
 * exercise, then after it detect + REVERT any write the evaluator made to that surface and report
 * the mutated paths (the runner fails the verdict on a non-empty result).
 *
 * The protected set is the ARTIFACT SURFACE — tracked files + new non-ignored files
 * (`git ls-files --cached --others --exclude-standard`) — which EXCLUDES gitignored scratch
 * (node_modules, .vite-temp, coverage, build output). So test/build scratch is left untouched
 * while real source mutations are reverted.
 *
 * The real restore never follows a link the judge planted: a tracked file (or an ancestor dir)
 * replaced by a symlink is reported as mutated, the link itself (never its target) is removed, real
 * dirs are recreated, and the bytes are written O_NOFOLLOW after a realpath containment check — so
 * nothing outside the workspace is ever written (`restoreFile` / `restoreLink` / `unsafeAncestor`).
 *
 * A git SUBMODULE is judged by its commit + dirty state, never as a file. `ls-files --cached` lists
 * the gitlink path itself (mode 160000) — a directory, so reading it as a file would fail and the
 * guard would report it as "injected" on every run — while files INSIDE the submodule are not on the
 * superproject's surface at all (git doesn't recurse). So gitlinks leave the file surface and each
 * submodule is snapshotted as a `SubmoduleState` instead (`listSubmodules` / `submoduleState` /
 * `restoreSubmodule`): unchanged, or initialized at its pinned commit and clean, is not a write;
 * anything else is reported as `<path> (submodule <what happened>)` and restored — except a
 * submodule that was already dirty at snapshot (a generator's WIP), which is never touched.
 *
 * Pure + dependency-injected so the unit tests need no real git/fs.
 */

/** One submodule's state, as seen from the superproject (see `IntegrityDeps.submoduleState`). */
export interface SubmoduleState {
  /** The commit the superproject INDEX pins (the mode-160000 gitlink); null when the index holds no
   *  gitlink at this path. */
  pin: string | null;
  /** What sits at the submodule path: a real directory, nothing, or something else in its place (a
   *  symlink, a regular file, or a non-directory ancestor). */
  folder: "dir" | "missing" | "replaced";
  /** The checked-out HEAD commit; null when the folder is not its own git top level (an EMPTY,
   *  uninitialized submodule folder resolves to the SUPERproject, so it is never trusted). */
  head: string | null;
  /** Dirty fingerprint, judged INSIDE the submodule: sorted `<XY> <path> <content-hash>` lines for
   *  tracked changes and new non-ignored files (`??`), build-cache paths excluded. [] = clean. For an
   *  uninitialized folder, every file in it (as `??`). */
  dirty: string[];
}

export interface IntegrityDeps {
  /** List the artifact surface relative to the workspace: tracked + new non-ignored files.
   *  Real impl: `git -C <ws> ls-files --cached --others --exclude-standard`. */
  listArtifactFiles: (workspace: string) => string[];
  /** Read a file's raw BYTES, or null if it doesn't exist. Bytes (not strings) so restore is
   *  byte-exact even for binary/non-UTF-8 artifact files (e.g. an iOS image asset). */
  readFile: (absPath: string) => Buffer | null;
  /** Write bytes back (restore). */
  writeFile: (absPath: string, content: Buffer) => void;
  /** Delete a file (remove an evaluator-injected file). */
  removeFile: (absPath: string) => void;
  /** Whether `absPath` is a symlink (lstat, no follow). Optional so in-memory unit fakes need not
   *  supply it — absent ⇒ treated as "not a symlink" (unchanged non-symlink behavior). Used to
   *  classify a symlinked top-level `node_modules` as scratch. Real impl: `fs.lstatSync(...).isSymbolicLink()`. */
  isSymlink?: (absPath: string) => boolean;
  /** Read a symlink's TARGET, or null if it isn't a symlink / doesn't exist. Optional for the same
   *  reason as `isSymlink`. Real impl: `fs.readlinkSync(...)`. */
  readLink?: (absPath: string) => string | null;
  /** Recreate a symlink pointing at `target` (restore). Real impl: unlink-then-`fs.symlinkSync`. */
  writeLink?: (absPath: string, target: string) => void;
  /** Whether any ANCESTOR dir of `rel` below `workspace` is not a real directory (a symlink, or a
   *  file in a dir's place) — then a read/write of `rel` would resolve outside the tracked tree.
   *  Optional (absent ⇒ false) so in-memory fakes need not supply it. Real impl: lstat per segment. */
  unsafeAncestor?: (workspace: string, rel: string) => boolean;
  /** CONTAINED, no-follow restore of a regular file: replaces a symlinked leaf/ancestor with real
   *  entries, never writes through a link, never writes outside `workspace`. Preferred over
   *  `writeFile` when present; throws when containment can't be proven (the path stays reported). */
  restoreFile?: (workspace: string, rel: string, content: Buffer) => void;
  /** Contained counterpart of `writeLink` (same ancestor repair). Preferred over `writeLink`. */
  restoreLink?: (workspace: string, rel: string, target: string) => void;
  /** The submodule paths (gitlinks) of the workspace, given the raw `listArtifactFiles` output.
   *  Optional, like `submoduleState`: with either absent the guard does no submodule work at all and
   *  every listed path stays on the file surface (today's behavior for the in-memory fakes). Real impl:
   *  [] with no git spawn unless `.gitmodules` exists or a listed path is a real directory, else the
   *  index's mode-160000 entries. */
  listSubmodules?: (workspace: string, surface: readonly string[]) => string[];
  /** The current `SubmoduleState` of the submodule at `rel`. Real impl: git + lstat, never throws. */
  submoduleState?: (workspace: string, rel: string) => SubmoduleState;
  /** Put the submodule at `rel` back to `before` (index gitlink, a real contained folder, the commit,
   *  no new files); a `before.pin` of null means "unstage this gitlink" only. Throws when it can't
   *  (the entry is then reported as not auto-reverted). Absent ⇒ nothing is restored. */
  restoreSubmodule?: (workspace: string, rel: string, before: SubmoduleState) => void;
}

export interface SourceSnapshot {
  files: Map<string /*relpath*/, Buffer /*bytes*/>;
  /** TRACKED symlinks, snapshotted by link TARGET rather than by content.
   *
   *  A symlink has no readable bytes of its own: `readFile` FOLLOWS it, so a symlink-to-directory
   *  yields EISDIR → null → it never enters `files`. Enforce would then see a path git lists but the
   *  snapshot lacks, classify it as evaluator-injected, and DELETE it — destroying a tracked symlink
   *  on every exercise and reporting that destruction as "(reverted)". Snapshotting the target keeps
   *  the integrity guarantee (tampering is still detected and undone) without the guard itself being
   *  the thing that mutates the artifact surface.
   *
   *  Optional so a snapshot built by an in-memory fake without link deps still type-checks. */
  links?: Map<string /*relpath*/, string /*link target*/>;
  /** Submodules, by state rather than bytes (see `SubmoduleState`). Absent when there are none. */
  submodules?: Map<string /*relpath*/, SubmoduleState>;
}

/**
 * A DIRECTORY segment that names Xcode/SwiftPM BUILD OUTPUT rather than graded source.
 *
 * Exact-name matching was not enough. A judge told to build into a "repo-local derived-data dir"
 * picks its own name — observed in the field: `.derivedData-load`, which the project's `.gitignore`
 * (covering `.derivedData/`) did not match either, so git listed **7,664** compiler intermediates as
 * untracked and the guard reported a 93.0/80 verdict with zero failed assertions as an integrity
 * FAILURE. The paths were all `<dd>/Build/Intermediates.noindex/GRDB.build/…` — output of running
 * the very gates the contract demanded.
 *
 * So the families, not the literals:
 *   - a derived-data root: `DerivedData`, `.derivedData`, `derived-data`, `.derivedData-load`,
 *     `DerivedData_ci` — i.e. `derived[-_]?data` optionally followed by a `-`/`_`/`.` suffix;
 *   - an Xcode per-target intermediates dir: anything ending `.build` (`GRDB.build`, `App.build`);
 *   - an Xcode non-indexed build dir: anything ending `.noindex` (`Intermediates.noindex`).
 *
 * Judged on a DIRECTORY segment only — never the final (filename) segment — so a documentation file
 * named `DerivedDataNotes.md` stays on the protected artifact surface.
 */
export function isBuildOutputDirSegment(seg: string): boolean {
  const s = seg.replace(/^\./, "").toLowerCase();
  return /^derived[-_]?data([-_.].*)?$/.test(s) || s.endsWith(".build") || s.endsWith(".noindex");
}

/**
 * Built-in exclusion for well-known compiler/module-cache relpaths. These are the evaluator's OWN
 * build-cache writes (a legit `swift build` emits `.swiftpm-home/.cache/clang/ModuleCache/…`,
 * `.build/…`, DerivedData/…) — NOT edits to the graded artifact source — so the guard must ignore
 * them regardless of whether the project's `.gitignore` happens to cover them. Match semantics:
 *   - `.cache/clang/ModuleCache` as ANY path segment run (matches `**​/.cache/clang/ModuleCache/**`);
 *   - `.build` as ANY path segment (matches `**​/.build/**` and a leading `.build/`);
 *   - `DerivedData` as ANY path segment (matches `**​/DerivedData/**`);
 *   - any `isBuildOutputDirSegment` DIRECTORY segment — the derived-data / `*.build` / `*.noindex`
 *     families above, so a judge's own choice of derived-data name is covered too;
 *   - a leading `.swiftpm-home/` prefix;
 *   - `.claude/skills` as ANY consecutive segment run (matches `**​/.claude/skills/**`) — tool-generated
 *     skill scratch (e.g. `.claude/skills/aseprite`) written during exercise. Only the `skills`
 *     sub-dir is whitelisted, NOT all of `.claude/` — `.claude/settings.json` is still on the surface.
 * Separators are normalized so it works on the forward-slash relpaths git emits (and Windows `\`).
 */
export function isBuildCachePath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  const segs = norm.split("/");
  if (norm.startsWith(".swiftpm-home/")) return true;
  if (segs.includes(".build") || segs.includes("DerivedData")) return true;
  // Build-output DIRECTORY segments (never the filename): a derived-data root under any name, an
  // Xcode `*.build` intermediates dir, a `*.noindex` build dir.
  for (let i = 0; i + 1 < segs.length; i++) {
    if (isBuildOutputDirSegment(segs[i]!)) return true;
  }
  // `.cache/clang/ModuleCache` as a consecutive segment run.
  for (let i = 0; i + 2 < segs.length; i++) {
    if (segs[i] === ".cache" && segs[i + 1] === "clang" && segs[i + 2] === "ModuleCache") return true;
  }
  // `.claude/skills` as a consecutive segment run — tool-generated skills scratch only.
  for (let i = 0; i + 1 < segs.length; i++) {
    if (segs[i] === ".claude" && segs[i + 1] === "skills") return true;
  }
  return false;
}

/**
 * A top-level `node_modules` that is a SYMLINK is a dependency dir (scratch), not artifact source.
 * `.gitignore`'s `node_modules/` (dir-ONLY) pattern doesn't match a symlink, so `git ls-files --others
 * --exclude-standard` surfaces the symlink as an untracked entry. Left unclassified, snapshot can't read
 * it (a symlink-to-dir yields EISDIR → null → not snapshotted) and enforce then treats it as an
 * evaluator-injected artifact → deletes the symlink and false-flags an integrity violation. Resolve it
 * via lstat and exclude it as scratch, applied SYMMETRICALLY in snapshot + enforce.
 *
 * Deliberately narrow: ONLY the exact top-level `node_modules` name is classified this way — an
 * arbitrary symlink (or a differently-named untracked file) is still on the artifact surface, so the
 * guard does NOT blanket-ignore symlinks/untracked files.
 */
export function isScratchDepSymlink(rel: string, workspace: string, deps: IntegrityDeps): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm !== "node_modules") return false;
  return deps.isSymlink?.(path.resolve(workspace, rel)) ?? false;
}

/** Whether `rel` is a submodule path in `subs`, or lies inside one (`ls-files --others` lists a
 *  folder whose gitlink left the index as `vendor/Lib/`). */
function inSubmodule(rel: string, subs: ReadonlySet<string>): boolean {
  if (!subs.size) return false;
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const sub of subs) if (norm === sub || norm.startsWith(sub + "/")) return true;
  return false;
}

/** The workspace's submodule paths — [] unless the deps supply BOTH the list and state seams. */
function submodulePaths(workspace: string, deps: IntegrityDeps, raw: readonly string[]): string[] {
  if (!deps.listSubmodules || !deps.submoduleState) return [];
  return deps.listSubmodules(workspace, raw);
}

/** The artifact surface minus build-cache paths + scratch dep symlinks + submodules (applied
 *  identically in snapshot + enforce). */
function artifactSurface(workspace: string, deps: IntegrityDeps, raw: readonly string[], subs: ReadonlySet<string>): string[] {
  return raw.filter(
    (rel) => !isBuildCachePath(rel) && !isScratchDepSymlink(rel, workspace, deps) && !inSubmodule(rel, subs)
  );
}

/** Capture the artifact surface before an exercise that may write. */
export function snapshotArtifact(workspace: string, deps: IntegrityDeps): SourceSnapshot {
  const files = new Map<string, Buffer>();
  const links = new Map<string, string>();
  const raw = deps.listArtifactFiles(workspace);
  const subs = submodulePaths(workspace, deps, raw);
  for (const rel of artifactSurface(workspace, deps, raw, new Set(subs))) {
    const abs = path.resolve(workspace, rel);
    // Symlinks first: `readFile` follows the link, so a symlink-to-dir would read as EISDIR → null
    // and silently fall out of the snapshot. Record the target instead.
    if (deps.isSymlink?.(abs)) {
      const target = deps.readLink?.(abs) ?? null;
      if (target !== null) {
        links.set(rel, target);
        continue;
      }
    }
    const content = deps.readFile(abs);
    if (content !== null) files.set(rel, content);
  }
  if (!subs.length) return { files, links };
  return { files, links, submodules: new Map(subs.map((rel) => [rel, deps.submoduleState!(workspace, rel)])) };
}

/** First 7 hex chars of a commit, or a placeholder for none. */
function short(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "none";
}

function sameSubmoduleState(a: SubmoduleState, b: SubmoduleState): boolean {
  return (
    a.pin === b.pin &&
    a.folder === b.folder &&
    a.head === b.head &&
    a.dirty.length === b.dirty.length &&
    a.dirty.every((line, i) => line === b.dirty[i])
  );
}

/** Initialized at the snapshot's pinned commit, with nothing changed or added inside. */
function cleanAtPin(before: SubmoduleState, now: SubmoduleState): boolean {
  return now.pin === before.pin && now.folder === "dir" && now.head !== null && now.head === before.pin && !now.dirty.length;
}

/**
 * Why a submodule's state counts as a write, or null when it doesn't. Unchanged is not a write, and
 * neither is a submodule that was uninitialized + empty at snapshot and is now initialized at its
 * pinned commit and clean (or still empty) — the judge, or a build it ran, just checked it out.
 * Everything else is: an initialized submodule moved back to its pin over a different snapshot state
 * still changed the artifact under grade (or destroyed a generator's WIP). Also the evidence-gate
 * tree watcher's change test for submodules (`src/build/evidence.ts`).
 */
export function submoduleChange(before: SubmoduleState, now: SubmoduleState): string | null {
  if (sameSubmoduleState(before, now)) return null;
  const wasEmpty = before.head === null && before.folder !== "replaced" && !before.dirty.length;
  const stillEmpty = now.pin === before.pin && now.folder === "dir" && now.head === null && !now.dirty.length;
  if (wasEmpty && (cleanAtPin(before, now) || stillEmpty)) return null;

  const reasons: string[] = [];
  if (now.pin !== before.pin) reasons.push(`index gitlink changed from ${short(before.pin)} to ${short(now.pin)}`);
  if (now.folder !== "dir" || before.folder !== "dir") {
    if (now.folder !== before.folder) reasons.push("folder replaced/removed");
  } else {
    if (now.head !== before.head) {
      if (now.head === null) reasons.push("deinitialized");
      else reasons.push(`moved from ${short(before.head ?? before.pin)} to ${short(now.head)}`);
    }
    const had = new Set(before.dirty);
    const has = new Set(now.dirty);
    const added = now.dirty.filter((line) => !had.has(line));
    if (added.some((line) => line.startsWith("?? "))) reasons.push("has new files");
    if (added.some((line) => !line.startsWith("?? ")) || before.dirty.some((line) => !has.has(line))) {
      reasons.push("has modified files");
    }
  }
  if (!reasons.length) reasons.push("changed");
  return reasons.join("; ");
}

/** Judge (and revert) every submodule; returns the `<path> (submodule …)` entries. */
function enforceSubmodules(workspace: string, before: SourceSnapshot, current: readonly string[], deps: IntegrityDeps): string[] {
  const state = deps.submoduleState;
  if (!state) return [];
  const snap = before.submodules ?? new Map<string, SubmoduleState>();
  const entries: string[] = [];
  for (const rel of [...new Set([...snap.keys(), ...current])].sort()) {
    const was = snap.get(rel);
    const now = state(workspace, rel);
    if (!was) {
      // A gitlink the snapshot didn't have: unstage it, but leave the folder (not provably ours).
      if (now.pin === null) continue;
      entries.push(`${rel} (submodule added; ${tryRestore(workspace, rel, { ...now, pin: null }, deps) ? "gitlink unstaged, folder left in place" : "could not be auto-reverted"})`);
      continue;
    }
    const reason = submoduleChange(was, now);
    if (reason === null) continue;
    // A submodule dirty at snapshot holds a generator's uncommitted work: never destroy it.
    const restored = !was.dirty.length && tryRestore(workspace, rel, was, deps) && submoduleChange(was, state(workspace, rel)) === null;
    entries.push(`${rel} (submodule ${reason}${restored ? "" : "; could not be auto-reverted"})`);
  }
  return entries;
}

function tryRestore(workspace: string, rel: string, target: SubmoduleState, deps: IntegrityDeps): boolean {
  if (!deps.restoreSubmodule) return false;
  try {
    deps.restoreSubmodule(workspace, rel, target);
    return true;
  } catch {
    return false;
  }
}

/** Whether an integrity entry names a submodule (`<path> (submodule …)`) rather than a file. */
export function isSubmoduleEntry(entry: string): boolean {
  return / \(submodule [^()]*\)$/.test(entry);
}

/** Split integrity entries into artifact files and submodules, order kept. */
export function splitIntegrityEntries(entries: readonly string[]): { files: string[]; submodules: string[] } {
  return { files: entries.filter((e) => !isSubmoduleEntry(e)), submodules: entries.filter(isSubmoduleEntry) };
}

/**
 * The "what was written" clause of an integrity-violation message. Files only — byte-identical to
 * the original text: `wrote N artifact file(s)[ <when>] (reverted): a, b`. Submodules are never
 * counted as artifact files: `changed M submodule(s)[ <when>]: vendor/Lib (submodule …)`, and a mix
 * names both groups.
 */
export function integrityWriteClause(entries: readonly string[], when?: string): string {
  const { files, submodules } = splitIntegrityEntries(entries);
  const at = when ? ` ${when}` : "";
  const fileClause = `wrote ${files.length} artifact file(s)${at} (reverted): ${files.join(", ")}`;
  const subClause = (lead: string) => `changed ${submodules.length} submodule(s)${lead}: ${submodules.join(", ")}`;
  if (!submodules.length) return fileClause;
  if (!files.length) return subClause(at);
  return `${fileClause}, and ${subClause("")}`;
}

/** After the exercise: detect + REVERT any change to the artifact surface (modified content,
 *  deleted file, or newly-injected non-ignored file) and to any submodule's state. Returns the
 *  sorted list of mutated relpaths plus one `<path> (submodule …)` entry per changed submodule
 *  (empty = clean). The runner treats a non-empty result as an integrity violation. */
export function enforceArtifactIntegrity(workspace: string, before: SourceSnapshot, deps: IntegrityDeps): string[] {
  const mutated = new Set<string>();
  const raw = deps.listArtifactFiles(workspace);
  const subsNow = submodulePaths(workspace, deps, raw);
  const subs = new Set([...(before.submodules?.keys() ?? []), ...subsNow]);
  const current = new Set(artifactSurface(workspace, deps, raw, subs));

  // Restore anything in the snapshot that changed or vanished (byte-exact comparison). A regular-file
  // entry now reached through a symlink (the leaf, or an ancestor dir) is never read or written
  // through: it counts as mutated and is restored as a real file at the tracked path.
  for (const [rel, content] of before.files) {
    const abs = path.resolve(workspace, rel);
    const redirected = (deps.unsafeAncestor?.(workspace, rel) ?? false) || (deps.isSymlink?.(abs) ?? false);
    const now = redirected ? null : deps.readFile(abs);
    if (now === null || !now.equals(content)) {
      // recreate (missing/redirected) or revert (modified)
      if (deps.restoreFile) restoreContained(() => deps.restoreFile!(workspace, rel, content));
      else deps.writeFile(abs, content);
      mutated.add(rel);
    }
  }

  // Restore any snapshotted SYMLINK whose target changed or which vanished. Compared by target,
  // not bytes — see `SourceSnapshot.links`.
  const links = before.links ?? new Map<string, string>();
  for (const [rel, target] of links) {
    const abs = path.resolve(workspace, rel);
    const redirected = deps.unsafeAncestor?.(workspace, rel) ?? false;
    const now = !redirected && deps.isSymlink?.(abs) ? (deps.readLink?.(abs) ?? null) : null;
    if (now !== target) {
      // recreate (missing/replaced) or repoint (retargeted)
      if (deps.restoreLink) restoreContained(() => deps.restoreLink!(workspace, rel, target));
      else deps.writeLink?.(abs, target);
      mutated.add(rel);
    }
  }

  // Remove any non-ignored file the evaluator injected (present now, absent from the snapshot).
  // A path snapshotted as a symlink is NOT injected — without this exemption the guard deletes
  // every tracked symlink on the surface, which is exactly the bug the `links` map exists to fix.
  for (const rel of current) {
    if (!before.files.has(rel) && !links.has(rel)) {
      deps.removeFile(path.resolve(workspace, rel));
      mutated.add(rel);
    }
  }

  // Submodules last, so an injected symlink in an ancestor's place (`vendor` → outside) is already
  // gone from the file pass; the submodule restore repairs ancestors itself either way.
  if (subs.size) for (const entry of enforceSubmodules(workspace, before, subsNow, deps)) mutated.add(entry);

  return [...mutated].sort();
}

/** Run one contained restore. A refusal (containment unprovable) or fs error leaves the path reported
 *  as mutated — the verdict fails either way — and never falls back to a following write. */
function restoreContained(fn: () => void): void {
  try {
    fn();
  } catch {
    // reported via the mutated list
  }
}

/** True when `p` is `root` or lies inside it (both already realpath'd). */
function within(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Split a git relpath into plain segments; throws on an absolute path or a `..` segment. */
function relSegments(rel: string): string[] {
  const segs = rel.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  if (!segs.length || segs.includes("..") || path.isAbsolute(rel)) throw new Error(`not a contained relative path: ${rel}`);
  return segs;
}

/** lstat without throwing (undefined when absent). */
function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

/** Whether any ancestor of `rel` below `workspace` is not a real directory (see `unsafeAncestor`). */
export function hasUnsafeAncestor(workspace: string, rel: string): boolean {
  let segs: string[];
  try {
    segs = relSegments(rel);
  } catch {
    return true;
  }
  let cur = workspace;
  for (const seg of segs.slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (!st) return false; // a missing ancestor is just a deletion; the restore recreates it
    if (!st.isDirectory()) return true; // lstat: a symlink is never isDirectory()
  }
  return false;
}

/**
 * Make `rel`'s leaf position safe to (re)create inside `workspace` and return its absolute path:
 * every ancestor becomes a REAL directory (a symlinked ancestor is unlinked — the link only, never
 * its target — and recreated as a dir), a symlink or directory at the leaf is removed, and the
 * leaf's parent must realpath inside the workspace. Throws when containment can't be proven.
 */
function prepareContainedLeaf(workspace: string, rel: string): string {
  const root = fs.realpathSync(workspace);
  const segs = relSegments(rel);
  let cur = root;
  for (const seg of segs.slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (st && !st.isDirectory()) fs.unlinkSync(cur);
    if (!st || !st.isDirectory()) fs.mkdirSync(cur);
  }
  const leaf = path.join(cur, segs[segs.length - 1]!);
  const st = lstatOrUndefined(leaf);
  if (st?.isDirectory()) fs.rmSync(leaf, { recursive: true, force: true }); // rm -r never follows links inside
  else if (st && !st.isFile()) fs.unlinkSync(leaf); // a symlink (or other non-file): drop the LINK only
  if (!within(root, fs.realpathSync(path.dirname(leaf)))) throw new Error(`restore target escapes the workspace: ${rel}`);
  return leaf;
}

/** Write `content` to `leaf` without following a symlink there (O_NOFOLLOW), then re-verify. */
function writeNoFollow(root: string, leaf: string, content: Buffer): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(leaf, flags, 0o666);
  try {
    let off = 0;
    while (off < content.length) off += fs.writeSync(fd, content, off, content.length - off);
  } finally {
    fs.closeSync(fd);
  }
  if (!within(root, fs.realpathSync(leaf))) throw new Error(`restored file resolves outside the workspace: ${leaf}`);
}

/** Make `rel` a REAL directory inside `workspace` and return its absolute path: a non-directory
 *  ancestor or leaf (a symlink, a file) is unlinked — the link only, never its target — and recreated
 *  as a dir; the result must realpath inside the workspace. Throws when containment can't be proven. */
function prepareContainedDir(workspace: string, rel: string): string {
  const root = fs.realpathSync(workspace);
  let cur = root;
  for (const seg of relSegments(rel)) {
    cur = path.join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (st && !st.isDirectory()) fs.unlinkSync(cur);
    if (!st || !st.isDirectory()) fs.mkdirSync(cur);
  }
  if (!within(root, fs.realpathSync(cur))) throw new Error(`submodule restore escapes the workspace: ${rel}`);
  return cur;
}

/** Remove `rel` under `dir` without following a link: a dir is removed recursively (rm -r never
 *  follows links inside), anything else is unlinked. Skipped when an ancestor isn't a real dir. */
function removeContained(dir: string, rel: string): void {
  if (hasUnsafeAncestor(dir, rel)) return;
  const abs = path.join(dir, ...relSegments(rel));
  const st = lstatOrUndefined(abs);
  if (st?.isDirectory()) fs.rmSync(abs, { recursive: true, force: true });
  else if (st) fs.unlinkSync(abs);
}

/** A content hash for a dirty-fingerprint line (lstat; a link by its target, never followed). */
function contentHash(abs: string): string {
  const st = lstatOrUndefined(abs);
  if (!st) return "missing";
  const sha = (data: Buffer | string) => createHash("sha1").update(data).digest("hex");
  if (st.isSymbolicLink()) return `link:${sha(fs.readlinkSync(abs))}`; // hashed: a target may hold spaces
  if (st.isDirectory()) return "dir";
  return sha(fs.readFileSync(abs));
}

/** Every file under an UNINITIALIZED submodule folder, as `?? <path> <hash>` lines (no git). */
function folderFingerprint(dir: string): string[] {
  const lines: string[] = [];
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      const child = rel ? `${rel}/${name}` : name;
      const st = lstatOrUndefined(path.join(dir, child));
      if (st?.isDirectory()) walk(child);
      else if (st && !isBuildCachePath(child)) lines.push(`?? ${child} ${contentHash(path.join(dir, child))}`);
    }
  };
  try {
    walk("");
  } catch {
    lines.push("!! (unreadable)");
  }
  return lines.sort();
}

/** The path of a `?? <path> <hash>` fingerprint line. */
function fingerprintPath(line: string): string {
  return line.slice(3, line.lastIndexOf(" "));
}

/** Runs `git <args>` and returns stdout; throws on a non-zero exit. */
export type IntegrityGitRunner = (args: string[]) => string;

/** The real submodule seams (see `IntegrityDeps.listSubmodules`). Every git spawn goes via `git`. */
function realSubmoduleDeps(git: IntegrityGitRunner): Pick<IntegrityDeps, "listSubmodules" | "submoduleState" | "restoreSubmodule"> {
  /** The index's gitlinks (`ls-files --stage`, mode 160000), optionally just the one at `rel`. */
  const gitlinks = (workspace: string, rel?: string): Map<string, string> => {
    const out = git(["--literal-pathspecs", "-C", workspace, "ls-files", "--stage", "-z", ...(rel ? ["--", rel] : [])]);
    const links = new Map<string, string>();
    for (const rec of out.split("\0")) {
      const m = /^160000 ([0-9a-f]+) \d\t([\s\S]+)$/.exec(rec);
      if (m) links.set(m[2]!, m[1]!);
    }
    return links;
  };
  const pinOf = (workspace: string, rel: string): string | null => {
    try {
      return gitlinks(workspace, rel).get(rel) ?? null;
    } catch {
      return null;
    }
  };
  /** Whether `dir` is its OWN git top level. `git -C` in an empty submodule folder resolves to the
   *  superproject, so `rev-parse HEAD` there would report the superproject's commit. */
  const ownTopLevel = (dir: string): boolean => {
    try {
      return fs.realpathSync(git(["-C", dir, "rev-parse", "--show-toplevel"]).trim()) === fs.realpathSync(dir);
    } catch {
      return false;
    }
  };
  /** Tracked changes + new non-ignored files, judged inside the submodule (so a superproject
   *  `submodule.<name>.ignore` can't hide them); `-uall` lists every untracked file, not its dir. */
  const statusLines = (dir: string): string[] => {
    let out: string;
    try {
      // No optional locks: a status never writes the (possibly planted) git dir's index.
      out = git(["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", dir, "status","--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"]);
    } catch {
      return ["!! (status failed)"];
    }
    const recs = out.split("\0");
    const lines: string[] = [];
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i]!;
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      const rel = rec.slice(3);
      if (xy[0] === "R" || xy[0] === "C") i++; // the rename/copy source follows
      if (isBuildCachePath(rel)) continue;
      lines.push(`${xy} ${rel} ${contentHash(path.join(dir, rel))}`);
    }
    return lines.sort();
  };
  const restoreNested = (dir: string) => {
    if (!lstatOrUndefined(path.join(dir, ".gitmodules"))) return;
    try {
      git([...NO_HOOKS_CONFIG, "-C", dir, "submodule", "update", "--checkout", "--force", "--no-fetch", "--recursive"]);
    } catch {
      // best-effort: a nested submodule left moved shows up in the re-checked state
    }
  };

  return {
    listSubmodules: (workspace, surface) => {
      // The no-submodule gate: fs only, so a project without submodules spawns no extra git.
      const candidate =
        lstatOrUndefined(path.join(workspace, ".gitmodules")) !== undefined ||
        surface.some((rel) => lstatOrUndefined(path.join(workspace, rel))?.isDirectory());
      if (!candidate) return [];
      try {
        return [...gitlinks(workspace).keys()];
      } catch {
        return [];
      }
    },
    submoduleState: (workspace, rel) => {
      const pin = pinOf(workspace, rel);
      const abs = path.join(workspace, rel);
      if (hasUnsafeAncestor(workspace, rel)) return { pin, folder: "replaced", head: null, dirty: [] };
      const st = lstatOrUndefined(abs);
      if (!st) return { pin, folder: "missing", head: null, dirty: [] };
      if (!st.isDirectory()) return { pin, folder: "replaced", head: null, dirty: [] };
      if (!ownTopLevel(abs)) return { pin, folder: "dir", head: null, dirty: folderFingerprint(abs) };
      let head: string;
      try {
        head = git(["-C", abs, "rev-parse", "--verify", "-q", "HEAD"]).trim();
      } catch {
        head = "(unborn)";
      }
      return { pin, folder: "dir", head, dirty: statusLines(abs) };
    },
    restoreSubmodule: (workspace, rel, before) => {
      // The superproject's index gitlink first (a checkout/update below reads it).
      if (pinOf(workspace, rel) !== before.pin) {
        if (before.pin === null) {
          git(["-C", workspace, "update-index", "--force-remove", "--", rel]);
          return; // an added gitlink: unstaged only — its folder is not provably ours
        }
        git(["-C", workspace, "update-index", "--add", "--replace", "--cacheinfo", `160000,${before.pin},${rel}`]);
      }
      const dir = prepareContainedDir(workspace, rel);
      if (!ownTopLevel(dir) && before.head !== null) {
        // It was initialized: re-materialize from the superproject's local module git dir — no fetch,
        // no hook, and `--checkout` overrides any configured `update = !command`.
        git([...NO_HOOKS_CONFIG, "-C", workspace, "submodule", "update", "--init", "--checkout", "--force", "--no-fetch", "--", rel]);
      }
      if (ownTopLevel(dir)) {
        // Its git dir must be the superproject's module dir (or inside the workspace), never a
        // planted `.git` file pointing elsewhere — a checkout writes that git dir.
        const gitDir = fs.realpathSync(path.resolve(dir, git(["-C", dir, "rev-parse", "--absolute-git-dir"]).trim()));
        const common = fs.realpathSync(path.resolve(workspace, git(["-C", workspace, "rev-parse", "--git-common-dir"]).trim()));
        if (!within(common, gitDir) && !within(fs.realpathSync(workspace), gitDir)) {
          throw new Error(`submodule git dir is outside the repository: ${rel}`);
        }
        const target = before.head && before.head !== "(unborn)" ? before.head : before.pin;
        if (target) git([...NO_HOOKS_CONFIG, "-C", dir, "checkout", "-q", "--detach", "--force", target]);
        for (const line of statusLines(dir)) if (line.startsWith("?? ")) removeContained(dir, fingerprintPath(line));
        restoreNested(dir);
      } else {
        // Uninitialized at snapshot (and its local git dir absent): never `update --init` (that would
        // clone from upstream) — just drop what the exercise added to the empty folder.
        const keep = new Set(before.dirty);
        for (const line of folderFingerprint(dir)) if (!keep.has(line)) removeContained(dir, fingerprintPath(line));
      }
    },
  };
}

/** Wire the real git/fs. Resilient: if `git` fails (not a git tree), the lister returns [] and the
 *  guard becomes a no-op — acceptable because the guard is only ENABLED on a branch boundary.
 *  `opts.git` replaces the git runner (every spawn goes through it — tests observe them). */
export function realIntegrityDeps(opts: { git?: IntegrityGitRunner } = {}): IntegrityDeps {
  const git: IntegrityGitRunner = opts.git ?? ((args) => execFileSync("git", args, { encoding: "utf8" }));
  return {
    listArtifactFiles: (workspace) => {
      try {
        const out = git(["-C", workspace, "ls-files", "--cached", "--others", "--exclude-standard"]);
        return out.split("\n").filter((l) => l.length > 0);
      } catch {
        return [];
      }
    },
    ...realSubmoduleDeps(git),
    readFile: (absPath) => {
      try {
        return fs.readFileSync(absPath); // raw Buffer — byte-exact, no encoding
      } catch {
        return null;
      }
    },
    isSymlink: (absPath) => {
      try {
        return fs.lstatSync(absPath).isSymbolicLink(); // lstat: don't follow, so a dep symlink is detected
      } catch {
        return false;
      }
    },
    readLink: (absPath) => {
      try {
        return fs.readlinkSync(absPath); // the link's own target — never follows to the destination
      } catch {
        return null;
      }
    },
    writeLink: (absPath, target) => {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      // Clear whatever is in the way first: symlinkSync fails EEXIST, and the evaluator may have
      // replaced the link with a regular file or a real directory.
      try {
        fs.rmSync(absPath, { force: true, recursive: true });
      } catch {
        // best-effort; the symlinkSync below surfaces a genuine failure
      }
      fs.symlinkSync(target, absPath);
    },
    writeFile: (absPath, content) => {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content);
    },
    unsafeAncestor: hasUnsafeAncestor,
    restoreFile: (workspace, rel, content) => {
      const leaf = prepareContainedLeaf(workspace, rel);
      writeNoFollow(fs.realpathSync(workspace), leaf, content);
    },
    restoreLink: (workspace, rel, target) => {
      const leaf = prepareContainedLeaf(workspace, rel);
      // A regular file in the link's place (the judge replaced it) must go too: symlinkSync is EEXIST.
      if (lstatOrUndefined(leaf)) fs.unlinkSync(leaf);
      fs.symlinkSync(target, leaf);
    },
    removeFile: (absPath) => {
      try {
        fs.rmSync(absPath, { force: true });
      } catch {
        // best-effort: a removal failure is reported via the mutated list regardless.
      }
    },
  };
}
