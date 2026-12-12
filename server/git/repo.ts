import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { DiffSource, GitInfo, MapCode } from '../../shared/protocol.ts'
import { git, HttpError, nodeRunner, run } from '../util.ts'
import * as shared from '../../shared/gitReads.ts'
import { isSafeRef, refsOf } from '../../shared/codeSource.ts'

// The parsing of refs and code sources is shared with the terminal mod, which runs the canvas tools itself.
export { codeSourceOf, isSafeRef } from '../../shared/codeSource.ts'

/** The working tree root that contains `path`, or an error if it is not in a git repo. */
export async function toplevel(path: string): Promise<string> {
  const abs = resolve(path)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new HttpError(400, `${abs} is not a folder`)
  const out = await git(abs, ['rev-parse', '--show-toplevel'], { allowFail: true })
  if (!out.trim()) throw new HttpError(400, `${abs} is not inside a git repository`)
  return out.trim()
}

const tops = new Map<string, string | undefined>()

/**
 * The git working tree that holds this path (a file that does not exist yet counts by its folder).
 * Claude Code's own folder (plans, memory) never counts, even when it is a git repo.
 */
export async function repoOf(path: string): Promise<string | undefined> {
  const own = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
  if (path === own || path.startsWith(own + sep)) return undefined
  let dir = path
  while (!existsSync(dir) || !statSync(dir).isDirectory()) {
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  if (tops.has(dir)) return tops.get(dir)
  const top = (await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true })).trim() || undefined
  tops.set(dir, top)
  return top
}

/** For a linked worktree, the main repository's root; else undefined. */
export async function mainRoot(root: string): Promise<string | undefined> {
  const common = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true })).trim()
  const own = (await git(root, ['rev-parse', '--path-format=absolute', '--git-dir'], { allowFail: true })).trim()
  if (!common || common === own) return undefined
  return common.replace(/\/\.git\/?$/, '')
}

export async function workspaceName(root: string): Promise<string> {
  const main = await mainRoot(root)
  return main ? `${basename(main)} / ${basename(root)}` : basename(root)
}

export async function currentBranch(root: string): Promise<string | undefined> {
  return shared.currentBranch(nodeRunner, root)
}

export const gitInfo = (root: string): Promise<GitInfo> => shared.gitInfo(nodeRunner, root)

export const listFiles = (root: string): Promise<string[]> => shared.listFiles(nodeRunner, root)

/** listFiles, synchronously: for a canvas tool call, which runs to its end in one go. Empty outside a git tree. */
export function listFilesSync(root: string): string[] {
  try {
    return execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
      .split('\n').filter(Boolean)
  } catch { return [] }
}

export type { GrepHit, LogEntry } from '../../shared/gitReads.ts'

export const log = (root: string, ref = 'HEAD', limit = 60) => shared.gitLog(nodeRunner, root, ref, limit)

/** The commit HEAD was on at a moment, per the reflog; where the reflog does not reach back, the last commit made before it. */
export async function headAt(root: string, ms: number): Promise<{ sha: string; subject: string; date: number } | undefined> {
  const at = `@${Math.floor(ms / 1000)}`
  // Before its first entry the reflog answers with that entry and only warns, so a warning means "ask the history".
  const r = await run('git', ['rev-parse', '--verify', `HEAD@{${at}}`], { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  const sha = (r.code === 0 && !r.stderr.trim() ? r.stdout.trim() : '') || (await git(root, ['rev-list', '-1', `--before=${at}`, 'HEAD'], { allowFail: true })).trim()
  if (!sha) return undefined
  const [subject, date] = (await git(root, ['log', '-1', '--format=%s%x00%ct', sha], { allowFail: true })).trim().split('\0')
  return { sha, subject, date: Number(date) * 1000 }
}

/** A file's text at a ref ('WORKTREE' = on disk). Undefined when it does not exist there. */
export async function readAt(root: string, ref: string, path: string): Promise<string | undefined> {
  if (path.includes('\0') || path.startsWith('/') || path.split('/').includes('..')) throw new HttpError(400, 'bad path')
  if (ref === 'WORKTREE') {
    const { readFile } = await import('node:fs/promises')
    try {
      return await readFile(resolve(root, path), 'utf8')
    } catch {
      return undefined
    }
  }
  if (!isSafeRef(ref)) throw new HttpError(400, 'bad ref')
  const res = await run('git', ['show', `${ref}:${path}`], { cwd: root, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  return res.code === 0 ? res.stdout : undefined
}

export const grep = (root: string, query: string, limit = 400) => shared.grep(nodeRunner, root, query, limit)

/**
 * The code a map made in `cwd` is about: its tree from the current commit on, the working tree included, so what is
 * built from the map shows up (no commit yet: what is not committed). `home` names the tree when it is the same folder.
 * Undefined outside a git repository. Synchronous: two quick local reads, while the map is made.
 */
export function codeHere(cwd: string, home?: string): MapCode | undefined {
  if (!existsSync(cwd)) return undefined
  const at = (args: string[]) => {
    try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim() } catch { return '' }
  }
  const top = at(['rev-parse', '--show-toplevel'])
  if (!top) return undefined
  const same = (a: string, b: string) => { try { return realpathSync(a) === realpathSync(b) } catch { return false } }
  const root = home && same(home, top) ? home : top
  const head = at(['rev-parse', '--verify', '-q', 'HEAD'])
  return { root, source: head ? { kind: 'branch', base: head, compare: 'WORKTREE' } : { kind: 'working' }, set: Date.now() }
}

/** The refs of a source that `root` cannot resolve to a commit: a review of commits from another repository shows nothing. */
export function missingRefs(root: string, source: DiffSource): string[] {
  return refsOf(source).filter(ref => {
    try {
      execFileSync('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: root, stdio: 'ignore', windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
      return false
    } catch {
      return true
    }
  })
}

