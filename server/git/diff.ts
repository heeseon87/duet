import { readFile, stat, copyFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DiffFile, DiffLine, DiffResult, DiffSource } from '../../shared/protocol.ts'
import { diffFlags, DiffError, diffResult, parseDiff, planDiff, type DiffPlan, type GitOut } from '../../shared/diff.ts'
import { git, HttpError, newId } from '../util.ts'
import { prDiff, prView } from './pr.ts'

export type DiffOptions = { context?: number; ignoreWhitespace?: boolean; path?: string }

const UNTRACKED_MAX_BYTES = 1024 * 1024
const gitOut: GitOut = (root, args, o) => git(root, args, { allowFail: o?.allowFail })

export async function computeDiff(root: string, source: DiffSource, opts: DiffOptions): Promise<DiffResult> {
  const flags = diffFlags(opts)
  const only = opts.path ? ['--', opts.path] : []
  if (source.kind === 'pr') return prDiffResult(root, source.number, flags, only, opts)
  let plan: DiffPlan
  try {
    plan = await planDiff(gitOut, root, source)
  } catch (e) {
    throw e instanceof DiffError ? new HttpError(e.status, e.message) : e
  }
  const raw = await git(root, ['diff', ...flags, ...plan.args, ...only], { maxBuffer: 256 * 1024 * 1024 })
  const files = parseDiff(raw)
  if (plan.withUntracked) files.push(...(await untrackedFiles(root, opts.path)))
  return diffResult(root, source, plan, files, { path: opts.path })
}

async function prDiffResult(root: string, number: number | undefined, flags: string[], only: string[], opts: DiffOptions): Promise<DiffResult> {
  const pr = await prView(root, number)
  if (!pr) throw new HttpError(404, '이 브랜치에는 열린 PR이 없어. 위에서 다른 PR을 골라 줘.')
  const haveHead = Boolean((await git(root, ['rev-parse', '--verify', '-q', `${pr.headRefOid}^{commit}`], { allowFail: true })).trim())
  const haveBase = Boolean((await git(root, ['rev-parse', '--verify', '-q', `${pr.baseRefOid}^{commit}`], { allowFail: true })).trim())
  const labels = { oldLabel: `${pr.baseRefName}`, newLabel: `#${pr.number} ${pr.headRefName}` }
  if (haveHead && haveBase) {
    // Both ends are local: diff like GitHub does (from the merge base), with whole files for context.
    const mb = (await git(root, ['merge-base', pr.baseRefOid, pr.headRefOid], { allowFail: true })).trim() || pr.baseRefOid
    const raw = await git(root, ['diff', ...flags, mb, pr.headRefOid, ...only], { maxBuffer: 256 * 1024 * 1024 })
    return diffResult(root, { kind: 'pr', number }, { ...labels, oldRef: mb, newRef: pr.headRefOid }, parseDiff(raw), { path: opts.path })
  }
  // Not fetched here: take GitHub's patch; whole-file context is then unavailable.
  return diffResult(root, { kind: 'pr', number }, { ...labels, oldRef: pr.baseRefOid, newRef: pr.headRefOid }, parseDiff(await prDiff(root, pr.number)), { path: opts.path })
}

async function untrackedFiles(root: string, only?: string): Promise<DiffFile[]> {
  const out = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', ...(only ? ['--', only] : [])])
  const files: DiffFile[] = []
  for (const path of out.split('\0').filter(Boolean)) {
    const abs = resolve(root, path)
    let size = 0
    try {
      const st = await stat(abs)
      if (!st.isFile()) continue
      size = st.size
    } catch {
      continue
    }
    if (size > UNTRACKED_MAX_BYTES) {
      files.push({ path, status: 'untracked', additions: 0, deletions: 0, hunks: [], large: true })
      continue
    }
    const buf = await readFile(abs)
    if (buf.subarray(0, 8000).includes(0)) {
      files.push({ path, status: 'untracked', additions: 0, deletions: 0, hunks: [], binary: true })
      continue
    }
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    const hunkLines: DiffLine[] = lines.map((t, i) => ({ type: 'add', text: t, newNo: i + 1 }))
    files.push({
      path,
      status: 'untracked',
      additions: hunkLines.length,
      deletions: 0,
      hunks: hunkLines.length ? [{ header: '', oldStart: 0, oldLines: 0, newStart: 1, newLines: hunkLines.length, lines: hunkLines }] : [],
    })
  }
  return files
}

/**
 * A tree id for everything in the working tree right now, tracked or not (ignored files aside).
 * Uses a copy of the index, so the real index, the stash and the work tree are never touched;
 * only new blob/tree objects land in the object store.
 */
export async function snapshot(root: string): Promise<string | undefined> {
  const indexPath = (await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { allowFail: true })).trim()
  if (!indexPath) return undefined
  const tmp = join(tmpdir(), `duet-index-${newId()}`)
  try {
    if (existsSync(indexPath)) await copyFile(indexPath, tmp)
    const env = { GIT_INDEX_FILE: tmp }
    if (!existsSync(tmp)) {
      const head = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })).trim()
      if (head) await git(root, ['read-tree', head], { env })
    }
    await git(root, ['add', '-A'], { env, timeout: 120_000 })
    return (await git(root, ['write-tree'], { env })).trim() || undefined
  } catch {
    return undefined
  } finally {
    await rm(tmp, { force: true })
  }
}

export { parseDiff }
