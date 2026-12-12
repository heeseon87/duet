// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/diff.ts: run `npm run mod:shared` after changing it.
// What a review source compares, and a unified diff read into files: shared by the local server, which runs git
// with node, and the terminal mod, which runs it with `$.process.run` and uploads the result to the artifact's db.
import { isSafeRef } from './codeSource'
import type { DiffFile, DiffHunk, DiffResult, DiffSource } from './protocol'

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
export const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '-M', '--src-prefix=a/', '--dst-prefix=b/']
/** A file with more diff lines than this comes back folded; the browser asks for it alone. */
export const LARGE_FILE_LINES = 4000

/** A refusal in the reader's words; the server answers it with `status`. */
export class DiffError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** One git command's output in `root`; `allowFail` gives what it wrote, empty or not, whatever its exit code. */
export type GitOut = (root: string, args: string[], o?: { allowFail?: boolean }) => Promise<string>

/** What a source compares: the two sides, their labels, and the arguments that follow `git diff <flags>`. */
export type DiffPlan = { oldRef: string; newRef: string; oldLabel: string; newLabel: string; args: string[]; withUntracked: boolean }

export function diffFlags(o: { context?: number; ignoreWhitespace?: boolean } = {}): string[] {
  return [...DIFF_FLAGS, `-U${o.context ?? 3}`, ...(o.ignoreWhitespace ? ['-w'] : [])]
}

/** The plan for the sources git alone can compare: the working tree, a branch, commits. A PR and a turn are not here. */
export async function planDiff(git: GitOut, root: string, source: DiffSource): Promise<DiffPlan> {
  const resolveRef = async (ref: string) => {
    const sha = (await git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true })).trim()
    if (!sha) throw new DiffError(400, `없는 ref: ${ref}`)
    return sha
  }
  switch (source.kind) {
    case 'working': {
      const hasHead = Boolean((await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })).trim())
      const oldRef = hasHead ? await resolveRef('HEAD') : EMPTY_TREE
      return { oldRef, newRef: 'WORKTREE', oldLabel: 'HEAD', newLabel: 'Working tree', args: [oldRef], withUntracked: true }
    }
    case 'branch': {
      if (!isSafeRef(source.base)) throw new DiffError(400, 'bad base ref')
      const compareWorktree = source.compare === 'WORKTREE'
      if (!compareWorktree && !isSafeRef(source.compare)) throw new DiffError(400, 'bad compare ref')
      const tip = compareWorktree ? 'HEAD' : source.compare
      const mb = (await git(root, ['merge-base', source.base, tip], { allowFail: true })).trim()
      if (!mb) throw new DiffError(400, `merge base 없음: ${source.base} ↔ ${tip}`)
      const base = /^[0-9a-f]{40}$/.test(source.base) ? source.base.slice(0, 7) : source.base
      const oldLabel = mb === source.base ? base : `${base} (merge base ${mb.slice(0, 7)})`
      if (compareWorktree) return { oldRef: mb, newRef: 'WORKTREE', oldLabel, newLabel: 'Working tree', args: [mb], withUntracked: true }
      const newRef = await resolveRef(source.compare)
      return { oldRef: mb, newRef, oldLabel, newLabel: source.compare, args: [mb, newRef], withUntracked: false }
    }
    case 'commits': {
      if (!isSafeRef(source.to) || (source.from && !isSafeRef(source.from))) throw new DiffError(400, 'bad commit')
      const newRef = await resolveRef(source.to)
      if (source.from) {
        const oldRef = await resolveRef(source.from)
        return { oldRef, newRef, oldLabel: source.from.slice(0, 12), newLabel: newRef.slice(0, 7), args: [oldRef, newRef], withUntracked: false }
      }
      const parent = (await git(root, ['rev-parse', '--verify', '-q', `${newRef}^`], { allowFail: true })).trim()
      const oldRef = parent || EMPTY_TREE
      return { oldRef, newRef, oldLabel: parent ? `${parent.slice(0, 7)} (parent)` : 'empty tree', newLabel: newRef.slice(0, 7), args: [oldRef, newRef], withUntracked: false }
    }
    case 'pr':
      throw new DiffError(400, 'a PR is compared by the server, with gh')
    case 'turn':
      // Turns were recorded by Duet's own conversations, which are gone; a saved view of one is refused by name.
      throw new DiffError(410, '대화의 턴은 이제 볼 수 없어. 다른 기준을 골라 줘.')
  }
}

/** The review's answer from its files: a large file folded unless it was asked for alone (`path`), files by path. */
export function diffResult(root: string, source: DiffSource, plan: Pick<DiffPlan, 'oldRef' | 'newRef' | 'oldLabel' | 'newLabel'>, files: DiffFile[], o: { path?: string; at?: number } = {}): DiffResult {
  for (const f of files) {
    const lines = f.hunks.reduce((n, h) => n + h.lines.length, 0)
    if (!o.path && lines > LARGE_FILE_LINES) {
      f.large = true
      f.hunks = []
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { workspace: root, source, oldRef: plan.oldRef, newRef: plan.newRef, oldLabel: plan.oldLabel, newLabel: plan.newLabel, files, generatedAt: o.at ?? Date.now() }
}

function unquote(p: string): string {
  if (!p.startsWith('"')) return p
  // C-style quoting from git; core.quotepath=off keeps UTF-8 as is, so only escapes remain.
  return p.slice(1, -1).replace(/\\(["\\tnr])/g, (_, c: string) => ({ t: '\t', n: '\n', r: '\r' } as Record<string, string>)[c] ?? c)
}

function stripPrefix(p: string): string {
  const u = unquote(p.trim())
  return u.replace(/^[ab]\//, '')
}

/** Unified diff text → files, hunks, numbered lines. */
export function parseDiff(raw: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  let oldNo = 0, newNo = 0
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/.exec(line)
      file = { path: m ? unquote(m[2]!) : line.slice(11), status: 'modified', additions: 0, deletions: 0, hunks: [] }
      if (m && m[1] !== m[2]) file.oldPath = unquote(m[1]!)
      files.push(file)
      hunk = undefined
      continue
    }
    if (!file) continue
    if (!hunk) {
      if (line.startsWith('new file mode')) file.status = 'added'
      else if (line.startsWith('deleted file mode')) file.status = 'deleted'
      else if (line.startsWith('rename from ')) { file.oldPath = line.slice(12); file.status = 'renamed' }
      else if (line.startsWith('rename to ')) file.path = line.slice(10)
      else if (line.startsWith('Binary files ')) { file.binary = true; if (file.status === 'modified') file.status = 'binary' }
      else if (line.startsWith('--- ')) { const p = line.slice(4); if (p !== '/dev/null') file.oldPath = file.status === 'renamed' ? stripPrefix(p) : file.oldPath }
      else if (line.startsWith('+++ ')) { const p = line.slice(4); if (p !== '/dev/null') file.path = stripPrefix(p) }
    }
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line)
      if (!m) continue
      hunk = { header: m[5] ?? '', oldStart: +m[1]!, oldLines: m[2] === undefined ? 1 : +m[2], newStart: +m[3]!, newLines: m[4] === undefined ? 1 : +m[4], lines: [] }
      oldNo = hunk.oldStart
      newNo = hunk.newStart
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    const c = line[0]
    if (c === ' ') { hunk.lines.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ }) }
    else if (c === '+') { hunk.lines.push({ type: 'add', text: line.slice(1), newNo: newNo++ }); file.additions++ }
    else if (c === '-') { hunk.lines.push({ type: 'del', text: line.slice(1), oldNo: oldNo++ }); file.deletions++ }
    else if (c === '\\') { /* "\ No newline at end of file" */ }
    else if (line === '' && i < lines.length - 1) { hunk.lines.push({ type: 'ctx', text: '', oldNo: oldNo++, newNo: newNo++ }) }
  }
  for (const f of files) if (f.oldPath === f.path) delete f.oldPath
  return files
}

/** A diff's text cut into its files' sections, each starting at its `diff --git` line. */
export function sectionsOf(raw: string): string[] {
  const out: string[] = []
  let at = raw.indexOf('diff --git ')
  while (at !== -1) {
    const next = raw.indexOf('\ndiff --git ', at + 1)
    out.push(raw.slice(at, next === -1 ? raw.length : next + 1))
    at = next === -1 ? -1 : next + 1
  }
  return out
}
